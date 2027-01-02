"""Compare three feedback searches on the same frozen public exchanges.

The source manifest records *positions only* from completed local searches.
It reconstitutes prior evidence after the software changes. The release
must additionally reproduce its own positions from actual retrieval.
"""
import argparse
import hashlib
import json
from pathlib import Path

import interactions as it
from assets import ROOT, sha
from reader import unique_rows

SOURCES = Path(__file__).with_name("interaction-sources.json")
MANIFEST = "b51e0bc87425ae9accf3a2b675a5c2779907863ac51553ca551990de68d33d64"
PAGES = {
    "first": it.PAGES,
    "review": "2ece70c74de6eb9b2b2a1d7662f5b3b8c255425af5119d0905a2865ac067e8c5",
    "topics": "704bc088e4f8904a36c861057c678f5b4733912c1759ccec86965e9cc7066ea7",
}


def quotes(history, positions, context):
    if len(positions) > 8 or len(positions) != len(set(positions)):
        raise ValueError("Duplicate evidence or outside feedback budget")
    result = []
    for i in positions:
        if type(i) is not int or not 0 <= i < len(history):
            raise ValueError("Invalid or future public message")
        scope, d, text = history[i]
        if scope != context:
            raise ValueError("Mixed public contexts")
        result.append(dict(date=d, quote=text))
    if sum(len(q["quote"].encode()) for q in result) > 8192:
        raise ValueError("Exceeded original quote budget")
    return result


def restore(directory, computed):
    if sha(SOURCES) != MANIFEST:
        raise ValueError("Changed archived message positions")
    index = json.loads(SOURCES.read_text())
    versions = {k: [] for k in PAGES}
    for user in it.USERS:
        visible = []
        with it.Archive(directory, user, True) as h, it.Archive(directory, user, False) as p:
            events, _, _ = it.replay(h, p)
        panels = iter(page for page in computed if page["user"] == user)
        for event in events:
            d, scope = event["date"], event["context"]
            if "session" in event:
                visible.extend((scope, d, s.strip()) for s in event["session"])
                continue
            original = next(panels)
            if (scope, d) != (original["context"], original["date"]):
                raise ValueError("Mixed query and history")
            for k in versions:
                snippet = quotes(visible, index[k][it.case(original)], scope)
                versions[k].append(dict(original, feedback=snippet))
    for k, pages in versions.items():
        if hashlib.sha256(it.encode(pages)).hexdigest() != PAGES[k]:
            raise ValueError("Archived evidence mismatch")
    if computed not in versions.values():
        raise ValueError("Current binary did not reproduce a measured version")
    return versions


def plans(groups):
    all_requests, source = {}, {}
    for k, pages in groups.items():
        requests, positions = it.plan(pages)
        for key, request in requests.items():
            if all_requests.setdefault(key, request) != request:
                raise ValueError("Key collision")
        source[k] = positions
    original = set(source["first"].values())
    delta = {k: v for k, v in all_requests.items() if k not in original}
    return all_requests, original, delta, source


def compare(rows, keys, indexed, settings, packets, a, b):
    # Count the two option orders separately, and require both for "stable".
    changed = dict(new=0, lost=0, stable_new=0, stable_lost=0, identical=0)
    for p in packets:
        case = it.case(p)
        hits = {}
        for arm in (a, b):
            results = []
            for order in range(2):
                code = indexed[arm][case, order, "feedback"]
                answer = it.choices.verify(rows[code], code, keys[code][0], it.FORMAT)["choice"]
                values = it.settings(p, order)
                results.append(bool(answer and values[ord(answer)-65] == settings[case]))
            hits[arm] = results
        before, after = hits[a], hits[b]
        changed["identical"] += all(indexed[a][case, j, "feedback"] == indexed[b][case, j, "feedback"]
                                    for j in range(2))
        changed["new"] += sum(x < y for x, y in zip(before, after))
        changed["lost"] += sum(x > y for x, y in zip(before, after))
        changed["stable_new"] += all(after) and not all(before)
        changed["stable_lost"] += all(before) and not all(after)
    return changed


def score(directory, packets, requests, indexed, combined):
    if combined.keys() != requests.keys():
        raise ValueError("Complete all arms before opening the answer key")
    gold, audit = it.labels(directory, packets["first"])
    trials = {}
    for k, pages in packets.items():
        results = {code: combined[code] for code in indexed[k].values()}
        arm = it.evaluate(pages, gold, results)
        trials[k] = arm["arms"]["feedback"]
    deltas = {target+"_"+prior: compare(combined, requests, indexed, gold, packets["first"], prior, target)
              for prior, target in (("first", "review"), ("first", "topics"), ("review", "topics"))}
    return dict(trials=trials, comparisons=deltas, model=it.MODEL, format=it.FORMAT,
                shared_requests=len(combined), sample=MANIFEST, inputs=PAGES, key_coverage=audit,
                temperature=0, orders=2, max_tokens=it.choices.LIMIT,
                tokens={k: sum(r["usage"][k] or 0 for r in combined.values())
                        for k in ("input", "output", "cached")})


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=("prepare", "predict", "score"))
    p.add_argument("--directory", type=Path, default=ROOT)
    p.add_argument("--bin", type=Path)
    p.add_argument("--expect", choices=PAGES, default="topics", help="Search version for prepare")
    args = p.parse_args()
    base = args.directory
    if args.mode == "prepare":
        if not args.bin:
            p.error("Expected --bin")
        current = it.prepare(base, args.bin)
        versions = restore(base, current)
        if versions[args.expect] != current:
            raise ValueError("Different feedback search version")
        (base/"interaction-pages.jsonl").write_bytes(it.encode(versions["first"]))
        print("Actual search:", [k for k, v in versions.items() if v == current])
        return
    first = it.frozen((base/"interaction-pages.jsonl").read_bytes())
    versions = restore(base, first)
    requests, original, extra, indexed = plans(versions)
    initial, new = base/"interaction-choices.jsonl", base/"interaction-extra.jsonl"
    earlier = unique_rows(initial)
    if original != earlier.keys():
        raise ValueError("Need the complete original trial")
    for key, item in earlier.items():
        it.choices.verify(item, key, requests[key][0], it.FORMAT)
    if args.mode == "predict":
        it.choices.predict(extra, new, it.FORMAT)
        return
    fresh = unique_rows(new)
    if extra.keys() != fresh.keys():
        raise ValueError("Missing or changed follow-up choices")
    report = score(base, versions, requests, indexed, {**earlier, **fresh})
    report.update(base_predictions=sha(initial), extra_predictions=sha(new), new_requests=len(fresh))
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
