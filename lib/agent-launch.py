"""Handle per-agent launch metadata shared by the local and remote CLIs."""
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile


def valid_environment(values):
    if not isinstance(values, dict) or any(
        not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", key) or
        not isinstance(value, str) or "\0" in value
        for key, value in values.items()
    ):
        sys.exit("Invalid environment in agent metadata")
    return values


def main(mode, meta_file, *argv):
    path = Path(meta_file)
    meta = json.loads(path.read_text()) if path.exists() else {}
    env = valid_environment(meta.get("env", {}))
    if mode == "environment":
        for entry in sys.stdin.buffer.read().split(b"\0"):
            if entry:
                key, value = os.fsdecode(entry).split("=", 1)
                env[key] = value
        print(json.dumps(valid_environment(env)))
    elif mode == "exec-host":
        os.execve(argv[0], argv, {**os.environ, **env})
    elif mode == "shell":
        for key, value in env.items():
            print(f"export {key}={shlex.quote(value)}")
    elif mode == "save":
        e = os.environ
        meta.setdefault("createdAt", e["NOW"])
        meta.update(name=e["NAME"], path=e["AGENT_PATH"], type=e["TYPE"], model=e["MODEL"],
                    extraArgs=e["EXTRA_ARGS"], sessionId=e["SESSION_ID"], lastUp=e["NOW"],
                    scopeEnabled=e["AGENT_SCOPE_ENABLE"] == "1", scopeUnit=e["SCOPE_UNIT_META"],
                    scopeMemoryHighMB=int(e["AGENT_SCOPE_MEMORY_HIGH_MB"]),
                    scopeMemoryMaxMB=int(e["AGENT_SCOPE_MEMORY_MAX_MB"]),
                    scopeMemorySwapMaxMB=int(e["AGENT_SCOPE_MEMORY_SWAP_MAX_MB"]),
                    env=valid_environment(json.loads(e["AGENT_ENV_JSON"])))
        if e.get("LAUNCH_TRANSPORT"):
            meta["transport"] = e["LAUNCH_TRANSPORT"]
        if e.get("LAUNCH_TRANSPORT") == "app-server":
            meta["stateDir"] = e["LAUNCH_STATE_DIR"]
        with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as handle:
            try:
                json.dump(meta, handle, indent=2)
                handle.write("\n")
                handle.flush()
                os.replace(handle.name, path)
            finally:
                Path(handle.name).unlink(missing_ok=True)
    else:
        sys.exit("unknown launch metadata operation")


if __name__ == "__main__":
    main(*sys.argv[1:])
