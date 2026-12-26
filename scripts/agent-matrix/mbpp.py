"""Blind subset of https://github.com/google-research/google-research/tree/master/mbpp."""

import ast
import hashlib
import json
from pathlib import Path
import sys
import textwrap

sys.dont_write_bytecode = True
from humaneval import MAX_BYTES, prepare, run_checked


CHECKSUM = "ca95deaa9a01ef0a6f439f88bcf0dd3db3563d22f22aad6cae04ebb9a8d8c8e9"


def adapt(row):
    # A reference may define helpers. Only expose the signature exercised by
    # the official tests. Keep all assertions and function bodies off disk in
    # the agent's workspace.
    called = {
        node.func.id
        for test in row["test_list"]
        for node in ast.walk(ast.parse(test))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
    }
    entry, = (
        node for node in ast.parse(row["code"]).body
        if isinstance(node, ast.FunctionDef) and node.name in called
    )
    prompt = f"def {entry.name}({ast.unparse(entry.args)}):\n    {row['prompt']!r}\n    pass\n"
    # HumanEval calls check(solution[entry]). Binding the official name as
    # parameter lets us run the MBPP assertions unchanged in the same sandbox.
    test = "\n".join(row["test_imports"]) + f"\ndef check({entry.name}):\n"
    test += textwrap.indent("\n".join(row["test_list"]), "    ")
    return {"prompt": prompt, "entry_point": entry.name, "test": test}


def load(path, selected=slice(6)):
    data = Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != CHECKSUM:
        raise ValueError("MBPP archive checksum mismatch")
    # Google's sanitized subset inherits the original split, with gaps in IDs.
    test = [row for row in json.loads(data) if 11 <= row["task_id"] <= 510]
    test.sort(key=lambda row: row["task_id"])
    return {f"mbpp-{row['task_id']}": adapt(row) for row in test[selected]}


def main(args):
    selections = {"prepare": slice(6), "prepare-extra": slice(6, 12), "prepare-holdout": slice(12, 15)}
    if len(args) == 2 and args[0] in selections:
        print(json.dumps(prepare(load(args[1], selections[args[0]]))))
        return 0
    if len(args) != 3 or args[0] != "check":
        raise ValueError("usage: mbpp.py prepare ARCHIVE | check ARCHIVE mbpp-N")
    row = load(args[1], slice(15))[args[2]]
    code = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(code) > MAX_BYTES:
        return 1
    try:
        source = code.decode("utf-8")
    except UnicodeDecodeError:
        return 1
    return run_checked(json.dumps([row["test"], row["entry_point"], source]).encode())


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, RuntimeError, SyntaxError, KeyError, AttributeError) as exc:
        print(f"MBPP unavailable: {exc}", file=sys.stderr)
        sys.exit(2)
