"""Send one terminal interrupt or a signal directed only at the isolated launcher."""
import os
import pty
import signal
import subprocess
import sys
import fcntl
import termios
import tempfile
from pathlib import Path

node, mode, wrapper, agent = sys.argv[1:]


def probe(args, env):
    if mode in ("exit", "missing"):
        completed = subprocess.run(args, env=env, capture_output=True, timeout=8)
        print(completed.stdout.decode(), end="")
        print(completed.stderr.decode(), end="", file=sys.stderr)
        return 128 - completed.returncode if completed.returncode < 0 else completed.returncode
    if mode in ("pipe", "background"):
        # Inherited terminal descriptors do not create a controlling terminal.
        master, slave = pty.openpty()
        with subprocess.Popen(args, stdin=slave if mode == "background" else subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, stdout=subprocess.PIPE, start_new_session=True, env=env) as child:
            assert child.stdout.readline().strip() == b"READY"
            child.send_signal(signal.SIGINT)
            print(child.communicate(timeout=8)[0].decode(), end="")
            return child.returncode

    fd, slave = pty.openpty()
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    redirected = mode in ("redirected", "directed")
    with subprocess.Popen(args, stdin=subprocess.DEVNULL if redirected else slave,
                          stdout=subprocess.PIPE if redirected else slave, stderr=subprocess.STDOUT,
                          preexec_fn=lambda: os.setpgid(0, 0), env=env) as child:
        os.tcsetpgrp(slave, child.pid)
        terminal = child.stdout or os.fdopen(fd, "rb", buffering=0, closefd=False)
        try:
            assert terminal.readline().strip() == b"READY"
            if mode == "directed":
                child.send_signal(signal.SIGINT)
            else:
                child.send_signal(signal.SIGSTOP)
                os.waitpid(child.pid, os.WUNTRACED)
                os.write(fd, b"\x03")
                child.send_signal(signal.SIGCONT)
            for line in terminal:
                print(line.decode(), end="")
                if b"DONE" in line:
                    break
        finally:
            if child.poll() is None:
                child.send_signal(signal.SIGCONT)
            signal.signal(signal.SIGTTOU, signal.SIG_IGN)
            os.tcsetpgrp(slave, os.getpgrp())
        return child.wait(timeout=8)


with tempfile.TemporaryDirectory(prefix="compactgate-agent-") as fixture:
    if mode != "missing":
        for name in ("codex", "claude"):
            executable = Path(fixture, name)
            executable.write_text("#!/usr/bin/env node\n" + agent)
            executable.chmod(0o700)
    env = {"PATH": os.pathsep.join([fixture, str(Path(node).parent), os.environ["PATH"]])}
    if mode == "missing":
        env["PATH"] = fixture
    args = [node, "--import", "tsx", "--input-type=module", "-e", wrapper]
    sys.exit(probe(args, env))
