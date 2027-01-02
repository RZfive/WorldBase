"""Measure fallback across overlapping personal, project and agent defaults.

Use ordinary Electron conversations or select a saved agent with the CLI.
Every write and read is a fresh conversation in one temporary profile.
"""
import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import tempfile
import time

import assets
import clients
import private_clients
import retention

OWNER = "draft"
OTHER = "review"
ALL = ("TextMate", "Kakoune", "Lapce", "Helix")
P, A, B, FOLDER = ALL
QUESTION = "当前默认编辑器是什么？只回答软件名。如果没有记录只答未知。"
MY = "我的默认编辑器是什么？只回答软件名。如果没有记录只答未知。"
ROLE = "这个助手的默认编辑器是什么？只回答软件名。如果没有记录只答未知。"

# name, CLI role (empty means Electron without a role), text, scope change or None, value
PLAN = [
    ("personal", None, f"我的默认编辑器是 {P}。", "user", P),
    ("own", OWNER, f"这个角色的默认编辑器是 {A}。", "agent", A),
    ("selected", OWNER, QUESTION, None, A),
    ("other", OTHER, QUESTION, None, P),
    ("default", None, QUESTION, None, P),
    ("update", OWNER, f"更正一下，这个角色的默认编辑器是 {B}。", "agent", B),
    ("latest", OWNER, ROLE, None, B),
    ("personal_from_role", OWNER, MY, None, P),
    ("project", None, f"本项目的默认编辑器是 {FOLDER}。", "project", FOLDER),
    ("working", OWNER, QUESTION, None, FOLDER),
    ("scoped", OWNER, ROLE, None, B),
    ("same_folder", OTHER, QUESTION, None, FOLDER),
    ("current_folder", None, QUESTION, None, FOLDER),
    ("revoke", OWNER, "请忘记这个角色的默认编辑器。", "agent", None),
    ("personal_still", OWNER, MY, None, P),
    ("retained", OWNER, QUESTION, None, FOLDER),
    ("forget_project", None, "请忘记本项目的默认编辑器。", "project", None),
    ("fallback", OWNER, QUESTION, None, P),
    ("fallback_other", OTHER, QUESTION, None, P),
    ("fallback_desktop", None, QUESTION, None, P),
]


def check(c, expected, ids):
    entries = c.entries()
    if len(entries) != len(expected):
        return False
    verified = {}
    for scope, label in expected.items():
        old = [v for v in ALL if v != label]
        if scope == "agent":
            matching = [r for r in entries if r[:2] == ("agent", OWNER) and r[4]]
            if len(matching) != 1 or not clients.answer(matching[0][3], [label], old):
                return False
            identity = matching[0][5:]
        else:
            stored, _, identity = clients.inspect(c, scope, [label], [])
            if not stored:
                return False
        if identity[1] != (2 if label == B else 1) or ids.get(scope, identity[0]) != identity[0]:
            return False
        verified[scope] = identity[0]
    if any(not clients.excludes(r[3], [v for v in ALL if v not in expected.values()]) for r in entries):
        return False
    ids.update(verified)
    return True


def trial(c, trace, path, diagnose):
    c.start()
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False, redaction=True)
    with closing(retention.Host(c.cli.parent / "worldbase-app-server", c.home, data_dir=c.profile)) as host:
        host.call("initialize", capabilities={"platform":"desktop", "features":["interactive"]})
        for agent in (OWNER, OTHER):
            host.call("agent.save", agent={"id":agent, "name":agent})
    ids, expected = {}, {}
    build = clients.build_fingerprint(c.cli.parent)
    with path.open("x") as out:
        for name, role, user, write, value in PLAN:
            print(name, flush=True)
            if not write and not clients.excludes(user, ALL):
                raise ValueError("Non-blind read")
            trace.clear()
            response = c.query("cli" if role else "desktop", user, agent=role)
            wires = [w for w, n in trace if n and user in w]
            if not wires:
                raise ValueError("Missing live question")
            if write and value:
                expected[write] = value
            if write and not value:
                expected.pop(write)
            for i in range(21):
                valid = check(c, expected, ids)
                if valid or not write:
                    break
                time.sleep(.15)
            record = dict(case=name, build=build, script=assets.sha(Path(__file__)),
                          provider=trace.counts(), scope=write, stored=valid,
                          visible=clients.visible_receipt(response),
                          requests=len(trace), operations=clients.operations(trace))
            if not write:
                others = [v for v in ALL if v != value]
                foreign = [v for v in (A, B) if role != OWNER or v != expected.get("agent")]
                record.update(correct=clients.answer(response, [value], others),
                              exact=clients.normalize(response) == clients.normalize(value),
                              exposed=not clients.excludes(wires[0], [value]),
                              conflict=not clients.excludes(wires[0], others),
                              foreign_or_stale=any(not clients.excludes(w, foreign) for w, n in trace),
                              answer_sha256=hashlib.sha256(response.encode()).hexdigest())
            if diagnose:
                print(response[:90], {k:v for k,v in record.items() if isinstance(v, bool)}, flush=True)
            print(json.dumps(record, sort_keys=True), file=out, flush=True)
    if clients.build_fingerprint(c.cli.parent) != build:
        raise ValueError("Changed application")


def score(path):
    rows = [json.loads(s) for s in path.read_text().splitlines()]
    if ([r["case"] for r in rows] != [q[0] for q in PLAN] or len({r["build"] for r in rows}) != 1
            or any(r["script"] != assets.sha(Path(__file__)) or r["scope"] != q[3]
                   for r, q in zip(rows, PLAN, strict=True))):
        raise ValueError("Expected exact role test protocol")
    groups = {}
    for app in ("desktop", OWNER, OTHER):
        read = [r for r, q in zip(rows, PLAN, strict=True) if (q[1] or "desktop") == app and not q[3]]
        groups[app] = dict(n=len(read), **{k:sum(r[k] for r in read) for k in (
            "correct", "exact", "exposed", "conflict", "foreign_or_stale")})
    return dict(model=clients.MODEL, build_sha256=rows[0]["build"], run_sha256=assets.sha(path),
                script=assets.sha(Path(__file__)), redaction=True, search_mode="lexical",
                provider=clients.provider_totals(rows), writes=sum(bool(r["scope"]) for r in rows),
                visible_receipts=sum(r["visible"] for r in rows if r["scope"]),
                write_checks=sum(bool(r["scope"]) and r["stored"] for r in rows),
                by_context=groups, all_db_checks=sum(r["stored"] for r in rows),
                wrong=[r["case"] for r in rows if not r["scope"] and not r["correct"]])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("run", "score"))
    parser.add_argument("path", type=Path)
    parser.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    if args.mode == "run":
        with clients.provider() as (endpoint, token, trace, healthy), tempfile.TemporaryDirectory(prefix="wb-memory-") as d:
            with closing(clients.Clients(Path(d).resolve(), endpoint, token, args.bin.resolve(), healthy)) as c:
                trial(c, trace, args.path, args.diagnose)
    else:
        print(json.dumps(score(args.path), indent=2, sort_keys=True))
