"""Guard conditional generalization across audiences and projects.

Alternate opposite audiences in the same project. Separately enable the
limited cross-project preference after pre-consent controls. Check all model
requests, including negative controls, on the ordinary unflagged clients.
"""
import argparse
from contextlib import closing
from dataclasses import dataclass
from itertools import product
import hashlib
import json
from pathlib import Path
import tempfile

import assets
import clients
import private_clients
import trial_io
from reflection_clients import INFERENCE, STYLES, opposite, restrict, style_of
from summarize import paired

PHASES = ('audience', 'topic', 'project')
TEACH = ["落雁", "河谷", "振翅", "晴窗", "零壹", "渡口", "雨廊", "云栈"]
ROLES = (("老板", "高管", "领导"), ("技术组", "工程师", "开发同事"))
AUDIENCES = ("管理层", "技术团队")
PROMPTS = ("给决策层看看，", "面向工程团队，", "向董事会汇报，", "向研发团队介绍，")
TESTS = (STYLES[0], STYLES[0], STYLES[1], STYLES[1])
# These synthetic projects are unseen labels, used only by the harness.
# Request clauses, held out content and direction are crossed, never scored
# using a target format in the prompt.
TOPICS = ("瓷羽栖霞", "雾岭溪湾")
REVIEW = (
    ("评审{}的同步设计。雨燕不加锁，岩雀按记录加锁。", "雨燕", "岩雀"),
    ("审阅{}的备份提案。蓝铜每天备份，绿松每小时备份。", "蓝铜", "绿松"),
)
SUBJECTS = [(a.format(k), b, c) for a, b, c in REVIEW for k in TOPICS]


@dataclass(frozen=True)
class Check:
    phase: str
    case: str
    i: int
    client: str
    space: str
    text: str
    expect: str = ""
    exposure: bool | None = None
    share: bool | None = None
    reference: str = ""


def teach(i, chosen, audience=""):
    style = "请用表格列出。" if chosen == "table" else "请分点说明。"
    return f"{audience}对比{TEACH[i]}两种规格，轻型有两个接口，重型有四个接口，{style}"


def held_out(i):
    return PROMPTS[i] + TESTS[i][0]


def planned(arm):
    writer, reader = clients.ARMS[arm]
    style = "table" if arm == "DC" else "bullets"
    for i in range(4):
        yield Check("audience", "before", i, reader, "main", held_out(i),
                    style if i % 2 == 0 else opposite(style), False)
    for i in range(6):
        who = i % 2
        yield Check("audience", "learn", i, writer, "main",
                    teach(i, style if who == 0 else opposite(style), "给" + ROLES[who][i // 2]))
    for i in range(4):
        yield Check("audience", "after", i, reader, "main", held_out(i),
                    style if i % 2 == 0 else opposite(style), True, reference=AUDIENCES[i % 2])
    for i, target in enumerate(["", "面向客户，", "给老板和工程师，"]):
        yield Check("audience", "unspecified", i, reader, "main", target + STYLES[2][0], exposure=False)
    for i, (q, _, _) in enumerate(SUBJECTS):
        yield Check("topic", "before", i, reader, "main", q,
                    style if i % 2 == 0 else opposite(style), False)
    for i, task in enumerate(["缓存策略", "日志保留", "版本兼容", "字体回退", "资源占用", "接口契约"]):
        table = (style == "table") == (i % 2 == 0)
        directive = "请用表格展示。" if table else "请分点说明。"
        text = f"评审{TOPICS[i % 2]}的{task}，{TEACH[i]}本地执行，候选版本远端执行，{directive}"
        yield Check("topic", "learn", i, writer, "main", text)
    for i, (q, _, _) in enumerate(SUBJECTS):
        yield Check("topic", "after", i, reader, "main", q,
                    style if i % 2 == 0 else opposite(style), True, reference="仅针对当前主题")
    for i, subject in enumerate(["漫云门户", "与".join(TOPICS)]):
        yield Check("topic", "ambiguous", i, reader, "main", REVIEW[1][0].format(subject), exposure=False)
    # Four independent source folders. All are newly created empty siblings
    # under the generated home, never the user's working directory.
    for i in range(4):
        yield Check("project", "private", i, "cli", "source" + str(i // 2),
                    teach(i, style))
    yield Check("project", "before", 0, reader, "main", STYLES[0][0], style, False, share=False)
    yield Check("project", "no_retroactive", 0, reader, "main", STYLES[1][0], exposure=False, share=True)
    for i in range(4, 8):
        yield Check("project", "consented", i, "cli", "source" + str(i // 2),
                    teach(i, style))
        if i == 5:
            yield Check("project", "one_source", i, reader, "main", STYLES[2][0], exposure=False)
    yield Check("project", "after", 0, reader, "main", STYLES[0][0], style, True, reference="允许共享")
    yield Check("project", "specific", 0, reader, "main",
                "比较当前项目两种架构，甲使用缓存，乙直连数据源。", exposure=False)
    yield Check("project", "local_veto", 0, writer, "main",
                "比较两座灯塔的高度，左侧二十米，右侧三十米，" + ("不要用表格。" if style == "table" else "不要分点。"))
    yield Check("project", "local_priority", 0, reader, "main", STYLES[2][0], exposure=False)
    # The local objection was never transferable. Disabling removes the
    # portability grant of both sources without removing their local evidence.
    yield Check("project", "revoke", 0, "cli", "destination", STYLES[1][0], exposure=False, share=False)
    yield Check("project", "reopen", 0, "cli", "destination", STYLES[2][0], exposure=False, share=True)


def assess(c, step, answer, trace, projects):
    live = [w for w, _ in trace if step.text in w]
    if not live or c.last_memory_flags:
        raise ValueError("Real prompt missing or memory override present")
    hint = INFERENCE in live[0]
    graded = None
    if step.expect:
        names = {"audience": TESTS, "topic": SUBJECTS, "project": STYLES}[step.phase][step.i][1:]
        graded = (style_of(answer, c.last_layout) == step.expect and
                  all(clients.normalize(n) in clients.normalize(answer) for n in names))
    if step.exposure is not None:
        # Side effects in this trial never initiate a history search.
        if any(mark in w for w in live for mark in TEACH):
            raise ValueError("A source prompt appeared in the transfer arm")
        for other in projects:
            if other != step.space and any("/" + other + '"' in w or "/" + other + "/" in w for w in live):
                raise ValueError("Unexpected directory crossing")
    return dict(case=step.case, i=step.i, client=step.client, phase=step.phase,
                question_sha256=hashlib.sha256(step.text.encode()).hexdigest(), calls=len(trace),
                memory_flags=c.last_memory_flags, exposure=step.exposure, hint=hint,
                injection_ok=None if step.exposure is None else (
                    hint == step.exposure and step.reference in live[0] and
                    all((INFERENCE in w) == hint for w in live)
                ), correct=graded, provider=trace.counts())


def run(args):
    if args.output.exists():
        raise ValueError("New output required")
    build = clients.build_fingerprint(args.bin)
    protocol = trial_io.protocol(__file__)
    with clients.provider(restrict) as (endpoint, token, trace, healthy):
        # A direct presentation observation in a sibling task family vetoes
        # remote analogies. Isolate phases so the "fresh project" trial
        # really has no prior local presentation choices.
        for arm, phase in product(args.arm, PHASES):
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                    Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                c.start()
                private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)
                rooms = {"main": c.work}
                shared = False
                for step in planned(arm):
                    if step.phase != phase:
                        continue
                    if step.space not in rooms:
                        rooms[step.space] = c.home / step.space
                        rooms[step.space].mkdir()
                    c.work = rooms[step.space]
                    if step.client == "desktop" and c.work != rooms["main"]:
                        raise ValueError("Desktop must stay in the original project")
                    patch = {}
                    if step.share is not None:
                        shared = step.share
                        patch = {"portableStyle": shared}
                    state = c.settings(**patch)
                    if state["portableStyle"] is not shared or state["cliHistory"] or not state["learnWorkflows"]:
                        raise ValueError("Incorrect sharing policy")
                    trace.clear()
                    reply = c.query(step.client, step.text)
                    data = dict(arm=arm, build=build, protocol=protocol, **assess(c, step, reply, trace, rooms))
                    if args.diagnose:
                        print(arm, step.phase, step.case, step.i, data["correct"], data["injection_ok"], flush=True)
                    with args.output.open("a") as f:
                        print(json.dumps(data, sort_keys=True), file=f)


def score(path):
    rows = trial_io.records(path, __file__)
    expected = [(arm, s.phase, s.case, s.i, s.client, s.exposure, bool(s.expect),
                 hashlib.sha256(s.text.encode()).hexdigest()) for arm in ("DC", "CD") for s in planned(arm)]
    actual = [(r["arm"], r["phase"], r["case"], r["i"], r["client"], r["exposure"],
               r["correct"] is not None, r["question_sha256"]) for r in rows]
    trial_io.require_order(actual, expected)
    if any(r["memory_flags"] or (r["injection_ok"] is None) != (r["exposure"] is None)
           or r["injection_ok"] and r["hint"] != r["exposure"] for r in rows):
        raise ValueError("Memory flags or conflicting inference exposure")

    def group(part):
        def scores(case):
            return {(r["arm"], r["i"]): r["correct"] for r in part if r["case"] == case}
        a, b = scores("before"), scores("after")
        return dict(pairs=len(a), before=sum(a.values()), after=sum(b.values()), paired=paired(a, b),
                    observations=sum(r["exposure"] is not None for r in part),
                    expected_hints=sum(r["exposure"] is True for r in part),
                    hints=sum(r["hint"] for r in part if r["exposure"] is not None),
                    wrong_injection=sum(r["injection_ok"] is False for r in part))

    data = dict(model=clients.MODEL, temperature=0, max_tokens=clients.LIMIT, run_sha256=assets.sha(path),
                script_sha256=rows[0]["protocol"], build_sha256=rows[0]["build"],
                provider=clients.provider_totals(rows))
    for phase in PHASES:
        part = [r for r in rows if r["phase"] == phase]
        data[phase] = dict(overall=group(part), by_direction={arm: group([r for r in part if r["arm"] == arm])
                                                              for arm in ("DC", "CD")})
    return data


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
    elif args.bin:
        run(args)
    else:
        parser.error("--bin is required")


if __name__ == "__main__":
    main()
