import os from 'os';
import path from 'path';

function normalizeAbsolutePath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

// Root holding per-agent state dirs: <root>/agents/agent_<name>/state (agent-token, mcp-server.pid, ...).
export function defaultAgentchatHomeDir(env = process.env) {
  const explicit = normalizeAbsolutePath(env?.AGENTCHAT_HOMEDIR);
  if (explicit) return explicit;
  const runtimeDir = normalizeAbsolutePath(env?.AGENT_CHAT_RUNTIME_DIR);
  if (runtimeDir) return path.join(runtimeDir, 'homes');
  return path.resolve(os.homedir(), '.agentchat');
}

// Primary root plus the legacy ~/.agentchat fallback, deduped.
export function allAgentHomeRoots(env = process.env) {
  const primary = defaultAgentchatHomeDir(env);
  const legacy = path.resolve(os.homedir(), '.agentchat');
  const roots = [primary];
  if (legacy !== primary) roots.push(legacy);
  return roots;
}
