"""Pinned Exercism tests from Aider's Polyglot benchmark. Offline grading only.

No archive extraction. Never import the submitted modules in this process.
The untrusted implementation, trusted test loader and reference implementation
all use the isolated Python child from the original comparison.
"""
import ast
from dataclasses import dataclass
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tarfile

sys.dont_write_bytecode = True
from humaneval import MAX_BYTES, run_checked

REVISION = "7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f"
DIGEST = "331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f"
EXERCISES = {
    "book-store": 20, "bowling": 31, "connect": 10, "dominoes": 13,
    "forth": 54, "go-counting": 11, "react": 14, "sgf-parsing": 23,
}
# Bench clients may not inspect unit tests. Spell out Python wire conventions
# that the original task may leave implicit. No algorithms or examples.
API = {
    "book-store": "Return the amount in integer cents. The basket is a list of integer book IDs.",
    "bowling": "Both invalid rolls and attempts to score an unfinished game must raise with a message.",
    "connect": "The board is multiline text. Return 'X', 'O' or the empty string for no winner.",
    "dominoes": "Return the actual list of oriented pairs, or None if impossible. An empty chain is valid.",
    "forth": "Input is a list of lines. Return the stack bottom first. Numeric word names raise ValueError('illegal operation').",
    "go-counting": "Expose BLACK, WHITE and NONE constants. Coordinates are (x, y), zero based.",
    "react": "compute_function takes one sequence of input values. Callbacks take the new value.",
    "sgf-parsing": "Return an SgfTree. Preserve the error messages given in the specification.",
}


@dataclass
class Exercise:
    brief: str
    files: dict
    reference: dict
    tests: str
    count: int

    def prepare(self, name):
        return {"id": name, "domain": "coding", "prompt": self.brief, "files": self.files,
                "outputs": list(self.reference), "checks": self.count}

    def names(self):
        # Names come exclusively from the pinned suite. Do not forward error
        # strings, exception bodies, test data or user-controlled diagnostics.
        tree = ast.parse(self.tests)
        names = sorted(f.name for c in tree.body if isinstance(c, ast.ClassDef)
                       for f in c.body if isinstance(f, ast.FunctionDef) and f.name.startswith("test_"))
        if len(set(names)) != self.count or len(names) != self.count:
            raise ValueError("Unexpected number of checks")
        if not all(re.fullmatch("test_[a-zA-Z0-9_]{1,180}", n) for n in names):
            raise ValueError("Unexpected test name")
        return names

    def check(self, sources, selected=None):
        if set(sources) != set(self.reference):
            return 1
        if any(not isinstance(v, str) or len(v.encode()) > MAX_BYTES for v in sources.values()):
            return 1
        ordered = {key[:-3]: sources[key] for key in self.reference}
        spec = [ordered, self.tests, self.count, selected]
        return run_checked(json.dumps([RUNNER, "_submission", f"_submission={spec!r}"]).encode())

    def feedback(self, submitted):
        # Diagnose one reproducible failure. Never trust a model's claimed
        # test result. The full suite is always rerun on a revised submission.
        names = self.names()
        # Module loading and suite discovery also run inside Seatbelt. Never
        # parse candidate syntax in the parent, even for diagnostics.
        if self.check(submitted, []) != 0:
            return "module_load"
        lo, hi = 0, len(names)
        while lo + 1 < hi:
            mid = (lo + hi) // 2
            if self.check(submitted, names[lo:mid]) == 1:
                hi = mid
            else:
                lo = mid
        return names[lo] if self.check(submitted, [names[lo]]) == 1 else "suite"


RUNNER = """
def check(spec):
    import unittest, sys, types
    modules, checks, count, selected = spec
    for name, text in modules.items():
        module = types.ModuleType(name)
        module.__file__ = name + '.py'
        sys.modules[name] = module
        exec(compile(text, module.__file__, 'exec'), module.__dict__)
    test = types.ModuleType('private_checks')
    sys.modules[test.__name__] = test
    exec(compile(checks, 'checks.py', 'exec'), test.__dict__)
    def cases(suite):
        for block in suite:
            if isinstance(block, unittest.TestSuite):
                yield from cases(block)
            else:
                yield block
    all_tests = list(cases(unittest.defaultTestLoader.loadTestsFromModule(test)))
    assert len(all_tests) == count
    todo = [case for case in all_tests if selected is None or case._testMethodName in selected]
    result = unittest.TestResult()
    unittest.TestSuite(todo).run(result)
    assert result.testsRun == (count if selected is None else len(selected))
    assert result.wasSuccessful() and not result.skipped and not result.expectedFailures
"""


def exercises(directory, only=None):
    from hard_projects import projects
    local = projects(Exercise)
    if only in local:
        return {only: local[only]}
    data = (directory / "polyglot.tar.gz").read_bytes()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        raise ValueError("Polyglot archive digest mismatch")
    out = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for task, count in EXERCISES.items():
            name = f"poly-{task}"
            if only and only != name:
                continue
            path = f"polyglot-benchmark-{REVISION}/python/exercises/practice/{task}/"

            def read(filename):
                entry = archive.getmember(path + filename)
                if not entry.isfile() or entry.size > MAX_BYTES:
                    raise ValueError("Unexpected archive member")
                return archive.extractfile(entry).read().decode("utf-8")

            instructions = read(".docs/instructions.md")
            if path + ".docs/instructions.append.md" in archive.getnames():
                instructions += "\n\n" + read(".docs/instructions.append.md")
            module = task.replace("-", "_")
            filename = module + ".py"
            out[name] = Exercise(
                f"Read INSTRUCTIONS.md and {filename}. Implement the complete Python API. "
                f"Keep the required names, exceptions and signatures. Modify only {filename}. "
                "Use only the Python standard library. " + API[task],
                {"INSTRUCTIONS.md": instructions, filename: read(filename)},
                {filename: read(".meta/example.py")}, read(module + "_test.py"), count)
    if not only:
        out.update(local)
    return out


def main(args):
    if len(args) not in (2, 3):
        raise ValueError("usage: hard_code.py prepare|verify|check DIR [ID]")
    action, directory = args[0], Path(args[1])
    cases = exercises(directory, args[2] if len(args) == 3 else None)
    if action == "prepare":
        print(json.dumps([case.prepare(name) for name, case in cases.items()]))
        return 0
    if action == "verify":
        good = bool(cases)
        for name, case in cases.items():
            case.names()
            reference = case.check(case.reference)
            starter = case.check({k: case.files[k] for k in case.reference})
            print(name, case.count, "reference", reference, "starter", starter, flush=True)
            good &= reference == 0 and starter == 1
        return 0 if good else 1
    if action != "check" or len(args) != 3:
        raise ValueError("Invalid action")
    case = cases[args[2]]
    submitted = json.loads(sys.stdin.buffer.read(8 * MAX_BYTES + 1))
    status = case.check(submitted)
    if status == 1:
        print(case.feedback(submitted))
    return status


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, RuntimeError, SyntaxError, KeyError, AttributeError) as exc:
        print(f"Challenge grader unavailable: {type(exc).__name__}", file=sys.stderr)
        sys.exit(2)
