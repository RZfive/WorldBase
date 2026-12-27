"""Offline diagnosis of two C38 submissions. Never run client code in the parent."""
import csv
from hashlib import sha256
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from file_tasks import load, names, grade
from file_sandbox import judge

ROOT = Path(__file__).resolve().parents[2]
RELEASE = ROOT / "docs/evals/agent-files-2026-12-26"
# Verify the archived failure, including byte identity, before any replay.
HASHES = {
    "bcb-800": "d3b727aa53349c765dc0831374782d2fa6249dceaea6ce8717efd6046bbb5b27",
    "bcb-854": "24ba30f85364f0fffeff06017a3febf9b92f28ee41e8fd5a039431f3524fb514",
}
SHARED = """
import unittest
class TestCases(unittest.TestCase):
    def test_repeat(self):
        events, penalties = {"Home": 4}, {"Home": 1}
        self.assertEqual(dict(task_func(events, penalties)), {"goals": 4, "penalties": 1})
        self.assertEqual(dict(task_func({}, {})), {"goals": 4, "penalties": 1})
        self.assertEqual(dict(task_func({}, {}, "other.csv")), {"goals": 0, "penalties": 0})
"""


def isolate(task, program, active):
    omitted = "".join(f"\ndelattr(TestCases, {name!r})\n" for name in names(task) if name not in active)
    return int(judge(task["test"] + omitted, active, program) == 0)


def results(directory):
    tasks = load(ROOT / ".tmp/agent-matrix")
    released = (RELEASE / "first.jsonl").read_bytes()
    if sha256(released).hexdigest() != json.loads((RELEASE / "manifest.json").read_bytes())["records"]:
        raise ValueError("Unexpected file-test release")
    rows = [json.loads(line) for line in released.splitlines()]
    for key, digest in HASHES.items():
        raw = (directory / (key + ".worldbase.txt")).read_bytes()
        recorded = [r["grade"] for r in rows if r["task"] == key and r["agent"] == "worldbase"]
        if sha256(raw).hexdigest() != digest or recorded != ["tests"]:
            raise ValueError("Expected the saved, unsuccessful C38 file")
        task = tasks[key]
        program = raw.decode("utf8")
        cases = names(task)
        if len(cases) != 5 or grade(task, program) != 1:
            raise ValueError("Cannot reproduce the original result")
        singles = [isolate(task, program, [name]) for name in cases]
        joint = isolate(task, program, cases[1:3]) if key == "bcb-800" else ""
        observed = correction = ""
        if key == "bcb-800":
            observed = int(judge(SHARED, ["test_repeat"], program) == 0)
        else:
            if program.count("if not perms:") != 1:
                raise ValueError("Unexpected guard")
            correction = int(grade(task, program.replace("if not perms:", "if not numbers:")) == 0)
        yield [key, digest, 0, *singles, joint, observed, correction]


if __name__ == "__main__":
    out = csv.writer(sys.stdout, lineterminator="\n")
    out.writerow(["task", "original_sha256", "original", "only_1", "only_2", "only_3", "only_4", "only_5",
                  "run_2_then_3", "carry_over_observed", "offline_input_guard_passed"])
    out.writerows(results(Path(sys.argv[1])))
