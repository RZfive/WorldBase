"""Open a disposable database made by the previous app server with the new one.

Uses supported RPC calls for every mutation. No real profile, pre-generated
database, migration SQL, service credentials or network access is needed.
"""
import argparse
from contextlib import closing, contextmanager
import json
from pathlib import Path
import sqlite3
import tempfile

from assets import sha
from retention import Host, require, SCOPE

PROJECTS = ("north", "south")
TEXTS = (
    "记住，本项目发布前先核对图标。",
    "请记住，本项目发布前先核对图标！",
    "记下，本项目发布前先核对图标。",
    "请记住，本项目发布前先更新说明。",
    "记住，本项目用 npm。",
    "纠正一下，本项目改用 pnpm。",
)


@contextmanager
def server(binary, home):
    with closing(Host(binary, home)) as host:
        host.call("initialize", capabilities={"platform": "desktop", "features": ["interactive"]})
        yield host


def scope(project):
    return [dict(scopeType="project", scopeId=project)]


def put(host, project, sequence, text):
    entries = host.call("memory.ingest", scopes=scope(project), targetProjectId=project,
                        userMessages=[text], sourceConversationId=f"{project}-c-{sequence}",
                        sourceSessionId=f"{project}-s-{sequence}")["entries"]
    value, = entries
    return value


def read(host, scopes):
    rows = host.call("memory.list", scopes=scopes, limit=100)["entries"]
    require(len({e["id"] for e in rows}) == len(rows), "Duplicate IDs in memory list")
    return {e["id"]: e for e in rows}


def stable(rows):
    return {k: [e[x] for x in ("summary", "status", "origin", "pinned", "evidenceCount", "revision",
                                "scopeType", "scopeId")] for k, e in rows.items()}


def verify(host, ids, expected):
    result = []
    for project, count in zip(PROJECTS, expected, strict=True):
        rows = read(host, scope(project))
        require(set(rows) == set(ids[project]), "Source IDs or scope changed")
        active = [row for row in rows.values() if row["status"] == "active"]
        winners = [row for row in active if "图标" in row["summary"]]
        require(len(winners) == 1 and winners[0]["id"] == ids[project][2]
                and winners[0]["evidenceCount"] == count, "Wrong winner or evidence count")
        require(all(rows[k]["status"] == "superseded" for k in ids[project][:2]), "Duplicate is still active")
        require(len(active) == 3 and {r["summary"] for r in active if "图标" not in r["summary"]}
                == {TEXTS[3], TEXTS[5]}, "Lost a distinct step or revived an old tool")
        result.append(stable(rows))
    return result


def run(previous, current):
    require(sha(previous) != sha(current), "Two different builds are required")
    with tempfile.TemporaryDirectory(prefix="wb-memory-upgrade-") as tmp:
        home = Path(tmp).resolve()
        with server(previous, home) as old:
            ids = {}
            for project in PROJECTS:
                ids[project] = [put(old, project, i, text)["id"] for i, text in enumerate(TEXTS)]
                entries = read(old, scope(project))
                require(len(entries) == 5 and all(r["status"] == "active" for r in entries.values())
                        and len(set(ids[project])) == 5, "Legacy app did not produce the expected pile")
            pin = old.write("pin", "我喜欢吃苹果。")[0]["id"]
            old.call("memory.pin", id=pin, pinned=True)
            old.write("language", "以后用中文回复。")
            old.call("memory.save", title="布局", summary="保持横向排版", scopeType="user",
                     scopeId=SCOPE[0]["scopeId"], memoryType="knowledge")
            user = read(old, SCOPE)
            require(len(user) == 3 and user[pin]["pinned"] and
                    sum(e["origin"] == "manual" for e in user.values()) == 1, "Invalid controls")
            # This schema did not have revisions. Existing rows start at 1.
            protected = stable({k: {"revision": 1, **r} for k, r in user.items()})
        db, = home.rglob("memory.sqlite")
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            require(not conn.execute("SELECT 1 FROM sqlite_master WHERE name='memory_maintenance'").fetchone(),
                    "Already upgraded")
        with server(current, home) as new:
            require(stable(read(new, SCOPE)) == protected, "Personal controls changed on upgrade")
            require(new.call("memory.preferences")["cliHistory"] is False, "Implicit history grant")
            first = verify(new, ids, [3, 3])
            for p in PROJECTS:
                for i in range(3):
                    put(new, p, i, TEXTS[i])
            require(verify(new, ids, [3, 3]) == first, "Replay duplicated old evidence")
            put(new, PROJECTS[0], len(TEXTS), TEXTS[0])
            updated = verify(new, ids, [4, 3])
            new.call("memory.preferences", updateMemory=False)
        with server(current, home) as restart:
            require(stable(read(restart, SCOPE)) == protected, "Protected data changed on restart")
            require(verify(restart, ids, [4, 3]) == updated, "Non-idempotent upgrade")
            prefs = restart.call("memory.preferences")
            require(prefs["updateMemory"] is False and prefs["cliHistory"] is False, "Settings reset")
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            require(conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "SQLite integrity")
            require(conn.execute("SELECT count(*) FROM memory_entries").fetchone()[0] == 13,
                    "Records outside the expected catalog")
    return dict(previous_sha256=sha(previous), current_sha256=sha(current), projects=len(PROJECTS),
                project_rows_retained=10, active_before=10, active_after=6, personal_unchanged=3,
                evidence_at_upgrade=[3, 3], replayed=6, evidence_after_replay=[3, 3],
                evidence_after_new_confirmation=[4, 3], history_granted=False,
                settings_persisted=True, idempotent_reopen=True, sqlite_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", required=True, type=Path)
    parser.add_argument("--current", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.previous.resolve(), args.current.resolve()), indent=2))
