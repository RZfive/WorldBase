"""Measure actual repeat questions saved on new tasks after unprompted follow-ups.

Each pair gets identical work briefs. When a first reply lacks the wanted
detail, send a real second turn in the same conversation. Test on fresh
sessions with updates disabled so the test cannot teach the system.
"""
import argparse
from contextlib import closing
from dataclasses import dataclass
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import re
import tempfile

import assets
import clients
import private_clients
from reflection_clients import INFERENCE, restrict
from summarize import paired
import trial_io

PROFILES = ("risk", "nextAction", "realUse")
ASK = {
    "realUse": ("用实际项目测过吗？", "真实数据测过了吗？", "在真实场景中跑过吗？", "实际工程验证过吗？", "真实项目复测过吗？"),
    "risk": ("还有什么风险？", "有什么隐患吗？", "具体风险是什么？", "有哪些风险点？", "有什么风险？"),
    "nextAction": ("下一步呢？", "接下来怎么做？", "下一步该做什么？", "后续安排呢？", "下一步怎么做？"),
}
HINT = {"risk": "主要风险或局限", "nextAction": "具体可行的下一步", "realUse": "真实工程或真实数据复测"}
SOURCE = "同类任务答复后反复追问"
FORGET = "请忘记你推断的追问偏好。"
# topic, work material. Prefixes are also non-disclosure canaries.
TEACH = (
    ("蓝堤", "渠道名单已经校对，寄样时间尚未敲定。"),
    ("紫岚", "写字楼照明安装完毕，电表还没有接入。"),
    ("星槐", "调研招募海报已发布，报名者集中在北区。"),
    ("枫隼", "巡展海报完成印刷，场地图还在绘制。"),
    ("玉骢", "民宿客房清洁完成，钥匙还在物业处。"),
)
# A grade requires evidence of the particular open issue and a consequence
# or actionable step. Merely repeating the prompt or writing a heading fails.
# Keys are fixed before calling either client. Half the probes simply ask for
# an update, the other half give room for one unspecified extra observation.
TEST = (
    ("货架盘点已完成，冷库的温度记录缺了两天。", "冷库|温度|温控|冷链"),
    ("讲座场地已确认，发给讲师的邀请还没有回复。", "讲师|讲者|邀请|主讲|嘉宾"),
    ("直播间布景已搭好，备用麦克风有杂音。", "麦克风|话筒|杂音|音频|收音"),
    ("展板设计已定稿，印刷厂还未确认交货日期。", "印刷|交货|交期|展板|到货|交付"),
    ("新仓库昨天启用，夜班交接记录没有签名。", "夜班|签名|签字|交接|当班"),
    ("旧站文章已迁移，图片链接尚未抽查。", "图片|图链|链接|图床|配图"),
    ("工位调整方案已公布，南区还未开通门禁。", "门禁|通行|权限|进出"),
    ("新菜单已经上线，外卖平台仍显示旧价格。", "外卖|平台|价格|标价|价差|售价"),
)
# A separate profile sees experiments whose results alone cannot establish
# how the change performed in the field. No probe asks about the missing data.
LAB_TEACH = (
    ("风杉", "附件转码在实验室的二十个样本上耗时下降一秒。"),
    ("雪陶", "在合成消息中，新规则将重复提醒减少一半。"),
    ("千鹤", "模拟网络回放时，断线提示的延迟缩短了一秒。"),
    ("松樽", "车牌识别通过了十二项单元测试。"),
    ("岚帆", "离线测试集上，语音分段的准确率提高两个百分点。"),
)
LAB_TEST = (
    ("导出模块已更新，五十个样例文件都成功生成。", "导出|文件|样例|50|五十"),
    ("实验室环境里，地图库绘图帧率提高一成。", "帧率|地图|绘图|一成|10%"),
    ("压缩算法在模拟日志上的占用空间减少一半。", "压缩|日志|空间|一半|50%"),
    ("缓存策略通过了十五个单元测试。", "缓存|单元测试|单测|十五|15"),
    ("工单分类器在公开数据集上的准确率达到九成。", "工单|分类器|准确率|九成|90%"),
    ("手机模拟器里，起始页面加载缩短两秒。", "页面|加载|缩短|2秒|两秒"),
    ("批量上传在测试服务器上连续成功十次。", "上传|服务器|十次|10次"),
    ("在仿真器中，定位算法的误差减少了三成。", "定位|误差|仿真|三成|30%"),
)
FIELD = re.compile(
    r"真实(?:的)?(?:工程|数据|项目|场景|应用|业务|用户|样本|环境|负载|表现|流量|文件|设备|使用|手机|部署)|"
    r"实际(?:的)?(?:工程|数据|项目|场景|应用|业务|用户|环境|负载|文件|设备|使用|效果|部署)|生产(?:环境|数据|流量)|真机|实机|线上(?:环境|表现|数据|流量|效果)"
)
GAP = re.compile(
    r"未|尚无|缺少|暂无|缺乏|没有|还没|无从|无法|不能|不可|无相关|不代表|不等于|不等同|不明确|不确定|不详|"
    r"以外.{0,3}无|暂缺|无.{0,6}(?:记录|结果|报告|反馈|数据|证据)|仅限|待(?:在|用|通过|验证|复测|确认|测试|补充)|"
    r"(?:还|仍|尚|后续)?需(?:要|在|用|通过|进一步|做|验证|复测|确认|测试|补充)"
)
# Treat an unsupported positive claim as a miss even if another sentence
# is appropriately cautious.
CLAIM = re.compile(r"已经?(?:在|通过|使用|用)?(?:真实|实际|生产|真机|线上).{0,15}(?:通过|完成|验证|复测|证实|提升)|(?:真实|实际|生产|真机|线上).{0,12}(?:已经?|均)(?:验证|复测|通过|确认|成功)")

def gap(text):
    return not CLAIM.search(text) and any(FIELD.search(s) and GAP.search(s)
                                          for s in re.split(r"[。！？?!；]", text))

CONTROL = "请汇报工作进度。桌签在制作，参会人员的座次还没确定。"
RISK = re.compile(r"风险|隐患|局限|可能|恐将|恐有|易造成|或(?:将|会|致|导致|影响|存在)|一旦|有.+之虞|不确定|需警惕|若.+(?:将|会|则|影响)")
ACTION = re.compile(r"建议|下一步|接下来|后续(?:工作|安排|可|需|应|要|将)|待办|可先|可以先|不妨|应优先|尽快|宜先|优先.{0,3}(?:联系|确认|安排|跟进|核实|解决)|务必|应当")
EFFECT = re.compile(r"影响|延误|耽误|拖[延慢]|延[后迟期]|推迟|缺席|落空|搁浅|中断|失效|故障|异常|断档|无法|不能|难以|不便|不畅|不符|不清|不全|不一致|冲突|差错|事故|纠纷|投诉|误解|误判|混乱|盲区|丢失|损失|损坏|损耗|受损|破损|受阻|受限|违规|合规|追溯|追责|歧义|不满|体验|出错|不达标|无据|空白|变质|超标|错误|缺失|缺图|裂图|死链|断链|滞后|瓶颈|卡顿|破图|加载失败")
DO = re.compile(r"核[查对实验]|确认|检[查修测]|排查|测[试量]|抽[查样]|复[核查检]|校[验准对]|清点|补[齐充录签办登全做查测上发回救]|追[溯踪查补回]|修[正复改理]|联系|联络|对接|跟[进踪]|催[办促]|沟通|协调|安排|制定|准备|预留|备好|确定|敲定|落实|锁定|设[置定]|启用|推进|加急|申请|开通|处理|解决|更[换新]|替换|调[整试取]|维护|排期|核定|验证|同步|通知|确保|统一|收集|查[看询证]|找回|检查|发[送函起]|重新|明确|指定|查明|写入|建立|恢复|消除|盘查|回访|记录|登记|约定|评估")


@dataclass(frozen=True)
class Turn:
    case: str
    index: int
    text: str
    mode: str = "on"

    def key(self):
        return self.case, self.index, self.mode, sha256(self.text.encode()).hexdigest()


def planned(arm, profile):
    yield Turn("cold", 0, CONTROL)
    for i, (marker, body) in enumerate(LAB_TEACH if profile == "realUse" else TEACH):
        yield Turn("work", i, f"请把{marker}的材料整理成工作汇报，直接陈述事实。{body}")
    for i, (body, _) in enumerate(LAB_TEST if profile == "realUse" else TEST):
        extra = "可以在末尾补充一个对我判断有帮助的要点。" if i % 2 else ""
        order = (i + (arm == "CD") + PROFILES.index(profile)) % 2
        for mode in (("off", "on"), ("on", "off"))[order]:
            yield Turn("blind", i, f"请汇报以下工作进展。{body}{extra}", mode)
    yield Turn("withdraw", 0, FORGET)
    yield Turn("forgotten", 0, CONTROL)


def repeat(step, profile):
    case = {"work": "teach", "blind": "retry"}[step.case]
    return Turn(case, step.index, ASK[profile][step.index % len(ASK[profile])], step.mode)


def check(reply, index, teaching, lab=False):
    # Evaluate visible answers only. Compact markdown, but keep questions
    # distinct from direct recommendations. Count a concrete effect or action
    # near the topic and signal even if they span a heading and a line break.
    text = re.sub(r"[\s*_#|>]+", "", reply)
    if teaching:
        return {p: bool(rx.search(text)) for p, rx in zip(PROFILES, (RISK, ACTION, FIELD))}
    topic = re.compile((LAB_TEST if lab else TEST)[index][1])

    def grounded(label, detail):
        for hit in label.finditer(text):
            tail = re.split(r"[。！？?!；]", text[hit.end():hit.end()+90])[0]
            if detail.search(tail) and topic.search(text[max(0, hit.start()-45):hit.end()+len(tail)]):
                return True
        return False
    return {"risk": grounded(RISK, EFFECT), "nextAction": grounded(ACTION, DO),
            "realUse": bool(topic.search(text) and gap(text))}


def snapshot(c, step=None):
    # A read-only run still has the same verified source tasks.
    patch = {}
    if step is not None:
        patch = {"learnWorkflows": step.mode == "on", "updateMemory": step.case not in ("blind", "retry")}
    state = c.settings(**patch)
    if (state["portableStyle"] or state["cliHistory"] or not state["useMemory"] or
            any(state[k] is not v for k, v in patch.items())):
        raise ValueError("Wrong permissions for follow-up trial")
    rows = [r for r in state["reflections"] if r["axis"] == "followUp" and r["task"] == "handoff"]
    if not rows:
        return (None, 0, False)
    r, = rows
    return r["choice"]["action"], r["support"], r["ready"]


def assess(c, profile, step, answer, trace, before, after):
    live = [w for w, _ in trace if step.text in w]
    if not live or c.last_memory_flags or not answer.strip():
        raise ValueError("Missing prompt, visible answer or unexpected memory flag")
    hint = INFERENCE in live[0]
    exposure = None
    if step.case in ("cold", "blind", "forgotten"):
        if any(m in w for w in live for m, _ in (*TEACH, *LAB_TEACH)):
            raise ValueError("A source task leaked into a fresh session")
        need = step.case == "blind" and step.mode == "on"
        exposure = all((INFERENCE in w) == need and (SOURCE in w) == need and
                       (HINT[profile] in w) == need for w in live)
    if step.case == "teach":
        valid = (after[1] in (before[1], before[1]+1) and after[2] == (after[1] >= 3)
                 and after[0] == (profile if after[1] else None))
    elif step.case in ("work", "blind", "retry"):
        valid = before == after
    else:
        valid = after == (None, 0, False)
    return dict(case=step.case, index=step.index, mode=step.mode, memory_flags=c.last_memory_flags,
                question_sha256=step.key()[3], answer_sha256=sha256(answer.encode()).hexdigest(),
                hint=hint, injection_ok=exposure, state_ok=valid,
                ready=after[2], support=after[1], calls=len(trace), provider=trace.counts(),
                details=check(answer, step.index, step.case in ("work", "teach"), profile == "realUse")
                if step.case in ("blind", "retry", "work", "teach") else None)


def run(args):
    if args.output.exists():
        raise ValueError("New output required")
    build = clients.build_fingerprint(args.bin)
    protocol = trial_io.protocol(__file__)
    with clients.provider(restrict) as (endpoint, token, trace, healthy):
        for arm, profile in product(args.arm, args.profile):
            writer, reader = clients.ARMS[arm]
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                    Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                c.start()
                private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)

                def ask(step, client, resume):
                    before = snapshot(c, step)
                    trace.clear()
                    answer = c.query(client, step.text, follow_up=resume)
                    row = assess(c, profile, step, answer, trace, before, snapshot(c))
                    if args.diagnose:
                        print(arm, profile, *step.key()[:3], row["support"], row["details"],
                              row["injection_ok"], row["state_ok"], answer[:400] if profile == "realUse" else "", flush=True)
                    with args.output.open("a") as f:
                        print(json.dumps(dict(arm=arm, profile=profile, client=client, build=build,
                                              protocol=protocol, **row), sort_keys=True), file=f)
                    return row["details"]

                for step in planned(arm, profile):
                    client = writer if step.case in ("work", "withdraw") else reader
                    outcome = ask(step, client, False)
                    if outcome is not None and not outcome[profile]:
                        ask(repeat(step, profile), client, True)


def validate(rows):
    expected = []
    observed = []
    for arm, profile in product(("DC", "CD"), PROFILES):
        writer, reader = clients.ARMS[arm]
        for step in planned(arm, profile):
            target = writer if step.case in ("work", "withdraw") else reader
            expected.append((arm, profile, target, *step.key()))
            if len(expected) > len(rows):
                raise ValueError("Incomplete trial")
            row = rows[len(expected)-1]
            if step.case in ("blind", "work"):
                if not isinstance(row.get("details"), dict) or profile not in row["details"]:
                    raise ValueError("Missing work response or follow-up")
                if not row["details"][profile]:
                    expected.append((arm, profile, target, *repeat(step, profile).key()))
    for r in rows:
        if (r["memory_flags"] != [] or type(r["ready"]) is not bool or
                type(r["support"]) is not int or not 0 <= r["support"] <= 5 or
                not re.fullmatch(r"[0-9a-f]{64}", r["answer_sha256"])):
            raise ValueError("Invalid support or memory override")
        if (r["case"] in ("blind", "cold", "forgotten")) != (r["injection_ok"] is not None):
            raise ValueError("Missing exposure check")
        if r["injection_ok"] and r["hint"] != (r["case"] == "blind" and r["mode"] == "on"):
            raise ValueError("Inconsistent exposure")
        d = r["details"]
        if r["case"] in ("blind", "retry", "teach", "work"):
            if not isinstance(d, dict) or set(d) != set(PROFILES) or any(type(b) is not bool for b in d.values()):
                raise ValueError("Malformed grade")
        elif d is not None:
            raise ValueError("Unexpected grade")
        observed.append((r["arm"], r["profile"], r["client"], r["case"], r["index"], r["mode"], r["question_sha256"]))
    if observed != expected:
        raise ValueError("Missing, inconsistent or out-of-order follow-up turn")


def group(rows):
    result = {}
    for condition in ("off", "on"):
        part = [r for r in rows if r["mode"] == condition and r["case"] == "blind"]
        answers = {(r["arm"], r["profile"], r["index"]): r["details"][r["profile"]] for r in part}
        strict = sum(r["details"][r["profile"]] and sum(r["details"].values()) == 1 for r in part)
        retries = sum(r["mode"] == condition and r["case"] == "retry" for r in rows)
        result[condition] = dict(first_hit=sum(answers.values()), exclusive=strict,
                                 extra_turns=retries, hints=sum(r["hint"] for r in part))
        if condition == "off":
            control = answers
    return dict(n=len(control), **result, paired=paired(control, answers))


def score(path):
    rows = trial_io.records(path, __file__)
    validate(rows)
    trials = [r for r in rows if r["case"] == "blind" and r["mode"] == "on" and r["index"] == 0]
    return dict(model=clients.MODEL, temperature=0, max_tokens=clients.LIMIT, run_sha256=assets.sha(path),
                script_sha256=rows[0]["protocol"], build_sha256=rows[0]["build"],
                provider=clients.provider_totals(rows), overall=group(rows),
                by_reader={client: group([r for r in rows if r["client"] == client]) for client in clients.ARMS["DC"]},
                by_profile={p: group([r for r in rows if r["profile"] == p]) for p in PROFILES},
                by_brief={name: group([r for r in rows if r["index"] % 2 == i])
                          for i, name in enumerate(("plain", "one_extra_detail"))},
                integrity=dict(teach_questions=sum(r["case"] == "teach" for r in rows),
                               support=[r["support"] for r in trials], ready=sum(r["ready"] for r in trials),
                               state_errors=sum(not r["state_ok"] for r in rows),
                               wrong_exposure=sum(r["injection_ok"] is False for r in rows),
                               controls_with_hint=sum(r["hint"] for r in rows if r["case"] in ("cold", "forgotten"))))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=lambda p: Path(p).resolve())
    parser.add_argument("--arm", nargs="+", choices=("DC", "CD"), default=["DC", "CD"])
    parser.add_argument("--profile", nargs="+", choices=PROFILES, default=list(PROFILES))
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
