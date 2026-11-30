import { execFileSync } from 'child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, test } from 'vitest';

const REPO_ROOT = path.resolve('.');
const cleanupDirs = new Set();

function trackTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.add(dir);
  return dir;
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function setupSandbox() {
  const tmp = trackTempDir('agent-up-resume-');
  const runtimeDir = path.join(tmp, 'runtime');
  const homeDir = path.join(tmp, 'home');
  const fakeBin = path.join(tmp, 'bin');
  const cliRoot = path.join(tmp, 'agent-chat');
  const cliBinDir = path.join(cliRoot, 'bin');
  const workdir = path.join(tmp, 'workdir');
  const tmuxLog = path.join(tmp, 'tmux.log');
  mkdirSync(path.join(runtimeDir, 'data', 'agents'), { recursive: true });
  mkdirSync(path.join(homeDir, '.codex', 'sessions'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(cliBinDir, { recursive: true });
  symlinkSync(path.join(REPO_ROOT, 'lib'), path.join(cliRoot, 'lib'));
  mkdirSync(workdir, { recursive: true });
  copyFileSync(path.join(REPO_ROOT, 'bin', 'agentchat'), path.join(cliBinDir, 'agentchat'));
  copyFileSync(path.join(REPO_ROOT, 'bin', 'agent-up'), path.join(cliBinDir, 'agent-up'));
  chmodSync(path.join(cliBinDir, 'agentchat'), 0o755);
  chmodSync(path.join(cliBinDir, 'agent-up'), 0o755);
  writeExecutable(path.join(fakeBin, 'curl'), `#!/usr/bin/env bash
set -euo pipefail
method="GET"
out_file=""
write_out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -X)
      method="$2"
      shift 2
      ;;
    -o)
      out_file="$2"
      shift 2
      ;;
    -w)
      write_out="$2"
      shift 2
      ;;
    -H|-d|--data|--data-raw|--noproxy)
      shift 2
      ;;
    -s|-S|-sS|--silent|--show-error)
      shift
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done
code=200
body='{"ok":true}'
if [[ "$url" == */api/agents/* ]]; then
  name="\${url##*/api/agents/}"
  name="\${name%%/*}"
  if [ "$method" = "GET" ] && [ "$name" = "taken" ]; then
    code=200
    body='{"name":"taken","type":"codex"}'
  elif [ "$method" = "GET" ]; then
    code=404
    body='{"error":"agent not found"}'
  fi
elif [[ "$url" == */api/agents ]]; then
  code=200
  body='{"ok":true}'
fi
if [ -n "$out_file" ]; then
  printf '%s' "$body" > "$out_file"
else
  printf '%s' "$body"
fi
if [ -n "$write_out" ]; then
  printf '%s' "$code"
fi
`);

  writeExecutable(path.join(fakeBin, 'tmux'), `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
[ "$#" -gt 0 ] && shift
case "$cmd" in
  list-sessions)
    exit 0
    ;;
  has-session)
    exit 1
    ;;
  new-session)
    printf 'new-session %s\\n' "$*" >> "$FAKE_TMUX_LOG"
    exit 0
    ;;
  send-keys)
    printf 'send-keys %s\\n' "$*" >> "$FAKE_TMUX_LOG"
    exit 0
    ;;
  capture-pane)
    printf '%% '
    exit 0
    ;;
  display-message)
    case "$*" in
      *pane_current_path*)
        printf '\\n'
        ;;
      *pane_current_command*)
        printf 'bash\\n'
        ;;
      *)
        printf '\\n'
        ;;
    esac
    exit 0
    ;;
  *)
    printf 'tmux %s %s\\n' "$cmd" "$*" >> "$FAKE_TMUX_LOG"
    exit 0
    ;;
esac
`);

  return {
    tmp,
    cliRoot,
    runtimeDir,
    homeDir,
    fakeBin,
    workdir,
    tmuxLog,
    agentchatBin: path.join(cliBinDir, 'agentchat'),
    env: {
      PATH: `${fakeBin}:${process.env.PATH}`,
      AGENT_CHAT_RUNTIME_DIR: runtimeDir,
      AGENT_CHAT_API: 'http://agent-chat.test',
      AGENT_SCOPE_ENABLE: '0',
      HOME: homeDir,
      CODEX_HOME: path.join(homeDir, '.codex'),
      FAKE_TMUX_LOG: tmuxLog,
    },
  };
}

function runCli(agentchatBin, args, env = {}) {
  const mergedEnv = { ...process.env, ...env };
  delete mergedEnv.AGENTCHAT_LAUNCH_MODEL;
  delete mergedEnv.AGENTCHAT_LAUNCH_EXTRA_ARGS;
  delete mergedEnv.AGENT_SCOPE_MEMORY_HIGH_MB;
  delete mergedEnv.AGENT_SCOPE_MEMORY_MAX_MB;
  delete mergedEnv.AGENT_SCOPE_MEMORY_SWAP_MAX_MB;
  return execFileSync(agentchatBin, args, {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: mergedEnv,
  });
}

function runCliFail(agentchatBin, args, env = {}) {
  const mergedEnv = { ...process.env, ...env };
  delete mergedEnv.AGENTCHAT_LAUNCH_MODEL;
  delete mergedEnv.AGENTCHAT_LAUNCH_EXTRA_ARGS;
  delete mergedEnv.AGENT_SCOPE_MEMORY_HIGH_MB;
  delete mergedEnv.AGENT_SCOPE_MEMORY_MAX_MB;
  delete mergedEnv.AGENT_SCOPE_MEMORY_SWAP_MAX_MB;
  try {
    execFileSync(agentchatBin, args, {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    throw new Error('expected command to fail');
  } catch (e) {
    return { stdout: e.stdout?.toString() || '', stderr: e.stderr?.toString() || '', status: e.status };
  }
}

function seedCodexSession(homeDir, workdir, sessionId, agentName) {
  const filePath = path.join(homeDir, '.codex', 'sessions', `session-${sessionId}.jsonl`);
  writeFileSync(filePath, [
    JSON.stringify({ payload: { cwd: workdir } }),
    JSON.stringify({ payload: { text: `Your name is ${agentName}.` } }),
    '',
  ].join('\n'));
}

function claudeProjectSegment(workdir) {
  return workdir.replace(/[^A-Za-z0-9-]/g, '-');
}

function seedClaudeSession(homeDir, workdir, sessionId, agentName) {
  const projectDir = path.join(homeDir, '.claude', 'projects', claudeProjectSegment(workdir));
  mkdirSync(projectDir, { recursive: true });
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(filePath, [
    JSON.stringify({
      cwd: workdir,
      sessionId,
      type: 'user',
      message: { role: 'user', content: `Your name is ${agentName}.` },
    }),
    '',
  ].join('\n'));
  return filePath;
}

function seedClaudeMetadataOnlySession(homeDir, workdir, sessionId) {
  const projectDir = path.join(homeDir, '.claude', 'projects', claudeProjectSegment(workdir));
  mkdirSync(projectDir, { recursive: true });
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(filePath, [
    JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId }),
    JSON.stringify({ type: 'last-prompt', sessionId }),
    '',
  ].join('\n'));
  return filePath;
}

afterEach(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
  cleanupDirs.clear();
});

describe('agentchat up --resume-id', () => {
  test('rejects --resume-id combined with --fresh before provisioning or launch', () => {
    const { agentchatBin, env } = setupSandbox();
    const result = runCliFail(agentchatBin, [
      'up',
      'newbie',
      '--resume-id',
      '11111111-2222-3333-4444-555555555555',
      '--fresh',
    ], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--resume-id cannot be combined with --fresh');
  });

  test('rejects explicit resume-id when the backend agent table already has the name', () => {
    const { agentchatBin, env } = setupSandbox();
    const result = runCliFail(agentchatBin, [
      'up',
      'taken',
      '--resume-id',
      '11111111-2222-3333-4444-555555555555',
    ], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("only allowed when 'taken' is absent from the backend agent table");
  });

  test('first-time codex launch writes explicit resume-id and resumes that session', () => {
    const { agentchatBin, env, runtimeDir, homeDir, workdir, tmuxLog } = setupSandbox();
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    seedCodexSession(homeDir, workdir, sessionId, 'newbie');

    const out = runCli(agentchatBin, [
      'up',
      'newbie',
      workdir,
      'codex',
      '--env', "TEST_LITERAL=x='$(false) value",
      '--resume-id',
      sessionId,
    ], env);

    const agentDir = path.join(runtimeDir, 'data', 'agents', 'newbie');
    expect(readFileSync(path.join(agentDir, 'resume-id'), 'utf-8').trim()).toBe(sessionId);
    expect(JSON.parse(readFileSync(path.join(agentDir, 'meta.json'), 'utf-8')).sessionId).toBe(sessionId);
    expect(existsSync(path.join(agentDir, 'tmp', 'launch-codex.sh'))).toBe(true);
    expect(readFileSync(path.join(agentDir, 'tmp', 'launch-codex.sh'), 'utf-8')).toContain(`exec codex resume ${sessionId}`);
    expect(readFileSync(tmuxLog, 'utf-8')).toContain('launch-codex.sh');
    expect(out).toContain(`Resuming codex session: ${sessionId}`);
    const value = execFileSync('bash', ['-c', 'source "$1"; printf %s "$TEST_LITERAL"', 'bash', path.join(agentDir, 'launch-env.sh')], { encoding: 'utf8' });
    expect(value).toBe("x='$(false) value");
    expect(out).not.toContain(value);
  });

  test('codex resume validation follows a CODEX_HOME whose sessions dir is a symlink', () => {
    const { agentchatBin, env, tmp, runtimeDir, homeDir, workdir } = setupSandbox();
    const sessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    seedCodexSession(homeDir, workdir, sessionId, 'linked');
    const agentCodexHome = path.join(tmp, 'codex-linked');
    mkdirSync(agentCodexHome, { recursive: true });
    symlinkSync(path.join(homeDir, '.codex', 'sessions'), path.join(agentCodexHome, 'sessions'));

    const out = runCli(agentchatBin, [
      'up',
      'linked',
      workdir,
      'codex',
      '--env', `CODEX_HOME=${agentCodexHome}`,
      '--resume-id',
      sessionId,
    ], env);

    const agentDir = path.join(runtimeDir, 'data', 'agents', 'linked');
    expect(readFileSync(path.join(agentDir, 'resume-id'), 'utf-8').trim()).toBe(sessionId);
    expect(out).toContain(`Resuming codex session: ${sessionId}`);
  });

  test('claude resume validation accepts sanitized project directory names', () => {
    const { agentchatBin, env, runtimeDir, homeDir, tmuxLog } = setupSandbox();
    const agentName = 'demo-agent';
    const sessionId = 'cccccccc-dddd-eeee-ffff-111111111111';
    const workdir = path.join(homeDir, '.agentchat', 'agents', 'agent_demo-agent', 'workdir');
    mkdirSync(path.join(runtimeDir, 'data', 'agents', agentName), { recursive: true });
    mkdirSync(workdir, { recursive: true });
    seedClaudeSession(homeDir, workdir, sessionId, agentName);
    writeFileSync(path.join(runtimeDir, 'data', 'agents', agentName, 'resume-id'), `${sessionId}\n`);
    writeFileSync(path.join(runtimeDir, 'data', 'agents', agentName, 'meta.json'), JSON.stringify({
      name: agentName,
      path: workdir,
      type: 'claude',
    }, null, 2));

    const out = runCli(agentchatBin, ['up', agentName], env);

    const launchScript = path.join(runtimeDir, 'data', 'agents', agentName, 'tmp', 'launch-claude.sh');
    expect(existsSync(launchScript)).toBe(true);
    expect(readFileSync(launchScript, 'utf-8')).toContain(`exec claude --resume ${sessionId}`);
    expect(readFileSync(tmuxLog, 'utf-8')).toContain('launch-claude.sh');
    expect(out).toContain(`Resuming claude session: ${sessionId}`);
  });

  test('claude resume rejects metadata-only project files without conversation turns', () => {
    const { agentchatBin, env, runtimeDir, homeDir } = setupSandbox();
    const agentName = 'empty-claude';
    const sessionId = 'dddddddd-eeee-ffff-1111-222222222222';
    const workdir = path.join(homeDir, '.agentchat', 'agents', 'agent_empty-claude', 'workdir');
    mkdirSync(path.join(runtimeDir, 'data', 'agents', agentName), { recursive: true });
    mkdirSync(workdir, { recursive: true });
    seedClaudeMetadataOnlySession(homeDir, workdir, sessionId);
    writeFileSync(path.join(runtimeDir, 'data', 'agents', agentName, 'resume-id'), `${sessionId}\n`);
    writeFileSync(path.join(runtimeDir, 'data', 'agents', agentName, 'meta.json'), JSON.stringify({
      name: agentName,
      path: workdir,
      type: 'claude',
    }, null, 2));

    const result = runCliFail(agentchatBin, ['up', agentName], env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`resume-id '${sessionId}' is not a valid local Claude session file`);
    expect(existsSync(path.join(runtimeDir, 'data', 'agents', agentName, 'tmp', 'launch-claude.sh'))).toBe(false);
  });

  test('former home-layout agent resumes in its recorded workdir without re-provisioning', () => {
    const { agentchatBin, env, runtimeDir, homeDir, tmuxLog } = setupSandbox();
    const agentName = 'former';
    const sessionId = 'eeeeeeee-ffff-1111-2222-333333333333';
    const agentHome = path.join(homeDir, '.agentchat', 'agents', 'agent_former');
    const stateDir = path.join(agentHome, 'state');
    const workdir = path.join(agentHome, 'workdir');
    const dataDir = path.join(runtimeDir, 'data', 'agents', agentName);
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(stateDir, 'resume-id'), `${sessionId}\n`);
    writeFileSync(path.join(stateDir, 'agent-token'), 'former-token\n');
    writeFileSync(path.join(agentHome, 'agent.json'), JSON.stringify({ name: agentName, id: 'agent_former', layoutVersion: 1 }));
    symlinkSync(path.join(stateDir, 'resume-id'), path.join(dataDir, 'resume-id'));
    writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify({
      name: agentName,
      type: 'codex',
      path: workdir,
      workdir,
      homeDir: agentHome,
      stateDir,
      agentModelVersion: '1.1',
      layoutVersion: 1,
      runtimeProfile: { primary: { framework: 'claude', model: 'profile-model', apiKey: 'secret' } },
    }, null, 2));
    seedCodexSession(homeDir, workdir, sessionId, agentName);
    const homeEntriesBefore = readdirSync(agentHome).sort();

    const out = runCli(agentchatBin, ['up', agentName], env);

    expect(out).toContain(`Resuming codex session: ${sessionId}`);
    expect(out).toContain(`launched in ${workdir}`);
    const launchScript = readFileSync(path.join(dataDir, 'tmp', 'launch-codex.sh'), 'utf-8');
    expect(launchScript).toContain(`exec codex resume ${sessionId}`);
    expect(launchScript).not.toContain('profile-model');
    const launchEnv = readFileSync(path.join(dataDir, 'launch-env.sh'), 'utf-8');
    expect(launchEnv).toContain(`export AGENTCHAT_AGENT_STATE_DIR=${stateDir}`);
    expect(launchEnv).not.toContain('ANTHROPIC_API_KEY');
    expect(readFileSync(tmuxLog, 'utf-8')).toContain('launch-codex.sh');
    expect(readdirSync(agentHome).sort()).toEqual(homeEntriesBefore);
    expect(readFileSync(path.join(stateDir, 'agent-token'), 'utf-8')).toBe('former-token\n');
  });
});
