"""Reversible trace cleanup across production Electron and stock CLI entry points.

No personal profile. Old writers are emulated by fixture rows in the *temporary*
database. --go adds live, independent questions on both sides of the cleanup.
"""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time

from clients import Clients, answer, normalize, ordered, provider


def fixture(db, project):
    db.row_factory = sqlite3.Row
    entries = []
    for index, (kind, scope, steps, copies) in enumerate([
            ("project", project, "read_file -> edit -> verify", 28),
            ("project", project, "search_files -> read_file -> edit -> verify", 12),
            ("project", project, "read_file -> verify -> edit", 6),
            ("project", project, "read_file -> edit -> verify -> edit", 4),
            ("project", "other", "read_file -> edit -> verify", 5),
            ("agent", project, "read_file -> edit -> verify", 5)]):
        for i in range(copies):
            entries.append((f"auto_{index}_{i}", kind, scope, steps, "automatic", 0, "normal"))
    for key, origin, pinned, sensitivity in [
            ("manual", "manual", 0, "normal"), ("pinned", "automatic", 1, "normal"),
            ("private", "automatic", 0, "restricted"), ("unknown", "legacy", 0, "normal")]:
        entries.append((key, "project", project, "read_file -> edit -> verify", origin, pinned, sensitivity))
    # The older Electron stableId used signed 32-bit arithmetic and base 36.
    entries.append(("mem_57ne6o", "project", "alpha", "read_file -> edit", "legacy", 0, "normal"))
    for key, kind, scope, seq, origin, pinned, sensitivity in entries:
        prefix = "近期高频执行顺序: " if key == "mem_57ne6o" else "已完成的工具顺序: "
        db.execute("""INSERT INTO memory_entries(id,scope_type,scope_id,memory_type,title,summary,
                   details,tags_json,source_session_id,importance,confidence,pinned,origin,sensitivity,
                   created_at,updated_at) VALUES(?,?,?,'step','常用执行链路',?,
                   '该步骤来自已完成会话的工具执行顺序，可在相似任务中优先复用。',
                   '["workflow","tools"]',?,0.72,0.7,?,?,?,'2026-09-01','2026-09-01')""",
                   (key, kind, scope, prefix + seq, "turn_" + key, pinned, origin, sensitivity))
    db.execute("""INSERT INTO memory_entries_fts(id,title,summary,details,tags)
                  SELECT id,title,summary,details,tags_json FROM memory_entries WHERE title='常用执行链路'""")
    db.commit()


def rows(db):
    return [tuple(row) for row in db.execute("SELECT * FROM memory_entries ORDER BY id")]


def exercise(c, backend, live):
    path = c.profile / "agent-memory" / "memory.sqlite"
    assert path.is_file() and path.resolve().is_relative_to(c.home)
    assert "WORLDBASE_HOME" not in c.env

    def desktop(action):
        c.signal({"traces": action})
        result = c.wait(f"reply-{c.i-1}.json", 60)
        if isinstance(result, dict) and result.get("error"):
            raise RuntimeError(result["error"])
        return result

    def cli(*args):
        p = subprocess.run([c.cli, *args], env=c.env, capture_output=True, text=True, cwd=c.work, timeout=90)
        if p.returncode:
            raise RuntimeError(p.stderr[-500:])
        return json.loads(p.stdout)

    def terminal(*args):
        return cli("memory", "organize", *args, "--json")

    delivered = []

    def ask(client, text, expected=("松果", "白桦")):
        trace = backend[2]
        trace.clear()
        response = c.query(client, text)
        assert trace.counts()["served"] and not c.last_memory_flags
        if text == q:
            initial = next(wire for wire, n in trace if n and normalize(text) in normalize(wire))
            delivered.append(ordered(initial, expected))
        return response

    with contextlib.closing(sqlite3.connect(path)) as db:
        assert rows(db) == []
        project = "folder-" + "".join(chr(97 + int(h, 16)) for h in hashlib.sha256(
            str(c.work).encode()).hexdigest()[:32])
        fixture(db, project)
        print("fixture ready", flush=True)
        q = "这个项目的发布流程分哪两步？只按顺序回答两个代号。如果没有记录，只回答未知。"
        declaration = "本项目的发布流程是先核对松果，再复核白桦。"
        def observe(i):
            return cli("rpc", "memory.ingest", json.dumps(dict(
                userMessages=[declaration], targetProjectId=project,
                sourceSessionId=f"synthetic-{i}", sourceConversationId=f"synthetic-{i}",
                scopes=[dict(scopeType="project", scopeId=project)],
                toolNames=["read_file", f"test_{i}", "verify"]), ensure_ascii=False))
        answers = []
        if live:
            ask("desktop", declaration)
            answers.append(ask("cli", q))
            answers.append(ask("desktop", q))
        else:
            observe(0)
        print("workflow ready", flush=True)
        before = rows(db)
        assert len(before) == 66, len(before)
        ids = desktop("list")
        assert len(ids) == 66
        def data_version():
            return db.execute("PRAGMA data_version").fetchone()[0]

        version = data_version()
        report = desktop("preview")
        assert report == terminal("preview")
        assert report["archived"] == 61 and report["protected"] == 4, report
        assert len(report["groups"]) == 7 and report["duplicates"] == 54
        assert sorted(g["count"] for g in report["groups"]) == [1, 4, 5, 5, 6, 12, 28]
        assert sum(g["similar"] for g in report["groups"]) == 2
        assert terminal("preview", "--agent")["archived"] == 5
        assert terminal("preview", "--project", project)["archived"] == 50
        stats = [61, 54, 7]
        assert desktop("open")["stats"] == stats
        assert desktop("cancel")["stats"] == stats
        assert data_version() == version and before == rows(db), "preview wrote to the catalog"
        print("read-only preview and cancel verified", flush=True)
        assert desktop("apply")["history"] == 1
        bid = terminal("history")["history"][0]["batchId"]
        assert terminal("inspect", "--batch-id", bid)["groups"] == report["groups"]
        assert len(desktop("list")) == 5
        assert db.execute("SELECT COUNT(*) FROM memory_entries_fts").fetchone()[0] == 5
        empty = terminal("preview")
        assert empty["duplicates"] == empty["archived"] == 0
        noop = terminal("apply", "--token", empty["token"])
        assert noop["history"] == empty["history"]
        assert terminal("undo", "--batch-id", bid)["archived"] == 61
        assert rows(db) == before and desktop("list") == ids
        print("desktop → CLI, all source fields restored", flush=True)
        new = terminal("preview")
        applied = terminal("apply", "--token", new["token"])
        assert applied["archived"] == 61 and len(desktop("list")) == 5
        assert desktop("refresh")["history"] == 1
        assert desktop("inspect")["archive"] == 7
        assert desktop("undo")["stats"] == stats
        assert terminal("history")["history"] == []
        assert rows(db) == before and desktop("list") == ids
        print("CLI → desktop, all source fields restored", flush=True)
        assert desktop("apply")["history"] == 1
        for i in range(1, 25):
            observe(i)
        assert len(desktop("list")) == 5
        assert len(rows(db)) == len(before)
        assert terminal("preview")["archived"] == 0
        workflow, = db.execute("SELECT evidence_count FROM memory_entries WHERE title<>'常用执行链路'")
        assert workflow[0] == 25, workflow[0]
        if live:
            desktop("close")
            answers.append(ask("cli", q))
            answers.append(ask("desktop", q))
        correct = [answer(text, ["松果", "白桦"], []) for text in answers]
        revised = None
        if live:
            # Replace the procedure from the other client. An exact answer to
            # the old question would now be stale, even if it was right above.
            ask("cli", "本项目的发布流程是先核对山雀，再复核云杉。")
            update = ask("desktop", q, ("山雀", "云杉"))
            revised = answer(update, ["山雀", "云杉"], ["松果", "白桦"])
            assert len(rows(db)) == len(before) and len(desktop("list")) == 5
        print(json.dumps(dict(
            initial=len(before), eligible=report["archived"], duplicates=report["duplicates"],
            groups=len(report["groups"]), protected=report["protected"], active=len(desktop("list")),
            observationsAdded=24, additionalRows=len(rows(db))-len(before), evidence=workflow[0],
            restored=[61, 61], initialPrompt=delivered, correct=correct, revised=revised)))
        if live:
            assert correct == [True] * 4 and delivered == [True] * 5 and revised


def volume(binaries):
    """One cold CLI invocation per action, including normal application startup."""
    with tempfile.TemporaryDirectory(prefix="wb-memory-volume-") as directory:
        root = Path(directory).resolve()
        env = dict(PATH=os.environ["PATH"], HOME=str(root), USERPROFILE=str(root), APPDATA=str(root),
                   TMPDIR=str(root), NO_COLOR="1")
        elapsed = []

        def run(*args):
            start = time.perf_counter()
            proc = subprocess.run([binaries / "worldbase", "memory", *args, "--json"], cwd=root, env=env,
                                  text=True, check=True, capture_output=True, timeout=90)
            elapsed.append(round(time.perf_counter() - start, 3))
            return json.loads(proc.stdout)

        run()
        path, = root.rglob("memory.sqlite")
        assert path.resolve().is_relative_to(root)
        with contextlib.closing(sqlite3.connect(path)) as db:
            db.executemany("""INSERT INTO memory_entries(id,scope_type,scope_id,memory_type,title,summary,
                details,tags_json,source_session_id,importance,confidence,pinned,origin,created_at,updated_at)
                VALUES(?,'project',?,'step','常用执行链路',?,
                '该步骤来自已完成会话的工具执行顺序，可在相似任务中优先复用。','["workflow","tools"]',
                ?,0.72,0.7,0,'automatic','2026-09-01','2026-09-01')""",
                [(f"sample_{i}", f"demo-{i//1024}", f"已完成的工具顺序: read_file -> edit -> verify_{i%10}",
                  f"turn_{i}") for i in range(2048)])
            db.commit()
            before = rows(db)
            preview = run("organize", "preview")
            assert (preview["archived"], preview["duplicates"], len(preview["groups"])) == (2048, 2028, 20)
            saved = run("organize", "apply", "--token", preview["token"])
            assert db.execute("SELECT COUNT(*) FROM memory_entries WHERE status='active'").fetchone()[0] == 0
            assert db.execute("SELECT COUNT(*) FROM memory_entries_fts").fetchone()[0] == 0
            run("organize", "undo", "--batch-id", saved["history"][0]["batchId"])
            assert rows(db) == before
            assert run("organize", "preview")["groups"] == preview["groups"]
            print(json.dumps(dict(eligible=2048, duplicates=2028, groups=20, seconds=dict(
                preview=elapsed[1], apply=elapsed[2], undo=elapsed[3], previewAgain=elapsed[4]))))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--go", action="store_true")
    mode.add_argument("--volume", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    if args.volume:
        return volume(args.bin.resolve())
    offline = ("http://127.0.0.1:1/v1", "unused-loopback", [], lambda: True)
    with (provider() if args.go else contextlib.nullcontext(offline)) as backend:
        with tempfile.TemporaryDirectory(prefix="wb-memory-") as directory:
            c = Clients(Path(directory).resolve(), backend[0], backend[1], args.bin.resolve(), backend[3])
            try:
                c.start()
                exercise(c, backend, args.go)
            finally:
                c.close()


if __name__ == "__main__":
    main()
