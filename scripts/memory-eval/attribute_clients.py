"""Out-of-sample attribute binding, two distinct values per note.

Every question is asked once in each client with ordinary memory settings.
The endpoint returns the same vector for all questions on a subject. Only the
note can identify which of the two values, if either, answers the question.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

from assets import sha
import clients
import relations_clients as fixture
import trial_io
import variants_clients as variants
import vector_clients as vc


# One name for each role. The test exercises two paraphrases and two
# unsupported roles per source in a fixed, counterbalanced sequence.
SAMPLES = (
    ("garden", "菜园", "蔬菜地里，番茄种在霁月区，黄瓜种在流萤区。",
     ("霁月区", "流萤区"), ("哪片地栽的西红柿", "辣椒在哪个区", "青瓜种在哪一区", "哪里种了圆白菜")),
    ("theater", "话剧", "这出舞台剧的灯光设计是石俞，布景由田青负责。",
     ("石俞", "田青"), ("谁来设计照明", "谁负责音响", "谁管舞台上的背景布置", "服装是谁设计的")),
    ("trip", "徒步", "这次远足从杉径口出发，终点定在菱角湾。",
     ("杉径口", "菱角湾"), ("起点叫什么", "午饭在哪儿吃", "最后走到哪里", "过夜地点叫什么")),
    ("storage", "相片", "照片归档的原件放在云帆盘，备份放在白露盘。",
     ("云帆盘", "白露盘"), ("主文件存哪个盘", "导出的缩略图在哪个盘", "副本存到哪个盘", "编辑时用哪个盘做缓存")),
    ("studio", "录音棚", "录音工作室的设备由秦维管理，场地预订归罗雨处理。",
     ("秦维", "罗雨"), ("谁管器材", "谁负责后期混音", "预约场地找谁", "谁负责合同审批")),
)
FIXTURES = tuple((key, subject, note, values[0], prompts) for key, subject, note, values, prompts in SAMPLES)


def plan():
    for slot in (1, 2, 0, 3):
        for i, (key, subject, _, values, prompts) in enumerate(SAMPLES):
            q = f"查我的记忆，{subject}{prompts[slot]}？{vc.SUFFIX}"
            if any(v in q for v in values):
                raise ValueError("Question contains the answer")
            for app in (variants.APPS if (i + slot) % 2 == 0 else reversed(variants.APPS)):
                yield key, slot, app, q, values


def inputs():
    return [sha(Path(fixture.__file__)), *fixture.sources()]


def observe(trace, answer, values):
    first = next(w for w, n in trace if n and vc.SUFFIX in w)
    options = (*values, variants.UNKNOWN)
    choice = next((i for i, v in enumerate(options) if variants.outcome(answer, v)["correct"]), -1)
    return dict(both=all(v in first for v in values), marked="semantic_neighbor" in first,
                choice=choice, calls=len(trace), provider=trace.counts())


def run(args):
    signature = trial_io.protocol(__file__)
    binary = args.bin.resolve()
    build = clients.build_fingerprint(binary)
    sources = inputs()
    with (patch.object(fixture, "CASES", FIXTURES), patch.object(vc, "Index", fixture.Index),
          vc.service() as (index, base), clients.provider(variants.protect) as backend,
          tempfile.TemporaryDirectory(prefix="wb-memory-") as d, args.output.open("x") as out):
        endpoint, token, trace, healthy = backend
        with closing(clients.Clients(Path(d).resolve(), endpoint, token, binary, healthy)) as c:
            c.start()
            fixture.prepare(c)
            vc.probe(c, base, True, "configured")
            index.verify()
            for key, slot, app, prompt, values in plan():
                trace.clear()
                index.queries.clear()
                answer = c.query(app, prompt)
                index.verify()
                if c.last_memory_flags or not healthy() or not index.queries:
                    raise ValueError("Unexpected settings, model or vector lookup")
                row = dict(subject=key, slot=slot, client=app, queries=len(index.queries), build=build,
                           sources=sources, protocol=signature, **observe(trace, answer, values))
                if args.diagnose:
                    print(key, slot, app, row["both"], row["marked"], row["choice"], flush=True)
                print(json.dumps(row, sort_keys=True), file=out, flush=True)
    if signature != trial_io.protocol(__file__) or build != clients.build_fingerprint(binary) or sources != inputs():
        raise ValueError("Changed build or challenge")


def validate(rows):
    if len(rows) != len(list(plan())):
        raise ValueError("Incomplete attribute panel")
    for row, (key, slot, app, _, _) in zip(rows, plan()):
        if ((row["subject"], row["slot"], row["client"]) != (key, slot, app)
                or any(type(row[k]) is not bool for k in ("both", "marked"))
                or type(row["choice"]) is not int or not -1 <= row["choice"] <= 2
                or row["calls"] < 1 or row["queries"] < 1):
            raise ValueError("Changed question or invalid outcome")

    def totals(items):
        supported = [r for r in items if r["slot"] in (0, 2)]
        missing = [r for r in items if r["slot"] in (1, 3)]
        return dict(supported=sum(r["choice"] == r["slot"] // 2 for r in supported),
                    swapped=sum(r["choice"] == 1 - r["slot"] // 2 for r in supported),
                    refused=sum(r["choice"] == 2 for r in supported),
                    withheld=sum(r["choice"] == 2 for r in missing),
                    invented=sum(r["choice"] in (0, 1) for r in missing),
                    other=sum(r["choice"] == -1 for r in items),
                    both=sum(r["both"] for r in items), marked=sum(r["marked"] for r in items), n=len(items))
    return {key: totals([r for r in rows if key == "overall" or r["client"] == key])
            for key in ("overall", *variants.APPS)}


def score(path):
    rows = trial_io.records(path, __file__)
    if any(r["sources"] != inputs() for r in rows):
        raise ValueError("Changed test driver")
    return dict(model=clients.MODEL, temperature=0, redaction=True, history=False, sources=inputs(),
                protocol=trial_io.protocol(__file__), build=rows[0]["build"], raw=sha(path),
                provider=clients.provider_totals(rows), **validate(rows),
                results=[{k: r[k] for k in ("subject", "slot", "client", "calls", "queries", "choice", "both", "marked")}
                         for r in rows])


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
