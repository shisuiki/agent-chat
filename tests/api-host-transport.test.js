import { afterEach, describe, expect, test, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import path from 'path';
import { createBackendTestContext } from './helpers/backend-test-runtime.js';

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf-8'));
}

function noTmuxSessions(cmd, args) {
  if (cmd === 'tmux' && args[0] === 'list-panes') return { stdout: '' };
  if (cmd === 'pgrep') return { stdout: '' };
  throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
}

const HOST_REGISTRATION = {
  name: 'hosty',
  type: 'codex',
  tmux: null,
  transport: 'codex-app-server',
  server: null,
  workdir: '/tmp/hosty-work',
  hostPid: 4242,
};

describe('app-server host transport presence', () => {
  let context = null;

  afterEach(() => {
    vi.useRealTimers();
    context?.cleanup();
    context = null;
  });

  async function setup(seed = {}) {
    context = await createBackendTestContext('agent-chat-host-transport-test-', {
      agents: {
        tmuxy: { name: 'tmuxy', type: 'codex', kind: 'agent', online: true, manualDown: false, tmux: 'tmuxy:0.0', server: 'local' },
        ...(seed.agents || {}),
      },
      groups: {},
      env: { AGENT_HOST_HEARTBEAT_TTL_MS: '60000', ...(seed.env || {}) },
    });
    context.internals.setExecFileAsyncForTest(async (cmd, args) => noTmuxSessions(cmd, args));
    return context;
  }

  test('a registered, heartbeating app-server agent stays online without tmux while tmux agents keep the tmux rules', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await setup();

    const registered = await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);
    expect(registered.body.agent).toMatchObject({
      name: 'hosty', tmux: null, transport: 'codex-app-server', hostPid: 4242, online: true, state: 'online',
    });

    vi.setSystemTime(new Date('2026-01-01T00:00:20Z'));
    const heartbeat = await request(context.app).post('/api/agents/hosty/host-heartbeat').send({
      transport: 'codex-app-server', pid: 4242, state: 'running', turnId: 'turn-1',
      since: Date.parse('2026-01-01T00:00:05Z'), workspacePath: '/tmp/hosty-work',
    }).expect(200);
    expect(heartbeat.body.agent).toMatchObject({ online: true, tmux: null, activeNow: true, activeDurationSec: 15 });
    expect(heartbeat.body.agent.runtimeObservation).toMatchObject({ observerSource: 'host-heartbeat' });

    await context.internals.sweepLocalActivityDurationsForTest();

    const agents = readJson(path.join(context.runtimeDir, 'data', 'agents.json'));
    expect(agents.hosty).toMatchObject({ online: true, tmux: null, state: 'online', offlineReason: null, transport: 'codex-app-server' });
    // Control: the same sweep still takes a tmux agent offline when its pane is gone.
    expect(agents.tmuxy).toMatchObject({ online: false, tmux: null, offlineReason: 'tmux-missing:auto' });
    expect(agents.tmuxy).not.toHaveProperty('transport');

    const listed = await request(context.app).get('/api/agents/hosty').expect(200);
    expect(listed.body).toMatchObject({ online: true, activeNow: true, transport: 'codex-app-server' });
  });

  test('a stale host heartbeat detaches the agent; the next heartbeat re-attaches it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await setup({ env: { AGENT_HOST_HEARTBEAT_TTL_MS: '30000' } });
    await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);

    vi.setSystemTime(new Date('2026-01-01T00:00:25Z'));
    await context.internals.sweepLocalActivityDurationsForTest();
    expect(readJson(path.join(context.runtimeDir, 'data', 'agents.json')).hosty.online).toBe(true);

    vi.setSystemTime(new Date('2026-01-01T00:00:45Z'));
    await context.internals.sweepLocalActivityDurationsForTest();
    let hosty = readJson(path.join(context.runtimeDir, 'data', 'agents.json')).hosty;
    expect(hosty).toMatchObject({ online: false, state: 'offline', offlineReason: 'host-missing:auto', tmux: null });

    await request(context.app).post('/api/agents/hosty/host-heartbeat')
      .send({ transport: 'codex-app-server', pid: 4242, state: 'idle', since: Date.now() - 1_000 })
      .expect(200);
    hosty = readJson(path.join(context.runtimeDir, 'data', 'agents.json')).hosty;
    expect(hosty).toMatchObject({ online: true, state: 'online', offlineReason: null });
  });

  test('manual down is not undone by a late host heartbeat; re-registration brings it back', async () => {
    await setup();
    await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);
    await request(context.app).post('/api/agents/hosty/offline').send({ reason: 'agent-down', manualDown: true }).expect(200);
    await request(context.app).post('/api/agents/hosty/host-heartbeat').send({ transport: 'codex-app-server', state: 'idle' }).expect(200);
    let hosty = (await request(context.app).get('/api/agents/hosty').expect(200)).body;
    expect(hosty).toMatchObject({ online: false, manualDown: true, state: 'manual_down' });

    await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);
    hosty = (await request(context.app).get('/api/agents/hosty').expect(200)).body;
    expect(hosty).toMatchObject({ online: true, manualDown: false, state: 'online' });
  });

  test('MCP heartbeats and relay heartbeats never give an app-server agent a tmux target', async () => {
    await setup({
      agents: {
        remotehost: {
          name: 'remotehost', type: 'codex', kind: 'agent', online: true, manualDown: false, tmux: null,
          server: 'remote-1', transport: 'codex-app-server', hostPid: 7,
        },
      },
    });
    await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);
    await request(context.app).post('/api/agents/hosty/heartbeat').send({ mcpPresent: true, pid: 99 }).expect(200);
    let agents = readJson(path.join(context.runtimeDir, 'data', 'agents.json'));
    expect(agents.hosty).toMatchObject({ tmux: null, online: true });

    await request(context.app).post('/api/agents/remotehost/host-heartbeat').send({ transport: 'codex-app-server', state: 'idle' }).expect(200);
    await request(context.app).post('/api/servers/heartbeat').send({ server: 'remote-1', sessions: [], agents: [] }).expect(200);
    agents = readJson(path.join(context.runtimeDir, 'data', 'agents.json'));
    expect(agents.remotehost).toMatchObject({ online: true, tmux: null, offlineReason: null });
  });

  test('switching back to tmux clears the transport; host heartbeats for tmux agents are rejected', async () => {
    await setup();
    await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);
    const back = await request(context.app).post('/api/agents').send({ name: 'hosty', type: 'codex', tmux: 'hosty:0.0', server: null }).expect(200);
    expect(back.body.agent.tmux).toBe('hosty:0.0');
    expect(back.body.agent).not.toHaveProperty('transport');
    expect(back.body.agent).not.toHaveProperty('hostPid');

    const rejected = await request(context.app).post('/api/agents/hosty/host-heartbeat').send({ transport: 'codex-app-server' }).expect(409);
    expect(rejected.body.error).toBe('transport mismatch');
    await request(context.app).post('/api/agents').send({ ...HOST_REGISTRATION, transport: 'carrier-pigeon' }).expect(400);
  });

  test('backend push queue leaves app-server agents to push-relay instead of tmux typing', async () => {
    await setup();
    await request(context.app).post('/api/agents').send(HOST_REGISTRATION).expect(200);
    const result = await context.internals.pushNotifyForTest('hosty', { id: 'msg_x', from: 'op', to: 'hosty', type: 'request', summary: 'hi' });
    expect(result).toMatchObject({ ok: true, terminal: true, reason: 'host-transport-relay-expected' });
  });
});
