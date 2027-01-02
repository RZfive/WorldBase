"""PrefEval explicit preferences. End-to-end deterministic ingest -> recall.

A custom diagnostic, not generation or the official adherence metric. No
answer, explanation, topic, example ID, query ordering signal or candidate
label is passed to the memory implementation. No history search fallback.
"""
import argparse
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path
import subprocess

from assets import ROOT, sha, verified

FIXTURE = ROOT / "prefeval.parquet"
URL = ("https://huggingface.co/datasets/siyanzhao/prefeval_explicit/resolve/"
       "1b20e0f944d7665f435e24eb8b76f4d45d83c419/data/train-00000-of-00001.parquet")
DIGEST = "31185e1241fa495f4585ed03bb7adc94dd4b87407246b83be2ada1c0c94787fe"


def digest(key):
    return sha256(str(key).encode()).hexdigest()


def rows(download=False):
    import pyarrow.parquet as pq
    verified(FIXTURE, URL, 169459, DIGEST, download)
    return pq.read_table(FIXTURE, columns=["topic", "preference", "question"]).to_pylist()


def divisions(data):
    # Same question OR same preference stays on the same side of the split,
    # including transitive matches. About 1/4 for design, 3/4 for evaluation.
    parent = list(range(len(data)))

    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i

    for field in ("preference", "question"):
        seen = {}
        for i, row in enumerate(data):
            text = " ".join(row[field].casefold().split()).strip(" .?!")
            p = root(seen.setdefault(text, i))
            q = root(i)
            parent[max(p, q)] = min(p, q)
    return ["dev" if int(digest(f"bucket/{root(i)}"), 16) % 4 == 0 else "test" for i in parent]


def profiles(data, split):
    by_topic = defaultdict(list)
    for i, part in enumerate(divisions(data)):
        if part == split or split == "all":
            by_topic[data[i]["topic"]].append(i)
    size = max(map(len, by_topic.values()))
    bins = [[] for _ in range(size)]
    # A synthetic profile has at most one preference per topic. Balance
    # profile sizes and never give the store a topic ID.
    for topic, ids in sorted(by_topic.items(), key=lambda item: -len(item[1])):
        recipients = sorted(range(size), key=lambda j: (len(bins[j]), digest((topic, j))))
        for j, i in zip(recipients, sorted(ids, key=digest)):
            bins[j].append(i)
    return [sorted(b, key=lambda i: digest(f"write/{i}")) for b in bins]


def batch(data, group, omit=False):
    # An additional, weaker control: remove 1/4 of the topics before querying
    # those topics only. Other preferences may still be relevant.
    queries = sorted(group, key=lambda i: digest(f"query/{i}"))
    if omit:
        queries = queries[::4]
    stored = [i for i in group if not omit or i not in queries]
    return stored, queries, dict(statements=[data[i]["preference"] for i in stored],
                                 queries=[data[i]["question"] for i in queries])


def run(binary, dest, split):
    data = rows()
    groups = profiles(data, split)
    payload = "".join(json.dumps(batch(data, group, omit)[2]) + "\n"
                      for group in groups for omit in (False, True))
    raw = subprocess.run([binary], input=payload, text=True, stdout=subprocess.PIPE, check=True)
    answers = [json.loads(line) for line in raw.stdout.splitlines()]
    if len(answers) != 2 * len(groups):
        raise ValueError("Missing profile")
    dest.write_text(json.dumps(dict(split=split, input_sha256=digest(payload), answers=answers)))


def score(data, groups, src, split):
    raw = json.loads(src.read_text())
    payload = ""
    results = {}
    for j, group in enumerate(groups):
        for omit in (False, True):
            stored, queries, inp = batch(data, group, omit)
            payload += json.dumps(inp) + "\n"
            a = raw["answers"][2 * j + int(omit)]
            captured = set(a["captured"])
            if not captured.issubset(range(len(stored))):
                raise ValueError("Invalid sources")
            for i, page in zip(queries, a["results"], strict=True):
                if len(page) > 5 or any(k not in captured for k in page if k is not None):
                    raise ValueError("Bad source or result length")
                if omit:
                    results[i, True] = j, dict(any_return=int(bool(page)), returned=len(page))
                    continue
                target = stored.index(i)
                rank = page.index(target) + 1 if target in page else 0
                results[i, False] = j, dict(
                    captured=int(target in captured), hit1=int(rank == 1), hit2=int(0 < rank <= 2),
                    hit5=int(rank > 0), mrr5=1 / rank if rank else 0, any_return=int(bool(page)),
                    returned_without_target2=int(bool(page) and target not in page[:2]),
                    other_source2=int(any(k != target for k in page[:2])),
                )
    if (raw["split"] != split or len(raw["answers"]) != 2 * len(groups)
            or raw["input_sha256"] != digest(payload)):
        raise ValueError("Replay inputs differ")
    return results

def compare(first, second, split):
    from persona import summary
    data = rows()
    groups = profiles(data, split)
    base = score(data, groups, first, split)
    run_scores = score(data, groups, second, split)
    out = {"dataset": "PrefEval explicit", "fixture_sha256": DIGEST,
           "metric": "source retrieval, not generation", "split": split,
           "baseline_sha256": sha(first), "current_sha256": sha(second),
           "statements_per_profile": [min(map(len, groups)), max(map(len, groups))]}
    for omit in (False, True):
        pairs = [(j, before, run_scores[key][1])
                 for key, (j, before) in base.items() if key[1] == omit]
        s = summary(pairs)
        if "returned" in s:
            # A count is not a percentage.
            del s["returned"]
        name = "omitted_topics" if omit else "full"
        s["synthetic_profiles"] = s.pop("people")
        for item in s.values():
            if isinstance(item, dict):
                item["paired_profile_bootstrap_95_pp"] = item.pop("paired_person_bootstrap_95_pp")
        out[name] = s
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("verify").add_argument("--download", action="store_true")
    for task in ("run", "compare"):
        sub = commands.add_parser(task)
        sub.add_argument("--split", choices=["dev", "test", "all"], required=True)
        sub.add_argument("--out", type=Path, required=True)
        sub.add_argument("--bin" if task == "run" else "--baseline", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "verify":
        partition = divisions(rows(args.download))
        print("Design", partition.count("dev"), "Held out", partition.count("test"))
    elif args.command == "run":
        run(args.bin, args.out, args.split)
    else:
        print(json.dumps(compare(args.baseline, args.out, args.split), indent=2))
