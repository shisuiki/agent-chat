import { afterEach, describe, expect, test } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  drainRelayQueue,
  evaluateAgentRouting,
  handleMessage,
  hostSocketPath,
  relayQueue,
  resetRelayState,
  seedRelayState,
  setPushRelayTestHooks,
  setPushToTmuxForTest,
} from '../lib/push-relay-core.js';
import { CodexAgentHost, resolveHostConfig } from '../lib/codex-agent-host.js';

const HOST_AGENT = { name: 'hosty', server: null, tmux: null, type: 'codex', transport: 'codex-app-server' };
const TMUX_AGENT = { name: 'tmuxy', server: null, tmux: 'tmuxy:0.0' };
const cleanups = [];

function stubBackend(eventPosts) {
  return async (url, options = {}) => {
    if (String(url).endsWith('/api/delivery-events')) eventPosts.push(JSON.parse(options.body));
    return { ok: true, text: async () => '', json: async () => ({}) };
  };
}

function fakeHost(initialState = 'idle') {
  const host = { state: initialState, calls: [] };
  host.request = async (socketPath, payload) => {
    host.calls.push({ socketPath, payload });
    if (payload.op === 'status') return { ok: true, state: host.state, turnId: host.state === 'running' ? 'turn-1' : null };
    if (payload.op === 'deliver') {
      const action = host.state === 'idle' ? 'started' : 'queued';
      host.state = 'running';
      return { ok: true, action, turnId: 'turn-2' };
    }
    return { ok: false, error: 'unexpected op' };
  };
  host.delivers = () => host.calls.filter((call) => call.payload.op === 'deliver');
  return host;
}

afterEach(async () => {
  resetRelayState();
  setPushRelayTestHooks();
  while (cleanups.length) await cleanups.pop()();
});

describe('push relay transport seam', () => {
  test('routes app-server agents to their host socket and tmux agents to tmux unchanged', async () => {
    const eventPosts = [];
    const tmuxDelivered = [];
    const host = fakeHost('idle');
    seedRelayState({
      localAgentNames: ['tmuxy'],
      agents: [HOST_AGENT, TMUX_AGENT, { name: 'op', tmux: 'op:0.0' }],
      mcpSessions: ['hosty', 'tmuxy'],
    });
    // MCP liveness for the host agent comes from its mcp-server.pid like tmux agents.
    setPushRelayTestHooks({
      fetch: stubBackend(eventPosts),
      hostRequest: host.request,
      hostSocketExists: (socketPath) => socketPath === hostSocketPath('hosty'),
      readFileSync: (file) => {
        if (String(file).endsWith(path.join('agent_hosty', 'state', 'mcp-server.pid'))) return '4242';
        if (file === '/proc/4242/cmdline') return 'node\0/opt/agent-chat/mcp-server.js\0';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      killProcess: () => true,
    });
    setPushToTmuxForTest((target, payload) => {
      tmuxDelivered.push({ target, payload });
      return true;
    });

    expect(evaluateAgentRouting('hosty')).toMatchObject({ ok: true, transport: 'codex-app-server', target: hostSocketPath('hosty') });
    expect(evaluateAgentRouting('tmuxy')).toEqual({ ok: true, reason: 'legacy-no-server', server: null, target: 'tmuxy:0.0' });

    await handleMessage(JSON.stringify({
      id: 'msg_mixed',
      from: 'op',
      group: 'ops',
      type: 'request',
      priority: 'urgent',
      summary: 'Both of you: status please',
      mentions: ['hosty', 'tmuxy'],
    }));

    expect(tmuxDelivered).toHaveLength(1);
    expect(tmuxDelivered[0].target).toBe('tmuxy:0.0');
    expect(host.delivers()).toHaveLength(1);
    const [deliver] = host.delivers();
    expect(deliver.socketPath).toBe(hostSocketPath('hosty'));
    expect(deliver.payload.priority).toBe('urgent');
    expect(deliver.payload.text).toContain('Both of you: status please');
    expect(deliver.payload.text).toContain('post(group="ops"');
    expect(eventPosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'relay.delivered', agent: 'tmuxy', target: 'tmuxy:0.0' }),
      expect.objectContaining({
        type: 'relay.delivered',
        agent: 'hosty',
        target: hostSocketPath('hosty'),
        context: expect.objectContaining({ transport: 'codex-app-server', hostAction: 'started' }),
      }),
    ]));
  });

  test('idle gate uses host status: holds while running and drains one notification when idle', async () => {
    const eventPosts = [];
    const host = fakeHost('running');
    seedRelayState({ localAgentNames: [], agents: [HOST_AGENT, { name: 'op', tmux: 'op:0.0' }], mcpSessions: ['hosty'] });
    setPushRelayTestHooks({ fetch: stubBackend(eventPosts), hostRequest: host.request, hostSocketExists: () => true });
    setPushToTmuxForTest(() => { throw new Error('tmux must not be used for app-server agents'); });

    for (const id of ['msg_h1', 'msg_h2']) {
      await handleMessage(JSON.stringify({ id, from: 'op', to: 'hosty', type: 'request', summary: `work ${id}`, mentions: [] }));
    }
    expect(host.delivers()).toHaveLength(0);
    expect(relayQueue.get('hosty')).toHaveLength(2);
    expect(eventPosts.filter((event) => event.type === 'relay.held').map((event) => event.reason)).toEqual(['agent-active', 'agent-active']);

    await drainRelayQueue();
    expect(host.delivers()).toHaveLength(0);

    host.state = 'idle';
    await drainRelayQueue();
    expect(host.delivers()).toHaveLength(1);
    expect(host.delivers()[0].payload.text).toContain('work msg_h1');
    expect(relayQueue.get('hosty')).toHaveLength(1);

    await drainRelayQueue(); // host became running after the delivered turn
    expect(host.delivers()).toHaveLength(1);
    host.state = 'idle';
    await drainRelayQueue();
    expect(host.delivers().map((call) => call.payload.text.includes('work msg_h2'))).toEqual([false, true]);
    expect(relayQueue.has('hosty')).toBe(false);
  });

  test('local Matrix messages still go to the dashboard queue for tmux agents but to the relay for app-server agents', async () => {
    const eventPosts = [];
    const host = fakeHost('idle');
    seedRelayState({ localAgentNames: ['tmuxy'], agents: [HOST_AGENT, TMUX_AGENT], mcpSessions: ['hosty'] });
    setPushRelayTestHooks({ fetch: stubBackend(eventPosts), hostRequest: host.request, hostSocketExists: () => true });
    const tmuxDelivered = [];
    setPushToTmuxForTest((target) => { tmuxDelivered.push(target); return true; });

    await handleMessage(JSON.stringify({
      id: 'msg_matrix', from: 'human', group: 'room', type: 'human', priority: 'urgent', source: 'matrix',
      summary: 'hello both', mentions: ['hosty', 'tmuxy'],
    }));

    expect(tmuxDelivered).toEqual([]);
    expect(host.delivers()).toHaveLength(1);
    expect(eventPosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'relay.local_message_ignored', agent: 'tmuxy' }),
    ]));
    expect(eventPosts.some((event) => event.type === 'relay.local_message_ignored' && event.agent === 'hosty')).toBe(false);
  });

  test('does not route to an app-server agent whose host socket is absent', async () => {
    const eventPosts = [];
    const host = fakeHost('idle');
    seedRelayState({ localAgentNames: ['hosty'], agents: [HOST_AGENT], mcpSessions: [] });
    setPushRelayTestHooks({ fetch: stubBackend(eventPosts), hostRequest: host.request, hostSocketExists: () => false });
    setPushToTmuxForTest(() => { throw new Error('stale tmux session must not be used'); });

    await handleMessage(JSON.stringify({ id: 'msg_nohost', from: 'op', to: 'hosty', type: 'request', priority: 'urgent', summary: 'x', mentions: [] }));
    expect(host.calls).toEqual([]);
    expect(eventPosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'relay.not_routed', agent: 'hosty', reason: 'host-socket-missing' }),
    ]));
  });

  test('end to end: relay notification becomes a real turn in the host via the control socket', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acx-relay-'));
    const savedHome = process.env.AGENTCHAT_HOMEDIR;
    process.env.AGENTCHAT_HOMEDIR = root;
    const stateDir = path.join(root, 'agents', 'agent_hosty', 'state');
    const workdir = path.join(root, 'work');
    mkdirSync(workdir, { recursive: true });
    const resumeIdFile = path.join(root, 'resume-id');
    writeFileSync(resumeIdFile, '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0003\n');
    const wrapper = path.join(root, 'fake-codex');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve('tests/helpers/fake-codex-app-server.js')}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const logFile = path.join(root, 'app-server.jsonl');
    const host = new CodexAgentHost(resolveHostConfig({
      name: 'hosty', workdir, stateDir, resumeIdFile, codexCommand: wrapper, heartbeatIntervalMs: 0,
    }, {}), { env: { ...process.env, FAKE_APP_SERVER_LOG: logFile, FAKE_TURN_MS: '200' }, logger: { log() {}, warn() {} } });
    cleanups.push(async () => {
      await host.shutdown('test', { notifyBackend: false });
      if (savedHome === undefined) delete process.env.AGENTCHAT_HOMEDIR;
      else process.env.AGENTCHAT_HOMEDIR = savedHome;
      rmSync(root, { recursive: true, force: true });
    });
    await host.start();
    expect(hostSocketPath('hosty')).toBe(path.join(stateDir, 'host.sock'));

    const eventPosts = [];
    setPushRelayTestHooks({ fetch: stubBackend(eventPosts) });
    seedRelayState({ localAgentNames: [], agents: [HOST_AGENT, { name: 'op', tmux: 'op:0.0' }], mcpSessions: ['hosty'] });
    await handleMessage(JSON.stringify({ id: 'msg_e2e', from: 'op', to: 'hosty', type: 'request', summary: 'reply with PONG', mentions: [] }));

    const turnStarts = () => (existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '')
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      .filter((entry) => entry.dir === 'in' && entry.method === 'turn/start');
    expect(turnStarts()).toHaveLength(1);
    expect(turnStarts()[0].params.input[0].text).toContain('reply with PONG');
    expect(turnStarts()[0].params.input[0].text).toContain('send_message(to="op"');
    expect(eventPosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'relay.delivered', agent: 'hosty', messageId: 'msg_e2e' }),
    ]));
  });
});
