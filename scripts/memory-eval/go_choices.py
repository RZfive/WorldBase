"""Resumable, exact single-letter choices via OpenCode Go for blinded evaluations."""
import hashlib
import json
import string

from opencode_go import ALIAS, Go, MODEL
from reader import unique_rows

LIMIT = 16


def fingerprint(identity, protocol, messages):
    spec = [identity, protocol, MODEL, LIMIT, 0, "no-thinking", messages]
    return hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()


def decode(text, length):
    token = text.strip()
    return token if len(token) == 1 and token in string.ascii_uppercase[:length] else None


def verify(row, key, length, protocol):
    if not (row["id"] == key and row["model"] == MODEL and row["served"] in (MODEL, ALIAS)
            and row["checked"] and row["format"] == protocol
            and 0 < row["usage"]["output"] <= LIMIT and row["usage"]["input"] > 0
            and (row["choice"] is None or decode(row["choice"], length) == row["choice"])):
        raise ValueError("Prediction, revision, letter or token count differs")
    return row


def predict(requests, path, protocol, limit=None):
    if not requests:
        raise ValueError("Expect nonempty requests")
    prior = unique_rows(path) if path.exists() else {}
    if not prior.keys() <= requests.keys():
        raise ValueError("Unknown, stale or mismatched predictions")
    for key, row in prior.items():
        verify(row, key, requests[key][0], protocol)
    print("requests", len(requests), "completed", len(prior), flush=True)
    if len(prior) == len(requests):
        return
    completed = 0
    with Go() as go, path.open("a", encoding="utf8") as out:
        for key, (size, messages) in requests.items():
            if key in prior:
                continue
            result = go.answer(messages, LIMIT)
            row = dict(id=key, format=protocol, model=MODEL, checked=go.revision["checked"],
                       choice=decode(result.pop("response"), size), **result)
            print(json.dumps(verify(row, key, size, protocol), sort_keys=True), file=out, flush=True)
            completed += 1
            if (completed + len(prior)) % 20 == 0:
                print(completed + len(prior), "/", len(requests), flush=True)
            if limit and completed >= limit:
                return
