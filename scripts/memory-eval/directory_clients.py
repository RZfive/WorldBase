"""End-to-end first-file decisions on projected Git tasks.

Each arm gets the same temporary parent-tree candidates with empty bodies.
Only list_workspace_files and the normal close-out protocol are enabled. The
prior edits in one arm are proxies for successful checks, as in project.py.
Neither the adapter nor the model receives Git paths, subjects or targets.
"""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import string
import subprocess
import tempfile
import time

import assets
import clients
import go_project
import private_clients
import project
from summarize import paired


APPS = ("desktop", "cli")
PREVIOUS = 48
LIMIT = 12
TAG = r"(?:[a-z]+|[\u3400-\u9fff]+|X\d{1,4})"
LETTER = string.ascii_uppercase[:20]
LIST = "list_workspace_files"


def digest(value):
    return sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def words(value):
    if value == "-":
        return []
    tags = value.split()
    if (tags != sorted(set(tags)) or any((k not in go_project.WORDS and not re.fullmatch(r"X\d{1,4}", k))
                                        or not re.fullmatch(TAG, k) for k in tags)):
        raise ValueError("Unsafe directory tag")
    return tags


def compact(terms, limit, sep=" "):
    result = []
    for item in terms:
        if len(sep.join([*result, item]).encode()) <= limit:
            result.append(item)
    return sep.join(result) or "-"


def projection(card, history):
    # Opaque per-task aliases and a fixed technical vocabulary. No original
    # directory components, unseen target labels, or index ranks as labels.
    task, options = go_project.projection(card)
    prior = []
    names = {}
    for i, (path, content) in enumerate(options.items()):
        name, parent = content.split(" | ")
        parts = words(name) + words(parent)
        ext = path.rsplit(".", 1)[-1].lower()
        if not re.fullmatch("[a-z]{1,7}", ext):
            ext = "ts"
        names[path] = f"{LETTER[i]}-{compact(parts,100,'-')}.{ext}"
    for subject, paths in history:
        prior.append(dict(tags=compact(sorted(project.terms(subject) & go_project.WORDS), 140),
                          files=[names[p] for p in paths if p in names]))
    keys = compact(words(task), 100)
    text = (f"任务关键词 {keys}。先列出当前工作区的文件，判断最值得先检查哪个已有代码文件。"
            "不读取或改动内容，只回答所选文件名开头的一个大写字母。")
    return dict(text=text, aliases=list(names.values()), past=prior)


def panel(cards, log):
    if not cards or len({c["id"] for c in cards}) != len(cards):
        raise ValueError("Missing or duplicate Git cases")
    ordered = sorted(cards, key=lambda c: digest(["wb-directory-v1", log[-1].sha, c["id"]]))[:LIMIT]
    result = {}
    for case in ordered:
        i = int(case["id"].split("-")[1])
        if not 2*len(log)//3 <= i < len(log) or log[i].subject != case["task"]:
            raise ValueError("Expected a held-out Git task")
        # Only consider earlier, non-merge tasks with visible sources.
        previous, tree = [], set()
        for row in log[:i]:
            paths = sorted(p for s, p in row.paths if s != "D")
            tree.update(paths)
            tree.difference_update(p for s, p in row.paths if s == "D")
            if not row.merged and row.subject and paths:
                previous.append((row.timestamp, row.subject, paths[:20]))
        if not set(case["choices"]) <= tree:
            raise ValueError("Choice from outside the parent tree")
        recent = [(s, p) for stamp, s, p in previous[-PREVIOUS:]
                  if 0 <= log[i].timestamp - stamp <= 14 * 86400]
        result[case["id"]] = projection(case, recent)
    return result


def guard(body):
    tools = {v["function"]["name"]: v for v in body.get("tools") or []}
    allowed = {LIST, "finish_task"}
    if tools:
        if LIST not in tools:
            raise ValueError("Listing tool absent")
        body["tools"] = [tools[key] for key in sorted(allowed & tools.keys())]
    if any(call["function"]["name"] not in allowed
           for m in body["messages"] for call in m.get("tool_calls") or []):
        raise ValueError("Unexpected tool in directory trial")


def begin(c, binaries, fixture, case, trained):
    c.start()
    private_clients.setup(c.home, c.profile, binaries, contacts=False, redaction=False, history=True)
    # Let the same empty catalog finish loading as in history_clients.
    time.sleep(1.6)
    if any(c.work.iterdir()):
        raise ValueError("Empty evaluation folder required")
    with (c.home / "empty-fixture").open("x") as marker:
        marker.write("worldbase-directory-v1")
    history = case["past"] if trained else []
    result = subprocess.run([fixture], input=json.dumps(history), cwd=c.work, text=True,
                            env=dict(PATH=os.environ["PATH"], HOME=str(c.home),
                                     USERPROFILE=str(c.home), TMPDIR=tempfile.gettempdir()),
                            timeout=60, capture_output=True)
    if result.returncode:
        raise ValueError("Directory fixture failed: " + result.stderr[:380])
    receipt = json.loads(result.stdout)
    if receipt["past"] != len(history) or not 0 <= receipt["accepted"] <= len(history):
        raise ValueError("Wrong number of prior tasks")
    for label in case["aliases"]:
        if (Path(label).name != label or not re.fullmatch(r"[A-T]-[a-zA-Z0-9_\u3400-\u9fff-]{1,100}\.[a-z]{1,7}", label)):
            raise ValueError("Invalid temporary filename")
        (c.work / label).touch(exist_ok=False)
    prefs = c.settings()
    if not all(prefs[k] for k in ("useMemory", "learnWorkflows", "cliHistory")):
        raise ValueError("Failed to configure a common history scope")
    return receipt

def verify(c, case, trained):
    with closing(sqlite3.connect((c.profile / "app.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        rows = dict(db.execute(
            "SELECT c.id,m.content FROM conversations c JOIN messages m ON m.conversation_id=c.id "
            "WHERE c.id GLOB 'sample-*' AND c.catalog_listed=1 AND c.memory_mode='normal' "
            "AND m.role='user' AND m.memory_withheld=0 AND coalesce(c.agent_id,'')=''"))
    expected = {f"sample-{i}": "修改代码 " + step["tags"] for i, step in enumerate(case["past"])} if trained else {}
    if rows != expected or sorted(p.name for p in c.work.iterdir()) != sorted(case["aliases"]):
        raise ValueError("Projected history or visible folder changed unexpectedly")


def evidence(trace, names):
    expected = sorted(names)
    for wire, _ in trace:
        for message in json.loads(wire):
            if message["role"] != "tool":
                continue
            try:
                result = json.loads(message["content"])
            except (ValueError, TypeError):
                continue
            if not isinstance(result, dict):
                continue
            # The host compacts longer listings to a flat tree for the
            # model. This fixture has no subdirectories or child_index.
            if "entries" in result:
                found = [e["path"] for e in result["entries"]]
            elif "tree" in result:
                found = [e["file"] for e in result["tree"]]
            else:
                continue
            if sorted(found) != expected or result["truncated"]:
                raise ValueError("Incomplete listing")
            hints = result.get("candidate_files", [])
            picks = [h["path"] for h in hints]
            if len(picks) > 5 or len(set(picks)) != len(picks) or not set(picks) <= set(names):
                raise ValueError("Invalid candidate list")
            return True, [names.index(p) for p in picks], digest(hints)
    return False, [], None


def trial(c, app, trace, case, trained, args):
    receipt = begin(c, args.bin, args.fixture, case, trained)
    verify(c, case, trained)
    trace.clear()
    try:
        answer = c.query(app, case["text"])
    except (ValueError, RuntimeError):
        if not trace.exhausted:
            raise
        answer = ""
    verify(c, case, trained)
    if not trace or c.last_memory_flags or not any(n and case["text"] in wire for wire, n in trace):
        raise ValueError("Missing live question or CLI override")
    listed, hints, signature = evidence(trace, case["aliases"])
    if not trained and hints:
        raise ValueError("Hint in the control")
    match = re.fullmatch(r"\s*[\x60*]*([A-Ta-t])[\x60*]*[.。]?\s*", answer)
    choice = LETTER.index(match[1].upper()) if match else None
    if choice is not None and choice >= len(case["aliases"]):
        choice = None
    return dict(**receipt, client=app, trained=trained, case=digest(case), memory_flags=c.last_memory_flags,
                listed=listed, hints=hints, signature=signature, choice=choice, calls=len(trace),
                exhausted=trace.exhausted, provider=trace.counts())


def plan(items):
    for i, key in enumerate(items):
        for trained in (bool(i % 2), not i % 2):
            for app in (APPS if (i+trained) % 2 else APPS[::-1]):
                yield key, trained, app


def protocol():
    return digest([assets.sha(Path(module.__file__)) for module in
                   (project, go_project, private_clients)] + [assets.sha(Path(__file__))])


def validate(row, schedule, items, fixed):
    key, trained, app = schedule
    case = items[key]
    fields = {**fixed, "key": key, "trained": trained, "client": app, "case": digest(case),
              "past": len(case["past"]) if trained else 0, "memory_flags": []}
    ids = range(len(case["aliases"]))
    if (any(row[k] != v for k, v in fields.items()) or type(row["listed"]) is not bool
            or row["calls"] < 1 or not 0 <= row["accepted"] <= row["past"]
            or not (row["choice"] is None or row["choice"] in ids)
            or (row["signature"] is not None) != row["listed"]
            or len(row["hints"]) > 5 or len(set(row["hints"])) != len(row["hints"])
            or any(n not in ids for n in row["hints"])
            or (row["hints"] and not (trained and row["listed"] and row["accepted"]))):
        raise ValueError("Invalid paired directory reader row")
    clients.provider_totals([row])


def run(args, items, fixed):
    path = args.output
    rows = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    schedule = list(plan(items))
    for i, row in enumerate(rows):
        validate(row, schedule[i], items, fixed)
    if len(rows) == len(schedule):
        return
    with clients.provider(guard, independent=True) as (endpoint, token, trace, healthy), path.open("a") as out:
        for i, (key, trained, app) in enumerate(schedule[len(rows):], len(rows)):
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                    Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                row = dict(**fixed, key=key, **trial(c, app, trace, items[key], trained, args))
                validate(row, schedule[i], items, fixed)
                print(json.dumps(row, sort_keys=True), file=out, flush=True)
                print(i + 1, "/", len(schedule), app, "history" if trained else "control",
                      "listed", row["listed"], "candidates", len(row["hints"]), flush=True)

def score(args, items, fixed, cards):
    report = json.loads(args.audit.read_text())
    if (report["revision"] != args.revision or report["split"] != "test"
            or [project.card(r) for r in report["rows"]] != cards):
        raise ValueError("Offline audit and projected test cases differ")
    rows = [json.loads(line) for line in args.output.read_text().splitlines()]
    table = {}
    for row, schedule in zip(rows, plan(items), strict=True):
        validate(row, schedule, items, fixed)
        table[schedule] = row
    labels = {r["key"]: {i for i, path in enumerate(r["choices"]) if path in r["changed"]}
              for r in report["rows"] if r["key"] in items}

    def metrics(app):
        scores, configs = {}, {}
        for trained, tag in ((False, "control"), (True, "history")):
            arm = {key: table[key, trained, app] for key in items}
            answers = {k: row["choice"] in labels[k] and row["listed"] for k, row in arm.items()}
            scores[tag] = answers
            configs[tag] = dict(n=len(items), correct=sum(answers.values()),
                                listed=sum(r["listed"] for r in arm.values()),
                                hinted=sum(bool(r["hints"]) for r in arm.values()),
                                hint_hit=sum(not labels[k].isdisjoint(r["hints"]) for k, r in arm.items()),
                                first_hint=sum(bool(r["hints"]) and r["hints"][0] in labels[k]
                                               for k, r in arm.items()),
                                followed_hint=sum(r["choice"] in r["hints"] for r in arm.values()),
                                invalid=sum(r["choice"] is None for r in arm.values()),
                                exhausted=sum(r["exhausted"] for r in arm.values()))
        return dict(**configs, paired=paired(scores["control"], scores["history"]))

    matched = [(table[k, True, "desktop"], table[k, True, "cli"]) for k in items]
    return dict(**fixed, model=clients.MODEL, max_tokens=clients.LIMIT, temperature=0,
                n=len(items), label_available=sum(bool(s) for s in labels.values()),
                same_hints=sum(a["listed"] and a["signature"] == b["signature"] for a, b in matched),
                same_answer=sum(a["choice"] is not None and a["choice"] == b["choice"] for a, b in matched),
                by_client={app: metrics(app) for app in APPS}, calls=sum(row["calls"] for row in rows),
                log_sha256=assets.sha(args.output), usage=clients.provider_totals(rows),
                format=go_project.FORMAT, previous=PREVIOUS, days=14, eligible=len(cards),
                assumption="Each earlier Git task stands in for a generic successful check.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("cards", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--repo", type=Path, default=project.REPO)
    parser.add_argument("--revision", default=project.REVISION)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--fixture", type=Path, required=True)
    parser.add_argument("--audit", type=Path)
    args = parser.parse_args()
    if (args.action == "score") != (args.audit is not None):
        parser.error("Only offline scoring uses --audit")
    args.bin, args.fixture = args.bin.resolve(), args.fixture.resolve()
    changes = project.changes(args.revision, args.repo)
    cards = [json.loads(line) for line in args.cards.read_text().splitlines()]
    items = panel(cards, changes)
    fixed = dict(build=clients.build_fingerprint(args.bin), fixture=assets.sha(args.fixture),
                 revision=args.revision, protocol=protocol(), panel_sha256=digest(items))
    if args.action == "run":
        run(args, items, fixed)
    else:
        print(json.dumps(score(args, items, fixed, cards), indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
