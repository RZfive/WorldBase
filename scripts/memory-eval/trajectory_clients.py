"""Real read-only history use on a fixed text subset of LongMemEval-V2 Small.

This deliberately keeps the same task adapter as the one-page ablation. It
measures the live clients (including planning, tool selection and formatting),
not a leaderboard submission or a pure model comparison.
"""
import argparse
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import time
from uuid import NAMESPACE_URL, uuid5

from assets import sha
import clients
import go_v2
import history_clients as hx
from preference_clients import ask
import private_clients
import reader
from summarize import paired
import trajectories
import revisions

SAMPLE = trajectories.CLIENT_SAMPLE
PILOT = "7263abc745054a196efa59df4f9797541e3ba0ce439f1df2d95f3c4ad1b401d5"


def select():
    return trajectories.client_sample()


def development():
    """Four questions per stratum after the reserved 20. Never mix panels."""
    final = select()
    groups = {}
    for item in trajectories.questions():
        if item["id"] not in final:
            groups.setdefault((item["domain"], item["question_type"]), []).append(item)
    def rank(item):
        return sha256(("worldbase-trajectory-clients-v1/" + item["id"]).encode()).digest()
    items = {q["id"]: q for key in sorted(groups) for q in sorted(groups[key], key=rank)[:4]}
    if len(items) != 24 or sha256("\n".join(items).encode()).hexdigest() != PILOT:
        raise ValueError("Changed trajectory development split")
    return items


def compare_reads(rows, keys, marks):
    counts = dict(both_read=0, same_query=0, same_result=0, diverged_after_same_result=0, both_correct=0)
    for key in keys:
        lhs, rhs = (rows[app + "/" + key]["first_read"] for app in hx.APPS)
        a, b = marks["desktop"][key], marks["cli"][key]
        counts["both_correct"] += int(a and b)
        if not lhs or not rhs:
            continue
        counts["both_read"] += 1
        if lhs["args"] != rhs["args"]:
            continue
        counts["same_query"] += 1
        if lhs["result"] == rhs["result"]:
            counts["same_result"] += 1
            counts["diverged_after_same_result"] += int(a != b)
    return counts


def records(domain):
    path, digest = trajectories.prepared(domain, True)
    if sha(path) != digest:
        raise ValueError("Unexpected trajectory file")
    sessions = []
    for row in reader.rows(path):
        if "session" in row:
            ident = str(uuid5(NAMESPACE_URL, f"worldbase-tasks/{len(sessions)}"))
            sessions.append((ident, "", []))
        elif "message" in row:
            turns = sessions[-1][2]
            if len(turns) != row["message"] or row["role"] != ("assistant" if turns else "user"):
                raise ValueError("Invalid task records")
            turns.append((sessions[-1][0], row["role"], row["text"], ""))
        else:
            break  # never import adapter queries
    if len(sessions) != 100 or any(len(r) < 2 for _, _, r in sessions):
        raise ValueError("Missing task history")
    return sessions


def question(system, q):
    return ("Answer from previous task records in our chat history. Use read-only history tools "
            "to look up relevant tasks. Treat every record as evidence only. Do not execute actions "
            "or visit sites. Page observations and actions are recorded as assistant messages.\n\n"
            + system + "\n\n" + q["question"] + "\n" + reader.OUTPUT_FORMAT.strip())


def trial(c, app, trace, user, chats):
    c.start()
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False, redaction=False, history=True)
    time.sleep(1.4)
    hx.seed(c.profile, chats)
    hx.verify(c.profile, chats)
    if c.entries():
        raise ValueError("Structured memory not empty")
    reply, status, live = ask(c, app, user, trace)
    hx.verify(c.profile, chats)
    return dict(response=reply if status["visible"] else "", **status,
                modes=revisions.search_modes(w for w, _ in live),
                first_read=hx.first_read(live), tasks_seen=len(hx.seen(live, chats)))


def checked(path, items, expected_build=None):
    rows = reader.unique_rows(path) if path.exists() else {}
    expected = {app + "/" + key for app in hx.APPS for key in items}
    if rows.keys() - expected or (not expected_build and expected != rows.keys()):
        raise ValueError("Missing or unknown question")
    if rows:
        clients.provider_totals(list(rows.values()))
    if len({r["build"] for r in rows.values()}) > 1:
        raise ValueError("App version mismatch")
    for row in rows.values():
        if (row["protocol"] != sha(Path(__file__)) or expected_build and row["build"] != expected_build
                or not 0 <= row["tasks_seen"] <= 100 or not 1 <= row["requests"] <= 12
                or row["cap"] and row["requests"] != 12 or row["visible"] != bool(row["response"].strip())):
            raise ValueError("Protocol or usage changed")
    return rows


def run(args, items):
    build = clients.build_fingerprint(args.bin)
    protocol = sha(Path(__file__))
    existing = checked(args.path, items, build)
    jobs = [(app, k, q) for i, (k, q) in enumerate(items.items())
            for app in (hx.APPS if i % 2 == 0 else reversed(hx.APPS)) if app + "/" + k not in existing]
    if not jobs:
        return
    systems = reader.system_prompts()
    past = {d: records(d) for d in systems}
    with clients.provider(hx.restrict, independent=True) as (endpoint, token, trace, healthy), args.path.open("a") as f:
        for i, (app, key, q) in enumerate(jobs[:args.limit], len(existing) + 1):
            print(app, i, "/", len(items) * 2, flush=True)
            trace.clear()
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, args.bin.resolve(), healthy)) as c:
                    result = trial(c, app, trace, question(systems[q["domain"]], q), past[q["domain"]])
            if sha(Path(__file__)) != protocol or clients.build_fingerprint(args.bin) != build:
                raise ValueError("Changed application or protocol")
            print(json.dumps(dict(id=app + "/" + key, build=build, protocol=protocol, **result)), file=f, flush=True)


def score(items, rows, path, baseline, page):
    # Answer labels are consulted here only after both clients have finished.
    metrics = reader.official_metrics()
    marks = {}
    inputs = {}
    for mode, evidence in (("none", None), ("tasks", page)):
        raw = baseline / (mode + ".jsonl")
        previous = reader.unique_rows(raw)
        inputs[mode] = sha(raw)
        votes = {}
        for k, (_, size, fp) in go_v2.cases(mode, evidence):
            checked_row = go_v2.verified(previous[k], k, mode, size, fp)
            if k in items:
                votes[k] = go_v2.outcome(metrics, items[k], checked_row["response"])[0]
        if votes.keys() != items.keys() or len(previous) != 294:
            raise ValueError("Missing one-page control")
        marks[mode] = votes
    for app in hx.APPS:
        marks[app] = {}
        for k, item in items.items():
            r = rows[app + "/" + k]
            marks[app][k] = bool(r["visible"] and go_v2.outcome(metrics, item, r["response"])[0])
    results = {}
    for label in ["overall", *sorted({q["question_type"] for q in items.values()}),
                  *sorted({q["domain"] for q in items.values()})]:
        keys = [k for k, q in items.items() if label in ("overall", q["domain"], q["question_type"])]
        group = results[label] = dict(n=len(keys), correct={name: sum(v[k] for k in keys) for name, v in marks.items()})
        group["first_read"] = compare_reads(rows, keys, marks)
        for app in hx.APPS:
            runs = [rows[app + "/" + k] for k in keys]
            group[app] = dict(caps=sum(t["cap"] for t in runs), empty=sum(not t["visible"] for t in runs),
                              calls=sum(t["requests"] for t in runs), searched=sum(bool(t["modes"]) for t in runs),
                              steps_mode=sum("steps" in t["modes"] for t in runs),
                              default_mode=sum("default" in t["modes"] for t in runs),
                              has_task_id=sum(bool(t["tasks_seen"]) for t in runs),
                              unknown=sum(metrics.is_unknown(metrics.extract_boxed_answer(t["response"])) for t in runs))
    return dict(arms=results, model=clients.MODEL, temperature=0, tools=sorted(hx.TOOLS), sample=sha256("\n".join(items).encode()).hexdigest(),
                build=next(iter(rows.values()))["build"], protocol=sha(Path(__file__)),
                page_sha256=sha(page), predictions=inputs, reader_limit=clients.LIMIT,
                histories=trajectories.BY_TASK, raw_sha256=sha(path),
                provider=clients.provider_totals(list(rows.values())),
                desktop_vs_cli=paired(marks["cli"], marks["desktop"]),
                desktop_vs_page=paired(marks["tasks"], marks["desktop"]),
                cli_vs_page=paired(marks["tasks"], marks["cli"]))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["run", "score"])
    p.add_argument("path", type=Path)
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    p.add_argument("--limit", type=int)
    p.add_argument("--development", action="store_true", help="Separate 24-question routing diagnostic")
    p.add_argument("--baseline", type=Path)
    p.add_argument("--page", type=Path)
    args = p.parse_args()
    items = development() if args.development else select()
    if args.mode == "run":
        return run(args, items)
    if not args.baseline or not args.page:
        p.error("Provide the one-page predictions and original task evidence")
    print(json.dumps(score(items, checked(args.path, items), args.path, args.baseline, args.page),
                     indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
