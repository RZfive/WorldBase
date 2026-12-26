"""Verify the pinned reference solutions in the same sandbox as candidates."""

import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
import humaneval
import mbpp


def verify(name, row, source):
    payload = [row["test"], row["entry_point"], source]
    code = humaneval.run_checked(json.dumps(payload).encode())
    print(name, "pass" if code == 0 else f"failed ({code})")
    return code == 0


def main():
    data = Path(__file__).resolve().parents[2] / ".tmp/agent-matrix"
    rows = humaneval.load(data / "he.jsonl.gz", humaneval.IDS + humaneval.EXTRA_IDS + humaneval.HOLDOUT_IDS)
    results = [verify(name, row, row["prompt"] + row["canonical_solution"]) for name, row in rows.items()]
    path = data / "mbpp.json"
    rows = mbpp.load(path, slice(15))
    originals = {f"mbpp-{row['task_id']}": row["code"] for row in json.loads(path.read_bytes())}
    results.extend(verify(name, row, originals[name]) for name, row in rows.items())
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
