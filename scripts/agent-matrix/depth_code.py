"""Fixed multi-step exercises. Return only names from the trusted test suite."""
import json
from pathlib import Path
import sys
import time

sys.dont_write_bytecode = True
from hard_code import DIGEST, REVISION, Exercise, exercises
from humaneval import MAX_BYTES
from public_cases import archive, member
from reservations import reservation_case

EXTRA = {
    "pov": (15, "from_pov must return a Tree and path_to a list of labels. "
            "Use ValueError('Tree could not be reoriented') for an absent start "
            "and ValueError('No path found') for an absent end."),
    "tree-building": (13, "Use the exact ValueError messages for bad or missing record IDs, "
                      "non-root self parenting and a greater parent, respectively: "
                      "\"Record id is invalid or out of order.\", "
                      "\"Only root should have equal record and parent id.\", "
                      "\"Node parent_id should be smaller than it's record_id.\" "
                      "Keep the BuildTree function and class interfaces. Empty input returns None."),
}


def tasks(root, only=None):
    # Keep one identical control from the smaller-envelope suite.
    if only == "poly-forth":
        return exercises(root, only)
    if only == "reservations":
        return {"reservations": reservation_case(Exercise)}
    result = {} if only else exercises(root, "poly-forth")
    with archive(root / "polyglot.tar.gz", DIGEST) as bundle:
        for name, (count, api) in EXTRA.items():
            key = "poly-" + name
            if only and key != only:
                continue
            base = f"polyglot-benchmark-{REVISION}/python/exercises/practice/{name}/"

            def read(path):
                raw = member(bundle, base + path)
                if len(raw) > MAX_BYTES:
                    raise ValueError("Unexpected archive member")
                return raw.decode()

            spec = read(".docs/instructions.md") + "\n\n" + read(".docs/instructions.append.md")
            module = name.replace("-", "_")
            src = module + ".py"
            result[key] = Exercise(
                f"Read INSTRUCTIONS.md and {src}. Implement the full API using only the "
                f"standard library. Modify only {src}. " + api,
                {"INSTRUCTIONS.md": spec, src: read(src)}, {src: read(".meta/example.py")},
                read(module + "_test.py"), count)
    if not only:
        result["reservations"] = reservation_case(Exercise)
    return result


def problems(task, files):
    # No exception text, assertion bodies or values leave the sandbox. Re-run
    # subsets to locate up to four reproducible failures. A time bound on
    # diagnosis cannot change the score, which depends on the entire suite.
    limit = time.monotonic() + 25
    if task.check(files, []) == 1:
        return ["module_load"]
    pending = [task.names()]
    issues = []
    while pending and len(issues) < 4 and time.monotonic() < limit:
        group = pending.pop()
        if task.check(files, group) != 1:
            continue
        if len(group) == 1:
            issues.append(group[0])
        else:
            k = len(group) // 2
            pending.extend((group[k:], group[:k]))
    return issues or ["suite"]


def main(action, path, name=None):
    cases = tasks(Path(path), name)
    if action == "prepare":
        print(json.dumps([task.prepare(key) for key, task in cases.items()]))
        return 0
    if action == "checks":
        print(json.dumps({key: task.names() for key, task in cases.items()}))
        return 0
    if action == "verify":
        valid = len(cases) == 4
        for key, task in cases.items():
            reference = task.check(task.reference)
            starter = task.check({k: task.files[k] for k in task.reference})
            print(key, len(task.names()), "reference", reference, "starter", starter, flush=True)
            valid &= reference == 0 and starter == 1
        return 0 if valid else 1
    if action != "check" or not name:
        raise ValueError("Expected a case")
    case = cases[name]
    files = json.loads(sys.stdin.buffer.read(8 * MAX_BYTES + 1))
    code = case.check(files)
    if code == 1:
        print(json.dumps(problems(case, files)))
    return code


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except (OSError, ValueError, RuntimeError, SyntaxError, KeyError, AttributeError, TypeError) as exc:
        print(f"Isolated grader unavailable: {type(exc).__name__}", file=sys.stderr)
        sys.exit(2)
