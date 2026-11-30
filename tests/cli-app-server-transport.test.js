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

function setupSandbox(name = 'hosty') {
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
  writeExecutable(path.join(fakeBin, 'loginctl'), `#!/bin/sh
printf 'loginctl %s\\n' "$*" >> "$FAKE_MANAGER_LOG"
echo "$FAKE_LINGER"
`);
  writeExecutable(path.join(fakeBin, 'systemctl'), `#!/bin/bash
set -eu
printf 'systemctl %s\\n' "$*" >> "$FAKE_MANAGER_LOG"
[[ "$1" == --user && "$FAKE_USER_BUS" == yes ]]
case "$2" in
  show|daemon-reload|reset-failed) exit 0 ;;
  is-failed) [[ "$FAKE_UNIT_FAILED" == yes ]] ;;
  is-active) echo active ;;
  disable) [[ "$3" == --now && "$FAKE_DISABLE" == yes ]] ;;
  enable)
    [[ "$3" == --now ]]
    if [[ "$FAKE_START" == fail ]]; then exit 1; fi
    if [[ "$FAKE_START" == crash ]]; then exit 0; fi
    state="$XDG_CONFIG_HOME/agentchat/hosts/\${4#agentchat-host@}"
    state="\${state%.service}"
    # The fixture's manager has no CLI login or proxy environment.
    env -i HOME="$HOME" PATH=/usr/bin:/bin FAKE_APP_SERVER_LOG="$FAKE_APP_SERVER_LOG" \
      FAKE_EXPECT_ENV="\${FAKE_EXPECT_ENV:-}" FAKE_THREAD_ID="$FAKE_THREAD_ID" FAKE_TURN_MS="$FAKE_TURN_MS" \
      bash -c 'set -ae; source "$1/host.env"; exec "$1/node" "$1/agent-host.js" --config "$1/host.json" --recover' _ "$state" \
      8>&- </dev/null >>"$state/host.log" 2>&1 &
    ;;
  *) exit 2 ;;
esac
`);
  const appServerLog = path.join(tmp, 'app-server.jsonl');
  const stateDir = path.join(homesDir, 'agents', 'agent_' + name, 'state');
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_RUNTIME_DIR: path.join(tmp, 'bus'),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-fixture-bus',
    FAKE_MANAGER_LOG: path.join(tmp, 'manager.log'),
    FAKE_LINGER: 'yes',
    FAKE_USER_BUS: 'yes',
    FAKE_START: 'ok',
    FAKE_UNIT_FAILED: 'no',
    FAKE_DISABLE: 'yes',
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
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  delete env.AGENTCHAT_LAUNCH_MODEL;
  delete env.AGENTCHAT_LAUNCH_EXTRA_ARGS;
  delete env.API_TOKEN;
  delete env.CODEX_HOME;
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

async function loopbackPort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function startFixtureBackend(s) {
  const backend = spawn(process.execPath, [path.join(REPO_ROOT, 'backend-v2.js')], {
    cwd: s.tmp, stdio: 'ignore',
    env: s.env,
  });
  const exited = once(backend, 'exit');
  try {
    await waitFor(() => fetch(s.env.AGENT_CHAT_API + '/health').then(r => r.ok, () => false), 'backend');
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
    if (process.platform === 'linux') expect(readFileSync(s.env.FAKE_MANAGER_LOG, 'utf8')).not.toContain('disable --now');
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
    expect(existsSync(s.env.FAKE_MANAGER_LOG)).toBe(false);
    expect(readLog(s.appServerLog).find(row => row.dir === 'spawn').envMatches).toBe(true);
    await s.cli(['down', 'hosty'], env);
  }, 30_000);

  test.skipIf(process.platform !== 'linux')('installs an independent boot-enabled unit, and disables it during restart', async () => {
    const name = 'host-y';
    const s = setupSandbox(name);
    const unit = 'agentchat-host@host\\x2dy.service';
    const names = path.join(s.env.XDG_CONFIG_HOME, 'systemd', 'user');
    const proxy = 'http://user:private@127.0.0.1:7890';
    const quoted = 'line 1\n $HOME "quoted" \\ ` ';
    s.env.FAKE_EXPECT_ENV = JSON.stringify({ HTTPS_PROXY: proxy, QUOTED: quoted });
    s.env.FAKE_TURN_MS = '0';
    await s.cli(['up', name, s.workdir, 'codex', '--transport', 'app-server',
      '--env', 'HTTPS_PROXY=' + proxy, '--env', 'QUOTED=' + quoted]);
    const content = readFileSync(path.join(names, 'agentchat-host@.service'), 'utf8');
    const instance = '%E/agentchat/hosts/%i';
    for (const setting of ['Type=exec', 'Restart=on-failure', 'RestartSec=5s', 'StartLimitIntervalSec=120',
      'StartLimitBurst=6', 'KillMode=control-group', 'WantedBy=default.target', 'EnvironmentFile=' + instance + '/host.env',
      `ExecStart=/usr/bin/env "${instance}/node" "${instance}/agent-host.js" --config "${instance}/host.json" --recover`]) {
      expect(content.split('\n')).toContain(setting);
    }
    // Verify the installed instance offline on Linux distributions that ship the unit verifier.
    await execFileAsync('systemd-analyze', ['--user', 'verify', path.join(names, unit)], { env: s.env })
      .catch(error => { if (error.code !== 'ENOENT') throw error; });
    expect(content).not.toContain(proxy);
    expect(statSync(path.join(s.stateDir, 'host.env')).mode & 0o777).toBe(0o600);
    expect(readLog(s.appServerLog).find(row => row.dir === 'spawn').envMatches).toBe(true);
    const calls = () => readFileSync(s.env.FAKE_MANAGER_LOG, 'utf8').trim().split('\n');
    expect(calls()[0]).toMatch(/^loginctl show-user \S+ --property=Linger --value$/);
    expect(calls().slice(1)).toEqual(['systemctl --user show --property=Version --value',
      'systemctl --user daemon-reload', 'systemctl --user enable --now ' + unit]);
    expect((await s.cli(['ls'])).stdout).toContain(unit + ' (active)');

    // The worker is already gone when down runs (systemd would be waiting for RestartSec).
    await sendHostRequest(path.join(s.stateDir, 'host.sock'), { op: 'stop' });
    await waitFor(() => !existsSync(path.join(s.stateDir, 'host.pid')), 'worker exit');
    await expect(s.cli(['down', name], { FAKE_DISABLE: 'no' })).rejects.toThrow();
    expect(readFileSync(path.join(s.stateDir, 'host.unit'), 'utf8').trim()).toBe(unit);
    await s.cli(['down', name]);
    expect(calls().at(-1)).toEqual('systemctl --user disable --now ' + unit);
    expect(existsSync(path.join(s.stateDir, 'host.unit'))).toBe(false);
  }, 45_000);

  test.skipIf(process.platform !== 'linux')('a backend restart leaves a running turn with the same host and app-server', async () => {
    const s = setupSandbox();
    const port = await loopbackPort();
    Object.assign(s.env, { AGENT_CHAT_BACKEND_PORT: String(port), AGENT_CHAT_API: `http://127.0.0.1:${port}`,
      API_TOKEN: 'fixture', AGENT_HOST_HEARTBEAT_INTERVAL_MS: '100' });
    const stopBackend = await startFixtureBackend(s);
    let turn;
    const status = () => sendHostRequest(path.join(s.stateDir, 'host.sock'), { op: 'status' });
    try {
      await s.cli(['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server']);
      turn = await status();
      expect(turn.state).toBe('running');
      expect(turn.turnId).toBeTruthy();
    } finally {
      await stopBackend();
    }
    const calls = readFileSync(s.env.FAKE_MANAGER_LOG, 'utf8');
    const restartedAt = Date.now();
    const stopAgain = await startFixtureBackend(s);
    try {
      await waitFor(async () => {
        const response = await fetch(s.env.AGENT_CHAT_API + '/api/agents/hosty', { headers: { Authorization: 'Bearer fixture' } });
        const agent = await response.json();
        return agent.activeNow && agent.lastSeen >= restartedAt;
      }, 'running host heartbeat after backend restart');
      expect(await status()).toMatchObject({
        state: 'running', pid: turn.pid, appServerPid: turn.appServerPid, turnId: turn.turnId, threadId: turn.threadId,
      });
      expect(readFileSync(s.env.FAKE_MANAGER_LOG, 'utf8')).toBe(calls);
    } finally {
      await stopAgain();
    }
    await sendHostRequest(path.join(s.stateDir, 'host.sock'), { op: 'interrupt' });
    await waitFor(async () => (await status()).state === 'idle', 'idle');
    await s.cli(['down', 'hosty']);
  }, 45_000);

  test.skipIf(process.platform !== 'linux')('retries a failed enable before the first thread is saved', async () => {
    const s = setupSandbox();
    const unit = 'agentchat-host@hosty.service';
    const flags = ['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server'];
    await expect(s.cli(flags, { FAKE_START: 'crash', FAKE_UNIT_FAILED: 'yes', AGENT_HOST_READY_TIMEOUT: '0' }))
      .rejects.toThrow(/failed during startup/);
    await expect(s.cli(['up', 'hosty'], { FAKE_START: 'fail' })).rejects.toThrow();
    expect(readLog(s.appServerLog)).toEqual([]);
    expect(readFileSync(path.join(s.stateDir, 'host.unit'), 'utf8').trim()).toBe(unit);
    await expect(s.cli(['up', 'hosty'], { FAKE_USER_BUS: 'no' })).rejects.toThrow(/loginctl enable-linger/);
    await s.cli(['up', 'hosty'], { FAKE_UNIT_FAILED: 'yes', FAKE_TURN_MS: '0' });
    const calls = readFileSync(s.env.FAKE_MANAGER_LOG, 'utf8').trim().split('\n');
    expect(calls.slice(-3)).toEqual(['systemctl --user reset-failed ' + unit,
      'systemctl --user daemon-reload', 'systemctl --user enable --now ' + unit]);
    await waitFor(() => readLog(s.appServerLog).some(row => row.method === 'turn/completed'), 'recovered thread');
    await s.cli(['down', 'hosty']);
  }, 30_000);

  test.skipIf(process.platform !== 'linux').each([
    ['no linger', { FAKE_LINGER: 'no' }], ['no user bus', { FAKE_USER_BUS: 'no' }],
  ])('starts detached with a linger warning and can stop with %s', async (_label, managerEnv) => {
    const s = setupSandbox();
    const env = { ...managerEnv, FAKE_TURN_MS: '0', FAKE_EXPECT_ENV: '{"https_proxy":"http://fixture"}' };
    const up = await s.cli(['up', 'hosty', s.workdir, 'codex', '--transport', 'app-server', '--env', 'https_proxy=http://fixture'], env);
    expect(up.stderr).toMatch(/starting detached.*loginctl enable-linger \S+/);
    expect(readLog(s.appServerLog).find(row => row.dir === 'spawn').envMatches).toBe(true);
    expect(existsSync(path.join(s.stateDir, 'host.unit'))).toBe(false);
    await s.cli(['down', 'hosty'], env);
    expect(readFileSync(s.env.FAKE_MANAGER_LOG, 'utf8')).not.toMatch(/daemon-reload|enable --now|disable --now/);
    expect(existsSync(path.join(s.stateDir, 'host.sock'))).toBe(false);
  }, 30_000);
});
