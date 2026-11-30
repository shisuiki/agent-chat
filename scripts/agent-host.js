#!/usr/bin/env node
// Entry point for the per-agent codex app-server host (`agentchat up <name> codex --transport app-server`).
// Usage: node scripts/agent-host.js --config <stateDir>/host.json
import { readFileSync } from 'fs';
import { CodexAgentHost, readResumeId, resolveHostConfig } from '../lib/codex-agent-host.js';

function parseArgs(argv) {
  const args = { config: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && i + 1 < argv.length) {
      args.config = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--recover') {
      args.recover = true;
    } else if (argv[i] === '-h' || argv[i] === '--help') {
      args.help = true;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.config) {
  console.log('Usage: agent-host.js --config <host.json>');
  process.exit(args.help ? 0 : 2);
}

let config;
try {
  const raw = JSON.parse(readFileSync(args.config, 'utf-8'));
  config = resolveHostConfig(raw);
  if (args.recover && config.fresh) {
    // A new thread saved by this launch survives subsequent host restarts.
    const saved = readResumeId(config.resumeIdFile);
    if (saved && saved !== raw.previousResumeId) config.fresh = false;
  }
} catch (error) {
  console.error(`[agent-host] invalid config ${args.config}: ${error.message}`);
  process.exit(2);
}

const host = new CodexAgentHost(config);
host.on('exit', (code) => process.exit(code));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => { void host.shutdown(signal, { exitCode: 0, notifyBackend: true }); });
}
process.on('unhandledRejection', (reason) => {
  console.error(`[agent-host ${config.name}] unhandled rejection: ${host.redact(reason?.message || reason)}`);
});

host.start().catch((error) => {
  console.error(`[agent-host ${config.name}] failed to start: ${host.redact(error.message)}`);
  void host.shutdown('start-failed', { exitCode: 1, notifyBackend: false });
});
