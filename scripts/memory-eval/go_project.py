"""OpenCode Go first-file decisions. No source, paths, subjects or labels in requests.

An input card is created before revealing the commit by project.py. The
network process receives only technical vocabulary, per-case equality tags
and letters. Only score() has access to the local audit and ground truth.
"""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import string

from assets import sha
from opencode_go import MODEL
import go_choices as choices
import project
from project_reader import MODES
from reader import unique_rows

FORMAT = "technical-vocabulary-v1"
SYSTEM = (
    "Select ONE existing source file to inspect first for implementing the task. "
    "Only unordered software tags are visible. Each line has the form letter: "
    "filename tags | directory tags. Equal opaque tags (X plus digits) refer to "
    "the same hidden term within this question. Ranked hints are based on past "
    "work and can be wrong. Reply with its single capital letter only."
)

# Closed vocabulary, independent of the answer key. No free text fallback.
WORDS = frozenset("""
action active activity adapter add admin agent alerts algorithm analysis analytics android animation api app
application archive argument array artifact asset assistant attachment audio auth authentication authorization
avatar background backup badge base binding binary block board body bootstrap build button cache callback
camera cancel canvas card catalog channel chart chat check child choice chrome ci class client clipboard cloud
code color column command comment common compat component config configuration connection console constant
container content context control controller conversation copy core count cpu create creation css csv custom
data database date debug default delete deploy design detail desktop detect detection dev device dialog
dictionary directory disable display dock docs document domain download driver dynamic edit editor effect
electron element email embed embedding enable engine entry error event example exec execution export external
feature feed file filter fix flag flow flutter folder font form format frame frontend function generation git
global goal graph group handler handling harness header help history home host hot html icon id image import
index info input install integration interface internal ios ipc item job json key keyboard knowledge label
language layout lazy library lifecycle limit link list load local locale lock log logic login long main
management manager map media menu message meta metadata method middleware migration mobile modal model module
monitor motion mouse navigation network node notification object offline online open operation option output
overlay package page panel parser patch path payload performance permission photo picker platform plugin
policy popup port preference prepare preview privacy process profile progress project prompt provider proxy
publish query queue range read reader reason reasoning record recovery redirect refresh registry release
remote remove render renderer reply request response retry review role root route router rpc run runtime
save schema screen script scroll search secure select selection send server service session setting setup
share shared shortcut show sidebar signal skill snapshot socket sort sound source src state status storage
store stream style suggestion summary support switch sync system tab table tag target task team template
term terminal test text theme thread time timeline toast token tool tooltip tracking transaction transfer
tree type ui update upload url usage user util utility validation value version video view web websocket
widget window workflow worker workspace write xml yaml zip
ts tsx js jsx mts mjs vue svelte scss rs dart java kt swift mm cc cpp go py sh sql
用户 对话 消息 记忆 检索 工作 流程 任务 计划 工具 项目 桌面 移动 界面 组件 面板 布局 显示
文件 图片 视频 语音 模型 服务 设置 权限 登录 状态 数据 连接 配置 测试 搜索 历史 缓存 会话
主题 页面 列表 表单 功能 详情 参数 接口 选择 编辑 更新 管理 头像 图标 卡片 角色 渲染
""".split())


def projection(case):
    if set(case) != {"id", "task", "choices", "recent", "memory", "policy"} or not re.fullmatch(
            r"task-\d{6}", case["id"]):
        raise ValueError("Expect a label-free project card")
    files = case["choices"]
    if (not isinstance(files, list) or not 1 <= len(files) <= 20 or len(set(files)) != len(files)
            or not all(project.code(f) for f in files) or not 1 <= len(case["task"]) <= 500
            or project.SENSITIVE.search(case["task"])):
        raise ValueError("Invalid task or file list")
    for arm in MODES[1:]:
        hints = case[arm]
        if (not isinstance(hints, list) or len(hints) > 5
                or len(set(hints)) != len(hints) or not set(hints) <= set(files)):
            raise ValueError("Hints must refer to the same parent-tree choices")
    task = project.terms(case["task"])
    parts = {}
    counts = Counter(task)
    for file in files:
        parent, _, name = file.rpartition("/")
        parts[file] = project.terms(name), project.terms(parent)
        counts.update(parts[file][0] | parts[file][1])
    # Per-question salt stops repeated opaque names from identifying terms
    # across commits. Exclude unique non-vocabulary tokens entirely.
    salt = "\n".join([case["id"], *files])
    repeated = sorted((k for k, n in counts.items() if n >= 2 and k not in WORDS),
                      key=lambda k: hashlib.sha256((salt + "\n" + k).encode()).digest())
    aliases = {word: f"X{i}" for i, word in enumerate(repeated)}

    def tags(words):
        values = (words & WORDS) | {aliases[w] for w in words if w in aliases}
        return " ".join(sorted(values)) or "-"

    return tags(task), {file: tags(base) + " | " + tags(parent) for file, (base, parent) in parts.items()}


def packets(case):
    task, projection_by_file = projection(case)
    for reverse in (False, True):
        files = case["choices"][::-1] if reverse else case["choices"]
        labels = dict(zip(files, string.ascii_uppercase))
        listing = "\n".join(k + ": " + projection_by_file[f] for f, k in labels.items())
        for mode in MODES:
            hints = [] if mode == "blind" else case[mode]
            ranked = " ".join(labels[h] for h in hints) or "(none)"
            messages = [{"role": "system", "content": SYSTEM},
                        {"role": "user", "content": f"Task tags\n{task}\nFiles\n{listing}\nRanked hints\n{ranked}"}]
            # Share a single response for identical requests *within one task
            # and order*, notably blind vs policy when the policy abstains.
            key = choices.fingerprint([case["id"], files, reverse], FORMAT, messages)
            yield mode, int(reverse), files, key, messages


def predict(cards, path, limit=None):
    cases = unique_rows(cards)
    requests = {key: (len(files), messages) for case in cases.values()
                for _, _, files, key, messages in packets(case)}
    choices.predict(requests, path, FORMAT, limit)


def evaluate(audit, predictions):
    rows = audit["rows"]
    ids = [row["commit"] for row in rows]
    n = len(rows)
    if (not n or n + sum(audit["excluded"].values()) != audit["span"][1] - audit["span"][0]
            or len(set(ids)) != n or len({row["key"] for row in rows}) != n):
        raise ValueError("Incomplete or duplicate cases")
    used, available, shown = set(), 0, 0
    invalid = Counter()
    hits = {mode: [[], []] for mode in MODES}
    for row in rows:
        case = project.card(row)
        target = set(row["changed"])
        shown += bool(case["policy"])
        available += bool(target.intersection(case["choices"]))
        for mode, order, files, key, _ in packets(case):
            if key not in predictions:
                raise ValueError("Missing project predictions")
            choice = choices.verify(predictions[key], key, len(files), FORMAT)["choice"]
            used.add(key)
            invalid[mode] += choice is None
            hits[mode][order].append(int(choice is not None and files[ord(choice)-65] in target))
    if used != predictions.keys():
        raise ValueError("Predictions outside the evaluation")
    arms = {}
    for mode, (a, b) in hits.items():
        arms[mode] = dict(n=n*2, hit1=sum(a)+sum(b), invalid=invalid[mode],
                         by_order=[sum(a), sum(b)], both=sum(x*y for x, y in zip(a, b)))

    def paired(mode):
        result = {}
        for baseline in ("blind", "recent"):
            diffs = [[y-x for x, y in zip(a, b, strict=True)]
                     for a, b in zip(hits[baseline], hits[mode], strict=True)]
            # Resample consecutive commits, not the two correlated orders.
            delta = [(a+b)/2 for a, b in zip(*diffs, strict=True)]
            result[baseline] = dict(**project.block_interval(delta),
                                    wins=sum(d.count(1) for d in diffs),
                                    losses=sum(d.count(-1) for d in diffs))
        return result

    return dict(revision=audit["revision"], split=audit["split"], n=n, model=MODEL,
                orders=2, redaction=FORMAT, temperature=0, max_tokens=choices.LIMIT,
                case_ids_sha256=hashlib.sha256("\n".join(ids).encode()).hexdigest(),
                pool_contains_target=available, n_with_visible_policy_hints=shown,
                protocol="One first-file letter per order. Both orders count. Invalid or absent targets miss.",
                arms=arms, paired_first_memory_vs=paired("memory"), paired_first_policy_vs=paired("policy"),
                requests=len(used), reused=n*8-len(used),
                catalog_checks=sorted({r["checked"] for r in predictions.values()}),
                tokens={k: sum(r["usage"][k] or 0 for r in predictions.values())
                        for k in ("input", "output", "cached")})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    run = parser.add_subparsers(dest="command", required=True)
    gen = run.add_parser("predict")
    gen.add_argument("questions", type=Path)
    gen.add_argument("output", type=Path)
    gen.add_argument("--limit", type=int)
    score = run.add_parser("score")
    score.add_argument("audit", type=Path)
    score.add_argument("predictions", type=Path)
    args = parser.parse_args()
    if args.command == "predict":
        predict(args.questions, args.output, args.limit)
    else:
        report = evaluate(json.loads(args.audit.read_text()), unique_rows(args.predictions))
        report.update(audit_sha256=sha(args.audit), predictions_sha256=sha(args.predictions))
        print(json.dumps(report, indent=2))
