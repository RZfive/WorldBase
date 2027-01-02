"""Development stress test only, not a new official LongMemEval split."""
import argparse
from datetime import datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import random

from assets import ROOT, history_items, sha
from excerpt_audit import DEVELOPMENT, split
from history_scale import retrieval, single
from summarize import paired


def pages(path):
    # Only development questions are used as sources of distractors.
    keys = split({q["question_id"]: dict(type=q["question_type"]) for q in history_items(path)})["development"]
    dev = sorted(keys, key=lambda k: sha256(("wb/session-coverage-v1/" + k).encode()).hexdigest())
    corpus = {}
    for q in history_items(path):
        if q["question_id"] in dev:
            sessions = [
                json.dumps([dict(role=m["role"], content=m["content"]) for m in s],
                           ensure_ascii=False, separators=(",", ":")).encode()
                for s in q["haystack_sessions"]]
            corpus[q["question_id"]] = {**q, "haystack_sessions": sessions}

    # Exclude evidence for any development question. Do not accidentally
    # relabel an answer to a different question as irrelevant dialogue.
    positives = {sid for k in dev for sid in corpus[k]["answer_session_ids"]}
    pool = {}
    for k in dev:
        for sid, data in zip(corpus[k]["haystack_session_ids"], corpus[k]["haystack_sessions"], strict=True):
            if sid not in positives:
                pool.setdefault(sid, data)
    ids = sorted(pool)
    for key in dev:
        q = corpus[key]
        sources = list(zip(q["haystack_dates"], q["haystack_session_ids"], q["haystack_sessions"], strict=True))
        seen = set(q["haystack_session_ids"])
        stamp = "%Y/%m/%d (%a) %H:%M"
        dates = [datetime.strptime(date, stamp) for date in q["haystack_dates"]]
        lo, duration = min(dates), (max(dates) - min(dates)).total_seconds()
        rng = random.Random("unseen-histories-v1/" + key)
        for sid in rng.sample(ids, 576):
            if sid in seen:
                continue
            date = lo + timedelta(seconds=rng.random() * duration)
            sources.append((date.strftime(stamp), sid, pool[sid]))
            if len(sources) == 384:
                break
        if len(sources) != 384:
            raise ValueError("Too few unrelated sessions")
        dates, labels, turns = zip(*sorted(sources, key=lambda row: row[0]))
        meta = {k: q[k] for k in ("question_id", "question_type", "question", "question_date", "answer_session_ids")}
        meta.update(haystack_dates=dates, haystack_session_ids=labels)
        yield (json.dumps(meta, ensure_ascii=False).encode()[:-1] + b',"haystack_sessions":['
               + b",".join(turns) + b"]}")


def evaluate(exe, dataset):
    if "WORLDBASE_EVAL_MODEL_DIR" in os.environ:
        raise ValueError("Lexical test only")
    version = sha(exe)
    digest = sha256()
    items = {}
    for raw in pages(dataset):
        digest.update(raw + b"\n")
        key, row = single(exe, raw)
        if key in items or row["sessions"] != 384:
            raise ValueError("Unexpected development input")
        items[key] = row
    if sha(exe) != version or len(items) != 358:
        raise ValueError("Changed executable or incomplete split")
    scores = {s: retrieval(items, s) for s in ("anchor", "previous", "support")}
    return dict(executable=version, sample=DEVELOPMENT, n=len(items), sessions=384, inputs=digest.hexdigest(),
                generated_dates=True, development_only=True,
                counts={arm: {k: sum(v.values()) for k, v in table.items()} for arm, table in scores.items()},
                change={k: paired(scores["previous"][k], scores["support"][k]) for k in scores["support"]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--small", type=Path, default=ROOT.parent/"longmemeval_s_cleaned.json")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.bin.resolve(), args.small), indent=2, sort_keys=True))
