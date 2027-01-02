"""Pair the one-message retrieval arm with public HF Recall-Eval baseline hits.

Download only the small published ranked ID lists on explicit request.
The same pinned official scorer evaluates both sides. Reference retrievers are
not run locally. Neither side is a complete agent or a leaderboard entry.
"""
import argparse
from collections import defaultdict
import hashlib
import json
import math
from pathlib import Path
import runpy
from statistics import median
import tempfile

from assets import ROOT, sha
import recall
import summarize

BUCKET = "huggingface/recall-eval-hits"
REVISION = "277337eb81a92b262c693a35df021ad095574824"
MANIFEST = Path(__file__).with_name("recall-official-manifest.json")
HITS = ROOT / "official-recall"
ARMS = {
    "bm25": "bm25", "minilm": "cross-encoder--ms-marco-MiniLM-L6-v2",
    "gte": "Alibaba-NLP--gte-reranker-modernbert-base", "bge": "BAAI--bge-reranker-base",
    "bge-m3": "BAAI--bge-reranker-v2-m3", "qwen": "Qwen--Qwen3-Reranker-0.6B",
    "bge-m3-50": "BAAI--bge-reranker-v2-m3",
}
SETS = {**recall.DEV, **recall.TEST}


def location(arm, group):
    run = "6b23ae370b2303e8158ee8e5" if arm == "bge-m3-50" else "6b23ae37ecc075d8acb8c073"
    folder = SETS[group].replace("/questions", "").removesuffix(".jsonl")
    return f"{run}/{folder}/{ARMS[arm]}.jsonl"


def verify_files(download):
    info = json.loads(MANIFEST.read_text())
    paths = {location(a, s) for a in ARMS for s in SETS}
    if paths != info["hits"].keys() or len(paths) != len(ARMS) * len(SETS):
        raise ValueError("Require one unique public ranking for each arm and corpus")
    sources = {q.replace("/questions", "/" + kind) for q in SETS.values() for kind in ("questions", "sessions")}
    if sources != info["input_blobs"].keys():
        raise ValueError("Missing question or session metadata")
    for name in sources:
        # The official tree at REVISION has Git object IDs. Also require
        # the local file's SHA-256 through the original recall manifest.
        raw = recall.artifact(ROOT, name).read_bytes()
        oid = hashlib.sha1(b"blob %d\0" % len(raw) + raw).hexdigest()
        if info["input_blobs"][name] != oid:
            raise ValueError("Questions or session manifest changed")
    missing = [p for p in paths if not (HITS / p).exists()]
    if download and missing:
        from huggingface_hub import download_bucket_files
        HITS.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=HITS) as tmp:
            files = [(p, Path(tmp) / str(i)) for i, p in enumerate(sorted(missing))]
            download_bucket_files(BUCKET, files, token=False, raise_on_missing_files=True)
            for key, path in files:
                if sha(path) != info["hits"][key]["sha256"]:
                    raise ValueError("Unverified reference")
                target = HITS / key
                target.parent.mkdir(exist_ok=True, parents=True)
                path.replace(target)
    for name, expected in info["hits"].items():
        path = HITS / name
        if (not path.is_file() or path.stat().st_size != expected["bytes"]
                or sha(path) != expected["sha256"]):
            raise ValueError(f"Missing or changed {name}")
    return info


def reference(arm, scorer):
    groups = defaultdict(dict)
    for group, name in SETS.items():
        question_path = recall.artifact(ROOT, name)
        questions = scorer["load_questions"](question_path)
        path = HITS / location(arm, group)
        rows = scorer["load_hits"](path, questions)
        scorer["check_sessions"](question_path, rows)
        if rows.keys() != {q["id"] for q in questions} or len(rows) != len(questions):
            raise ValueError("Question set mismatch")
        for q in questions:
            row = rows[q["id"]]
            hits = row["hits"]
            if len(hits) > 8 or any(len(hit) != 1 for hit in hits):
                raise ValueError("Expected one ID per hit and at most eight results")
            rank = scorer["rank"](hits, q["gold"], 8)
            metrics = dict(hit1=rank == 0, found8=rank is not None, chars=row["chars"],
                           rr=0 if rank is None else 1 / (1 + rank))
            for part in (group, "overall", "heldout" if group in recall.TEST else "dev"):
                groups[part][group, q["id"]] = metrics
    return groups


def aggregate(data):
    def group(values):
        return dict(n=len(values), found8=sum(r["found8"] for r in values),
                    hit1=sum(r["hit1"] for r in values),
                    mrr8=round(math.fsum(r["rr"] for r in values) / len(values), 5),
                    median_chars=median(r["chars"] for r in values))
    macro = math.fsum(math.fsum(r["rr"] for r in data[name].values()) / len(data[name])
                      for name in SETS) / len(SETS)
    return dict(macro_mrr8=round(macro, 5),
                groups={k: group(rows.values()) for k, rows in data.items()})


def changes(old, new):
    result = {}
    for part in ("overall", "heldout"):
        result[part] = summarize.paired(*[{k: row["found8"] for k, row in run[part].items()}
                                          for run in (old, new)])
    return result


def report(run, download=False):
    verify_files(download)
    current = summarize.recall_measurements(run, SETS, True)
    scorer = runpy.run_path(str(recall.artifact(ROOT, "score.py")))
    baselines = {}
    for arm in ARMS:
        old = reference(arm, scorer)
        baselines[arm] = dict(**aggregate(old), paired=changes(old, current))
    return dict(dataset="huggingface/recall-eval", reference=REVISION, current=recall.REVISION,
                bucket=BUCKET, manifest=sha(MANIFEST), scorer=sha(recall.artifact(ROOT, "score.py")),
                adapter=sha(Path(__file__)), hits={s: sha(run / (s + ".jsonl")) for s in SETS},
                single=True, limit=8, reference_models_run=0, references=baselines,
                worldbase=aggregate(current))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path, help="WorldBase --single hits")
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    print(json.dumps(report(args.run, args.download), indent=2, sort_keys=True))
