"""Run a pinned JavaScript suite in one isolated and time-bounded child."""
import ctypes
import os
from pathlib import Path
import resource
import subprocess
import sys
import time

MAX_RSS = 160 * 1024 * 1024
PROFILE = """
(version 1)
(deny default)
(allow process-exec (literal (param "NODE")))
(allow sysctl-read)
(allow file-read-metadata file-test-existence (path-ancestors (param "NODE")))
(allow file-read* file-map-executable file-test-existence
  (literal "/") (literal (param "NODE")) (literal "/dev/urandom") (literal "/dev/null")
  (literal "/System/Library/OpenSSL/openssl.cnf")
  (subpath "/usr/lib") (subpath "/System/Library/Frameworks")
  (subpath "/System/Library/PrivateFrameworks")
  (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld"))
"""


def run(node, payload):
    if sys.platform != "darwin" or not node.is_file():
        raise RuntimeError("macOS sandbox-exec and Node.js are required")
    if len(payload) > 512 * 1024:
        raise ValueError("Unexpected suite size")
    code = Path(__file__).with_name("unseen-js.cjs").read_text()
    cmd = ["/usr/bin/sandbox-exec", "-D", f"NODE={node}", "-p", PROFILE,
           str(node), "--no-warnings", "--no-addons", "--no-global-search-paths",
           "--jitless", "--max-old-space-size=64", "--experimental-vm-modules",
           "--disable-proto=throw", "--input-type=commonjs", "-e", code]
    info = (ctypes.c_uint64 * 12)()
    pidinfo = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
    # This supervisor handles exactly one job. Limits also apply to Node.
    resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    with subprocess.Popen(cmd, env={}, cwd="/", stdin=subprocess.PIPE, stdout=subprocess.PIPE,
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
        raise RuntimeError("Sandbox or suite startup failed")
    return int(child.returncode != 0 or marker != b"RP" or
               resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss > MAX_RSS)


if __name__ == "__main__":
    data = sys.stdin.buffer.read(512 * 1024 + 1)
    try:
        sys.exit(run(Path(sys.argv[1]).resolve(strict=True), data))
    except (Exception, KeyboardInterrupt):
        sys.exit(2)
