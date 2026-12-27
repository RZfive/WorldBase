"""A separate, deterministic Python project split. No candidate runs here."""
import ast
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from hard_code import DIGEST, REVISION, Exercise
from public_cases import archive, member

COUNTS = {"dot-dsl": 12, "poker": 37, "rest-api": 9, "scale-generator": 17, "two-bucket": 9, "zipper": 14}


def methods(source):
    return [n for cls in ast.parse(source).body if isinstance(cls, ast.ClassDef)
            for n in cls.body if isinstance(n, ast.FunctionDef) and n.name.startswith("test_")]


def split(source, count):
    tests = methods(source)
    if len(tests) != count or any(n.decorator_list for n in tests):
        raise ValueError("Unexpected case layout")
    lines = source.splitlines(keepends=True)
    held = [n.name for n in tests[2::3]]
    for node in reversed(tests[2::3]):
        del lines[node.lineno - 1:node.end_lineno]
    examples = "".join(lines)
    if [n.name for n in methods(examples)] != [n.name for n in tests if n.name not in held]:
        raise ValueError("Bad holdout split")
    if any(name in examples for name in held):
        raise ValueError("Unexpected reference to a withheld test")
    return examples, held


def projects(directory, only=None):
    with archive(directory / "polyglot.tar.gz", DIGEST) as bundle:
        for name, count in COUNTS.items():
            if only and only != name:
                continue
            folder = f"polyglot-benchmark-{REVISION}/python/exercises/practice/{name}/"

            def get(filename):
                return member(bundle, folder + filename).decode("utf8")

            docs = get(".docs/instructions.md")
            if folder + ".docs/instructions.append.md" in bundle.getnames():
                docs += "\n\n" + get(".docs/instructions.append.md")
            stem = name.replace("-", "_")
            filename = stem + ".py"
            tests = stem + "_test.py"
            spec = get(tests)
            examples, hidden = split(spec, count)
            files = {filename: get(filename), "INSTRUCTIONS.md": docs, tests: examples}
            proof = {filename: get(".meta/example.py")}
            suite = Exercise("", files, proof, spec, count)
            if not set(hidden).issubset(suite.names()):
                raise ValueError("Changed test names")
            yield dict(name=name, file=filename, tests=tests, files=files,
                       visible=count - len(hidden)), suite, hidden


def evaluate(task, suite, held, code):
    # Each invocation starts a fresh, restricted interpreter with no access
    # to the client workspace, provider key or network. Check actual examples
    # as written to disk as well as the withheld subset and original suite.
    examples = Exercise("", {}, suite.reference, task["files"][task["tests"]], task["visible"])
    source = {task["file"]: code}
    return dict(examples=examples.check(source) == 0, hidden=suite.check(source, held) == 0,
                full=suite.check(source) == 0)


def main(args):
    op, root, *rest = args
    if op == "prepare":
        return [task for task, _, _ in projects(Path(root))]
    if op == "proofs":
        return {task["name"]: suite.reference[task["file"]] for task, suite, _ in projects(Path(root))}
    if op != "grade" or len(rest) != 1 or rest[0] not in COUNTS:
        raise ValueError("Unknown operation")
    task, suite, held = next(projects(Path(root), rest[0]))
    return evaluate(task, suite, held, sys.stdin.buffer.read(65537).decode("utf8"))


if __name__ == "__main__":
    json.dump(main(sys.argv[1:]), sys.stdout)
