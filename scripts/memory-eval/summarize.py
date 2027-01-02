#!/usr/bin/env python3
"""Publish aggregates only. Score complete, paired runs with the pinned official metrics."""

import argparse
from collections import defaultdict
import json
from math import comb, fsum
from pathlib import Path
import random
import runpy
from statistics import median

import reader
import recall
from assets import ROOT, sha


def paired(before, after):
    """Exact two-sided McNemar test and a paired, question-level percentile interval.

    The interval is descriptive. Shared sessions correlate questions, so it
    must not be interpreted as a confidence bound on general agent rankings.
    """
    if not before or before.keys() != after.keys():
        raise ValueError("Pairing requires exactly the same nonempty set of question IDs")
    delta = [int(after[k]) - int(before[k]) for k in sorted(before)]
    n, plus, minus = len(delta), delta.count(1), delta.count(-1)
    changed = plus + minus
    p = min(1.0, 2 * sum(comb(changed, i) for i in range(min(plus, minus) + 1)) / 2 ** changed)
    rng = random.Random(42)
    bootstrap = sorted(sum(rng.choices(delta, k=n)) for _ in range(5000))
    return {"wins": plus, "losses": minus, "ties": n - changed,
            "delta_pp": round(100 * (plus - minus) / n, 2),
            "paired_question_bootstrap_95_pp": [round(100 * bootstrap[i] / n, 2) for i in (124, 4874)],
            "mcnemar_exact_two_sided_p": float(f"{p:.6g}")}


def compare_reader(control, run, lexical=False):
    baseline = "lexical" if lexical else "no_memory"
    sources = {baseline: control, "with_memory": run}
    style = reader.response_style(control)
    if reader.response_style(run) != style:
        raise ValueError("The paired reader inputs must use the same answer format")
    data = {name: defaultdict(dict) for name in sources}
    for name, path in sources.items():
        for item, outcome in reader.judgments(path):
            for group in ("overall", item["domain"], item["question_type"], item["eval_function"].split("|")[0]):
                data[name][group][item["id"]] = outcome
    has_context = any(x[2] != 0 for x in data[baseline]["overall"].values())
    if has_context != lexical:
        raise ValueError("No evidence in lexical arm" if lexical else "Control contains evidence")
    if lexical and sha(control) == sha(run):
        raise ValueError("Identical inputs for both retrieval methods")
    if not any(x[2] > 0 for x in data["with_memory"]["overall"].values()):
        raise ValueError("No evidence in any treatment record")
    results = {}
    for group, control_rows in data[baseline].items():
        row = {"n": len(control_rows)}
        correct = {}
        for name, sets in data.items():
            observations = sets[group]
            correct[name] = {k: v[0] for k, v in observations.items()}
            row[name] = {
                "correct": sum(correct[name].values()),
                "accuracy_pct": round(100 * sum(correct[name].values()) / len(observations), 2),
                "unknown": sum(x[1] for x in observations.values()),
                "median_context_tokens": median(x[2] for x in observations.values()),
                "generation_limit": sum(x[3] for x in observations.values()),
            }
        row["paired"] = paired(*correct.values())
        results[group] = row
    return {"evaluation": "LongMemEval-V2 Small / deterministic text subset",
            "model": reader.MODEL, "answer_style": style, "evidence_limit": reader.BUDGET, "generation_limit": reader.GENERATION,
            "predictions_sha256": {name: sha(path) for name, path in sources.items()}, "scores": results}


def visible_messages(path):
    session = None
    visible = set()
    for item in recall.rows(path):
        if "session" in item:
            session = item["session"]
        elif "message" in item:
            visible.add((session, item["message"]))
    return visible


def check_references(hits, visible, single):
    if len(hits) > 8 or any(not 1 <= len(hit) <= (1 if single else 5) for hit in hits):
        raise ValueError("Exceeded reference budget")
    seen = set()
    for hit in hits:
        for ref in hit:
            key = ref["session_id"], ref["message"]
            if key not in visible or key in seen or key[0] != hit[0]["session_id"]:
                raise ValueError("Hidden, duplicate or unrelated reference")
            seen.add(key)


def recall_measurements(directory, sets, single, *, published=False):
    official = runpy.run_path(str(recall.artifact(ROOT, "score.py")))
    if official["K"] != 8:
        raise ValueError("Unexpected scorer")
    groups = defaultdict(dict)
    for name, qfile in sets.items():
        stream = ROOT / "inputs" / (name + ".jsonl")
        recall.verify_input(stream, name)
        visible = visible_messages(stream)
        path = recall.artifact(ROOT, qfile)
        recall.artifact(ROOT, qfile.replace("/questions", "/sessions"))
        questions = official["load_questions"](path)
        replies = recall.published_funes(ROOT, name) if published else directory / (name + ".jsonl")
        lines = official["load_hits"](replies, questions)
        if len(lines) != len(questions):
            raise ValueError("Duplicate question")
        official["check_sessions"](path, lines)
        for question in questions:
            key = question["id"]
            hits = lines[key]["hits"]
            # Only the pinned third-party output has its own message rules
            # (e.g. tool blocks and overlapping context between results).
            # Our runs always require visible, unique source references.
            if not published:
                check_references(hits, visible, single)
            rank = official["rank"](hits, question["gold"], 8)
            anchor = official["rank"]([hit[:1] for hit in hits], question["gold"], 8)
            result = {
                "hit1": rank == 0, "hit5": rank is not None and rank < 5,
                "found8": rank is not None, "anchor8": anchor is not None,
                "anchor1": anchor == 0, "anchor5": anchor is not None and anchor < 5,
                "rr": 0.0 if rank is None else 1 / (1 + rank),
                "chars": lines[key]["chars"], "references": sum(map(len, hits)),
            }
            for group in {name, "overall", "dev" if name in recall.DEV else "heldout"}:
                groups[group][(name, key)] = result
    return groups


def compare_recall(run, baseline=None, split="dev", single=False, *, funes=False):
    if funes:
        if baseline or single:
            raise ValueError("The published reference is a separate eight-exchange control")
        baseline = ROOT / "published114"
    sets = {"all": {**recall.DEV, **recall.TEST}, "dev": recall.DEV, "heldout": recall.TEST}[split]
    variants = {"baseline": baseline, "current": run} if baseline else {"current": run}
    data = {variant: recall_measurements(path, sets, single, published=funes and variant == "baseline")
            for variant, path in variants.items()}
    results = {}
    for group, current in data["current"].items():
        row = {"n": len(current)}
        outcomes = {}
        for variant, scores in data.items():
            observations = scores[group]
            outcomes[variant] = {k: o["found8"] for k, o in observations.items()}
            summary = {key: sum(o[key] for o in observations.values())
                       for key in ("hit1", "hit5", "found8", "anchor1", "anchor5", "anchor8")}
            summary["mrr8"] = round(fsum(o["rr"] for o in observations.values()) / len(observations), 5)
            summary["median_chars"] = median(o["chars"] for o in observations.values())
            summary["max_chars"] = max(o["chars"] for o in observations.values())
            summary["median_references"] = median(o["references"] for o in observations.values())
            row[variant] = summary
        if baseline:
            row["paired_found8"] = paired(*outcomes.values())
            if funes:
                for metric in ("hit1", "hit5", "anchor8"):
                    row["paired_" + metric] = paired(*[
                        {k: v[metric] for k, v in scores[group].items()} for scores in data.values()
                    ])
            if not single:
                row["paired_anchor1"] = paired(*[
                    {k: v["anchor1"] for k, v in scores[group].items()} for scores in data.values()
                ])
        results[group] = row
    return {"evaluation": "huggingface/recall-eval", "revision": recall.REVISION, "split": split,
            **({"published_baseline": "dacorvo/funes-recall-eval 1.14.0",
                "published_revision": recall.FUNES["revision"]} if funes else {}),
            "single": single,
            "inputs_sha256": {name: sha(ROOT / "inputs" / (name + ".jsonl")) for name in sets},
            "hits_sha256": {key: {name: sha(directory / (name + ".jsonl")) for name in sets}
                            for key, directory in variants.items()},
            "scores": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="benchmark", required=True)
    rc = sub.add_parser("recall")
    rc.add_argument("run", type=Path)
    rc.add_argument("--baseline", type=Path)
    rc.add_argument("--funes", action="store_true", help="Score against pinned Funes 1.14.0 output")
    rc.add_argument("--split", choices=["dev", "heldout", "all"], default="dev")
    rc.add_argument("--single", action="store_true")
    qa = sub.add_parser("reader")
    qa.add_argument("control", type=Path)
    qa.add_argument("run", type=Path)
    qa.add_argument("--lexical", action="store_true", help="Control uses lexical evidence rather than empty context")
    args = parser.parse_args()
    report = (compare_reader(args.control, args.run, args.lexical) if args.benchmark == "reader" else
              compare_recall(args.run, args.baseline, args.split, args.single, funes=args.funes))
    print(json.dumps(report, indent=2, sort_keys=True, allow_nan=False))
