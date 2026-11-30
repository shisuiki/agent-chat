# Agent Chat Operations Runbook

Use `agentchat` on the host that owns the agent or relay.

## 1) Remote Service Lifecycle

These commands target the remote relay service on the current host:
- `agent-chat-push-relay`

They do not stop local agent tmux sessions.

### Update and keep relay paused (maintenance mode)
```bash
agentchat update --pause-services
```

Expected:
- code is updated/reinstalled
- relay stays paused
- backend is reported offline

### Resume relay
```bash
agentchat update --resume-services
```

### Check remote relay service status
```bash
agentchat update --service-status
```

## 1.1) Stable Branch Auto Deploy (Live)

This watcher runs on the local host and polls `origin/stable` every 30s from the live deploy checkout:
- `/path/to/agent-chat`

The live deploy checkout is disposable. Do not use it for local edits, scratch files, or manual debugging changes that need to survive deployment. The watcher can discard both tracked and untracked changes in that checkout.

Before merging or pushing a deploy candidate, run the non-destructive CD preflight from the candidate checkout:
```bash
npm run verify:cd-preflight
```

For an explicit stable-branch candidate checkout:
```bash
npm run verify:cd-preflight -- --branch stable
```

When a new commit appears, it will:
1. fetch `origin/stable`
2. compare the current `HEAD` with `origin/stable`
3. if the deploy checkout is dirty, log the first dirty paths and clean it with `git reset --hard HEAD` plus `git clean -fd`
4. reset the deploy checkout to `origin/stable` with `git reset --hard origin/stable`
5. run `npm install --production` only if `package.json` or `package-lock.json` changed
6. restart `agent-chat-v2` first and wait for `/api/agents` health
7. restart the remaining services from `AGENTCHAT_DEPLOY_SERVICES` (defaults: `agent-chat`, `agent-chat-v2`, `bridge-matrix`)
8. verify all listed services are active

Install/update the service:
```bash
sudo cp /path/to/agent-chat/agent-chat-stable-autodeploy.service /etc/systemd/system/agent-chat-stable-autodeploy.service
sudo systemctl daemon-reload
sudo systemctl enable --now agent-chat-stable-autodeploy
```

Check status/logs:
```bash
systemctl status agent-chat-stable-autodeploy --no-pager
tail -f /path/to/agent-chat/logs/stable-autodeploy.out.log
```

After deployment, verify the loaded remote relay version when the deployed commit is expected to reach remote hosts:
```bash
agentchat verify-remote --samples 2 --interval 16 --expect-version <short-sha>
```

## 2) Verify Backend State

### Server state
```bash
curl -s http://127.0.0.1:8090/api/servers | jq '.[] | {id, online, lastSeen, agentCount, sourceIp}'
```

Fleet version inventory:
```bash
agentchat cli fleet --expect-version <short-sha>
agentchat cli fleet --expect-version <short-sha> --json
curl -s 'http://127.0.0.1:8090/api/servers/fleet?expectVersion=<short-sha>' | jq
```

### Put a noisy remote server into maintenance (force offline + mute heartbeat flaps)
```bash
curl -s -X POST http://127.0.0.1:8090/api/servers/<server_id>/maintenance \
  -H 'Content-Type: application/json' \
  -d '{"enabled":true}' | jq
```

Resume normal heartbeat handling:
```bash
curl -s -X POST http://127.0.0.1:8090/api/servers/<server_id>/maintenance \
  -H 'Content-Type: application/json' \
  -d '{"enabled":false}' | jq
```

### Single agent state
```bash
curl -s http://127.0.0.1:8090/api/agents/<agent_name> | jq '{name, online, server, offlineReason, lastSeen, serverOnline}'
```

## 3) Known macOS Legacy Label Issue

Legacy launchd label:
- `com.agentchat.push-relay`

Current label:
- `agent-chat-push-relay`

If pause still shows backend online, check both:
```bash
launchctl list | rg "agent-chat-push-relay|com.agentchat.push-relay"
pgrep -af "push-relay\\.js|agent-chat-push-relay|com\\.agentchat\\.push-relay"
```

## 4) Offline Delivery Semantics

When a target agent is offline:
- The backend stores the direct message and returns a `target_offline` warning with `queued: true`.
- The recipient can read it from the inbox after reconnecting.

You can still issue commands, but do not expect immediate reply until relay resumes.

## 5) Inbox Time Fields

`check_inbox()` already includes per-message time fields:
- `ts`: epoch ms
- `at`: ISO timestamp
- `time`: relative string

When an agent comes back online, the catch-up notification now includes:
- offline window (`oldest -> latest`)
- replay list entries with per-message ISO timestamp

## 6) Shutdown Audit Checklist

### Remote relay pause/resume

After pausing the remote relay, verify all three:
1. relay service stopped (`agentchat update --service-status`)
2. no relay process (`pgrep -af "push-relay\\.js"`)
3. backend server row offline (`/api/servers` shows `online=false` for that remote host)

If any of the three fails, treat relay shutdown as incomplete.

### Host-local agent shutdown

Run `agentchat down <agent>` on the agent's host. For tmux agents, check the session has closed and inspect the archived pane output or resume hint. For Codex app-server agents, the command checks the control socket, refuses a busy turn and prints the saved thread ID on shutdown. Use `agentchat ls` and the backend agent detail to verify the resulting offline state.

### Codex host recovery and per-agent environment

On Linux, `agentchat up` enables and starts one systemd user service per app-server host.
With linger enabled, the user manager starts it at boot and restarts failed hosts after 5 seconds,
up to six starts per two minutes. The host resumes its saved thread. Backend restarts leave
ongoing turns in the host's own cgroup. Use `agentchat ls` to see the unit name and state.
An accepted `agentchat down` disables the unit and stops its cgroup, including during a restart.

Check linger with `loginctl show-user "$(id -un)" -p Linger`. Without linger or a reachable user
bus, a new Linux host starts detached with a warning. To enable boot recovery, run
`loginctl enable-linger "$(id -un)"`, verify `systemctl --user show` succeeds, then stop and
start the agent. Use the same down/up sequence to migrate an existing detached host after its
current turn finishes. macOS runs hosts detached. The unit reads the agent's launch environment from
`host.env` in its private state directory (mode 0600).

For an agent with a separate login and a local HTTP/SOCKS proxy, stop the agent, then run
the following in Bash. Supply its existing working directory and resume ID as usual.

```bash
proxy_args=()
for key in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; do
  proxy_args+=(--env "$key=http://127.0.0.1:7890")
done
for key in ALL_PROXY all_proxy; do
  proxy_args+=(--env "$key=socks5://127.0.0.1:7890")
done
agentchat up budget --transport app-server --env CODEX_HOME="$HOME/.codex-budget" "${proxy_args[@]}"
agentchat ls --all
```

The launch environment is saved in the agent's private `meta.json`. Repeating a key replaces its
value. Rollout lookup and project trust use that agent's `CODEX_HOME`. Set the same `CODEX_HOME`
in your terminal before using a printed `codex resume` command.

## 7) Debt Hygiene Commands

### Full one-shot audit
```bash
agentchat audit
```

Checks include:
- root/remote mirror consistency
- shell/js syntax
- dependency security gate (`npm run audit:deps`)
- maintenance dry-run preview

### Rotate logs + prune stale tmp data
```bash
agentchat maintain
```

Preview mode:
```bash
agentchat maintain --dry-run
```

### Sync skill links (~/.codex + ~/.claude)
```bash
agentchat sync-skills
```

Check only:
```bash
agentchat sync-skills --check
```

### Prune stale offline agent records
```bash
agentchat prune-agents --older-than-days 7
agentchat prune-agents --older-than-days 7 --apply
```
