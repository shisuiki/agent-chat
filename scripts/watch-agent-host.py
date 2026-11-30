#!/usr/bin/env python3
"""Restart Linux Codex hosts selected by agentchat up and the boot service."""
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

HOST_SCRIPT = Path(__file__).resolve().with_name("agent-host.js")


def desired_config(agent_dir):
    intent = agent_dir / "host-autostart"
    if intent.exists():
        config = intent.read_text().strip()
        return Path(config) if config else None

    # Before supervision existed, up/down recorded their times in meta.json.
    meta = json.loads((agent_dir / "meta.json").read_text())
    if meta.get("transport") != "app-server":
        return None
    if meta.get("lastDown") and (not meta.get("lastUp") or
            datetime.fromisoformat(meta["lastDown"]) >= datetime.fromisoformat(meta["lastUp"])):
        return None
    homes = Path(os.environ.get("AGENTCHAT_HOMEDIR") or Path.home() / ".agentchat")
    state = meta.get("stateDir") or homes / "agents" / ("agent_" + agent_dir.name) / "state"
    return Path(state) / "host.json"


def live_worker(pid_file, config):
    try:
        pid = int(pid_file.read_text())
        argv = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        return pid if os.fsencode(config) in argv and any(a.endswith(b"/agent-host.js") for a in argv) else None
    except (OSError, ValueError):
        return None


def launch_settings(agent_dir, config):
    meta = json.loads((agent_dir / "meta.json").read_text())
    settings = json.loads(config.read_text())
    node = settings.get("nodeCommand") or shutil.which("node") or "node"
    search_path = os.pathsep.join((str(Path(node).parent), str(Path.home() / ".local/bin"), os.environ["PATH"]))
    env = {**os.environ, "PATH": search_path, **meta.get("env", {})}
    return [node, str(HOST_SCRIPT), "--config", str(config)], env


def supervise(agent_dir):
    with (agent_dir / "host-watch.lock").open("a") as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        delay = 1
        while agent_dir.is_dir():
            # Serialize checking intent and publishing the PID with up/down.
            with (agent_dir / "host-control.lock").open("a") as control:
                fcntl.flock(control, fcntl.LOCK_EX)
                config = desired_config(agent_dir)
                if not config:
                    # Let the next up take over before releasing the control lock.
                    fcntl.flock(lease, fcntl.LOCK_UN)
                    return
                generation = config.stat().st_mtime_ns
                state = config.parent
                pid_file = state / "host.pid"
                existing = live_worker(pid_file, config)
                worker = None
                if not existing:
                    with (state / "host.log").open("a") as log:
                        try:
                            argv, env = launch_settings(agent_dir, config)
                            worker = subprocess.Popen(argv + ["--recover"], stdout=log, stderr=log,
                                                      env=env, start_new_session=True)
                        except (OSError, ValueError) as error:
                            print(f"[host-watch] launch failed ({type(error).__name__})", file=log)
                    if worker:
                        pid_file.write_text(f"{worker.pid}\n")
            if existing:
                # Adopt a detached host left by an earlier release or watcher.
                while live_worker(pid_file, config) == existing:
                    time.sleep(0.5)
                continue
            started = time.monotonic()
            code = "launch failed"
            if worker:
                code = worker.wait()
                # A killed host may have left its app-server in its own group.
                try:
                    os.killpg(worker.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if time.monotonic() - started >= 60:
                delay = 1
            with (state / "host.log").open("a") as log:
                print(f"[host-watch] host exited ({code}), retry in {delay}s if enabled", file=log)
            for _ in range(delay):
                if desired_config(agent_dir) != config or config.stat().st_mtime_ns != generation:
                    break
                time.sleep(1)
            delay = min(30, delay * 2)


def restore_hosts(root):
    for meta in sorted(root.glob("*/meta.json")):
        try:
            config = desired_config(meta.parent)
            if config and config.is_file():
                with (config.parent / "host.log").open("a") as log:
                    subprocess.Popen([sys.executable, __file__, "watch", meta.parent],
                                     stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        except (OSError, ValueError, TypeError) as error:
            print(f"[host-watch] {meta.parent.name}: {error}", file=sys.stderr)


if __name__ == "__main__":
    mode, directory = sys.argv[1:3]
    if mode == "boot":
        restore_hosts(Path(directory))
    elif mode == "exec":
        agent_dir = Path(directory)
        argv, env = launch_settings(agent_dir, Path(sys.argv[3]))
        os.execve(argv[0], argv, env)
    elif mode == "watch":
        supervise(Path(directory))
    else:
        sys.exit("expected boot, exec or watch")
