// Minimal JSON-RPC client for `codex app-server` over stdio (one JSON object per line).
//
// Shapes used here were checked against `codex app-server generate-ts` from codex-cli 0.167.0:
//   initialize        {clientInfo:{name,title,version}, capabilities:null} -> {userAgent, codexHome, ...}
//   initialized       client notification, no params
//   thread/start      {cwd?, model?, approvalPolicy?, sandbox?: SandboxMode} -> {thread:{id,...}, ...}
//   thread/resume     {threadId, cwd?, model?, approvalPolicy?, sandbox?, excludeTurns?} -> {thread, ...}
//   turn/start        {threadId, input:[{type:'text', text, text_elements:[]}], approvalPolicy?,
//                      sandboxPolicy?: {type:'dangerFullAccess'}} -> {turn:{id, status}}
//   turn/steer        {threadId, input, expectedTurnId} -> {turnId}
//   turn/interrupt    {threadId, turnId} -> {}
//   notifications     turn/started {threadId, turn}, turn/completed {threadId, turn}, error {...}
// The server rejects unknown methods with -32600 "unknown variant `<method>`" (0.167); newer
// builds may use -32601. Unknown notifications and fields are ignored, so newer servers that
// add methods or fields keep working.

import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import readline from 'readline';

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const MAX_STDERR_TAIL = 8_000;

export class RpcError extends Error {
  constructor(method, error) {
    const message = typeof error?.message === 'string' ? error.message : 'JSON-RPC error';
    super(`${method}: ${message}`);
    this.name = 'RpcError';
    this.method = method;
    this.code = Number.isFinite(error?.code) ? error.code : null;
    this.data = error?.data ?? null;
    this.rpcMessage = message;
  }
}

export function isMethodUnavailableError(error, method) {
  if (!error) return false;
  if (error.code === -32601) return true;
  const text = String(error.rpcMessage || error.message || '');
  if (/method not found/i.test(text)) return true;
  if (method && text.includes(`unknown variant \`${method}\``)) return true;
  return false;
}

export class CodexAppServerClient extends EventEmitter {
  constructor({
    command = 'codex',
    args = ['app-server'],
    cwd = process.cwd(),
    env = process.env,
    spawnImpl = spawn,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = {}) {
    super();
    this.command = command;
    this.args = [...args];
    this.cwd = cwd;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.exited = false;
    this.exitInfo = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrTail = '';
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  get running() {
    return Boolean(this.child) && !this.exited;
  }

  start() {
    if (this.child) throw new Error('app-server already started');
    const child = this.spawnImpl(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.on('error', (error) => {
      // spawn failure (ENOENT etc.) is reported here; treat it like an exit.
      this.handleExit({ code: null, signal: null, error });
    });
    child.on('exit', (code, signal) => this.handleExit({ code, signal, error: null }));
    child.stdin.on('error', () => { /* EPIPE after exit is reported via 'exit' */ });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      this.stderrTail = `${this.stderrTail}${text}`.slice(-MAX_STDERR_TAIL);
      this.emit('stderr', text);
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.handleLine(line));
    return child.pid ?? null;
  }

  handleExit(info) {
    if (this.exited) return;
    this.exited = true;
    this.exitInfo = info;
    const reason = info.error
      ? `app-server failed to start: ${info.error.message}`
      : `app-server exited (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'})`;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.pending.clear();
    this.emit('exit', { ...info, reason });
  }

  handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      this.emit('protocolError', new Error(`non-JSON line from app-server: ${trimmed.slice(0, 200)}`));
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method !== 'string') {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new RpcError(pending.method, message.error));
      else pending.resolve(message.result ?? null);
      return;
    }
    if (typeof message.method !== 'string') return;
    if (hasId) {
      this.emit('serverRequest', { id: message.id, method: message.method, params: message.params ?? {} });
      return;
    }
    this.emit('notification', message.method, message.params ?? {});
  }

  write(payload) {
    if (!this.running) throw new Error('app-server is not running');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.running) return Promise.reject(new Error(`app-server is not running (${method})`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(String(id))) return;
        reject(new Error(`${method}: timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(String(id), { method, resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id, result) {
    this.write({ id, result });
  }

  respondError(id, code, message) {
    this.write({ id, error: { code, message } });
  }

  async initialize(clientInfo) {
    const result = await this.request('initialize', { clientInfo, capabilities: null });
    this.notify('initialized');
    return result;
  }

  // Detects whether `method` exists by calling it with ids that cannot match anything.
  // Returns true (exists), false (unknown method) or null (could not tell).
  async probeMethod(method, params, { timeoutMs = 10_000 } = {}) {
    try {
      await this.request(method, params, { timeoutMs });
      return true;
    } catch (error) {
      if (isMethodUnavailableError(error, method)) return false;
      if (error instanceof RpcError) return true;
      return null;
    }
  }

  stop({ timeoutMs = 5_000 } = {}) {
    if (!this.child || this.exited) return Promise.resolve(this.exitInfo);
    return new Promise((resolve) => {
      const done = () => resolve(this.exitInfo);
      this.once('exit', done);
      try { this.child.stdin.end(); } catch { /* ignore */ }
      try { this.child.kill('SIGTERM'); } catch { /* ignore */ }
      const killTimer = setTimeout(() => {
        if (!this.exited) {
          try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, timeoutMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      this.once('exit', () => clearTimeout(killTimer));
    });
  }
}
