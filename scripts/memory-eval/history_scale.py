"""Paired LongMemEval-S / M retrieval using the same release example and dated questions.

No model. Process one history at a time, and never store the large fixture.
The only network source with --download is the authors' pinned public data.
"""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

from assets import RETRIEVAL, ROOT, history_items, sha
from go_session import RANKS, SUPPORTED_RANKS
from summarize import paired

URL = "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_m_cleaned.json?download=true"
SIZE = 2_737_100_077
CHECKSUM = "9d79e5524794a2e6900a3aa9cb7d9152c5a3e8319c9a87c25494ba1eacee495f"
FORMAT = "longmemeval-cleaned-scale-v2"
ARMS = ["anchor", "support"]


def download():
    # Range requests bound retries and RAM. Do not load curlrc or send any
    # application credentials. A missing byte invalidates the *whole* report.
    block = 32 << 20
    for start in range(0, SIZE, block):
        stop = min(start + block, SIZE)
        for retry in range(3):
            result = subprocess.run(
                ["curl", "-q", "--proto", "=https", "--proto-redir", "=https",
                 "-fsSL", "--connect-timeout", "30", "--max-time", "240",
                 "--range", f"{start}-{stop-1}", "--max-filesize", str(stop-start), URL],
                stdout=subprocess.PIPE)
            if result.returncode == 0 and len(result.stdout) == stop-start:
                break
            print("Incomplete block", start, retry + 1, file=sys.stderr, flush=True)
        else:
            raise ValueError("Download failed or server ignored requested range")
        yield result.stdout


def records(chunks, length=SIZE, expected=CHECKSUM):
    checksum, size, tail = sha256(), 0, b""
    for chunk in chunks:
        size += len(chunk)
        checksum.update(chunk)
        if size > length:
            raise ValueError("Unexpected public fixture length")
        data = tail + chunk
        start = 0
        while True:
            end = data.find(b"\n    }", start)
            if end == -1:
                break
            yield data[start:end+6].lstrip(b" \t\r\n[,")
            start = end + 6
        tail = data[start:]
        if len(tail) > 32 << 20:
            raise ValueError("Not an indented history array")
    if size != length or checksum.hexdigest() != expected or tail.strip() != b"]":
        raise ValueError("Incomplete or changed LongMemEval-M release")


def reference(small, lexical, support):
    if sha(lexical) != RANKS or sha(support) != SUPPORTED_RANKS:
        raise ValueError("Unrecognized LongMemEval-S controls")
    rows = {}
    for q, a, b in zip(history_items(small), lexical.read_text().splitlines(),
                       support.read_text().splitlines(), strict=True):
        record = summarize(q, json.loads(a), json.loads(b))
        if q["question_id"] in rows:
            raise ValueError("Duplicate S question")
        rows[q["question_id"]] = record
    return rows


def summarize(q, anchor, support, previous=None):
    # This routine sees labels only for scoring, after both methods rank.
    identity = q["question_id"]
    data = q["haystack_sessions"]
    gold = sorted(set(q["answer_session_ids"]))
    n = sum(map(len, data))
    methods = [anchor, support]
    if previous is not None:
        methods.append(previous)
    for i, row in enumerate(methods):
        ranks = row["ranks"]
        if (row["id"] != identity or row["type"] != q["question_type"]
                or row["gold"] != len(gold) or row["chunks"] != n
                or not row["history"] or not row["dates"] or not row["distinctPage"]
                or row["defaultPage"] or bool(row.get("support")) != bool(i)
                or bool(row.get("centersOnly")) != (i == 2)
                or ranks != sorted(set(ranks)) or len(ranks) > len(gold)
                or not 0 <= row["returned"] <= 10
                or any(not 1 <= k <= row["returned"] for k in ranks)):
            raise ValueError("Mismatched ranking or protocol")
    return dict(question=q["question"], date=q["question_date"], kind=q["question_type"],
                gold=gold, sessions=len(data), turns=n, anchor=anchor["ranks"], support=support["ranks"],
                previous=previous and previous["ranks"])


def single(exe, raw):
    def rank(options):
        response = subprocess.run([str(exe), "/dev/stdin", "--history", "--dates", "--sessions", *options],
                                  input=b"[" + raw + b"]", capture_output=True)
        if response.returncode != 0:
            raise ValueError("Retrieval failed or history exceeded application limits")
        return json.loads(response.stdout)
    a, b, previous = rank(["--anchors-only"]), rank([]), rank(["--centers-only"])
    q = json.loads(raw)
    return q["question_id"], summarize(q, a, b, previous)


def retrieval(rows, arm):
    marks = {m: {} for m in ("hit1", "hit5", "all5", "hit10", "all10")}
    for key, row in rows.items():
        if key.endswith("_abs"):
            continue
        if not row["gold"]:
            raise ValueError("Missing answerable labels")
        for metric, by_id in marks.items():
            count = sum(r <= int(metric[3:]) for r in row[arm])
            by_id[key] = count == len(row["gold"]) if metric.startswith("all") else count > 0
    return marks


def report(s, m):
    if len(s) != 500 or s.keys() != m.keys():
        raise ValueError("Different question sets")
    difference = {k: sum(s[key][k] != row[k] for key, row in m.items())
                  for k in ("kind", "date", "question", "gold")}
    results = {}
    comparisons = {}
    for name, rows in (("s", s), ("m", m)):
        for arm in (ARMS if name == "s" else [*ARMS, "previous"]):
            marks = retrieval(rows, arm)
            if len(marks["all5"]) != 470:
                raise ValueError("Unexpected abstention count")
            scores = {k: sum(v.values()) for k, v in marks.items()}
            results.setdefault(name, {})[arm] = scores
            comparisons[name, arm] = marks
        for field in ("sessions", "turns"):
            values = [r[field] for r in rows.values()]
            results[name][field] = dict(total=sum(values), median=statistics.median(values),
                                        minimum=min(values), maximum=max(values))

    def comparison(a, b):
        return {metric: paired(comparisons[a][metric], comparisons[b][metric])
                for metric in ("hit5", "all5", "all10")}
    if difference["kind"] or difference["question"]:
        raise ValueError("Question wording or type changed")
    return dict(format=FORMAT, fixtures=dict(s=RETRIEVAL["longmemeval_s_cleaned.json"][2], m=CHECKSUM),
                s_ranks=[RANKS, SUPPORTED_RANKS], m_bytes=SIZE, n=500, answerable=470,
                differing=difference, counts=results,
                m_change=comparison(("m", "anchor"), ("m", "support")),
                large_pool_change=comparison(("m", "previous"), ("m", "support")),
                scale=comparison(("s", "support"), ("m", "support")))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--small", type=Path, default=ROOT.parent/"longmemeval_s_cleaned.json")
    parser.add_argument("--anchors", type=Path, required=True)
    parser.add_argument("--support", type=Path, required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--download", action="store_true")
    source.add_argument("--stdin", action="store_true", help="Read the official M JSON from stdin")
    args = parser.parse_args()
    if "WORLDBASE_EVAL_MODEL_DIR" in os.environ:
        raise ValueError("Run without model assets")
    os.nice(10)
    exe = args.bin.resolve()
    version = sha(exe)
    s = reference(args.small, args.anchors, args.support)
    m = {}
    chunks = download() if args.download else iter(lambda: sys.stdin.buffer.read(1 << 20), b"")
    for raw in records(chunks):
        key, row = single(exe, raw)
        if key in m or key not in s:
            raise ValueError("Missing or duplicate question")
        m[key] = row
        if len(m) % 10 == 0:
            print(len(m), "/", len(s), file=sys.stderr, flush=True)
    if sha(exe) != version:
        raise ValueError("Changed example binary")
    print(json.dumps(dict(report(s, m), executable=version), sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
