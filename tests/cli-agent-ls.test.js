import { execFile } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, test } from 'vitest';

const REPO_ROOT = path.resolve('.');
const AGENTCHAT_BIN = path.join(REPO_ROOT, 'bin', 'agentchat');
const execFileAsync = promisify(execFile);
const cleanupDirs = new Set();

function trackTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.add(dir);
  return dir;
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, 'utf-8');
  chmodSync(filePath, 0o755);
}

function setupFakePath() {
  const binDir = trackTempDir('agent-chat-cli-ls-bin-');
  writeExecutable(path.join(binDir, 'tmux'), `#!/usr/bin/env bash
case "$1" in
  list-sessions) exit 0 ;;
  list-panes) exit 0 ;;
  *) exit 0 ;;
esac
`);
  writeExecutable(path.join(binDir, 'curl'), `#!/usr/bin/env bash
printf '[]\\n'
`);
  writeExecutable(path.join(binDir, 'pgrep'), `#!/usr/bin/env bash
exit 1
`);
  return `${binDir}:${process.env.PATH}`;
}

function writeLocalMeta(runtimeDir, name, meta) {
  const agentDir = path.join(runtimeDir, 'data', 'agents', name);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, 'meta.json'), JSON.stringify({ name, ...meta }), 'utf-8');
}

async function runAgentLs(env = {}) {
  const { stdout } = await execFileAsync(AGENTCHAT_BIN, ['ls', '--all'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...env,
    },
  });
  return stdout;
}

afterEach(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
  cleanupDirs.clear();
});

describe('agentchat ls cli', () => {
  test('lists down agents from local metadata with their workdir', async () => {
    const runtimeDir = trackTempDir('agent-chat-ls-runtime-');
    const workdir = trackTempDir('agent-chat-ls-workdir-');
    writeLocalMeta(runtimeDir, 'alpha', { type: 'codex', path: workdir });
    const output = await runAgentLs({
      PATH: setupFakePath(),
      HOME: trackTempDir('agent-chat-ls-home-'),
      AGENT_CHAT_RUNTIME_DIR: runtimeDir,
      AGENT_CHAT_API: 'http://127.0.0.1:1',
    });

    expect(output).toContain('alpha');
    expect(output).toContain('down');
    expect(output).toContain('codex');
    expect(output).toContain(workdir);
    expect(output).not.toContain('VER');
  });

  test('does not list agent home manifests without local metadata', async () => {
    const runtimeDir = trackTempDir('agent-chat-ls-runtime-');
    const homeDir = path.join(runtimeDir, 'homes', 'agents', 'agent_beta');
    mkdirSync(path.join(homeDir, 'state'), { recursive: true });
    writeFileSync(path.join(homeDir, 'agent.json'), JSON.stringify({ name: 'beta', type: 'claude' }), 'utf-8');
    const output = await runAgentLs({
      PATH: setupFakePath(),
      HOME: trackTempDir('agent-chat-ls-home-'),
      AGENT_CHAT_RUNTIME_DIR: runtimeDir,
      AGENT_CHAT_API: 'http://127.0.0.1:1',
    });

    expect(output).not.toContain('beta');
  });
});
