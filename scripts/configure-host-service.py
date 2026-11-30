"""Install a user unit template and bind one instance to its private host state."""
import json
import os
from pathlib import Path
import sys
import tempfile


def write_private(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        try:
            handle.write(data)
            handle.flush()
            os.replace(handle.name, path)
        finally:
            Path(handle.name).unlink(missing_ok=True)


def link(target, path):
    if path.is_symlink() and path.readlink() == target:
        return
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged = Path(tmp) / "link"
        staged.symlink_to(target)
        os.replace(staged, path)


def quoted_value(value):
    # systemd EnvironmentFile double quotes preserve whitespace, including newlines.
    for char in ('\\', '"', '$', '`'):
        value = value.replace(char, '\\' + char)
    return '"' + value + '"'


def configure(instance, meta_file, state_dir):
    scripts = Path(__file__).absolute().parent
    state = Path(state_dir).absolute()
    config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    instances = config_home / "agentchat" / "hosts"
    units = config_home / "systemd" / "user"
    instances.mkdir(mode=0o700, parents=True, exist_ok=True)
    units.mkdir(parents=True, exist_ok=True)
    registered = instances / instance
    if (registered / "host.unit").exists() and registered.resolve() != state.resolve():
        sys.exit(f"Host instance {instance} already belongs to {registered.resolve()}")

    node = Path(json.loads((state / "host.json").read_text())["nodeCommand"])
    env = {key: value for key, value in os.environ.items()
           if key == "API_TOKEN" or key.startswith("AGENT_HOST_")}
    env["PATH"] = os.pathsep.join((str(node.parent), str(Path.home() / ".local/bin"), os.environ["PATH"]))
    env.update(json.loads(Path(meta_file).read_text()).get("env", {}))
    content = "".join(f"{key}={quoted_value(value)}\n" for key, value in env.items())
    write_private(state / "host.env", content.encode("utf-8"))
    link(node, state / "node")
    link(scripts / "agent-host.js", state / "agent-host.js")
    link(state, registered)
    template = "agentchat-host@.service"
    write_private(units / template, (scripts / template).read_bytes())


if __name__ == "__main__":
    configure(*sys.argv[1:])
