import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { restoreEnv, snapshotEnv } from './helpers/env.js';

// Regression tests for "the Matrix bridge keeps opening private (DM) rooms".
// A fake homeserver (global fetch + botClient) records every createRoom,
// invite and send so each test can assert exactly which rooms were touched.

const SERVER = 'matrix.example.test';
const BOT = `@agent-bridge:${SERVER}`;
const mx = (localpart) => `@${localpart}:${SERVER}`;
const agentMx = (name) => `@ac_${name}:${SERVER}`;
const AGENTS = ['budget', 'ledger', 'scout', 'relay', 'alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma', 'tau', 'kappa'];

function createFakeMatrix({ createDelayMs = 10 } = {}) {
  const calls = { createRoom: [], invites: [], sends: [], joins: [] };
  const rooms = new Map(); // roomId -> Map(mxid -> membership)
  let seq = 0;
  const memberMap = (roomId) => {
    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    return rooms.get(roomId);
  };
  const reply = (status, data) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  });
  const fetchImpl = vi.fn(async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (u.endsWith('/_matrix/client/v3/createRoom')) {
      await new Promise(resolve => setTimeout(resolve, createDelayMs));
      const roomId = `!created-${++seq}:${SERVER}`;
      calls.createRoom.push({ roomId, body });
      for (const invitee of body?.invite || []) memberMap(roomId).set(invitee, 'invite');
      return reply(200, { room_id: roomId });
    }
    let m = u.match(/\/rooms\/([^/]+)\/invite$/);
    if (m) {
      const roomId = decodeURIComponent(m[1]);
      calls.invites.push({ roomId, userId: body?.user_id });
      memberMap(roomId).set(body?.user_id, 'invite');
      return reply(200, {});
    }
    m = u.match(/\/join\/([^/?]+)/);
    if (m) {
      const roomId = decodeURIComponent(m[1]);
      calls.joins.push({ roomId });
      return reply(200, { room_id: roomId });
    }
    m = u.match(/\/rooms\/([^/]+)\/send\/m\.room\.message\//);
    if (m) {
      const roomId = decodeURIComponent(m[1]);
      calls.sends.push({ roomId, body });
      return reply(200, { event_id: `$evt-${calls.sends.length}` });
    }
    if (/\/state\/m\.room\.name/.test(u)) {
      return method === 'GET' ? reply(200, { name: 'DM: someone' }) : reply(200, {});
    }
    return reply(404, { errcode: 'M_UNRECOGNIZED', error: `unexpected ${method} ${u}` });
  });
  const botClient = {
    getJoinedRoomMembers: vi.fn(async (roomId) => [...memberMap(roomId).entries()]
      .filter(([, membership]) => membership === 'join')
      .map(([userId]) => userId)),
    getRoomStateEvent: vi.fn(async (roomId, type, stateKey) => {
      const membership = type === 'm.room.member' ? memberMap(roomId).get(stateKey) : null;
      if (!membership) {
        const error = new Error('M_NOT_FOUND: Event not found');
        error.statusCode = 404;
        error.errcode = 'M_NOT_FOUND';
        throw error;
      }
      return { membership };
    }),
    sendMessage: vi.fn(async () => '$notice'),
  };
  return {
    calls,
    fetchImpl,
    botClient,
    setMembers(roomId, entries) {
      for (const [userId, membership] of Object.entries(entries)) memberMap(roomId).set(userId, membership);
    },
    sendsTo(roomId) {
      return calls.sends.filter(s => s.roomId === roomId);
    },
  };
}

function agentMsg(id, from, to, extra = {}) {
  return { id, from, to, type: 'reply', summary: `reply ${id}`, full: '', ...extra };
}

describe('Matrix bridge DM room routing', () => {
  let runtimeDir;
  let statePath;
  let MatrixBridge;
  let envSnapshot;
  let fake;

  beforeAll(async () => {
    runtimeDir = mkdtempSync(path.join(os.tmpdir(), 'bridge-dm-routing-'));
    const matrixDir = path.join(runtimeDir, 'data', 'matrix');
    mkdirSync(matrixDir, { recursive: true });
    statePath = path.join(matrixDir, 'bridge-state.json');
    writeFileSync(statePath, JSON.stringify({
      botToken: 'bot-token',
      agentTokens: Object.fromEntries(AGENTS.map(name => [name, `tok-${name}`])),
      roomGroupMap: { '!group-ops:matrix.example.test': 'ops' },
      groupRoomMap: { ops: '!group-ops:matrix.example.test' },
      dmRooms: {
        'dm:scout:carol': '!dm-scout-carol:matrix.example.test',
        'dm:relay:dave': '!dm-relay-dave:matrix.example.test',
        'dm:omega:mallory': '!dm-omega-mallory:matrix.example.test',
      },
      // Humans the bridge has seen on Matrix before (cause 6 bookkeeping).
      humanMxids: {
        alice: mx('alice'),
        carol: mx('carol'),
        dave: mx('dave'),
        erin: mx('erin'),
        frank: mx('frank'),
        mallory: mx('mallory'),
      },
    }, null, 2));
    envSnapshot = snapshotEnv([
      'AGENT_CHAT_RUNTIME_DIR',
      'MATRIX_HOMESERVER',
      'MATRIX_SERVER_NAME',
      'MATRIX_TRUST_MODE',
      'MATRIX_AUTO_AVATAR',
      'MATRIX_GREETING_MXIDS',
    ]);
    process.env.AGENT_CHAT_RUNTIME_DIR = runtimeDir;
    process.env.MATRIX_HOMESERVER = `https://${SERVER}`;
    process.env.MATRIX_SERVER_NAME = SERVER;
    process.env.MATRIX_TRUST_MODE = 'audit';
    process.env.MATRIX_AUTO_AVATAR = 'false';
    delete process.env.MATRIX_GREETING_MXIDS;
    const bridgeUrl = pathToFileURL(path.resolve('bridge-matrix.js')).href;
    ({ MatrixBridge } = await import(`${bridgeUrl}?dm-routing=${Date.now()}-${Math.random().toString(36).slice(2, 10)}`));
  });

  afterAll(() => {
    restoreEnv(envSnapshot);
    rmSync(runtimeDir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeBridge(options = {}) {
    fake = createFakeMatrix(options);
    vi.stubGlobal('fetch', fake.fetchImpl);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bridge = new MatrixBridge();
    bridge.botUserId = BOT;
    bridge.botClient = fake.botClient;
    for (const name of AGENTS) bridge.addKnownAgent(name);
    bridge.postWarning = vi.fn();
    bridge.callBackendApi = vi.fn(async () => ({ error: 'not found' }));
    bridge._upgradeLegacyDmRoom = vi.fn(async () => {});
    return bridge;
  }

  const persisted = () => JSON.parse(readFileSync(statePath, 'utf-8'));

  test('cause 3: concurrent sends, dm_ensure and !dm for one pair create exactly one room', async () => {
    const bridge = makeBridge({ createDelayMs: 25 });

    await Promise.all([
      bridge.onAgentMessage(agentMsg('m-c1', 'budget', 'alice')),
      bridge.onAgentMessage(agentMsg('m-c2', 'budget', 'alice')),
      bridge.onDmEnsure('budget', 'alice', mx('alice')),
      bridge.ensureHumanDmRoom('budget', 'alice'),
      bridge.onAgentMessage(agentMsg('m-c3', 'budget', 'alice')),
    ]);

    expect(fake.calls.createRoom).toHaveLength(1);
    const roomId = fake.calls.createRoom[0].roomId;
    expect(fake.calls.createRoom[0].body.invite).toContain(mx('alice'));
    expect(fake.sendsTo(roomId)).toHaveLength(3);
    expect(fake.calls.sends.every(s => s.roomId === roomId)).toBe(true);
    expect(persisted().dmRooms['dm:budget:alice']).toBe(roomId);
  });

  test('cause 3: agent↔agent mirroring goes through the same lock (one SPY room)', async () => {
    const bridge = makeBridge({ createDelayMs: 25 });

    await Promise.all([
      bridge.onAgentMessage(agentMsg('m-a1', 'alpha', 'beta')),
      bridge.onAgentMessage(agentMsg('m-a2', 'beta', 'alpha')),
      bridge.onAgentMessage(agentMsg('m-a3', 'alpha', 'beta')),
    ]);

    expect(fake.calls.createRoom).toHaveLength(1);
    expect(fake.calls.createRoom[0].body.name).toBe('SPY: alpha ↔ beta');
    expect(fake.calls.sends).toHaveLength(3);
    expect(persisted().dmRooms['alpha:beta']).toBe(fake.calls.createRoom[0].roomId);
  });

  test('cause 2: a reply into an existing DM never re-invites the human', async () => {
    const bridge = makeBridge();
    const roomId = '!dm-relay-dave:matrix.example.test';
    fake.setMembers(roomId, { [agentMx('relay')]: 'join', [BOT]: 'join', [mx('dave')]: 'invite' });

    await bridge.onAgentMessage(agentMsg('m-r1', 'relay', 'dave'));
    await bridge.onAgentMessage(agentMsg('m-r2', 'relay', 'dave'));

    expect(fake.calls.invites).toEqual([]);
    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.sendsTo(roomId)).toHaveLength(2);
  });

  test('cause 2: a human who left is not re-invited and gets no replacement room; !dm/dm_ensure reopens', async () => {
    const bridge = makeBridge();
    const roomId = '!dm-scout-carol:matrix.example.test';
    fake.setMembers(roomId, { [agentMx('scout')]: 'join', [BOT]: 'join', [mx('carol')]: 'leave' });

    await bridge.onAgentMessage(agentMsg('m-l1', 'scout', 'carol'));
    await bridge.onAgentMessage(agentMsg('m-l2', 'scout', 'carol'));

    expect(fake.calls.invites).toEqual([]);
    expect(fake.calls.createRoom).toEqual([]);
    expect(persisted().dmRooms['dm:scout:carol']).toBe(roomId);

    await bridge.onDmEnsure('scout', 'carol', mx('carol'));

    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.calls.invites).toEqual([{ roomId, userId: mx('carol') }]);
  });

  test('cause 4: a blocked alert for a human without a Matrix room creates nothing', async () => {
    const bridge = makeBridge();
    bridge.sendDeliveryNotice = vi.fn(async () => {});

    await bridge.onAgentBlocked({
      agent: 'ledger',
      reason: 'permission-prompt',
      targets: [
        { human: 'operator', humanId: null, roomId: null, group: null, pending: true },
        { human: 'erin', humanId: mx('erin'), roomId: null, group: null, pending: true },
      ],
    });

    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.calls.invites).toEqual([]);
    expect(bridge.sendDeliveryNotice).not.toHaveBeenCalled();
  });

  test('cause 4: a blocked alert posts into the existing DM room for that human', async () => {
    const bridge = makeBridge();
    bridge.sendDeliveryNotice = vi.fn(async () => {});

    await bridge.onAgentBlocked({
      agent: 'omega',
      reason: 'plan-mode',
      targets: [{ human: 'mallory', humanId: mx('mallory'), roomId: null, pending: false }],
    });

    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.calls.invites).toEqual([]);
    expect(bridge.sendDeliveryNotice).toHaveBeenCalledWith(
      '!dm-omega-mallory:matrix.example.test',
      expect.stringContaining('Agent @omega appears blocked (plan-mode)')
    );
  });
});
