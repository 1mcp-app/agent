"""Drive the built CLI in a real POSIX terminal, keeping passwords off argv."""
import json
import os
import pty
import select
import subprocess
import sys
import termios
import time

request = json.load(sys.stdin)
master, slave = pty.openpty()
child = subprocess.Popen(
    [request["node"], request["cli"], "admin", "reset-password", "--username", "operator",
     "--config-dir", request["configDir"]],
    stdin=slave, stdout=slave, stderr=slave,
)
os.close(slave)
output = b""
stage = 0
try:
    deadline = time.monotonic() + request.get("timeoutSeconds", 20)
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]:
            try:
                block = os.read(master, 16384)
            except OSError:
                break
            if not block:
                break
            output += block
        elif child.poll() is not None:
            break
        # Do not send any secret before the terminal driver has disabled echo.
        if termios.tcgetattr(master)[3] & termios.ECHO:
            continue
        if stage == 0 and b"New Admin password" in output:
            os.write(master, request["password"].encode() + b"\r")
            stage = 1
        elif stage == 1 and b"Confirm new Admin password" in output:
            value = b"\x03" if request.get("cancel") else request["confirmation"].encode() + b"\r"
            os.write(master, value)
            stage = 2
    try:
        code = child.wait(timeout=max(0.01, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=5)
        diagnostic = output.decode(errors="replace")
        for secret in (request.get("password"), request.get("confirmation")):
            if secret:
                diagnostic = diagnostic.replace(secret, "[REDACTED]")
        raise RuntimeError("Admin recovery CLI exceeded terminal deadline. Captured output: " + diagnostic) from None
    print(json.dumps({"exitCode": code, "output": output.decode(errors="replace"), "prompts": stage}))
finally:
    os.close(master)
    if child.poll() is None:
        child.kill()
        child.wait(timeout=5)
