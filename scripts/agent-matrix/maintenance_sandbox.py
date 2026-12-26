"""Offline macOS supervisor for selected public regression test identifiers."""
import ctypes
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from humaneval import PROFILE, sandbox_command

PERMISSIONS = """
(allow file-read-metadata file-test-existence (path-ancestors (param "REPO")) (path-ancestors (param "LIB")) (path-ancestors (param "SCRATCH")))
(allow file-read* file-test-existence (subpath (param "REPO")) (subpath (param "LIB")))
(allow file-map-executable (subpath (param "LIB")))
(allow file-read* file-write* file-test-existence (subpath (param "SCRATCH")))
(allow file-write* (literal "/dev/null"))
(allow file-read-metadata file-test-existence (path-ancestors "/usr/share/zoneinfo") (path-ancestors "/private/var/db/timezone/zoneinfo") (literal "/var") (literal "/etc") (subpath "/usr/share/zoneinfo") (subpath "/private/var/db/timezone"))
(allow file-read* file-test-existence (subpath "/usr/share/zoneinfo") (literal "/dev/null") (literal "/etc/localtime") (subpath "/var/db/timezone") (subpath "/private/var/db/timezone"))
"""

PROGRAM = Path(__file__).with_name("maintenance_child.py").read_text()
MAX_RSS = 512 * 1024 * 1024


def run(repo, packages, kind, names, count=None, digest=None):
    # No inherited env, project write access, external executables or network.
    # The interpreter imports only its runtime, the pinned dependencies, and
    # the copy under test. Bound memory and time from the parent process.
    base = sandbox_command()
    pos = base.index("-p")
    if base[pos + 1] != PROFILE:
        raise RuntimeError("Unexpected isolation settings")
    payload = json.dumps([str(packages), kind, names, count, digest]).encode()
    if not names or len(payload) > 65536 or kind not in {"flask", "django", "pytest"}:
        raise ValueError("Invalid test selection")
    info = (ctypes.c_uint64 * 12)()
    pidinfo = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
    with tempfile.TemporaryDirectory(prefix="wb-mt-temp-", dir="/private/tmp") as tmp:
        scratch = Path(tmp).resolve(strict=True)
        cmd = base[:pos] + ["-D", f"REPO={repo}", "-D", f"LIB={packages}", "-D", f"SCRATCH={scratch}",
                            "-p", PROFILE + PERMISSIONS] + base[pos + 2:-1] + [PROGRAM]
        env = {"HOME": str(scratch), "TMPDIR": str(scratch), "LANG": "en_US.UTF-8",
               "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "TZ": "UTC"}
        with subprocess.Popen(cmd, cwd=repo, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as child:
            deadline = time.monotonic() + 35
            pipe = child.stdin.fileno()
            os.set_blocking(pipe, False)
            remaining = memoryview(payload)
            try:
                while child.poll() is None:
                    if not child.stdin.closed:
                        try:
                            remaining = remaining[os.write(pipe, remaining):]
                            if not remaining:
                                child.stdin.close()
                        except BlockingIOError:
                            pass
                        except BrokenPipeError:
                            child.stdin.close()
                    try:
                        child.wait(timeout=0.02)
                        break
                    except subprocess.TimeoutExpired:
                        pass
                    if pidinfo(child.pid, 4, 0, info, ctypes.sizeof(info)) != ctypes.sizeof(info):
                        child.wait(timeout=0.1)
                        break
                    if info[1] > MAX_RSS or time.monotonic() >= deadline:
                        child.kill()
                        break
            finally:
                if child.poll() is None:
                    child.kill()
                child.wait()
            marker = child.stdout.read(3)
    if not marker.startswith(b"R"):
        raise RuntimeError("Isolated interpreter failed to start")
    return child.returncode == 0 and marker == b"RP"
