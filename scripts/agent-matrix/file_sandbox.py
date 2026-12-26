"""Run file-oriented unit tests under a dedicated macOS Seatbelt profile."""
import ctypes
import json
import os
from pathlib import Path
import resource
import subprocess
import tempfile
import time

from humaneval import MAX_RSS, PROFILE, sandbox_command

# Nothing from the caller's workspace or home is mounted in the child.
# I/O is needed for the test data, only beneath this test's empty directory.
IO = """
(allow file-read-metadata file-test-existence (path-ancestors (param "WORK")))
(allow file-read* file-write* file-test-existence (subpath (param "WORK")))
(allow file-read* (literal "/dev/null") (literal "/etc/localtime") (subpath "/var/db/timezone"))
"""
RUN = r"""
import json, os, resource, sys, tempfile, unittest
for kind, limit in [(resource.RLIMIT_CPU, 2), (resource.RLIMIT_CORE, 0),
                    (resource.RLIMIT_FSIZE, 512 * 1024), (resource.RLIMIT_NOFILE, 64)]:
    resource.setrlimit(kind, (limit, limit))
tempfile.tempdir = os.getcwd()
tests, names, candidate = json.load(sys.stdin)
result_fd = os.dup(1)
os.dup2(2, 1)
write, exit = os.write, os._exit
ns = {"__name__": "solution", "__file__": "solution.py"}
pinned = compile(tests, "checks.py", "exec")
write(result_fd, b"R")
try:
    exec(compile(candidate, "solution.py", "exec"), ns)
    exec(pinned, ns)
    cls = ns["TestCases"]
    assert unittest.defaultTestLoader.getTestCaseNames(cls) == sorted(names)
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(cls)
    report = unittest.TestResult()
    suite.run(report)
    assert report.testsRun == len(names) and report.wasSuccessful()
    assert not report.skipped and not report.expectedFailures
except BaseException:
    exit(1)
write(result_fd, b"P")
exit(0)
"""


def judge(tests, names, solution):
    payload = json.dumps([tests, names, solution]).encode()
    if len(payload) > 512 * 1024 or not names:
        raise ValueError("Invalid file exercise")
    base = sandbox_command()
    index = base.index("-p")
    if base[index + 1] != PROFILE:
        raise RuntimeError("Unexpected profile")
    with tempfile.TemporaryDirectory(prefix="wb-file-tests-", dir="/private/tmp") as directory:
        root = Path(directory).resolve(strict=True)
        cmd = base[:index] + ["-D", f"WORK={root}", "-p", PROFILE + IO] + base[index + 2:-1] + [RUN]
        return supervised(cmd, root, payload)


def supervised(command, root, payload):
    # Force the stdin write through a pipe. No candidate, dataset or credential
    # is passed in argv or the environment. The control pipe accepts only RP.
    info = (ctypes.c_uint64 * 12)()
    pidinfo = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
    with subprocess.Popen(command, cwd=root, env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        deadline = time.monotonic() + 5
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
                    child.wait(timeout=0.005)
                    break
                except subprocess.TimeoutExpired:
                    pass
                if pidinfo(child.pid, 4, 0, info, ctypes.sizeof(info)) != ctypes.sizeof(info):
                    child.wait(timeout=0.05)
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
        raise RuntimeError("Sandbox startup failed")
    return int(child.returncode != 0 or marker != b"RP" or
               resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss > MAX_RSS)
