"""Prepare a pinned HumanEval subset and grade only inside macOS Seatbelt."""

import ctypes
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

CHECKSUM = "b796127e635a67f93fb35c04f4cb03cf06f38c8072ee7cee8833d7bee06979ef"
IDS = (119, 145, 114, 156)
EXTRA_IDS = tuple(range(80, 86))
HOLDOUT_IDS = tuple(range(86, 89))
MAX_BYTES = 64 * 1024
MAX_RSS = 128 * 1024 * 1024
SANDBOX = "/usr/bin/sandbox-exec"

# Only this child compiles the candidate. The parent supplies no credentials,
# environment, workspace, inherited files, or writable regular file descriptors.
PROFILE = """
(version 1)
(deny default)
(allow process-exec (literal (param "PYTHON")))
(allow file-read-metadata file-test-existence (path-ancestors (param "PYTHON")))
(allow file-read* (literal "/dev/urandom"))
(allow file-read* file-test-existence file-map-executable
  (literal "/") (literal (param "PYTHON")) (literal (param "FRAMEWORK"))
  (subpath (param "STDLIB")) (subpath "/usr/lib")
  (subpath "/System/Library/Frameworks") (subpath "/System/Library/PrivateFrameworks")
  (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld"))
(allow sysctl-read)
"""

CHILD = """
import json, os, resource, sys
resource.setrlimit(resource.RLIMIT_CPU, (2, 2))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
status = os.dup(1)
os.dup2(2, 1)
test, entry, code = json.load(sys.stdin)
tests, solution = {}, {"__name__": "solution"}
exec(compile(test, "tests.py", "exec"), tests)
os.write(status, b"R")
try:
    exec(compile(code, "solution.py", "exec"), solution)
    tests["check"](solution[entry])
except BaseException:
    os._exit(1)
os.write(status, b"P")
os._exit(0)
"""


def load(path, selected=IDS):
    data = Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != CHECKSUM:
        raise ValueError("HumanEval archive checksum mismatch")
    rows = [json.loads(line) for line in gzip.decompress(data).splitlines()]
    index = {row["task_id"]: row for row in rows}
    return {f"he-{n}": index[f"HumanEval/{n}"] for n in selected}


def prepare(tasks):
    return [{
        "id": task_id,
        "domain": "coding",
        "prompt": (
            "Implement the Python function specified in solution.py. Keep its name "
            "and signature, use only the standard library and modify only solution.py."
        ),
        "files": {"solution.py": row["prompt"]},
        "output": "solution.py",
    } for task_id, row in tasks.items()]


def sandbox_command():
    if sys.platform != "darwin" or not os.access(SANDBOX, os.X_OK):
        raise RuntimeError("macOS sandbox-exec required")
    prefix = Path(sys.base_prefix).resolve()
    # The framework's bin/python3 is a launcher that would need process-fork.
    python = prefix / "Resources/Python.app/Contents/MacOS/Python"
    framework = prefix / prefix.parent.parent.stem
    if not python.is_file():
        python = Path(sys.executable).resolve()
        framework = python
    stdlib = Path(os.__file__).resolve().parent
    return [
        SANDBOX, "-D", f"PYTHON={python}", "-D", f"FRAMEWORK={framework}",
        "-D", f"STDLIB={stdlib}", "-p", PROFILE, str(python), "-I", "-S", "-B", "-c", CHILD,
    ]


def run_checked(payload):
    command = sandbox_command()
    import resource

    # macOS does not reliably enforce RLIMIT_AS. Check resident bytes from the
    # supervising process using <sys/proc_info.h> PROC_PIDTASKINFO, then peak RSS.
    pidinfo = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
    info = (ctypes.c_uint64 * 12)()
    reader, writer = os.pipe()
    with os.fdopen(reader, "rb", buffering=0) as status, os.fdopen(writer, "wb") as out:
        with subprocess.Popen(command, cwd="/", env={}, stdin=subprocess.PIPE,
                              stdout=out, stderr=subprocess.DEVNULL) as child:
            out.close()
            deadline = time.monotonic() + 4
            # A short communicate(timeout=...) can time out while writing a
            # large input. On some Python versions communicate(None) never
            # resumes that partial write. Pump the pipe without blocking so
            # neither a slow consumer nor a full pipe suspends supervision.
            try:
                descriptor = child.stdin.fileno()
                os.set_blocking(descriptor, False)
                remaining = memoryview(payload)
                while True:
                    if not child.stdin.closed:
                        try:
                            sent = os.write(descriptor, remaining)
                            remaining = remaining[sent:]
                            if not remaining:
                                child.stdin.close()
                        except BlockingIOError:
                            pass
                        except BrokenPipeError:
                            child.stdin.close()
                    try:
                        child.wait(timeout=0.005)
                        break
                    except subprocess.TimeoutExpired:
                        pass
                    if time.monotonic() >= deadline:
                        child.kill()
                        return 1
                    if pidinfo(child.pid, 4, 0, info, ctypes.sizeof(info)) != ctypes.sizeof(info):
                        # A terminating process can disappear from proc_pidinfo
                        # just before it is waitable.
                        try:
                            child.wait(timeout=0.025)
                        except subprocess.TimeoutExpired:
                            raise RuntimeError("cannot monitor sandbox memory")
                        break
                    if info[1] > MAX_RSS:
                        child.kill()
                        return 1
            finally:
                if child.poll() is None:
                    child.kill()
        marker = status.read(3)
    if not marker.startswith(b"R"):
        raise RuntimeError("sandbox or Python startup failed")
    if resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss > MAX_RSS:
        return 1
    return 0 if child.returncode == 0 and marker == b"RP" else 1


def main(args):
    selections = {"prepare": IDS, "prepare-extra": EXTRA_IDS, "prepare-holdout": HOLDOUT_IDS}
    if len(args) == 2 and args[0] in selections:
        print(json.dumps(prepare(load(args[1], selections[args[0]]))))
        return 0
    if len(args) != 3 or args[0] != "check":
        raise ValueError("usage: humaneval.py prepare ARCHIVE | check ARCHIVE he-N")
    row = load(args[1], IDS + EXTRA_IDS + HOLDOUT_IDS)[args[2]]
    code = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(code) > MAX_BYTES:
        return 1
    try:
        source = code.decode("utf-8")
    except UnicodeDecodeError:
        return 1
    return run_checked(json.dumps([row["test"], row["entry_point"], source]).encode())


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, RuntimeError, KeyError, AttributeError) as exc:
        print(f"HumanEval unavailable: {exc}", file=sys.stderr)
        sys.exit(2)
