"""Validate and resume stateless public evidence and QA requests by exact prompt."""
import hashlib
import json

from assets import sha
from opencode_go import ALIAS, Go, MODEL
from reader import unique_rows

LIMIT = {"answer": 512, "judge": 10}
TOKEN_LIMIT = {**LIMIT, "review": 64}


def fingerprint(key, stage, messages):
    spec = [key, stage, MODEL, TOKEN_LIMIT[stage], 0, "no-thinking", messages]
    return hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()


def verified(row, stage, fp):
    usage = row["usage"]
    if not (row["id"] == fp and row["stage"] == stage and row["model"] == MODEL
            and row["served"] in (MODEL, ALIAS) and row["checked"]
            and row["finish"] in ("stop", "length") and 0 < usage["output"] <= TOKEN_LIMIT[stage]
            and usage["input"] > 0 and isinstance(row["response"], str)):
        raise ValueError("Mismatch in prediction, model or token limits")
    return row


def load(path, stage, requests, complete=True):
    rows = unique_rows(path) if path.exists() else {}
    if not rows.keys() <= requests.keys() or complete and requests.keys() != rows.keys():
        raise ValueError("Unexpected or incomplete prediction set")
    for fp, row in rows.items():
        verified(row, stage, fp)
    return rows


def run(stage, path, requests, limit):
    prior = load(path, stage, requests, complete=False)
    pending = [fp for fp in requests if fp not in prior]
    if not pending:
        return
    with Go() as go, path.open("a", encoding="utf8") as out:
        for i, fp in enumerate(pending, 1):
            reply = go.answer(requests[fp], TOKEN_LIMIT[stage])
            row = dict(id=fp, stage=stage, checked=go.revision["checked"], model=MODEL, **reply)
            verified(row, stage, fp)
            print(json.dumps(row, sort_keys=True), file=out, flush=True)
            if i % 10 == 0 or i == len(pending):
                print(stage, len(prior) + i, "/", len(requests), flush=True)
            if limit and i >= limit:
                break


def stats(rows, path):
    return dict(sha256=sha(path), requests=len(rows),
                catalog_checks=sorted({r["checked"] for r in rows.values()}),
                tokens={k: sum(r["usage"][k] or 0 for r in rows.values())
                        for k in ("input", "cached", "output")})
