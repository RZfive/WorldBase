"""Blinded PrefEval choices on public, hash-pinned preference replays.

Do not pass project cards, reset labels or raw development profiles here.
Each question has two option orders, shared by all conditions. Treat
the synthetic profile (not the display order) as the resampling unit.
"""
import argparse
from collections import Counter
import json
from pathlib import Path

from assets import sha
import go_choices as choices
from opencode_go import MODEL
import prefeval
import preference_reader as pref
from reader import unique_rows

FORMAT = "prefeval-direct-letters-v1"
REPLAYS = {
    "released": "1ccedee05fef1d8d9ca8429343c12cfc1c7a8b56c5b653888ad65d85988d6f06",
    "keywords": "4e7dd2a3908e2f09a3998376621fcf770cc564aa503bb5f1f121caa3b8e2736e",
    "device": "3bea20d966d74d640d30df327875c83163d6d251f04ecc8938e867c9dcc23d79",
    "vocabulary": "a415feed272989030aaf2321e967d84af9ba6ac974389a404e4b68a9b0f57283",
    "current": "b55458db9840eaaa58cf0a717ed161a85483b67443099efa1d5a7ce7fea80464",
}
MODES = ("none", *REPLAYS)


def comparison(paths):
    return ("none", "current") if len(paths) == 1 else MODES


def packets(case, current, modes=MODES):
    # No arm labels or flags for a successful retrieval enter the prompt.
    body = {**case, "memories": {**case["memories"], "current": current}}
    for order in [0, 1]:
        for arm in modes:
            messages = pref.prompt(body, arm, bool(order), arms=modes)
            key = choices.fingerprint([case["id"], order], FORMAT, messages)
            yield arm, order, key, messages


def fixtures(paths):
    modes = comparison(paths)
    if [sha(f) for f in paths] != [REPLAYS[k] for k in modes[1:]]:
        raise ValueError("Expected the pinned public replay(s) in the documented order")
    current = pref.memories(paths[-1], prefeval.rows(), "test")
    cards = list(pref.build("test", paths[:-1], arms=modes[:-1]))
    if len(cards) != 739 or len({c["id"] for c in cards}) != len(cards):
        raise ValueError("Unexpected question set")
    for case in cards:
        yield case["id"], list(packets(case, current[case["id"]], modes))


def plan(paths):
    return {key: (4, messages) for _, card in fixtures(paths) for _, _, key, messages in card}


def paired(labels, hits, left, right, subset):
    from persona import summary
    # Equal weight per question, even where both displays picked the same option.
    grouped = []
    wins, losses = 0, 0
    for k in subset:
        a, b = hits[left][k], hits[right][k]
        wins += sum(y > x for x, y in zip(a, b))
        losses += sum(y < x for x, y in zip(a, b))
        grouped.append((labels[k][0], dict(acc=sum(a)/2), dict(acc=sum(b)/2)))
    if not grouped:
        return {}
    stats = summary(grouped)
    change = stats["acc"]
    return dict(n=len(grouped), profiles=stats["people"], wins=wins, losses=losses,
                delta_pp=change["delta_pp"],
                paired_profile_bootstrap_95_pp=change["paired_person_bootstrap_95_pp"])


def evaluate(paths, predictions):
    data = prefeval.rows()
    labels = dict(pref.match(data, "test", pref.choices()))
    positions = prefeval.score(data, prefeval.profiles(data, "test"), paths[-1], "test")
    invalid, used = Counter(), set()
    modes = comparison(paths)
    hits = {k: {} for k in modes}
    for question, card in fixtures(paths):
        for arm, order, key, _ in card:
            if key not in predictions:
                raise ValueError("Missing predictions")
            used.add(key)
            answer = choices.verify(predictions[key], key, 4, FORMAT)["choice"]
            invalid[arm] += answer is None
            correct = labels[question][2]
            expected = "ABCD"[3 - correct if order else correct]
            hits[arm].setdefault(question, []).append(int(answer == expected))
    if used != predictions.keys() or any(h.keys() != labels.keys() for h in hits.values()):
        raise ValueError("Different questions or unrelated predictions")
    arms = {}
    for arm, rows in hits.items():
        a, b = zip(*rows.values(), strict=True)
        arms[arm] = dict(n=len(rows)*2, correct=sum(a)+sum(b), invalid=invalid[arm],
                         by_order=[sum(a), sum(b)], both=sum(x*y for x, y in zip(a, b)))
    vs = {other: paired(labels, hits, other, "current", labels)
          for other in modes if other != "current"}
    partitions = {}
    for flag, name in [(0, "without_target"), (1, "with_target")]:
        ids = [k for k in labels if positions[int(k), False][1]["hit2"] == flag]
        partitions[name] = dict(n_questions=len(ids), correct={
            arm: sum(sum(hits[arm][k]) for k in ids) for arm in modes})
    return dict(model=MODEL, format=FORMAT, temperature=0, max_tokens=choices.LIMIT,
                replay_sha256={k: REPLAYS[k] for k in modes[1:]}, n_questions=len(labels), orders=2,
                protocol="Public four-choice options. Two generated letters per question, equal weight. Invalid = miss.",
                arms=arms, current_vs=vs, by_current_recall=partitions, requests=len(used),
                reused=len(labels)*2*len(modes)-len(used),
                catalog_checks=sorted({r["checked"] for r in predictions.values()}),
                tokens={k: sum(r["usage"][k] or 0 for r in predictions.values())
                        for k in ("input", "output", "cached")})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("predict", "score", "verify"))
    parser.add_argument("predictions", type=Path)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--runs", nargs=len(REPLAYS), type=Path, metavar=tuple(REPLAYS))
    group.add_argument("--current", type=Path, help="Compare current recall to no memory without archives")
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    if args.current:
        args.runs = [args.current]
    if args.action == "predict":
        choices.predict(plan(args.runs), args.predictions, FORMAT, args.limit)
    elif args.action == "verify":
        print("Unique public requests", len(plan(args.runs)))
    else:
        report = evaluate(args.runs, unique_rows(args.predictions))
        report["predictions_sha256"] = sha(args.predictions)
        print(json.dumps(report, indent=2))
