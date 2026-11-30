import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { restoreEnv, snapshotEnv } from './helpers/env.js';

const BRIDGE_PATH = path.resolve('bridge-matrix.js');
const BRIDGE_URL = pathToFileURL(BRIDGE_PATH).href;

function makeRuntimeDir(prefix) {
  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const matrixDir = path.join(runtimeDir, 'data', 'matrix');
  mkdirSync(matrixDir, { recursive: true });
  return { runtimeDir, matrixDir, statePath: path.join(matrixDir, 'bridge-state.json') };
}

const silentLogger = { error: () => {}, warn: () => {}, log: () => {} };

describe('bridge state persistence (cause 5: no silent state wipe)', () => {
  let runtimeDir;
  let loadBridgeStateFile;
  let writeBridgeStateFile;
  let BridgeStateLoadError;
  let envSnapshot;
  const cleanup = [];

  beforeAll(async () => {
    ({ runtimeDir } = makeRuntimeDir('bridge-state-persist-'));
    envSnapshot = snapshotEnv(['AGENT_CHAT_RUNTIME_DIR']);
    process.env.AGENT_CHAT_RUNTIME_DIR = runtimeDir;
    ({ loadBridgeStateFile, writeBridgeStateFile, BridgeStateLoadError } = await import(
      `${BRIDGE_URL}?state-persist=${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    ));
  });

  afterAll(() => {
    restoreEnv(envSnapshot);
    rmSync(runtimeDir, { recursive: true, force: true });
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  });

  test('atomic write keeps the previous good file as .bak and leaves no temp files', () => {
    const { runtimeDir: dir, statePath } = makeRuntimeDir('bridge-state-write-');
    cleanup.push(dir);

    writeBridgeStateFile(statePath, { version: 1, dmRooms: { 'dm:a:alice': '!one:test' } });
    expect(existsSync(`${statePath}.bak`)).toBe(false);
    writeBridgeStateFile(statePath, { version: 2, dmRooms: { 'dm:a:alice': '!two:test' } });

    expect(JSON.parse(readFileSync(statePath, 'utf-8')).version).toBe(2);
    expect(JSON.parse(readFileSync(`${statePath}.bak`, 'utf-8')).version).toBe(1);
    const leftovers = readdirSync(path.dirname(statePath)).filter(name => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  test('a truncated primary falls back to the backup instead of an empty state', () => {
    const { runtimeDir: dir, statePath } = makeRuntimeDir('bridge-state-truncated-');
    cleanup.push(dir);
    writeFileSync(`${statePath}.bak`, JSON.stringify({ agentTokens: { budget: 'tok' }, dmRooms: { 'dm:budget:alice': '!dm:test' } }));
    writeFileSync(statePath, '{"agentTokens": {"budget": "tok"}, "dmRo'); // crash mid-write

    const { state, source } = loadBridgeStateFile(statePath, { logger: silentLogger });

    expect(source).toBe('backup');
    expect(state.dmRooms).toEqual({ 'dm:budget:alice': '!dm:test' });
    expect(state.agentTokens).toEqual({ budget: 'tok' });
    const preserved = readdirSync(path.dirname(statePath)).filter(name => name.startsWith('bridge-state.json.corrupt-'));
    expect(preserved).toHaveLength(1);
  });

  test('an unreadable primary without a usable backup throws instead of returning empty state', () => {
    const { runtimeDir: dir, statePath } = makeRuntimeDir('bridge-state-nobackup-');
    cleanup.push(dir);
    writeFileSync(statePath, '');

    expect(() => loadBridgeStateFile(statePath, { logger: silentLogger })).toThrow(BridgeStateLoadError);

    writeFileSync(`${statePath}.bak`, 'not json either');
    expect(() => loadBridgeStateFile(statePath, { logger: silentLogger })).toThrow(/Refusing to start with an empty state/);
  });

  test('no state file at all is a fresh install', () => {
    const { runtimeDir: dir, statePath } = makeRuntimeDir('bridge-state-fresh-');
    cleanup.push(dir);

    const { state, source } = loadBridgeStateFile(statePath, { logger: silentLogger });

    expect(source).toBe('fresh');
    expect(state).toEqual({ botToken: null, agentTokens: {}, roomGroupMap: {}, groupRoomMap: {} });
  });

  test('bridge startup recovers dmRooms from the backup and rewrites the primary', async () => {
    const { runtimeDir: dir, statePath } = makeRuntimeDir('bridge-state-startup-recover-');
    cleanup.push(dir);
    const good = {
      botToken: null,
      agentTokens: {},
      roomGroupMap: {},
      groupRoomMap: {},
      dmRooms: { 'dm:budget:alice': '!dm-alice:test' },
      trustedManagedRooms: { '!dm-alice:test': { dm: 'dm:budget:alice', addedAt: 1 } },
    };
    writeFileSync(`${statePath}.bak`, JSON.stringify(good));
    writeFileSync(statePath, '{"botToken": nu');
    const env = snapshotEnv(['AGENT_CHAT_RUNTIME_DIR']);
    try {
      process.env.AGENT_CHAT_RUNTIME_DIR = dir;
      const { MatrixBridge } = await import(`${BRIDGE_URL}?state-recover=${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
      const bridge = new MatrixBridge();
      expect(bridge.getBridgeState().dmRooms).toEqual({ 'dm:budget:alice': '!dm-alice:test' });
      expect(JSON.parse(readFileSync(statePath, 'utf-8')).dmRooms).toEqual({ 'dm:budget:alice': '!dm-alice:test' });
      // The corrupt primary must not have been rotated over the good backup.
      expect(JSON.parse(readFileSync(`${statePath}.bak`, 'utf-8')).dmRooms).toEqual({ 'dm:budget:alice': '!dm-alice:test' });
    } finally {
      restoreEnv(env);
    }
  });

  test('bridge process exits non-zero (and leaves the file alone) when state and backup are both unreadable', () => {
    const { runtimeDir: dir, statePath } = makeRuntimeDir('bridge-state-exit-');
    cleanup.push(dir);
    writeFileSync(statePath, '{"dmRooms": {"dm:budget:alice": "!dm');
    writeFileSync(`${statePath}.bak`, '');

    const result = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(BRIDGE_URL)});`,
    ], {
      cwd: path.dirname(BRIDGE_PATH),
      env: { ...process.env, AGENT_CHAT_RUNTIME_DIR: dir, MATRIX_AUTO_AVATAR: 'false' },
      encoding: 'utf-8',
      timeout: 30_000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Refusing to start with an empty state');
    expect(readFileSync(statePath, 'utf-8')).toBe('{"dmRooms": {"dm:budget:alice": "!dm');
  });
});
