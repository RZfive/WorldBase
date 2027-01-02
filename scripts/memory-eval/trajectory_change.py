"""Paired analysis of two real-client trajectory runs on a fixed development split.

Read only after both builds have a complete report. Keep answers out of the
published artifact. Turns blocked by the budget count as failures in both arms.
"""
import argparse
import json
from pathlib import Path
from statistics import median

import trajectory_clients as trial
from assets import sha
from summarize import paired


def compare(before, after, questions, score):
    summary = {}
    for app in trial.hx.APPS:
        for key in questions:
            a, b = (rows[app + "/" + key] for rows in (before, after))
            if a["build"] == b["build"] or a["protocol"] != b["protocol"]:
                raise ValueError("Expected the same protocol for two distinct builds")
        rows = [[arm[app + "/" + key] for key in questions] for arm in (before, after)]
        marks = [{k: bool(not r["cap"] and r["visible"] and score(questions[k], r["response"]))
                  for k, r in zip(questions, items, strict=True)} for items in rows]
        outcome = summary[app] = dict(change=paired(*marks))
        for name, arm, answers in zip(("before", "after"), rows, marks, strict=True):
            requests = [r["requests"] for r in arm]
            outcome[name] = dict(n=len(arm), correct=sum(answers.values()),
                                 caps=sum(r["cap"] for r in arm), steps=sum("steps" in r["modes"] for r in arm),
                                 calls=sum(requests), median_calls=median(requests),
                                 tokens=trial.clients.provider_totals(arm)["tokens"])
        counts = [(x["requests"], y["requests"]) for x, y in zip(*rows, strict=True)]
        outcome["fewer_requests"] = sum(x > y for x, y in counts)
        outcome["more_requests"] = sum(x < y for x, y in counts)
        outcome["recovered_from_cap"] = sum(a["cap"] and marks[1][k] for k, a in zip(questions, rows[0], strict=True))
        outcome["lost_to_cap"] = sum(b["cap"] and marks[0][k] for k, b in zip(questions, rows[1], strict=True))
    return summary


def evaluate(first, second):
    items = trial.development()
    early, late = [trial.checked(p, items) for p in (first, second)]
    rules = trial.reader.official_metrics()

    def correct(q, response):
        return trial.go_v2.outcome(rules, q, response)[0]

    return dict(model=trial.clients.MODEL, temperature=0, sample=trial.PILOT,
                builds=[next(iter(rows.values()))["build"] for rows in (early, late)],
                runs=[sha(path) for path in (first, second)], script=sha(Path(__file__)),
                protocol=sha(Path(trial.__file__)), arms=compare(early, late, items, correct))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.before, args.after), indent=2))
