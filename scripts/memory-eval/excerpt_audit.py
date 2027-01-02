"""Evidence diagnostic. Only run after the answer and judging logs are sealed."""
from collections import defaultdict
from hashlib import sha256
import json

from assets import history_items
from summarize import paired


DEVELOPMENT = "d42a283918667101c1b1728723c0f88d0f307fa7007d1fcb1c93e5dbaf48a8b7"


def split(pages):
    def order(prefix):
        return lambda key: sha256((prefix + key).encode()).hexdigest()

    # The same split as compare-memory-recall.mjs. Earlier ranking work
    # already used the entire set. This split only protects this change.
    by_type = defaultdict(list)
    for key, row in pages.items():
        if not key.endswith("_abs"):
            by_type[row["type"]].append(key)
    panel = {k for group in by_type.values()
             for k in sorted(group, key=order("worldbase-public-clients-v1/"))[:8]}
    others = sorted({k for group in by_type.values() for k in group} - panel,
                    key=order("wb/session-coverage-v1/"))
    dev = sorted(others[64:])
    if len(panel) != 48 or sha256(json.dumps(dev).encode()).hexdigest() != DEVELOPMENT:
        raise ValueError("Unexpected development split")
    return {"development": dev, "retest": sorted(panel.union(others[:64]))}


def measure(source, hits, render):
    """Use only messages actually retained by the fixed byte budget."""
    sessions = source["haystack_session_ids"]
    original = {i: (session, turn) for i, (session, turn) in enumerate(
        ((sessions[j], t) for j, turns in enumerate(source["haystack_sessions"]) for t in turns), 1)}
    gold = {i for i, (_, turn) in original.items() if turn.get("has_answer")}
    if not gold:
        raise ValueError("Missing marked turns")
    included = []
    text = render(hits, included)
    seen, conversations = {}, set()
    for session, message in included:
        i = message["messageId"]
        expected, turn = original[i]
        if (sessions[int(session)] != expected or turn["role"] != message["role"] or i in seen):
            raise ValueError("Cited message was not from this source")
        seen[i] = " ".join(message["snippet"].split())
        conversations.add(expected)
    return dict(
        all_sessions=int(set(source["answer_session_ids"]) <= conversations),
        all_ids=int(gold <= seen.keys()), any_id=int(not gold.isdisjoint(seen)),
        all_text=int(all(" ".join(original[i][1]["content"].split()) in seen.get(i, "") for i in gold)),
        marked=len(gold), found=len(gold & seen.keys()), messages=len(seen), bytes=len(text.encode()))


def coverage(earlier, current, keys, metric):
    """Partition the same questions before counting changes in the answers."""
    groups = {k: {"n": 0, "before": 0, "after": 0, "wins": 0, "losses": 0}
              for k in ("neither", "gained", "lost", "both")}
    for key in keys:
        a, b = earlier[key], current[key]
        code = 2 * a[metric] + b[metric]
        group = groups[("neither", "gained", "lost", "both")[code]]
        group["n"] += 1
        group["before"] += a["correct"]
        group["after"] += b["correct"]
        group["wins"] += int(a["correct"] < b["correct"])
        group["losses"] += int(a["correct"] > b["correct"])
    return groups


def audit(dataset, pages, render, correct):
    """Audit each committed strategy. No labels are passed to the reader."""
    direct = pages["direct"]
    folds = split(direct)
    rows = defaultdict(dict)
    for source in history_items(dataset):
        key = source["question_id"]
        if key.endswith("_abs"):
            continue
        for arm in ("current", "direct", "expanded"):
            row = measure(source, pages[arm][key]["hits"], render)
            row["correct"] = int(correct(key, arm))
            rows[arm][key] = row
        for arm, sessions in (("automatic", "direct"), ("deployed", "expanded")):
            picked = sessions if direct[key]["defaultMode"] == "sessions" else "current"
            rows[arm][key] = rows[picked][key]
            if correct(key, arm) != rows[arm][key]["correct"]:
                raise ValueError("Answer disagreement for identical requests")

    def aggregate(keys):
        result = {"n": len(keys)}
        for arm, run in rows.items():
            result[arm] = {metric: sum(run[key][metric] for key in keys) for metric in run[keys[0]]}
        result["answer_by_coverage"] = {
            metric: coverage(rows["automatic"], rows["deployed"], keys, metric)
            for metric in ("all_ids", "all_text")}
        for baseline in ("current", "automatic"):
            result["deployed_vs_" + baseline] = {
                metric: paired({k: rows[baseline][k][metric] for k in keys},
                               {k: rows["deployed"][k][metric] for k in keys})
                for metric in ("all_ids", "correct")}
        return result

    total = {"split_sha256": DEVELOPMENT}
    for name, keys in folds.items():
        total[name] = aggregate(keys)
        total[name + "_sessions"] = aggregate([k for k in keys if direct[k]["defaultMode"] == "sessions"])
    return total
