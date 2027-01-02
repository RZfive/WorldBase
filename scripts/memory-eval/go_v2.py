"""Read frozen public LongMemEval-V2 evidence through verified OpenCode Go.

Only the public prompt, excerpts and question are transmitted. Evidence files
are pinned to prohibit sending arbitrary, potentially private project data.
Answer keys and the official evaluator are used only for scoring.
"""
import argparse
from collections import defaultdict
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
from statistics import median

from assets import sha
from opencode_go import ALIAS, Go, MODEL
import reader
from summarize import paired


PREVIOUS = {
    "none": None,
    "flat": "6eb4a671a6e572f7b90c1abc7ddaa499a07150d1e34adbe7bee2e73613bb7cd8",
    "flat_semantic": "a6e04dc0687f36c1a5f6c0afaa05a523b3b82cfb23365ba90d21bd04c5caae0a",
    "tasks": "67abc57b2efc7b1500eb07d69407187902ee6630f42f21664254a44b9b0cf24e",
    "tasks_semantic": "cc394c383006674770a0072b44eedf6c6d9b804e43475864677ddeff4b909854",
}
PUBLIC = {
    **PREVIOUS,
    "flat": "b1f612fa48e4d7c1c38eeaf07e5794f501f5b4facc3af79d1da9740f6bf4f96b",
    "tasks": "8b03c0ffdccbd13d8a06a0b8261a29fe60b4ea28a7e4cb17acca337b1c30ba0e",
}
STEPS = {
    "none": None,
    "tasks": PUBLIC["tasks"],
    "steps": "89b59a78db19c04cf4e0e4efed4194ea01b318156efafd18f4fa201dd1c09cda",
}
LIMIT = 1024
MAX_BYTES = 16384


def packet(item, system, hits):
    if not isinstance(hits, list) or any(not isinstance(t, str) for t in hits):
        raise ValueError("Bad evidence")
    text = "\n\n".join(hits)
    size = len(text.encode())
    if size > MAX_BYTES:
        raise ValueError("Unexpected evidence over budget")
    messages = [
        {"role": "system", "content": system + reader.OUTPUT_FORMAT},
        {"role": "user", "content": "### Memory context:\n" + (text or "(empty)")
         + "\n\n### Question to answer:\n" + item["question"]},
    ]
    spec = [MODEL, LIMIT, 0, "no-thinking", messages]
    return messages, size, hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()


def cases(mode, path, pins=PUBLIC):
    if (sha(path) if path else None) != pins[mode]:
        raise ValueError("Use the pinned public evidence for this arm")
    evidence = reader.unique_rows(path) if path else {}
    systems, items = reader.system_prompts(), reader.questions()
    if path and set(evidence) != {i["id"] for i in items}:
        raise ValueError("Incomplete evidence")
    for item in items:
        key = item["id"]
        hits = evidence[key]["evidence"] if path else []
        yield key, packet(item, systems[item["domain"]], hits)


def verified(row, key, mode, size, fingerprint):
    if not (row["id"] == key and row["arm"] == mode and row["fingerprint"] == fingerprint
            and row["model"] == MODEL and row["served"] in (MODEL, ALIAS)
            and row["evidence_bytes"] == size and 0 <= size <= MAX_BYTES
            and 0 < row["usage"]["output"] <= LIMIT and row["usage"]["input"] > 0):
        raise ValueError("Mismatched predictions or usage")
    return row


def earlier_predictions(mode, path, previous):
    """A prior run is optional. Verify all its requests, including replaced ones."""
    if not previous:
        return {}
    directory, flat, tasks = previous
    previous_path = {"flat": flat, "tasks": tasks}.get(mode, path)
    rows = reader.unique_rows(directory / f"{mode}.jsonl")
    checked = {k: verified(rows[k], k, mode, size, fp)
               for k, (_, size, fp) in cases(mode, previous_path, PREVIOUS)}
    if checked.keys() != rows.keys():
        raise ValueError("Wrong previous evaluation split")
    return checked


def cached_request(rows, key, mode, size, fingerprint):
    row = rows.get(key)
    if row is not None and row["fingerprint"] == fingerprint:
        return verified(row, key, mode, size, fingerprint)
    return None


def run(mode, path, out, limit, pins=PUBLIC, previous=None):
    prior = reader.unique_rows(out) if out.exists() else {}
    items = dict(cases(mode, path, pins))
    earlier = earlier_predictions(mode, path, previous)
    if not prior.keys() <= items.keys():
        raise ValueError("Unrelated prediction")
    completed = 0
    with ExitStack() as stack, out.open("a", encoding="utf8") as stream:
        go = None
        for key, (messages, size, fingerprint) in items.items():
            row = cached_request(earlier, key, mode, size, fingerprint)
            if key in prior:
                verified(prior[key], key, mode, size, fingerprint)
                if row and prior[key] != row:
                    raise ValueError("Resumed answer differs from the paired control")
                continue
            if row is None:
                if go is None:
                    go = stack.enter_context(Go())
                record = go.answer(messages, LIMIT)
                row = dict(id=key, arm=mode, model=MODEL, checked=go.revision["checked"],
                           evidence_bytes=size, fingerprint=fingerprint, **record)
            verified(row, key, mode, size, fingerprint)
            print(json.dumps(row, sort_keys=True), file=stream, flush=True)
            completed += 1
            if (completed + len(prior)) % 10 == 0:
                print(mode, completed + len(prior), "/", len(items), flush=True)
            if limit and completed >= limit:
                break


def outcome(metrics, question, response):
    value = metrics.extract_boxed_answer(response)
    unknown = metrics.is_unknown(value)
    exact = metrics.eval_from_spec(question["eval_function"], value, question["answer"])
    return bool(metrics.score_to_bool(exact) and not unknown), unknown


def step_changes(scores, questions, reserved):
    """Only after all predictions exist. Relate retrieval changes to final
    answers on the same question. Never choose a retrieval arm from labels.
    """
    out = {}
    for key, q in questions.items():
        if not q["eval_function"].startswith("norm_phrase_set_match"):
            continue
        part = "clients" if key in reserved else "development"
        matched = scores.get(part + "_matches", {})
        old, new = (key in matched.get(mode, {}) for mode in ("tasks", "steps"))
        row = ("both" if old else "gained") if new else ("lost" if old else "neither")
        earlier, now = (scores["overall"][mode][key][0] for mode in ("tasks", "steps"))
        for group in ("overall", part, part + "_" + q["domain"]):
            cells = out.setdefault(group, {})
            counts = cells.setdefault(row, dict(n=0, tasks=0, steps=0, wins=0, losses=0))
            counts["n"] += 1
            counts["tasks"] += int(earlier)
            counts["steps"] += int(now)
            counts["wins"] += int(now and not earlier)
            counts["losses"] += int(earlier and not now)
    return out


def score(directory, paths, pins=PUBLIC, previous=None):
    metrics = reader.official_metrics()
    if len(paths) != len(pins) - 1:
        raise ValueError("Need all evidence files for the chosen protocol")
    values = defaultdict(lambda: defaultdict(dict))
    sources, controls, changes, cues = {}, {}, {}, {}
    questions = {i["id"]: i for i in reader.questions()}
    sample = {}
    if "steps" in pins:
        from trajectories import client_sample
        sample = client_sample()
    for mode, path in zip(pins, [None, *paths], strict=True):
        output = directory / f"{mode}.jsonl"
        rows = reader.unique_rows(output)
        earlier = earlier_predictions(mode, path, previous)
        before, after = {}, {}
        phrase_stats = {name: dict(n=0, correct=0, unknown=0)
                        for name in ("matches", "does_not_match", "choice")}
        reused = 0
        if set(questions) != set(rows):
            raise ValueError("Expect one answer for every eligible question")
        sources[mode] = dict(predictions=sha(output), evidence=pins[mode],
                             catalog_checks=sorted({r["checked"] for r in rows.values()}),
                             tokens={k:sum(r["usage"][k] or 0 for r in rows.values())
                                     for k in ("input", "cached", "output")})
        for key, (prompt, size, fingerprint) in cases(mode, path, pins):
            r = verified(rows[key], key, mode, size, fingerprint)
            q = questions[key]
            correct, unknown = outcome(metrics, q, r["response"])
            # Post-score diagnostic only. An answer string occurring in the
            # evidence is neither necessary nor sufficient for an answer.
            spec = q["eval_function"]
            if spec.startswith("norm_phrase_set_match"):
                suffix = "\n\n### Question to answer:\n" + q["question"]
                source = prompt[1]["content"].removeprefix("### Memory context:\n").removesuffix(suffix)
                matched = bool(size) and metrics.score_to_bool(metrics.eval_from_spec(spec, source, q["answer"]))
                group = "matches" if matched else "does_not_match"
            else:
                group = "choice"
            phrase_stats[group]["n"] += 1
            phrase_stats[group]["correct"] += int(correct)
            phrase_stats[group]["unknown"] += int(unknown)
            if earlier:
                cached = cached_request(earlier, key, mode, size, fingerprint)
                if cached is not None:
                    if cached != r:
                        raise ValueError("Prediction was not copied intact")
                    reused += 1
                before[key] = outcome(metrics, q, earlier[key]["response"])[0]
                after[key] = correct
            groups = {"overall", q["domain"], q["question_type"], q["eval_function"].split("|")[0]}
            if sample:
                part = "clients" if key in sample else "development"
                groups.add(part)
                if group != "choice":
                    groups.add(part + "_phrases")
                    groups.add(part + "_" + group)
            for label in groups:
                values[label][mode][key] = (correct, unknown, size, r["finish"] == "length")
        cues[mode] = phrase_stats
        if earlier:
            changes[mode] = dict(
                predictions=sha(previous[0] / f"{mode}.jsonl"), evidence=PREVIOUS[mode],
                correct=sum(before.values()), reused=reused, requests=len(after) - reused,
                paired=paired(before, after))
    for group, arms in values.items():
        summary = {}
        for mode, rows in arms.items():
            summary[mode] = dict(n=len(rows), correct=sum(v[0] for v in rows.values()),
                                 unknown=sum(v[1] for v in rows.values()),
                                 median_bytes=median(v[2] for v in rows.values()),
                                 truncated=sum(v[3] for v in rows.values()))
        if group in ("overall", "clients", "development", "clients_phrases", "development_phrases"):
            summary["paired"] = {
                a + "_to_" + b: paired(*[{k:r[0] for k,r in arms[m].items()} for m in (a,b)])
                for a,b in [("none","flat"), ("none","tasks"), ("none","tasks_semantic"),
                            ("flat","flat_semantic"), ("tasks","tasks_semantic"),
                            ("flat","tasks"), ("flat_semantic","tasks_semantic"),
                            ("none","steps"), ("tasks","steps")]
                if a in arms and b in arms
            }
        controls[group] = summary
    return dict(model=MODEL, temperature=0, max_tokens=LIMIT, evidence_limit_bytes=MAX_BYTES,
                protocol="LongMemEval-V2 Small. 294 deterministic text questions. Frozen evidence, direct boxed answers.",
                inputs=sources, scores=controls, previous=changes, phrase_diagnostic=cues,
                **(dict(exposure_change=step_changes(values, questions, sample)) if sample else {}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["run", "score"])
    parser.add_argument("directory", type=Path)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--evidence", type=Path, nargs=4,
                        metavar=("FLAT", "FLAT_SEMANTIC", "TASKS", "TASKS_SEMANTIC"))
    inputs.add_argument("--current", type=Path, nargs=2, metavar=("FLAT", "TASKS"),
                        help="Evaluate model-free evidence with no historical snapshots")
    inputs.add_argument("--steps", type=Path, nargs=2, metavar=("TASKS", "STEPS"),
                        help="Contrast whole-task search and step search over the same history")
    parser.add_argument("--arm", nargs="+", choices=PUBLIC | STEPS)
    parser.add_argument("--limit", type=int)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--old-ranking", action="store_true", help="Reproduce the earlier retrieval run")
    group.add_argument("--reuse", nargs=3, type=Path, metavar=("DIR", "OLD_FLAT", "OLD_TASKS"),
                       help="Reuse identical earlier prompts for the same arm and question")
    args = parser.parse_args()
    pins = PREVIOUS if args.old_ranking else PUBLIC
    if args.steps:
        if args.old_ranking or args.reuse:
            parser.error("--steps needs the current task and step evidence")
        pins = STEPS
        args.evidence = args.steps
    if args.current:
        if args.old_ranking or args.reuse:
            parser.error("--current takes only fresh, model-free evidence")
        pins = {k: PUBLIC[k] for k in ("none", "flat", "tasks")}
        args.evidence = args.current
    if args.arm and not set(args.arm).issubset(pins):
        parser.error("Incompatible --arm and evidence")
    if args.reuse and args.directory.resolve() == args.reuse[0].resolve():
        parser.error("Keep earlier and current runs in separate directories")
    if args.action == "score":
        print(json.dumps(score(args.directory, args.evidence, pins, args.reuse), indent=2))
        return
    sources = dict(zip(pins, [None, *args.evidence], strict=True))
    args.directory.mkdir(exist_ok=True)
    for mode in args.arm or pins:
        run(mode, sources[mode], args.directory / f"{mode}.jsonl", args.limit, pins, args.reuse)


if __name__ == "__main__":
    main()
