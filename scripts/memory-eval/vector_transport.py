"""Deterministic transport regression with real clients and a shared, isolated index.

The chat fixture sends a fixed acknowledgment. Only the requests are examined.
No contact values, substitutions, query bodies or model answers in output.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

import clients
import contact_stream
import vector_clients as vc
from variants_clients import APPS, MASK, CODES, MAIL
from assets import sha

CASES = [("different_words", vc.PROBE), ("unrelated", vc.NEGATIVE),
         ("exact", MAIL[1] + " 对应的交接代号是什么"),
         ("missing", "MORNING+team@example.org 对应的交接代号是什么")]


def checks(rows):
    expected = [(phase, app, k) for phase, *_ in vc.GRANTS for app in APPS
                for k, _ in (CASES if phase == "granted" else CASES[:1])]
    if ([(r["phase"], r["app"], r["case"]) for r in rows] != expected
            or any(type(r["queries"]) is not int or r["queries"] < 0
                   or type(r["codes"]) is not int or not 0 <= r["codes"] <= len(CODES)
                   or type(r["aliases"]) is not int or r["aliases"] < 0
                   or type(r["cue"]) is not bool or type(r["exact"]) is not bool for r in rows)):
        raise ValueError("Missing or invalid transport case")
    matches = []
    for r in rows:
        key = r["case"]
        should_query = key in ("different_words", "unrelated") and (
            r["phase"] == "granted" or r["app"] == "desktop" and r["phase"] != "paused")
        matches.append(r["queries"] == int(should_query)
                       and r["cue"] == (key == "different_words" and should_query)
                       and r["codes"] == int(key == "exact") and r["exact"] == (key == "exact")
                       and r["aliases"] == int(key in ("exact", "missing")))
    return dict(passed=sum(matches), turns=len(rows),
                delivered=sum(r["cue"] for r in rows if r["case"] == "different_words"),
                unrelated_contacts=sum(r["codes"] for r in rows if r["case"] == "unrelated"),
                exact_found=sum(r["exact"] for r in rows if r["case"] == "exact"),
                unexpected_calls=sum(r["queries"] for r in rows if r["case"] in ("exact", "missing")))


def run(binary):
    build = clients.build_fingerprint(binary)
    rows = []
    with patch.object(clients, "Go", contact_stream.Frames), vc.service() as (index, base), \
            clients.provider(vc.wire) as backend, tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
        endpoint, token, trace, healthy = backend
        with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, binary, healthy)) as c:
            c.start()
            vc.prepare(c)
            generation = None
            for phase, allow, mode in vc.GRANTS:
                current = vc.probe(c, base, allow, mode)
                if mode == "configured":
                    if not current or generation and generation != current:
                        raise ValueError("Index generation changed")
                    generation = current
                index.verify()
                for app in APPS:
                    for case, text in (CASES if phase == "granted" else CASES[:1]):
                        trace.clear()
                        index.queries.clear()
                        prompt = f"查我的记忆，{text}？{vc.SUFFIX}"
                        c.query(app, prompt)
                        live = [body for body, n in trace if n and vc.SUFFIX in body]
                        if len(live) != 1 or c.last_memory_flags or not healthy():
                            raise ValueError("Unexpected requests")
                        first, = live
                        index.verify()
                        rows.append(dict(app=app, case=case, phase=phase, queries=len(index.queries),
                                         aliases=len(set(MASK.findall(first))), exact=CODES[1] in first,
                                         cue=vc.MARKER in first, codes=sum(code in first for code in CODES)))
    if clients.build_fingerprint(binary) != build:
        raise ValueError("App changed")
    return dict(script=sha(Path(__file__)), fixture=sha(Path(vc.__file__)),
                contacts=sha(Path(vc.variants.__file__)), frames=sha(Path(contact_stream.__file__)),
                build_sha256=build, model_calls=0, rows=rows, totals=checks(rows))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    print(json.dumps(run(p.parse_args().bin.resolve()), indent=2))
