import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { restoreEnv, snapshotEnv } from './helpers/env.js';
import BotCommands from '../lib/bot-commands.js';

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
    m = u.match(/\/api\/agents\/([^/?]+)$/);
    if (m) return reply(200, { name: decodeURIComponent(m[1]), type: 'agent' });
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
        'dm:tau:Mallory': '!dm-tau-mallory-legacy:matrix.example.test', // pre-normalization key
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
    expect(fake.sendsTo(roomId)).toEqual([]);
    expect(bridge.postWarning).toHaveBeenCalledWith(expect.stringContaining('carol left the DM with scout; not re-inviting'));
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

  test('cause 1a: a DM the human created in their client is adopted and replies go there', async () => {
    const bridge = makeBridge();
    const humanRoom = '!frank-made-dm:matrix.example.test';
    fake.setMembers(humanRoom, { [mx('frank')]: 'join', [agentMx('ledger')]: 'join', [BOT]: 'join' });
    bridge.submitHumanMessage = vi.fn(async () => ({ id: 'msg-frank-1' }));

    await bridge.onRoomMessage(humanRoom, {
      event_id: '$frank-1',
      sender: mx('frank'),
      content: { msgtype: 'm.text', body: 'hi ledger, budget for Q3?' },
    });

    expect(bridge.submitHumanMessage).toHaveBeenCalledWith(humanRoom, expect.objectContaining({ from: 'frank', to: 'ledger' }));
    expect(persisted().dmRooms['dm:ledger:frank']).toBe(humanRoom);
    expect(persisted().dmLastRooms['dm:ledger:frank']).toBe(humanRoom);

    await bridge.onAgentMessage(agentMsg('m-f1', 'ledger', 'frank', { reply_to: 'msg-frank-1' }));
    await bridge.onAgentMessage(agentMsg('m-f2', 'ledger', 'frank'));

    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.calls.invites).toEqual([]);
    expect(fake.sendsTo(humanRoom)).toHaveLength(2);
    expect(bridge._upgradeLegacyDmRoom).not.toHaveBeenCalled(); // the human's own room is not renamed
  });

  test('cause 1b: a group room with a single agent is routed as the group, not as a DM', async () => {
    const bridge = makeBridge();
    const groupRoom = '!group-ops:matrix.example.test';
    fake.setMembers(groupRoom, { [mx('alice')]: 'join', [agentMx('sigma')]: 'join', [BOT]: 'join' });
    bridge.submitHumanMessage = vi.fn(async () => ({ id: 'msg-ops-1' }));

    await bridge.onRoomMessage(groupRoom, {
      event_id: '$ops-1',
      sender: mx('alice'),
      content: { msgtype: 'm.text', body: 'sigma please check the deploy' },
    });

    const payload = bridge.submitHumanMessage.mock.calls[0][1];
    expect(payload).toMatchObject({ from: 'alice', group: 'ops', source_room: groupRoom });
    expect(payload.to).toBeUndefined();
    expect(Object.values(persisted().dmRooms)).not.toContain(groupRoom);
    expect(persisted().dmLastRooms?.['dm:sigma:alice']).toBeUndefined();

    // Even if the agent answers privately with reply_to = the group message,
    // that private reply never lands in the group room.
    await bridge.onAgentMessage(agentMsg('m-s1', 'sigma', 'alice', { reply_to: 'msg-ops-1' }));
    expect(fake.sendsTo(groupRoom)).toEqual([]);
  });

  test('cause 1c: replies to a web/CLI human (operator) never create a Matrix room or invite', async () => {
    const bridge = makeBridge();
    bridge.callBackendApi = vi.fn(async () => ({
      id: 'msg-web-1', from: 'operator', to: 'kappa', group: null, source: 'web', sourceRoom: null,
    }));

    await bridge.onAgentMessage(agentMsg('m-o1', 'kappa', 'operator', { reply_to: 'msg-web-1' }));
    await bridge.onAgentMessage(agentMsg('m-o2', 'kappa', 'operator'));
    await bridge.onDmEnsure('kappa', 'operator', null); // bare unknown name: not enough to create

    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.calls.invites).toEqual([]);
    expect(fake.calls.sends).toEqual([]);
    expect(bridge.postWarning).toHaveBeenCalledWith(expect.stringContaining('operator is not a known Matrix user'));
    expect(persisted().dmRooms['dm:kappa:operator']).toBeUndefined();
  });

  test('replies go to the replied-to message\'s room first, then the room the human last used', async () => {
    const bridge = makeBridge();
    const roomA = '!erin-room-a:matrix.example.test';
    const roomB = '!erin-room-b:matrix.example.test';
    for (const room of [roomA, roomB]) {
      fake.setMembers(room, { [mx('erin')]: 'join', [agentMx('gamma')]: 'join', [BOT]: 'join' });
    }
    bridge.submitHumanMessage = vi.fn()
      .mockResolvedValueOnce({ id: 'msg-erin-a' })
      .mockResolvedValueOnce({ id: 'msg-erin-b' });

    await bridge.onRoomMessage(roomA, { event_id: '$ea', sender: mx('erin'), content: { msgtype: 'm.text', body: 'first' } });
    await bridge.onRoomMessage(roomB, { event_id: '$eb', sender: mx('erin'), content: { msgtype: 'm.text', body: 'second' } });
    expect(persisted().dmRooms['dm:gamma:erin']).toBe(roomA); // first room adopted, not overwritten
    expect(persisted().dmLastRooms['dm:gamma:erin']).toBe(roomB);

    await bridge.onAgentMessage(agentMsg('m-e1', 'gamma', 'erin', { reply_to: 'msg-erin-a' }));
    expect(fake.sendsTo(roomA)).toHaveLength(1);
    await bridge.onAgentMessage(agentMsg('m-e2', 'gamma', 'erin'));
    expect(fake.sendsTo(roomB)).toHaveLength(1);

    // A fresh bridge process (no in-memory routes) resolves reply_to via the backend record.
    const restarted = makeBridge();
    for (const room of [roomA, roomB]) {
      fake.setMembers(room, { [mx('erin')]: 'join', [agentMx('gamma')]: 'join', [BOT]: 'join' });
    }
    restarted.callBackendApi = vi.fn(async (_method, route) => (route === '/api/messages/msg-erin-a'
      ? { id: 'msg-erin-a', from: 'erin', to: 'gamma', group: null, source: 'matrix', sourceRoom: roomA, senderMxid: mx('erin') }
      : { error: 'not found' }));
    await restarted.onAgentMessage(agentMsg('m-e3', 'gamma', 'erin', { reply_to: 'msg-erin-a' }));
    expect(fake.sendsTo(roomA)).toHaveLength(1);
    expect(fake.calls.createRoom).toEqual([]);
  });

  test('cause 6: dm_ensure (full MXID) and replies (bare name, any case) share one key and one room', async () => {
    const bridge = makeBridge();
    const zoe = '@zoe:other.example';
    const groupRoom = '!group-ops:matrix.example.test';
    fake.setMembers(groupRoom, { [zoe]: 'join', [agentMx('delta')]: 'join', [agentMx('sigma')]: 'join', [BOT]: 'join' });
    bridge.submitHumanMessage = vi.fn(async () => ({ id: 'msg-zoe-1' }));
    // The bridge sees zoe (a federated user) speak once.
    await bridge.onRoomMessage(groupRoom, { event_id: '$z1', sender: zoe, content: { msgtype: 'm.text', body: 'hello all' } });

    await bridge.onDmEnsure('delta', 'zoe', zoe);
    await bridge.onAgentMessage(agentMsg('m-z1', 'delta', 'zoe'));
    await bridge.onAgentMessage(agentMsg('m-z2', 'delta', 'Zoe'));

    expect(fake.calls.createRoom).toHaveLength(1);
    const roomId = fake.calls.createRoom[0].roomId;
    expect(fake.calls.createRoom[0].body.invite).toContain(zoe); // real MXID, not @zoe:matrix.example.test
    expect(fake.calls.createRoom[0].body.invite).not.toContain(mx('zoe'));
    expect(persisted().dmRooms[`dm:delta:${zoe}`]).toBe(roomId);
    expect(fake.sendsTo(roomId)).toHaveLength(2);
    expect(persisted().humanMxids.zoe).toBe(zoe);
  });

  test('cause 6: !dm keys by the sender MXID, so later replies reuse that room', async () => {
    const bridge = makeBridge();
    const yuki = '@yuki:third.example';
    const groupRoom = '!group-ops:matrix.example.test';
    fake.setMembers(groupRoom, { [yuki]: 'join', [agentMx('kappa')]: 'join', [agentMx('sigma')]: 'join', [BOT]: 'join' });
    bridge.submitHumanMessage = vi.fn(async () => ({ id: 'msg-yuki-1' }));
    await bridge.onRoomMessage(groupRoom, { event_id: '$y1', sender: yuki, content: { msgtype: 'm.text', body: 'hi' } });
    const commands = new BotCommands({ botClient: fake.botClient, bridge, botUserId: BOT });

    await commands.cmdDm('!bot-dm-yuki:matrix.example.test', ['kappa'], 'yuki', yuki);
    await bridge.onAgentMessage(agentMsg('m-y1', 'kappa', 'yuki'));

    expect(fake.calls.createRoom).toHaveLength(1);
    expect(fake.calls.createRoom[0].body.invite).toContain(yuki);
    expect(fake.sendsTo(fake.calls.createRoom[0].roomId)).toHaveLength(1);
  });

  test('cause 6: a DM stored under a pre-normalization mixed-case key is reused', async () => {
    const bridge = makeBridge();
    const legacyRoom = '!dm-tau-mallory-legacy:matrix.example.test';
    fake.setMembers(legacyRoom, { [mx('mallory')]: 'join', [agentMx('tau')]: 'join', [BOT]: 'join' });

    await bridge.onAgentMessage(agentMsg('m-t1', 'tau', 'mallory'));

    expect(fake.calls.createRoom).toEqual([]);
    expect(fake.sendsTo(legacyRoom)).toHaveLength(1);
  });

  test('cause 6: a federated user with the same localpart cannot take over a local human', async () => {
    const bridge = makeBridge();
    const groupRoom = '!group-ops:matrix.example.test';
    const impostor = '@alice:evil.example';
    fake.setMembers(groupRoom, { [impostor]: 'join', [agentMx('sigma')]: 'join', [agentMx('kappa')]: 'join', [BOT]: 'join' });
    bridge.submitHumanMessage = vi.fn(async () => ({ id: 'msg-impostor-1' }));

    await bridge.onRoomMessage(groupRoom, { event_id: '$i1', sender: impostor, content: { msgtype: 'm.text', body: 'hi' } });

    expect(persisted().humanMxids.alice).toBe(mx('alice'));
  });
});
