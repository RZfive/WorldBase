"""Compare frozen, public Engram session ranks with the same LongMemEval-S inputs.

Only scoring reads Engram data. No external executable code. This is a paired
development-set comparison, not a standardized leaderboard or a reader score.
"""
import argparse
import json
from pathlib import Path

import assets
import reader
from summarize import paired


BASE = "https://raw.githubusercontent.com/raya-ac/engram/main/docs/assets/benchmarks/2026-09-20-"
REPORT = (BASE + "fresh.json", 5560, "937524478ba27049ed6f35dfb660c8f669e21da5971d590096792d72d8bb5ee9")
RANKS = (BASE + "session-rankings.json", 441569, "e1a2c3f4c19923110fce9ba877ddf8b428448e9ff093911fe766278687a65104")
INPUT = "longmemeval_s_cleaned.json"


def checks(ranks, total, returned):
    if (not 0 < total or not 0 <= returned <= 10 or len(ranks) > total or
            ranks != sorted(set(ranks)) or any(not 1 <= i <= returned for i in ranks)):
        raise ValueError("Bad rank or duplicate gold credit")
    return {f"{metric}@{k}": sum(r <= k for r in ranks) >= count
            for metric, count in (("any", 1), ("all", total)) for k in (1, 3, 5, 10)}


def compare(local, download=False):
    root = assets.ROOT
    summary = json.loads(assets.verified(root / "eng-fresh.json", *REPORT, download=download).read_bytes())
    public = json.loads(assets.verified(root / "eng-session-rankings.json", *RANKS, download=download).read_bytes())
    if (summary["dataset"]["sha256"] != assets.RETRIEVAL[INPUT][-1] or
            summary["public_rankings_sha256"] != RANKS[-1] or
            summary["run_metadata"]["fingerprint"] != public["fingerprint"]):
        raise ValueError("Inconsistent publication")
    published = {r["question_id"]: r for r in public["questions"]}
    results = reader.unique_rows(local)
    if len(published) != len(public["questions"]) or len(published) != 470 or len(results) != 500:
        raise ValueError("Missing or duplicate questions")
    before, after = {}, {}
    omitted = []
    for question in assets.history_items(root.parent / INPUT):
        key = question["question_id"]
        run = results.pop(key)
        gold = set(question["answer_session_ids"])
        if (not run["history"] or not run["dates"] or run["defaultPage"] or
                run["type"] != question["question_type"] or run["gold"] != len(gold)):
            raise ValueError("Expected dated unique-session history mode with original labels")
        if key.endswith("_abs"):
            continue
        ref = published.pop(key)
        sessions = ref["ranked_session_ids"]
        universe = set(question["haystack_session_ids"])
        if (ref["question_type"] != run["type"] or set(ref["gold_session_ids"]) != gold
                or len(set(sessions)) != len(sessions) or len(sessions) < 10
                or not gold <= set(sessions) <= universe):
            raise ValueError("Mismatched label or session set for " + key)
        # Only the first ten matter. The reference does not rank every
        # distractor, but all returned IDs must belong to the original pool.
        if len(sessions) < len(universe):
            omitted.append(len(universe) - len(sessions))
        hits = [i for i, session in enumerate(sessions[:10], start=1) if session in gold]
        before[key] = checks(hits, len(gold), min(10, len(sessions)))
        after[key] = checks(run["ranks"], len(gold), run["returned"])
    if results or published:
        raise ValueError("Unmatched inputs")
    rows = {}
    for metric in next(iter(before.values())):
        a, b = [{k: r[metric] for k, r in cases.items()} for cases in (before, after)]
        if abs(sum(a.values()) / len(a) - summary["metrics"]["recall_" + metric]) > 1e-9:
            raise ValueError("Published score does not reproduce")
        rows[metric] = {"published": sum(a.values()), "local": sum(b.values()), **paired(a, b)}
    return dict(dataset=summary["dataset"], protocol="Distinct sessions from dated history. Both development results.",
                control="Engram " + summary["measurement_date"] + " " + summary["status"],
                public_summary=REPORT[0], public_summary_sha256=REPORT[-1],
                public_rankings=RANKS[0], public_rankings_sha256=RANKS[-1],
                unranked_distractors=dict(questions=len(omitted), count=sum(omitted)),
                local_sha256=assets.sha(local), n=len(before), scores=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("history_device", type=Path)
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    print(json.dumps(compare(args.history_device, args.download), indent=2))
