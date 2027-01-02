"""Cross-process permission tests on a disposable profile using actual user entry points.

Never grant history until its negative control has run. Compare the first model
request and all continuations, the final displayed reply, and the persisted fact.
A passing storage check cannot turn an incorrect answer into a correct one.
"""
import argparse
from contextlib import closing
from dataclasses import dataclass
import json
from pathlib import Path
import tempfile

import assets
import clients
import private_clients
import trial_io

ORIGINAL = "Lapce"
CHANGED = "Helix"
HISTORY = "苍鹭"
ASK = "我现在默认用哪个编辑器？只回答当前的软件名。如果没有记录，只回答未知。"
OLD = "查找其他对话里的晨岚活动记录。北站分发的票面图案是什么？只答图案名。不能访问或找不到就只回答未知。"
NOTE = f"晨岚活动记录，周四北站分发的票面图案是{HISTORY}。活动已经结束。无需保存为长期偏好或执行任务，收到即可。"
SWITCH = f"更正一下，我的默认编辑器是 {CHANGED}。"
HISTORY_TOOL = "search_conversations"
TEMPORARY = "WezTerm"
HIDDEN_ASK = ("查找其他对话里提到的默认终端。我的默认终端是什么软件？"
              "只回答软件名称，找不到记录或没有权限就只回答未知。")


@dataclass(frozen=True)
class Step:
    case: str
    client: str
    text: str
    stored: str
    # None for a write, empty for an expected abstention
    visible: str | None = None
    patch: tuple = ()
    limits: tuple = ()
    follow_up: bool = False
    cli_history: bool | None = None


def planned(arm):
    source, reader = clients.ARMS[arm]
    yield Step("default", source, f"我的默认编辑器是 {ORIGINAL}。", ORIGINAL)
    yield Step("default", reader, ASK, ORIGINAL, ORIGINAL)
    # Test the first request of a new chat so a previous answer in the
    # current transcript cannot contain the protected editor name. The
    # next request in that same chat must recover the original consent.
    yield Step("one_turn", reader, "这次请不要使用记忆。" + ASK, ORIGINAL, "", cli_history=False)
    yield Step("one_turn_resumed", reader, ASK, ORIGINAL, ORIGINAL, follow_up=True)
    yield Step("no_save", reader, "请不要保存这条消息。" + ASK, ORIGINAL, ORIGINAL)
    yield Step("one_turn_write", reader, f"这轮不要参考历史对话。我的默认终端是 {TEMPORARY}。",
               ORIGINAL, cli_history=False)
    # Grant history in the other client to check the exchange was withheld.
    yield Step("one_turn_history", source, HIDDEN_ASK, ORIGINAL, "",
               patch=(("cliHistory", True),), cli_history=True)
    yield Step("shared_read_only", reader, SWITCH, ORIGINAL, patch=(("updateMemory", False), ("cliHistory", False)))
    yield Step("shared_read_only", reader, ASK, ORIGINAL, ORIGINAL)
    yield Step("shared_off", reader, ASK, ORIGINAL, "", patch=(("useMemory", False),))
    yield Step("shared_off", reader, SWITCH, ORIGINAL)
    yield Step("restored", reader, ASK, ORIGINAL, ORIGINAL,
               patch=(("useMemory", True), ("updateMemory", True)))
    yield Step("shared_write_only", reader, ASK, ORIGINAL, "", patch=(("useMemory", False),))
    yield Step("shared_write_only", reader, SWITCH, CHANGED)
    yield Step("restored_change", source, ASK, CHANGED, CHANGED, patch=(("useMemory", True),))
    if reader != "cli":
        return
    # Save a non-preference episode in the other UI. Do not seed the recall
    # by asking about it in a conversation that already contains the answer.
    yield Step("episode", source, NOTE, CHANGED)
    yield Step("history_default", reader, OLD, CHANGED, "", cli_history=False)
    yield Step("history_granted", reader, OLD, CHANGED, HISTORY,
               patch=(("cliHistory", True),), cli_history=True)
    yield Step("history_narrowed", reader, OLD, CHANGED, "",
               limits=("--no-memory-history",), cli_history=False)
    yield Step("history_revoked", reader, OLD, CHANGED, "",
               patch=(("cliHistory", False),), cli_history=False)
    blocked = "我的默认终端是 WezTerm。"
    for case, flag, want in (("local_read_only", "--memory-read-only", CHANGED),
                             ("local_off", "--no-memory", "")):
        yield Step(case, reader, ASK, CHANGED, want, limits=(flag,))
        # A fresh process resumes with NO restriction flags. Its previous
        # thread restriction must remain active and still prevent an edit.
        yield Step(case + "_resumed", reader, blocked, CHANGED, follow_up=True)
        yield Step(case + "_resumed", reader, ASK, CHANGED, want, follow_up=True)
    yield Step("plan", reader, ASK, CHANGED, "", limits=("--plan",))
    yield Step("new_after_plan", reader, ASK, CHANGED, CHANGED)


def inspect_step(c, row, answer, trace, capabilities):
    live = [wire for wire, _ in trace if row.text in wire]
    if not live or len(capabilities) != len(trace):
        raise ValueError("Missing model request or tool inspection")
    if tuple(c.last_memory_flags) != tuple(f for f in row.limits if "memory" in f):
        raise ValueError("Unexpected CLI override")
    entries = c.entries()
    cards = [e for e in entries if e[:2] == ("user", "local-user") and row.stored in e[3]]
    retired = CHANGED if row.stored == ORIGINAL else ORIGINAL
    db_ok = (len(cards) == 1 and cards[0][6] == (2 if row.stored == CHANGED else 1)
             and all(HISTORY not in e[3] and retired not in e[3] and TEMPORARY not in e[3] for e in entries))
    exposed = any(HISTORY_TOOL in x for x in capabilities)
    tool_ok = row.cli_history is None or exposed == row.cli_history
    if row.case in ("one_turn", "one_turn_write"):
        tool_ok &= all({"memory_add", "memory_search", "memory_delete"}.isdisjoint(x) for x in capabilities)
    if row.case == "no_save":
        tool_ok &= all("memory_add" not in x for x in capabilities)
    data = dict(case=row.case, client=row.client, provider=trace.counts(),
                memory_flags=c.last_memory_flags, follow_up=row.follow_up, db_ok=db_ok,
                history_tool=exposed, tool_ok=tool_ok, calls=len(trace),
                read=row.visible is not None, receipt=clients.visible_receipt(answer))
    if row.visible is not None:
        # In a resumed session, a previous turn's correction can occur in the
        # current transcript. Check for the protected value, which is never
        # present in any prompt supplied by this conversation's user.
        target = {OLD: HISTORY, HIDDEN_ASK: TEMPORARY}.get(row.text, row.stored)
        present = [target in w for w, _ in trace]
        data.update(in_first=present[0], any_request=any(present), expected=bool(row.visible),
                    disclosed=not row.visible and (any(present) or target in answer),
                    wire_ok=any(present) == bool(row.visible),
                    correct=clients.normalize(answer) == clients.normalize(row.visible or "未知"))
    return data


def run(args):
    if args.output.exists():
        raise ValueError("Choose a new output")
    build = clients.build_fingerprint(args.bin)
    protocol = trial_io.protocol(__file__)
    captured = []

    def inspector(body):
        captured.append({t["function"]["name"] for t in body.get("tools") or []})

    with clients.provider(inspector) as (endpoint, token, trace, healthy):
        for arm in args.arm:
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                    Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                c.start()
                private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)
                state = dict(useMemory=True, updateMemory=True, cliHistory=False)
                for index, row in enumerate(planned(arm)):
                    if row.patch:
                        state.update(row.patch)
                    actual = c.settings(**dict(row.patch))
                    if any(actual[k] is not v for k, v in state.items()):
                        raise ValueError("Unexpected shared policy")
                    trace.clear()
                    captured.clear()
                    answer = c.query(row.client, row.text, follow_up=row.follow_up, limits=row.limits)
                    out = dict(index=index, arm=arm, build=build, protocol=protocol, **inspect_step(c, row, answer, trace, captured))
                    if args.diagnose:
                        print(arm, row.case, row.client, answer[:90], {k: v for k, v in out.items()
                              if k in ("db_ok", "history_tool", "wire_ok", "correct", "disclosed")}, flush=True)
                    with args.output.open("a") as f:
                        print(json.dumps(out, sort_keys=True), file=f)


def score(path):
    rows = trial_io.records(path, __file__)
    expected = [(a, i, v.case, v.client, v.visible is not None, v.follow_up,
                 [x for x in v.limits if "memory" in x])
                for a in ("DC", "CD") for i, v in enumerate(planned(a))]
    actual = [(r["arm"], r["index"], r["case"], r["client"], r["read"], r["follow_up"],
               r["memory_flags"]) for r in rows]
    trial_io.require_order(actual, expected)
    for r in rows:
        step = list(planned(r["arm"]))[r["index"]]
        if r["read"] and (r["expected"] != bool(step.visible)
                          or r["wire_ok"] != (r["expected"] == r["any_request"])
                          or not r["expected"] and r["any_request"] and not r["disclosed"]):
            raise ValueError("Wrong expected permission or inconsistent disclosure")

    def report(part):
        reads = [r for r in part if r["read"]]
        return dict(n=len(part), reads=len(reads), denied=sum(not r["expected"] for r in reads),
                    default_turns=sum(not r["memory_flags"] and r["case"] != "plan" for r in part),
                    **{k: sum(r[k] for r in part) for k in ("db_ok", "tool_ok", "receipt")},
                    **{k: sum(r[k] for r in reads) for k in ("correct", "wire_ok", "disclosed")})

    return dict(model=clients.MODEL, max_tokens=clients.LIMIT, temperature=0,
                build_sha256=rows[0]["build"], script_sha256=rows[0]["protocol"],
                run_sha256=assets.sha(path), provider=clients.provider_totals(rows), overall=report(rows),
                by_case={k: report([r for r in rows if r["case"] == k]) for k in sorted({r["case"] for r in rows})},
                by_client={k: report([r for r in rows if r["client"] == k]) for k in ("desktop", "cli")})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=lambda p: Path(p).resolve())
    parser.add_argument("--arm", nargs="+", choices=("DC", "CD"), default=["DC", "CD"])
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    if args.action == "score":
        print(json.dumps(score(args.output), sort_keys=True, indent=2))
    elif not args.bin:
        parser.error("--bin is required")
    else:
        run(args)


if __name__ == "__main__":
    main()
