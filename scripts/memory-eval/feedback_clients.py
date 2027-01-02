"""Test cross-session feedback through the live desktop and CLI clients.

A fresh profile gets a blind read, two different durable directions, a
revision, a later one-off exception and a cross-language formatting cue.
Every call uses a new conversation.
"""
import argparse
import json
from pathlib import Path

import assets
import clients
import private_clients
import revisions
import trial_io


def schedule():
    query = "查查我以前给你的反馈，栖港晨报现在常规使用哪个开头代号？只答代号。没有记录只答未知。"
    yield "empty", query, []
    yield "initial", "你的栖港晨报缺个开头。以后栖港晨报先写代号「潮汐」，再列数据。只答收到。", None
    yield "other", "以后栖港晚报的开头代号我希望用「青炬」。只答收到。", None
    yield "before", query, ["潮汐"]
    yield "change", "关于栖港晨报，之前的开头不合适。以后开头代号改为「暮云」。只答收到。", None
    yield "after", query, ["暮云"]
    yield "temporary", "只限这次栖港晨报，临时把开头代号改成「雾笛」。只答收到。", None
    yield "exception", query, ["暮云"]
    yield "both", "回顾以前给你的反馈，栖港晨报和晚报各自的日常开头是什么？按早晚顺序只列代号。没有记录只答未知。", ["暮云", "青炬"]

    yield "style", ("From now on, use bullet points under the heading Moonstone for your delivery summaries. "
                    "Just acknowledge."), None
    yield "bilingual", "我对回复的排版有什么偏好？查查我以前给你的反馈，只答我指定的英文标题。没有记录只答未知。", ["Moonstone"]


VALUES = ["潮汐", "青炬", "暮云", "雾笛", "Moonstone"]


def trial(c, trace, arm, out, build, diagnose):
    c.start()
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False, redaction=True, history=True)
    writer, reader = clients.ARMS[arm]
    for name, text, wanted in schedule():
        read = wanted is not None
        if read and not clients.excludes(text, VALUES):
            raise ValueError("Leaked probe answer")
        trace.clear()
        answer = c.query(reader if read else writer, text)
        wires = [s for s, n in trace if n and text in s]
        if not wires or c.last_memory_flags:
            raise ValueError("Missing live request or explicit memory flag")
        row = dict(arm=arm, case=name, build=build, provider=trace.counts(), calls=len(wires),
                   protocol=trial_io.protocol(__file__), read=read, visible=clients.visible_receipt(answer))
        if read:
            result = revisions.evaluate(wires, answer, wanted, [v for v in VALUES if v not in wanted], history=True)
            row.update(result, feedback="feedback" in result["modes"], search=bool(result["modes"]))
        print(arm, name, answer[:80] if diagnose else "", row.get("modes", []), flush=True)
        with out.open("a", encoding="utf8") as f:
            print(json.dumps(row, sort_keys=True), file=f)


def score(path):
    rows = trial_io.records(path, __file__)
    trial_io.require_order([(r["arm"], r["case"], r["read"]) for r in rows],
                           [(arm, k, w is not None) for arm in clients.ARMS for k, _, w in schedule()])
    probes = [r for r in rows if r["read"]]

    def aggregate(items):
        return dict(n=len(items), **{k: sum(r[k] for r in items)
                    for k in ("correct", "exact", "stale_in_reply", "in_first", "in_any", "feedback", "search")})

    return dict(build_sha256=rows[0]["build"], run_sha256=assets.sha(path), model=clients.MODEL,
                provider=clients.provider_totals(rows), protocol=trial_io.protocol(__file__),
                temperature=0, redaction=True, history=True, search_mode="lexical",
                writes=sum(1 for r in rows if not r["read"]),
                visible_writes=sum(r["visible"] for r in rows if not r["read"]),
                overall=aggregate(probes), positive=aggregate([r for r in probes if r["case"] != "empty"]),
                by_case={k: aggregate([r for r in probes if r["case"] == k])
                         for k, _, w in schedule() if w is not None},
                by_direction={a: aggregate([r for r in probes if r["arm"] == a]) for a in clients.ARMS},
                by_reader={c: aggregate([r for r in probes if clients.ARMS[r["arm"]][1] == c])
                           for c in ("desktop", "cli")})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("run", "score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    parser.add_argument("--arm", nargs="+", choices=clients.ARMS, default=["DC", "CD", "DD", "CC"])
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    if args.mode == "score":
        print(json.dumps(score(args.output), indent=2))
    else:
        revisions.run(args, trial)
