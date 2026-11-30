// Per-agent host that drives `codex app-server` and exposes a local control socket.
//
// One host runs per agent. It resumes (or starts) the agent's Codex thread and turns
// each delivered notification into a real turn, instead of typing into a TUI pane.
// The agent still reads and replies through the agent-chat MCP server, which the
// app-server spawns from the same `-c mcp_servers.agent-chat.*` overrides that
// `agentchat up` passes to the Codex TUI.
//
// Control socket (<stateDir>/host.sock, mode 600), newline-delimited JSON:
//   {"op":"deliver","text":"...","priority":"normal|high|urgent"}
//       idle -> turn/start; running -> FIFO queue (urgent -> turn/steer, else queue front)
//   {"op":"status"}     -> {state: idle|running|starting, turnId, since, queueLength, threadId}
//   {"op":"interrupt"}  -> turn/interrupt on the running turn
//   {"op":"stop","ifIdle":true} -> graceful shutdown (refused while busy when ifIdle)

import { EventEmitter } from 'events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import net from 'net';
import path from 'path';
import { CodexAppServerClient, isMethodUnavailableError } from './codex-app-server-client.js';

export const HOST_TRANSPORT = 'codex-app-server';
export const HOST_EXIT_GAVE_UP = 3;

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NIL_THREAD_ID = '00000000-0000-0000-0000-000000000000';
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_SOCKET_LINE_BYTES = 1024 * 1024;

// `codex --yolo` (= --dangerously-bypass-approvals-and-sandbox) expressed as app-server params.
const YOLO_THREAD_SETTINGS = Object.freeze({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
const YOLO_TURN_SETTINGS = Object.freeze({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });

function intFromEnv(env, key, fallback, min = 0) {
  const n = Number.parseInt(env?.[key] ?? '', 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function backoffFromEnv(env, key, fallback) {
  const parsed = String(env?.[key] || '')
    .split(',')
    .map((item) => Number.parseInt(item.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length > 0 ? parsed : fallback;
}

function requireAbsolute(value, field) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || !path.isAbsolute(text)) throw new Error(`host config: ${field} must be an absolute path`);
  return path.resolve(text);
}

function optionalText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

export function resolveHostConfig(raw = {}, env = process.env) {
  const name = optionalText(raw.name);
  if (!name) throw new Error('host config: name is required');
  const stateDir = requireAbsolute(raw.stateDir, 'stateDir');
  const codexArgs = Array.isArray(raw.codexArgs) ? raw.codexArgs.map(String) : [];
  return {
    name,
    workdir: requireAbsolute(raw.workdir, 'workdir'),
    stateDir,
    resumeIdFile: requireAbsolute(raw.resumeIdFile, 'resumeIdFile'),
    socketPath: raw.socketPath ? requireAbsolute(raw.socketPath, 'socketPath') : path.join(stateDir, 'host.sock'),
    pidFile: raw.pidFile ? requireAbsolute(raw.pidFile, 'pidFile') : path.join(stateDir, 'host.pid'),
    envKeys: Array.isArray(raw.envKeys) ? raw.envKeys : [],
    fresh: raw.fresh === true,
    initPrompt: optionalText(raw.initPrompt),
    model: optionalText(raw.model),
    codexCommand: optionalText(raw.codexCommand) || optionalText(env.AGENT_HOST_CODEX_BIN) || 'codex',
    codexArgs,
    backendUrl: (optionalText(raw.backendUrl) || '').replace(/\/$/, '') || null,
    server: optionalText(raw.server),
    apiToken: optionalText(raw.apiToken) || optionalText(env.API_TOKEN),
    agentToken: optionalText(raw.agentToken),
    heartbeatIntervalMs: raw.heartbeatIntervalMs ?? intFromEnv(env, 'AGENT_HOST_HEARTBEAT_INTERVAL_MS', 15_000, 0),
    maxConsecutiveFailures: raw.maxConsecutiveFailures ?? intFromEnv(env, 'AGENT_HOST_MAX_FAILURES', 5, 1),
    restartBackoffMs: Array.isArray(raw.restartBackoffMs)
      ? raw.restartBackoffMs
      : backoffFromEnv(env, 'AGENT_HOST_RESTART_BACKOFF_MS', [1_000, 2_000, 5_000, 10_000, 30_000]),
    stableAfterMs: raw.stableAfterMs ?? intFromEnv(env, 'AGENT_HOST_STABLE_MS', 60_000, 0),
    requestTimeoutMs: raw.requestTimeoutMs ?? intFromEnv(env, 'AGENT_HOST_REQUEST_TIMEOUT_MS', 120_000, 1_000),
  };
}

export function readResumeId(file) {
  try {
    const value = readFileSync(file, 'utf-8').trim();
    return UUID_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

function writeFileAtomic(file, content, mode = 0o600) {
  // Keep symlinked resume-id files (older home layouts) pointing where they did.
  let target = file;
  try {
    if (lstatSync(file).isSymbolicLink()) target = path.resolve(path.dirname(file), readlinkSync(file));
  } catch { /* missing: write a regular file */ }
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, target);
}

function textInput(text) {
  return [{ type: 'text', text, text_elements: [] }];
}

function oneLine(text, max = 200) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function sendHostRequest(socketPath, payload, { timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`host socket timeout after ${timeoutMs}ms`)), timeoutMs);
    socket.setEncoding('utf-8');
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, idx)));
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('host socket closed without response')));
  });
}

export class CodexAgentHost extends EventEmitter {
  constructor(config, deps = {}) {
    super();
    this.config = config;
    this.spawnImpl = deps.spawnImpl;
    this.fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));
    this.logger = deps.logger || console;
    this.env = deps.env || process.env;
    this.privateValues = (config.envKeys || []).map(key => this.env[key]).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    this.phase = 'init'; // init -> starting -> ready -> stopping -> stopped
    this.client = null;
    this.threadId = null;
    this.turn = null; // { id, startedAt }
    this.completedTurnIds = new Set();
    this.queue = [];
    this.since = Date.now();
    this.steerSupported = null;
    this.consecutiveFailures = 0;
    this.readyAt = 0;
    this.restartTimer = null;
    this.heartbeatTimer = null;
    this.heartbeatInFlight = false;
    this.heartbeatDirty = false;
    this.registered = false;
    this.socketServer = null;
    this.shutdownPromise = null;
    this.pendingInitPrompt = null;
  }

  redact(message) {
    let text = String(message);
    for (const value of this.privateValues) text = text.replaceAll(value, '[redacted]');
    return text;
  }

  log(message) {
    this.logger.log(`${new Date().toISOString()} [agent-host ${this.config.name}] ${this.redact(message)}`);
  }

  warn(message) {
    this.logger.warn(`${new Date().toISOString()} [agent-host ${this.config.name}] ${this.redact(message)}`);
  }

  state() {
    if (this.phase !== 'ready') return this.phase === 'stopping' || this.phase === 'stopped' ? 'stopping' : 'starting';
    return this.turn ? 'running' : 'idle';
  }

  status() {
    return {
      ok: true,
      transport: HOST_TRANSPORT,
      agent: this.config.name,
      state: this.state(),
      turnId: this.turn?.id || null,
      since: this.since,
      queueLength: this.queue.length,
      threadId: this.threadId,
      pid: process.pid,
      appServerPid: this.client?.pid ?? null,
      steerSupported: this.steerSupported,
    };
  }

  setSince() {
    this.since = Date.now();
  }

  // ── lifecycle ────────────────────────────────────────────────────────
  async start() {
    mkdirSync(this.config.stateDir, { recursive: true, mode: 0o700 });
    await this.openSocket();
    writeFileAtomic(this.config.pidFile, `${process.pid}\n`, 0o644);
    this.phase = 'starting';
    this.log(`host pid=${process.pid} socket=${this.config.socketPath} workdir=${this.config.workdir}`);
    await this.connectWithRetry();
  }

  async connectWithRetry() {
    while (this.phase === 'starting') {
      try {
        await this.connectAppServer();
        return;
      } catch (error) {
        if (this.phase !== 'starting') return;
        this.warn(`app-server start failed: ${error.message}`);
        const keepGoing = this.recordFailure();
        if (!keepGoing) return;
        await this.waitBackoff();
      }
    }
  }

  recordFailure() {
    if (this.readyAt && Date.now() - this.readyAt >= this.config.stableAfterMs) this.consecutiveFailures = 0;
    this.readyAt = 0;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.config.maxConsecutiveFailures) {
      this.warn(`giving up after ${this.consecutiveFailures} consecutive app-server failure(s)`);
      void this.shutdown('app-server-failed', { exitCode: HOST_EXIT_GAVE_UP, notifyBackend: true });
      return false;
    }
    return true;
  }

  waitBackoff() {
    const delays = this.config.restartBackoffMs;
    const delay = delays[Math.min(this.consecutiveFailures - 1, delays.length - 1)] ?? 1_000;
    this.log(`restarting app-server in ${delay}ms (failure ${this.consecutiveFailures}/${this.config.maxConsecutiveFailures})`);
    return new Promise((resolve) => {
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        resolve();
      }, delay);
    });
  }

  async connectAppServer() {
    const client = new CodexAppServerClient({
      command: this.config.codexCommand,
      args: ['app-server', ...this.config.codexArgs],
      cwd: this.config.workdir,
      env: this.env,
      spawnImpl: this.spawnImpl,
      requestTimeoutMs: this.config.requestTimeoutMs,
    });
    this.client = client;
    client.on('notification', (method, params) => this.handleNotification(client, method, params));
    client.on('serverRequest', (request) => this.handleServerRequest(client, request));
    client.on('protocolError', (error) => this.warn(error.message));
    client.on('stderr', (text) => {
      const line = oneLine(this.redact(text), 400);
      if (line) this.log(`app-server stderr: ${line}`);
    });
    client.once('exit', (info) => this.handleClientExit(client, info));
    try {
      client.start();
      this.log(`spawned app-server pid=${client.pid ?? 'unknown'}`);
      const init = await client.initialize({ name: 'agent-chat-host', title: 'agent-chat host', version: '1' });
      this.log(`initialized ${init?.userAgent || 'app-server'}`);
      if (this.steerSupported === null) {
        this.steerSupported = await client.probeMethod('turn/steer', {
          threadId: NIL_THREAD_ID,
          input: [],
          expectedTurnId: 'agent-chat-probe',
        });
        this.log(`turn/steer ${this.steerSupported === false ? 'unavailable' : 'available'}`);
      }
      await this.openThread(client);
    } catch (error) {
      if (this.client === client) this.client = null;
      client.removeAllListeners('exit');
      await client.stop({ timeoutMs: 2_000 }).catch(() => {});
      throw error;
    }
    if (this.client !== client || this.phase !== 'starting') return;
    this.phase = 'ready';
    this.readyAt = Date.now();
    this.setSince();
    if (this.pendingInitPrompt) {
      this.queue.unshift({ text: this.pendingInitPrompt, priority: 'normal', queuedAt: Date.now() });
      this.pendingInitPrompt = null;
    }
    if (!this.registered) await this.register();
    this.startHeartbeat();
    this.queueHeartbeat();
    this.drain();
  }

  async openThread(client) {
    const settings = {
      cwd: this.config.workdir,
      ...(this.config.model ? { model: this.config.model } : {}),
      ...YOLO_THREAD_SETTINGS,
    };
    const knownId = this.threadId || (this.config.fresh ? null : readResumeId(this.config.resumeIdFile));
    if (knownId) {
      const result = await client.request('thread/resume', { threadId: knownId, excludeTurns: true, ...settings });
      const resumedId = result?.thread?.id;
      if (typeof resumedId !== 'string' || !resumedId) throw new Error('thread/resume returned no thread id');
      this.threadId = resumedId;
      this.log(`resumed thread ${resumedId}`);
      return;
    }
    const result = await client.request('thread/start', settings);
    const threadId = result?.thread?.id;
    if (typeof threadId !== 'string' || !UUID_RE.test(threadId)) throw new Error('thread/start returned no usable thread id');
    this.threadId = threadId;
    writeFileAtomic(this.config.resumeIdFile, `${threadId}\n`, 0o644);
    this.log(`started thread ${threadId} (resume id saved to ${this.config.resumeIdFile})`);
    if (this.config.initPrompt) this.pendingInitPrompt = this.config.initPrompt;
  }

  handleClientExit(client, info) {
    if (this.client !== client) return;
    this.client = null;
    if (this.phase === 'stopping' || this.phase === 'stopped') return;
    this.warn(`${info.reason}${client.stderrTail ? `; stderr tail: ${oneLine(this.redact(client.stderrTail), 300)}` : ''}`);
    if (this.turn) {
      this.warn(`turn ${this.turn.id || '(pending)'} was lost with the app-server`);
      this.turn = null;
    }
    const wasReady = this.phase === 'ready';
    this.phase = 'starting';
    this.setSince();
    this.queueHeartbeat();
    if (!wasReady) return; // connectAppServer is still awaiting and will report the failure
    if (!this.recordFailure()) return;
    void this.waitBackoff().then(() => this.connectWithRetry());
  }

  // ── app-server events ───────────────────────────────────────────────
  handleNotification(client, method, params) {
    if (this.client !== client) return;
    if (method === 'turn/started') {
      if (params?.threadId !== this.threadId) return;
      const turnId = params?.turn?.id;
      if (!this.turn) {
        this.turn = { id: turnId || null, startedAt: Date.now() };
        this.setSince();
        this.queueHeartbeat();
      } else if (!this.turn.id && turnId) {
        this.turn.id = turnId;
      }
      this.log(`turn started ${turnId || ''}`.trim());
      return;
    }
    if (method === 'turn/completed') {
      if (params?.threadId !== this.threadId) return;
      const turnId = params?.turn?.id || null;
      const status = params?.turn?.status || 'unknown';
      if (this.turn && (!this.turn.id || this.turn.id === turnId)) {
        this.finishTurn(turnId, status, params?.turn?.error);
      } else if (turnId) {
        this.completedTurnIds.add(turnId);
        if (this.completedTurnIds.size > 64) this.completedTurnIds.delete(this.completedTurnIds.values().next().value);
      }
      return;
    }
    if (method === 'item/completed') {
      const item = params?.item;
      if (item?.type === 'agentMessage' && typeof item.text === 'string') this.log(`agent message: ${oneLine(item.text)}`);
      else if (item?.type === 'mcpToolCall') this.log(`mcp tool call ${item.server || '?'}.${item.tool || '?'} status=${item.status || '?'}`);
      return;
    }
    if (method === 'error') {
      this.warn(`app-server error notification: ${oneLine(JSON.stringify(params), 400)}`);
      return;
    }
    if (method === 'thread/compacted') this.log('thread compacted');
  }

  handleServerRequest(client, { id, method, params }) {
    // With approvalPolicy=never these should not arrive; if they do, answer the way
    // `--yolo` would (approve) so a turn never hangs waiting for a human.
    let result = null;
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      result = { decision: 'accept' };
    } else if (method === 'item/permissions/requestApproval') {
      result = { permissions: params?.permissions ?? {}, scope: 'turn' };
    } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      result = { decision: 'approved' };
    } else if (method === 'mcpServer/elicitation/request') {
      const toolApproval = params?._meta?.codex_approval_kind === 'mcp_tool_call';
      result = { action: toolApproval ? 'accept' : 'cancel', content: null, _meta: null };
    }
    try {
      if (result) {
        this.log(`answered ${method} with ${JSON.stringify(result.decision ?? result.action ?? 'grant')} (yolo-equivalent)`);
        client.respond(id, result);
      } else {
        this.warn(`declined unsupported server request ${method}`);
        client.respondError(id, -32601, `agent-chat host does not handle ${method}`);
      }
    } catch (error) {
      this.warn(`failed to answer ${method}: ${error.message}`);
    }
  }

  // ── turns ───────────────────────────────────────────────────────────
  async startTurn(entry) {
    const client = this.client;
    this.turn = { id: null, startedAt: Date.now() };
    this.setSince();
    let turnId = null;
    try {
      const result = await client.request('turn/start', {
        threadId: this.threadId,
        input: textInput(entry.text),
        ...YOLO_TURN_SETTINGS,
        ...(this.config.model ? { model: this.config.model } : {}),
      });
      turnId = typeof result?.turn?.id === 'string' ? result.turn.id : null;
    } catch (error) {
      if (this.turn && !this.turn.id) this.turn = null;
      this.setSince();
      if (this.phase !== 'ready' || this.client !== client) {
        this.queue.unshift(entry);
        this.log(`turn/start interrupted by app-server restart; requeued (${error.message})`);
        return { ok: true, action: 'queued', queueLength: this.queue.length };
      }
      this.warn(`turn/start failed: ${error.message}`);
      this.queueHeartbeat();
      setImmediate(() => this.drain());
      return { ok: false, error: `turn/start failed: ${error.message}` };
    }
    if (this.turn && !this.turn.id) this.turn.id = turnId;
    this.log(`delivered as turn ${turnId || '(unknown id)'}: ${oneLine(entry.text, 120)}`);
    if (turnId && this.completedTurnIds.delete(turnId) && this.turn?.id === turnId) {
      this.finishTurn(turnId, 'completed', null);
    } else {
      this.queueHeartbeat();
    }
    return { ok: true, action: 'started', turnId, queueLength: this.queue.length };
  }

  finishTurn(turnId, status, error) {
    this.turn = null;
    this.setSince();
    if (status === 'completed') this.consecutiveFailures = 0;
    this.log(`turn ${turnId || ''} ${status}${error ? `: ${oneLine(JSON.stringify(error), 200)}` : ''}`);
    this.queueHeartbeat();
    this.drain();
  }

  drain() {
    if (this.phase !== 'ready' || this.turn || this.queue.length === 0 || !this.client) return;
    const entry = this.queue.shift();
    void this.startTurn(entry);
  }

  async deliver({ text, priority } = {}) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'text required' };
    if (Buffer.byteLength(text, 'utf-8') > MAX_TEXT_BYTES) return { ok: false, error: 'text too large' };
    if (this.phase === 'stopping' || this.phase === 'stopped') return { ok: false, error: 'host stopping' };
    const urgent = String(priority || '').toLowerCase() === 'urgent';
    const entry = { text, priority: urgent ? 'urgent' : 'normal', queuedAt: Date.now() };
    if (this.phase !== 'ready' || !this.client) {
      if (urgent) this.queue.unshift(entry);
      else this.queue.push(entry);
      return { ok: true, action: 'queued', queueLength: this.queue.length, state: this.state() };
    }
    if (!this.turn) return this.startTurn(entry);
    if (urgent && this.steerSupported !== false && this.turn.id) {
      const expectedTurnId = this.turn.id;
      try {
        const result = await this.client.request('turn/steer', {
          threadId: this.threadId,
          input: textInput(text),
          expectedTurnId,
        });
        this.log(`steered turn ${expectedTurnId}: ${oneLine(text, 120)}`);
        return { ok: true, action: 'steered', turnId: result?.turnId || expectedTurnId, queueLength: this.queue.length };
      } catch (error) {
        if (isMethodUnavailableError(error, 'turn/steer')) this.steerSupported = false;
        this.log(`turn/steer not applied (${error.message}); queueing at front`);
      }
    }
    if (urgent) this.queue.unshift(entry);
    else this.queue.push(entry);
    this.drain();
    return { ok: true, action: 'queued', queueLength: this.queue.length, state: this.state() };
  }

  async interrupt() {
    if (this.phase !== 'ready' || !this.turn?.id || !this.client) return { ok: true, interrupted: false, state: this.state() };
    const turnId = this.turn.id;
    try {
      await this.client.request('turn/interrupt', { threadId: this.threadId, turnId });
      this.log(`interrupt requested for turn ${turnId}`);
      return { ok: true, interrupted: true, turnId };
    } catch (error) {
      return { ok: false, error: `turn/interrupt failed: ${error.message}` };
    }
  }

  requestStop({ ifIdle = false } = {}) {
    if (ifIdle && (this.turn || this.queue.length > 0)) {
      return { ok: false, error: 'busy', state: this.state(), turnId: this.turn?.id || null, queueLength: this.queue.length };
    }
    setImmediate(() => { void this.shutdown('stop-request', { exitCode: 0, notifyBackend: false }); });
    return { ok: true, stopping: true, threadId: this.threadId };
  }

  shutdown(reason, { exitCode = 0, notifyBackend = true } = {}) {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      this.log(`shutting down (${reason})`);
      this.phase = 'stopping';
      if (this.restartTimer) clearTimeout(this.restartTimer);
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.restartTimer = null;
      this.heartbeatTimer = null;
      if (this.queue.length > 0) this.warn(`dropping ${this.queue.length} queued notification(s); unread messages stay in the inbox`);
      const client = this.client;
      this.client = null;
      if (client) await client.stop({ timeoutMs: 5_000 }).catch(() => {});
      if (notifyBackend && this.registered) await this.postOffline(`host-exited:${reason}`);
      await this.closeSocket();
      this.removeOwnFile(this.config.pidFile, `${process.pid}`);
      this.phase = 'stopped';
      this.log(`stopped (exit ${exitCode})`);
      this.emit('exit', exitCode);
      return exitCode;
    })();
    return this.shutdownPromise;
  }

  removeOwnFile(file, expected) {
    try {
      if (readFileSync(file, 'utf-8').trim() === expected) unlinkSync(file);
    } catch { /* already gone */ }
  }

  // ── control socket ──────────────────────────────────────────────────
  async openSocket() {
    const socketPath = this.config.socketPath;
    if (existsSync(socketPath)) {
      const alive = await sendHostRequest(socketPath, { op: 'status' }, { timeoutMs: 1_000 }).then(() => true, () => false);
      if (alive) throw new Error(`another host is already listening on ${socketPath}`);
      unlinkSync(socketPath);
    }
    const server = net.createServer((socket) => this.handleSocket(socket));
    const previousUmask = process.umask(0o177);
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } finally {
      process.umask(previousUmask);
    }
    chmodSync(socketPath, 0o600);
    server.on('error', (error) => this.warn(`control socket error: ${error.message}`));
    this.socketServer = server;
  }

  closeSocket() {
    const server = this.socketServer;
    this.socketServer = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      try { unlinkSync(this.config.socketPath); } catch { /* gone */ }
      setTimeout(resolve, 500).unref?.();
    });
  }

  handleSocket(socket) {
    socket.setEncoding('utf-8');
    let buffer = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_SOCKET_LINE_BYTES) {
        socket.end(`${JSON.stringify({ ok: false, error: 'request too large' })}\n`);
        buffer = '';
        return;
      }
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        void this.handleControlLine(line).then((response) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
        });
      }
    });
  }

  async handleControlLine(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return { ok: false, error: 'invalid json' };
    }
    try {
      switch (request?.op) {
        case 'status': return this.status();
        case 'deliver': return await this.deliver(request);
        case 'interrupt': return await this.interrupt();
        case 'stop': return this.requestStop({ ifIdle: request.ifIdle === true });
        default: return { ok: false, error: `unknown op: ${String(request?.op)}` };
      }
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  // ── backend presence ────────────────────────────────────────────────
  backendHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.config.apiToken) headers.Authorization = `Bearer ${this.config.apiToken}`;
    const agentToken = this.config.agentToken || (() => {
      try { return readFileSync(path.join(this.config.stateDir, 'agent-token'), 'utf-8').trim(); } catch { return ''; }
    })();
    if (agentToken) headers['X-Agent-Token'] = agentToken;
    return headers;
  }

  async backendPost(apiPath, body) {
    if (!this.config.backendUrl) return null;
    const res = await this.fetchImpl(`${this.config.backendUrl}${apiPath}`, {
      method: 'POST',
      headers: this.backendHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`POST ${apiPath} -> ${res.status} ${oneLine(text, 160)}`);
    }
    return res.json().catch(() => ({}));
  }

  async register() {
    try {
      await this.backendPost('/api/agents', {
        name: this.config.name,
        type: 'codex',
        tmux: null,
        transport: HOST_TRANSPORT,
        server: this.config.server,
        workdir: this.config.workdir,
        hostPid: process.pid,
      });
      this.registered = true;
      this.log(`registered with backend ${this.config.backendUrl || '(none)'}`);
    } catch (error) {
      this.warn(`backend registration failed (will retry with heartbeat): ${error.message}`);
    }
  }

  heartbeatBody() {
    const status = this.status();
    return {
      transport: HOST_TRANSPORT,
      server: this.config.server,
      pid: process.pid,
      appServerPid: status.appServerPid,
      state: status.state,
      turnId: status.turnId,
      since: status.since,
      queueLength: status.queueLength,
      threadId: status.threadId,
      workspacePath: this.config.workdir,
    };
  }

  startHeartbeat() {
    if (this.heartbeatTimer || !this.config.heartbeatIntervalMs) return;
    this.heartbeatTimer = setInterval(() => this.queueHeartbeat(), this.config.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  queueHeartbeat() {
    if (!this.config.backendUrl || this.phase === 'stopping' || this.phase === 'stopped') return;
    if (this.heartbeatInFlight) {
      this.heartbeatDirty = true; // resend once the in-flight one finishes so state changes are not lost
      return;
    }
    this.heartbeatInFlight = true;
    this.heartbeatDirty = false;
    void (async () => {
      try {
        if (!this.registered) await this.register();
        if (!this.registered) return;
        await this.backendPost(`/api/agents/${encodeURIComponent(this.config.name)}/host-heartbeat`, this.heartbeatBody());
      } catch (error) {
        this.warn(`heartbeat failed: ${error.message}`);
      } finally {
        this.heartbeatInFlight = false;
        if (this.heartbeatDirty) this.queueHeartbeat();
      }
    })();
  }

  async postOffline(reason) {
    try {
      await this.backendPost(`/api/agents/${encodeURIComponent(this.config.name)}/offline`, {
        reason,
        clearTmux: false,
        manualDown: false,
      });
    } catch (error) {
      this.warn(`offline notice failed: ${error.message}`);
    }
  }
}
