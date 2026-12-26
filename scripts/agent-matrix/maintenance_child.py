"""Read by the parent as the isolated interpreter's program. Never import a candidate outside Seatbelt."""
import hashlib
import json
import os
from pathlib import Path
import resource
import sys
import tempfile


def pytest_suite(repo, package, names):
    import pytest
    target = "flask" if package == "flask" else "_pytest"
    if Path(__import__(target).__file__).resolve().parent != repo / "src" / target:
        raise ImportError("Wrong package")

    class Observer:
        def __init__(self):
            self.ids = []
            self.seen = {}

        def pytest_collection_modifyitems(self, items):
            # Some upstream parameter IDs stop at the first space. Require
            # every ID and keep ALL parametrizations with that prefix.
            requested = set(names)
            found = set()
            selected = []
            for item in items:
                key = item.nodeid if item.nodeid in requested else item.nodeid.split()[0]
                if key in requested:
                    found.add(key)
                    selected.append(item)
            if found != requested:
                raise ValueError("Incomplete test selection")
            self.ids = [item.nodeid for item in selected]
            items[:] = selected

        def pytest_runtest_logreport(self, report):
            if report.when == "call":
                self.seen[report.nodeid] = (report.nodeid not in self.seen and report.passed and
                                            not hasattr(report, "wasxfail"))

    observer = Observer()
    files = sorted({name.split("::")[0] for name in names})
    rc = pytest.main(["-p", "no:cacheprovider", "--tb=no", "-q"] + files, plugins=[observer])
    return rc, observer.ids, observer.seen


def django_suite(repo, names):
    import subprocess
    import unittest
    sys.path.insert(0, str(repo / "tests"))
    os.environ["DJANGO_SETTINGS_MODULE"] = "test_sqlite"
    invoke = subprocess.run

    def archive_version(args, *pos, **kwargs):
        # Django queries git for a development version on import. The source
        # archive has no .git and the child has no permission to fork.
        if args == ["git", "log", "--pretty=format:%ct", "--quiet", "-1", "HEAD"]:
            return subprocess.CompletedProcess(args, 128, "", "No git metadata")
        return invoke(args, *pos, **kwargs)

    try:
        subprocess.run = archive_version
        import django
    finally:
        subprocess.run = invoke
    if Path(django.__file__).resolve().parent != repo / "django":
        raise ImportError("Wrong package")
    import runtests
    from django.test.runner import DiscoverRunner
    seen = {}

    class Record(unittest.TextTestResult):
        def addSuccess(self, test):
            name = str(test)
            seen[name] = name not in seen
            super().addSuccess(test)

    class Runner(DiscoverRunner):
        def get_resultclass(self):
            return Record

    labels = [name.split(" (")[1][:-1] + "." + name.split(" ")[0] for name in names]
    state = runtests.setup(0, labels, 1, None, None)
    try:
        rc = Runner(verbosity=0, interactive=False, parallel=1).run_tests(labels)
        return rc, names, seen
    finally:
        runtests.teardown(state)


def main():
    for key, bound in [(resource.RLIMIT_CPU, 25), (resource.RLIMIT_CORE, 0),
                       (resource.RLIMIT_NOFILE, 192), (resource.RLIMIT_FSIZE, 8388608)]:
        resource.setrlimit(key, (bound, bound))
    report_fd = os.dup(1)
    os.dup2(2, 1)
    send, stop = os.write, os._exit
    lib, package, names, count, digest = json.load(sys.stdin)
    root = Path.cwd()
    tempfile.tempdir = os.environ["TMPDIR"]
    sys.path.insert(0, lib)
    sys.path.insert(0, str(root / "src") if package != "django" else str(root))
    send(report_fd, b"R")
    try:
        result = django_suite(root, names) if package == "django" else pytest_suite(root, package, names)
        rc, ids, seen = result
        if count is not None and (len(ids) != count or
                                  hashlib.sha256("\n".join(sorted(ids)).encode()).hexdigest() != digest):
            stop(1)
        if rc != 0 or len(seen) != len(ids) or set(seen) != set(ids) or not all(seen.values()):
            stop(1)
    except BaseException:
        stop(1)
    send(report_fd, b"P")
    stop(0)


if __name__ == "__main__":
    if not sys.flags.isolated or not sys.flags.no_site or len(sys.argv) != 1 or sys.argv[0] != "-c":
        raise SystemExit("Use maintenance.py")
    main()
