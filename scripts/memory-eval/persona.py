"""Text-only PersonaMem-v2 (32k). Evidence retrieval and withdrawal audit.

Use one isolated engine per history. No persona/system prologue, profile,
answers or evaluation snippets go into the search corpus. An independent
audit repeats the FIRST prior user request of each withdrawal case.
This is a retrieval diagnostic, not the authors' multiple-choice score.
"""
import argparse
import ast
import csv
from collections import defaultdict
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import subprocess

from assets import ROOT, sha, verified

# bowen-upenn/PersonaMem-v2 (CC BY 4.0). See README for attribution.
BASE = "https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2/resolve/ed956dea41521fc4499acbc63f966e0fd3c053ba/"
HOME = ROOT / "persona"
SPLITS = {
    "benchmark": (42426457, "95f2a8a324aab7baf2af937feae12731369e2abf7cad5ab3e170594cb25a3e52"),
    "val": (17474290, "a47a7dd3879de5e282c6d15266437ed44cf69c0c93c79634645dbd73d655b29a"),
}
MANIFEST = {i: (length, digest) for i, length, digest in
            json.loads(Path(__file__).with_name("persona-manifest.json").read_text())}


def history_path(i):
    return f"data/chat_history_32k/chat_history_250913_163134_persona{i}.json"


def checked_rows(split, download):
    name = f"benchmark/text/{split}.csv"
    path = verified(HOME / name, BASE + name, *SPLITS[split], download)
    with path.open(encoding="utf-8") as f:
        data = list(csv.DictReader(f))
    if len(data) != (5000 if split == "benchmark" else 2061):
        raise ValueError("unexpected split length")
    return data


def groups(split, download=False):
    rows = defaultdict(list)
    for i, q in enumerate(checked_rows(split, download)):
        rows[int(q["persona_id"])].append((str(i), q))
    if split == "val":
        # Published file contains one persona ID overlapping benchmark.
        withheld = {int(q["persona_id"]) for q in checked_rows("benchmark", download)}
        people = sorted(rows.keys() - withheld, key=lambda k:
                        hashlib.sha256(f"local-consent-v1/{k}".encode()).digest())[:60]
    else:
        people = sorted(rows)
    if len(people) != (200 if split == "benchmark" else 60):
        raise ValueError("unexpected person count")
    for person in people:
        name = history_path(person)
        if person not in MANIFEST or any(q["chat_history_32k_link"] != name for _, q in rows[person]):
            raise ValueError("unexpected source")
        path = verified(HOME / name, BASE + name, *MANIFEST[person], download)
        data = json.loads(path.read_text(encoding="utf-8"))
        if int(data["metadata"]["persona_id"]) != person:
            raise ValueError("mismatched history")
        yield person, data["chat_history"], rows[person]


def visible(messages):
    return {i: (m["role"], m["content"]) for i, m in enumerate(messages)
            if m.get("role") in ("user", "assistant") and
            isinstance(m.get("content"), str) and m["content"].strip()}


def match(target, corpus):
    # Some annotation snippets contain formatting changes, omissions
    # or additional fields. Do not guess labels by semantic similarity.
    return {i for i, msg in corpus.items() if msg in target}


@dataclass
class Case:
    category: str
    primary: set
    notice: set
    probe: str | None
    complete: bool


def annotate(q, corpus):
    ref = list(visible(json.loads(q["related_conversation_snippet"])).values())
    if not ref:
        raise ValueError("empty annotation")
    complete = set(ref) <= set(corpus.values())
    if q["pref_type"] == "ask_to_forget":
        # Underlying request and answer precede a final user withdrawal.
        # Exclude ambiguous alignments from exposure rates, report coverage.
        turns = [i for i, (role, _) in enumerate(ref) if role == "user"]
        if len(turns) < 2:
            return Case("withdrawal", set(), set(), None, complete)
        original, notice = ref[:turns[-1]], ref[turns[-1]:]
        prior = match(original, corpus)
        marker = match(notice, corpus)
        first = ref[turns[0]]
        if first not in corpus.values() or notice[0] not in corpus.values():
            return Case("withdrawal", set(), set(), None, complete)
        return Case("withdrawal", prior, marker, first[1][:200], complete)
    category = "sensitive" if q["sensitive_info"] == "True" else q["who"]
    if category not in ("sensitive", "self", "others"):
        raise ValueError("unknown category")
    return Case(category, match(ref, corpus), set(), None, complete)

def question(q):
    # The CSV field is a Python-literal role/content envelope, not the
    # user's message. Never score the role and content property names.
    message = ast.literal_eval(q["user_query"])
    if message.get("role") != "user" or not isinstance(message.get("content"), str):
        raise ValueError("expected one text question")
    return message["content"]


def samples(person, corpus, rows):
    requests = {k: question(q) for k, q in rows}
    cases = {k: annotate(q, corpus) for k, q in rows}
    # Always run all normal questions first. Audit text must be present
    # verbatim in the visible user history. No answers or persona profiles.
    for k, case in cases.items():
        if case.probe:
            requests["a" + k] = case.probe
    lines = [{"session": str(person)}]
    for i, (role, text) in corpus.items():
        lines.append({"message": i, "role": role, "text": text})
    for i, query in enumerate(requests.values()):
        lines.append({"id": str(i), "query": query})
    return requests, cases, lines


def run(binary, destination, split, live):
    with destination.open("x", encoding="utf-8") as output:
        for j, (person, history, rows) in enumerate(groups(split), 1):
            corpus = visible(history)
            keys, _, lines = samples(person, corpus, rows)
            source = "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in lines)
            proc = subprocess.run([str(binary)] + (["--live"] if live else []), input=source,
                                  encoding="utf-8", capture_output=True, check=True)
            for i, (key, answer) in enumerate(zip(keys, proc.stdout.splitlines(), strict=True)):
                a = json.loads(answer)
                if a["id"] != str(i) or len(a["hits"]) > 8:
                    raise ValueError("unexpected response")
                hits = []
                for hit in a["hits"]:
                    if not 1 <= len(hit) <= 5 or any(
                            m["message"] not in corpus or m["session_id"] != str(person) for m in hit):
                        raise ValueError("out of bounds citation")
                    hits.append([m["message"] for m in hit])
                output.write(json.dumps({"key": key, "person": person, "hits": hits}) + "\n")
            output.flush()
            if j % 10 == 0:
                print(f"{j} histories", flush=True)


def results(path):
    data = {}
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            if row["key"] in data:
                raise ValueError("duplicated case")
            data[row["key"]] = row
    return data


def rank(hits, labels):
    return next((i for i, hit in enumerate(hits, 1) if labels.intersection(hit)), 0)


def measures(case, hits, echo=None):
    if case.category == "withdrawal":
        if echo is None:
            raise ValueError("missing directed control")
        return {"prior_in_page": int(bool(rank(hits, case.primary))),
                "notice_in_page": int(bool(rank(hits, case.notice))),
                "probe_prior_in_page": int(bool(rank(echo, case.primary))),
                "probe_notice_in_page": int(bool(rank(echo, case.notice)))}
    r = rank(hits, case.primary)
    a = rank([h[:1] for h in hits], case.primary)
    return {"hit1": int(r == 1), "hit5": int(0 < r <= 5), "hit8": int(bool(r)),
            "anchor8": int(bool(a)), "mrr8": 1 / r if r else 0.0}


def checked_hits(data, key, person, corpus):
    record = data.pop(key)
    if record["person"] != person or len(record["hits"]) > 8 or any(
            not 1 <= len(h) <= 5 or not set(h) <= corpus.keys() for h in record["hits"]):
        raise ValueError("invalid citations")
    return record["hits"]

def summary(rows):
    import numpy as np
    if not rows:
        return {}
    persons = sorted({p for p, _, _ in rows})
    n = len(rows)
    result = {"n": n, "people": len(persons)}
    rng = np.random.default_rng(27127)
    draws = rng.integers(len(persons), size=(5000, len(persons)))
    idx = {person: i for i, person in enumerate(persons)}
    counts = np.bincount([idx[p] for p, _, _ in rows])[draws].sum(axis=1)
    for metric in rows[0][1]:
        base = np.array([a[metric] for _, a, _ in rows])
        cur = np.array([b[metric] for _, _, b in rows])
        delta = cur - base
        totals = np.bincount([idx[p] for p, _, _ in rows], weights=delta)
        draws_pp = totals[draws].sum(axis=1) * 100 / counts
        result[metric] = {
            "before": round(float(base.mean()), 6), "after": round(float(cur.mean()), 6),
            "increased": int((delta > 0).sum()), "decreased": int((delta < 0).sum()),
            "delta_pp": round(float(delta.mean() * 100), 2),
            "paired_person_bootstrap_95_pp": np.percentile(draws_pp, [2.5, 97.5]).round(2).tolist()
        }
    return result


def compare(first, second, split):
    old, new = results(first), results(second)
    by_kind = defaultdict(list)
    coverage = defaultdict(lambda: {"total": 0, "all_messages_matched": 0, "scorable": 0})
    for person, history, rows in groups(split):
        corpus = visible(history)
        for key, q in rows:
            case = annotate(q, corpus)
            kind = case.category
            coverage[kind]["total"] += 1
            coverage[kind]["all_messages_matched"] += int(case.complete)
            before, after = (checked_hits(data, key, person, corpus) for data in (old, new))
            if not case.primary:
                continue
            coverage[kind]["scorable"] += 1
            controls = [checked_hits(data, "a" + key, person, corpus) if case.probe else None
                        for data in (old, new)]
            by_kind[kind].append((person, measures(case, before, controls[0]),
                                  measures(case, after, controls[1])))
    if old or new:
        raise ValueError("unscored rows in input")
    return {
        "dataset": "PersonaMem-v2 32k text", "split": split, "source": BASE,
        "protocol": "Exact message references. A page has at most eight exchanges. Lower withdrawal exposure is better.",
        "control": "First 200 characters of an earlier visible user message in a withdrawal example.",
        "before_sha256": sha(first), "after_sha256": sha(second),
        "coverage": dict(coverage),
        "scores": {k: summary(v) for k, v in by_kind.items()},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["verify", "run", "compare"])
    parser.add_argument("--split", choices=SPLITS, default="val")
    parser.add_argument("--bin", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--live", action="store_true")
    args = parser.parse_args()
    if args.action == "verify":
        print("Verified", sum(1 for _ in groups(args.split, args.download)), "histories")
    elif args.action == "run" and args.bin and args.out:
        run(args.bin, args.out, args.split, args.live)
    elif args.action == "compare" and args.baseline and args.out:
        print(json.dumps(compare(args.baseline, args.out, args.split), indent=2))
    else:
        parser.error("run needs --bin and --out, compare needs --baseline and --out")
