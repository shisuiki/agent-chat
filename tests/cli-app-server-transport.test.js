import { execFile } from 'child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, test } from 'vitest';
import { sendHostRequest } from '../lib/codex-agent-host.js';

const REPO_ROOT = path.resolve('.');
const execFileAsync = promisify(execFile);
const cleanups = [];

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function setupSandbox() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'acx-cli-'));
  const cliRoot = path.join(tmp, 'agent-chat');
  const fakeBin = path.join(tmp, 'bin');
  const runtimeDir = path.join(tmp, 'runtime');
  const homeDir = path.join(tmp, 'home');
  const homesDir = path.join(tmp, 'homes');
  const workdir = path.join(tmp, 'work');
  for (const dir of [path.join(cliRoot, 'bin'), fakeBin, path.join(runtimeDir, 'data', 'agents'), path.join(homeDir, '.codex', 'sessions'), homesDir, workdir]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const script of ['agentchat', 'agent-up', 'agent-down', 'agent-ls']) {
    copyFileSync(path.join(REPO_ROOT, 'bin', script), path.join(cliRoot, 'bin', script));
    chmodSync(path.join(cliRoot, 'bin', script), 0o755);
  }
  for (const entry of ['lib', 'scripts', 'mcp-server.js']) symlinkSync(path.join(REPO_ROOT, entry), path.join(cliRoot, entry));
  writeExecutable(path.join(fakeBin, 'tmux'), `#!/usr/bin/env bash
case "\${1:-}" in
  has-session) exit 1 ;;
  capture-pane) printf '%% ' ;;
esac
exit 0
`);
  writeExecutable(path.join(fakeBin, 'curl'), `#!/usr/bin/env bash
url=""; out=""; wout=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) wout="$2"; shift 2 ;;
    -X|-H|-d|--data|--noproxy) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$FAKE_CURL_LOG"
body='{"ok":true}'
code=200
case "$url" in
  */api/agents/*/offline) ;;
  */api/agents/*) body='{"error":"agent not found"}'; code=404 ;;
esac
if [ -n "$out" ]; then printf '%s' "$body" > "$out"; else printf '%s' "$body"; fi
[ -n "$wout" ] && printf '%s' "$code"
exit 0
`);
  writeExecutable(path.join(fakeBin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(REPO_ROOT, 'tests', 'helpers', 'fake-codex-app-server.js')}" "$@"\n`);
  const appServerLog = path.join(tmp, 'app-server.jsonl');
  const stateDir = path.join(homesDir, 'agents', 'agent_hosty', 'state');
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    HOME: homeDir,
    AGENT_CHAT_RUNTIME_DIR: runtimeDir,
    AGENTCHAT_HOMEDIR: homesDir,
    AGENT_CHAT_API: 'http://127.0.0.1:9',
    AGENT_SCOPE_ENABLE: '0',
    AGENT_HOST_READY_TIMEOUT: '20',
    FAKE_APP_SERVER_LOG: appServerLog,
    FAKE_CURL_LOG: path.join(tmp, 'curl.log'),
    FAKE_THREAD_ID: '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0abc',
    FAKE_TURN_MS: '60000',
  };
  delete env.AGENTCHAT_LAUNCH_MODEL;
  delete env.AGENTCHAT_LAUNCH_EXTRA_ARGS;
  delete env.API_TOKEN;
  const cli = (args, extraEnv = {}) => execFileAsync(path.join(cliRoot, 'bin', 'agentchat'), args, {
    cwd: tmp, encoding: 'utf-8', env: { ...env, ...extraEnv }, timeout: 60_000,
  });
  cleanups.push(() => {
    try {
      const pid = Number.parseInt(readFileSync(path.join(stateDir, 'host.pid'), 'utf-8'), 10);
      if (pid > 0) process.kill(pid, 'SIGKILL');
    } catch { /* not running */ }
    rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, cli, runtimeDir, homeDir, workdir, stateDir, appServerLog, env };
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

describe('agentchat up/ls/down --transport app-server', () => {
  test('starts a detached host instead of tmux, lists it, refuses down while busy, stops it, and resumes later', async () => {
    const s = setupSandbox();
    const threadId = s.env.FAKE_THREAD_ID;
    const up = await s.cli(['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server', '--model', 'gpt-test',
      '--extra-args', '-c model_reasoning_effort="low" --search']);
    expect(up.stdout).toContain("Agent 'hosty' (codex, app-server) launched");
    expect(up.stdout).toContain(`Thread: ${threadId}`);
    expect(up.stderr).toContain('ignoring: --search');

    const agentData = path.join(s.runtimeDir, 'data', 'agents', 'hosty');
    expect(readFileSync(path.join(agentData, 'resume-id'), 'utf-8').trim()).toBe(threadId);
    expect(JSON.parse(readFileSync(path.join(agentData, 'meta.json'), 'utf-8'))).toMatchObject({ transport: 'app-server', type: 'codex', model: 'gpt-test' });
    expect(statSync(path.join(s.stateDir, 'host.sock')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(s.stateDir, 'host.json')).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(s.stateDir, 'host.log'))).toBe(true);

    const spawn = readLog(s.appServerLog).find((entry) => entry.dir === 'spawn');
    expect(spawn.cwd).toBe(s.workdir);
    expect(spawn.argv[0]).toBe('app-server');
    expect(spawn.argv).toEqual(expect.arrayContaining([
      'mcp_servers.agent-chat.command="node"',
      `mcp_servers.agent-chat.args=["${path.join(s.tmp, 'agent-chat', 'mcp-server.js')}"]`,
      'mcp_servers.agent-chat.env.AGENT_NAME="hosty"',
      'model_reasoning_effort=low', // shell word-splitting, same as the tmux launch script
    ]));
    expect(spawn.argv).not.toContain('--search');
    const start = readLog(s.appServerLog).find((entry) => entry.dir === 'in' && entry.method === 'thread/start');
    expect(start.params).toMatchObject({ model: 'gpt-test', cwd: s.workdir, approvalPolicy: 'never', sandbox: 'danger-full-access' });
    const initTurn = await waitFor(() => readLog(s.appServerLog).find((entry) => entry.dir === 'in' && entry.method === 'turn/start'), 'init turn');
    expect(initTurn.params.input[0].text).toContain('Your name is hosty.');

    // A real app-server persists the thread as a rollout under ~/.codex/sessions (agent-up validates it on resume).
    writeFileSync(path.join(s.homeDir, '.codex', 'sessions', `rollout-${threadId}.jsonl`), `${JSON.stringify({ payload: { cwd: s.workdir } })}\nYour name is hosty.\n`);
    const again = await s.cli(['up', 'hosty']);
    expect(again.stdout).toContain('already running');

    const ls = await s.cli(['ls']);
    expect(ls.stdout).toMatch(/hosty\s+\S+\s+codex\s+app-server/);

    // The init turn is still running (FAKE_TURN_MS=60s): down must refuse.
    const busy = await s.cli(['down', 'hosty']).then(() => null, (error) => error);
    expect(busy?.code).toBe(1);
    expect(busy.stderr).toContain('currently active');
    await sendHostRequest(path.join(s.stateDir, 'host.sock'), { op: 'interrupt' });
    await waitFor(async () => (await sendHostRequest(path.join(s.stateDir, 'host.sock'), { op: 'status' })).state === 'idle', 'idle');

    const hostPid = Number.parseInt(readFileSync(path.join(s.stateDir, 'host.pid'), 'utf-8'), 10);
    const down = await s.cli(['down', 'hosty']);
    expect(down.stdout).toContain(`codex resume ${threadId}`);
    expect(down.stdout).toContain('Done.');
    expect(() => process.kill(hostPid, 0)).toThrow();
    expect(existsSync(path.join(s.stateDir, 'host.sock'))).toBe(false);
    expect(readFileSync(path.join(s.tmp, 'curl.log'), 'utf-8')).toContain('/api/agents/hosty/offline');

    // Later `agentchat up hosty` restores the app-server transport from meta and resumes the same thread.
    const resumed = await s.cli(['up', 'hosty'], { FAKE_TURN_MS: '100' });
    expect(resumed.stdout).toContain(`Thread: ${threadId}`);
    const resumes = readLog(s.appServerLog).filter((entry) => entry.dir === 'in' && entry.method === 'thread/resume');
    expect(resumes.map((entry) => entry.params.threadId)).toEqual([threadId]);
    await s.cli(['down', 'hosty']);
  }, 90_000);
});
