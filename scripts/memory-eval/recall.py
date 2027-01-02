#!/usr/bin/env python3
"""Prepare pinned Recall-Eval corpora, run WorldBase and check official scores.

Only the prepared stream goes to the retrieval binary. The official scorer
receives the original, unmodified question files after retrieval finishes.
Dependency for prepare only: pyarrow 27.0.0. No model or API key is needed.
"""
import argparse
import collections
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from assets import ROOT, sha, verified

REVISION = "e47b98d531af993bfc3fc290000dd8c80851b44f"
FUNES = json.loads(Path(__file__).with_name("funes-manifest.json").read_text(encoding="utf8"))
FILES = json.loads(Path(__file__).with_name("recall-manifest.json").read_text(encoding="utf8"))
DEV = {
    "funes": "funes-memory/questions.jsonl",
    "share-en": "sharegpt/questions-en.jsonl",
    "share-zh": "sharegpt/questions-zh.jsonl",
    "swe-zh": "swe-chat/questions-zh.jsonl",
}
TEST = {
    "swe-pt": "swe-chat/questions-pt.jsonl",
    "pi": "thomasmustier-pi-sessions/questions.jsonl",
}


# Verify the question-blind streams between prepare, run and publication.
INPUT_HASHES = {
    "funes": "93bf3cbd7dac665b1e5d80551a7248cc1a623eb690c2cb8869c883c2e9f543bf",
    "pi": "de5d27951e38caf0951464be3710e3d521a8d7002c9d6037729cff071940322a",
    "share-en": "4cbe1d7098a2f30b62bddb2502e2e2ea674092ed5ac9b3bf5241762fb9162853",
    "share-zh": "5a4803e8a2292540e6d865c97a5828858942d4fe53c07ad490700f8d0ad3b671",
    "swe-pt": "61a59ac85256e868907bac5d2b61c42f9ec2e0322d461a973461d35663e88665",
    "swe-zh": "5b83fb29139d0c1a2670a75eec9ab33e8fe6fd6ff685bffdf05f7aad66c935a5"
}


def verify_input(path, name):
    if sha(path) != INPUT_HASHES[name]:
        raise ValueError(f"{name}: prepared input changed")


def artifact(root, name, download=False):
    meta = FILES[name]
    rel = meta.get("source", f"huggingface/recall-eval/resolve/{REVISION}/{name}")
    return verified(root / "recall-eval" / name, "https://huggingface.co/datasets/" + rel,
                    meta["bytes"], meta["sha256"], download)


def rows(path):
    with path.open("r", encoding="utf8") as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


def published_funes(root, name, download=False):
    """Published replies are for post-run scoring only. Never use as model input."""
    meta = FUNES["datasets"][name]
    url = ("https://huggingface.co/datasets/dacorvo/funes-recall-eval/resolve/"
           f"{FUNES['revision']}/results/{meta['directory']}/steps/1.14.0/recall.jsonl")
    return verified(root / "published114" / (name + ".jsonl"), url,
                    meta["bytes"], meta["sha256"], download)


def print_json(f, record):
    print(json.dumps(record, ensure_ascii=False, separators=(",", ":")), file=f)


def prepare(root, name, questions, out, download):
    import pyarrow.parquet as pq
    by_file = collections.defaultdict(set)
    for ref in rows(artifact(root, questions.replace("/questions", "/sessions"), download)):
        part = ref["revision"] + ".parquet" if ref["revision"] else ref["path"]
        by_file[part].add(ref["session_id"])
    sessions = set()
    messages = 0
    with out.open("w", encoding="utf8") as f:
        for part, wanted in by_file.items():
            parquet = pq.ParquetFile(artifact(root, part, download))
            found = set()
            for batch in parquet.iter_batches(batch_size=8, columns=["session_id", "messages"]):
                for row in batch.to_pylist():
                    sid = row["session_id"]
                    if sid not in wanted:
                        continue
                    if sid in sessions:
                        raise ValueError(f"{name}: duplicate session")
                    sessions.add(sid)
                    found.add(sid)
                    print_json(f, {"session": sid})
                    for i, encoded in enumerate(row["messages"]):
                        msg = json.loads(encoded) if isinstance(encoded, str) else encoded
                        text, role = msg.get("content"), msg.get("role")
                        # Preserve absolute positions even when excluding hidden
                        # chain-of-thought, tools, attachments or empty messages.
                        if role in ("user", "assistant") and isinstance(text, str) and text.strip():
                            print_json(f, {"message": i, "role": role, "text": text})
                            messages += 1
            if found != wanted:
                raise ValueError(f"{name}: incomplete session list in {part}")
        count = 0
        for q in rows(artifact(root, questions, download)):
            print_json(f, {"id": q["id"], "query": q["question"]})
            count += 1
    print(name, len(sessions), "sessions,", messages, "visible messages,", count, "queries", sha(out), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "run", "score", "reference"])
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--split", choices=["dev", "heldout", "all", *DEV, *TEST], default="dev")
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--bin", type=Path, default=ROOT / "target/release/examples/recall_eval")
    parser.add_argument("--out", type=Path, default=ROOT / "hits")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--single", action="store_true", help="one visible message per hit")
    mode.add_argument("--live", action="store_true", help="fresh scan through the production SQLite store")
    args = parser.parse_args()
    all_sets = {**DEV, **TEST}
    sets = {"dev": DEV, "heldout": TEST, "all": all_sets}.get(args.split, {args.split: None})
    root = args.root
    scorer = artifact(root, "score.py", args.download)
    for name in sets:
        questions = all_sets[name]
        if args.action == "reference":
            published_funes(root, name, args.download)
            continue
        stream = root / "inputs" / (name + ".jsonl")
        if args.action == "prepare":
            stream.parent.mkdir(exist_ok=True, parents=True)
            with tempfile.NamedTemporaryFile(dir=stream.parent, delete=False) as f:
                tmp = Path(f.name)
            try:
                prepare(root, name, questions, tmp, args.download)
                verify_input(tmp, name)
                os.replace(tmp, stream)
            finally:
                tmp.unlink(missing_ok=True)
            continue
        verify_input(stream, name)
        hits = args.out / (name + ".jsonl")
        if args.action == "run":
            hits.parent.mkdir(exist_ok=True, parents=True)
            with stream.open("rb") as src, hits.open("wb") as dst:
                cmd = [args.bin] + (["--single"] if args.single else ["--live"] if args.live else [])
                subprocess.run(cmd, stdin=src, stdout=dst, check=True)
        subprocess.run([sys.executable, "-I", scorer, artifact(root, questions, args.download), hits], check=True)


if __name__ == "__main__":
    main()
