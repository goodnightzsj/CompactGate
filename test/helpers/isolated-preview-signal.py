"""Exercise an isolated preview supervisor with a real controlling terminal."""
import os
import pty
import re
import select
import signal
import socket
import sys
import time

mode, launcher, node, npm_cli, directory = sys.argv[1:]
parent, master = pty.fork()
if parent == 0:
    os.chdir(directory)
    env = {"PATH": os.path.dirname(node) + ":/usr/bin:/bin",
           "npm_config_userconfig": directory + "/user.npmrc",
           "npm_config_globalconfig": directory + "/global.npmrc",
           "npm_config_cache": directory + "/cache", "npm_config_update_notifier": "false"}
    args = [npm_cli, "run", "preview"] if launcher == "npm" else ["supervisor.mjs"]
    os.execve(node, [node, *args], env)
server, owner, port, status = None, None, None, None
transcript = b""


def read_until(pattern, timeout=3):
    global transcript
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        match = re.search(pattern, transcript)
        if match:
            return match
        if select.select([master], [], [], 0.02)[0]:
            try:
                transcript += os.read(master, 65536)
            except OSError:
                break
    raise AssertionError(transcript)


try:
    ready = read_until(rb"READY (\d+) (\d+) (\d+)")
    server, owner, port = map(int, ready.groups())
    # Keep shutdown pending while the terminal and npm deliver their separate signals.
    os.kill(server, signal.SIGSTOP)
    if mode == "ordered":
        os.kill(parent, signal.SIGSTOP)
        os.write(master, b"\x03")
        read_until(b"STOPPING")
        os.kill(parent, signal.SIGCONT)
    elif mode == "terminal":
        os.write(master, b"\x03")
    else:
        os.kill(parent, signal.SIGTERM)
    read_until(b"STOPPING")
    # A further interrupt must not kill the owner before child cleanup completes.
    os.kill(owner, signal.SIGTERM)
    time.sleep(0.1)
    os.kill(server, signal.SIGCONT)
    read_until(b"STOPPED")
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        finished, result = os.waitpid(parent, os.WNOHANG)
        if finished:
            status = result
            break
        if select.select([master], [], [], 0.02)[0]:
            try:
                transcript += os.read(master, 65536)
            except OSError:
                pass
    assert status is not None, transcript
    assert os.waitstatus_to_exitcode(status) == 0, transcript
    with socket.socket() as probe:
        probe.settimeout(0.2)
        assert probe.connect_ex(("127.0.0.1", port)) != 0, transcript
    try:
        os.kill(server, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError("Preview child survived shutdown")
finally:
    for pid in [server, owner, parent if status is None else None]:
        if pid is None:
            continue
        try:
            os.kill(pid, signal.SIGCONT)
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if status is None:
        os.waitpid(parent, 0)
    os.close(master)
