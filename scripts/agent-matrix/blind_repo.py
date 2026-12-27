"""Strict offline enrolment and grading of previously unused Verified issues.

Only the isolated child loads a repository. Patches, references and regression
test selections never enter the client's directory. Run with python3 -B.
"""
import ast
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import sys
import tempfile

import django_suite
import maintenance as mt
import maintenance_sandbox as sandbox

PAGES = (100, 400)
PROJECTS = ("django/django", "sympy/sympy")
SEED = "wb-1214-holdout-v1:"
PIN = Path(__file__).with_name("blind-repo.lock.json")
BASE = django_suite.isolated_program(sandbox.PROGRAM)


def hash_bytes(raw):
    return hashlib.sha256(raw).hexdigest()


def encoded(values):
    return json.dumps(values, sort_keys=True, separators=(",", ":")).encode()


def name_digest(names):
    return hash_bytes("\n".join(sorted(names)).encode())


def file_names(row, field):
    return re.findall(r"^diff --git a/\S+ b/(\S+)$", row[field], re.M)


def qualified(row):
    checks = row["FAIL_TO_PASS"] + row["PASS_TO_PASS"]
    names = file_names(row, "patch")
    pattern = (r"test\w+ \(\w+(?:\.\w+)+\)" if row["repo"] == PROJECTS[0] else r"test\w+")
    return (1 <= len(row["FAIL_TO_PASS"]) <= 6 and 4 <= len(row["PASS_TO_PASS"]) <= 120 and
            1 <= len(file_names(row, "test_patch")) <= 3 and 1 <= len(names) <= 4 and
            170 <= len(row["patch"]) <= 6200 and all(re.fullmatch(pattern, x) for x in checks) and
            all(p.endswith(".py") and "test" not in p for p in names))


def ranked(directory):
    rows = []
    used = set()
    for name in ("django", "maintenance", "pytest"):
        path = PIN.with_name(name + ".lock.json")
        if path.exists():
            used.update(json.loads(path.read_text())["cases"])
    for page in PAGES:
        batch = json.loads((directory / "raw" / f"verified-rows-{page}.json").read_text())["rows"]
        mt.require(len(batch) == 100, "Incomplete Verified page")
        for item in batch:
            row = item["row"]
            if (not item["truncated_cells"] and row["repo"] in PROJECTS and
                    row["instance_id"] not in used and qualified(row)):
                rows.append({k: row[k] for k in mt.FIELDS})
    ids = [r["instance_id"] for r in rows]
    mt.require(len(set(ids)) == len(ids), "Repeated candidate")
    return sorted(rows, key=lambda r: hash_bytes((SEED + r["instance_id"]).encode()))


def prepare(directory, row):
    task = row["instance_id"]
    mt.require(re.fullmatch(r"(?:django__django|sympy__sympy)-\d+", task), "Unknown id")
    src = directory / "tgz" / (task + ".tar.gz")
    path = directory / (task + ".tgz")
    if not path.exists():
        os.link(src, path)
    mt.require(path.samefile(src) or src.read_bytes() == path.read_bytes(), "Wrong source")
    raw = encoded(row)
    data = directory / (task + ".json")
    if not data.exists():
        with data.open("xb") as f:
            f.write(raw)
    mt.require(data.read_bytes() == raw, "Unexpected data")
    return {"repo": row["repo"], "base": row["base_commit"], "archive": hash_bytes(path.read_bytes()),
            "data": hash_bytes(raw), "fixed": len(row["FAIL_TO_PASS"]), "prior": len(row["PASS_TO_PASS"])}


def program(project, expect_failure=False):
    # Keep the pinned Seatbelt supervisor and fully qualify otherwise bare
    # SymPy names. Explicitly observe the *specific* failing test, so a
    # collection error, missing dependency, or skip cannot reproduce a defect.
    code = BASE
    if project == PROJECTS[1]:
        code = code.replace('if package != "django"', 'if package == "flask"')
        code = code.replace('else "_pytest"', 'else "sympy"')
        code = code.replace('repo / "src" / target', 'repo / target')
    if expect_failure:
        code = code.replace("        def addSuccess(self, test):", """
        def addError(self, test, err):
            seen[str(test)] = False
            super().addError(test, err)

        def addFailure(self, test, err):
            seen[str(test)] = False
            super().addFailure(test, err)

        def addSuccess(self, test):""")
        code = code.replace("if rc != 0 or len(seen) != len(ids) or set(seen) != set(ids) or not all(seen.values()):",
                            "if rc != 1 or len(names) != 1 or seen != {names[0]: False}:")
        code = code.replace('if report.when == "call":',
                            'if report.when == "call" and report.failed and not hasattr(report, "wasxfail"):')
    return code


def resolve_names(repo, row):
    names = row["FAIL_TO_PASS"] + row["PASS_TO_PASS"]
    mt.require(len(set(names)) == len(names), "duplicate-test")
    if row["repo"] == PROJECTS[0]:
        return names
    source = {}
    for path in file_names(row, "test_patch"):
        mt.require(path.startswith("sympy/") and ".." not in PurePosixPath(path).parts, "invalid-tests")
        for node in ast.parse((repo / path).read_bytes()).body:
            if isinstance(node, ast.FunctionDef):
                source.setdefault(node.name, []).append(path + "::" + node.name)
    mt.require(all(len(source.get(n, [])) == 1 for n in names), "ambiguous-test-name")
    return [source[n][0] for n in names]


def run(directory, repo, row, names, fail=False):
    sandbox.PROGRAM = program(row["repo"], fail)
    kind = "django" if row["repo"] == PROJECTS[0] else "pytest"
    return sandbox.run(repo, directory / "packages", kind, names, len(names), name_digest(names))


def evaluate(directory, row, lock, edits=None):
    with tempfile.TemporaryDirectory(prefix="wb-held-grade-", dir="/private/tmp") as tmp:
        repo = Path(tmp).resolve(strict=True)
        mt.unpack(directory, row, repo)
        mt.apply_patch(repo, row["test_patch"])
        names = resolve_names(repo, row)
        count = len(row["FAIL_TO_PASS"])
        if edits is None:
            mt.require(run(directory, repo, row, names[count:]), "baseline-regression-or-skip")
            for test in names[:count]:
                mt.require(run(directory, repo, row, [test], True), "not-reproduced")
            mt.apply_patch(repo, row["patch"])
            mt.require(run(directory, repo, row, names), "reference-failed")
            return {**lock, "names": name_digest(names), "tests": len(names)}
        mt.require(len(names) == lock["tests"] and name_digest(names) == lock["names"], "Wrong test names")
        for name, body in edits.items():
            (repo / name).write_bytes(body)
        return "pass" if run(directory, repo, row, names) else "tests"


def allowed(name):
    path = PurePosixPath(name)
    return ("tests" not in path.parts and not path.name.startswith("test_") and
            path.name not in ("conftest.py", "tests.py") and "testing" not in path.parts)


def grade(directory, row, lock, work):
    mt.module_root = lambda r: mt.package(r) + "/"
    try:
        edits = mt.changes(directory, row, work)
    except (ValueError, UnicodeError, OSError):
        return "scope"
    if not all(allowed(name) for name in edits):
        return "scope"
    if not edits:
        return "unchanged"
    return evaluate(directory, row, lock, edits)


def enroll(directory, project):
    rows = [r for r in ranked(directory) if r["repo"] == project]
    included, excluded = {}, {}
    for row in rows:
        task = row["instance_id"]
        print("checking", task, flush=True)
        lock = prepare(directory, row)
        try:
            included[task] = evaluate(directory, row, lock)
            print("verified", task, lock["fixed"], lock["prior"], flush=True)
        except ValueError as exc:
            if str(exc) not in {"duplicate-test", "ambiguous-test-name", "baseline-regression-or-skip",
                                "not-reproduced", "reference-failed"}:
                raise
            excluded[task] = {**lock, "reason": str(exc)}
            print("excluded", task, str(exc), flush=True)
        if len(included) == 4:
            break
    mt.require(len(included) == 4, "Insufficient verified cases")
    result = {"cases": included, "excluded": excluded, "pool": len(rows),
              "order": name_digest([str(i) + ":" + r["instance_id"] for i, r in enumerate(rows)])}
    (directory / ("selection-" + project.split("/")[0] + ".json")).write_text(json.dumps(result, indent=2))


def main(action, root, task=None, workspace=None):
    directory = Path(root).resolve(strict=True)
    if action == "candidates":
        for row in ranked(directory):
            print(row["repo"], row["base_commit"], row["instance_id"])
        return
    if action == "enroll":
        mt.require(task in PROJECTS, "Bad project")
        return enroll(directory, task)
    if action == "seal":
        selection = {}
        for project in PROJECTS:
            name = project.split("/")[0]
            selection[project] = json.loads((directory / f"selection-{name}.json").read_text())
        with PIN.open("x") as f:
            json.dump({"dependencies": mt.packages_digest(directory / "packages"),
                       "pages": PAGES, "seed": SEED, "projects": selection}, f, indent=2)
            f.write("\n")
        return
    config = json.loads(PIN.read_text())
    mt.CASES = {k: v for s in config["projects"].values() for k, v in s["cases"].items()}
    if action == "prepare":
        for r in ranked(directory):
            if r["instance_id"] in mt.CASES:
                prepare(directory, r)
    mt.require(mt.packages_digest(directory / "packages") == config["dependencies"], "Wrong dependencies")
    if action in {"tasks", "verify", "prepare"}:
        tasks = []
        for name, lock in mt.CASES.items():
            row = mt.check_data(directory, name)
            if action == "verify":
                mt.require(evaluate(directory, row, lock) == lock, "Preflight mismatch")
                print("verified", name, lock["tests"], flush=True)
            tasks.append({"id": name, "repo": row["repo"], "root": mt.package(row) + "/",
                          "issue": row["problem_statement"]})
        if action == "tasks":
            print(json.dumps(tasks))
    elif action == "unpack":
        mt.unpack(directory, mt.check_data(directory, task), Path(workspace))
    elif action == "grade":
        print(grade(directory, mt.check_data(directory, task), mt.CASES[task], Path(workspace)))
    else:
        raise ValueError("Unknown operation")


if __name__ == "__main__":
    main(*sys.argv[1:])
