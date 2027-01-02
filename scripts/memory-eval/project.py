#!/usr/bin/env python3
"""Walk the real project in first-parent order. Predict which existing code files
the next change touches from the subject, the parent tree and earlier tasks.
This is an engineering proxy, not a solved-issue score or a user transcript.
Run locally. Only aggregate counts are suitable for publication.
"""
import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from functools import lru_cache
import hashlib
import json
from math import log, sqrt
from pathlib import Path
import re
import random
import subprocess
import sys

REVISION = "1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee"
REPO = Path(__file__).resolve().parents[2]
SOURCE = re.compile(r"\.(?:[cm]?[tj]sx?|vue|svelte|css|scss|html|rs|dart|java|kt|swift|m|mm|c|cc|cpp|h|go|py|sh|ps1|sql)$")
HIDDEN = re.compile(r"(?:^|/)(?:dist|build|gen|generated|node_modules|target|vendor|third_party)/|(?:\.g\.dart|\.generated\.\w+)$")
SENSITIVE = re.compile(r"@|://|\b(?:ak|sk)[_-][a-z0-9-]{12,}|[A-Za-z0-9_\-]{48,}|[\x00-\x1f]", re.I)
PREFIX = re.compile(r"^(?:feat|fix|chore|docs|perf|refactor|build|test|ci|style|revert|release)(?:\(([^()]*)\))?!?[:：]\s*", re.I)


@dataclass(frozen=True)
class Change:
    sha: str
    parent: str
    subject: str
    paths: tuple
    merged: bool
    timestamp: int = 0


def code(path):
    return bool(SOURCE.search(path) and len(path) <= 200 and not HIDDEN.search(path)
                and not SENSITIVE.search(path) and not path.startswith('"'))


def changes(revision=REVISION, repo=REPO):
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", revision):
        raise ValueError("pin a full commit ID")
    output = subprocess.check_output([
        "git", "-c", "core.quotepath=false", "log", "--no-ext-diff", "--no-textconv",
        "--first-parent", "--diff-merges=first-parent", "--root", "--no-renames",
        "--format=%x1e%H|%P|%ct|%s", "--name-status", revision, "--"], cwd=repo).decode()
    records = []
    for entry in output.split("\x1e")[1:]:
        head, *lines = entry.splitlines()
        sha, parents, stamp, raw = head.split("|", 3)
        parents = parents.split()
        subject = PREFIX.sub(lambda m: (m[1] or "") + " ", raw).strip()
        subject = re.sub(r"\bv?\d+(?:\.\d+){2,}\b", "", subject, flags=re.I).strip()
        if len(subject) > 500 or SENSITIVE.search(subject):
            subject = ""
        rows = [tuple(line.split("\t", 1)) for line in lines if line]
        if any(len(row) != 2 or row[0] not in "AMDT" for row in rows):
            raise ValueError("unexpected name-status record")
        records.append(Change(sha, parents[0] if parents else "", subject,
                              tuple((s, p) for s, p in rows if code(p)), len(parents) > 1, int(stamp)))
    records.reverse()
    if not records or records[-1].sha != revision or records[0].parent:
        raise ValueError("requires the full pinned commit history")
    for parent, next_ in zip(records, records[1:]):
        if parent.sha != next_.parent:
            raise ValueError("incomplete first-parent chain")
    return records


@lru_cache(65536)
def terms(text):
    text = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    tokens = re.findall(r"[a-z0-9]+|[\u3400-\u9fff]+", text.lower())
    out = set()
    for word in tokens:
        if not word.isascii():
            out.update(word[i:i+2] for i in range(len(word)-1))
        elif len(word) > 1 and word not in {"and", "the", "for", "with", "add", "from", "in", "to", "of", "fix", "on", "an"}:
            out.add(word)
            if len(word) > 4 and word.endswith("s"):
                out.add(word[:-1])
    return frozenset(out)


def lookup(query, documents):
    """IDF-weighted term match, length normalized. Accepts no outcome labels."""
    q = terms(query)
    overlap = {k: terms(v) & q for k, v in documents.items() if terms(v) & q}
    counts = Counter(w for matches in overlap.values() for w in matches)
    weights = {w: log((len(documents) + 1) / n) for w, n in counts.items()}
    return {k: sum(weights[w] for w in sorted(matches)) / sqrt(3 + len(terms(documents[k])))
            for k, matches in overlap.items()}


def rank(scores):
    return sorted(scores, key=lambda p: (-scores[p], p))


def candidates(tree, task, history, ids):
    """The same ranking rule for every arm. Blend a checkout-only rank with
    votes from up to eight recalled *prior* tasks. Never resurrect deleted files.
    Each of those tasks supplies at most 40 paths regardless of retrieval mode.
    """
    path_scores = lookup(task, {p: p.rsplit(".", 1)[0] for p in sorted(tree)})
    path_rank = rank(path_scores)
    prior = defaultdict(float)
    for i, key in enumerate(dict.fromkeys(ids)):
        paths = set(history[key][1]) & tree
        weight = 1 / ((i + 1) ** 0.65 * sqrt(1 + len(paths)))
        for path in sorted(paths):
            prior[path] += weight
    scores = {p: 1 / (i + 4) for i, p in enumerate(path_rank)}
    for i, p in enumerate(rank(prior)):
        scores[p] = scores.get(p, 0) + 1 / (i + 4)
    return rank(scores)

class Engine:
    def __init__(self, binary):
        self.process = subprocess.Popen([str(Path(binary).resolve())], cwd=REPO,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8")

    def _send(self, obj):
        self.process.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self.process.stdin.flush()

    def ask(self, task):
        self._send({"query": task})
        reply = json.loads(self.process.stdout.readline())
        if reply.keys() != {"v218", "lexical", "device"}:
            raise ValueError("unexpected retrieval arms")
        return reply

    def suggest(self, task, tree, stamp):
        self._send({"question": task, "listing": sorted(tree), "at": stamp})
        reply = json.loads(self.process.stdout.readline())
        if reply.keys() != {"names", "activity", "suggested", "policy", "shifted"}:
            raise ValueError("unexpected file suggestions")
        if any(len(v) > 20 or len(set(v)) != len(v) or not set(v) <= tree for v in reply.values()):
            raise ValueError("suggestions must be distinct files from the parent tree")
        return reply

    def done(self, key, task, paths, stamp):
        self._send({"id": key, "task": task, "outcome": "\n".join(paths), "at": stamp})

    def close(self):
        self.process.stdin.close()
        if self.process.wait() or self.process.stdout.read():
            raise RuntimeError("bad engine exit")
        self.process.stdout.close()


def file_choices(task, tree, listed):
    """Same candidate set in every experiment. Include the union of all
    methods' suggestions even when the model sees no history. Fill with
    other real parent-tree files, never with future edit labels.
    """
    stable = lambda path: hashlib.sha256((task + "\n" + path).encode()).digest()
    pool = {p for arm, paths in listed.items() if arm != "shifted" for p in paths[:5]}
    pool.update(listed["names"][:10])
    for path in sorted(tree, key=stable):
        if len(pool) >= 20:
            break
        pool.add(path)
    if len(pool) > 20 or not pool <= tree:
        raise ValueError("file pool must be bounded by the parent tree")
    return sorted(pool, key=stable)


def card(row):
    files = row["choices"]
    if not 1 <= len(files) <= 20 or len(set(files)) != len(files):
        raise ValueError("invalid blind file list")
    return {"id": row["key"], "task": row["task"], "choices": files,
            "recent": row["listed"]["activity"][:5],
            "memory": row["listed"]["suggested"][:5],
            # Same fixed pool for all arms. Policy may withhold a suggestion.
            "policy": [p for p in row["policy"]["emitted"] if p in files]}


def replay(log, split, engine):
    # The first third is history only. The middle third is for development.
    # Never inspect test outcomes during dev. The last third is walk-forward:
    # each change becomes history only *after* its own prediction.
    start, stop = (len(log) // 3, 2 * len(log) // 3) if split == "dev" else (2 * len(log) // 3, len(log))
    tree, history = set(), {}
    exclusions = Counter()
    rows = []
    for i, item in enumerate(log[:stop]):
        task = item.subject
        key = f"task-{i:06d}"
        changed = {p for s, p in item.paths if s == "M"}
        if not changed <= tree:
            raise ValueError("inconsistent parent tree")
        if i >= start:
            if item.merged:
                exclusions["merge"] += 1
            elif not changed:
                exclusions["no_modified_source"] += 1
            elif len(task) < 5 or not terms(task):
                exclusions["no_usable_task"] += 1
            elif any(p.rsplit("/", 1)[-1].lower() in task.lower() for p in tree):
                exclusions["filename_in_task"] += 1
            else:
                past_tasks = {h: value[0] for h, value in history.items()}
                arms = {"tree": [], "recent": list(reversed(history))[:8],
                        "prior_subject": rank(lookup(task, past_tasks))[:8],
                        **engine.ask(task)}
                ranked, visible = {}, {}
                for arm, ids in arms.items():
                    if ids is None:
                        continue
                    if len(ids) > 8 or any(h not in history for h in ids):
                        raise ValueError("unseen task or over budget")
                    ranked[arm] = candidates(tree, task, history, ids)[:20]
                    visible[arm] = any(changed.intersection(history[h][1]) for h in ids)
                listed = engine.suggest(task, tree, item.timestamp)
                policy = listed.pop("policy")
                if len(policy) > 5:
                    raise ValueError("production hint limit exceeded")
                choices = file_choices(task, tree, listed)
                # This raw audit stays local. No task content, names, paths,
                # labels or answers are included in the aggregate report.
                rows.append({"commit": item.sha, "history": len(history),
                             "task": task, "changed": sorted(changed), "ranked": ranked,
                             "visible": visible, "tree_size": len(tree),
                             "listed": listed, "choices": choices, "key": key,
                             "policy": {"names": listed["names"][:5], "emitted": policy,
                                        "applied": policy or listed["names"][:5]}})
        # Update the tree only after prediction, including non-evaluated changes.
        for status, path in item.paths:
            if status == "D":
                tree.discard(path)
            else:
                tree.add(path)
        paths = sorted(p for status, p in item.paths if status != "D")[:40]
        if not item.merged and task and paths:
            history[key] = (task, paths)
            engine.done(key, task, paths, item.timestamp)
    if len(rows) + sum(exclusions.values()) != stop - start:
        raise ValueError("incomplete replay")
    return {"revision": log[-1].sha, "length": len(log), "split": split, "span": [start, stop],
            "excluded": dict(exclusions), "rows": rows}


def first_five(ranks):
    """Rank of the first target, censored to 6 when all five slots miss.
    Keep empty responses as misses. This is a position, not elapsed time.
    """
    counts = Counter(rank if 1 <= rank <= 5 else 6 for rank in ranks)
    return {"first_at_1_to_5_or_miss": [counts[i] for i in range(1, 7)],
            "mean_rank_capped_at_6": round(sum(k*v for k, v in counts.items()) / sum(counts.values()), 4)}


def measure(rows, key="ranked"):
    if not rows:
        return {"n": 0}
    arms = sorted(rows[0][key])
    if any(sorted(r[key]) != arms for r in rows):
        raise ValueError("inconsistent retrieval arms")
    out = {"n": len(rows), "arms": {}}
    matched = {1: {}, 5: {}}
    for arm in arms:
        ranks, coverage = [], []
        for row in rows:
            paths = row[key][arm]
            correct = set(row["changed"])
            ranks.append(next((i+1 for i, p in enumerate(paths) if p in correct), 0))
            coverage.append(len(correct.intersection(paths[:5]))/len(correct))
        for limit, flags in matched.items():
            flags[arm] = [0 < rank <= limit for rank in ranks]
        out["arms"][arm] = {
            **first_five(ranks),
            **({"evidence_contains_modified_path": sum(r["visible"][arm] for r in rows)} if key == "ranked" else {}),
            **{f"hit{k}": sum(0 < r <= k for r in ranks) for k in [1, 5, 10, 20]},
            "mrr20": round(sum(1/r for r in ranks if r) / len(rows), 5),
            "mean_recall5": round(sum(coverage)/len(rows), 5)}
    for limit, flags in matched.items():
        out[f"paired_hit{limit}"] = paired(flags, arms)
    return out


def paired(matched, arms):
    comparisons = {}
    for now in ("lexical", "device", "suggested"):
        if now not in matched:
            continue
        for control in arms:
            if control == now or control == "device":
                continue
            pairs = Counter(zip(matched[control], matched[now]))
            comparisons[f"{now}_vs_{control}"] = {
                "wins": pairs[False, True], "losses": pairs[True, False],
                "both_correct": pairs[True, True], "both_wrong": pairs[False, False]}
    return comparisons


def interval(rows, key, before, after):
    """Resample adjacent commits in blocks to retain local dependence."""
    diff = []
    for row in rows:
        def hit(arm):
            return int(bool(set(row[key][arm][:5]).intersection(row["changed"])))
        diff.append(hit(after) - hit(before))
    return block_interval(diff)


def block_interval(diff):
    """Paired hit difference in percentage points, seed fixed before testing."""
    if not diff or any(x not in (-1, -0.5, 0, 0.5, 1) for x in diff):
        raise ValueError("expected paired task outcomes")
    rng = random.Random(42)
    n = len(diff)
    draws = []
    for _ in range(5000):
        sample = []
        for _ in range((n + 4) // 5):
            pos = rng.randrange(n)
            sample.extend(diff[(pos + j) % n] for j in range(5))
        draws.append(100 * sum(sample[:n]) / n)
    draws.sort()
    return {"delta_pp": round(100*sum(diff)/n, 2),
            "paired_circular_block5_bootstrap_95_pp": [round(draws[i], 2) for i in (124, 4874)]}

def policy_report(rows):
    """Simulate the complete retention/read path, keeping the no-hint cases.
    Only a generic successful project check is simulated. File names and
    dates come from real commits. Never fill missing history with later data.
    """
    counts = {}
    for arm in ("names", "emitted", "applied"):
        ranks = [next((i for i, p in enumerate(row["policy"][arm][:5], 1) if p in row["changed"]), 0)
                 for row in rows]
        counts[arm] = {**first_five(ranks), "hit1": ranks.count(1), "hit5": sum(bool(r) for r in ranks)}
    return {"assumption": "successful generic check per past change in isolated memory",
            "history_days": 14, "max_prior_tasks": 48, "n": len(rows),
            "n_with_hints": sum(bool(r["policy"]["emitted"]) for r in rows),
            "arms": counts, "applied_vs_names_hit5": interval(rows, "policy", "names", "applied")}


def summarize(report):
    rows = report["rows"]
    ids = [row["commit"] for row in rows]
    if not ids or len(ids) != len(set(ids)):
        raise ValueError("missing or duplicated cases")
    if len(ids) + sum(report["excluded"].values()) != report["span"][1] - report["span"][0]:
        raise ValueError("incomplete evaluation range")
    return {**{k: v for k, v in report.items() if k != "rows"},
            "case_ids_sha256": hashlib.sha256("\n".join(ids).encode()).hexdigest(),
            "overall": measure(rows),
            "file_listing": measure(rows, "listed"),
            "policy_replay": policy_report(rows),
            "file_listing_small_1_to_5": measure([r for r in rows if len(r["changed"]) <= 5], "listed"),
            "hit5_uncertainty": {
                f"{after}_vs_{before}": interval(rows, key, before, after)
                for key, before, after in [("listed", "names", "suggested"), ("listed", "activity", "suggested"),
                                          ("listed", "shifted", "suggested"),
                                          ("ranked", "tree", "lexical"), ("ranked", "recent", "lexical"),
                                          ("ranked", "tree", "device"), ("ranked", "recent", "device")]
                if after in rows[0][key] and before in rows[0][key]},
            "small_1_to_5": measure([r for r in rows if len(r["changed"]) <= 5]),
            "large_6_plus": measure([r for r in rows if len(r["changed"]) >= 6])}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", required=True, type=Path)
    parser.add_argument("--split", choices=["dev", "test"], required=True)
    parser.add_argument("--audit", required=True, type=Path)
    parser.add_argument("--reader-input", type=Path, help="local, label-free model input")
    parser.add_argument("--repo", type=Path, help="read-only local transfer evaluation on another git checkout")
    parser.add_argument("--revision", help="full commit ID for --repo")
    parser.add_argument("--expected-count", type=int, help="exact first-parent length for --repo")
    args = parser.parse_args()
    if args.repo and not (args.revision and args.expected_count):
        parser.error("--repo requires --revision and --expected-count to pin the first-parent chain")
    if not args.repo and (args.revision or args.expected_count):
        parser.error("use --repo to change the pinned project")
    records = changes(args.revision or REVISION, args.repo or REPO)
    if len(records) != (args.expected_count or 481):
        sys.exit("Unexpected number of commits, use the pinned full history")
    service = Engine(args.bin)
    try:
        result = replay(records, args.split, service)
    finally:
        service.close()
    with args.audit.open("x", encoding="utf-8") as out:
        json.dump(result, out, ensure_ascii=False, sort_keys=True)
    if args.reader_input:
        with args.reader_input.open("x", encoding="utf-8") as out:
            for row in result["rows"]:
                print(json.dumps(card(row), ensure_ascii=False), file=out)
    print(json.dumps(summarize(result), indent=2, ensure_ascii=False))
