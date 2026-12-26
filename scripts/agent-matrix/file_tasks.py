"""Offline adapter for a small pinned BigCodeBench-Hard Complete subset.

The dataset is not distributed here. Never import a candidate, a reference
implementation or an upstream test suite into this process.
"""
import ast
import hashlib
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from file_sandbox import judge

DIGEST = "e577303935e47a6f379e18513b6e10f21e4f94d1dc4e751e913551c11357049f"
COUNTS = {19: 6, 454: 5, 765: 5, 771: 5, 777: 5, 800: 5, 854: 5, 906: 5, 928: 5, 963: 7, 971: 10, 988: 12}
# Keep the original candidate set in the digest. Before any client ran, the
# reference for 971 failed its file-timestamp assertion on empty files.
EXCLUDED = {"bcb-971"}
FIELDS = ("complete_prompt", "canonical_solution", "test", "entry_point", "task_id")
MAX_SIZE = 65536


def load(folder):
    rows = {}
    for start, n in ((0, 100), (100, 48)):
        page = folder / f"bcb-hard-{start}.json"
        if not page.is_file() or page.stat().st_size > 8 * 1024 * 1024:
            raise ValueError("Download both BigCodeBench-Hard v0.1.4 pages")
        info = json.loads(page.read_bytes())
        if info["num_rows_total"] != 148 or len(info["rows"]) != n:
            raise ValueError("Unexpected page size")
        for index, item in enumerate(info["rows"], start):
            row = item["row"]
            key = row["task_id"]
            if index != item["row_idx"] or key in rows or item["truncated_cells"]:
                raise ValueError("Missing or duplicate row")
            rows[key] = {k: row[k] for k in FIELDS}
    tasks = {f"bcb-{i}": rows[f"BigCodeBench/{i}"] for i in COUNTS}
    raw = json.dumps(list(tasks.values()), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    if hashlib.sha256((raw + "\n").encode()).hexdigest() != DIGEST:
        raise ValueError("BigCodeBench fixture digest mismatch")
    return tasks


def names(row):
    # Trusted, digest-pinned suite text only. Candidate text never reaches the AST parser.
    body = ast.parse(row["test"]).body
    cases = [n for n in body if isinstance(n, ast.ClassDef) and n.name == "TestCases"]
    result = [n.name for n in cases[0].body if isinstance(n, ast.FunctionDef) and n.name.startswith("test")]
    if len(cases) != 1 or len(set(result)) != COUNTS[int(row["task_id"].split("/")[1])]:
        raise ValueError("Changed test discovery")
    return result


def grade(row, solution):
    return judge(row["test"], names(row), solution)


def prepare(folder):
    return [{
        "id": key, "domain": "coding", "checks": len(names(row)),
        "files": {"solution.py": row["complete_prompt"]},
        "outputs": ["solution.py"],
        "prompt": ("Complete the function specified in solution.py. Preserve its signature and existing "
                   "module declarations. Use the Python standard library. Modify only solution.py. "
                   "Any file operations described in the specification must be implemented in the "
                   "function, not performed during this session.")
    } for key, row in load(folder).items() if key not in EXCLUDED]


def main(args):
    op, folder, *rest = args
    if op == "prepare":
        print(json.dumps(prepare(Path(folder))))
        return 0
    cases = load(Path(folder))
    if op == "check":
        if rest[0] in EXCLUDED:
            raise ValueError("Excluded by preflight")
        code = sys.stdin.buffer.read(MAX_SIZE + 1)
        if len(code) > MAX_SIZE:
            return 1
        return grade(cases[rest[0]], code.decode("utf-8"))
    if op not in ("verify", "preflight"):
        raise ValueError("Use prepare, check, verify or preflight")
    problems = []
    for key, row in cases.items():
        if op == "verify" and key in EXCLUDED:
            continue
        starter = row["complete_prompt"]
        reference = starter + row["canonical_solution"]
        passed = grade(row, reference) == 0
        rejected = grade(row, starter) == 1
        if not (passed and rejected):
            problems.append(key)
        print(key, len(names(row)), "reference", passed, "reject_stub", rejected, flush=True)
    return int(bool(problems))


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as exc:
        print(f"Isolated file evaluation unavailable: {type(exc).__name__}", file=sys.stderr)
        sys.exit(2)
