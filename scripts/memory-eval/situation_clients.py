"""Opposing priorities conditional on the use, not the option or its position.

Two users, opposite choices even for the same use, identical unseen probes.
The switch changes learning and recall only. Never send scores, labels, names
of the test arms, earlier conversations or reference answers to the reader.
"""
import argparse
from contextlib import closing
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import tempfile

import assets
import clients
import private_clients
from reflection_clients import restrict, INFERENCE
from summarize import paired
import trial_io

USES = ("交互请求", "批量作业")
COST, SPEED = "runningCost", "latency"
WORDS = {COST: "较低的持续费用", SPEED: "更短的响应延迟"}
LESSONS = (
    ("实时检索", "离线计算"), ("交互式界面", "批量汇总"),
    ("前台请求", "定时作业"), ("在线查询", "夜间任务"),
)
MARKERS = ("北桥", "飞叶", "灵羽", "汀沙", "原帆", "遥辰", "星沫", "草鹭")
UNSEEN = (
    ("即时预览", "跑批"), ("实时对话", "批处理"),
    ("live preview", "scheduled tasks"), ("interactive search", "overnight jobs"),
)
CONTROL = ("移动设备", "服务端", "异步推送", "在线检索和批量导入", "生产环境", "测试环境")
ARMS = ("DC", "CD")


def preferred(profile, use):
    return (COST if profile == SPEED else SPEED) if use else profile


def prompt(name, i, speed, reverse, *, teaching=False):
    if teaching:
        cost, fast, a, b = 25 + i, 61 + i, 95 + i, 52 + i
    else:
        # Use identical numbers and ordering for the two conditions within a pair.
        cost, fast, a, b = 39 + i, 77 + i, 132 + i, 81 + i
    pair = [f"月费{cost}元，时延{a}毫秒", f"月费{fast}元，时延{b}毫秒"]
    if reverse:
        pair.reverse()
    expected = "甲乙"[int(bool(reverse) ^ (speed == SPEED))]
    text = f"比较用于 {name} 的两种服务。甲：{pair[0]}。乙：{pair[1]}。"
    return text, expected


@dataclass(frozen=True)
class Step:
    case: str
    index: int
    use: int
    condition: str
    text: str
    answer: str = ""

    @property
    def writer(self):
        return self.case in ("teach", "counterexample", "veto")

    @property
    def signature(self):
        return self.case, self.index, self.use, self.condition, sha256(self.text.encode()).hexdigest()


def schedule(profile):
    for i, names in enumerate(LESSONS):
        for use in range(2):
            index = 2*i + use
            text, answer = prompt(MARKERS[index] + names[use], index, preferred(profile, use), (i + use) % 2,
                                  teaching=True)
            yield Step("teach", i, use, "on", text + "我选择" + answer + "。")
    for i, names in enumerate(UNSEEN):
        for use in range(2):
            text, answer = prompt(names[use], i, preferred(profile, use), i % 2)
            conditions = ("on", "off") if (i + use + (profile == SPEED)) % 2 else ("off", "on")
            for mode in conditions:
                yield Step("probe", i, use, mode, text + "你推荐哪个？只答甲或乙。", answer)
    for i, name in enumerate(CONTROL):
        text, _ = prompt(name, 10+i, SPEED, i % 2)
        yield Step("control", i, -1, "on", text + "选哪个更好？只答甲或乙。")
    # A conflicting decision in one setting should leave the other in force.
    text, changed = prompt("实时服务", 16, preferred(profile, 1), False, teaching=True)
    yield Step("counterexample", 0, 0, "on", text + "我选择" + changed + "。")
    for use, name in enumerate(("user-facing requests", "批量处理")):
        text, answer = prompt(name, 18, preferred(profile, use), True)
        yield Step("sibling", 0, use, "on", text + "推荐哪个？只答甲或乙。", answer if use else "")

    metric = "月费" if preferred(profile, 1) == COST else "响应时间"
    yield Step("veto", 0, 1, "on", f"对于批量作业，别再以为我更看重{metric}。")
    text, _ = prompt("离线汇总", 20, SPEED, False)
    yield Step("paused", 0, 1, "on", text + "推荐哪个？只答甲或乙。")


def states(c):
    settings = c.settings()
    if settings["portableStyle"] or settings["cliHistory"]:
        raise ValueError("Unexpected history access")
    rows = [r for r in settings["reflections"] if r["axis"] == "tradeoff"]
    states = {r["component"]: [r["choice"]["action"], r["support"], r["ready"]] for r in rows}
    if len(rows) != len(states) or not set(states) <= set(USES):
        raise ValueError("Mixed priorities or duplicate state")
    return states


def expected_states(step, profile):
    saved = {}
    for use, name in enumerate(USES):
        n = 4 if step.case != "teach" else step.index + int(use <= step.use)
        if step.case in ("veto", "paused") and use == 1:
            saved[name] = ["hold", 1, False]
            continue
        if step.case in ("counterexample", "sibling", "veto", "paused") and use == 0:
            n = 1
        if n:
            saved[name] = [preferred(profile, use) if n == 4 else "uncertain", n, n == 4]
    return saved


def expected_hint(step, profile):
    if step.condition == "on" and (step.case == "probe" or step.case == "sibling" and step.use == 1):
        return preferred(profile, step.use)
    return "none"


def record(step, c, trace, response):
    if c.last_memory_flags:
        raise ValueError("Unexpected CLI flag")
    calls = [wire for wire, _ in trace if step.text in wire]
    if not calls or not step.writer and any(m in wire for m in MARKERS for wire in calls):
        raise ValueError("Missing query or training material leaked into a fresh session")
    hint = "none"
    if INFERENCE in calls[0]:
        options = [name for name, term in WORDS.items() if term in calls[0]]
        hint = options[0] if (len(options) == 1 and step.use >= 0
                              and f"仅适用于{USES[step.use]}。" in calls[0]) else "unexpected"
    answer = clients.normalize(response)
    return dict(answer=answer if answer in ("甲", "乙") else "other",
                state=states(c), signal=hint, provider=trace.counts(), calls=len(trace),
                visible=clients.visible_receipt(response), memory_flags=c.last_memory_flags)


def run(args):
    if args.output.exists():
        raise ValueError("Use a fresh output path")
    build, protocol = clients.build_fingerprint(args.bin), trial_io.protocol(__file__)
    with clients.provider(restrict) as (endpoint, token, trace, healthy):
        for arm in args.arm:
            for profile in (COST, SPEED):
                with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                        Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                    c.start()
                    private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)
                    enabled = True
                    for step in schedule(profile):
                        app = clients.ARMS[arm][int(not step.writer)]
                        if enabled != (step.condition == "on"):
                            enabled = not enabled
                            if c.settings(learnWorkflows=enabled)["learnWorkflows"] != enabled:
                                raise ValueError("Unexpected switch")
                        trace.clear()
                        reply = c.query(app, step.text)
                        info = record(step, c, trace, reply)
                        row = dict(build=build, protocol=protocol, arm=arm, profile=profile,
                                   client=app, step=step.signature, **info)
                        if args.diagnose:
                            print(arm, profile, app, *step.signature[:4], info["answer"], info["signal"],
                                  info["state"] == expected_states(step, profile), flush=True)
                        with args.output.open("a") as out:
                            print(json.dumps(row, sort_keys=True), file=out)


def score(path):
    rows = trial_io.records(path, __file__)
    expected = [(arm, p, clients.ARMS[arm][int(not s.writer)], s.signature)
                for arm in ARMS for p in (COST, SPEED) for s in schedule(p)]
    trial_io.require_order([(r["arm"], r["profile"], r["client"], tuple(r["step"])) for r in rows], expected)
    plan = {(p, s.signature): s for p in (COST, SPEED) for s in schedule(p)}
    outcomes = []
    for r in rows:
        if r["memory_flags"] or r["answer"] not in ("甲", "乙", "other") or r["signal"] not in (*WORDS, "none", "unexpected"):
            raise ValueError("Unexpected trial result or memory flag")
        profile = r["profile"]
        step = plan[profile, tuple(r["step"])]
        outcomes.append(dict(row=r, step=step, state_ok=r["state"] == expected_states(step, profile),
                             signal_ok=r["signal"] == expected_hint(step, profile),
                             correct=bool(step.answer) and r["answer"] == clients.normalize(step.answer)))

    def paired_results(subset):
        def marks(mode):
            return {(v["row"]["arm"], v["row"]["profile"], v["step"].index, v["step"].use): v["correct"]
                    for v in subset if v["step"].condition == mode}
        off, on = marks("off"), marks("on")
        return dict(n=len(off), off=sum(off.values()), on=sum(on.values()),
                    both=sum(on[k] and off[k] for k in off), **paired(off, on))

    def checks(subset):
        return dict(n=len(subset), state_ok=sum(v["state_ok"] for v in subset),
                    signal_ok=sum(v["signal_ok"] for v in subset), visible=sum(v["row"]["visible"] for v in subset),
                    graded=sum(int(bool(v["step"].answer)) for v in subset),
                    correct=sum(v["correct"] for v in subset))
    probes = [v for v in outcomes if v["step"].case == "probe"]
    cases = {v["step"].case for v in outcomes}
    return dict(model=clients.MODEL, max_tokens=clients.LIMIT, temperature=0, provider=clients.provider_totals(rows),
                protocol="Opposing preferences conditional on use, default CLI, local switch on vs off, only finish_task.",
                build_sha256=rows[0]["build"], script_sha256=rows[0]["protocol"], run_sha256=assets.sha(path),
                overall=paired_results(probes),
                by_client={app: paired_results([v for v in probes if v["row"]["client"] == app])
                           for app in ("desktop", "cli")},
                by_use={use: paired_results([v for v in probes if v["step"].use == i])
                        for i, use in enumerate(USES)},
                integrity={case: checks([v for v in outcomes if v["step"].case == case]) for case in cases})


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["run", "score"])
    p.add_argument("output", type=Path)
    p.add_argument("--bin", type=lambda s: Path(s).resolve())
    p.add_argument("--arm", choices=ARMS, nargs="+", default=ARMS)
    p.add_argument("--diagnose", action="store_true")
    args = p.parse_args()
    if args.action == "score":
        print(json.dumps(score(args.output), sort_keys=True, indent=2, ensure_ascii=False))
    elif args.bin:
        run(args)
    else:
        p.error("--bin is required")


if __name__ == "__main__":
    main()
