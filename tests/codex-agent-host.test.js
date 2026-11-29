import { afterEach, describe, expect, test } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { CodexAgentHost, HOST_EXIT_GAVE_UP, resolveHostConfig, sendHostRequest } from '../lib/codex-agent-host.js';

const FAKE_SERVER = path.resolve('tests/helpers/fake-codex-app-server.js');
const RESUME_ID = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
const cleanups = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function requests(file, method) {
  return readLog(file).filter((entry) => entry.dir === 'in' && entry.method === method);
}

function setupHost({ env = {}, resumeId = RESUME_ID, config = {} } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acx-host-'));
  const stateDir = path.join(root, 'state');
  const dataDir = path.join(root, 'data');
  const workdir = path.join(root, 'work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const resumeIdFile = path.join(dataDir, 'resume-id');
  if (resumeId) writeFileSync(resumeIdFile, `${resumeId}\n`);
  const wrapper = path.join(root, 'fake-codex');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SERVER}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const logFile = path.join(root, 'app-server.jsonl');
  const backendCalls = [];
  const fetchImpl = async (url, init) => {
    backendCalls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' };
  };
  const logs = [];
  const logger = { log: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const resolved = resolveHostConfig({
    name: 'alpha',
    workdir,
    stateDir,
    resumeIdFile,
    codexCommand: wrapper,
    codexArgs: ['-c', 'mcp_servers.agent-chat.command="node"'],
    backendUrl: 'http://backend.test',
    heartbeatIntervalMs: 0,
    restartBackoffMs: [30, 30, 30],
    maxConsecutiveFailures: 3,
    stableAfterMs: 60_000,
    requestTimeoutMs: 5_000,
    ...config,
  }, {});
  const host = new CodexAgentHost(resolved, {
    env: { ...process.env, FAKE_APP_SERVER_LOG: logFile, ...env },
    fetchImpl,
    logger,
  });
  const exitCodes = [];
  host.on('exit', (code) => exitCodes.push(code));
  cleanups.push(async () => {
    await host.shutdown('test-cleanup', { notifyBackend: false });
    rmSync(root, { recursive: true, force: true });
  });
  const ctl = (payload) => sendHostRequest(resolved.socketPath, payload);
  return { root, host, config: resolved, logFile, backendCalls, logs, exitCodes, ctl, resumeIdFile };
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

describe('codex app-server agent host', () => {
  test('initializes, resumes the saved thread with yolo settings and registers without tmux', async () => {
    const t = setupHost();
    await t.host.start();

    const log = readLog(t.logFile);
    const spawn = log.find((entry) => entry.dir === 'spawn');
    expect(spawn.argv).toEqual(['app-server', '-c', 'mcp_servers.agent-chat.command="node"']);
    expect(spawn.cwd).toBe(t.config.workdir);
    const methods = log.filter((entry) => entry.dir === 'in').map((entry) => entry.method);
    expect(methods.slice(0, 2)).toEqual(['initialize', 'initialized']);
    const [resume] = requests(t.logFile, 'thread/resume');
    expect(resume.params).toMatchObject({
      threadId: RESUME_ID,
      cwd: t.config.workdir,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
    });
    expect(requests(t.logFile, 'thread/start')).toHaveLength(0);

    const status = await t.ctl({ op: 'status' });
    expect(status).toMatchObject({ ok: true, state: 'idle', turnId: null, threadId: RESUME_ID, transport: 'codex-app-server' });

    const registration = t.backendCalls.find((call) => call.url === 'http://backend.test/api/agents');
    expect(registration.body).toMatchObject({ name: 'alpha', type: 'codex', tmux: null, transport: 'codex-app-server', hostPid: process.pid });
    await waitFor(() => t.backendCalls.some((call) => call.url.endsWith('/api/agents/alpha/host-heartbeat')), { label: 'heartbeat' });
  });

  test('fresh agent starts a thread, saves it as the resume id and runs the init prompt first', async () => {
    const threadId = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002';
    const t = setupHost({ resumeId: null, env: { FAKE_THREAD_ID: threadId }, config: { fresh: true, initPrompt: 'Your name is alpha.' } });
    await t.host.start();

    expect(readFileSync(t.resumeIdFile, 'utf-8').trim()).toBe(threadId);
    const [start] = requests(t.logFile, 'thread/start');
    expect(start.params).toMatchObject({ cwd: t.config.workdir, approvalPolicy: 'never', sandbox: 'danger-full-access' });
    const [turn] = await waitFor(() => {
      const turns = requests(t.logFile, 'turn/start');
      return turns.length ? turns : null;
    }, { label: 'init turn' });
    expect(turn.params.input).toEqual([{ type: 'text', text: 'Your name is alpha.', text_elements: [] }]);
  });

  test('deliver while idle starts a real turn; deliver while running queues and drains on completion', async () => {
    const t = setupHost({ env: { FAKE_TURN_MS: '400' } });
    await t.host.start();

    const first = await t.ctl({ op: 'deliver', text: 'first notification', priority: 'normal' });
    expect(first).toMatchObject({ ok: true, action: 'started' });
    expect(first.turnId).toBeTruthy();
    const running = await t.ctl({ op: 'status' });
    expect(running).toMatchObject({ state: 'running', turnId: first.turnId });

    const second = await t.ctl({ op: 'deliver', text: 'second notification', priority: 'high' });
    expect(second).toMatchObject({ ok: true, action: 'queued', queueLength: 1 });
    expect(requests(t.logFile, 'turn/start')).toHaveLength(1);

    const [firstTurn] = requests(t.logFile, 'turn/start');
    expect(firstTurn.params).toMatchObject({
      threadId: RESUME_ID,
      input: [{ type: 'text', text: 'first notification', text_elements: [] }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });

    const turns = await waitFor(() => {
      const list = requests(t.logFile, 'turn/start');
      return list.length === 2 ? list : null;
    }, { label: 'second turn' });
    expect(turns[1].params.input[0].text).toBe('second notification');
    const firstCompleted = readLog(t.logFile).find((entry) => entry.dir === 'out' && entry.method === 'turn/completed');
    expect(firstCompleted.params.turn.id).toBe(first.turnId);
    expect(turns[1].ts).toBeGreaterThanOrEqual(firstCompleted.ts);

    await waitFor(async () => (await t.ctl({ op: 'status' })).state === 'idle', { label: 'idle' });
    const heartbeats = t.backendCalls.filter((call) => call.url.endsWith('/host-heartbeat')).map((call) => call.body.state);
    expect(heartbeats).toContain('running');
  });

  test('urgent delivery steers the running turn with the expected turn id', async () => {
    const t = setupHost({ env: { FAKE_TURN_MS: '600' } });
    await t.host.start();
    const first = await t.ctl({ op: 'deliver', text: 'long task' });
    const urgent = await t.ctl({ op: 'deliver', text: 'stop and read inbox', priority: 'urgent' });
    expect(urgent).toMatchObject({ ok: true, action: 'steered', turnId: first.turnId });
    const [steer] = requests(t.logFile, 'turn/steer').filter((entry) => entry.params.expectedTurnId !== 'agent-chat-probe');
    expect(steer.params).toEqual({
      threadId: RESUME_ID,
      input: [{ type: 'text', text: 'stop and read inbox', text_elements: [] }],
      expectedTurnId: first.turnId,
    });
  });

  test('urgent delivery falls back to the front of the queue when turn/steer is unavailable', async () => {
    const t = setupHost({ env: { FAKE_TURN_MS: '300', FAKE_NO_STEER: '1' } });
    await t.host.start();
    expect(t.host.status().steerSupported).toBe(false);
    await t.ctl({ op: 'deliver', text: 'A' });
    expect(await t.ctl({ op: 'deliver', text: 'B' })).toMatchObject({ action: 'queued', queueLength: 1 });
    expect(await t.ctl({ op: 'deliver', text: 'C', priority: 'urgent' })).toMatchObject({ action: 'queued', queueLength: 2 });
    const turns = await waitFor(() => {
      const list = requests(t.logFile, 'turn/start');
      return list.length === 3 ? list : null;
    }, { label: 'three turns' });
    expect(turns.map((entry) => entry.params.input[0].text)).toEqual(['A', 'C', 'B']);
  });

  test('restarts a crashed app-server, resumes the same thread and redelivers the interrupted notification', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acx-crash-'));
    const crashFile = path.join(root, 'crash-next-turn');
    writeFileSync(crashFile, '1');
    cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
    const t = setupHost({ env: { FAKE_CRASH_ON_TURN_FILE: crashFile, FAKE_TURN_MS: '100' } });
    await t.host.start();

    const result = await t.ctl({ op: 'deliver', text: 'survive the crash' });
    expect(result).toMatchObject({ ok: true, action: 'queued' });
    await waitFor(() => readLog(t.logFile).filter((entry) => entry.dir === 'spawn').length === 2, { label: 'respawn' });
    const resumes = await waitFor(() => {
      const list = requests(t.logFile, 'thread/resume');
      return list.length === 2 ? list : null;
    }, { label: 'second resume' });
    expect(resumes.map((entry) => entry.params.threadId)).toEqual([RESUME_ID, RESUME_ID]);
    const pids = new Set(resumes.map((entry) => entry.pid));
    expect(pids.size).toBe(2);
    const turns = await waitFor(() => {
      const list = requests(t.logFile, 'turn/start');
      return list.length === 2 ? list : null;
    }, { label: 'redelivered turn' });
    expect(turns[1].params.input[0].text).toBe('survive the crash');
    expect(turns[1].pid).not.toBe(turns[0].pid);
    await waitFor(async () => (await t.ctl({ op: 'status' })).state === 'idle', { label: 'idle after restart' });
    expect(t.exitCodes).toEqual([]);
  });

  test('gives up after consecutive app-server failures and exits non-zero', async () => {
    const t = setupHost({ env: { FAKE_FAIL_START: '1' } });
    await t.host.start();
    await waitFor(() => t.exitCodes.length > 0, { label: 'exit' });
    expect(t.exitCodes).toEqual([HOST_EXIT_GAVE_UP]);
    expect(readLog(t.logFile).filter((entry) => entry.dir === 'spawn')).toHaveLength(3);
    expect(existsSync(t.config.socketPath)).toBe(false);
    expect(existsSync(t.config.pidFile)).toBe(false);
  });

  test('control socket is mode 600, interrupt ends the turn, stop refuses while busy then exits cleanly', async () => {
    const t = setupHost({ env: { FAKE_TURN_MS: '10000' } });
    await t.host.start();
    expect(statSync(t.config.socketPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(t.config.pidFile, 'utf-8').trim()).toBe(String(process.pid));

    const turn = await t.ctl({ op: 'deliver', text: 'busy work' });
    expect(await t.ctl({ op: 'stop', ifIdle: true })).toMatchObject({ ok: false, error: 'busy', state: 'running' });
    expect(await t.ctl({ op: 'interrupt' })).toMatchObject({ ok: true, interrupted: true, turnId: turn.turnId });
    await waitFor(async () => (await t.ctl({ op: 'status' })).state === 'idle', { label: 'idle after interrupt' });

    expect(await t.ctl({ op: 'stop', ifIdle: true })).toMatchObject({ ok: true, stopping: true });
    await waitFor(() => t.exitCodes.length > 0, { label: 'stop exit' });
    expect(t.exitCodes).toEqual([0]);
    expect(existsSync(t.config.socketPath)).toBe(false);
    const appServerPid = readLog(t.logFile).find((entry) => entry.dir === 'spawn').pid;
    expect(() => process.kill(appServerPid, 0)).toThrow();
  });

  test('refuses to start a second host on the same socket', async () => {
    const t = setupHost();
    await t.host.start();
    const second = new CodexAgentHost(t.config, { logger: { log() {}, warn() {} }, fetchImpl: t.host.fetchImpl });
    await expect(second.openSocket()).rejects.toThrow(/already listening/);
    expect((await t.ctl({ op: 'status' })).ok).toBe(true);
  });
});
