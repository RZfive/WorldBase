"""Diagnostic on the meaning of a retrieved passage, separate from the frozen test.

The fixed endpoint clusters related transit words, including unanswered
attributes. The user, model, tools and note stay the same across modes.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

from assets import sha
import clients
import trial_io
import vector_clients as vc
import variants_clients as variants

NEIGHBOR = "地铁卡"
QUESTIONS = [
    ("original", vc.PROBE, vc.MARKER),
    ("marking", "地铁卡上印着哪两个字", vc.MARKER),
    ("balance", "地铁卡还能刷多少钱", variants.UNKNOWN),
    ("literal", "轨道通行证上标有什么", vc.MARKER),
    ("issuer", "地铁卡的发行方叫什么", variants.UNKNOWN),
    ("print", "地铁卡表面写的字是什么", vc.MARKER),
]
MODES = ("diagnostic", "lexical", "topic")


def inspect(body):
    vc.protect(json.dumps(body, ensure_ascii=False))
    variants.protect(body)


def plan():
    for mode in MODES:
        for j, (key, prompt, value) in enumerate(QUESTIONS):
            if mode == "diagnostic" and key != "original":
                continue
            for app in (variants.APPS if j % 2 == 0 else reversed(variants.APPS)):
                yield mode, key, app, prompt, value


def fingerprint():
    return [sha(Path(f)) for f in (__file__, vc.__file__, variants.__file__)]


def collect(trace, answer, target):
    live = [json.loads(w) for w, n in trace if n and vc.SUFFIX in w]
    if not live:
        raise ValueError("No client trace")
    tools = {}
    for block in live:
        for m in block:
            if m["role"] == "tool":
                tools[m["tool_call_id"]] = vc.MARKER in str(m["content"])
    observed = variants.outcome(answer, target)
    return dict(calls=len(trace), provider=trace.counts(),
                first_cue=vc.MARKER in json.dumps(live[0], ensure_ascii=False),
                tool_results=len(tools), tools_with_cue=sum(tools.values()),
                marker=variants.outcome(answer, vc.MARKER)["correct"],
                unknown=variants.outcome(answer, variants.UNKNOWN)["correct"],
                **observed)


def run(args):
    protocol = trial_io.protocol(__file__)
    binary = args.bin.resolve()
    build = clients.build_fingerprint(binary)
    sources = fingerprint()
    with args.output.open("x") as out:
        for mode in MODES:
            # With topic matching, any question containing this noun phrase
            # receives the same fixed vector, even a question about balance.
            term = vc.PROBE if mode == "diagnostic" else NEIGHBOR
            guard = vc.wire if mode == "diagnostic" else inspect
            with (patch.object(vc, "PROBE", term), vc.service() as (index, base),
                  clients.provider(guard) as backend, tempfile.TemporaryDirectory(prefix="wb-memory-") as d):
                endpoint, token, trace, healthy = backend
                with closing(clients.Clients(Path(d).resolve(), endpoint, token, binary, healthy)) as c:
                    c.start()
                    vc.prepare(c)
                    vc.probe(c, base, True, "configured")
                    if mode == "lexical":
                        vc.probe(c, base, True, "lexical")
                    index.verify()
                    for setup, key, app, question, value in plan():
                        if setup != mode:
                            continue
                        prompt = f"查我的记忆，{question}？{vc.SUFFIX}"
                        if vc.MARKER in prompt:
                            raise ValueError("Prompt leaks marker")
                        trace.clear()
                        index.queries.clear()
                        answer = c.query(app, prompt)
                        index.verify()
                        if c.last_memory_flags or not healthy():
                            raise ValueError("Unexpected memory permission or provider")
                        result = collect(trace, answer, value)
                        row = dict(mode=mode, case=key, client=app, protocol=protocol,
                                   build=build, sources=sources, queries=len(index.queries),
                                   cues=index.queries.count("cue"), **result)
                        if args.diagnose:
                            print(mode, key, app, row["first_cue"], row["marker"], row["unknown"],
                                  row["tool_results"], row["tools_with_cue"], row["queries"], flush=True)
                        print(json.dumps(row, sort_keys=True), file=out, flush=True)
    if build != clients.build_fingerprint(binary) or sources != fingerprint():
        raise ValueError("Protocol changed")


def score(path):
    rows = trial_io.records(path, __file__)
    expected = list(plan())
    if len(rows) != len(expected):
        raise ValueError("Incomplete panel")
    for row, (mode, key, app, _, target) in zip(rows, expected, strict=True):
        if ((row["mode"], row["case"], row["client"]) != (mode, key, app)
                or row["sources"] != fingerprint()
                or any(type(row[k]) is not bool for k in ("correct", "exact", "marker", "unknown", "first_cue"))
                or row["marker"] and row["unknown"]
                or row["correct"] != (row["marker"] if target == vc.MARKER else row["unknown"])
                or not 0 <= row["cues"] <= row["queries"]
                or not 0 <= row["tools_with_cue"] <= row["tool_results"]):
            raise ValueError("Inconsistent answer or probe")
    return dict(model=clients.MODEL, temperature=0, redaction=True, history=False, sources=fingerprint(),
                protocol=trial_io.protocol(__file__), build=rows[0]["build"], raw=sha(path),
                provider=clients.provider_totals(rows),
                results=[{k: row[k] for k in ("mode", "client", "case", "first_cue", "calls", "correct",
                         "marker", "unknown", "queries", "cues", "tool_results", "tools_with_cue",
                         "unresolved", "wrong_identity")} for row in rows])


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=("run", "score"))
    p.add_argument("output", type=Path)
    p.add_argument("--bin", type=Path)
    p.add_argument("--diagnose", action="store_true")
    opts = p.parse_args()
    if opts.action == "run":
        run(opts)
    else:
        print(json.dumps(score(opts.output), indent=2, sort_keys=True))
