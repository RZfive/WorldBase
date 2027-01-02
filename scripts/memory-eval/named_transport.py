"""Which aliases are offered on a request naming two contacts?

Run the same index, redaction and grant changes as vector_clients, with a
fixed acknowledgment in place of the reader. The useful results here are
the number of protected candidates and calls, never the returned answer.
"""
import argparse
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

from assets import sha
import clients
import contact_stream
import trial_io
import vector_clients as vc

CASES = ("mail_pair", "phone_pair", "mixed")


def summarize(path):
    rows = trial_io.records(path, vc.__file__)
    plan = [(phase, client, key) for phase, *_ in vc.GRANTS for client in vc.variants.APPS
            for key, *_ in vc.plan(phase, client)]
    fixture = sha(Path(vc.variants.__file__))
    if (plan != [(r["phase"], r["client"], r["case"]) for r in rows]
            or any(not (r["provider"]["served"] == ["protocol-only"] and
                    r["provider"]["checked"] == "protocol-only" and r["calls"] == 1
                    and r["indexed"] == 5 and r["fixture"] == fixture
                    and r["exposed"] is False) for r in rows)):
        raise ValueError("Unexpected probe, contact fixture or real model")
    first = [{k: r[k] for k in ("client", "case", "first_aliases", "queries")}
             for r in rows if r["case"] in CASES]
    return dict(model_calls=0, protocol=trial_io.protocol(vc.__file__),
                contacts=fixture, frames=sha(Path(contact_stream.__file__)),
                script=sha(Path(__file__)), build_sha256=rows[0]["build"], rows=first,
                queries=sum(r["queries"] for r in first),
                candidates=sum(r["first_aliases"] for r in first))


def run(binary):
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / "requests.jsonl"
        with patch.object(clients, "Go", contact_stream.Frames):
            vc.run(SimpleNamespace(bin=binary, output=output, diagnose=False))
        return summarize(output)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    print(json.dumps(run(p.parse_args().bin.resolve()), indent=2))
