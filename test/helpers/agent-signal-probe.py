"""Send one terminal interrupt or a signal directed only at the isolated launcher."""
import os
import pty
import signal
import subprocess
import sys
import fcntl
import termios

node, mode, wrapper, agent = sys.argv[1:]
env = {"PATH": os.environ["PATH"]}
args = [node, "--import", "tsx", "--input-type=module", "-e", wrapper, agent]
if mode in ("pipe", "background"):
    # Inherited terminal descriptors do not make this detached session its foreground group.
    master, slave = pty.openpty()
    with subprocess.Popen(args, stdin=slave if mode == "background" else subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, stdout=subprocess.PIPE, start_new_session=True, env=env) as child:
        assert child.stdout.readline().strip() == b"READY"
        child.send_signal(signal.SIGINT)
        print(child.communicate(timeout=8)[0].decode(), end="")
        sys.exit(child.returncode)

fd, slave = pty.openpty()
os.setsid()
fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
# Emulate a shell assigning the job to the foreground even when every standard stream is redirected.
with subprocess.Popen(args, stdin=subprocess.DEVNULL if mode == "redirected" else slave,
                      stdout=subprocess.PIPE if mode == "redirected" else slave, stderr=subprocess.STDOUT,
                      preexec_fn=lambda: os.setpgid(0, 0), env=env) as child:
    os.tcsetpgrp(slave, child.pid)
    terminal = child.stdout or os.fdopen(fd, "rb", buffering=0, closefd=False)
    try:
        assert terminal.readline().strip() == b"READY"
        # Deliver to the foreground child before the launcher can forward, so
        # the kernel cannot coalesce the original and duplicate into one.
        child.send_signal(signal.SIGSTOP)
        os.waitpid(child.pid, os.WUNTRACED)
        os.write(fd, b"\x03")
        first = terminal.readline()
        assert b"INT" in first, first
        print(first.decode(), end="")
        child.send_signal(signal.SIGCONT)
        for line in terminal:
            print(line.decode(), end="")
            if b"DONE" in line:
                break
    finally:
        child.send_signal(signal.SIGCONT)
        signal.signal(signal.SIGTTOU, signal.SIG_IGN)
        os.tcsetpgrp(slave, os.getpgrp())
    sys.exit(child.wait(timeout=8))
