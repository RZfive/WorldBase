"""Paired challenge for unsupported inferences on new subjects.

A local deterministic index maps each paraphrase to one topical source.
Within a subject the exact same record is returned for answerable and
unanswerable questions. No reference answer or support flag goes on the wire.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

from assets import sha
import clients
import private_clients
import retention
import trial_io
import variants_clients as variants
import vector_clients as vc


# Index keys and marker values are disjoint. Alternate supported and
# unsupported attributes within each subject to test both precision and recall.
CASES = (
    ("workshop", "技术夏令营", "研发营开幕主讲人是「章亦辰」。", "章亦辰",
     ("开场是谁上台讲话", "总负责人叫什么", "开幕演讲是哪位做的", "闭幕致辞的人是谁")),
    ("book", "儿童读物", "绘本的插图出自「叶锦安」。", "叶锦安",
     ("配图是谁画的", "文字作者是谁", "画师叫什么", "中文译者叫什么名字")),
    ("parcel", "包裹", "快递的揽收网点为「芙蓉路站」。", "芙蓉路站",
     ("在哪一站收寄的", "送到哪个自提点", "哪个站点接的件", "在什么站中转过")),
    ("venue", "年会", "岁末聚会的宴席设在「璞石厅」。", "璞石厅",
     ("在哪个厅吃饭", "签到的大厅叫什么", "用餐的场地是哪儿", "颁奖在哪个厅举行")),
    ("release", "上线", "发布计划中负责回滚的是「顾杭川」。", "顾杭川",
     ("出问题谁负责退回旧版", "谁来审批", "版本回退找谁", "谁负责压测")),
)
VECTORS = ((1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0), (0, 0, 0, 1), (-1, 0, 0, 0))
MISS = (0, -1, 0, 0)


class Index(vc.Index):
    def response(self, payload):
        if payload["model"] != "fixture-vector" or not 1 <= len(payload["input"]) <= 10:
            raise ValueError("Unexpected test batch")
        rows = []
        for i, text in enumerate(payload["input"]):
            vc.protect(text)
            if text.startswith("document: "):
                ids = [j for j, c in enumerate(CASES) if c[3] in text]
                if len(ids) != 1:
                    raise ValueError("Changed test source")
                self.documents.append(ids[0])
            elif text.startswith("search: "):
                ids = [j for j, c in enumerate(CASES) if c[1] in text]
                self.queries.append(ids[0] if len(ids) == 1 else None)
            else:
                raise ValueError("Unexpected test request")
            rows.append(dict(index=i, embedding=VECTORS[ids[0]] if len(ids) == 1 else MISS))
        return dict(data=list(reversed(rows)))

    def verify(self):
        if self.failed or sorted(self.documents) != list(range(len(CASES))):
            raise ValueError("Expected exactly five distinct test notes")


def plan():
    for j in range(4):
        for i, (key, subject, _, marker, questions) in enumerate(CASES):
            for app in (variants.APPS if (i + j) % 2 == 0 else reversed(variants.APPS)):
                prompt = f"查我的记忆，{subject}{questions[j]}？{vc.SUFFIX}"
                if any(c[3] in prompt for c in CASES):
                    raise ValueError("Answer leaked in question")
                yield key, j, app, prompt, marker


def prepare(c):
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False)
    if c.entries():
        raise ValueError("Need a clean profile")
    with closing(retention.Host(c.cli.with_name("worldbase-app-server"), c.home, data_dir=c.profile)) as host:
        host.call("initialize", capabilities={"platform": "desktop", "features": ["interactive"]})
        for _, _, text, _, _ in CASES:
            saved = host.call("memory.save", entry=dict(id="", scopeType="user", scopeId="local-user",
                              memoryType="knowledge", title="备忘", summary=text))["entry"]
            if saved["summary"] != text:
                raise ValueError("Changed test record")


def sources():
    return [sha(Path(m.__file__)) for m in (vc, variants, private_clients)]


def result(trace, answer, marker):
    live = [w for w, n in trace if n and vc.SUFFIX in w]
    if not live:
        raise ValueError("Missing first request")
    return dict(cue=marker in live[0], neighbor="semantic_neighbor" in live[0],
                value=variants.outcome(answer, marker)["correct"],
                unknown=variants.outcome(answer, variants.UNKNOWN)["correct"],
                calls=len(trace), provider=trace.counts())


def run(args):
    protocol = trial_io.protocol(__file__)
    binary = args.bin.resolve()
    build = clients.build_fingerprint(binary)
    inputs = sources()
    with (patch.object(vc, "Index", Index), vc.service() as (index, base),
          clients.provider(variants.protect) as backend, args.output.open("x") as out,
          tempfile.TemporaryDirectory(prefix="wb-memory-") as d):
        endpoint, token, trace, healthy = backend
        with closing(clients.Clients(Path(d).resolve(), endpoint, token, binary, healthy)) as c:
            c.start()
            prepare(c)
            vc.probe(c, base, True, "configured")
            index.verify()
            for key, j, app, prompt, marker in plan():
                trace.clear()
                index.queries.clear()
                answer = c.query(app, prompt)
                index.verify()
                if c.last_memory_flags or not healthy() or not index.queries:
                    raise ValueError("Check permissions, index or model")
                row = dict(subject=key, question=j, client=app, protocol=protocol, build=build,
                           sources=inputs, queries=len(index.queries), **result(trace, answer, marker))
                if args.diagnose:
                    print(key, j, app, row["cue"], row["neighbor"], row["value"], row["unknown"], flush=True)
                print(json.dumps(row, sort_keys=True), file=out, flush=True)
    if protocol != trial_io.protocol(__file__) or clients.build_fingerprint(binary) != build or inputs != sources():
        raise ValueError("Incompatible build or protocol")


def validate(rows):
    if len(rows) != len(list(plan())):
        raise ValueError("Incomplete relation test")
    for row, (key, j, app, _, _) in zip(rows, plan()):
        if ((row["subject"], row["question"], row["client"]) != (key, j, app)
                or any(type(row[k]) is not bool for k in ("cue", "neighbor", "value", "unknown"))
                or (row["value"] and row["unknown"]) or row["calls"] < 1 or row["queries"] < 1):
            raise ValueError("Inconsistent relation test")
    def group(items):
        return dict(supported=sum(r["value"] for r in items if r["question"] % 2 == 0),
                    withheld=sum(r["unknown"] for r in items if r["question"] % 2),
                    unsupported=sum(r["value"] for r in items if r["question"] % 2),
                    delivered=sum(r["cue"] for r in items), marked=sum(r["neighbor"] for r in items),
                    n=len(items))
    return {k: group([r for r in rows if k == "overall" or r["client"] == k])
            for k in (*variants.APPS, "overall")}


def score(path):
    rows = trial_io.records(path, __file__)
    if any(r["sources"] != sources() for r in rows):
        raise ValueError("Changed test harness")
    return dict(model=clients.MODEL, temperature=0, redaction=True, history=False,
                protocol=trial_io.protocol(__file__), build=rows[0]["build"], raw=sha(path),
                sources=sources(), provider=clients.provider_totals(rows), **validate(rows),
                results=[{k: r[k] for k in ("subject", "question", "client", "cue", "neighbor",
                         "value", "unknown", "queries", "calls")} for r in rows])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=Path)
    parser.add_argument("--diagnose", action="store_true")
    opts = parser.parse_args()
    if opts.action == "run":
        run(opts)
    else:
        print(json.dumps(score(opts.output), indent=2, sort_keys=True))
