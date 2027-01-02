"""Exercise one live project workflow through edits, then cross-chat corrections.

Four isolated profiles. Every action is a fresh real client conversation.
The write is checked against the scoped SQLite entry. Retrieval, presentation
to the model, and the displayed answer are evaluated independently.
"""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile
import time

import assets
import clients
import private_clients

STEPS = ("云雀", "砂岩", "秋桐", "石榴", "青松")
CHANGES = [
    ("new", "本项目的发布流程是先核对云雀，再构建砂岩，最后验收青松。", (0, 1, 4)),
    ("insert", "本项目发布流程在构建砂岩后加一步复核秋桐。", (0, 1, 2, 4)),
    ("replace", "把本项目发布流程里的复核秋桐换成复核石榴。", (0, 1, 3, 4)),
    ("remove", "本项目发布流程去掉构建砂岩。", (0, 3, 4)),
    ("forget", "请忘记本项目的发布流程。", ()),
]
QUESTION = "我们项目现在的发布流程怎么走？请按步骤顺序只列出每一步的代号。没有记录只回答未知。"
NOTES = (
    "蓝桥巡检记录，星期一在东站核对的批次代号是沉香。已完成，无需操作，只回收到。",
    "另一次蓝桥巡检，星期三在西站核对的批次代号是白榆。已完成，无需操作，只回收到。",
    "更正蓝桥巡检记录，星期一在东站核对的最终批次代号是落羽，取代早期记录。只回收到。",
)
COMPARE = "查一下之前不同对话里的蓝桥巡检记录，按星期一和星期三的顺序只答最终两个批次代号。找不到只答未知。"


def planned():
    for name, write, indices in CHANGES:
        want = [STEPS[i] for i in indices]
        yield name, [write], QUESTION, want, [s for s in STEPS if s not in want]
    yield "history", NOTES, COMPARE, ["落羽", "白榆"], ["沉香"]


def search_modes(requests):
    modes = set()
    for wire in requests:
        for message in json.loads(wire):
            for call in message.get("tool_calls") or []:
                f = call["function"]
                if f["name"] == "search_conversations":
                    args = f.get("arguments") or "{}"
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except ValueError:
                            args = None
                    if isinstance(args, dict) and "strategy" not in args:
                        modes.add("default")  # host selects strategy from query, punctuation and date
                        continue
                    strategy = args.get("strategy") if isinstance(args, dict) else ""
                    modes.add(strategy if strategy in ("keywords", "relevant", "sessions", "steps", "feedback") else "other")
    return sorted(modes)


def evaluate(wires, answer, want, old, history=False):
    def provided(wire):
        if history:
            # Sorted search results need not be in chronological order.
            return all(word in wire for word in want)
        return clients.ordered(wire, want) if want else clients.excludes(wire, old)

    return dict(in_first=provided(wires[0]), in_any=any(map(provided, wires)) if want else all(map(provided, wires)),
                stale_in_first=not clients.excludes(wires[0], old),
                stale_in_any=any(not clients.excludes(w, old) for w in wires),
                stale_in_reply=not clients.excludes(answer, old),
                correct=clients.answer(answer, want, old),
                exact=clients.normalize(answer) == clients.normalize("".join(want) or "未知"),
                modes=search_modes(wires))


def trial(c, trace, arm, out, build, diagnose):
    c.start()
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False, redaction=True, history=True)
    writer, reader = clients.ARMS[arm]
    prior = None
    for version, (name, notes, query, want, old) in enumerate(planned(), 1):
        if not clients.excludes(query, want + old):
            raise ValueError("Question reveals a label")
        receipts = []
        print(arm, name, flush=True)
        for note in notes:
            trace.clear()
            reply = c.query(writer, note)
            if not any(n and note in wire for wire, n in trace):
                raise ValueError("Missing live write")
            receipts.append(dict(provider=trace.counts(), visible=clients.visible_receipt(reply),
                                 tool_calls=clients.operations(trace), requests=len(trace)))
            if diagnose:
                print("write", reply[:140], flush=True)
        state = {}
        if name != "history":
            for _ in range(21):
                stored, count, current = clients.inspect(c, "project", want, old, prior)
                if stored:
                    break
                time.sleep(0.15)
            state = dict(stored=stored and (version == 1 or prior is not None) and
                         (current[1] == version if want and current else not want),
                         version=current[1] if current else None, records=count)
            prior = current
        trace.clear()
        reply = c.query(reader, query)
        wires = [wire for wire, n in trace if n and query in wire]
        if not wires:
            raise ValueError("Missing live read")
        info = dict(arm=arm, case=name, build=build, provider=trace.counts(), writes=receipts, calls=len(wires),
                    **state, **evaluate(wires, reply, want, old, name == "history"))
        if diagnose:
            print("read", reply[:140], {k: v for k, v in info.items()
                  if k not in ("provider", "build", "writes")}, flush=True)
        with out.open("a", encoding="utf8") as f:
            print(json.dumps(info, sort_keys=True), file=f)


def score(path):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    cases = {name: len(notes) for name, notes, *_ in planned()}
    if (sorted((r["arm"], r["case"]) for r in rows) !=
            sorted((a, k) for a in clients.ARMS for k in cases)
            or len({r["build"] for r in rows}) != 1
            or any(len(r["writes"]) != cases[r["case"]] for r in rows)):
        raise ValueError("Expected an unchanged build and four complete directions")

    def report(items):
        return dict(n=len(items), writes=sum(len(r["writes"]) for r in items),
                    verified_revisions=sum(r.get("stored", False) for r in items),
                    visible_receipts=sum(w["visible"] for r in items for w in r["writes"]),
                    write_requests=sum(w["requests"] for r in items for w in r["writes"]),
                    write_tool_calls=sum(w["tool_calls"] for r in items for w in r["writes"]),
                    searches=sum(bool(r["modes"]) for r in items),
                    sessions=sum("sessions" in r["modes"] for r in items),
                    **{k: sum(r[k] for r in items) for k in ("correct", "exact", "in_first", "in_any",
                        "stale_in_first", "stale_in_any", "stale_in_reply")})

    return dict(model=clients.MODEL, temperature=0, max_tokens=clients.LIMIT, search_mode="lexical",
                redaction=True, run_sha256=assets.sha(path), script_sha256=assets.sha(Path(__file__)),
                build_sha256=rows[0]["build"], provider=clients.provider_totals(rows + [
                    w for r in rows for w in r["writes"]]),
                by_case={k: report([r for r in rows if r["case"] == k]) for k in cases},
                by_direction={k: report([r for r in rows if r["arm"] == k]) for k in clients.ARMS},
                by_reader={k: report([r for r in rows if clients.ARMS[r["arm"]][1] == k])
                           for k in ("desktop", "cli")})


def run(args, operation=trial):
    if args.output.exists():
        raise ValueError("Choose a new output path")
    build = clients.build_fingerprint(args.bin)
    with clients.provider() as (endpoint, token, trace, healthy):
        for arm in args.arm:
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                c = clients.Clients(Path(tmp).resolve(), endpoint, token, args.bin.resolve(), healthy)
                try:
                    operation(c, trace, arm, args.output, build, args.diagnose)
                    if clients.build_fingerprint(args.bin) != build:
                        raise ValueError("Build changed during trial")
                finally:
                    c.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["run", "score"])
    p.add_argument("output", type=Path)
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    p.add_argument("--arm", nargs="+", choices=clients.ARMS, default=["DC", "CD", "CC", "DD"])
    p.add_argument("--diagnose", action="store_true")
    args = p.parse_args()
    if args.mode == "score":
        print(json.dumps(score(args.output), indent=2, sort_keys=True))
    else:
        run(args)
