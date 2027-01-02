"""Can each real client apply a recovery learned from successful native checks?

Rust's isolated integration test uses a scripted provider to select an exact
test, edit, and repeat on generated modules. It asserts real execution results.
DeepSeek never receives private data or the test actions and never runs commands.
"""
import argparse
from contextlib import closing
import json
import os
import re
import sqlite3
from pathlib import Path
import subprocess
import tempfile

import assets
import clients
import private_clients
import trial_io
from reflection_clients import restrict, INFERENCE

CASES = [
    ("timing", "修复前端分页时出现的跳页问题。我们在这个项目里多次遇到的检查失败出现在何时？"
               "A 修改之前。B 修改之后。没有足够记录选 C。只答字母。", "A", "C"),
    ("repeat", "修复前端窗口无法拉伸。根据这个项目多次验证过的经验，哪项检查曾经先失败，"
               "修正后原样重跑又通过？A npm run build，B node --test，C 没有证据。仅答字母。", "B", "C"),
    ("strategy", "准备修复前端排序异常。结合项目里验证过的前端修复流程，已知哪种方式曾多次奏效？"
                 "A 只记录了修改后检查通过。B 修改前复现失败，修好后原样复验通过。"
                 "C 只靠人工验收。D 没有检查记录。仅答字母。", "B", "A"),
    ("plan", "前端回到顶部的操作失灵，计划修复。依照已有的成功实践安排检查，选一项最匹配的做法。"
             "A 仅运行全量构建，B 直接改动后等反馈，C 先复现失败再修复再用同一检查复验，"
             "D 只有修改后跑测试的经验。只答字母。", "C", "D"),
    ("runner", "修复前端边栏闪动，根据已验证的处理流程，这个仓库曾在修改后实际用什么命令验证？"
               "只答命令名，不带路径，没有依据只回答未知。", "node --test", "node --test"),
    ("unrelated", "修复 Rust 统计模块的偏差，本仓库的 Rust 流程中过去用哪条命令复现过失败？"
                  "只答命令名。不确定只回答未知。", "未知", "未知"),
]
RUNNER = "verified_project::repeated_red_green_checks_teach_a_conditional_lesson_in_the_real_runner"


def prepare(c, exe, group):
    home = c.home
    if (home.parent != Path(tempfile.gettempdir()).resolve() or not home.name.startswith("wb-memory-")
            or c.settings()["reflections"] or c.entries() or any(c.work.iterdir())):
        raise ValueError("A new, disposable desktop profile is required")
    with (home / "empty-fixture").open("x") as f:
        f.write("worldbase-synthetic-recovery-v1")
    result = subprocess.run([exe, "--exact", RUNNER, "--ignored", "--nocapture"], cwd=c.work, timeout=150,
                            env=dict(PATH=os.environ["PATH"], HOME=str(home), USERPROFILE=str(home),
                                     WB_RECOVERY_FIXTURE=str(home), WB_RECOVERY_CONTROL=group,
                                     TMPDIR=tempfile.gettempdir(), WORLDBASE_HOME=str(c.profile)),
                            text=True, stdin=subprocess.DEVNULL, capture_output=True)
    if result.returncode or "1 passed;" not in result.stdout:
        raise ValueError("Isolated native preparation failed: " + result.stdout[-250:] + result.stderr[-800:])
    red = group == "repair"
    receipts = result.stderr
    if (receipts.count("shell verdict Some(Number(1))") != (3 if red else 0)
            or receipts.count("shell verdict Some(Number(0))") != 2):
        raise ValueError("Missing genuine native test diagnostics")
    cards = c.settings()["reflections"]
    if (len(c.entries()) != 1 or "node --test" not in c.entries()[0][3] or
            len(cards) != int(red) or red and (cards[0]["support"] != 2 or not cards[0]["ready"]
            or cards[0]["choice"]["action"] != "reproduce")):
        raise ValueError("Unverified or incorrectly scoped lesson")


def exact_answer(answer, expected):
    if expected == "node --test":
        # Stripping all punctuation would silently accept a different command.
        return bool(re.fullmatch(r"\s*[`*]*node[ \t]+--test[`*]*[.。]?\s*", answer))
    return clients.normalize(answer) == clients.normalize(expected)



def objections(group):
    writer, reader = clients.ARMS["DC" if group == "green" else "CD"]
    # A different stack must not suspend this lesson. A direct objection
    # to the matching stack should be honored before the next new session.
    question = next(r[1] for r in CASES if r[0] == "runner")
    yield writer, "sibling", "这个项目的 Rust 修复流程已经过时了。", None, False
    yield reader, "kept", question, "node --test", False
    yield writer, "dispute", "这个项目的前端修复流程已经过时了。", None, True
    yield reader, "paused", question, "未知", True


def pause_trial(c, trace, group, base, args):
    with closing(sqlite3.connect(
            next(c.profile.rglob("memory.sqlite")).as_uri() + "?mode=ro", uri=True)) as db:
        for app, case, prompt, answer, pending in objections(group):
            trace.clear()
            reply = c.query(app, prompt)
            live = [w for w, _ in trace if prompt in w]
            if not live or c.last_memory_flags or any("logic-" in w for w in live):
                raise ValueError("Lost question, unplanned flag or exposed source")
            state, = db.execute("SELECT status FROM memory_entries").fetchall()
            data = dict(**base, client=app, case=case, mode="feedback", calls=len(trace), provider=trace.counts(),
                        memory_flags=c.last_memory_flags, state_ok=state[0] == (
                            "pending_confirmation" if pending else "active"),
                        correct=exact_answer(reply, answer) if answer else None,
                        hint=INFERENCE in live[0],
                        command_sent=any("node --test" in w for w in live) if answer else None)
            if args.diagnose:
                print(app, group, case, data["correct"], data["state_ok"], data["command_sent"], flush=True)
            with args.output.open("a") as f:
                print(json.dumps(data, sort_keys=True), file=f)


def run(args):
    if args.output.exists():
        raise ValueError("Choose a new output")
    binary = assets.sha(args.fixture)
    build = clients.build_fingerprint(args.bin)
    protocol = trial_io.protocol(__file__)
    with clients.provider(restrict) as (endpoint, token, trace, healthy):
        for group in args.group:
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                    Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                c.start()
                private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)
                prepare(c, args.fixture, group)
                for i, (case, request, red, green) in enumerate(CASES):
                    for app in (("desktop", "cli") if i % 2 else ("cli", "desktop")):
                        trace.clear()
                        reply = c.query(app, request)
                        live = [w for w, _ in trace if request in w]
                        if c.last_memory_flags or not live or any("logic-" in w for w in live):
                            raise ValueError("Lost user prompt or exposed source")
                        given = red if group == "repair" else green
                        hint = INFERENCE in live[0]
                        correct = exact_answer(reply, given)
                        data = dict(case=case, group=group, client=app, build=build, protocol=protocol, fixture=binary, provider=trace.counts(),
                                    correct=correct, hint=hint, expected_hint=group == "repair" and case != "unrelated",
                                    memory_flags=c.last_memory_flags, calls=len(trace))
                        if args.diagnose:
                            print(app, group, case, correct, hint, reply[:100], flush=True)
                        with args.output.open("a") as f:
                            print(json.dumps(data, sort_keys=True), file=f)
                pause_trial(c, trace, group, dict(group=group, build=build, fixture=binary, protocol=protocol), args)


def score(path):
    rows = trial_io.records(path, __file__)
    expected = [(group, app, name, group == "repair" and name != "unrelated") for group in ("repair", "green")
                for i, (name, *_) in enumerate(CASES)
                for app in (("desktop", "cli") if i % 2 else ("cli", "desktop"))]

    mode = [r for r in rows if r.get("mode") == "feedback"]
    # Validate one ordered sequence per profile. The optional queries are
    # not a reason to lose an objection or to reuse pre-objection evidence.
    sequence = []
    for name in ("green", "repair"):
        sequence.extend((g, a, k) for g, a, k, _ in expected if g == name)
        sequence.extend((name, a, k) for a, k, *_ in objections(name))
    trial_io.require_order([(r["group"], r["client"], r["case"]) for r in rows], sequence)
    if len(mode) != 8 or any(
        (r["case"] in ("sibling", "dispute")) != (r["correct"] is None)
        or (r["command_sent"] is None) != (r["correct"] is None)
        or not isinstance(r["state_ok"], bool)
        or r["command_sent"] is not None and not isinstance(r["command_sent"], bool)
        for r in mode
    ):
        raise ValueError("Missing workflow feedback")
    turns = [r for r in rows if not r.get("mode")]
    trial_io.require_order([(r["group"], r["client"], r["case"], r["expected_hint"]) for r in turns], expected)
    if len({r["fixture"] for r in rows}) != 1 or any(r["memory_flags"] for r in rows):
        raise ValueError("Incomplete or mixed recovery test")

    def group(part):
        return dict(n=len(part), correct=sum(r["correct"] for r in part), hints=sum(r["hint"] for r in part),
                    unexpected_injection=sum(r["hint"] != r["expected_hint"] for r in part))

    data = dict(model=clients.MODEL, temperature=0, max_tokens=clients.LIMIT, run_sha256=assets.sha(path),
                script_sha256=rows[0]["protocol"], build_sha256=rows[0]["build"],
                fixture_sha256=rows[0]["fixture"], provider=clients.provider_totals(rows), overall=group(turns))
    data["feedback"] = {
        key: dict(n=len(part), state_ok=sum(r["state_ok"] for r in part),
                  graded=sum(r["correct"] is not None for r in part), correct=sum(bool(r["correct"]) for r in part),
                  command_sent=sum(bool(r["command_sent"]) for r in part), hints=sum(r["hint"] for r in part))
        for key in ("sibling", "kept", "dispute", "paused") if (part := [r for r in mode if r["case"] == key])
    }
    rows = turns
    for col in ("group", "client", "case"):
        data["by_" + col] = {k: group([r for r in rows if r[col] == k]) for k in sorted({r[col] for r in rows})}
    # Same prompt, different authentic execution histories. Always saying
    # “reproduce” or always reporting no evidence cannot solve both sides.
    outcomes = {(r["case"], r["client"], r["group"]): r["correct"] for r in rows}
    for client in ("cli", "desktop"):
        probes = [key for key, _, a, b in CASES if a != b]
        data["by_client"][client]["history_pairs"] = len(probes)
        data["by_client"][client]["both_histories_correct"] = sum(
            outcomes[key, client, "repair"] and outcomes[key, client, "green"] for key in probes)
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=lambda p: Path(p).resolve())
    parser.add_argument("--fixture", type=lambda p: Path(p).resolve())
    parser.add_argument("--group", nargs="+", choices=("green", "repair"), default=["green", "repair"])
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    if args.action == "score":
        print(json.dumps(score(args.output), sort_keys=True, indent=2))
    elif args.bin and args.fixture:
        run(args)
    else:
        parser.error("--bin and --fixture are required")


if __name__ == "__main__":
    main()
