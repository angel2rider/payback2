"""Enforce a wall-clock limit from OUTSIDE the child.

`timeout` on this host accepts the duration and then never fires (measured:
`timeout -s KILL 3 sleep 20` returned rc=137 after 903 s). An in-process timer is
no better, because a spinning guest blocks the event loop that would run it. So the
only reliable watchdog runs in a separate process and kills the child's whole
process group, which takes chromium with it.
"""
import os, signal, subprocess, sys
limit = int(os.environ.get("LIMIT", "300"))
p = subprocess.Popen(sys.argv[1:], start_new_session=True)
try:
    rc = p.wait(timeout=limit)
except subprocess.TimeoutExpired:
    try: os.killpg(os.getpgid(p.pid), signal.SIGKILL)
    except Exception: p.kill()
    print(f"[guard] killed after {limit}s", file=sys.stderr)
    rc = 137
sys.exit(rc)
