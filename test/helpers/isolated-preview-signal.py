"""Exercise an isolated preview supervisor with a real controlling terminal."""
import os
import pty
import signal
import sys

mode, node, *args = sys.argv[1:]
parent, master = pty.fork()
if parent == 0:
    os.execve(node, [node, *args], {})
server = None
try:
    terminal = os.fdopen(master, "rb", buffering=0, closefd=False)
    ready = terminal.readline().split()
    assert ready[0] == b"READY", ready
    server = int(ready[1])
    # Delay child handling until the parent has sent its shutdown so both deliveries would be visible.
    os.kill(server, signal.SIGSTOP)
    if mode == "terminal":
        os.write(master, b"\x03")
    else:
        os.kill(parent, signal.SIGTERM)
    line = terminal.readline()
    assert b"STOPPING" in line, line
finally:
    if server is not None:
        try:
            os.kill(server, signal.SIGCONT)
        except ProcessLookupError:
            pass
    _, status = os.waitpid(parent, 0)
    os.close(master)
sys.exit(os.waitstatus_to_exitcode(status))
