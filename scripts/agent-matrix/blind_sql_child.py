"""Runs via sandbox-exec only. Read one locked database. Return result digests only."""
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import resource
import sqlite3
import sys


def require(value):
    if not value:
        raise ValueError("SQL verification failed")


def quote(name):
    return '"' + name.replace('"', '""') + '"'


def normalize(x):
    if isinstance(x, (int, float)):
        require(math.isfinite(x))
        return ["number", format(x, ".11g") if x else "0"]
    require(x is None or isinstance(x, str) and len(x) < 8192)
    return x


def observe(db, stmt, tables):
    # Queries may read only benchmark tables and use pure SQL functions.
    pure = {"abs", "avg", "coalesce", "count", "glob", "group_concat", "ifnull", "instr",
            "length", "like", "lower", "ltrim", "max", "min", "nullif", "replace", "round",
            "rtrim", "substr", "substring", "sum", "total", "trim", "typeof", "upper", "iif",
            "rank", "dense_rank", "row_number", "first_value", "last_value", "lag", "lead"}

    def check(action, a, b, schema, source):
        if action == sqlite3.SQLITE_SELECT or action == 33:  # SQLITE_RECURSIVE
            return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_READ and (a or "").lower() in tables and schema in ("main", None):
            return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_FUNCTION and (b or "").lower() in pure:
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY

    db.execute("PRAGMA query_only=ON")
    ticks = 0

    def limit():
        nonlocal ticks
        ticks += 1
        return int(ticks > 5000)

    db.set_progress_handler(limit, 1000)
    db.set_authorizer(check)
    rows = Counter()
    cur = db.execute(stmt)
    width = len(cur.description)
    require(1 <= width <= 12)
    for i, row in enumerate(cur):
        require(i < 1000)
        item = json.dumps([normalize(x) for x in row], separators=(",", ":")).encode()
        rows[hashlib.sha256(item).hexdigest()] += 1
    raw = json.dumps([width, sorted(rows.items())], separators=(",", ":")).encode()
    return {"count": sum(rows.values()), "columns": width, "digest": hashlib.sha256(raw).hexdigest()}


def variation(db, plan, turn):
    # Compute membership before deletion. Some source databases already have
    # dangling references. Only cascade from a row that actually disappears.
    name, residue = turn
    removed = {t: set() for t in plan["tables"]}
    removed[name].update(i for i, in db.execute(
        "SELECT rowid FROM " + quote(name) + " WHERE rowid % 3 = ?", (residue,)))
    edges = []
    for left, a, right, b in plan["keys"]:
        q, col, ref, key = map(quote, (left, a, right, b))
        edges.append((left, right, list(db.execute(
            f"SELECT a.rowid, b.rowid FROM {q} AS a JOIN {ref} AS b ON a.{col} = b.{key}"))))
    for _ in range(len(removed) + 1):
        start = sum(map(len, removed.values()))
        for left, right, links in edges:
            removed[left].update(i for i, parent in links if parent in removed[right])
        if sum(map(len, removed.values())) == start:
            for relation, ids in removed.items():
                db.executemany("DELETE FROM " + quote(relation) + " WHERE rowid = ?", ((i,) for i in ids))
            return
    raise ValueError("Cyclic database")


def main():
    require(sys.flags.isolated and sys.flags.no_site and sys.argv == ["-c"])
    for k, limit in [(resource.RLIMIT_CPU, 4), (resource.RLIMIT_CORE, 0),
                     (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_NOFILE, 32)]:
        resource.setrlimit(k, (limit, limit))
    filename, plan, stmt, turns = json.load(sys.stdin)
    require(len(stmt.encode()) <= 16384 and 1 <= len(turns) <= 128)
    file = Path(filename)
    src = sqlite3.connect(file.as_uri() + "?mode=ro&immutable=1", uri=True)
    cur = src.execute
    cur("PRAGMA trusted_schema=OFF")
    cur("PRAGMA temp_store=MEMORY")
    require(cur("PRAGMA hard_heap_limit=67108864").fetchone()[0] <= 67108864)
    require(not cur("SELECT name FROM sqlite_master WHERE type IN ('trigger', 'view')").fetchall())
    require(not cur("SELECT name FROM sqlite_master WHERE upper(sql) LIKE '%VIRTUAL TABLE%'").fetchall())
    actual = {t.lower() for t, in cur("SELECT name FROM sqlite_master WHERE type='table'")
              if not t.lower().startswith("sqlite_")}
    require(actual == {t.lower() for t in plan["tables"]})
    for name, cols in plan["tables"].items():
        schema = cur("PRAGMA table_info(" + quote(name) + ")").fetchall()
        require([r[1].lower() for r in schema] == [c.lower() for c in cols])
    os.write(1, b"R")
    results = []
    for turn in turns:
        db = sqlite3.connect(":memory:")
        try:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=MEMORY")
            src.backup(db)
            if turn:
                variation(db, plan, turn)
            results.append(observe(db, stmt, actual))
        finally:
            db.close()
    src.close()
    os.write(1, json.dumps(results).encode())


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.exit(1)
