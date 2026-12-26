"""Adapt the pinned repository grader to older Django archives, without running candidate code here."""
import json
from pathlib import Path
import sys

import maintenance as mt
import maintenance_sandbox as supervisor

LOCK = json.loads(Path(__file__).with_name("django.lock.json").read_text())

# The harness is hash-locked for the five earlier tasks. Only the isolated
# child needs the two compatibility changes below. The repo stays untouched.
HOOK = """
    popen = subprocess.Popen

    class ArchiveLog:
        def communicate(self):
            return "", "No git metadata"

    def archive_log(args, *other, **options):
        if args == "git log --pretty=format:%ct --quiet -1 HEAD":
            return ArchiveLog()
        return popen(args, *other, **options)
"""


def isolated_program(source):
    for line, replacement in (
        ("    invoke = subprocess.run", HOOK + "    invoke = subprocess.run"),
        ("        subprocess.run = archive_version",
         "        subprocess.run = archive_version\n        subprocess.Popen = archive_log"),
        ("        subprocess.run = invoke", "        subprocess.Popen = popen\n        subprocess.run = invoke"),
        ("    state = runtests.setup(0, labels, 1, None, None)",
         "    import inspect\n"
         "    extra = () if len(inspect.signature(runtests.setup).parameters) == 3 else (None, None)\n"
         "    state = runtests.setup(0, labels, 1, *extra)"),
    ):
        mt.require(source.count(line) == 1, "The original child script has changed")
        source = source.replace(line, replacement)
    return source


def main(argv):
    mt.require(LOCK["dependencies"] == mt.LOCK["dependencies"], "Dependencies differ")
    mt.CASES = LOCK["cases"]
    mt.ALIASES = LOCK["aliases"]
    # Some FAIL_TO_PASS entries, as well as PASS_TO_PASS, use a test's
    # one-line Python docstring. Resolve only hash-pinned known names.
    check_raw = mt.check_data

    def normalize(directory, task):
        row = check_raw(directory, task)
        row["FAIL_TO_PASS"] = [mt.ALIASES.get(x, x) for x in row["FAIL_TO_PASS"]]
        # One test already passes here on SQLite. Keep it as a required
        # regression and require all other defect checks to fail separately.
        for name in mt.CASES[task].get("already_passing", ()):
            row["FAIL_TO_PASS"].remove(name)
            row["PASS_TO_PASS"].append(name)
        mt.require(row["FAIL_TO_PASS"], "No reproducible defect to grade")
        return row

    mt.check_data = normalize
    supervisor.PROGRAM = isolated_program(supervisor.PROGRAM)
    if argv[0] not in {"verify", "inspect"}:
        return mt.main(*argv)
    directory = Path(argv[1]).resolve(strict=True) / "maintenance"
    if argv[0] == "inspect":
        # Only for local failure analysis. Never include file bodies in the
        # records or expose them to the next model submission as feedback.
        row = normalize(directory, argv[2])
        changes = mt.changes(directory, row, Path(argv[3]))
        print(json.dumps({k: v.decode("utf-8") for k, v in changes.items()}))
        return
    for task in argv[2:] or mt.CASES:
        row = normalize(directory, task)
        mt.require(mt.test_copy(directory, row, {}, "verify"), "Reference rejected")
        print(task, "reproduced", len(row["FAIL_TO_PASS"]), "regressions", len(row["PASS_TO_PASS"]),
              "reference passed", mt.CASES[task]["tests"], flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
