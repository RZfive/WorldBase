"""Small Spider validation adaptation. Only an isolated child executes SQL."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from humaneval import PROFILE, sandbox_command
from maintenance import require

PIN = Path(__file__).with_name("blind-sql.lock.json")
CHILD = PIN.with_name("blind_sql_child.py").read_text()
DB = "43af96930212a8a6991d28bb477018363af88720"
TABLES = "e97acc546ecbee8fa27fa8dbf025ef61493a876c"
SEED = "wb-1214-holdout-v1:"
LIMIT = 4194304


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def materials(root):
    schemas = json.loads((root / "raw/spider-tables.json").read_bytes())
    rows = {}
    for start in range(0, 1100, 100):
        page = json.loads((root / "raw" / f"spider-val-{start}.json").read_bytes())["rows"]
        for item in page:
            require(not item["truncated_cells"], "Incomplete validation page")
            rows[item["row_idx"]] = {k: item["row"][k] for k in ("db_id", "query", "question")}
    require(set(rows) == set(range(1034)), "Validation indices differ")
    return {s["db_id"]: s for s in schemas}, rows


def structure(schema):
    tables = schema["table_names_original"]
    cols = schema["column_names_original"]
    types = schema["column_types"]
    pks = schema["primary_keys"]
    keys = [[tables[cols[a][0]], cols[a][1], tables[cols[b][0]], cols[b][1]]
            for a, b in schema["foreign_keys"]]
    index, lines = {}, []
    for i, table in enumerate(tables):
        index[table] = [col for t, col in cols if t == i]
        spec = [f"{name} ({types[j]}{' primary key' if j in pks else ''})"
                for j, (t, name) in enumerate(cols) if t == i]
        lines.append(table + ": " + ", ".join(spec))
    lines.extend(f"{l}.{a} -> {r}.{b}" for l, a, r, b in keys)
    return {"tables": index, "keys": keys}, "\n".join(lines) + "\n"


def database(root, name):
    require(re.fullmatch(r"[A-Za-z0-9_]+", name), "Invalid database")
    return root / "db" / (name + ".sqlite")


def execute(source, schema, query, turns):
    require(source.stat().st_size <= LIMIT and 0 < len(query.encode()) <= 16384, "Input size")
    base = sandbox_command()
    pos = base.index("-p")
    require(base[pos + 1] == PROFILE, "Wrong sandbox")
    with tempfile.TemporaryDirectory(prefix="wb-held-sql-", dir="/private/tmp") as tmp:
        folder = Path(tmp).resolve(strict=True)
        path = folder / "data.sqlite"
        shutil.copyfile(source, path)
        plus = """
(allow file-read-metadata file-test-existence (path-ancestors (param "DB")))
(allow file-read* file-test-existence (literal (param "DB")))
"""
        args = base[:pos] + ["-D", "DB=" + str(path), "-p", PROFILE + plus] + base[pos + 2:-1] + [CHILD]
        try:
            run = subprocess.run(args, cwd=folder, env={"LANG": "en_US.UTF-8"}, timeout=8,
                                 input=encode([str(path), schema, query, turns]), stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            return None
    require(run.stdout.startswith(b"R"), "Database or sandbox preflight failed")
    if run.returncode != 0:
        return None
    rows = json.loads(run.stdout[1:])
    require(len(rows) == len(turns), "Incorrect result count")
    return rows


def eligible(query):
    text = " ".join(query.upper().split())
    return (re.search(r"\bJOIN\b", text) and
            re.search(r"\b(?:HAVING|INTERSECT|EXCEPT|NOT IN|UNION)\b|\(\s*SELECT\b", text) and
            not re.search(r"\b(?:LIMIT|ORDER BY)\b", text))


def candidates(root):
    schemas, rows = materials(root)
    sources = {}
    for i in sorted(rows, key=lambda j: sha((SEED + "spider-val-" + str(j)).encode())):
        row = rows[i]
        if eligible(row["query"]):
            sources.setdefault(row["db_id"], []).append(i)
    return schemas, rows, sources


def variants(source, schema, query):
    # Test all single-table removals in a fixed order. Select two different
    # subsets, requiring at least one answer distinct from the original.
    turns = [None] + [[t, residue] for t in schema["tables"] for residue in range(3)]
    results = execute(source, schema, query, turns)
    if not results or not 1 <= results[0]["count"] <= 128:
        return None
    selected = [0]
    for i, result in enumerate(results[1:], 1):
        if result not in [results[j] for j in selected]:
            selected.append(i)
            if len(selected) == 3:
                break
    if len(selected) == 1:
        return None
    if len(selected) == 2:
        # In singleton outputs split the same relation a second way.
        other = [turns[selected[1]][0], (turns[selected[1]][1] + 1) % 3]
        selected.append(turns.index(other))
    return {"turns": [turns[i] for i in selected], "expected": [results[i] for i in selected]}


def enroll(root):
    schemas, items, pool = candidates(root)
    cases, rejected = {}, {}
    for db, ids in pool.items():
        file = database(root, db)
        if not file.exists() or file.stat().st_size > LIMIT:
            rejected[db] = "absent-or-size"
            continue
        schema, _ = structure(schemas[db])
        for idx in ids:
            row = items[idx]
            task = f"spider-val-{idx}"
            try:
                selected = variants(file, schema, row["query"])
            except ValueError as e:
                print("incompatible", db, str(e), flush=True)
                rejected[db] = "database-preflight"
                break
            if not selected:
                rejected[task] = "empty-large-or-invariant"
                continue
            cases[task] = {"index": idx, "db": db, "data": sha(encode(row)), "schema": sha(encode(schemas[db])),
                           "sqlite": sha(file.read_bytes()), **selected}
            print("verified", db, task, [r["count"] for r in selected["expected"]], flush=True)
            break
        if len(cases) == 8:
            break
    require(len(cases) == 8, "Insufficient eligible databases")
    with PIN.open("x") as f:
        json.dump({"database": DB, "tables": TABLES, "seed": SEED, "cases": cases,
                   "excluded": rejected}, f, indent=2)
        f.write("\n")


def lookup(root, task, lock, schemas, rows):
    row = rows[lock["index"]]
    db = row["db_id"]
    require(task == "spider-val-" + str(lock["index"]) and db == lock["db"], "Wrong case")
    require(sha(encode(row)) == lock["data"] and sha(encode(schemas[db])) == lock["schema"], "Changed input")
    path = database(root, db)
    require(sha(path.read_bytes()) == lock["sqlite"], "Database changed")
    schema, text = structure(schemas[db])
    return path, schema, text, row


def main(action, root, task=None, work=None):
    root = Path(root).resolve(strict=True)
    if action == "enroll":
        return enroll(root)
    schemas, rows = materials(root)
    cases = json.loads(PIN.read_text())["cases"]
    if action == "grade":
        lock = cases[task]
        path, schema, text, row = lookup(root, task, lock, schemas, rows)
        file = Path(work) / "answer.sql"
        require(file.is_file() and not file.is_symlink() and file.stat().st_size <= 16384, "SQL file required")
        try:
            sql = file.read_bytes().decode("utf-8-sig")
        except UnicodeDecodeError:
            sql = ""
        result = execute(path, schema, sql, lock["turns"]) if sql.strip() else None
        print("pass" if result == lock["expected"] else "tests")
        return
    tasks = []
    require(action in {"tasks", "verify"}, "Unknown action")
    for key, lock in cases.items():
        path, schema, text, row = lookup(root, key, lock, schemas, rows)
        if action == "verify":
            require(execute(path, schema, row["query"], lock["turns"]) == lock["expected"], "Reference failed")
            require(execute(path, schema, "SELECT 1", lock["turns"]) != lock["expected"], "Constant passed")
            require(execute(path, schema, "PRAGMA database_list", [None]) is None, "Untrusted pragma")
            require(execute(path, schema, "SELECT load_extension('invalid')", [None]) is None, "Extension")
            print("verified", key, flush=True)
        tasks.append({"id": key, "question": row["question"], "schema": text})
    if action == "tasks":
        print(json.dumps(tasks))


if __name__ == "__main__":
    main(*sys.argv[1:])
