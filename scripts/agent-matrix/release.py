"""An additional frozen block. Use the same public archives, limits and grader."""
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
import humaneval
import mbpp


def tasks(directory):
    return {
        **humaneval.load(directory / "he.jsonl.gz", range(90, 94)),
        **mbpp.load(directory / "mbpp.json", slice(15, 19)),
    }


def check(row, source):
    payload = [row["test"], row["entry_point"], source]
    return humaneval.run_checked(json.dumps(payload).encode())


def verify(rows, directory):
    originals = {f"mbpp-{row['task_id']}": row["code"]
                 for row in json.loads((directory / "mbpp.json").read_bytes())}
    valid = True
    for name, row in rows.items():
        source = originals[name] if name in originals else row["prompt"] + row["canonical_solution"]
        reference = check(row, source)
        starter = check(row, row["prompt"])
        print(name, "reference", reference, "starter", starter)
        valid &= reference == 0 and starter == 1
    return 0 if valid else 1


def main(args):
    if len(args) not in (2, 3):
        raise ValueError("usage: release.py prepare|verify|check DATA [ID]")
    directory = Path(args[1])
    rows = tasks(directory)
    if args[0] == "prepare" and len(args) == 2:
        print(json.dumps(humaneval.prepare(rows)))
        return 0
    if args[0] == "verify" and len(args) == 2:
        return verify(rows, directory)
    if args[0] != "check" or len(args) != 3:
        raise ValueError("invalid action")
    code = sys.stdin.buffer.read(humaneval.MAX_BYTES + 1)
    if len(code) > humaneval.MAX_BYTES:
        return 1
    try:
        source = code.decode("utf-8")
    except UnicodeDecodeError:
        return 1
    return check(rows[args[2]], source)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, RuntimeError, SyntaxError, KeyError, AttributeError) as exc:
        print(f"Additional coding block unavailable: {exc}", file=sys.stderr)
        sys.exit(2)
