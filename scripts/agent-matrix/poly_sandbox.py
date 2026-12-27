"""Build and run prescribed upstream unit tests inside macOS Seatbelt.

Never invoke project install/build scripts, test unrelated packages, inherit
credentials or invoke an executable outside the listed compiler and test paths.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import signal
import subprocess
import tempfile

from maintenance import require

JAVA = Path(__file__).resolve().parents[2] / ".tmp/agent-matrix/phase2/temurin21/Contents/Home"
JUNIT = JAVA.parents[3] / "gradle-jars/junit-platform-console-standalone-1.10.0.jar"
GO = Path("/opt/homebrew/bin/go")
DEV = Path("/Applications/Xcode.app/Contents/Developer")
TOOLCHAIN = DEV / "Toolchains/XcodeDefault.xctoolchain"
CXX = TOOLCHAIN / "usr/bin/clang++"
SDK = DEV / "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"
PROJECT = {"google/gson": "java", "fmtlib/fmt": "cpp", "gin-gonic/gin": "go"}
DIAGNOSTIC = False

BASE = """
(version 1)
(deny default)
(allow sysctl-read system-info file-read-metadata file-test-existence)
(allow file-read* file-map-executable
  (literal "/") (subpath "/usr/lib") (subpath "/usr/share")
  (subpath "/System") (subpath "/Library/Apple") (subpath "/dev")
  (subpath "/private/etc") (subpath "/private/var/db/timezone"))
(allow file-write* (literal "/dev/null"))
"""


def profile(repo, scratch, runtime, programs, fork=False):
    def clause(rule, paths):
        return " ".join("(" + rule + " " + json.dumps(str(p.resolve(strict=True))) + ")" for p in paths)
    return BASE + "\n".join([
        "(allow file-read* " + clause("subpath", [repo]) + ")",
        "(allow file-read* file-map-executable " + clause("subpath", runtime) + ")" if runtime else "",
        "(allow file-read* file-write* file-map-executable " + clause("subpath", [scratch]) + ")",
        "(allow process-fork)" if fork else "",
        "(allow process-exec " + clause("literal", programs) + ")"
    ])


def limits():
    for field, maximum in [(resource.RLIMIT_CPU, 120), (resource.RLIMIT_CORE, 0),
                           (resource.RLIMIT_NOFILE, 512), (resource.RLIMIT_FSIZE, 120 * 1024 * 1024)]:
        resource.setrlimit(field, (maximum, maximum))


def call(repo, scratch, args, runtime=(), more=(), options=None, cwd=None):
    rules = profile(repo, scratch, list(runtime), [Path(args[0]), *more], bool(more))
    env = dict(PATH="/usr/bin:/bin", HOME=str(scratch), TMPDIR=str(scratch), LANG="en_US.UTF-8", TZ="UTC")
    if options:
        env.update(options)
    cmd = ["/usr/bin/sandbox-exec", "-p", rules, *map(str, args)]
    with tempfile.TemporaryFile(dir=scratch) as output:
        with subprocess.Popen(cmd, env=env, cwd=cwd or repo, start_new_session=True,
                              stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                              preexec_fn=limits) as proc:
            try:
                rc = proc.wait(timeout=135)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
                return 124, ""
        output.seek(0)
        text = output.read(2097152).decode("utf-8", "replace")
    if DIAGNOSTIC and rc:
        print(Path(args[0]).name, "exit", rc, text[:560], flush=True)
    return rc, text


JAVA_TEST = """
import org.junit.runner.JUnitCore;
import org.junit.runner.Request;
import org.junit.runner.Result;
import org.junit.runner.notification.Failure;

public class RunIssue {
    public static void main(String[] keys) throws Exception {
        for (String key : keys) {
            String[] parts = key.split("#");
            Class<?> c = Class.forName(parts[0]);
            c.getMethod(parts[1]);
            Result out = new JUnitCore().run(Request.method(c, parts[1]));
            if (out.getRunCount() != 1 || out.getIgnoreCount() != 0 ||
                out.getAssumptionFailureCount() != 0 || out.getFailureCount() > 1) System.exit(4);
            if (!out.wasSuccessful()) {
                Failure f = out.getFailures().get(0);
                if (!parts[1].equals(f.getDescription().getMethodName()) ||
                    !parts[0].equals(f.getDescription().getClassName())) System.exit(5);
            }
            System.out.println("WB_" + (out.wasSuccessful() ? "pass" : "fail") + " " + key);
        }
    }
}
"""


def java(repo, scratch, names, tests, library):
    require(all(re.fullmatch(r"com\.google\.gson[\w.]+#\w+", n) for n in names), "Invalid Java tests")
    src = repo / "gson/src"
    files = sorted((src / "main/java/com").rglob("*.java"))
    config = src / "main/java-templates/com/google/gson/internal/GsonBuildConfig.java"
    if config.is_file():
        target = scratch / "GsonBuildConfig.java"
        target.write_text(config.read_text().replace(chr(36) + "{project.version}", "test-snapshot"))
        files.append(target)
    runner = scratch / "RunIssue.java"
    runner.write_text(JAVA_TEST)
    testroot = src / "test/java"
    selected = sorted({testroot / (key.split("#")[0].replace(".", "/") + ".java") for key in names})
    dest = scratch / "classes"
    dest.mkdir()
    cp = str(JUNIT)
    options = {"JAVA_HOME": str(JAVA), "JAVA_TOOL_OPTIONS": "-Xmx512m -XX:ActiveProcessorCount=2 "
               "-XX:-UsePerfData -Dfile.encoding=UTF-8 -Duser.timezone=UTC -Djava.io.tmpdir=" + str(scratch)}
    rc, _ = call(repo, scratch, [JAVA / "bin/javac", "-proc:none", "--release", "8", "-d", dest,
                                "-encoding", "UTF-8", "-cp", cp, "-sourcepath", testroot,
                                *files, *selected, runner], [JAVA, JUNIT], options=options)
    if rc:
        return {}
    rc, out = call(repo, scratch, [JAVA / "bin/java", "-cp", str(dest) + ":" + cp, "RunIssue", *names],
                   [JAVA, JUNIT], options=options)
    if rc:
        return {}
    groups = re.findall(r"^WB_(pass|fail) ([\w.#]+)$", out, re.M)
    return {name: status for status, name in groups} if len(groups) == len(names) else {}


def cpp(repo, scratch, names, tests, library):
    require(all(re.fullmatch(r"[\w./]+", n) for n in names), "Invalid C++ tests")
    require(len(tests) == 1 and re.fullmatch(r"test/[\w-]+\.cc", tests[0]), "One C++ test file required")
    gtest = "test/gtest" if (repo / "test/gtest/gmock-gtest-all.cc").is_file() else "test"
    files = [gtest + "/gmock-gtest-all.cc", "test/test-main.cc", "test/gtest-extra.cc", "test/util.cc",
             "src/format.cc", "src/os.cc", tests[0]]
    binary = scratch / "run-checks"
    rc, _ = call(repo, scratch, [CXX, "--no-default-config", "-std=c++17",
                                "-w", "-O0", "-isysroot", SDK, "-DGTEST_HAS_STD_WSTRING=1",
                                "-Iinclude", "-iquote", "test", "-iquote", gtest, "-I" + gtest + "/gtest",
                                "-I" + gtest + "/gmock", *files, "-o", binary],
                 [TOOLCHAIN, SDK, DEV / "usr"], [TOOLCHAIN / "usr/bin/ld"])
    if rc:
        return {}
    rc, out = call(repo, scratch, [binary, "--gtest_color=no", "--gtest_filter=" + ":".join(names)])
    groups = re.findall(r"^\[\s+(OK|FAILED)\s*\]\s+([\w./]+)\s+\(\d+\s+ms\)", out, re.M)
    # Reject unrecognized receipts, missing identifiers or missing timings.
    seen = {name: ("pass" if verdict == "OK" else "fail") for verdict, name in groups}
    if len(groups) != len(names) or rc != int("fail" in seen.values()):
        return {}
    return seen


def golang(repo, scratch, names, tests, library):
    require(all(re.fullmatch(r"Test\w+", n) for n in names), "Invalid Go tests")
    require(all(re.fullmatch(r"[\w/]+_test\.go", t) for t in tests), "Invalid test path")
    paths = sorted({"./" + str(Path(t).parent) for t in tests})
    options = dict(GOENV="off", GOFLAGS="-buildvcs=false -p=2", GOWORK="off", CGO_ENABLED="0",
                   GOMODCACHE=str(library), GOCACHE=str(scratch / "build"), GOPATH=str(scratch / "gopath"),
                   GOROOT=str(GO.resolve().parents[1]), GOTOOLCHAIN="local", GOMAXPROCS="2",
                   GOPROXY="off", GOSUMDB="off", GOTMPDIR=str(scratch))
    seen = {}
    for i, path in enumerate(paths):
        binary = scratch / f"check{i}"
        go = GO.resolve(strict=True)
        tools = go.parents[1] / "pkg/tool/darwin_arm64"
        compilers = [tools / name for name in ("compile", "asm", "link")]
        rc, _ = call(repo, scratch, [go, "test", "-mod=readonly", "-vet=off", "-c", "-o", binary, path],
                     [go.parents[1], library], compilers, options)
        if rc:
            return {}
        rc, available = call(repo, scratch, [binary, "-test.list=^Test"], options=options, cwd=repo / path)
        if rc:
            return {}
        selected = set(available.splitlines())
        # A panic terminates a Go process. Run each listed test separately
        # so it cannot prevent later regression cases from being observed.
        for name in names:
            if name not in selected:
                continue
            if name in seen:
                return {}
            rc, text = call(repo, scratch, [binary, "-test.v", "-test.run=^" + name + "$"],
                            options=options, cwd=repo / path)
            events = re.findall(r"^--- (PASS|FAIL): (Test\w+) \([\d.]+s\)$", text, re.M)
            if events == [("PASS", name)] and rc == 0:
                seen[name] = "pass"
            elif events == [("FAIL", name)] and (rc == 1 or (rc == 2 and "\npanic:" in text)):
                seen[name] = "fail"
            else:
                return {}
    return seen


def verify_modules(d, row):
    """Go's offline verifier checks the module files against the cache hashes.
    The archive supplies the go.mod and go.sum actually used by the build.
    """
    if PROJECT[row["repo"]] != "go":
        return
    import maintenance as mt
    meta = d / "modules" / row["instance_id"]
    fields = {p: raw for p, raw in mt.members(d, row) if p in {"go.mod", "go.sum"}}
    require(len(fields) == 2 and all((meta / p).read_bytes() == raw for p, raw in fields.items()), "Modules changed")
    env = dict(HOME=str(d / "golang"), GOMODCACHE=str(d / "deps"), GOCACHE=str(d / "golang/build"),
               GOPROXY="off", GOSUMDB="off", GOWORK="off", GOENV="off", GOTOOLCHAIN="local",
               CGO_ENABLED="0", PATH="/usr/bin:/bin")
    result = subprocess.run([GO.resolve(), "mod", "verify"], cwd=meta, env=env,
                            timeout=60, capture_output=True, check=True)
    require(result.stdout.strip() == b"all modules verified", "Unverified module")


def runtime():
    paths = {"go": GO.resolve(), "clang++": CXX.resolve(), "ld": (TOOLCHAIN / "usr/bin/ld").resolve(),
             "java": JAVA / "bin/java", "javac": JAVA / "bin/javac", "javaRelease": JAVA / "release", "junit": JUNIT}
    return {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, path in paths.items()}


def check(repo, row, libraries):
    names = row["FAIL_TO_PASS"] + row["PASS_TO_PASS"]
    require(len(set(names)) == len(names), "Duplicate names")
    tests = re.findall(r"^diff --git a/\S+ b/(\S+)$", row["test_patch"], re.M)
    with tempfile.TemporaryDirectory(prefix="wb-ml-check-", dir="/private/tmp") as tmp:
        invoke = {"go": golang, "cpp": cpp, "java": java}[PROJECT[row["repo"]]]
        observed = invoke(repo, Path(tmp).resolve(), names, tests, libraries)
    if DIAGNOSTIC:
        print("observed", len(observed), "expected", len(names),
              "failures", [n for n in names if observed.get(n) == "fail"][:5], flush=True)
    return observed
