"""Isolate session-order effects from production SQLite access checks.

An offline corpus is ordered by input. SQLite reads most recently updated
conversations first (rowid descending for ties). The import is sequential
and carries no session timestamps. Reverse complete sessions once without
changing any question, permission, speaker or within-session message.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

from assets import ROOT, sha
import recall


def newest_first(lines):
    sessions, questions = [], []
    for line in lines:
        row = json.loads(line)
        if "query" in row:
            questions.append(line)
            continue
        if questions:
            raise ValueError("History follows queries")
        if "session" in row:
            sessions.append([])
        elif "message" not in row or not sessions:
            raise ValueError("Missing conversation")
        sessions[-1].append(line)
    if not sessions or not questions:
        raise ValueError("Incomplete history")
    return b"".join(b"".join(s) for s in reversed(sessions)) + b"".join(questions), len(questions)


def agreement(indexed, live, actual, count):
    first, second = indexed.splitlines(), live.splitlines()
    if len(first) != count or len(second) != count:
        raise ValueError("Incomplete replay")
    differences = 0
    for before, after in zip(first, second, strict=True):
        a, b = json.loads(before), json.loads(after)
        if a["id"] != b["id"]:
            raise ValueError("Query order differs")
        differences += a["hits"] != b["hits"]
    if actual != live:
        raise ValueError("Session order did not explain every different byte")
    return dict(questions=count, different_pages_in_original_order=differences,
                in_database_order_sha256=hashlib.sha256(actual).hexdigest())


def check(binary, indexed, live):
    if os.getenv("WORLDBASE_EVAL_MODEL_DIR"):
        raise ValueError("Use the model-free builds for both inputs")
    groups = {}
    for name in (*recall.DEV, *recall.TEST):
        path = ROOT / "inputs" / (name + ".jsonl")
        recall.verify_input(path, name)
        data, n = newest_first(path.read_bytes().splitlines(keepends=True))
        a, b = indexed / path.name, live / path.name
        actual = subprocess.run([binary], input=data, stdout=subprocess.PIPE, check=True).stdout
        groups[name] = dict(input_sha256=sha(path), indexed_sha256=sha(a), live_sha256=sha(b),
                            **agreement(a.read_bytes(), b.read_bytes(), actual, n))
    return dict(protocol="Recall-Eval. Same model-free scorer. Latest imported sessions first.",
                executable_sha256=sha(binary), groups=groups)


def latency(binary, parity):
    times = {}
    for name, info in parity["groups"].items():
        path = ROOT / "inputs" / (name + ".jsonl")
        if info["input_sha256"] != sha(path):
            raise ValueError("Inputs changed after parity check")
        with path.open("rb") as f:
            process = subprocess.run([binary, "--latency"], stdin=f, stdout=subprocess.PIPE, check=True)
        times[name] = json.loads(process.stdout)
    if sha(binary) != parity["executable_sha256"]:
        raise ValueError("Changed executable")
    return dict(protocol="Recall-Eval, in-memory SQLite, lexical, 10 initial questions then repeat first. Import excluded.",
                executable_sha256=parity["executable_sha256"], groups=times,
                inputs_sha256={name: group["input_sha256"] for name, group in parity["groups"].items()})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--latency", type=Path, help="Also time 11 live SQLite queries per corpus")
    parser.add_argument("indexed", type=Path)
    parser.add_argument("live", type=Path)
    args = parser.parse_args()
    report = check(args.bin, args.indexed, args.live)
    if args.latency:
        args.latency.write_text(json.dumps(latency(args.bin, report), indent=2, sort_keys=True) + "\n")
    print(json.dumps(report, indent=2))
