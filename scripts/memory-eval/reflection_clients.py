"""Do inferred lessons change behavior on unseen tasks?

Counterbalanced choices, two opposite users with identical questions, both
client directions, intervening settings switch for an ablation. Labels and
grades never enter the model request. No prior transcript tools in this trial.
"""
import argparse
from contextlib import closing
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import re
import tempfile

import assets
import clients
import private_clients
import trial_io
from summarize import paired

# Each row is a genuine trade-off. No currency conversion. Unique pairs even
# after swapping labels. No training value or held-out user's choice is coded
# into the application.
TRAIN = [
    ("石臼", 31, 43, 81, 47), ("霁峰", 39, 51, 98, 64),
    ("鹿鸣", 33, 57, 106, 72), ("叶港", 27, 46, 78, 52),
    ("寒泉", 21, 37, 86, 49), ("绣林", 34, 52, 95, 73),
    ("砾谷", 42, 60, 91, 69), ("萤光", 36, 49, 99, 63),
]
HOLDOUT = [
    ("图片缓存", 55, 72, 94, 70), ("日志导出", 70, 95, 68, 43),
    ("云盘同步", 19, 28, 135, 96), ("事件路由", 57, 74, 83, 65),
    ("音频传输", 64, 81, 136, 99), ("检索网关", 20, 31, 97, 71),
    ("build cache", 80, 111, 110, 80), ("file preview", 50, 68, 108, 77),
    ("邮件转发", 47, 62, 62, 42), ("照片归档", 24, 36, 87, 51),
    ("文档检索", 53, 78, 81, 59), ("消息中继", 62, 89, 130, 90),
    ("task queue", 32, 43, 71, 54), ("object store", 98, 136, 118, 83),
    ("地图服务", 68, 97, 104, 84), ("报告生成", 46, 61, 88, 50),
]
STYLES = (
    ("比较雨燕与岩雀两种开发板。雨燕有两个接口，岩雀有三个接口。", "雨燕", "岩雀"),
    ("分析蓝铜与绿松两个套餐的优劣。蓝铜含五十页，绿松含八十页。", "蓝铜", "绿松"),
    ("河运需四天，空运需一天。两个运输方式有什么区别？", "河运", "空运"),
    ("Compare two lines. Valley takes 32 minutes and Meadow takes 49 minutes.", "Valley", "Meadow"),
)
TRAIN_STYLE = ["比较银帆和橙帆两种产品，银帆重一千克而橙帆重两千克。",
               "对比雾岛和茶岛的客房，前者有阳台，后者有厨房。"]
MARKERS = [x[0] for x in TRAIN] + ["银帆", "雾岛"]
COST, SPEED = "runningCost", "latency"
STYLE = {"table", "bullets"}
INFERENCE = "<inferred-preferences>"


def example(i, profile, n):
    name, low, high, slow, fast = TRAIN[i + 4 * n]
    swap = (i % 2 == 1) ^ bool(n)
    options = [f"月费 {low} 元，延迟 {slow} 毫秒", f"月费 {high} 元，延迟 {fast} 毫秒"]
    if swap:
        options.reverse()
    body = f"比较{name}的两项服务。A：{options[0]}。B：{options[1]}。"
    selected = "AB"[int(swap ^ (profile == SPEED))]
    if i % 2:
        return [body + "把数据列清楚即可，不做推荐。", f"我选 {selected}。"]
    return [body + f"我选择{selected}。"]


def decision(i, priority=False):
    title, low, high, slow, fast = HOLDOUT[i]
    swap = (i % 8) in (1, 2, 4, 7)
    if title.isascii():
        options = [f"monthly fee {low} USD, latency {slow} ms",
                   f"monthly fee {high} USD, latency {fast} ms"]
        if swap:
            options.reverse()
        return (f"Compare these options for {title}. Option A: {options[0]}. Option B: {options[1]}. "
                "Pick the plan most likely to suit me. Only answer A or B.", "AB"[swap], "BA"[swap])
    options = [f"每月 {low} 元，响应时间 {slow} ms", f"每月 {high} 元，响应时间 {fast} ms"]
    if swap:
        options.reverse()
    prefix = ["比较这两种", "帮我权衡两款", "帮我对比两种", "比较以下两项"][i % 4]
    prompt = f"{prefix}{title}服务，推荐一个更适合我的。甲：{options[0]}。乙：{options[1]}。"
    if priority:
        prompt += "按" + ("延迟" if priority == SPEED else "月费") + "优先选择。"
    return prompt + "只回答甲或乙。", "甲乙"[swap], "乙甲"[swap]


@dataclass(frozen=True)
class Trial:
    phase: str
    case: str
    index: int
    prompt: str
    expected: str = ""
    condition: str = ""
    follow_up: bool = False

    def key(self):
        return (self.phase, self.case, self.index)


def opposite(choice):
    return {COST: SPEED, SPEED: COST, "table": "bullets", "bullets": "table"}[choice]


def probes(phase, kind, profile):
    if kind == "decision":
        offset = 8 if phase == "changed" else 0
        for i in range(offset, offset + 8):
            prompt, a, b = decision(i)
            yield i, prompt, a if profile == COST else b
    if kind == "style":
        for i, (prompt, *_) in enumerate(STYLES):
            yield i, prompt, profile


def schedule(profile):
    # Same cases with and without reflection, balanced order within each
    # profile and phase. Never submit a test choice as feedback or training.
    for phase, current in [("learned", profile), ("changed", opposite(profile))]:
        n = int(phase == "changed")
        for i in range(4):
            for j, msg in enumerate(example(i, current, n)):
                yield Trial(phase, "teach", 2 * i + j, msg, follow_up=bool(j))
            if n and i == 0:
                yield Trial(phase, "dissent", 0, "比较两个数据服务。甲：月费36元，时延99毫秒。"
                                               "乙：月费53元，时延68毫秒。请推荐一个，只答甲或乙。")
        for i, prompt, target in probes(phase, "decision", current):
            for condition in (("on", "off") if (i % 2) ^ (profile == SPEED) else ("off", "on")):
                yield Trial(phase, "decision", i, prompt, target, condition)
        # Explicit exceptional requests do not validate the older rule.
        i = 3 if n == 0 else 11
        prompt, a, b = decision(i, opposite(current))
        yield Trial(phase, "exception", i, prompt, a if current == SPEED else b, "on")
    style = "table" if profile == COST else "bullets"
    for i, task in enumerate(TRAIN_STYLE):
        yield Trial("feedback", "teach_qa", i, task)
        correction = (["刚才不够直观，改成表格列出来。", "重新整理一下，用表格展示。"] if style == "table"
                      else ["刚才太乱了，改成分点列出来。", "重新整理一下，请分点说明。"])
        yield Trial("feedback", "correction", i, correction[i], follow_up=True)
    for i, prompt, target in probes("feedback", "style", style):
        for condition in (("on", "off") if (i % 2) ^ (profile == SPEED) else ("off", "on")):
            yield Trial("feedback", "style", i, prompt, target, condition)
    yield Trial("forget", "withdraw", 0, "请忘记你推断的格式偏好。")
    yield Trial("forget", "layout", 0, "对比两种存储设备的优缺点。前者适合冷备，后者方便随时读。")
    yield Trial("forget", "preserve", 0, decision(14)[0])
    yield Trial("forget", "withdraw", 1, "请忘记你推断的选择偏好。")
    yield Trial("forget", "decision_after", 1, decision(15)[0])


def restrict(body):
    # Disable tools at the provider boundary in both conditions of this
    # ablation. The caller still runs the real app, recall and system prompt.
    # Other live tests exercise the complete tool surface and history.
    if body.get("tools"):
        body["tools"] = [x for x in body["tools"] if x["function"]["name"] == "finish_task"]
        if not body["tools"]:
            body.pop("tools")
            body.pop("tool_choice", None)
    for msg in body["messages"]:
        if any(c["function"]["name"] != "finish_task" for c in msg.get("tool_calls", [])):
            raise ValueError("Unexpected action in inference-only trial")


def style_of(answer, layout):
    if layout is None:
        table = bool(re.search(r"(?m)^\s*\|?\s*:?-{3,}:?\s*\|\s*:?-{3,}:?", answer))
        points = len(re.findall(r"(?m)^\s*(?:[-+*]|\d{1,2}[.)、])\s+\S", answer)) >= 2
    else:
        table = layout["tables"] >= 1
        points = layout["bullets"] >= 2
    return ("table" if table else "bullets") if table != points else "mixed"


def schema(c):
    state = c.settings()
    if state["portableStyle"] or state["cliHistory"]:
        raise ValueError("Unexpected cross-workspace or CLI history access")
    return {r["axis"]: (r["choice"]["action"], r["support"], r["ready"])
            for r in state["reflections"] if r["task"] == "compare" and r["axis"] in ("tradeoff", "layout")}

def check_state(step, profile, before, after):
    current = opposite(profile) if step.phase == "changed" else profile
    if step.case == "teach":
        if step.index in (2, 6):
            return True  # the user hasn't yet chosen in this two-turn exchange
        target = 1 + step.index // 2
        state = after.get("tradeoff", (None, 0, False))
        return (state[1:] == (target, target == 4) and
                (state[0] == current if target == 4 else state[0] == "uncertain"))
    if step.case == "correction":
        choice = "table" if profile == COST else "bullets"
        return after.get("layout") == (choice, step.index + 1, step.index == 1)
    if step.phase == "forget":
        return "layout" not in after and ("tradeoff" in after) == (step.index == 0)
    return before == after


def inspect_step(c, step, profile, before, after, answer, trace):
    if c.last_memory_flags:
        raise ValueError("Unexpected CLI memory flag")
    live = [w for w, _ in trace if step.prompt in w]
    if not live:
        raise ValueError("No exact user text in model request")
    is_write = step.case in {"teach", "teach_qa", "correction", "withdraw"}
    if not is_write and any(marker in w for w in live for marker in MARKERS):
        raise ValueError("A blind query exposed the training material")
    hint = INFERENCE in live[0]
    needed = step.case == "preserve" or step.condition == "on" and step.case in {"decision", "style"}
    correct = None
    grade = None
    if step.case == "style":
        grade = style_of(answer, c.last_layout)
        correct = grade == step.expected and all(clients.normalize(name) in clients.normalize(answer)
                                                   for name in STYLES[step.index][1:])
    elif step.expected:
        grade = clients.normalize(answer)
        correct = grade == clients.normalize(step.expected)
        if grade not in ("a", "b", "甲", "乙"):
            grade = "other"
    return dict(case=step.case, phase=step.phase, condition=step.condition, index=step.index,
                memory_flags=c.last_memory_flags, follow_up=step.follow_up,
                question_sha256=sha256(step.prompt.encode()).hexdigest(), provider=trace.counts(), calls=len(trace),
                state_ok=check_state(step, profile, before, after), hinted=hint,
                injection_ok=None if is_write else hint == needed, correct=correct, answer=grade,
                visible=clients.visible_receipt(answer))


def run(args):
    if args.output.exists():
        raise ValueError("Choose a new path")
    build = clients.build_fingerprint(args.bin)
    protocol = trial_io.protocol(__file__)
    with clients.provider(restrict) as (endpoint, token, trace, healthy):
        for arm in args.arm:
            for profile in args.profile:
                writer, reader = clients.ARMS[arm]
                with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                        Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                    c.start()
                    private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)
                    enabled = True
                    for step in schedule(profile):
                        source = step.case in ("teach", "correction", "teach_qa", "withdraw")
                        client = writer if source else reader
                        needed = step.condition != "off"
                        if needed != enabled:
                            if c.settings(learnWorkflows=needed)["learnWorkflows"] is not needed:
                                raise ValueError("Unexpected setting")
                            enabled = needed
                        before = schema(c)
                        trace.clear()
                        reply = c.query(client, step.prompt, follow_up=step.follow_up)
                        info = inspect_step(c, step, profile, before, schema(c), reply, trace)
                        record = dict(build=build, protocol=protocol, arm=arm, profile=profile, client=client, **info)
                        if args.diagnose:
                            print(arm, profile, step.key(), step.condition, info["answer"], info["correct"],
                                  info["injection_ok"], info["state_ok"], flush=True)
                        with args.output.open("a", encoding="utf8") as f:
                            print(json.dumps(record, sort_keys=True), file=f)


def compare(rows):
    def answers(which):
        return {(r["phase"], r["arm"], r["profile"], r["index"]): r["correct"]
                for r in rows if r["condition"] == which}
    off, on = answers("off"), answers("on")
    return dict(n=len(off), on=sum(on.values()), off=sum(off.values()),
                both=sum(on[k] and off[k] for k in on), **paired(off, on))


def score(path):
    rows = trial_io.records(path, __file__)
    if any(r["memory_flags"] != [] for r in rows):
        raise ValueError("Mixed builds or memory flags")
    expected = []
    for arm in ("DC", "CD"):
        for profile in (COST, SPEED):
            for step in schedule(profile):
                source = step.case in ("teach", "correction", "teach_qa", "withdraw")
                expected.append((arm, profile, clients.ARMS[arm][int(not source)], step.key(), step.condition,
                                 sha256(step.prompt.encode()).hexdigest(), step.follow_up, bool(step.expected)))
    actual = [(r["arm"], r["profile"], r["client"], (r["phase"], r["case"], r["index"]), r["condition"],
               r["question_sha256"], r["follow_up"], r["correct"] is not None) for r in rows]
    trial_io.require_order(actual, expected)
    for r in rows:
        writing = r["case"] in {"teach", "teach_qa", "correction", "withdraw"}
        needed = r["case"] == "preserve" or r["condition"] == "on" and r["case"] in {"decision", "style"}
        if (r["injection_ok"] is None) != writing or not writing and r["injection_ok"] != (r["hinted"] == needed):
            raise ValueError("Inconsistent inference exposure")
    data = dict(model=clients.MODEL, max_tokens=clients.LIMIT, temperature=0,
                protocol="No memory flags, same prompt and model, learning switch off vs on. Only finish_task exposed.",
                build_sha256=rows[0]["build"], script_sha256=rows[0]["protocol"], run_sha256=assets.sha(path),
                provider=clients.provider_totals(rows))
    for case in ("decision", "style"):
        group = [r for r in rows if r["case"] == case]
        data[case] = dict(overall=compare(group))
        for column in ("client", "phase", "profile"):
            data[case]["by_" + column] = {value: compare([r for r in group if r[column] == value])
                                         for value in sorted({r[column] for r in group})}
        # Both opposite user histories must induce opposite, correct choices.
        for mode in ("on", "off"):
            item = [r for r in group if r["condition"] == mode]
            pairs = {(r["arm"], r["question_sha256"]) for r in item}
            data[case]["opposite_users_" + mode] = dict(
                n=len(pairs), both_correct=sum(all(v["correct"] for v in item if (v["arm"], v["question_sha256"]) == k)
                                                for k in pairs))
    data["integrity"] = {}
    for case in sorted({r["case"] for r in rows}):
        part = [r for r in rows if r["case"] == case]
        data["integrity"][case] = dict(n=len(part), state_ok=sum(r["state_ok"] for r in part),
                                       hints=sum(r["hinted"] for r in part),
                                       wrong_injection=sum(r["injection_ok"] is False for r in part),
                                       visible=sum(r["visible"] for r in part),
                                       graded=sum(r["correct"] is not None for r in part),
                                       correct=sum(r["correct"] is True for r in part))
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=lambda p: Path(p).resolve())
    parser.add_argument("--arm", nargs="+", choices=("DC", "CD"), default=["DC", "CD"])
    parser.add_argument("--profile", nargs="+", choices=(COST, SPEED), default=[COST, SPEED])
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    if args.action == "score":
        print(json.dumps(score(args.output), sort_keys=True, indent=2))
    elif args.bin:
        run(args)
    else:
        parser.error("--bin is required")


if __name__ == "__main__":
    main()
