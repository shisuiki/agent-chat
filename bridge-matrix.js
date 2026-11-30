import {
  MatrixClient,
  SimpleFsStorageProvider,
} from 'matrix-bot-sdk';
import { createHash } from 'crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { execFile } from 'child_process';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import EventSource from './lib/eventsource-mini.js';
import BotCommands from './lib/bot-commands.js';
import { assertRuntimeDir } from './lib/runtime-dir-guard.js';
import { NotificationRouter } from './lib/notification-router.js';

const __filename = fileURLToPath(import.meta.url);
const execFileAsync = promisify(execFile);
let execFileAsyncImpl = execFileAsync;
let EventSourceImpl = EventSource;
const REPO_ROOT = path.dirname(__filename);
const RUNTIME_ROOT = (() => {
  const raw = String(process.env.AGENT_CHAT_RUNTIME_DIR || '').trim();
  return raw ? path.resolve(raw) : REPO_ROOT;
})();
assertRuntimeDir(RUNTIME_ROOT);
// ── Configuration ─────────────────────────────────────────────────────
const HOMESERVER = process.env.MATRIX_HOMESERVER || 'https://matrix.example.com';
const REGISTRATION_TOKEN = (process.env.MATRIX_REG_TOKEN || '').trim();
const DEFAULT_BACKEND_PORT_RAW = Number.parseInt(process.env.AGENT_CHAT_BACKEND_PORT || '8090', 10);
const DEFAULT_BACKEND_PORT = Number.isFinite(DEFAULT_BACKEND_PORT_RAW) && DEFAULT_BACKEND_PORT_RAW > 0
  ? DEFAULT_BACKEND_PORT_RAW
  : 8090;
const BACKEND_URL = (process.env.AGENT_CHAT_API || `http://127.0.0.1:${DEFAULT_BACKEND_PORT}`).trim().replace(/\/$/, '');
const BACKEND_FETCH_TIMEOUT_MS_RAW = Number.parseInt(process.env.AGENT_CHAT_BACKEND_FETCH_TIMEOUT_MS || '12000', 10);
const BACKEND_FETCH_TIMEOUT_MS = Number.isFinite(BACKEND_FETCH_TIMEOUT_MS_RAW) && BACKEND_FETCH_TIMEOUT_MS_RAW > 0
  ? BACKEND_FETCH_TIMEOUT_MS_RAW
  : 12000;
const BACKEND_FETCH_RETRY_DELAY_MS_RAW = Number.parseInt(process.env.AGENT_CHAT_BACKEND_FETCH_RETRY_DELAY_MS || '2500', 10);
const BACKEND_FETCH_RETRY_DELAY_MS = Number.isFinite(BACKEND_FETCH_RETRY_DELAY_MS_RAW) && BACKEND_FETCH_RETRY_DELAY_MS_RAW > 0
  ? BACKEND_FETCH_RETRY_DELAY_MS_RAW
  : 2500;
function normalizeBaseUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.replace(/\/+$/, '');
}

function appendMsgPath(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return '';
  return normalized.endsWith('/msg') ? normalized : `${normalized}/msg`;
}

function resolveMessageBaseUrl(env = process.env) {
  const webBase = normalizeBaseUrl(env.AGENT_CHAT_WEB_URL);
  if (webBase) return appendMsgPath(webBase);

  const legacyMsgBase = normalizeBaseUrl(env.MSG_BASE_URL);
  if (legacyMsgBase) return legacyMsgBase;

  const webPortRaw = Number.parseInt(env.AGENT_CHAT_WEB_PORT || '8084', 10);
  const webPort = Number.isFinite(webPortRaw) && webPortRaw > 0 ? webPortRaw : 8084;
  return `http://127.0.0.1:${webPort}/msg`;
}

const MSG_BASE_URL = resolveMessageBaseUrl();

function buildMessageUrl(messageId, viewToken = null, baseUrl = MSG_BASE_URL) {
  const id = String(messageId || '').trim();
  const base = `${normalizeBaseUrl(baseUrl)}/${encodeURIComponent(id)}`;
  const token = String(viewToken || '').trim();
  return token ? `${base}?view=${encodeURIComponent(token)}` : base;
}

const BOT_USERNAME = (process.env.MATRIX_BOT_USERNAME || 'agent-bridge').trim();
const BOT_PASSWORD = (process.env.MATRIX_BOT_PASSWORD || '').trim();
const AGENT_PREFIX = (process.env.MATRIX_AGENT_PREFIX || 'ac_').trim(); // Matrix usernames: ac_agentname
const MATRIX_SERVER_NAME = (process.env.MATRIX_SERVER_NAME || new URL(HOMESERVER).host).trim();
const AGENT_PASSWORD_SECRET = (process.env.MATRIX_AGENT_PASSWORD_SECRET || '').trim();
const AGENT_PASSWORD_TEMPLATE = (process.env.MATRIX_AGENT_PASSWORD_TEMPLATE || '').trim();
const ALLOW_LEGACY_AGENT_PASSWORD = (process.env.MATRIX_ALLOW_LEGACY_AGENT_PASSWORD || 'false').trim().toLowerCase() === 'true';
const AUTO_AVATAR_ENABLED = (process.env.MATRIX_AUTO_AVATAR || 'false').trim().toLowerCase() === 'true';
const MATRIX_GREETING_MXIDS = new Set(
  (process.env.MATRIX_GREETING_MXIDS || '').split(',').map(s => s.trim()).filter(Boolean)
);
const DATA_DIR = path.join(RUNTIME_ROOT, 'data', 'matrix');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const MATRIX_MEDIA_CACHE_MAX_BYTES_RAW = Number.parseInt(process.env.MATRIX_MEDIA_CACHE_MAX_BYTES || String(16 * 1024 * 1024), 10);
const MATRIX_MEDIA_CACHE_MAX_BYTES = Number.isFinite(MATRIX_MEDIA_CACHE_MAX_BYTES_RAW) && MATRIX_MEDIA_CACHE_MAX_BYTES_RAW > 0
  ? MATRIX_MEDIA_CACHE_MAX_BYTES_RAW
  : 16 * 1024 * 1024;
const AGENT_META_ROOT = path.join(RUNTIME_ROOT, 'data', 'agents');
const AGENT_AVATAR_STYLE_VERSION = 2;

// ── Warning storm protection ─────────────────────────────────────────
const WARNING_DEDUPE_WINDOW_MS_RAW = Number.parseInt(process.env.BRIDGE_WARNING_DEDUPE_WINDOW_MS || '300000', 10);
const WARNING_DEDUPE_WINDOW_MS = Number.isFinite(WARNING_DEDUPE_WINDOW_MS_RAW) && WARNING_DEDUPE_WINDOW_MS_RAW > 0
  ? WARNING_DEDUPE_WINDOW_MS_RAW
  : 300_000; // 5 minutes default
const WARNING_CB_THRESHOLD = 3;     // consecutive failures before circuit opens
const WARNING_CB_COOLDOWN_MS = 60_000; // 1 minute cooldown when circuit is open
const SYSTEM_INFO_ALERT_SEVERITY_MAP = {
  swap_high: 'critical',
  server_offline: 'critical',
  agent_blocked: 'warning',
  mcp_missing: 'warning',
  agent_offline: 'warning',
  resource_alert: 'warning',
  agent_rule: 'warning',
  bridge_warning: 'warning',
  mcp_recovered: 'info',
  swap_clear: 'info',
  server_takeover: 'info',
};
const SYSTEM_INFO_WARNING_COOLDOWN_MS_RAW = Number.parseInt(process.env.BRIDGE_SYSTEM_INFO_WARNING_COOLDOWN_MS || '300000', 10);
const SYSTEM_INFO_WARNING_COOLDOWN_MS = Number.isFinite(SYSTEM_INFO_WARNING_COOLDOWN_MS_RAW) && SYSTEM_INFO_WARNING_COOLDOWN_MS_RAW > 0
  ? SYSTEM_INFO_WARNING_COOLDOWN_MS_RAW
  : 300_000;
const OWNER_LOCK_PATH = path.join(DATA_DIR, 'bridge-owner.lock');

// ── Room trust boundary (5.8.1) ─────────────────────────────────────
const MATRIX_TRUST_MODE = (process.env.MATRIX_TRUST_MODE || 'audit').trim().toLowerCase();
const MATRIX_TRUSTED_ROOM_IDS = new Set(
  (process.env.MATRIX_TRUSTED_ROOM_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
);
const MATRIX_TRUSTED_INVITER_MXIDS = new Set(
  (process.env.MATRIX_TRUSTED_INVITER_MXIDS || '').split(',').map(s => s.trim()).filter(Boolean)
);
const MATRIX_OPERATOR_MXIDS = new Set(
  (process.env.MATRIX_OPERATOR_MXIDS || '').split(',').map(s => s.trim()).filter(Boolean)
);

mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(MEDIA_DIR, { recursive: true });

function safeReadJsonFile(filePath, fallback = null) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

function detectLauncherTag() {
  if (String(process.env.TMUX || '').trim()) return 'tmux';
  if (String(process.env.JOURNAL_STREAM || '').trim() || String(process.env.INVOCATION_ID || '').trim()) return 'systemd';
  return 'unknown';
}

function readProcCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\u0000/g, ' ').trim();
  } catch {
    return null;
  }
}

function readProcCwd(pid) {
  try {
    return path.resolve(readlinkSync(`/proc/${pid}/cwd`));
  } catch {
    return null;
  }
}

function isLiveBridgeOwner(meta) {
  const pid = Number(meta?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const cmdline = readProcCmdline(pid);
  if (!cmdline || !cmdline.includes('bridge-matrix.js')) return false;
  const ownerRuntimeRoot = typeof meta?.runtimeRoot === 'string' ? path.resolve(meta.runtimeRoot) : null;
  return !ownerRuntimeRoot || ownerRuntimeRoot === RUNTIME_ROOT;
}

function summarizeOwner(meta) {
  if (!meta || typeof meta !== 'object') return 'unknown owner';
  const pid = Number.isInteger(Number(meta.pid)) ? Number(meta.pid) : null;
  const launcher = typeof meta.launcher === 'string' ? meta.launcher : 'unknown';
  const cwd = typeof meta.cwd === 'string' ? meta.cwd : 'unknown';
  const startedAt = typeof meta.startedAt === 'string' ? meta.startedAt : 'unknown';
  return `pid=${pid ?? 'unknown'} launcher=${launcher} cwd=${cwd} startedAt=${startedAt}`;
}

function writeOwnerLock(fd, meta) {
  writeFileSync(fd, `${JSON.stringify(meta, null, 2)}\n`, 'utf-8');
}

function buildOwnerLockMeta() {
  return {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    cwd: process.cwd(),
    procCwd: readProcCwd(process.pid),
    runtimeRoot: RUNTIME_ROOT,
    hostname: os.hostname(),
    launcher: detectLauncherTag(),
  };
}

function acquireBridgeOwnership() {
  const ownerMeta = buildOwnerLockMeta();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd = null;
    try {
      fd = openSync(OWNER_LOCK_PATH, 'wx');
      writeOwnerLock(fd, ownerMeta);
      closeSync(fd);
      return ownerMeta;
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
      if (error?.code !== 'EEXIST') throw error;
      const existing = safeReadJsonFile(OWNER_LOCK_PATH, null);
      if (isLiveBridgeOwner(existing)) {
        throw new Error(`duplicate bridge owner for runtime root ${RUNTIME_ROOT}; existing ${summarizeOwner(existing)}`);
      }
      try {
        unlinkSync(OWNER_LOCK_PATH);
      } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError;
      }
      console.warn(`[bridge-owner-lock] recovered stale owner lock for runtime root ${RUNTIME_ROOT}`);
    }
  }
  throw new Error(`failed to acquire bridge owner lock for runtime root ${RUNTIME_ROOT}`);
}

function releaseBridgeOwnership(expectedMeta) {
  const existing = safeReadJsonFile(OWNER_LOCK_PATH, null);
  if (!existing || Number(existing?.pid) !== process.pid) return;
  if (expectedMeta && String(existing.runtimeRoot || '') !== String(expectedMeta.runtimeRoot || '')) return;
  try {
    unlinkSync(OWNER_LOCK_PATH);
  } catch {}
}

let bridgeOwnerMeta = null;
try {
  bridgeOwnerMeta = acquireBridgeOwnership();
} catch (error) {
  console.error(`[bridge-owner-lock] startup rejected: ${error?.message || error}`);
  process.exit(1);
}
process.on('exit', () => releaseBridgeOwnership(bridgeOwnerMeta));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    releaseBridgeOwnership(bridgeOwnerMeta);
    process.exit(0);
  });
}

// ── State persistence ─────────────────────────────────────────────────
// bridge-state.json holds every agent token and every room/DM mapping. Losing
// it silently (old behaviour: any parse error → empty state) made the bridge
// recreate every DM room and re-greet every human. Now:
//   - writes are atomic (temp file + fsync + rename), and the previous good
//     file is kept as bridge-state.json.bak;
//   - an unreadable primary falls back to the backup (the bad bytes are kept
//     aside as bridge-state.json.corrupt-<ts>);
//   - if neither can be read the bridge refuses to start instead of running
//     with an empty state. Only "no file at all" starts fresh.
const STATE_PATH = path.join(DATA_DIR, 'bridge-state.json');

export class BridgeStateLoadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BridgeStateLoadError';
  }
}

function emptyBridgeState() {
  return { botToken: null, agentTokens: {}, roomGroupMap: {}, groupRoomMap: {} };
}

function readBridgeStateJson(filePath) {
  const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('state file is not a JSON object');
  }
  for (const field of ['agentTokens', 'roomGroupMap', 'groupRoomMap']) {
    if (!parsed[field] || typeof parsed[field] !== 'object') parsed[field] = {};
  }
  return parsed;
}

/**
 * Load bridge state from `statePath`, falling back to `<statePath>.bak`.
 * Returns { state, source } where source is 'primary' | 'backup' | 'fresh'.
 * Throws BridgeStateLoadError when a state file exists but neither it nor the
 * backup can be read — the caller must not continue with an empty state.
 */
export function loadBridgeStateFile(statePath, { backupPath = `${statePath}.bak`, logger = console } = {}) {
  let primaryError;
  try {
    return { state: readBridgeStateJson(statePath), source: 'primary' };
  } catch (error) {
    primaryError = error;
  }
  const primaryMissing = primaryError?.code === 'ENOENT';
  try {
    const recovered = readBridgeStateJson(backupPath);
    if (!primaryMissing) {
      const asideTo = `${statePath}.corrupt-${Date.now()}`;
      try {
        copyFileSync(statePath, asideTo);
        logger.error(`[bridge-state] unreadable state preserved at ${asideTo}`);
      } catch (copyError) {
        logger.error(`[bridge-state] could not preserve unreadable ${statePath}: ${copyError.message}`);
      }
    }
    logger.error(
      `[bridge-state] ${statePath} ${primaryMissing ? 'is missing' : `is unreadable (${primaryError.message})`}; `
      + `recovered from last-good backup ${backupPath}`
    );
    return { state: recovered, source: 'backup' };
  } catch (backupError) {
    const backupMissing = backupError?.code === 'ENOENT';
    if (primaryMissing && backupMissing) return { state: emptyBridgeState(), source: 'fresh' };
    throw new BridgeStateLoadError(
      `[bridge-state] FATAL: cannot load ${statePath} (${primaryMissing ? 'missing' : primaryError.message}) and `
      + `backup ${backupPath} is ${backupMissing ? 'missing' : `unreadable (${backupError.message})`}. `
      + 'Refusing to start with an empty state (that would recreate every DM room). '
      + 'Repair or restore one of these files, or move both aside to deliberately start fresh, then restart.'
    );
  }
}

function fsyncDirectory(dirPath) {
  let fd = null;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // Not supported on every platform/filesystem; the rename is still atomic.
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Atomically replace `statePath` with `data`: write a temp file, fsync it,
 * then rename it over the primary. When `rotateBackup` is true the current
 * primary (known good) becomes `<statePath>.bak` first.
 */
export function writeBridgeStateFile(statePath, data, { backupPath = `${statePath}.bak`, rotateBackup = true } = {}) {
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${statePath}.tmp-${process.pid}`;
  let mode = 0o600;
  try { mode = statSync(statePath).mode & 0o777; } catch {}
  let fd = null;
  try {
    fd = openSync(tmpPath, 'w', mode);
    try { fchmodSync(fd, mode); } catch {}
    writeFileSync(fd, payload);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (rotateBackup && existsSync(statePath)) {
      const backupTmp = `${backupPath}.tmp-${process.pid}`;
      try { unlinkSync(backupTmp); } catch {}
      try {
        linkSync(statePath, backupTmp);
      } catch {
        copyFileSync(statePath, backupTmp);
      }
      renameSync(backupTmp, backupPath);
      try { unlinkSync(backupTmp); } catch {}
    }
    renameSync(tmpPath, statePath);
    fsyncDirectory(path.dirname(statePath));
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

// The on-disk primary is only rotated into the backup once it is known good:
// it was loaded successfully, or this process wrote it. After a recovery from
// backup the primary is the corrupt file and must not overwrite the backup.
let statePrimaryIsGood = false;

function loadState() {
  try {
    const { state: loaded, source } = loadBridgeStateFile(STATE_PATH);
    statePrimaryIsGood = source === 'primary';
    return { loaded, source };
  } catch (error) {
    console.error(error?.message || error);
    process.exit(1);
  }
}
function saveState() {
  try {
    writeBridgeStateFile(STATE_PATH, state, { rotateBackup: statePrimaryIsGood });
    statePrimaryIsGood = true;
  } catch (error) {
    console.error(`[bridge-state] FAILED to persist ${STATE_PATH}: ${error?.message || error}`);
    throw error;
  }
}
const { loaded: state, source: initialStateSource } = loadState();
if (initialStateSource === 'backup') saveState(); // restore the primary from the backup right away
if (!state.agentAvatars) state.agentAvatars = {};
if (!state.roomAvatars) state.roomAvatars = {};
if (!state.agentAvatarMeta) state.agentAvatarMeta = {};
// Seed trustedManagedRooms from existing bridge-created rooms
if (!state.trustedManagedRooms) {
  state.trustedManagedRooms = {};
  for (const [roomId, group] of Object.entries(state.roomGroupMap || {})) {
    state.trustedManagedRooms[roomId] = { group, addedAt: Date.now() };
  }
  for (const [, roomId] of Object.entries(state.dmRooms || {})) {
    if (roomId && !state.trustedManagedRooms[roomId]) {
      state.trustedManagedRooms[roomId] = { dm: true, addedAt: Date.now() };
    }
  }
  saveState();
}
// Always seed botDmRooms into trustedManagedRooms (handles upgrades where
// trustedManagedRooms already existed before botDmRoom seeding was added)
{
  let seeded = false;
  for (const [human, roomId] of Object.entries(state.botDmRooms || {})) {
    if (roomId && !state.trustedManagedRooms[roomId]) {
      state.trustedManagedRooms[roomId] = { botDm: true, human, addedAt: Date.now() };
      seeded = true;
    }
  }
  if (seeded) saveState();
}

function normalizeNameKey(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : '';
}

function findCaseInsensitiveKey(record, name) {
  const key = normalizeNameKey(name);
  if (!key) return null;
  for (const existing of Object.keys(record || {})) {
    if (normalizeNameKey(existing) === key) return existing;
  }
  return null;
}

function resolveStoredAgentTokenName(agentName) {
  if (typeof agentName !== 'string') return null;
  const trimmed = agentName.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(state.agentTokens, trimmed)) return trimmed;
  return findCaseInsensitiveKey(state.agentTokens || {}, trimmed);
}

function isTimeoutAbortError(error) {
  const message = String(error?.message || '');
  return error?.name === 'TimeoutError'
    || (error?.name === 'AbortError' && /timeout/i.test(message))
    || /aborted due to timeout/i.test(message);
}

async function getJoinedRoomMembersWithTrace(botClient, roomId, contextLabel) {
  const startedAt = Date.now();
  try {
    return await botClient.getJoinedRoomMembers(roomId);
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    const prefix = isTimeoutAbortError(error) ? '[bridge-matrix-timeout]' : '[bridge-matrix-fetch-failed]';
    console.error(`${prefix} ${contextLabel} room=${roomId} after ${elapsedMs}ms: ${error?.message || error}`);
    throw error;
  }
}

function getStoredAgentToken(agentName) {
  const key = resolveStoredAgentTokenName(agentName);
  return key ? (state.agentTokens[key] || null) : null;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const AGENT_PREFIX_RE = escapeRegex(AGENT_PREFIX);

if (!BOT_PASSWORD) {
  console.warn('MATRIX_BOT_PASSWORD is not set. Bridge can run with cached token, but re-login will fail if token expires.');
}
if (!AGENT_PASSWORD_SECRET && !ALLOW_LEGACY_AGENT_PASSWORD) {
  console.warn('MATRIX_AGENT_PASSWORD_SECRET is not set and legacy fallback is disabled. New agent account login/register will fail.');
}
if (ALLOW_LEGACY_AGENT_PASSWORD) {
  if (!AGENT_PASSWORD_TEMPLATE) {
    console.warn('MATRIX_ALLOW_LEGACY_AGENT_PASSWORD=true but MATRIX_AGENT_PASSWORD_TEMPLATE is empty. Legacy fallback is effectively disabled.');
  } else {
    console.warn('MATRIX_ALLOW_LEGACY_AGENT_PASSWORD=true enabled. This keeps compatibility but is less secure.');
  }
}
if (!AUTO_AVATAR_ENABLED) {
  console.warn('MATRIX_AUTO_AVATAR is disabled. Automatic avatar generation/sync is off; use agent-chat-cli avatar <name> <image-file> for manual updates.');
}

function makeUserId(localpart) {
  return `@${localpart}:${MATRIX_SERVER_NAME}`;
}

function agentUserId(name) {
  return makeUserId(`${AGENT_PREFIX}${name}`);
}

// ── Human Matrix identity ─────────────────────────────────────────────
// Backend/agent-chat names humans by localpart only (`alice`), so the server
// half of an MXID is lost on the way in. Composing it back with our own server
// name invented accounts for federated humans (`@bob:<us>` instead of
// `@bob:other.org`) and gave dm_ensure (keyed by full MXID) and the message
// path (keyed by name) two different DM keys for one person.
//
// `state.humanMxids` (lower-cased localpart → MXID) records MXIDs the
// homeserver actually showed us: event senders, joined-member lists and the
// user directory — never mention pills, which are user-authored content.
// Limitation: two humans with the same localpart on different servers share
// an entry. A local-server MXID is never replaced by a federated one, so a
// remote `@alice:elsewhere` cannot capture replies meant for our `@alice`.
function isFullMxid(value) {
  return typeof value === 'string' && /^@[^:\s]+:\S+$/.test(value.trim());
}

function mxidLocalpart(mxid) {
  return mxid.slice(1, mxid.indexOf(':'));
}

// Humans configured by the operator count as known Matrix users even before
// the bridge has seen them.
const CONFIGURED_HUMAN_MXIDS = [
  ...[...MATRIX_GREETING_MXIDS].map(v => (isFullMxid(v) ? v.trim() : makeUserId(v.trim()))),
  ...MATRIX_OPERATOR_MXIDS,
  ...MATRIX_TRUSTED_INVITER_MXIDS,
].filter(isFullMxid);

function rememberHumanMxid(userId) {
  if (!isFullMxid(userId) || isAgentUser(userId)) return false;
  const mxid = userId.trim();
  const key = mxidLocalpart(mxid).toLowerCase();
  if (!key || key === BOT_USERNAME.toLowerCase()) return false;
  if (!state.humanMxids) state.humanMxids = {};
  const previous = state.humanMxids[key];
  if (previous === mxid) return false;
  const isLocal = (id) => id.slice(id.indexOf(':') + 1).toLowerCase() === MATRIX_SERVER_NAME.toLowerCase();
  if (previous && isLocal(previous) && !isLocal(mxid)) return false; // local account wins
  state.humanMxids[key] = mxid;
  try {
    saveState();
  } catch {
    // saveState already logged; keep the in-memory value for this process.
  }
  return true;
}

/** The real MXID for a human name: explicit MXID, observed, or configured. Null if unknown. */
function resolveHumanMxid(name) {
  if (typeof name !== 'string') return null;
  const raw = name.trim();
  if (!raw) return null;
  if (isFullMxid(raw)) return raw;
  const key = raw.toLowerCase();
  const observed = state.humanMxids?.[key];
  if (observed) return observed;
  return CONFIGURED_HUMAN_MXIDS.find(mxid => mxidLocalpart(mxid).toLowerCase() === key) || null;
}

/**
 * Has this human ever been on Matrix as far as the bridge can tell (observed
 * MXID, operator-configured MXID, or greeted from the user directory)?
 * Only such humans may get a NEW DM room from the message path; web/CLI
 * humans such as the dashboard's `operator` never do.
 */
function isKnownMatrixHuman(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  const raw = name.trim();
  const lower = raw.toLowerCase();
  if (isFullMxid(raw)) {
    if (CONFIGURED_HUMAN_MXIDS.some(mxid => mxid.toLowerCase() === lower)) return true;
    return Object.values(state.humanMxids || {}).some(mxid => String(mxid).toLowerCase() === lower);
  }
  if (resolveHumanMxid(raw)) return true;
  return (state.greetedHumans || []).some(greeted => String(greeted).toLowerCase() === lower);
}

function humanUserId(name) {
  // Full MXID as given; otherwise the MXID we have seen/configured for this
  // name; only a never-seen name is composed with our own server name.
  return resolveHumanMxid(name) || makeUserId(name);
}

/**
 * Human half of a `dm:<agent>:<human>` key, the same for every path (message,
 * dm_ensure, !dm, inbound adoption): resolve to the real MXID when known, then
 * local users → lower-cased localpart, federated users → lower-cased full MXID.
 */
function humanPairKey(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (!raw) return '';
  const mxid = resolveHumanMxid(raw);
  if (!mxid) return raw.toLowerCase();
  const homeserver = mxid.slice(mxid.indexOf(':') + 1);
  if (homeserver.toLowerCase() !== MATRIX_SERVER_NAME.toLowerCase()) return mxid.toLowerCase();
  return mxidLocalpart(mxid).toLowerCase();
}

/** DM key: federated users key by full MXID, local users by localpart. */
function humanDmKey(name) {
  if (typeof name === 'string' && name.startsWith('@') && name.includes(':')) {
    const homeserver = name.slice(name.indexOf(':') + 1);
    if (homeserver !== MATRIX_SERVER_NAME) return name; // federated → full MXID
    return name.slice(1, name.indexOf(':')); // local → localpart
  }
  return name;
}

function deriveAgentPassword(agentName) {
  if (!AGENT_PASSWORD_SECRET) return null;
  return createHash('sha256')
    .update(`${AGENT_PASSWORD_SECRET}:${agentName}`)
    .digest('hex');
}

function legacyAgentPassword(agentName) {
  if (!AGENT_PASSWORD_TEMPLATE) return null;
  return AGENT_PASSWORD_TEMPLATE
    .replace(/\{name\}/g, agentName)
    .replace(/\$\{name\}/g, agentName);
}

function agentPasswordCandidates(agentName) {
  const out = [];
  const derived = deriveAgentPassword(agentName);
  if (derived) out.push(derived);
  if (ALLOW_LEGACY_AGENT_PASSWORD) out.push(legacyAgentPassword(agentName));
  return [...new Set(out.filter(Boolean))];
}

async function tryMatrixLogin(username, passwords) {
  let lastErr = null;
  for (const pwd of passwords) {
    try {
      const data = await matrixLogin(username, pwd);
      return { data, password: pwd };
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  throw new Error(`No usable password candidates for Matrix account '${username}'.`);
}

// ── Matrix account management ─────────────────────────────────────────
async function matrixRegister(username, password) {
  if (!REGISTRATION_TOKEN) {
    throw new Error('MATRIX_REG_TOKEN is required to register Matrix accounts.');
  }
  // Step 1: get session
  const probe = await fetch(`${HOMESERVER}/_matrix/client/v3/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const probeData = await probe.json();
  const session = probeData.session;
  if (!session) throw new Error(`No session in registration probe: ${JSON.stringify(probeData)}`);

  // Step 2: register with token
  const res = await fetch(`${HOMESERVER}/_matrix/client/v3/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      auth: { type: 'm.login.registration_token', token: REGISTRATION_TOKEN, session },
    }),
  });
  const data = await res.json();
  if (data.access_token) return data;
  throw new Error(`Registration failed for ${username}: ${JSON.stringify(data)}`);
}

async function matrixLogin(username, password) {
  const res = await fetch(`${HOMESERVER}/_matrix/client/v3/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: username },
      password,
    }),
  });
  const data = await res.json();
  if (data.access_token) return data;
  throw new Error(`Login failed for ${username}: ${JSON.stringify(data)}`);
}

async function ensureBotAccount() {
  if (state.botToken) {
    try {
      const client = new MatrixClient(HOMESERVER, state.botToken, new SimpleFsStorageProvider(path.join(DATA_DIR, 'bot-store.json')));
      await client.getUserId();
      return state.botToken;
    } catch { /* token expired, re-login */ }
  }
  if (!BOT_PASSWORD) {
    throw new Error('MATRIX_BOT_PASSWORD is required to login/register bridge bot account.');
  }
  try {
    const data = await matrixLogin(BOT_USERNAME, BOT_PASSWORD);
    state.botToken = data.access_token;
    saveState();
    console.log(`Bot logged in as ${data.user_id}`);
    return data.access_token;
  } catch {
    const data = await matrixRegister(BOT_USERNAME, BOT_PASSWORD);
    state.botToken = data.access_token;
    saveState();
    console.log(`Bot registered as ${data.user_id}`);
    return data.access_token;
  }
}

async function ensureAgentAccount(agentName) {
  const canonicalAgentName = resolveStoredAgentTokenName(agentName) || agentName;
  const matrixUsername = `${AGENT_PREFIX}${canonicalAgentName}`;

  const existingToken = getStoredAgentToken(canonicalAgentName);
  if (existingToken) {
    try {
      const res = await fetch(`${HOMESERVER}/_matrix/client/v3/account/whoami`, {
        headers: { Authorization: `Bearer ${existingToken}` },
      });
      if (res.ok) return existingToken;
    } catch { /* re-login */ }
  }

  const passwords = agentPasswordCandidates(canonicalAgentName);
  if (passwords.length === 0) {
    throw new Error(`No agent password configured for '${canonicalAgentName}'. Set MATRIX_AGENT_PASSWORD_SECRET (recommended), or enable MATRIX_ALLOW_LEGACY_AGENT_PASSWORD=true for migration.`);
  }

  try {
    const { data } = await tryMatrixLogin(matrixUsername, passwords);
    state.agentTokens[canonicalAgentName] = data.access_token;
    saveState();
    return data.access_token;
  } catch {
    const data = await matrixRegister(matrixUsername, passwords[0]);
    state.agentTokens[canonicalAgentName] = data.access_token;
    saveState();
    console.log(`Registered Matrix account for agent: ${canonicalAgentName} → ${agentUserId(canonicalAgentName)}`);
    // Set display name
    await setDisplayName(data.access_token, canonicalAgentName);
    return data.access_token;
  }
}

async function setDisplayName(token, agentName) {
  const userId = await getUserId(token);
  await fetch(`${HOMESERVER}/_matrix/client/v3/profile/${encodeURIComponent(userId)}/displayname`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayname: `🤖 ${agentName}` }),
  });
}

async function getUserId(token) {
  const res = await fetch(`${HOMESERVER}/_matrix/client/v3/account/whoami`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  return data.user_id;
}

// ── Avatar generation & upload ────────────────────────────────────────
function nameToHue(name) {
  const hash = createHash('md5').update(name).digest();
  return (hash[0] + hash[1] * 256) % 360;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function loadAgentMeta(agentName) {
  const metaPath = path.join(AGENT_META_ROOT, agentName, 'meta.json');
  if (!existsSync(metaPath)) return null;
  return safeReadJson(metaPath);
}

function resolveAgentProjectIcon(agentName) {
  const meta = loadAgentMeta(agentName);
  const rawPath = (typeof meta?.path === 'string') ? meta.path.trim() : '';
  if (!rawPath) return { meta, iconPath: null };

  const projectPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(rawPath);
  const candidates = [
    'favicon.ico',
    'favicon.png',
    'favicon.svg',
    'public/favicon.ico',
    'public/favicon.png',
    'public/favicon.svg',
    'public/icon.png',
    'public/icon.svg',
    'app/favicon.ico',
    'app/icon.png',
    'app/icon.svg',
    'src/assets/favicon.png',
    'src/assets/favicon.svg',
    'static/favicon.ico',
    'static/favicon.png',
  ];
  for (const rel of candidates) {
    const fp = path.join(projectPath, rel);
    if (existsSync(fp)) return { meta, iconPath: fp };
  }
  return { meta, iconPath: null };
}

function normalizeBadge(text, fallback = 'AGENT') {
  const raw = String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return raw ? raw.slice(0, 8) : fallback;
}

function deriveAgentBadge(agentName, agentInfo, meta) {
  const hint = [agentName, agentInfo?.role, agentInfo?.identity].filter(Boolean).join(' ');
  if (/\bweb\b/i.test(hint)) return 'WEB';
  if (/\bbacktest\b/i.test(hint)) return 'BT';
  if (/\bworker\b/i.test(hint)) return 'WORKER';
  if (/\bdev(eloper)?\b/i.test(hint)) return 'DEV';

  const typeHint = String(meta?.type || agentInfo?.type || '').toLowerCase();
  if (typeHint.includes('codex')) return 'CODEX';
  if (typeHint.includes('claude')) return 'CLAUDE';
  return 'AGENT';
}

async function fetchAgentInfo(agentName) {
  try {
    const info = await backendApi('GET', `/api/agents/${encodeURIComponent(agentName)}`);
    if (info && !info.error) return info;
  } catch {}
  return null;
}

function renderAvatarBaseSvg(name, badge) {
  const hue = nameToHue(name);
  const hue2 = (hue + 38) % 360;
  const letter = escapeXml((name.match(/[a-zA-Z0-9]/) || ['?'])[0].toUpperCase());
  const badgeText = escapeXml(normalizeBadge(badge));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="hsl(${hue}, 74%, 46%)"/>
      <stop offset="100%" stop-color="hsl(${hue2}, 72%, 34%)"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="42" fill="url(#bg)"/>
  <circle cx="128" cy="104" r="74" fill="rgba(255,255,255,0.20)"/>
  <circle cx="128" cy="104" r="68" fill="rgba(255,255,255,0.94)"/>
  <text x="128" y="104" dy="0.36em" text-anchor="middle"
    font-family="Arial,Helvetica,sans-serif" font-weight="700"
    font-size="88" fill="rgba(0,0,0,0.42)">${letter}</text>
  <rect x="44" y="188" width="168" height="40" rx="20" fill="rgba(0,0,0,0.36)"/>
  <text x="128" y="208" dy="0.36em" text-anchor="middle"
    font-family="Arial,Helvetica,sans-serif" font-weight="700"
    font-size="24" fill="rgba(255,255,255,0.97)">${badgeText}</text>
</svg>`;
}

async function runAvatarConvert(args, input, maxBuffer) {
  const { stdout } = await execFileAsyncImpl('convert', args, {
    input,
    maxBuffer,
    timeout: 10_000,
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function generateAvatarPng(name, options = {}) {
  const badge = options.badge || 'AGENT';
  const iconPath = options.iconPath || null;
  const baseSvg = renderAvatarBaseSvg(name, badge);
  if (!iconPath) {
    return runAvatarConvert(['svg:-', '-resize', '256x256', 'png:-'], Buffer.from(baseSvg), 4 * 1024 * 1024);
  }

  try {
    return await runAvatarConvert(
      [
        'svg:-',
        '(',
        `${iconPath}[0]`,
        '-resize', '124x124',
        '-background', 'none',
        '-gravity', 'center',
        '-extent', '124x124',
        ')',
        '-gravity', 'center',
        '-geometry', '+0-22',
        '-compose', 'over',
        '-composite',
        'png:-',
      ],
      Buffer.from(baseSvg),
      8 * 1024 * 1024,
    );
  } catch (e) {
    console.warn(`Icon avatar render failed for ${name} (${iconPath}): ${e.message}`);
    return runAvatarConvert(['svg:-', '-resize', '256x256', 'png:-'], Buffer.from(baseSvg), 4 * 1024 * 1024);
  }
}

async function uploadMedia(token, buffer, mimeType) {
  const res = await fetch(`${HOMESERVER}/_matrix/media/v3/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': mimeType },
    body: buffer,
  });
  if (!res.ok) throw new Error(`Media upload failed: ${res.status}`);
  const data = await res.json();
  return data.content_uri;
}

async function setUserAvatar(token, mxcUri) {
  const userId = await getUserId(token);
  await fetch(`${HOMESERVER}/_matrix/client/v3/profile/${encodeURIComponent(userId)}/avatar_url`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ avatar_url: mxcUri }),
  });
}

async function setRoomAvatar(roomId, mxcUri, token) {
  const useToken = token || state.botToken;
  const res = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.avatar`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${useToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: mxcUri }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    // If forbidden with bot token, retry with any agent token that might have power
    if (err.errcode === 'M_FORBIDDEN' && useToken === state.botToken) {
      for (const agentToken of Object.values(state.agentTokens)) {
        const retry = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.avatar`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: mxcUri }),
        });
        if (retry.ok) return;
      }
    }
    throw new Error(`setRoomAvatar failed: ${err.errcode || res.status}`);
  }
}

function parseDmAgentName(roomName) {
  if (typeof roomName !== 'string') return null;
  const m = roomName.match(/^DM:\s*(.+)$/);
  if (!m) return null;
  const name = m[1].trim();
  return name || null;
}

async function ensureAgentAvatar(agentName) {
  if (!AUTO_AVATAR_ENABLED) return;
  const canonicalAgentName = resolveStoredAgentTokenName(agentName) || agentName;
  const token = getStoredAgentToken(canonicalAgentName);
  if (!token) return;

  const cached = state.agentAvatarMeta[canonicalAgentName];
  const hasFreshCache = Boolean(state.agentAvatars[canonicalAgentName]) && cached?.style === AGENT_AVATAR_STYLE_VERSION;
  if (hasFreshCache) return;

  try {
    const [agentInfo, iconResult] = await Promise.all([
      fetchAgentInfo(canonicalAgentName),
      Promise.resolve(resolveAgentProjectIcon(canonicalAgentName)),
    ]);
    const badge = normalizeBadge(deriveAgentBadge(canonicalAgentName, agentInfo, iconResult.meta), 'AGENT');
    const png = await generateAvatarPng(canonicalAgentName, { badge, iconPath: iconResult.iconPath });
    const mxcUri = await uploadMedia(token, png, 'image/png');
    await setUserAvatar(token, mxcUri);
    state.agentAvatars[canonicalAgentName] = mxcUri;
    state.agentAvatarMeta[canonicalAgentName] = {
      style: AGENT_AVATAR_STYLE_VERSION,
      badge,
      source: iconResult.iconPath ? `project-icon:${path.basename(iconResult.iconPath)}` : 'fallback-letter',
      updatedAt: Date.now(),
    };
    saveState();
    const sourceLabel = state.agentAvatarMeta[canonicalAgentName].source;
    console.log(`Set avatar for agent ${canonicalAgentName}: ${mxcUri} (${sourceLabel}, badge=${badge})`);
    await syncAgentAvatarToDmRooms(canonicalAgentName);
  } catch (e) {
    console.warn(`Failed to set avatar for agent ${canonicalAgentName}: ${e.message}`);
  }
}

async function ensureRoomAvatar(roomId, name) {
  if (!AUTO_AVATAR_ENABLED) return;
  if (!state.botToken) return;

  const dmAgentName = parseDmAgentName(name);
  if (dmAgentName) {
    try {
      await ensureAgentAvatar(dmAgentName);
      const agentAvatar = state.agentAvatars[dmAgentName] || null;
      if (agentAvatar) {
        if (state.roomAvatars[roomId] === agentAvatar) return;
        await setRoomAvatar(roomId, agentAvatar);
        state.roomAvatars[roomId] = agentAvatar;
        saveState();
        console.log(`Set avatar for DM room ${roomId} from agent ${dmAgentName}: ${agentAvatar}`);
        return;
      }
    } catch (e) {
      console.warn(`Failed to sync DM room avatar from agent ${dmAgentName}: ${e.message}`);
    }
  }

  if (state.roomAvatars[roomId]) return;
  try {
    const displayName = name.replace(/^DM:\s*/, '');
    const png = await generateAvatarPng(displayName);
    const mxcUri = await uploadMedia(state.botToken, png, 'image/png');
    await setRoomAvatar(roomId, mxcUri);
    state.roomAvatars[roomId] = mxcUri;
    saveState();
    console.log(`Set avatar for room ${roomId} (${name}): ${mxcUri}`);
  } catch (e) {
    console.warn(`Failed to set avatar for room ${roomId} (${name}): ${e.message}`);
  }
}

async function syncAgentAvatarToDmRooms(agentName) {
  const canonicalAgentName = resolveStoredAgentTokenName(agentName) || agentName;
  const mxcUri = state.agentAvatars[canonicalAgentName];
  if (!mxcUri) return;
  const agentToken = getStoredAgentToken(canonicalAgentName);
  const dmRooms = state.dmRooms || {};
  for (const [key, roomId] of Object.entries(dmRooms)) {
    if (!roomId) continue;
    // Match human DM rooms: dm:agentname (new format) or agentname:human (old format)
    if (normalizeNameKey(key) === normalizeNameKey(`dm:${canonicalAgentName}`)) { /* match */ }
    else if (normalizeNameKey(key).startsWith(`${normalizeNameKey(canonicalAgentName)}:`) || normalizeNameKey(key).endsWith(`:${normalizeNameKey(canonicalAgentName)}`)) {
      const parts = key.split(':');
      const other = normalizeNameKey(parts[0]) === normalizeNameKey(canonicalAgentName) ? parts[1] : parts[0];
      if (getStoredAgentToken(other)) continue; // skip agent-to-agent rooms
    } else {
      continue;
    }
    if (state.roomAvatars[roomId] === mxcUri) continue;
    try {
      // Use agent token (room creator has power), fall back to bot
      await setRoomAvatar(roomId, mxcUri, agentToken);
      state.roomAvatars[roomId] = mxcUri;
      console.log(`Synced DM room ${roomId} (${key}) avatar to agent ${canonicalAgentName}`);
    } catch (e) {
      if (e.message && e.message.includes('M_FORBIDDEN')) {
        console.debug(`[avatar-sync] Skipping DM room ${roomId} avatar sync — no permission: ${e.message}`);
      } else {
        console.warn(`Failed to sync DM room ${roomId} avatar: ${e.message}`);
      }
    }
  }
  saveState();
}

async function setCustomAgentAvatar(agentName, imageBuffer, mimeType) {
  const canonicalAgentName = resolveStoredAgentTokenName(agentName) || agentName;
  const token = getStoredAgentToken(canonicalAgentName);
  if (!token) { console.warn(`No token for agent ${canonicalAgentName}, cannot set custom avatar`); return; }
  try {
    const mxcUri = await uploadMedia(token, imageBuffer, mimeType);
    await setUserAvatar(token, mxcUri);
    state.agentAvatars[canonicalAgentName] = mxcUri;
    saveState();
    console.log(`Set custom avatar for agent ${canonicalAgentName}: ${mxcUri}`);
    await syncAgentAvatarToDmRooms(canonicalAgentName);
  } catch (e) {
    console.warn(`Failed to set custom avatar for agent ${canonicalAgentName}: ${e.message}`);
  }
}

// ── Backend API helpers ───────────────────────────────────────────────
const MATRIX_BRIDGE_SECRET = (process.env.MATRIX_BRIDGE_SECRET || '').trim();
const BRIDGE_API_TOKEN = (process.env.API_TOKEN || '').trim();

async function backendApi(method, path, body, contextLabel = '') {
  const opts = { method, headers: {}, signal: AbortSignal.timeout(BACKEND_FETCH_TIMEOUT_MS) };
  if (MATRIX_BRIDGE_SECRET) opts.headers['X-Bridge-Secret'] = MATRIX_BRIDGE_SECRET;
  if (BRIDGE_API_TOKEN) opts.headers['Authorization'] = `Bearer ${BRIDGE_API_TOKEN}`;
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const startedAt = Date.now();
  try {
    const res = await fetch(`${BACKEND_URL}${path}`, opts);
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const detail = text ? ` body=${text}` : '';
      throw new Error(`backend API ${method} ${path} failed with HTTP ${res.status}${detail}`);
    }
    return parsed;
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    const prefix = isTimeoutAbortError(error) ? '[bridge-backend-timeout]' : '[bridge-backend-fetch-failed]';
    const suffix = contextLabel ? ` ${contextLabel}` : '';
    console.error(`${prefix} ${method} ${path}${suffix} after ${elapsedMs}ms: ${error?.message || error}`);
    throw error;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeAgentNameList(payload) {
  if (!Array.isArray(payload)) return [];
  const out = [];
  const seen = new Set();
  for (const row of payload) {
    const name = typeof row === 'string'
      ? row.trim()
      : (typeof row?.name === 'string' ? row.name.trim() : '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

// ── Room ↔ Group mapping ─────────────────────────────────────────────
function mapRoom(roomId, groupName) {
  const prevGroup = state.roomGroupMap[roomId];
  if (prevGroup && prevGroup !== groupName && state.groupRoomMap[prevGroup] === roomId) {
    delete state.groupRoomMap[prevGroup];
  }
  const prevRoom = state.groupRoomMap[groupName];
  if (prevRoom && prevRoom !== roomId && state.roomGroupMap[prevRoom] === groupName) {
    delete state.roomGroupMap[prevRoom];
  }
  state.roomGroupMap[roomId] = groupName;
  state.groupRoomMap[groupName] = roomId;
  markRoomTrusted(roomId, { group: groupName });
  saveState();
}

function groupForRoom(roomId) { return state.roomGroupMap[roomId] || null; }
function roomForGroup(groupName) { return state.groupRoomMap[groupName] || null; }

// ── Room trust classifier (5.8.1) ───────────────────────────────────
function getRoomTrust(roomId, { inviterMxid = null } = {}) {
  if (MATRIX_TRUSTED_ROOM_IDS.has(roomId)) return { trusted: true, reason: 'allowlist' };
  if (state.trustedManagedRooms?.[roomId]) return { trusted: true, reason: 'managed' };
  if (inviterMxid && MATRIX_TRUSTED_INVITER_MXIDS.has(inviterMxid)) return { trusted: true, reason: 'trusted_inviter' };
  return { trusted: false, reason: 'unknown_room' };
}

function markRoomTrusted(roomId, meta = {}) {
  if (!state.trustedManagedRooms) state.trustedManagedRooms = {};
  if (!state.trustedManagedRooms[roomId]) {
    state.trustedManagedRooms[roomId] = { ...meta, addedAt: Date.now() };
    saveState();
  }
}

function roomTrustLog(action, roomId, trust, extra = '') {
  const tag = trust.trusted ? 'TRUSTED' : 'UNTRUSTED';
  const detail = extra ? ` ${extra}` : '';
  console.log(`[trust:${MATRIX_TRUST_MODE}] ${action} room=${roomId} ${tag} reason=${trust.reason}${detail}`);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtmlAttr(value) {
  return escapeHtml(value);
}

function normalizeMessageText(value) {
  return String(value || '').replace(/\\n/g, '\n');
}

function renderMarkdownInline(raw) {
  let text = escapeHtml(normalizeMessageText(raw));
  const codeTokens = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeTokens.push(`<code>${code}</code>`) - 1;
    return `@@INL${idx}@@`;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const safeUrl = escapeHtmlAttr(url);
    return `<a href="${safeUrl}">${label}</a>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
  return text.replace(/@@INL(\d+)@@/g, (_m, idx) => codeTokens[Number(idx)] || '');
}

function renderMarkdownToMatrixHtml(raw) {
  const normalized = normalizeMessageText(raw);
  const codeBlocks = [];
  const withCodePlaceholders = normalized.replace(/```([a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g, (_m, lang, code) => {
    const safeCode = escapeHtml(code).replace(/\n$/, '');
    const langLabel = lang ? `${escapeHtml(lang)}<br>` : '';
    // Mobile Matrix clients can render <code>/<pre> with aggressive colors.
    // Keep fenced blocks as plain escaped lines to preserve readability.
    const html = `${langLabel}${safeCode.replace(/\n/g, '<br>')}`;
    const idx = codeBlocks.push(html) - 1;
    return `@@BLOCK${idx}@@`;
  });

  const lines = withCodePlaceholders.split('\n');
  const out = [];
  let olCounter = 0;

  for (const line of lines) {
    const blockMatch = line.match(/^@@BLOCK(\d+)@@$/);
    if (blockMatch) {
      olCounter = 0;
      out.push(codeBlocks[Number(blockMatch[1])] || '');
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    const unorderedMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    const orderedMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (line.trim().length === 0) {
      olCounter = 0;
      out.push('');
      continue;
    }
    if (headingMatch) {
      olCounter = 0;
      out.push(`<strong>${renderMarkdownInline(headingMatch[2])}</strong>`);
      continue;
    }
    if (unorderedMatch) {
      olCounter = 0;
      out.push(`• ${renderMarkdownInline(unorderedMatch[1])}`);
      continue;
    }
    if (orderedMatch) {
      olCounter++;
      out.push(`${olCounter}. ${renderMarkdownInline(orderedMatch[1])}`);
      continue;
    }
    if (quoteMatch) {
      olCounter = 0;
      out.push(`&gt; ${renderMarkdownInline(quoteMatch[1])}`);
      continue;
    }
    olCounter = 0;
    out.push(renderMarkdownInline(line));
  }

  return out.join('<br>');
}

// ── Extract agent name from Matrix user ID ───────────────────────────
function agentNameFromUserId(userId) {
  // @ac_agentname:<server> → agentname
  const match = userId.match(new RegExp(`^@${AGENT_PREFIX}([^:]+):`));
  return match ? match[1] : null;
}

function humanNameFromUserId(userId) {
  // @overseer:<server> → overseer
  const match = userId.match(/^@([^:]+):/);
  return match ? match[1] : userId;
}

function isAgentUser(userId) {
  return userId.includes(`:`) && userId.startsWith(`@${AGENT_PREFIX}`);
}

// ── Parse mentions from Matrix message ───────────────────────────────
function parseMentions(content, plainBody = null) {
  const mentions = [];

  // 1. Parse m.mentions.user_ids (modern Matrix spec)
  if (content['m.mentions']?.user_ids) {
    for (const userId of content['m.mentions'].user_ids) {
      // @ac_agentname:<server> → agentname
      const agentMatch = userId.match(new RegExp(`^@${AGENT_PREFIX}([^:]+):`));
      if (agentMatch) {
        mentions.push(agentMatch[1]);
      } else {
        // @username:<server> → username (human or other)
        const userMatch = userId.match(/^@([^:]+):/);
        if (userMatch) mentions.push(userMatch[1]);
      }
    }
  }

  // 2. Fallback: parse HTML pills from formatted_body
  if (!mentions.length && content.formatted_body) {
    const hrefRegex = new RegExp(`matrix\\.to/#/@(?:${AGENT_PREFIX_RE})?([a-z0-9_-]+):`, 'gi');
    let match;
    while ((match = hrefRegex.exec(content.formatted_body)) !== null) {
      mentions.push(match[1]);
    }
  }

  // 3. Fallback: plain text @mentions in body
  const body = typeof plainBody === 'string' ? plainBody : content.body;
  if (!mentions.length && body) {
    const atRegex = new RegExp(`@(?:${AGENT_PREFIX_RE})?([a-z0-9_-]+)`, 'gi');
    let match;
    while ((match = atRegex.exec(body)) !== null) {
      mentions.push(match[1]);
    }
  }

  return [...new Set(mentions)];
}

function stripMatrixReplyFallback(body) {
  if (typeof body !== 'string') return '';
  const lines = body.split('\n');
  let idx = 0;
  while (idx < lines.length && lines[idx].startsWith('> ')) idx++;
  if (idx > 0 && idx < lines.length && lines[idx].trim() === '') {
    return lines.slice(idx + 1).join('\n').trim();
  }
  return body.trim();
}

function matrixMxcToHttpUrl(mxcUri) {
  if (typeof mxcUri !== 'string') return null;
  const trimmed = mxcUri.trim();
  if (!trimmed.startsWith('mxc://')) return null;
  const rest = trimmed.slice('mxc://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash >= rest.length - 1) return null;
  const server = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  return `${HOMESERVER}/_matrix/media/v3/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`;
}

function matrixMxcToClientMediaUrl(mxcUri) {
  if (typeof mxcUri !== 'string') return null;
  const trimmed = mxcUri.trim();
  if (!trimmed.startsWith('mxc://')) return null;
  const rest = trimmed.slice('mxc://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash >= rest.length - 1) return null;
  const server = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  return `${HOMESERVER}/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`;
}

const EXT_MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
};

function normalizeMimeType(value) {
  if (typeof value !== 'string') return null;
  const mime = value.trim().toLowerCase();
  if (!mime) return null;
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)) return null;
  return mime;
}

function guessMimeTypeFromName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return EXT_MIME_MAP[ext] || 'application/octet-stream';
}

function inferAttachmentKind(kind, mime, name) {
  if (kind === 'image' || kind === 'file') return kind;
  if (typeof mime === 'string' && mime.startsWith('image/')) return 'image';
  const lower = String(name || '').toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|tiff?)$/.test(lower)) return 'image';
  return 'file';
}

function mediaMetaFromContent(content) {
  const mxc = (typeof content?.url === 'string' && content.url.trim())
    ? content.url.trim()
    : (typeof content?.file?.url === 'string' && content.file.url.trim() ? content.file.url.trim() : null);
  const mime = (typeof content?.info?.mimetype === 'string' && content.info.mimetype.trim())
    ? content.info.mimetype.trim()
    : (typeof content?.filename === 'string' && content.filename.trim() ? content.filename.trim() : null);
  const name = (typeof content?.body === 'string' && content.body.trim()) ? content.body.trim() : 'file';
  const size = Number.parseInt(content?.info?.size, 10);
  return { mxc, mime, name, size };
}

async function responseBufferWithLimit(res, maxBytes) {
  const lengthHeader = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : null;
  const contentLength = Number.parseInt(lengthHeader, 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { error: `media exceeds max bytes (${maxBytes})` };
  }

  if (!res?.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) return { error: `media exceeds max bytes (${maxBytes})` };
    return { buffer: buf };
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) {}
      return { error: `media exceeds max bytes (${maxBytes})` };
    }
    chunks.push(chunk);
  }
  return { buffer: Buffer.concat(chunks, total) };
}

function buildInboundMediaBody(content, label) {
  const { name, mxc, mime, size } = mediaMetaFromContent(content);
  const httpUrl = mxc ? matrixMxcToHttpUrl(mxc) : null;

  const lines = [`[${label}] ${name}`];
  if (mime) lines.push(`MIME: ${mime}`);
  if (Number.isFinite(size) && size > 0) lines.push(`Size: ${size} bytes`);
  if (mxc) lines.push(`MXC: ${mxc}`);
  if (httpUrl) lines.push(`URL (may require Matrix auth): ${httpUrl}`);
  if (content?.file?.url && !httpUrl) {
    lines.push('Note: encrypted Matrix media may require client-side decryption.');
  }
  return lines.join('\n');
}

function buildImageInboundBody(content) {
  return buildInboundMediaBody(content, 'Image');
}

function buildFileInboundBody(content) {
  return buildInboundMediaBody(content, 'File');
}

function parseInboundTextMessage(content) {
  if (!content || typeof content !== 'object') {
    return { skip: true, body: '', replyEventId: null };
  }
  const msgType = typeof content.msgtype === 'string' ? content.msgtype : '';
  const relates = content['m.relates_to'] || {};
  if (relates.rel_type === 'm.replace') {
    // Ignore edit events: they should not create a new agent-chat message.
    return { skip: true, body: '', replyEventId: null };
  }
  const replyEventId = relates?.['m.in_reply_to']?.event_id || null;
  if (msgType === 'm.image') {
    const body = buildImageInboundBody(content);
    return { skip: !body, body, replyEventId };
  }
  if (msgType === 'm.file') {
    const body = buildFileInboundBody(content);
    return { skip: !body, body, replyEventId };
  }
  if (msgType && !['m.text', 'm.notice'].includes(msgType)) {
    return { skip: true, body: '', replyEventId: null };
  }
  const rawBody = typeof content.body === 'string' ? content.body : '';
  const body = replyEventId ? stripMatrixReplyFallback(rawBody) : rawBody.trim();
  return { skip: !body, body, replyEventId };
}

function shouldIgnoreAgentForward(content) {
  const rawBody = typeof content?.body === 'string' ? content.body : '';
  return /^\[agentignore\]/i.test(rawBody);
}

function runSseHandler(label, handler) {
  Promise.resolve()
    .then(handler)
    .catch((e) => {
      console.warn(`Failed to handle SSE ${label} event: ${e?.message || e}`);
    });
}

// ── Main bridge class ─────────────────────────────────────────────────
export class MatrixBridge {
  constructor() {
    this.botClient = null;
    this.botUserId = null;
    this.knownAgents = new Set(); // names of known agents
    this.knownAgentIndex = new Map(); // lower-case name -> canonical name
    this.dmRooms = new Map(); // "agent:human" → roomId
    this.upgradedDmRooms = new Set(); // rooms already checked/upgraded this session
    this.recentBridgedIds = new Set(); // prevent echo loops
    this.recentSystemInfoIds = new Set(); // dedupe system_info SSE events
    this.recentAgentCompactIds = new Set(); // dedupe compact SSE events
    this.recentlyCreatedRooms = new Set(); // rooms we just created (suppress echo)
    this.recentMatrixEvents = new Map(); // event_id -> { ts, msgId }
    this.blockedAlertRooms = new Map(); // agent -> Set(roomId)
    this._dmKeyLocks = new Map(); // canonical DM key -> tail of the per-key promise chain
    this.messageRoutes = new Map(); // agent-chat msg id -> { from, to, group, sourceRoom, senderMxid }
    this.startupTs = Date.now();
    this.commands = null;
    // Warning storm protection — delegated to NotificationRouter
    this._backendHealthy = true;          // false when backend is unresponsive
    this._reconcileSuspendLogged = false; // log suspension only once
    this._loggedUntrustedRooms = new Set(); // dedup scan-joined trust logs
    this._bridgeCreatedGroups = new Set(); // groups we POST'd — skip SSE echo
    this._recentSystemInfoWarningKeys = new Map(); // alert dedupeKey -> last bridged ts
    this._warningRouter = new NotificationRouter({
      warning: {
        cooldownMs: WARNING_DEDUPE_WINDOW_MS,
        dedupeKeyFn: (p) => p.dedupeKey || 'default',
        circuitBreaker: { threshold: WARNING_CB_THRESHOLD, cooldownMs: WARNING_CB_COOLDOWN_MS },
        sinks: ['backend-log'],
      },
    }, {
      'backend-log': (_family, payload) => {
        const body = { summary: payload.summary, full: payload.full || '' };
        if (payload.alertType) body.alertType = payload.alertType;
        if (payload.dedupeKey) body.dedupeKey = payload.dedupeKey;
        return backendApi('POST', '/api/system/info', body).then(() => {
          if (!this._backendHealthy) {
            this._backendHealthy = true;
            this._reconcileSuspendLogged = false;
            console.log('Backend reachable again — resuming reconcile polling');
          }
        }).catch(e => {
          console.error('Failed to post warning:', e.message);
          this._backendHealthy = false;
          throw e; // re-throw so router CB tracks the failure
        });
      },
    });
  }

  callBackendApi(method, routePath, body, contextLabel = '') {
    return backendApi(method, routePath, body, contextLabel);
  }

  /**
   * Serialize everything that can look up-then-create a DM room for one key
   * (agent→human message path, dm_ensure, !dm, blocked alerts, inbound DM
   * adoption, agent↔agent mirroring, bot greeting DMs). SSE handlers run
   * fire-and-forget, so without this two concurrent events for the same pair
   * each created a room. Callers queue in order; `fn` runs alone per key.
   * Not re-entrant: never call it again for the same key from inside `fn`.
   */
  async _withDmKeyLock(key, fn) {
    const lockKey = String(key || '').toLowerCase();
    const previous = this._dmKeyLocks.get(lockKey) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this._dmKeyLocks.set(lockKey, tail);
    try {
      await previous;
      return await fn();
    } finally {
      release();
      if (this._dmKeyLocks.get(lockKey) === tail) this._dmKeyLocks.delete(lockKey);
    }
  }

  async fetchKnownAgentNames() {
    const payload = await this.callBackendApi('GET', '/api/agents?view=names');
    return normalizeAgentNameList(payload);
  }

  sleep(ms) {
    return sleep(ms);
  }

  rememberBlockedAlertRoom(agentName, roomId) {
    const canonicalAgent = this.resolveKnownAgentName(agentName) || this.normalizeName(agentName);
    const normalizedRoom = (typeof roomId === 'string' && roomId.trim()) ? roomId.trim() : '';
    if (!canonicalAgent || !normalizedRoom) return;
    let rooms = this.blockedAlertRooms.get(canonicalAgent);
    if (!rooms) {
      rooms = new Set();
      this.blockedAlertRooms.set(canonicalAgent, rooms);
    }
    rooms.add(normalizedRoom);
  }

  consumeBlockedAlertRooms(agentName) {
    const canonicalAgent = this.resolveKnownAgentName(agentName) || this.normalizeName(agentName);
    if (!canonicalAgent) return [];
    const rooms = this.blockedAlertRooms.get(canonicalAgent);
    this.blockedAlertRooms.delete(canonicalAgent);
    return rooms ? [...rooms] : [];
  }

  normalizeName(value) {
    if (typeof value !== 'string') return '';
    return value.trim();
  }

  nameKey(value) {
    const normalized = this.normalizeName(value);
    return normalized ? normalized.toLowerCase() : '';
  }

  sameName(a, b) {
    const aKey = this.nameKey(a);
    const bKey = this.nameKey(b);
    return Boolean(aKey) && aKey === bKey;
  }

  addKnownAgent(name) {
    const normalized = this.normalizeName(name);
    if (!normalized) return null;
    const key = this.nameKey(normalized);
    const existing = this.knownAgentIndex.get(key);
    if (existing) return existing;
    this.knownAgents.add(normalized);
    this.knownAgentIndex.set(key, normalized);
    return normalized;
  }

  resolveKnownAgentName(name) {
    const normalized = this.normalizeName(name);
    if (!normalized) return null;
    if (this.knownAgents.has(normalized)) return normalized;
    return this.knownAgentIndex.get(this.nameKey(normalized)) || null;
  }

  resolveAgentTokenName(name) {
    const resolvedKnown = this.resolveKnownAgentName(name);
    if (resolvedKnown && Object.prototype.hasOwnProperty.call(state.agentTokens, resolvedKnown)) {
      return resolvedKnown;
    }
    const normalized = this.normalizeName(name);
    if (!normalized) return resolvedKnown;
    if (Object.prototype.hasOwnProperty.call(state.agentTokens, normalized)) return normalized;
    const key = this.nameKey(normalized);
    for (const tokenName of Object.keys(state.agentTokens || {})) {
      if (this.nameKey(tokenName) === key) return tokenName;
    }
    return resolvedKnown;
  }

  // Not a registered agent → human
  isHuman(name) {
    return !this.isKnownAgentName(name);
  }

  // Expose state for bot commands
  getBridgeState() {
    return {
      roomGroupMap: state.roomGroupMap,
      groupRoomMap: state.groupRoomMap,
      dmRooms: state.dmRooms || {},
      agentTokens: Object.fromEntries(Object.keys(state.agentTokens).map(k => [k, '***'])),
    };
  }

  // Expose groupRoomMap for /group command
  get groupRoomMap() { return state.groupRoomMap; }

  getBotToken() { return state.botToken; }
  getAgentToken(name) {
    const tokenName = this.resolveAgentTokenName(name);
    return tokenName ? (state.agentTokens[tokenName] || null) : null;
  }
  isKnownAgentName(name) { return Boolean(this.resolveKnownAgentName(name)); }

  async ensureAgentToken(agentName, context = 'unknown') {
    const normalized = this.normalizeName(agentName);
    if (!normalized) return null;
    const canonical = this.addKnownAgent(normalized) || normalized;
    let token = this.getAgentToken(canonical);
    if (token) return token;
    try {
      await ensureAgentAccount(canonical);
      this.addKnownAgent(canonical);
      token = this.getAgentToken(canonical);
      if (!token) {
        console.warn(`Agent token still missing after ensureAgentAccount for "${canonical}" (context=${context})`);
        return null;
      }
      console.log(`Backfilled Matrix token for agent "${canonical}" (context=${context})`);
      return token;
    } catch (e) {
      console.warn(`Failed to ensure Matrix token for agent "${canonical}" (context=${context}): ${e.message}`);
      return null;
    }
  }

  rememberMatrixEvent(eventId, msgId = null) {
    if (!eventId) return;
    const prev = this.recentMatrixEvents.get(eventId);
    const next = { ts: Date.now(), msgId: msgId || prev?.msgId || null };
    this.recentMatrixEvents.set(eventId, next);

    if (this.recentMatrixEvents.size > 5000) {
      const cutoff = Date.now() - (6 * 60 * 60 * 1000); // 6h
      for (const [eid, meta] of this.recentMatrixEvents.entries()) {
        if (!meta || meta.ts < cutoff) this.recentMatrixEvents.delete(eid);
      }
      if (this.recentMatrixEvents.size > 4500) {
        // Hard cap fallback: drop oldest keys.
        const keep = [...this.recentMatrixEvents.entries()]
          .sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0))
          .slice(0, 3500);
        this.recentMatrixEvents = new Map(keep);
      }
    }
  }

  isDuplicateMatrixEvent(eventId) {
    if (!eventId) return false;
    return this.recentMatrixEvents.has(eventId);
  }

  resolveReplyToMessageId(replyEventId) {
    if (!replyEventId) return null;
    return this.recentMatrixEvents.get(replyEventId)?.msgId || null;
  }

  async cacheInboundMediaToLocal(content) {
    const { mxc, name, mime, size } = mediaMetaFromContent(content);
    if (!mxc) return null;
    if (Number.isFinite(size) && size > MATRIX_MEDIA_CACHE_MAX_BYTES) {
      console.warn(`Skipped Matrix media ${mxc}: media exceeds max bytes (${MATRIX_MEDIA_CACHE_MAX_BYTES})`);
      return null;
    }
    const mediaUrl = matrixMxcToClientMediaUrl(mxc);
    if (!mediaUrl) return null;

    const extByMime = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/svg+xml': '.svg',
      'image/avif': '.avif',
      'image/heic': '.heic',
      'application/pdf': '.pdf',
      'application/json': '.json',
      'text/plain': '.txt',
      'text/markdown': '.md',
      'text/csv': '.csv',
      'application/zip': '.zip',
    };
    const fallbackExt = (() => {
      if (typeof name !== 'string') return '.bin';
      const m = name.toLowerCase().match(/\.[a-z0-9]{1,8}$/);
      return m ? m[0] : '.bin';
    })();
    const ext = extByMime[(mime || '').toLowerCase()] || fallbackExt;

    const authToken = this.getBotToken();
    const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    try {
      const res = await fetch(mediaUrl, { headers });
      if (!res.ok) return null;
      const body = await responseBufferWithLimit(res, MATRIX_MEDIA_CACHE_MAX_BYTES);
      if (body.error) {
        console.warn(`Skipped Matrix media ${mxc}: ${body.error}`);
        return null;
      }
      const buf = body.buffer;
      const digest = createHash('sha256').update(buf).digest('hex').slice(0, 16);
      const filePath = path.join(MEDIA_DIR, `${Date.now()}-${digest}${ext}`);
      writeFileSync(filePath, buf);
      return filePath;
    } catch (e) {
      console.warn(`Failed to cache Matrix media ${mxc}: ${e.message}`);
      return null;
    }
  }

  async inferReplyMention({ groupName, humanName, replyTo, mentions }) {
    if (!groupName || !replyTo) return null;

    const agentMentions = (mentions || []).filter(name => this.isKnownAgentName(name));
    if (agentMentions.length > 0) return null;

    let replied = null;
    try {
      replied = await backendApi('GET', `/api/messages/${encodeURIComponent(replyTo)}`);
    } catch (e) {
      console.warn(`Reply mention inference failed for ${replyTo}: ${e.message}`);
      return null;
    }
    if (!replied || replied.error) return null;
    if (typeof replied.group === 'string' && replied.group !== groupName) return null;

    const choices = [];
    const seen = new Set();
    const pushChoice = (name, reason) => {
      if (typeof name !== 'string') return;
      const n = name.trim();
      if (!n || n === humanName) return;
      const canonical = this.resolveKnownAgentName(n);
      if (!canonical) return;
      if (seen.has(canonical)) return;
      seen.add(canonical);
      choices.push({ name: canonical, reason });
    };

    pushChoice(replied.from, 'reply_author');

    if (Array.isArray(replied.mentions) && replied.mentions.length === 1) {
      pushChoice(replied.mentions[0], 'reply_single_mention');
    }

    pushChoice(replied.to, 'reply_direct_target');

    if (choices.length === 1) return choices[0];
    if (choices.length > 1) {
      console.warn(`Reply mention inference ambiguous for ${replyTo}: ${choices.map(c => c.name).join(', ')}`);
    }
    return null;
  }

  postWarning(message, { kind = 'general', scope = '' } = {}) {
    const prefix = (message.match(/^[A-Za-z ]+/) || [''])[0].trim();
    const dedupeKey = `bridge_warning:${kind}:${scope}:${prefix}`;
    this._warningRouter.emit('warning', {
      dedupeKey,
      summary: `⚠️ Bridge warning: ${message}`,
      full: '',
      alertType: 'bridge_warning',
    });
  }

  async start() {
    console.log('=== Agent Chat Matrix Bridge ===');
    console.log(`Homeserver: ${HOMESERVER}`);
    console.log(`Backend: ${BACKEND_URL}`);

    // 0. Wait for backend to be ready
    const STARTUP_MAX_RETRIES = 5;
    const STARTUP_RETRY_DELAY_MS = 2000;
    for (let attempt = 1; attempt <= STARTUP_MAX_RETRIES; attempt++) {
      try {
        await backendApi('GET', '/health', null, 'context=bridge:startup-health-check');
        console.log('Backend health check passed');
        break;
      } catch (e) {
        if (attempt === STARTUP_MAX_RETRIES) {
          console.error(`[FATAL] Backend not reachable after ${STARTUP_MAX_RETRIES} attempts — exiting`);
          process.exit(1);
        }
        console.warn(`Backend not ready (attempt ${attempt}/${STARTUP_MAX_RETRIES}): ${e.message} — retrying in ${STARTUP_RETRY_DELAY_MS}ms`);
        await sleep(STARTUP_RETRY_DELAY_MS);
      }
    }

    // 1. Ensure bot account
    const botToken = await ensureBotAccount();
    this.botClient = new MatrixClient(HOMESERVER, botToken, new SimpleFsStorageProvider(path.join(DATA_DIR, 'bot-store.json')));
    // Trust-checked invite handler replaces AutojoinRoomsMixin (5.8.1)
    this.botClient.on('room.invite', async (roomId, inviteEvent) => {
      const inviter = inviteEvent?.sender || null;
      const trust = getRoomTrust(roomId, { inviterMxid: inviter });
      roomTrustLog('bot-invite', roomId, trust, `inviter=${inviter}`);
      if (!trust.trusted && MATRIX_TRUST_MODE === 'enforce') {
        console.log(`[trust:enforce] Rejecting bot invite to untrusted room ${roomId}`);
        try { await this.botClient.leaveRoom(roomId); } catch {}
        return;
      }
      try {
        await this.botClient.joinRoom(roomId);
        if (trust.trusted) markRoomTrusted(roomId, { inviter });
      } catch (e) {
        console.warn(`Failed to join room ${roomId}: ${e.message}`);
      }
    });
    this.botUserId = await this.botClient.getUserId();
    console.log(`Bot: ${this.botUserId}`);

    // 2. Ensure agent accounts for all known agents
    const agents = await this.fetchKnownAgentNames();
    const validAgentNames = new Set();
    const validAgentKeys = new Set();
    for (const agentName of agents) {
      validAgentNames.add(agentName);
      validAgentKeys.add(this.nameKey(agentName));
      await ensureAgentAccount(agentName);
      this.addKnownAgent(agentName);
    }
    // Drop stale tokens that were created for non-agent users.
    let cleanedTokenCount = 0;
    for (const name of Object.keys(state.agentTokens || {})) {
      if (!validAgentNames.has(name) && !validAgentKeys.has(this.nameKey(name))) {
        delete state.agentTokens[name];
        cleanedTokenCount++;
      }
    }
    if (cleanedTokenCount > 0) {
      saveState();
      console.log(`Pruned ${cleanedTokenCount} stale Matrix tokens for non-agent users`);
    }
    console.log(`Agent accounts: ${this.knownAgents.size}`);

    // 3. Set up bot commands
    this.commands = new BotCommands({
      botClient: this.botClient,
      bridge: this,
      botUserId: this.botUserId,
    });

    // 4. Set up Matrix event listeners
    this.botClient.on('room.message', this.onRoomMessage.bind(this));
    this.botClient.on('room.event', this.onRoomEvent.bind(this));

    // 5. Start bot sync
    await this.botClient.start();
    console.log('Bot syncing...');

    // 6. Listen to backend SSE for agent-chat → Matrix
    this.connectSSE();

    // 7. Scan all joined rooms for unmapped groups + backfill avatars
    await this.scanJoinedRooms();
    if (AUTO_AVATAR_ENABLED) {
      await this.backfillAvatars();
    }
    setInterval(() => this.scanJoinedRooms(), 120_000);

    // 8. Periodically check agent accounts for pending invites
    this.pollAgentInvites();
    setInterval(() => this.pollAgentInvites(), 30_000);

    // 8. Poll for new agents and humans
    await this.pollRegistrations();
    setInterval(() => this.pollRegistrations(), 30_000);

    console.log('Bridge running.');
  }

  async pollRegistrations() {
    // Poll new agents from backend
    try {
      const agents = await this.fetchKnownAgentNames();
      const validAgentNames = new Set(agents);
      const validAgentKeys = new Set(agents.map(name => this.nameKey(name)));
      for (const agentName of agents) {
        const wasKnown = this.isKnownAgentName(agentName);
        const canonicalName = this.addKnownAgent(agentName) || this.normalizeName(agentName);
        if (canonicalName && !this.getAgentToken(canonicalName)) {
          await this.ensureAgentToken(canonicalName, 'registration_poll');
        }
        if (!wasKnown) {
          console.log(`Discovered new agent: ${agentName}`);
        }
      }
      let pruned = 0;
      for (const name of Object.keys(state.agentTokens || {})) {
        if (!validAgentNames.has(name) && !validAgentKeys.has(this.nameKey(name))) {
          delete state.agentTokens[name];
          pruned++;
        }
      }
      if (pruned > 0) {
        saveState();
        console.log(`Pruned ${pruned} stale Matrix tokens during registration poll`);
      }
    } catch (e) {
      console.error('Failed to poll agents:', e.message);
    }

    // Discover humans from Matrix user directory and greet them
    await this.discoverAndGreetHumans();
  }

  async discoverAndGreetHumans() {
    if (!state.greetedHumans) state.greetedHumans = [];
    const SKIP_USERS = new Set([BOT_USERNAME, 'conduit']);
    const candidates = new Map();

    for (const rawUser of MATRIX_GREETING_MXIDS) {
      const userId = humanUserId(rawUser);
      candidates.set(userId, { user_id: userId });
    }

    try {
      const res = await fetch(`${HOMESERVER}/_matrix/client/v3/user_directory/search`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${state.botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ search_term: '', limit: 100 }),
      });
      const data = await res.json();
      for (const user of data.results || []) {
        if (!user?.user_id) continue;
        candidates.set(user.user_id, user);
        const localpart = isFullMxid(user.user_id) ? mxidLocalpart(user.user_id) : '';
        if (localpart && !localpart.startsWith('_') && !SKIP_USERS.has(localpart)) {
          rememberHumanMxid(user.user_id); // directory entries are server-attested
        }
      }
    } catch (e) {
      console.error('Failed to discover humans:', e.message);
    }

    for (const user of candidates.values()) {
      const match = user.user_id.match(/^@([^:]+):/);
      if (!match) continue;
      const name = match[1];

      // Skip agents, bot, system accounts, underscore-prefixed
      if (name.startsWith(AGENT_PREFIX)) continue;
      if (name.startsWith('_')) continue;
      if (SKIP_USERS.has(name)) continue;
      if (state.greetedHumans.includes(humanDmKey(name))) continue;

      // This is an ungreeted human — create DM and greet
      await this.greetHuman(name, user.user_id);
    }
  }

  async ensureBotDmRoom(humanName, matrixUserId) {
    if (!state.botDmRooms) state.botDmRooms = {};
    const dmKey = humanDmKey(humanName);
    if (state.botDmRooms[dmKey]) return state.botDmRooms[dmKey];
    return this._withDmKeyLock(`botdm:${dmKey}`, () => this._ensureBotDmRoomLocked(humanName, matrixUserId, dmKey));
  }

  async _ensureBotDmRoomLocked(humanName, matrixUserId, dmKey) {
    if (state.botDmRooms[dmKey]) return state.botDmRooms[dmKey];
    try {
      const res = await fetch(`${HOMESERVER}/_matrix/client/v3/createRoom`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${state.botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_direct: true,
          invite: [matrixUserId],
          preset: 'trusted_private_chat',
        }),
      });
      const data = await res.json();
      if (data.room_id) {
        state.botDmRooms[dmKey] = data.room_id;
        markRoomTrusted(data.room_id, { botDm: true, human: dmKey });
        saveState();
        return data.room_id;
      }
      console.error(`Failed to create bot DM room for ${humanName}:`, data);
    } catch (e) {
      console.error(`Error creating bot DM room for ${humanName}:`, e.message);
    }
    return null;
  }

  async greetHuman(humanName, matrixUserId) {
    const roomId = await this.ensureBotDmRoom(humanName, matrixUserId);
    if (!roomId) return;

    try {
      await this.botClient.sendMessage(roomId, {
        msgtype: 'm.text',
        body: `Hey ${humanName}! I'm the Agent Bridge bot.\n\nSend !help to see what I can do — manage agents, groups, sessions, and more.`,
        format: 'org.matrix.custom.html',
        formatted_body: `Hey <b>${humanName}</b>! I'm the Agent Bridge bot.<br><br>Send <code>!help</code> to see what I can do — manage agents, groups, sessions, and more.`,
      });

      if (!state.greetedHumans) state.greetedHumans = [];
      state.greetedHumans.push(humanDmKey(humanName));
      saveState();
      console.log(`Greeted human: ${humanName}`);
    } catch (e) {
      console.error(`Failed to greet ${humanName}:`, e.message);
    }
  }

  async sendDeliveryNotice(roomId, text) {
    if (!text) return;
    try {
      await this.botClient.sendMessage(roomId, { msgtype: 'm.text', body: text });
    } catch (e) {
      console.error('Failed to send delivery notice:', e.message);
    }
  }

  async handleMessageDeliveryFeedback(roomId, result) {
    if (!result || typeof result !== 'object') return;
    const lines = [];

    if (result.error) {
      lines.push(`⚠️ Message not delivered: ${result.error}`);
    }

    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    for (const warning of warnings) {
      if (warning.code === 'target_offline' && warning.target) {
        const reason = warning.reason ? ` (${warning.reason})` : '';
        if (warning.queued) {
          lines.push(`⚠️ @${warning.target} is offline${reason}. Message queued; it will be delivered when the agent is online. It may be time-sensitive.`);
        } else {
          lines.push(`⚠️ @${warning.target} is offline${reason}. Message archived only and was not delivered.`);
        }
        continue;
      }
      if (warning.code === 'mentions_offline' && Array.isArray(warning.targets) && warning.targets.length > 0) {
        const targets = warning.targets
          .filter(t => t?.target)
          .map(t => `@${t.target}${t.reason ? ` (${t.reason})` : ''}`)
          .join(', ');
        if (targets) {
          lines.push(`⚠️ Offline mentions were archived only: ${targets}.`);
        }
        continue;
      }
      if (warning.code === 'mentions_unknown' && Array.isArray(warning.targets) && warning.targets.length > 0) {
        const targets = warning.targets
          .filter(t => t?.target)
          .map(t => `@${t.target}`)
          .join(', ');
        if (targets) {
          lines.push(`⚠️ Mention targets not found in agent registry: ${targets}.`);
        }
        continue;
      }
      if (warning.code === 'mentions_not_in_group' && Array.isArray(warning.targets) && warning.targets.length > 0) {
        const targets = warning.targets
          .filter(t => t?.target)
          .map(t => `@${t.target}`)
          .join(', ');
        if (targets) {
          lines.push(`⚠️ Mentions not delivered because targets are not members of this group: ${targets}.`);
        }
      }
    }

    if (lines.length > 0) {
      await this.sendDeliveryNotice(roomId, lines.join('\n'));
    }
  }

  async submitHumanMessage(roomId, payload) {
    try {
      const result = await this.callBackendApi('POST', '/api/messages', payload);
      await this.handleMessageDeliveryFeedback(roomId, result);
      return result;
    } catch (e) {
      if (isTimeoutAbortError(e)) {
        try {
          await this.sleep(BACKEND_FETCH_RETRY_DELAY_MS);
          const retryResult = await this.callBackendApi('POST', '/api/messages', payload, 'retry=1');
          await this.handleMessageDeliveryFeedback(roomId, retryResult);
          return retryResult;
        } catch (retryError) {
          const detail = isTimeoutAbortError(retryError)
            ? 'timeout'
            : String(retryError?.message || retryError);
          const notice = `⚠️ Message delivery failed after retry (${detail}).`;
          await this.sendDeliveryNotice(roomId, notice);
          return { error: detail };
        }
      }
      const detail = String(e?.message || e);
      await this.sendDeliveryNotice(roomId, `⚠️ Message delivery failed (${detail}).`);
      return { error: detail };
    }
  }

  // ── Matrix → Agent-chat ───────────────────────────────────────────
  async onRoomMessage(roomId, event) {
    const eventId = event?.event_id || null;
    if (eventId && this.isDuplicateMatrixEvent(eventId)) return;

    if (shouldIgnoreAgentForward(event?.content)) return;

    const parsed = parseInboundTextMessage(event.content);
    if (parsed.skip) return;

    const senderId = event.sender;

    // Ignore messages from our agent accounts (prevent loops)
    if (isAgentUser(senderId)) return;
    if (senderId === this.botUserId) return;

    // Room trust gate (5.8.1)
    const msgTrust = getRoomTrust(roomId);
    if (!msgTrust.trusted) {
      roomTrustLog('message-ingress', roomId, msgTrust, `sender=${senderId}`);
      if (MATRIX_TRUST_MODE === 'enforce') return;
    }

    const groupName = groupForRoom(roomId);
    const humanName = humanNameFromUserId(senderId);
    let body = parsed.body;
    if (event.content?.msgtype === 'm.image' || event.content?.msgtype === 'm.file') {
      const localPath = await this.cacheInboundMediaToLocal(event.content);
      if (localPath) {
        body = `${body}\nLocalPath: ${localPath}`;
      }
    }
    const mentions = parseMentions(event.content, body);
    const replyTo = this.resolveReplyToMessageId(parsed.replyEventId);
    let effectiveMentions = mentions
      .map(name => this.resolveKnownAgentName(name) || name)
      .filter(Boolean);

    if (groupName && replyTo) {
      const inferred = await this.inferReplyMention({
        groupName,
        humanName,
        replyTo,
        mentions: effectiveMentions,
      });
      if (inferred?.name) {
        effectiveMentions = [...new Set([...effectiveMentions, inferred.name])];
        console.log(`Reply mention inferred in ${groupName}: @${inferred.name} (${inferred.reason}, reply_to=${replyTo})`);
      }
    }

    // The homeserver just attested the sender's MXID — remember it so replies,
    // invites and DM keys use the real account rather than a composed one.
    rememberHumanMxid(senderId);

    // Check if this is a DM room (bot-DM or agent-DM)
    let targetAgent = null;
    let isBotDm = false;
    try {
      const members = await this.botClient.getJoinedRoomMembers(roomId);
      const nonBot = members.filter(m => m !== this.botUserId);
      const agentMembers = nonBot.filter(m => isAgentUser(m));
      const humanMembers = nonBot.filter(m => !isAgentUser(m));
      for (const member of humanMembers) rememberHumanMxid(member);

      if (agentMembers.length === 1 && humanMembers.length >= 1 && !isAgentUser(senderId)) {
        // 1 agent + 1-2 humans + bot → agent DM
        targetAgent = agentNameFromUserId(agentMembers[0]);
      } else if (agentMembers.length === 0 && humanMembers.length === 1) {
        // Exactly 1 human + bot in room → bot command DM
        isBotDm = true;
      }
    } catch (e) {
      console.warn(`Failed to inspect room members for ${roomId}: ${e.message}`);
    }

    // ! commands work in any room (bot-DM, group, agent-DM)
    // Strip Matrix mention prefix — pills resolve to "display_name: text" in plain body.
    // Use formatted_body to detect: if HTML starts with a mention pill <a href="matrix.to/...">
    // followed by ": !cmd", strip the prefix from plain body to extract the command.
    let cmdBody = body.trim();
    if (!cmdBody.startsWith('!') && event.content?.formatted_body) {
      const fmtBody = event.content.formatted_body;
      if (/^<a\s+href="https:\/\/matrix\.to\/#\/@[^"]+">.*?<\/a>\s*:\s*!/i.test(fmtBody)) {
        const cmdIdx = cmdBody.indexOf('!');
        if (cmdIdx > 0) {
          cmdBody = cmdBody.slice(cmdIdx).trim();
        }
      }
    }
    if (cmdBody.startsWith('!')) {
      const context = { groupName, targetAgent };
      console.log(`Bot command from ${humanName} in ${groupName || targetAgent || 'bot-DM'}: ${cmdBody.slice(0, 80)}`);
      await this.commands.handle(roomId, senderId, cmdBody, context);
      if (eventId) this.rememberMatrixEvent(eventId);
      return;
    }

    // Routing order: bot-DM, then a room mapped to a group is ALWAYS a group
    // (even with a single agent joined), and only then the "one agent + human(s)"
    // DM heuristic. Classifying a single-agent group as a DM made the agent reply
    // with send_message(to=human), and the bridge then opened a new DM room.
    if (isBotDm) {
      // Non-command text in bot DM
      await this.commands.handle(roomId, senderId, body, {});
      if (eventId) this.rememberMatrixEvent(eventId);
    } else if (groupName) {
      // Group message from human
      console.log(`Matrix group: ${humanName} → ${groupName}: ${body.slice(0, 80)}`);
      // Ensure @ prefix on mentioned names in body (Matrix pills strip @ in plain text)
      let summary = body;
      for (const name of effectiveMentions) {
        const re = new RegExp(`(?<!@)\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
        summary = summary.replace(re, '@$&');
      }
      const result = await this.submitHumanMessage(roomId, {
        from: humanName,
        group: groupName,
        type: 'human',
        summary,
        full: '',
        mentions: effectiveMentions,
        reply_to: replyTo,
        source: 'matrix',
        source_room: roomId,
        source_event_id: eventId,
        sender_mxid: senderId,
        trust_level: MATRIX_OPERATOR_MXIDS.has(senderId) ? 'operator' : 'external',
      });
      if (eventId && result?.id) this.rememberMatrixEvent(eventId, result.id);
      if (result?.id) {
        this.rememberMessageRoute(result.id, { from: humanName, to: null, group: groupName, sourceRoom: roomId, senderMxid: senderId });
      }
    } else if (targetAgent) {
      // DM to agent. Record this room for the pair BEFORE submitting, so the
      // agent's reply (which may arrive immediately) goes back here.
      await this.noteInboundHumanDm(roomId, targetAgent, senderId);
      console.log(`Matrix DM: ${humanName} → ${targetAgent}: ${body.slice(0, 80)}`);
      const result = await this.submitHumanMessage(roomId, {
        from: humanName,
        to: targetAgent,
        type: 'human',
        summary: body,
        full: '',
        mentions: [],
        reply_to: replyTo,
        source: 'matrix',
        source_room: roomId,
        source_event_id: eventId,
        target_type: 'agent',
        sender_mxid: senderId,
        trust_level: MATRIX_OPERATOR_MXIDS.has(senderId) ? 'operator' : 'external',
      });
      if (eventId && result?.id) this.rememberMatrixEvent(eventId, result.id);
      if (result?.id) {
        this.rememberMessageRoute(result.id, { from: humanName, to: targetAgent, group: null, sourceRoom: roomId, senderMxid: senderId });
      }
    }
    // else: unknown room, ignore
  }

  async onRoomEvent(roomId, event) {
    // Ignore historical events from before bridge startup
    // But always process m.room.name (needed for mapping rooms bot joins after creation)
    if (event.type !== 'm.room.name' && event.origin_server_ts && event.origin_server_ts < this.startupTs) return;

    // Room trust gate (5.8.1)
    const eventTrust = getRoomTrust(roomId);
    if (!eventTrust.trusted) {
      roomTrustLog('room-event', roomId, eventTrust, `type=${event.type}`);
      if (MATRIX_TRUST_MODE === 'enforce') return;
    }

    // Handle room creation, membership changes
    if (event.type === 'm.room.name' && event.content?.name) {
      const name = event.content.name;
      // Skip DM/SPY rooms — these are not groups
      if (name.startsWith('DM: ') || name.startsWith('SPY: ')) {
        // Don't map as group, but update roomGroupMap if it was previously mapped wrong
        const oldGroup = groupForRoom(roomId);
        if (oldGroup && (oldGroup.startsWith('SPY: ') || oldGroup.startsWith('DM: '))) {
          // Update the mapping to the new name
          mapRoom(roomId, name);
        }
      } else if (!groupForRoom(roomId)) {
        // New room name set → map to group
        const existing = await backendApi('GET', `/api/groups/${encodeURIComponent(name)}`);
        if (existing.error) {
          // Create group in backend
          const joinedMembers = await this.botClient.getJoinedRoomMembers(roomId);
          const members = joinedMembers.filter(m => isAgentUser(m)).map(m => agentNameFromUserId(m)).filter(Boolean);
          const humanMembers = joinedMembers
            .filter(m => !isAgentUser(m) && m !== this.botUserId)
            .map(m => humanNameFromUserId(m))
            .filter(Boolean);
          this._bridgeCreatedGroups.add(name);
          await backendApi('POST', '/api/groups', {
            name,
            members: [...members, ...humanMembers],
          });
          console.log(`Created group "${name}" from Matrix room`);
        }
        mapRoom(roomId, name);
        await this.reconcileRoomGroupMembership(roomId, name);
      } else {
        const mapped = groupForRoom(roomId);
        if (mapped !== name && !name.startsWith('DM: ') && !name.startsWith('SPY: ')) {
          const existing = await backendApi('GET', `/api/groups/${encodeURIComponent(name)}`);
          if (existing.error) {
            const joinedMembers = await this.botClient.getJoinedRoomMembers(roomId);
            const members = joinedMembers.filter(m => isAgentUser(m)).map(m => agentNameFromUserId(m)).filter(Boolean);
            const humanMembers = joinedMembers
              .filter(m => !isAgentUser(m) && m !== this.botUserId)
              .map(m => humanNameFromUserId(m))
              .filter(Boolean);
            this._bridgeCreatedGroups.add(name);
            await backendApi('POST', '/api/groups', {
              name,
              members: [...members, ...humanMembers],
            });
            console.log(`Created group "${name}" from Matrix room rename`);
          }
          mapRoom(roomId, name);
          console.log(`Room ${roomId} renamed mapping: "${mapped}" -> "${name}"`);
          await this.reconcileRoomGroupMembership(roomId, name);
        } else {
          await this.reconcileRoomGroupMembership(roomId, mapped);
        }
      }
    }

    if (event.type === 'm.room.member') {
      const targetUserId = event.state_key;
      const membership = event.content?.membership;

      // Bot joined a room → check if it needs mapping
      if (targetUserId === this.botUserId && membership === 'join') {
        await this.tryMapRoom(roomId);
        return;
      }

      // Bot kicked/left from a group room → remove group mapping
      if (targetUserId === this.botUserId && (membership === 'leave' || membership === 'ban')) {
        const groupName = groupForRoom(roomId);
        if (groupName) {
          delete state.roomGroupMap[roomId];
          delete state.groupRoomMap[groupName];
          saveState();
          console.log(`Bot removed from room ${roomId}, unmapped group "${groupName}"`);
        }
        return;
      }

      if (membership === 'join' && targetUserId && targetUserId !== this.botUserId) {
        rememberHumanMxid(targetUserId); // no-op for agent accounts
      }

      const groupName = groupForRoom(roomId);
      if (!groupName) return;
      // Skip membership events for rooms we just created (prevents echo loop)
      if (this.recentlyCreatedRooms.has(roomId)) return;

      let memberName;
      if (isAgentUser(targetUserId)) {
        memberName = agentNameFromUserId(targetUserId);
      } else if (targetUserId !== this.botUserId) {
        memberName = humanNameFromUserId(targetUserId);
      }

      if (!memberName) return;

      if (membership === 'join') {
        await backendApi('POST', `/api/groups/${encodeURIComponent(groupName)}/members`, { add: [memberName] });
        console.log(`Added ${memberName} to group ${groupName}`);
      } else if (membership === 'leave' || membership === 'ban') {
        await backendApi('POST', `/api/groups/${encodeURIComponent(groupName)}/members`, { remove: [memberName] });
        console.log(`Removed ${memberName} from group ${groupName}`);
      }
    }

    // Room tombstone → clean up mapping and migrate DM rooms
    if (event.type === 'm.room.tombstone') {
      const replacementRoom = event.content?.replacement_room;
      const groupName = groupForRoom(roomId);
      if (groupName) {
        delete state.roomGroupMap[roomId];
        delete state.groupRoomMap[groupName];
        if (replacementRoom) {
          state.roomGroupMap[replacementRoom] = groupName;
          state.groupRoomMap[groupName] = replacementRoom;
          console.log(`Room ${roomId} tombstoned, migrated group "${groupName}" → ${replacementRoom}`);
        } else {
          console.log(`Room ${roomId} tombstoned, unmapped group "${groupName}"`);
        }
        saveState();
      }
      // Migrate DM room mappings (every key pointing at the room, incl. last-used rooms)
      if (!state.dmRooms) state.dmRooms = {};
      let dmMigrated = false;
      for (const [key, mappedRoomId] of Object.entries(state.dmRooms)) {
        if (mappedRoomId === roomId) {
          dmMigrated = true;
          if (replacementRoom) {
            state.dmRooms[key] = replacementRoom;
            this.dmRooms.set(key, replacementRoom);
            console.log(`Room ${roomId} tombstoned, migrated DM "${key}" → ${replacementRoom}`);
          } else {
            delete state.dmRooms[key];
            this.dmRooms.delete(key);
            console.log(`Room ${roomId} tombstoned, unmapped DM "${key}"`);
          }
        }
      }
      for (const [key, lastRoomId] of Object.entries(state.dmLastRooms || {})) {
        if (lastRoomId !== roomId) continue;
        dmMigrated = true;
        if (replacementRoom) state.dmLastRooms[key] = replacementRoom;
        else delete state.dmLastRooms[key];
      }
      if (state.adoptedDmRooms?.[roomId]) {
        dmMigrated = true;
        if (replacementRoom) state.adoptedDmRooms[replacementRoom] = state.adoptedDmRooms[roomId];
        delete state.adoptedDmRooms[roomId];
      }
      if (dmMigrated) {
        // Migrate room avatar mapping
        if (state.roomAvatars?.[roomId]) {
          if (replacementRoom) state.roomAvatars[replacementRoom] = state.roomAvatars[roomId];
          delete state.roomAvatars[roomId];
        }
        saveState();
      }
    }
  }

  async scanJoinedRooms() {
    // If backend was marked unhealthy, probe it before running a full scan
    if (!this._backendHealthy) {
      try {
        await backendApi('GET', '/api/agents?view=names', null, 'context=reconcile:health-probe');
        this._backendHealthy = true;
        this._reconcileSuspendLogged = false;
        console.log('Backend reachable again — resuming reconcile polling');
      } catch {
        if (!this._reconcileSuspendLogged) {
          console.warn('Reconcile suspended — backend is unresponsive');
          this._reconcileSuspendLogged = true;
        }
        return;
      }
    }
    try {
      const rooms = await this.botClient.getJoinedRooms();
      let trusted = 0, untrusted = 0, newlyDetected = 0;
      for (const roomId of rooms) {
        const trust = getRoomTrust(roomId);
        if (!trust.trusted) {
          untrusted++;
          if (!this._loggedUntrustedRooms.has(roomId)) {
            this._loggedUntrustedRooms.add(roomId);
            newlyDetected++;
            roomTrustLog('scan-joined', roomId, trust);
          }
          if (MATRIX_TRUST_MODE === 'enforce') {
            try { await this.botClient.leaveRoom(roomId); } catch {}
            continue;
          }
        } else {
          trusted++;
          this._loggedUntrustedRooms.delete(roomId);
        }
        const mappedGroup = groupForRoom(roomId);
        if (mappedGroup) {
          await this.reconcileRoomGroupMembership(roomId, mappedGroup);
          await ensureRoomAvatar(roomId, mappedGroup);
          continue;
        }
        const discoveredGroup = await this.tryMapRoom(roomId);
        if (discoveredGroup) {
          await this.reconcileRoomGroupMembership(roomId, discoveredGroup);
          await ensureRoomAvatar(roomId, discoveredGroup);
        }
      }
      if (untrusted > 0) console.log(`[trust] scan summary: ${trusted} trusted, ${untrusted} untrusted (${newlyDetected} newly detected)`);
    } catch (e) {
      console.error('Failed to scan joined rooms:', e.message);
    }
  }

  async backfillAvatars() {
    if (!AUTO_AVATAR_ENABLED) return;
    // Agent user avatars
    for (const agentName of Object.keys(state.agentTokens)) {
      await ensureAgentAvatar(agentName);
    }
    // DM room avatars
    for (const [key, roomId] of Object.entries(state.dmRooms || {})) {
      if (!roomId) continue;
      const agentName = key.replace(/^dm:/, '');
      await ensureRoomAvatar(roomId, `DM: ${agentName}`);
    }
  }

  async reconcileRoomGroupMembership(roomId, groupName) {
    if (!groupName || groupName.startsWith('DM: ') || groupName.startsWith('SPY: ')) return;
    // Skip recently created rooms — humans may not have accepted invites yet
    if (this.recentlyCreatedRooms.has(roomId)) return;
    // Suspend reconcile during backend failure
    if (!this._backendHealthy) {
      if (!this._reconcileSuspendLogged) {
        console.warn('Reconcile suspended — backend is unresponsive');
        this._reconcileSuspendLogged = true;
      }
      return;
    }
    try {
      const joinedMembers = await getJoinedRoomMembersWithTrace(
        this.botClient,
        roomId,
        `reconcile:getJoinedRoomMembers group=${JSON.stringify(groupName)}`
      );
      const agentMembers = joinedMembers.filter(m => isAgentUser(m)).map(m => agentNameFromUserId(m)).filter(Boolean);
      const humanMembers = joinedMembers
        .filter(m => !isAgentUser(m) && m !== this.botUserId)
        .map(m => humanNameFromUserId(m))
        .filter(Boolean);
      const matrixMembers = [...new Set([...agentMembers, ...humanMembers].filter(Boolean))];
      const existing = await backendApi(
        'GET',
        `/api/groups/${encodeURIComponent(groupName)}`,
        null,
        `context=reconcile:get-group group=${JSON.stringify(groupName)} room=${roomId}`
      );

      if (existing.error) {
        await backendApi(
          'POST',
          '/api/groups',
          { name: groupName, members: matrixMembers },
          `context=reconcile:create-group group=${JSON.stringify(groupName)} room=${roomId} memberCount=${matrixMembers.length}`
        );
        console.log(`Reconciled by creating missing backend group "${groupName}" with ${matrixMembers.length} members`);
        return;
      }

      const backendMembers = Array.isArray(existing.members) ? existing.members.filter(Boolean) : [];
      const backendKeyMap = new Map(backendMembers.map(name => [String(name).toLowerCase(), name]));
      const matrixKeyMap = new Map(matrixMembers.map(name => [String(name).toLowerCase(), name]));

      // Only add Matrix members missing from backend (Matrix→backend additions).
      // Never remove backend members not in Matrix — they may be invited humans
      // who haven't joined yet. Removals happen via explicit kicks (m.room.member events).
      const add = [];
      for (const [key, name] of matrixKeyMap.entries()) {
        if (!backendKeyMap.has(key)) add.push(name);
      }

      if (add.length > 0) {
        await backendApi(
          'POST',
          `/api/groups/${encodeURIComponent(groupName)}/members`,
          { add },
          `context=reconcile:add-members group=${JSON.stringify(groupName)} room=${roomId} addCount=${add.length}`
        );
        console.log(`Reconciled group "${groupName}" from room ${roomId}: +[${add.join(', ')}]`);
      }
    } catch (e) {
      console.error(`Failed to reconcile group "${groupName}" from room ${roomId}:`, e.message);
      // Mark backend unhealthy on fetch/timeout errors to suspend further reconcile cycles
      const msg = String(e?.message || '');
      if (/fetch|timeout|ECONNREFUSED|ECONNRESET|abort/i.test(msg)) {
        this._backendHealthy = false;
      }
      this.postWarning(
        `Failed to reconcile Matrix room ${roomId} ↔ group "${groupName}": ${e.message}`,
        { kind: 'reconcile', scope: `${roomId}:${groupName}` }
      );
    }
  }

  async tryMapRoom(roomId) {
    if (groupForRoom(roomId)) return groupForRoom(roomId); // already mapped
    // Check if this is a DM room or bot-DM (skip those)
    try {
      const members = await this.botClient.getJoinedRoomMembers(roomId);
      const nonBot = members.filter(m => m !== this.botUserId);
      if (nonBot.length <= 2) return null; // DM or bot-DM, not a group
    } catch (e) {
      console.warn(`Failed to inspect members while probing room ${roomId}: ${e.message}`);
      return null;
    }

    // Get room name via state event
    try {
      const nameEvent = await this.botClient.getRoomStateEvent(roomId, 'm.room.name', '');
      const name = nameEvent?.name;
      if (!name) return null;

      // Skip DM rooms (name format: "DM: X" or "SPY: X ↔ Y")
      if (name.startsWith('DM: ') || name.startsWith('SPY: ')) return null;

      // Check if group exists in backend, create if not
      let existing = null;
      try {
        existing = await backendApi('GET', `/api/groups/${encodeURIComponent(name)}`);
      } catch {
        // 404 or other error means group doesn't exist yet — we'll create it below
      }
      if (!existing || existing.error) {
        const joinedMembers = await this.botClient.getJoinedRoomMembers(roomId);
        const agentMembers = joinedMembers.filter(m => isAgentUser(m)).map(m => agentNameFromUserId(m)).filter(Boolean);
        const humanMembers = joinedMembers
          .filter(m => !isAgentUser(m) && m !== this.botUserId)
          .map(m => humanNameFromUserId(m))
          .filter(Boolean);
        this._bridgeCreatedGroups.add(name);
        await backendApi('POST', '/api/groups', {
          name,
          members: [...agentMembers, ...humanMembers],
        });
        console.log(`Created group "${name}" from room bot joined`);
      }
      mapRoom(roomId, name);
      console.log(`Mapped room ${roomId} → group "${name}"`);
      return name;
    } catch (e) {
      const msg = String(e?.message || '');
      const maybeUnnamedRoom = /M_NOT_FOUND|404|room\.name/i.test(msg);
      if (!maybeUnnamedRoom) {
        console.warn(`Failed to map room ${roomId}: ${msg}`);
        this.postWarning(`Failed to map Matrix room ${roomId}: ${msg}`);
      }
      return null;
    }
  }

  // ── Poll agent accounts for pending invites ─────────────────────
  async pollAgentInvites() {
    for (const agentName of this.knownAgents) {
      const token = this.getAgentToken(agentName);
      if (!token) continue;
      try {
        // Sync to get invited rooms
        const res = await fetch(`${HOMESERVER}/_matrix/client/v3/sync?filter={"room":{"timeline":{"limit":0}}}&timeout=0`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json();
        const invited = data?.rooms?.invite || {};
        for (const roomId of Object.keys(invited)) {
          // Trust check before agent join (5.8.1)
          const inviteState = invited[roomId]?.invite_state?.events || [];
          const inviter = inviteState.find(e => e.type === 'm.room.member' && e.state_key === `@${AGENT_PREFIX}${agentName}:${MATRIX_SERVER_NAME}`)?.sender || null;
          const trust = getRoomTrust(roomId, { inviterMxid: inviter });
          roomTrustLog('agent-invite', roomId, trust, `agent=${agentName} inviter=${inviter}`);
          if (!trust.trusted && MATRIX_TRUST_MODE === 'enforce') continue;
          // Auto-join
          const joinRes = await fetch(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: '{}',
          });
          if ((await joinRes.json()).room_id) {
            console.log(`Agent ${agentName} joined room ${roomId}`);
            if (trust.trusted) markRoomTrusted(roomId, { agent: agentName, inviter });
            // Invite bot so it can monitor messages
            await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ user_id: this.botUserId }),
            });
            console.log(`Invited bot into room ${roomId}`);
          }
        }
      } catch (e) {
        console.warn(`Invite poll failed for ${agentName}: ${e.message}`);
      }
    }
    // Re-scan for any newly joined rooms that need mapping
    await this.scanJoinedRooms();
  }

  // ── Agent-chat → Matrix ───────────────────────────────────────────
  connectSSE() {
    const url = `${BACKEND_URL}/api/stream`;
    console.log(`Connecting SSE: ${url}`);
    let currentEs = null;
    let reconnectTimer = null;

    const connect = () => {
      if (currentEs) { try { currentEs.close(); } catch (_) {} currentEs = null; }
      const es = new EventSourceImpl(url);
      currentEs = es;
      es.on('message', (data) => {
        try {
          const msg = JSON.parse(data);
          if (msg.source === 'matrix') return; // prevent loops
          runSseHandler('message', () => this.onAgentMessage(msg));
        } catch (e) {
          console.warn(`Failed to parse SSE message event: ${e.message}`);
        }
      });
      es.on('group_created', (data) => {
        try {
          const group = JSON.parse(data);
          console.log(`SSE: group created "${group.name}" with members: ${group.members.join(', ')}`);
          runSseHandler('group_created', () => this.onGroupCreated(group));
        } catch (e) {
          console.warn(`Failed to parse SSE group_created event: ${e.message}`);
        }
      });
      es.on('group_members', (data) => {
        try {
          const update = JSON.parse(data);
          console.log(`SSE: group "${update.name}" members updated — added: [${update.added}], removed: [${update.removed}]`);
          runSseHandler('group_members', () => this.onGroupMembersChanged(update));
        } catch (e) {
          console.warn(`Failed to parse SSE group_members event: ${e.message}`);
        }
      });
      es.on('dm_ensure', (data) => {
        try {
          const { agent, human, humanId } = JSON.parse(data);
          console.log(`SSE: dm_ensure request — agent=${agent}, human=${human}${humanId ? ` humanId=${humanId}` : ''}`);
          runSseHandler('dm_ensure', () => this.onDmEnsure(agent, human, humanId || null));
        } catch (e) {
          console.warn(`Failed to parse SSE dm_ensure event: ${e.message}`);
        }
      });
      es.on('agent_avatar', (data) => {
        try {
          const { name, force, image, mime } = JSON.parse(data);
          if (image) {
            console.log(`SSE: agent_avatar custom upload — ${name} (${mime})`);
            runSseHandler('agent_avatar', () => setCustomAgentAvatar(name, Buffer.from(image, 'base64'), mime || 'image/png'));
          } else {
            console.log(`SSE: agent_avatar request — ${name}${force ? ' (force)' : ''}`);
            if (!AUTO_AVATAR_ENABLED) {
              console.log(`Auto avatar disabled; skipping generated avatar request for ${name}`);
              return;
            }
            if (force) delete state.agentAvatars[name];
            runSseHandler('agent_avatar', () => ensureAgentAvatar(name));
          }
        } catch (e) {
          console.warn(`Failed to parse SSE agent_avatar event: ${e.message}`);
        }
      });
      es.on('agent_blocked', (data) => {
        try {
          const event = JSON.parse(data);
          runSseHandler('agent_blocked', () => this.onAgentBlocked(event));
        } catch (e) {
          console.warn(`Failed to parse SSE agent_blocked event: ${e.message}`);
        }
      });
      es.on('agent_recovered', (data) => {
        try {
          const event = JSON.parse(data);
          runSseHandler('agent_recovered', () => this.onAgentRecovered(event));
        } catch (e) {
          console.warn(`Failed to parse SSE agent_recovered event: ${e.message}`);
        }
      });
      es.on('system_info', (data) => {
        try {
          const event = JSON.parse(data);
          runSseHandler('system_info', () => this.onSystemInfo(event));
        } catch (e) {
          console.warn(`Failed to parse SSE system_info event: ${e.message}`);
        }
      });
      es.on('agent_compact', (data) => {
        try {
          const event = JSON.parse(data);
          runSseHandler('agent_compact', () => this.onAgentCompact(event));
        } catch (e) {
          console.warn(`Failed to parse SSE agent_compact event: ${e.message}`);
        }
      });
      es.on('error', () => {
        if (currentEs === es) { try { es.close(); } catch (_) {} currentEs = null; }
        if (reconnectTimer) return;
        console.error('SSE disconnected, reconnecting in 5s...');
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, 5000);
      });
    };
    connect();
  }

  async onDmEnsure(agentName, humanName, humanId) {
    // Use humanId (full MXID) when available for federated identity. Concurrent
    // requests for the same pair are serialized by the shared per-key DM lock
    // inside ensureHumanDmRoom (same lock as the message path).
    const effectiveHuman = humanId || humanName;
    return this._doOnDmEnsure(agentName, effectiveHuman);
  }

  async _doOnDmEnsure(agentName, humanName) {
    try {
      const canonicalAgent = this.resolveKnownAgentName(agentName) || this.normalizeName(agentName);
      if (!canonicalAgent) return;
      // Ensure agent account exists
      if (!this.getAgentToken(canonicalAgent)) {
        await ensureAgentAccount(canonicalAgent);
        this.addKnownAgent(canonicalAgent);
      }
      const result = await this.ensureHumanDmRoom(canonicalAgent, humanName);
      if (result.ok) {
        console.log(`DM room ensured: agent=${canonicalAgent}, human=${humanName}, room=${result.roomId}, status=${result.humanStatus}`);
      } else {
        console.error(`DM room ensure failed: agent=${canonicalAgent}, human=${humanName}`, result);
        this.postWarning(`Failed to ensure DM room for ${canonicalAgent} ↔ ${humanName}: ${result.invite?.error || 'unknown'}`);
      }
    } catch (e) {
      console.error(`DM ensure error: ${e.message}`);
      this.postWarning(`DM ensure error for ${agentName} ↔ ${humanName}: ${e.message}`);
    }
  }

  async onAgentBlocked(event) {
    const agentName = (typeof event?.agent === 'string' && event.agent.trim()) ? event.agent.trim() : '';
    if (!agentName) return;
    const reason = (typeof event?.reason === 'string' && event.reason.trim()) ? event.reason.trim() : 'unknown';
    const targets = Array.isArray(event?.targets) ? event.targets : [];

    const sentRooms = new Set();
    for (const target of targets) {
      const human = (typeof target?.human === 'string' && target.human.trim()) ? target.human.trim() : '';
      const humanId = (typeof target?.humanId === 'string' && target.humanId.trim()) ? target.humanId.trim() : '';
      let roomId = (typeof target?.roomId === 'string' && target.roomId.trim()) ? target.roomId.trim() : '';
      if (!roomId && typeof target?.group === 'string' && target.group.trim()) {
        roomId = roomForGroup(target.group.trim()) || '';
      }
      if (!roomId && (humanId || human)) {
        // Only an EXISTING room for this human: a blocked alert never creates a
        // DM or sends an invite (web/CLI humans have no Matrix room at all).
        try {
          roomId = (await this.findExistingHumanDmRoom(agentName, humanId || human)) || '';
        } catch (e) {
          console.warn(`Failed to look up DM room for blocked alert (${agentName} -> ${human || humanId}): ${e.message}`);
        }
        if (!roomId) {
          console.log(`Blocked alert for ${agentName} -> ${human || humanId}: no existing Matrix room; not creating one`);
        }
      }
      if (!roomId || sentRooms.has(roomId)) continue;
      sentRooms.add(roomId);

      const pendingHint = target?.pending ? ' There are still unread human messages pending for this agent.' : '';
      const text = `⚠️ Agent @${agentName} appears blocked (${reason}). It may not process messages until manually handled.${pendingHint}`;
      await this.sendDeliveryNotice(roomId, text);
      this.rememberBlockedAlertRoom(agentName, roomId);
    }
  }

  findExistingAgentDmRoom(agentName) {
    const canonicalAgent = this.resolveKnownAgentName(agentName) || this.normalizeName(agentName);
    if (!canonicalAgent) return null;

    const preferredKey = `dm:${canonicalAgent}`;
    const preferredKeyNorm = this.nameKey(preferredKey);
    const storeFound = (roomId) => {
      const normalizedRoom = (typeof roomId === 'string' && roomId.trim()) ? roomId.trim() : '';
      if (!normalizedRoom) return null;
      this.dmRooms.set(preferredKey, normalizedRoom);
      return normalizedRoom;
    };

    for (const [key, roomId] of this.dmRooms.entries()) {
      if (this.nameKey(key) === preferredKeyNorm) {
        return storeFound(roomId);
      }
    }
    for (const [key, roomId] of Object.entries(state.dmRooms || {})) {
      if (this.nameKey(key) === preferredKeyNorm) {
        return storeFound(roomId);
      }
    }

    // Backward compatibility: detect old "agent:human" key format and reuse it.
    for (const [key, roomId] of Object.entries(state.dmRooms || {})) {
      const parts = String(key || '').split(':');
      if (parts.length !== 2) continue;
      const [left, right] = parts;
      if (!this.sameName(left, canonicalAgent) && !this.sameName(right, canonicalAgent)) continue;
      const other = this.sameName(left, canonicalAgent) ? right : left;
      if (this.isKnownAgentName(other)) continue; // skip agent↔agent rooms
      return storeFound(roomId);
    }
    return null;
  }

  async onAgentCompact(event) {
    const dedupeId = (typeof event?.id === 'string' && event.id.trim())
      ? event.id.trim()
      : ((typeof event?.messageId === 'string' && event.messageId.trim()) ? `compact_${event.messageId.trim()}` : null);
    if (dedupeId) {
      if (this.recentAgentCompactIds.has(dedupeId)) return;
      this.recentAgentCompactIds.add(dedupeId);
      if (this.recentAgentCompactIds.size > 1000) {
        const arr = [...this.recentAgentCompactIds];
        this.recentAgentCompactIds = new Set(arr.slice(-500));
      }
    }

    const agentName = (typeof event?.agent === 'string' && event.agent.trim()) ? event.agent.trim() : '';
    if (!agentName) return;
    const canonicalAgent = this.resolveKnownAgentName(agentName) || this.normalizeName(agentName);
    if (!canonicalAgent) return;

    const roomId = this.findExistingAgentDmRoom(canonicalAgent);
    if (!roomId) {
      console.log(`SSE: agent_compact skipped for ${canonicalAgent} (no existing DM room)`);
      return;
    }

    const mode = (typeof event?.mode === 'string' && event.mode.trim().toLowerCase() === 'hook') ? 'hook' : 'pattern';
    const summary = (typeof event?.summary === 'string')
      ? normalizeMessageText(event.summary).replace(/\s+/g, ' ').trim()
      : '';
    const msgId = (typeof event?.messageId === 'string' && event.messageId.trim()) ? event.messageId.trim() : null;
    const linkLine = msgId ? `\n🔗 ${buildMessageUrl(msgId, event.viewToken)}` : '';
    const summaryLine = summary ? `\nSummary: ${summary}` : '';
    const confidence = mode === 'hook' ? 'reported' : 'likely';
    const text = `ℹ️ Agent @${canonicalAgent} ${confidence} triggered a context compact event (${mode} detection).${summaryLine}${linkLine}`;

    await this.sendDeliveryNotice(roomId, text);
    console.log(`→ Matrix DM compact notice ${canonicalAgent} (${mode}) in ${roomId}`);
  }

  async onAgentRecovered(event) {
    const agentName = (typeof event?.agent === 'string' && event.agent.trim()) ? event.agent.trim() : '';
    if (!agentName) return;
    console.log(`SSE: agent_recovered — ${agentName}`);
    const rooms = this.consumeBlockedAlertRooms(agentName);
    for (const roomId of rooms) {
      await this.sendDeliveryNotice(roomId, `✅ Agent @${agentName} recovered from blocked state.`);
    }
  }

  async onSystemInfo(event) {
    const eventId = (typeof event?.id === 'string' && event.id.trim()) ? event.id.trim() : null;
    if (eventId) {
      if (this.recentSystemInfoIds.has(eventId)) return;
      this.recentSystemInfoIds.add(eventId);
      if (this.recentSystemInfoIds.size > 1000) {
        const arr = [...this.recentSystemInfoIds];
        this.recentSystemInfoIds = new Set(arr.slice(-500));
      }
    }

    const summary = (typeof event?.summary === 'string' && event.summary.trim()) ? event.summary.trim() : '';
    if (!summary) return;
    const full = (typeof event?.full === 'string') ? event.full : '';
    const alertType = (typeof event?.alertType === 'string' && event.alertType.trim()) ? event.alertType.trim() : '';
    let warningCooldownKey = null;
    let warningCooldownAt = 0;
    if (alertType) {
      const severity = SYSTEM_INFO_ALERT_SEVERITY_MAP[alertType] || 'info';
      if (severity === 'info') return;
      if (severity === 'warning') {
        const now = Date.now();
        const dedupeKey = (typeof event?.dedupeKey === 'string' && event.dedupeKey.trim())
          ? event.dedupeKey.trim()
          : `${alertType}:${summary}`;
        const lastSent = this._recentSystemInfoWarningKeys.get(dedupeKey) || 0;
        if ((now - lastSent) < SYSTEM_INFO_WARNING_COOLDOWN_MS) return;
        warningCooldownKey = dedupeKey;
        warningCooldownAt = now;
      }
    }
    const roomId = roomForGroup('info');
    if (!roomId) {
      console.warn(`No Matrix room for group "info"; system_info skipped: ${summary.slice(0, 80)}`);
      return;
    }
    const body = full ? `ℹ️ ${summary}\n\n${full}` : `ℹ️ ${summary}`;
    try {
      await this.botClient.sendMessage(roomId, { msgtype: 'm.text', body });
      if (warningCooldownKey) {
        this._recentSystemInfoWarningKeys.set(warningCooldownKey, warningCooldownAt);
        if (this._recentSystemInfoWarningKeys.size > 1000) {
          const cutoff = warningCooldownAt - SYSTEM_INFO_WARNING_COOLDOWN_MS;
          for (const [key, ts] of this._recentSystemInfoWarningKeys) {
            if (ts < cutoff) this._recentSystemInfoWarningKeys.delete(key);
          }
        }
      }
      console.log(`→ Matrix [info] system: ${summary.slice(0, 60)}`);
    } catch (e) {
      console.error(`Failed to bridge system_info to info room ${roomId}:`, e.message);
    }
  }

  async onGroupCreated(group) {
    // Skip SSE echo — bridge itself created this group
    if (this._bridgeCreatedGroups.delete(group.name)) return;

    // Skip if room already exists for this group (e.g. created from Matrix)
    if (roomForGroup(group.name)) return;

    // Ensure agent accounts exist for agent members
    for (const m of group.members) {
      const canonicalAgent = this.resolveKnownAgentName(m);
      if (canonicalAgent && !this.getAgentToken(canonicalAgent)) {
        await ensureAgentAccount(canonicalAgent);
      }
    }
    await this.createRoomForGroup(group.name, group.members);
  }

  async onGroupMembersChanged(update) {
    const roomId = roomForGroup(update.name);
    if (!roomId) return;

    // Get current room members to avoid re-inviting
    let currentMembers = new Set();
    try {
      const members = await this.botClient.getJoinedRoomMembers(roomId);
      currentMembers = new Set(members);
    } catch (e) {
      console.warn(`Failed to fetch current room members for ${update.name}/${roomId}: ${e.message}`);
    }

    // Invite newly added members
    for (const m of (update.added || [])) {
      // Check backend API to determine if member is an agent (avoids stale knownAgents race)
      let canonicalAgent = this.resolveKnownAgentName(m);
      let isAgent = Boolean(canonicalAgent);
      if (!isAgent) {
        try {
          const info = await backendApi('GET', `/api/agents/${encodeURIComponent(m)}`);
          if (info && !info.error && info.type === 'agent') {
            isAgent = true;
            canonicalAgent = this.addKnownAgent(info.name || m);
          }
        } catch (e) {
          console.warn(`Agent lookup failed for "${m}" while syncing group "${update.name}": ${e.message}`);
        }
      }

      // Ensure agent has a Matrix account
      if (isAgent) {
        const ensuredName = canonicalAgent || this.normalizeName(m);
        if (ensuredName && !this.getAgentToken(ensuredName)) {
          await ensureAgentAccount(ensuredName);
          canonicalAgent = this.addKnownAgent(ensuredName) || ensuredName;
        }
      }

      let userId;
      if (isAgent) {
        const token = this.getAgentToken(canonicalAgent || m);
        if (token) {
          userId = await getUserId(token);
          if (currentMembers.has(userId)) continue; // already in room
          // Also auto-join with agent token
          await fetch(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: '{}',
          });
        } else {
          // Agent without token (ensureAgentAccount may have failed) — use ac_ prefix
          userId = agentUserId(canonicalAgent || m);
          if (currentMembers.has(userId)) continue;
        }
      } else {
        // Human — use plain name
        userId = humanUserId(m);
        if (currentMembers.has(userId)) continue;
      }
      try {
        await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${state.botToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: userId }),
        });
        console.log(`Invited ${m} (${userId}) to Matrix room for ${update.name}`);
      } catch (e) {
        console.error(`Failed to invite ${m} to ${update.name}:`, e.message);
        // Report to info group
        this.postWarning(`Failed to invite ${m} to Matrix room for group "${update.name}": ${e.message}`);
      }
    }

    // Kick removed members
    for (const m of (update.removed || [])) {
      let userId;
      const token = this.isKnownAgentName(m) ? this.getAgentToken(m) : null;
      if (token) {
        userId = await getUserId(token);
      } else {
        userId = humanUserId(m);
      }
      try {
        await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/kick`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${state.botToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: userId, reason: 'Removed from agent-chat group' }),
        });
        console.log(`Kicked ${m} (${userId}) from Matrix room for ${update.name}`);
      } catch (e) {
        console.error(`Failed to kick ${m}:`, e.message);
      }
    }
  }

  async onAgentMessage(msg) {
    if (this.recentBridgedIds.has(msg.id)) return;
    this.recentBridgedIds.add(msg.id);
    // Cleanup old IDs
    if (this.recentBridgedIds.size > 500) {
      const arr = [...this.recentBridgedIds];
      this.recentBridgedIds = new Set(arr.slice(-250));
    }

    const agentName = msg.from;
    const canonicalAgentName = this.resolveKnownAgentName(agentName) || agentName;
    const senderIsSystem = agentName === 'system';

    // Don't bridge human messages (they come from Matrix)
    if (msg.type === 'human') return;

    let senderToken = null;
    if (senderIsSystem) {
      senderToken = this.getBotToken();
      if (!senderToken) {
        console.warn(`No Matrix bot token, cannot bridge system message ${msg.id}`);
        return;
      }
    } else {
      senderToken = await this.ensureAgentToken(canonicalAgentName, `outbound:${msg.id}`);
      if (!senderToken) {
        console.warn(`No Matrix token for agent "${canonicalAgentName}", cannot bridge message ${msg.id}`);
        this.postWarning(`No Matrix token for agent "${canonicalAgentName}" — message ${msg.id} not bridged to Matrix`);
        return;
      }
    }

    // Build Matrix message — always show full content when available
    const hasFull = msg.full && msg.full.length > 0;
    const typeBadge = msg.type === 'request' ? '📋' : msg.type === 'reply' ? '↩️' : 'ℹ️';
    const mentionText = msg.mentions?.length ? ` · ${msg.mentions.map(m => '@' + m).join(' ')}` : '';
    const htmlMentions = msg.mentions?.length ? ` · ${msg.mentions.map(m => '<b>@' + escapeHtml(m) + '</b>').join(' ')}` : '';

    let plain, html;
    if (hasFull) {
      const msgUrl = buildMessageUrl(msg.id, msg.viewToken);
      plain = `${typeBadge} ${normalizeMessageText(msg.summary)}${mentionText}\n\n${normalizeMessageText(msg.full)}\n\n🔗 ${msgUrl}`;
      const summaryHtml = renderMarkdownInline(msg.summary);
      const fullHtml = renderMarkdownToMatrixHtml(msg.full);
      html = `${typeBadge} <strong>${summaryHtml}</strong>${htmlMentions}<br><br>${fullHtml}<br><br><a href="${escapeHtmlAttr(msgUrl)}">🔗 View formatted</a>`;
    } else {
      plain = `${typeBadge} ${normalizeMessageText(msg.summary)}${mentionText}`;
      const summaryHtml = renderMarkdownToMatrixHtml(msg.summary);
      html = `${typeBadge} ${summaryHtml}${htmlMentions}`;
    }

    if (msg.group) {
      // Group message
      const roomId = roomForGroup(msg.group);
      if (!roomId) {
        console.log(`No Matrix room for group "${msg.group}", skipping`);
        if (msg.group !== 'info') {
          this.postWarning(`No Matrix room for group "${msg.group}" — message ${msg.id} from ${agentName} not bridged`);
        }
        return;
      }
      await this.sendAsAgent(senderToken, roomId, plain, html, msg.id);
      await this.sendAttachmentsForMessage(senderToken, roomId, msg);
      console.log(`→ Matrix [${msg.group}] ${agentName}: ${msg.summary.slice(0, 60)}`);
    } else if (msg.to) {
      // DM - bridge to Matrix (both agent-to-agent and agent-to-human)
      if (senderIsSystem) {
        console.log(`Skipping Matrix DM bridge for system message ${msg.id}`);
        return;
      }
      if (!this.isKnownAgentName(msg.to)) {
        await this.bridgeAgentToHumanDm(canonicalAgentName, senderToken, msg, plain, html);
        return;
      }
      // agent↔agent mirror room
      const roomId = await this.ensureDmRoom(agentName, msg.to);
      if (roomId) {
        await this.sendAsAgent(senderToken, roomId, plain, html, msg.id);
        await this.sendAttachmentsForMessage(senderToken, roomId, msg);
        console.log(`→ Matrix DM ${agentName} → ${msg.to}: ${msg.summary.slice(0, 60)}`);
      } else {
        const reason = `DM room unavailable or invite failed`;
        console.warn(`${reason}: ${agentName} -> ${msg.to} (${msg.id})`);
        this.postWarning(`${reason}: ${agentName} -> ${msg.to}. Message ${msg.id} not bridged.`);
      }
    }
  }

  async bridgeAgentToHumanDm(agentName, senderToken, msg, plain, html) {
    const { rooms, pair, reason } = await this.resolveOutboundHumanDmRooms(agentName, msg.to, msg);
    const humanUser = pair ? humanUserId(pair.humanName) : null;
    let skippedLeft = 0;
    for (const { roomId, source } of rooms) {
      if (source !== 'created') {
        // Never pull a human back in: a DM they left/rejected is skipped, not re-invited.
        const membership = await this._humanMembership(roomId, humanUser);
        if (membership === 'leave' || membership === 'ban') {
          skippedLeft += 1;
          continue;
        }
      }
      const eventId = await this.sendAsAgent(senderToken, roomId, plain, html, msg.id);
      if (!eventId) continue; // send refused (already warned) — try the next known room
      await this.sendAttachmentsForMessage(senderToken, roomId, msg);
      this.rememberMessageRoute(msg.id, { from: agentName, to: msg.to, group: null, sourceRoom: roomId });
      console.log(`→ Matrix DM ${agentName} → ${msg.to} (${source}): ${String(msg.summary || '').slice(0, 60)}`);
      return;
    }
    if (skippedLeft > 0) {
      console.warn(`${msg.to} left the DM with ${agentName}; not re-inviting (${msg.id}). Use !dm ${agentName} to reopen.`);
      this.postWarning(`DM room unavailable: ${msg.to} left the DM with ${agentName}; not re-inviting. Message ${msg.id} not bridged (!dm ${agentName} reopens it).`);
      return;
    }
    if (rooms.length > 0) return; // every existing room refused the send; sendAsAgent already warned
    if (reason === 'not_matrix_user') {
      console.warn(`No Matrix room for ${agentName} -> ${msg.to}: not a known Matrix user, not creating one (${msg.id})`);
      this.postWarning(`DM room unavailable: ${msg.to} is not a known Matrix user (${agentName} -> ${msg.to}). Message ${msg.id} not bridged.`);
      return;
    }
    const failure = `DM room unavailable or invite failed`;
    console.warn(`${failure}: ${agentName} -> ${msg.to} (${msg.id})`);
    this.postWarning(`${failure}: ${agentName} -> ${msg.to}. Message ${msg.id} not bridged.`);
  }

  /**
   * Explicit "give this human a DM with this agent" (`!dm`, dm_ensure). These
   * are the only callers that (re)invite a human into an EXISTING DM room — a
   * human who left or rejected a DM is re-invited here, never by the message
   * path. A brand-new room already carries the invite from createRoom.
   */
  async ensureHumanDmRoom(agentName, humanName) {
    const missing = {
      ok: false,
      roomId: null,
      humanStatus: 'missing_room',
      invite: { ok: false, error: 'dm_room_unavailable' },
    };
    const pair = this.resolveDmPair(agentName, humanName, { forceAgentName: agentName });
    if (!pair || pair.kind !== 'human') return missing;
    // An explicit request may create a room when it names a real MXID (dm_ensure
    // humanId, !dm sender) or a human known to be on Matrix — never by guessing
    // `@<name>:<our server>` for someone who has never used Matrix.
    const allowCreate = isFullMxid(pair.humanName) || isKnownMatrixHuman(pair.humanName);
    return this._withDmKeyLock(pair.key, async () => {
      const { roomId, created } = await this._ensureDmRoomLocked(pair, { allowCreate });
      if (!roomId) {
        if (!allowCreate) {
          console.warn(`DM not created for ${pair.agentName} ↔ ${pair.humanName}: not a known Matrix user (pass a full MXID)`);
          return { ...missing, invite: { ok: false, error: 'not_a_known_matrix_user' } };
        }
        return missing;
      }
      if (created) {
        return {
          ok: true,
          roomId,
          humanStatus: 'invited',
          invite: { ok: true, alreadyJoined: false, invited: true, via: 'createRoom' },
        };
      }
      const invite = await this._inviteHumanToDm(roomId, pair.humanMxid || pair.humanName, { agentName: pair.agentName });
      if (invite.ok && invite.alreadyJoined) {
        return { ok: true, roomId, humanStatus: 'joined', invite };
      }
      if (invite.ok && invite.invited) {
        return { ok: true, roomId, humanStatus: 'invited', invite };
      }
      return { ok: false, roomId, humanStatus: 'invite_failed', invite };
    });
  }

  /**
   * Existing DM room for agent↔human, or null. Never creates and never invites
   * (used by blocked alerts).
   */
  async findExistingHumanDmRoom(agentName, humanName) {
    const pair = this.resolveDmPair(agentName, humanName, { forceAgentName: agentName });
    if (!pair || pair.kind !== 'human') return null;
    return this._withDmKeyLock(pair.key, async () => (
      this._lastHumanDmRoom(pair.key) || this._findExistingDmRoom(pair, { upgradeLegacy: false })
    ));
  }

  /** Room the human last wrote to this agent from (classified as a DM). */
  _lastHumanDmRoom(key) {
    const rooms = state.dmLastRooms || {};
    if (rooms[key]) return rooms[key];
    const altKey = findCaseInsensitiveKey(rooms, key);
    return altKey ? rooms[altKey] : null;
  }

  /**
   * Remember where a message lives so a later reply_to can be routed back to
   * the room it came from without a backend round trip. Capped, in-memory.
   */
  rememberMessageRoute(messageId, route) {
    if (!messageId || !route) return;
    this.messageRoutes.set(messageId, route);
    if (this.messageRoutes.size > 2000) {
      const oldest = this.messageRoutes.keys().next().value;
      this.messageRoutes.delete(oldest);
    }
  }

  /**
   * A reply_to is routing context, not authority: its source room is reused
   * for an agent→human DM only when that message was itself a direct message
   * between this agent and this human, and the room is not a group room (a
   * private reply never lands in a group).
   */
  directReplyRoomFor(record, pair) {
    if (!record || record.group) return null;
    const room = typeof record.sourceRoom === 'string' ? record.sourceRoom.trim() : '';
    if (!room || groupForRoom(room)) return null;
    const fromAgent = this.sameName(record.from, pair.agentName);
    const toAgent = this.sameName(record.to, pair.agentName);
    if (fromAgent === toAgent) return null;
    const humanSide = fromAgent ? record.to : (record.senderMxid || record.from);
    return humanPairKey(humanSide) === pair.humanKey ? room : null;
  }

  async lookupDirectReplyRoom(messageId, pair) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    if (!id) return null;
    let record = this.messageRoutes.get(id) || null;
    if (!record) {
      try {
        const msg = await this.callBackendApi('GET', `/api/messages/${encodeURIComponent(id)}`, null, 'context=dm-reply-room');
        if (msg && !msg.error) {
          record = {
            from: msg.from || null,
            to: msg.to || null,
            group: msg.group || null,
            sourceRoom: msg.sourceRoom || msg.source_room || null,
            senderMxid: msg.senderMxid || msg.sender_mxid || msg.fromId || null,
          };
        }
      } catch (e) {
        console.warn(`reply_to room lookup failed for ${id}: ${e.message}`);
        return null;
      }
    }
    return this.directReplyRoomFor(record, pair);
  }

  /** Membership of `userId` in `roomId`: join/invite/leave/ban, 'none' (never), or 'unknown'. */
  async _humanMembership(roomId, userId) {
    if (!this.botClient?.getRoomStateEvent || !userId) return 'unknown';
    try {
      const content = await this.botClient.getRoomStateEvent(roomId, 'm.room.member', userId);
      return (typeof content?.membership === 'string' && content.membership) || 'unknown';
    } catch (e) {
      if (e?.errcode === 'M_NOT_FOUND' || e?.statusCode === 404 || /M_NOT_FOUND/.test(String(e?.message || e?.body?.errcode || ''))) {
        return 'none';
      }
      return 'unknown';
    }
  }

  /**
   * Rooms an agent→human DM may go to, in order:
   *   1. reply_to  — the room the replied-to direct message came from
   *   2. last_used — the room this human last wrote to this agent from
   *   3. dm_room   — the pair's existing `dmRooms` entry
   * A new room is created only when the pair has no room at all AND the human
   * is a known Matrix user. A room the human left still counts as "a room", so
   * leaving never triggers a replacement (the sender skips it, see
   * bridgeAgentToHumanDm). Returns { rooms: [{ roomId, source }], pair, reason }.
   */
  async resolveOutboundHumanDmRooms(agentName, humanName, msg = null) {
    const pair = this.resolveDmPair(agentName, humanName, { forceAgentName: agentName });
    if (!pair || pair.kind !== 'human') return { rooms: [], reason: 'invalid_pair' };
    const replyRoom = msg?.reply_to ? await this.lookupDirectReplyRoom(msg.reply_to, pair) : null;
    return this._withDmKeyLock(pair.key, async () => {
      const rooms = [];
      const consider = (roomId, source) => {
        if (!roomId || groupForRoom(roomId) || rooms.some(c => c.roomId === roomId)) return;
        rooms.push({ roomId, source });
      };
      consider(replyRoom, 'reply_to');
      consider(this._lastHumanDmRoom(pair.key), 'last_used');
      consider(await this._findExistingDmRoom(pair), 'dm_room');
      if (rooms.length > 0) return { rooms, pair };
      if (!isKnownMatrixHuman(pair.humanName)) return { rooms, pair, reason: 'not_matrix_user' };
      const created = await this._createDmRoom(pair);
      return created
        ? { rooms: [{ roomId: created, source: 'created' }], pair }
        : { rooms, pair, reason: 'create_failed' };
    });
  }

  /**
   * A human wrote to an agent in a room classified as a DM. Remember it as the
   * pair's last-used room, and adopt it as the pair's DM if the pair has none
   * yet (e.g. a DM the human created in their client) — so the agent's reply
   * goes back there instead of into a newly created "DM: agent" room.
   */
  async noteInboundHumanDm(roomId, agentName, senderMxid) {
    const pair = this.resolveDmPair(agentName, senderMxid, { forceAgentName: agentName });
    if (!pair || pair.kind !== 'human' || !roomId) return;
    await this._withDmKeyLock(pair.key, async () => {
      let changed = false;
      if (!state.dmLastRooms) state.dmLastRooms = {};
      if (state.dmLastRooms[pair.key] !== roomId) {
        state.dmLastRooms[pair.key] = roomId;
        changed = true;
      }
      const existing = await this._findExistingDmRoom(pair, { upgradeLegacy: false });
      if (!existing) {
        if (!state.dmRooms) state.dmRooms = {};
        state.dmRooms[pair.key] = roomId;
        this.dmRooms.set(pair.key, roomId);
        if (!state.adoptedDmRooms) state.adoptedDmRooms = {};
        state.adoptedDmRooms[roomId] = { key: pair.key, adoptedAt: Date.now() };
        changed = true;
        console.log(`Adopted Matrix room ${roomId} as the DM for ${pair.key}`);
      }
      if (changed) saveState();
    });
  }

  /**
   * Work out who is the agent and who is the human for a DM and its canonical
   * key: `dm:<agent>:<human>` for agent↔human, sorted `<a>:<b>` for agent↔agent.
   */
  resolveDmPair(fromName, toName, options = {}) {
    const resolvedFromName = this.resolveKnownAgentName(fromName) || this.normalizeName(fromName);
    const resolvedToName = this.resolveKnownAgentName(toName) || this.normalizeName(toName);
    if (!resolvedFromName || !resolvedToName) return null;

    let fromIsAgent = this.isKnownAgentName(resolvedFromName);
    let toIsAgent = this.isKnownAgentName(resolvedToName);
    const forceAgentName = options.forceAgentName || null;
    if (forceAgentName && this.sameName(forceAgentName, resolvedFromName)) {
      fromIsAgent = true;
      toIsAgent = false;
    } else if (forceAgentName && this.sameName(forceAgentName, resolvedToName)) {
      fromIsAgent = false;
      toIsAgent = true;
    }

    // The agent side owns (creates) the room; for agent↔agent that is the sender.
    const agentName = fromIsAgent ? resolvedFromName : resolvedToName;
    const otherName = agentName === resolvedFromName ? resolvedToName : resolvedFromName;
    const otherIsAgent = agentName === resolvedFromName ? toIsAgent : fromIsAgent;
    if (fromIsAgent !== toIsAgent) {
      const humanKey = humanPairKey(otherName);
      return {
        kind: 'human',
        key: `dm:${agentName}:${humanKey}`,
        agentName,
        humanName: otherName,
        humanKey,
        humanMxid: resolveHumanMxid(otherName),
        otherName,
        otherIsAgent: false,
        resolvedFromName,
        resolvedToName,
      };
    }
    return {
      kind: 'agents',
      key: [resolvedFromName, resolvedToName].sort().join(':'),
      agentName,
      humanName: null,
      otherName,
      otherIsAgent,
      resolvedFromName,
      resolvedToName,
    };
  }

  /** Existing room for a pair: memory cache, persisted key, then legacy key formats. */
  async _findExistingDmRoom(pair, { upgradeLegacy = true } = {}) {
    const { key } = pair;
    if (this.dmRooms.has(key)) return this.dmRooms.get(key);

    // Load from persisted state (check multiple key formats for backwards compat)
    const legacyKey = [pair.resolvedFromName, pair.resolvedToName].sort().join(':');
    const altKey = `${pair.resolvedFromName}:${pair.resolvedToName}`;
    const oldDmKey = pair.kind === 'human' ? `dm:${pair.agentName}` : null; // pre-5.8.4: dm:agentName
    // Keys written before human names were case-normalized (e.g. dm:budget:Alice).
    const caseInsensitiveKey = findCaseInsensitiveKey(state.dmRooms || {}, key);
    for (const k of [key, caseInsensitiveKey, oldDmKey, legacyKey, altKey].filter(Boolean)) {
      if (!state.dmRooms?.[k]) continue;
      // Guard: don't alias an agent↔agent room as a human DM room
      if (pair.kind === 'human' && !k.startsWith('dm:')) {
        const parts = k.split(':');
        if (parts.length === 2 && this.isKnownAgentName(parts[0]) && this.isKnownAgentName(parts[1])) {
          continue; // skip — this is an agent↔agent SPY room, not for human DMs
        }
      }
      const roomId = state.dmRooms[k];
      this.dmRooms.set(key, roomId);
      // Normalize: save under new key format too
      if (k !== key) {
        state.dmRooms[key] = roomId;
        saveState();
      }
      // Ensure room name/members are correct (handles legacy SPY rooms) — once per session.
      // Rooms the human created themselves (adopted) are left exactly as they are.
      if (pair.kind === 'human' && upgradeLegacy && !state.adoptedDmRooms?.[roomId] && !this.upgradedDmRooms.has(roomId)) {
        this.upgradedDmRooms.add(roomId);
        await this._upgradeLegacyDmRoom(roomId, pair.agentName, pair.humanName);
      }
      return roomId;
    }
    return null;
  }

  /** Must run inside _withDmKeyLock(pair.key). Returns { roomId, created }. */
  async _ensureDmRoomLocked(pair, { allowCreate = true } = {}) {
    const existing = await this._findExistingDmRoom(pair);
    if (existing) return { roomId: existing, created: false };
    if (!allowCreate) return { roomId: null, created: false };
    const roomId = await this._createDmRoom(pair);
    return { roomId, created: Boolean(roomId) };
  }

  /**
   * Existing-or-new DM room for a pair. Reusing an existing room never sends
   * an invite: a human who left or rejected the DM is not pulled back in.
   */
  async ensureDmRoom(fromName, toName, options = {}) {
    const pair = this.resolveDmPair(fromName, toName, options);
    if (!pair) return null;
    const { roomId } = await this._withDmKeyLock(pair.key, () => this._ensureDmRoomLocked(pair, options));
    return roomId;
  }

  /** Create the Matrix room for a pair. Must run inside _withDmKeyLock(pair.key). */
  async _createDmRoom(pair) {
    const { key, agentName, otherName, otherIsAgent } = pair;
    const fromToken = this.getAgentToken(agentName);
    if (!fromToken) return null;

    // Target user ID: agent gets ac_ prefix, human uses plain name
    const toUserId = otherIsAgent
      ? agentUserId(otherName)
      : humanUserId(otherName);

    // The human (if any) is invited by createRoom itself; no follow-up invite.
    const invite = [toUserId, this.botUserId].filter(Boolean);
    try {
      const roomName = pair.kind === 'human'
        ? `DM: ${agentName}`
        : `SPY: ${pair.resolvedFromName} ↔ ${pair.resolvedToName}`;
      const res = await fetch(`${HOMESERVER}/_matrix/client/v3/createRoom`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fromToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_direct: true,
          invite,
          preset: 'trusted_private_chat',
          name: roomName,
        }),
      });
      const data = await res.json();
      if (data.room_id) {
        this.dmRooms.set(key, data.room_id);
        if (!state.dmRooms) state.dmRooms = {};
        state.dmRooms[key] = data.room_id;
        markRoomTrusted(data.room_id, { dm: key });
        saveState();
        console.log(`Created DM room ${data.room_id} for ${key}`);

        // Explicitly join bot so it's ready for immediate use (don't rely on async AutojoinRoomsMixin)
        const botToken = this.getBotToken();
        if (botToken) {
          try {
            await fetch(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(data.room_id)}`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
              body: '{}',
            });
          } catch (e) {
            console.warn(`Bot auto-join to new room ${data.room_id} failed: ${e.message}`);
          }
        }

        // If target is agent, auto-join
        const otherToken = otherIsAgent ? this.getAgentToken(otherName) : null;
        if (otherToken) {
          await fetch(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(data.room_id)}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' },
            body: '{}',
          });
        }

        // Sync agent's avatar to DM room (use existing agent avatar if set, otherwise generate)
        if (state.agentAvatars[agentName]) {
          try {
            await setRoomAvatar(data.room_id, state.agentAvatars[agentName], fromToken);
            state.roomAvatars[data.room_id] = state.agentAvatars[agentName];
            saveState();
          } catch (e) {
            console.warn(`Failed to sync agent avatar to new DM room: ${e.message}`);
          }
        } else {
          await ensureRoomAvatar(data.room_id, `DM: ${agentName}`);
        }
        return data.room_id;
      }
      console.error(`Failed to create DM room for ${key}:`, data);
    } catch (e) {
      console.error(`Error creating DM room for ${key}:`, e.message);
    }
    return null;
  }

  async _inviteHumanToDm(roomId, humanName, options = {}) {
    const humanTargetUserId = humanUserId(humanName);
    const parseJsonSafe = async (res) => {
      try {
        return await res.json();
      } catch {
        return {};
      }
    };
    try {
      // Check if already joined (avoid spam invite)
      const members = await this.botClient.getJoinedRoomMembers(roomId);
      if (members.includes(humanTargetUserId)) {
        return { ok: true, alreadyJoined: true, invited: false, via: 'joined' };
      }
    } catch (e) {
      // Keep going: bot might not be joined, but agent inviter may still succeed.
      console.warn(`Unable to inspect joined members in ${roomId}: ${e.message}`);
    }

    const inviteAttempts = [];
    const botToken = this.getBotToken();
    if (botToken) inviteAttempts.push({ via: 'bot', token: botToken });
    const agentName = options.agentName;
    const agentToken = agentName ? this.getAgentToken(agentName) : null;
    if (agentName && agentToken) {
      inviteAttempts.push({ via: `agent:${agentName}`, token: agentToken });
    }

    let lastErr = null;
    for (const attempt of inviteAttempts) {
      try {
        const res = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${attempt.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: humanTargetUserId }),
        });
        const data = await parseJsonSafe(res);
        if (res.ok) {
          console.log(`Invited ${humanName} to DM room ${roomId} via ${attempt.via}`);
          return { ok: true, alreadyJoined: false, invited: true, via: attempt.via };
        }
        // Matrix may reject duplicate invites/joined users with 4xx; treat as success-ish.
        if (data.errcode === 'M_USER_IN_ROOM' || data.errcode === 'M_ALREADY_JOINED') {
          return { ok: true, alreadyJoined: true, invited: false, via: attempt.via };
        }
        lastErr = `${data.errcode || res.status}: ${data.error || 'invite failed'}`;
      } catch (e) {
        lastErr = e.message;
      }
    }

    const err = lastErr || 'invite_failed';
    console.error(`Failed to invite ${humanName} to ${roomId}: ${err}`);
    return { ok: false, alreadyJoined: false, invited: false, error: err };
  }

  // Ensure a DM room has the correct name and no stale agent accounts for humans.
  // Idempotent — skips if room is already correct.
  async _upgradeLegacyDmRoom(roomId, agentName, humanName) {
    const correctName = `DM: ${agentName}`;
    const botToken = this.getBotToken();
    if (!botToken) return;

    // Check current room name — skip rename if already correct
    let needsRename = false;
    try {
      const nameRes = await fetch(
        `${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name`,
        { headers: { Authorization: `Bearer ${botToken}` } }
      );
      if (nameRes.ok) {
        const data = await nameRes.json();
        needsRename = data.name !== correctName;
      }
    } catch { needsRename = true; }

    if (needsRename) {
      try {
        let renamed = false;
        for (const token of [botToken, this.getAgentToken(agentName)].filter(Boolean)) {
          const res = await fetch(
            `${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name`,
            {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: correctName }),
            }
          );
          if (res.ok) {
            console.log(`Upgraded room ${roomId} name to "${correctName}"`);
            renamed = true;
            break;
          }
        }
        if (!renamed) console.warn(`Could not rename room ${roomId} to "${correctName}"`);
      } catch (e) {
        console.warn(`Failed to rename room ${roomId}: ${e.message}`);
      }
    }

    // Remove stale @ac_<humanName> from the room (human shouldn't have an agent account).
    // Can't kick users with equal power level, so login as the stale user and have them leave.
    const staleUserId = agentUserId(humanName);
    try {
      const members = await this.botClient.getJoinedRoomMembers(roomId);
      if (members.includes(staleUserId)) {
        const staleUsername = `${AGENT_PREFIX}${humanName}`;
        const passwords = agentPasswordCandidates(humanName);
        if (passwords.length === 0) {
          console.warn(`Cannot remove stale ${staleUserId}: no password candidates configured`);
          return;
        }
        try {
          const { data: loginData } = await tryMatrixLogin(staleUsername, passwords);
          const leaveRes = await fetch(
            `${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${loginData.access_token}`, 'Content-Type': 'application/json' },
              body: '{}',
            }
          );
          if (leaveRes.ok) {
            console.log(`Removed stale ${staleUserId} from room ${roomId} (self-leave)`);
          }
          // Logout the temp session
          await fetch(`${HOMESERVER}/_matrix/client/v3/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${loginData.access_token}`, 'Content-Type': 'application/json' },
            body: '{}',
          }).catch(() => {});
        } catch (e) {
          console.warn(`Could not remove stale ${staleUserId}: ${e.message}`);
        }
      }
    } catch (e) {
      if (e.message && (e.message.includes('M_FORBIDDEN') || e.message.includes('403'))) {
        console.debug(`[stale-member] Skipping stale member check in ${roomId} — bot not in room`);
      } else {
        console.warn(`Failed to check stale members in ${roomId}: ${e.message}`);
      }
    }
  }

  async sendAsAgentContent(token, roomId, content, sourceMsgId = null) {
    const doSend = async () => {
      const txnId = `bridge_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(content),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (data?.event_id) {
        this.rememberMatrixEvent(data.event_id, sourceMsgId);
      }
      return data?.event_id || null;
    };
    try {
      return await doSend();
    } catch (e) {
      // Auto-join and retry if the agent has left the room
      if (e.message.includes('membership') && e.message.includes('leave')) {
        console.log(`Agent not joined in ${roomId}, attempting auto-join…`);
        try {
          // Invite via bot, then join as agent
          await fetch(`${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${state.botToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: await getUserId(token) }),
          });
          await fetch(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: '{}',
          });
          return await doSend();
        } catch (retryErr) {
          console.error(`Auto-join retry failed in ${roomId}:`, retryErr.message);
          this.postWarning(`sendAsAgent failed in room ${roomId} (after auto-join retry): ${retryErr.message}`);
          return null;
        }
      }
      console.error(`Failed to send as agent in ${roomId}:`, e.message);
      this.postWarning(`sendAsAgent failed in room ${roomId}: ${e.message}`);
      return null;
    }
  }

  async sendAsAgent(token, roomId, text, html, sourceMsgId = null) {
    const content = { msgtype: 'm.text', body: text };
    if (html) {
      content.format = 'org.matrix.custom.html';
      content.formatted_body = html;
    }
    return this.sendAsAgentContent(token, roomId, content, sourceMsgId);
  }

  async sendAttachmentAsAgent(token, roomId, attachment, sourceMsgId = null) {
    const filePath = (typeof attachment?.path === 'string') ? attachment.path.trim() : '';
    if (!filePath) throw new Error('attachment.path required');
    if (!existsSync(filePath)) throw new Error(`attachment path not found: ${filePath}`);
    const stat = statSync(filePath);
    if (!stat.isFile()) throw new Error(`attachment path is not a file: ${filePath}`);

    const sourceName = (typeof attachment?.name === 'string' && attachment.name.trim())
      ? attachment.name.trim()
      : path.basename(filePath) || 'file.bin';
    const name = sourceName.replace(/[^\w.\-()[\] ]+/g, '_') || 'file.bin';
    const mime = normalizeMimeType(attachment?.mime) || guessMimeTypeFromName(name);
    const kind = inferAttachmentKind(attachment?.kind, mime, name);
    const bodyBytes = readFileSync(filePath);
    const mxcUri = await uploadMedia(token, bodyBytes, mime);
    const content = {
      msgtype: kind === 'image' ? 'm.image' : 'm.file',
      body: name,
      filename: name,
      url: mxcUri,
      info: {
        mimetype: mime,
        size: Number.isFinite(stat.size) ? stat.size : bodyBytes.length,
      },
    };
    return this.sendAsAgentContent(token, roomId, content, sourceMsgId);
  }

  async sendAttachmentsForMessage(token, roomId, msg) {
    const attachments = Array.isArray(msg?.attachments) ? msg.attachments : [];
    if (attachments.length === 0) return;
    for (const attachment of attachments) {
      try {
        await this.sendAttachmentAsAgent(token, roomId, attachment, msg.id);
      } catch (e) {
        const pathHint = (typeof attachment?.path === 'string' && attachment.path.trim())
          ? attachment.path.trim()
          : '(unknown path)';
        const text = `⚠️ Attachment not delivered for ${msg.id}: ${pathHint} (${e.message})`;
        await this.sendDeliveryNotice(roomId, text);
        this.postWarning(`Attachment bridge failed for message ${msg.id}: ${pathHint} (${e.message})`);
      }
    }
  }

  // ── Create Matrix room for agent-chat group ───────────────────────
  async createRoomForGroup(groupName, members) {
    const invite = [];
    for (const m of members) {
      const token = this.isKnownAgentName(m) ? this.getAgentToken(m) : null;
      if (token) {
        const userId = await getUserId(token);
        invite.push(userId);
      } else {
        invite.push(humanUserId(m));
      }
    }

    const res = await fetch(`${HOMESERVER}/_matrix/client/v3/createRoom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.botToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: groupName,
        topic: `Agent Chat group: ${groupName}`,
        invite,
        preset: 'private_chat',
      }),
    });
    const data = await res.json();
    if (data.room_id) {
      mapRoom(data.room_id, groupName);
      this.recentlyCreatedRooms.add(data.room_id);
      setTimeout(() => this.recentlyCreatedRooms.delete(data.room_id), 30_000);
      console.log(`Created Matrix room ${data.room_id} for group "${groupName}"`);

      // Agent accounts need to join
      for (const m of members) {
        const agentToken = this.isKnownAgentName(m) ? this.getAgentToken(m) : null;
        if (agentToken) {
          await fetch(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(data.room_id)}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
            body: '{}',
          });
        }
      }
      await ensureRoomAvatar(data.room_id, groupName);
      return data.room_id;
    }
    console.error(`Failed to create room for ${groupName}:`, data);
    return null;
  }
}

// ── Minimal SSE client (no external dep) ─────────────────────────────
// We need to create this as a separate mini module

// ── Start ─────────────────────────────────────────────────────────────
export function startBridge() {
  const bridge = new MatrixBridge();
  return bridge.start();
}

export async function generateAvatarPngForTest(name, options = {}) {
  return generateAvatarPng(name, options);
}

export function setBridgeMatrixTestHooks({ execFileAsync: overrideExecFileAsync, eventSource: overrideEventSource } = {}) {
  execFileAsyncImpl = typeof overrideExecFileAsync === 'function' ? overrideExecFileAsync : execFileAsync;
  if (typeof overrideEventSource === 'function') EventSourceImpl = overrideEventSource;
}

export function resetBridgeMatrixTestHooks() {
  execFileAsyncImpl = execFileAsync;
  EventSourceImpl = EventSource;
}

export function resolveMessageBaseUrlForTest(env = {}) {
  return resolveMessageBaseUrl(env);
}

export function buildMessageUrlForTest(messageId, viewToken = null, baseUrl = MSG_BASE_URL) {
  return buildMessageUrl(messageId, viewToken, baseUrl);
}

export function runSseHandlerForTest(label, handler) {
  return runSseHandler(label, handler);
}

// Test exports for 5.8.1 room trust
export { getRoomTrust, markRoomTrusted, MATRIX_TRUST_MODE };

const isMainModule = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && path.resolve(entry) === __filename;
})();

if (isMainModule) {
  startBridge().catch(e => {
    console.error('Bridge failed to start:', e);
    process.exit(1);
  });
}
