// Fake `codex app-server` speaking the JSON-RPC subset the agent host uses.
// Behaviour is driven by env vars so a test can start it through a tiny wrapper:
//   FAKE_APP_SERVER_LOG       JSONL file receiving {ts, dir:'in'|'out', ...} records
//   FAKE_TURN_MS              ms before a started turn completes (default 300)
//   FAKE_NO_STEER=1           turn/steer is an unknown method (like older servers)
//   FAKE_CRASH_ON_TURN_FILE   if this file exists, exit(1) on the next turn/start (file is removed)
//   FAKE_FAIL_START=1         exit(1) right after spawn (startup failure)
//   FAKE_THREAD_ID            id returned by thread/start (default: random uuid)
import { appendFileSync, existsSync, unlinkSync } from 'fs';
import { randomUUID } from 'crypto';
import readline from 'readline';

const logFile = process.env.FAKE_APP_SERVER_LOG || '';
const turnMs = Number.parseInt(process.env.FAKE_TURN_MS || '300', 10);

function record(entry) {
  if (!logFile) return;
  appendFileSync(logFile, `${JSON.stringify({ ts: Date.now(), pid: process.pid, ...entry })}\n`);
}

const expectedEnv = JSON.parse(process.env.FAKE_EXPECT_ENV || '{}');
const envMatches = Object.entries(expectedEnv).every(([key, value]) => process.env[key] === value);
record({ dir: 'spawn', argv: process.argv.slice(2), cwd: process.cwd(), envMatches });
if (expectedEnv.HTTPS_PROXY) process.stderr.write(`proxy diagnostic: ${process.env.HTTPS_PROXY}\n`);
if (process.env.FAKE_FAIL_START === '1') {
  process.stderr.write('fake app-server: configured to fail at start\n');
  process.exit(1);
}

let threadId = null;
let activeTurn = null; // { id, timer }

function send(message) {
  record({ dir: 'out', ...message });
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method, params) {
  send({ method, params });
}

function turnObject(id, status) {
  return { id, rootTurnId: id, items: [], itemsView: 'notLoaded', status, error: null, startedAt: null, completedAt: null, durationMs: null };
}

function completeTurn(status = 'completed') {
  if (!activeTurn) return;
  const { id, timer } = activeTurn;
  clearTimeout(timer);
  activeTurn = null;
  notify('item/completed', { threadId, turnId: id, item: { type: 'agentMessage', id: `msg-${id}`, text: `done ${id}` } });
  notify('turn/completed', { threadId, turn: turnObject(id, status) });
}

function handle(message) {
  const { id, method, params = {} } = message;
  if (id === undefined) return; // notifications such as `initialized`
  const reply = (result) => send({ id, result });
  const fail = (code, msg) => send({ id, error: { code, message: msg } });
  switch (method) {
    case 'initialize':
      return reply({ userAgent: 'fake-app-server/0.0.0', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' });
    case 'thread/start':
      threadId = process.env.FAKE_THREAD_ID || randomUUID();
      return reply({ thread: { id: threadId, cwd: params.cwd, turns: [] }, model: params.model || 'fake' });
    case 'thread/resume':
      if (!params.threadId || params.threadId.startsWith('00000000')) return fail(-32600, `no rollout found for thread id ${params.threadId}`);
      threadId = params.threadId;
      return reply({ thread: { id: threadId, cwd: params.cwd, turns: [] }, model: params.model || 'fake' });
    case 'turn/start': {
      if (params.threadId !== threadId) return fail(-32600, `thread not found: ${params.threadId}`);
      const crashFile = process.env.FAKE_CRASH_ON_TURN_FILE;
      if (crashFile && existsSync(crashFile)) {
        unlinkSync(crashFile);
        record({ dir: 'crash' });
        process.exit(1);
      }
      if (activeTurn) return fail(-32600, 'turn already active');
      const turnId = randomUUID();
      activeTurn = { id: turnId, timer: setTimeout(() => completeTurn('completed'), turnMs) };
      reply({ turn: turnObject(turnId, 'inProgress') });
      return notify('turn/started', { threadId, turn: turnObject(turnId, 'inProgress') });
    }
    case 'turn/steer':
      if (process.env.FAKE_NO_STEER === '1') return fail(-32600, 'Invalid request: unknown variant `turn/steer`, expected one of `turn/start`');
      if (params.threadId !== threadId) return fail(-32600, `thread not found: ${params.threadId}`);
      if (!activeTurn || activeTurn.id !== params.expectedTurnId) return fail(-32600, 'expected turn does not match active turn');
      return reply({ turnId: activeTurn.id });
    case 'turn/interrupt':
      if (!activeTurn || activeTurn.id !== params.turnId) return fail(-32600, 'no such active turn');
      reply({});
      return completeTurn('interrupted');
    default:
      return fail(-32600, `Invalid request: unknown variant \`${method}\``);
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  record({ dir: 'in', ...message });
  handle(message);
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => { record({ dir: 'sigterm' }); process.exit(0); });
