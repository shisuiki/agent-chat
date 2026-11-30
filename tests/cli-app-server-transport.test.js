import { execFile, spawn } from 'child_process';
import { once } from 'events';
import net from 'net';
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
  delete env.CODEX_HOME;
  const cli = (args, extraEnv = {}) => execFileAsync(path.join(cliRoot, 'bin', 'agentchat'), args, {
    cwd: tmp, encoding: 'utf-8', env: { ...env, ...extraEnv }, timeout: 60_000,
  });
  cleanups.push(() => {
    const intent = path.join(runtimeDir, 'data', 'agents', 'hosty', 'host-autostart');
    if (existsSync(intent)) writeFileSync(intent, '');
    try {
      const pid = Number.parseInt(readFileSync(path.join(stateDir, 'host.pid'), 'utf-8'), 10);
      if (pid > 0) process.kill(pid, 'SIGKILL');
    } catch { /* not running */ }
    rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, cli, runtimeDir, homeDir, workdir, stateDir, appServerLog, env };
}

async function startFixtureBackend(s) {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const backend = spawn(process.execPath, [path.join(REPO_ROOT, 'backend-v2.js')], {
    cwd: s.tmp, stdio: 'ignore',
    env: { ...s.env, API_TOKEN: 'fixture', AGENT_CHAT_BACKEND_PORT: String(port) },
  });
  const exited = once(backend, 'exit');
  try {
    await waitFor(() => fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false), 'backend');
  } catch (error) {
    backend.kill();
    await exited;
    throw error;
  }
  return async () => { backend.kill(); await exited; };
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

describe('agentchat up/ls/down --transport app-server', () => {
  test('starts a host instead of tmux, lists it, refuses down while busy, stops it, and resumes later', async () => {
    const s = setupSandbox();
    const threadId = s.env.FAKE_THREAD_ID;
    const codexHome = path.join(s.tmp, 'separate codex home');
    mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const agentEnv = {
      CODEX_HOME: codexHome, HTTPS_PROXY: 'http://user:private@127.0.0.1:7890',
      HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7890',
    };
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) agentEnv[key.toLowerCase()] = agentEnv[key];
    s.env.FAKE_EXPECT_ENV = JSON.stringify(agentEnv);
    const envFlags = Object.entries(agentEnv).flatMap(([key, value]) => ['--env', key + '=' + value]);
    const up = await s.cli(['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server', '--model', 'gpt-test',
      '--extra-args', '-c model_reasoning_effort="low" --search', ...envFlags]);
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
    expect(spawn.envMatches).toBe(true);
    expect(statSync(path.join(agentData, 'meta.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path.join(agentData, 'meta.json'))).env).toEqual(agentEnv);
    expect(up.stdout + up.stderr).not.toContain(agentEnv.HTTPS_PROXY);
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
    writeFileSync(path.join(codexHome, 'sessions', `rollout-${threadId}.jsonl`), `${JSON.stringify({ payload: { cwd: s.workdir } })}\nYour name is hosty.\n`);
    const again = await s.cli(['up', 'hosty']);
    expect(again.stdout).toContain('already running');

    const ls = await s.cli(['ls']);
    expect(ls.stdout).toMatch(/hosty\s+\S+\s+codex\s+app-server/);

    for (const [key, value] of Object.entries(agentEnv)) {
      expect(ls.stdout).toContain(key);
      expect(ls.stdout).not.toContain(value);
      expect(readFileSync(path.join(s.stateDir, 'host.log'), 'utf8')).not.toContain(value);
    }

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
    expect(readLog(s.appServerLog).filter(row => row.dir === 'spawn').every(row => row.envMatches)).toBe(true);
    await s.cli(['down', 'hosty']);
  }, 90_000);
  test('the macOS launch path runs detached with the saved environment', async () => {
    const s = setupSandbox();
    const env = { OSTYPE: 'darwin', FAKE_TURN_MS: '0', FAKE_EXPECT_ENV: '{"https_proxy":"http://fixture"}' };
    await s.cli(['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server', '--env', 'https_proxy=http://fixture'], env);
    const record = path.join(s.runtimeDir, 'data', 'agents', 'hosty');
    expect(existsSync(path.join(record, 'host-watch.lock'))).toBe(false);
    expect(existsSync(path.join(record, 'host-autostart'))).toBe(false);
    expect(readLog(s.appServerLog).find(row => row.dir === 'spawn').envMatches).toBe(true);
    await s.cli(['down', 'hosty'], env);
  }, 30_000);

  test.skipIf(process.platform !== 'linux')('restarts a killed host, restores it on backend boot and honors down during backoff', async () => {
    const s = setupSandbox();
    const expectedEnv = { HTTPS_PROXY: 'http://fixture-secret@127.0.0.1:7890', CODEX_HOME: path.join(s.tmp, 'codex') };
    s.env.FAKE_EXPECT_ENV = JSON.stringify(expectedEnv);
    const flags = Object.entries(expectedEnv).flatMap(([k, v]) => ['--env', k + '=' + v]);
    const up = await s.cli(['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server', ...flags]);
    expect(up.stdout).toContain('launched');
    const thread = s.env.FAKE_THREAD_ID;
    const socket = path.join(s.stateDir, 'host.sock');
    const hostLog = path.join(s.stateDir, 'host.log');
    const status = () => sendHostRequest(socket, { op: 'status' }).catch(() => null);
    const first = await status();
    process.kill(first.pid, 'SIGKILL');
    const second = await waitFor(async () => {
      const current = await status();
      return current?.pid !== first.pid && current?.threadId === thread && current;
    }, 'restarted worker');

    // Simulate loss of all processes at power-off, leaving only persisted agent data.
    const procStatus = readFileSync(`/proc/${second.pid}/status`, 'utf8');
    const guardian = Number(procStatus.match(/^PPid:\s+(\d+)/m)[1]);
    const cmdline = readFileSync(`/proc/${guardian}/cmdline`, 'utf8').split('\0');
    expect(cmdline).toContain(path.join(s.runtimeDir, 'data', 'agents', 'hosty'));
    expect(cmdline).toContain('watch');
    process.kill(guardian, 'SIGKILL');
    process.kill(-second.pid, 'SIGKILL');

    const stopBackend = await startFixtureBackend(s);
    try {
      const third = await waitFor(async () => {
        const current = await status();
        return current?.pid !== second.pid && current?.threadId === thread && current;
      }, 'restored worker');
      expect(readLog(s.appServerLog).filter(r => r.dir === 'spawn').map(r => r.envMatches)).toEqual([true, true, true]);
      expect(readLog(s.appServerLog).filter(r => r.method === 'thread/start')).toHaveLength(1);
      expect(readLog(s.appServerLog).filter(r => r.method === 'thread/resume')).toHaveLength(2);
      const beforeCrash = statSync(hostLog).size;
      process.kill(third.pid, 'SIGKILL');
      await waitFor(() => readFileSync(hostLog, 'utf8').slice(beforeCrash).includes('retry in'), 'backoff');
      const down = await s.cli(['down', 'hosty']);
      expect(down.stdout).toContain('Stopping recovery');
      const intent = path.join(s.runtimeDir, 'data', 'agents', 'hosty', 'host-autostart');
      expect(readFileSync(intent, 'utf8')).toBe('');
    } finally {
      await stopBackend();
    }
    const stopAgain = await startFixtureBackend(s);
    try {
      await new Promise(resolve => setTimeout(resolve, 1300));
      expect(await status()).toBeNull();
      expect(readLog(s.appServerLog).filter(r => r.dir === 'spawn')).toHaveLength(3);
    } finally {
      await stopAgain();
    }
  }, 45_000);

});
