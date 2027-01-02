"""Longitudinal replay against the unmodified app server in a disposable home.

Production RPCs perform all mutations. A second, read-only SQLite connection
checks the physical catalog, including retired evidence and derivative indexes.
"""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile

SCOPE = [{"scopeType": "user", "scopeId": "soak"}]
EDITORS = ("Zed", "Vim", "Nova")
LANGUAGE = "以后用中文回复。"


class Host:
    def __init__(self, binary, home, *, data_dir=None):
        self.seq = 0
        self.proc = subprocess.Popen(
            [str(binary.resolve()), "--workspace", str(home), "--data-dir", str(data_dir or home / "data")],
            env={"PATH": os.environ.get("PATH", ""), "HOME": str(home), "TMPDIR": str(home)},
            cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8",
        )

    def call(self, method, **params):
        self.seq += 1
        print(json.dumps(dict(jsonrpc="2.0", id=self.seq, method=method, params=params), ensure_ascii=False),
              file=self.proc.stdin, flush=True)
        for line in self.proc.stdout:
            frame = json.loads(line)
            if frame.get("id") != self.seq:
                continue
            if "error" in frame:
                raise RuntimeError(f"Failed RPC {method}: {frame['error']['message']}")
            return frame["result"]
        raise RuntimeError("Unexpected app-server exit")

    def write(self, i, *messages):
        return self.call("memory.ingest", scopes=SCOPE, userMessages=messages,
                         sourceConversationId="soak", sourceSessionId=f"session-{i}")["entries"]

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        self.proc.stdout.close()


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def inspect_catalog(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        db.execute("BEGIN")

        def scalar(sql):
            return db.execute(sql).fetchone()[0]

        def count(table):
            return scalar(f"SELECT count(*) FROM {table}")

        n = count("memory_entries")
        counts = {"entries": n, "events": count("memory_events"), "receipts": count("memory_receipts"),
                  "answer_links": count("memory_answer_links"),
                  "max_answers_per_entry": scalar("SELECT coalesce(max(n),0) FROM (SELECT count(*) n FROM memory_answer_links GROUP BY entry_id)"),
                  "retired": count("memory_retired_runs"), "fts": count("memory_entries_fts"),
                  "embedding_documents": count("embedding_documents"), "jobs": count("embedding_jobs"),
                  "max_receipts_per_entry": scalar("SELECT max(n) FROM (SELECT count(*) n FROM memory_receipts GROUP BY entry_id)"),
                  "allocated_pages": scalar("PRAGMA page_count"), "free_pages": scalar("PRAGMA freelist_count"),
                  "page_bytes": scalar("PRAGMA page_size")}
        # The cap is per type for unpinned automatic records. The fixture
        # also has one protected pin, a language and an editor setting.
        counts["unpinned_by_type"] = dict(db.execute(
            "SELECT memory_type, count(*) FROM memory_entries WHERE origin='automatic' AND pinned=0 "
            "GROUP BY memory_type ORDER BY memory_type"))
        require(n <= 259 and max(counts["unpinned_by_type"].values()) <= 256,
                f"catalog limit exceeded: {counts}")
        require(counts["events"] <= 2048 and counts["retired"] <= 1024, "unbounded supporting data")
        require(counts["max_receipts_per_entry"] <= 16, "unbounded confirmation history")
        require(counts["max_answers_per_entry"] <= 16, "unbounded linked answer history")
        for table, key in (("memory_answer_links", "entry_id"), ("memory_receipts", "entry_id"), ("memory_entries_fts", "id"),
                           ("embedding_documents", "source_id")):
            require(not scalar(f"SELECT EXISTS(SELECT 1 FROM {table} x LEFT JOIN memory_entries e "
                               f"ON e.id=x.{key} WHERE e.id IS NULL)"), f"orphan in {table}")
            if table not in ("memory_receipts", "memory_answer_links"):
                require(scalar(f"SELECT count(DISTINCT {key}) FROM {table}") == n == count(table),
                        f"duplicate or missing source in {table}")
        require(not scalar("SELECT EXISTS(SELECT 1 FROM embedding_jobs j LEFT JOIN embedding_documents d "
                           "ON d.id=j.document_id WHERE d.id IS NULL)"), "orphan job")
        return counts
    finally:
        db.close()

def check_state(host, i, pinned):
    entries = host.call("memory.list", scopes=SCOPE, limit=1000)["entries"]
    require(any(e["id"] == pinned and e["pinned"] for e in entries), "protected record evicted")
    language = [e for e in entries if e.get("sourceText") == LANGUAGE]
    require(len(language) == 1, "repeated language preference not consolidated")
    editors = [e for e in entries if "编辑器" in e["summary"]]
    require(len(editors) == 1 and EDITORS[i % len(EDITORS)] in editors[0]["summary"], "stale editor")
    require(any(f"第{i}本书" in e["summary"] for e in entries), "new observations dropped")
    record = language[0]
    require(record["evidenceCount"] == i and record["revision"] == 1, "wrong confirmation count")
    require(editors[0]["revision"] == i, "wrong revision count")
    return {"pinned": True, "confirmed": record["evidenceCount"], "editor_revision": editors[0]["revision"],
            "visible": len(entries)}


def run(binary, turns):
    report = {"turns": turns, "replays": 0, "checkpoints": [], "reopened": False}
    with tempfile.TemporaryDirectory(prefix="memory-soak-") as root:
        home = Path(root)

        def start():
            host = Host(binary, home)
            host.call("initialize", capabilities={"platform": "desktop", "features": ["interactive"]})
            host.call("memory.preferences", searchMode="lexical")
            return host

        host = start()
        try:
            pinned = host.write(0, "我喜欢吃苹果。")[0]["id"]
            host.call("memory.pin", id=pinned, pinned=True)
            path, = home.rglob("memory.sqlite")
            for i in range(1, turns + 1):
                messages = (LANGUAGE, f"我的默认编辑器是 {EDITORS[i % len(EDITORS)]}。", f"我喜欢读第{i}本书。")
                host.write(i, *messages)
                if i % 97 == 0:
                    host.write(i, *messages)
                    report["replays"] += 1
                if i in (1, 128, 256, 512, 1024, 2048, 4096, 8192, turns):
                    item = {"turn": i, **check_state(host, i, pinned), **inspect_catalog(path)}
                    require(item["visible"] == item["entries"], "RPC and SQLite disagree")
                    report["checkpoints"].append(item)
        finally:
            host.close()
        host = start()
        try:
            final = {**check_state(host, turns, pinned), **inspect_catalog(path)}
            for key in final.keys() - {"allocated_pages", "free_pages"}:
                require(final[key] == report["checkpoints"][-1][key], f"changed {key} after restart")
            report["reopened"] = True
        finally:
            host.close()
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, default=Path("harness-rs/target/debug/worldbase-app-server"))
    parser.add_argument("--turns", type=int, default=4096)
    args = parser.parse_args()
    if args.turns < 1:
        parser.error("expected a positive turn count")
    print(json.dumps(run(args.bin, args.turns), indent=2))
