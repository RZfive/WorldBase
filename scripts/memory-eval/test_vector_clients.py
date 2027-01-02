"""Audit exercise for the shared vector path, no service or application required."""
import json
from pathlib import Path
import tempfile
import unittest

from assets import sha
import clients
import trial_io
import vector_clients as vc
import vector_transport as transport


def replay():
    for phase, *_ in vc.GRANTS:
        for client in vc.variants.APPS:
            for case, _, expected in vc.plan(phase, client):
                cue = case == "semantic" and expected == vc.MARKER
                yield dict(client=client, phase=phase, case=case, protocol=trial_io.protocol(vc.__file__),
                           fixture=sha(Path(vc.variants.__file__)), build="f" * 64, calls=1, indexed=5,
                           exposed=False, correct=True, exact=True, wrong_identity=False,
                           unresolved=False, first_codes=0, first_aliases=0, first_cue=cue,
                           cue_queries=int(cue), queries=int(cue or case == "unrelated"),
                           provider=dict(model=clients.MODEL, served=[clients.MODEL],
                                         checked="unit test", tokens=dict(input=1, output=1, cached=0)))


class VectorCases(unittest.TestCase):
    def test_service_masks_document_but_never_sends_exact_lookups(self):
        index = vc.Index()
        def embed(*texts):
            return index.response(dict(model="fixture-vector", input=texts))["data"]
        for value in (*vc.variants.MAIL, *vc.variants.PHONE, vc.SECRET, vc.variants.OLD, "[REDACTED_email]"):
            with self.assertRaises(ValueError):
                embed("search: " + value)
        rows = embed(*(["document: [REDACTED_email]"] * 4), "document: " + vc.MARKER)
        index.verify()
        self.assertEqual(len(set(tuple(r["embedding"]) for r in rows)), 2)
        self.assertEqual([r["index"] for r in rows], list(range(4, -1, -1)))
        self.assertEqual(embed("search: " + vc.PROBE)[0]["embedding"], rows[0]["embedding"])
        self.assertEqual(embed("search: " + vc.NEGATIVE)[0]["embedding"], rows[-1]["embedding"])

    def test_scoring_retains_wrong_answers_and_uses_all_controls(self):
        rows = list(replay())
        rows[0].update(exact=False, correct=False)
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp) / "test"
            f.write_text("".join(json.dumps(r) + "\n" for r in rows))
            result = vc.score(f)
            self.assertEqual(result["overall"]["n"], 30)
            self.assertEqual(result["overall"]["correct"], 29)
            self.assertEqual(result["overall"]["exact_queries"], 14)
            self.assertEqual(sum(r["first_cue"] for r in result["phases"]), 4)
            self.assertEqual(sum(r["case"] == "unrelated" for r in result["phases"]), 2)
            for app in ("desktop", "cli"):
                self.assertEqual(result["contacts"][app]["n"], 10)

    def test_protocol_only_and_incomplete_runs_cannot_be_scored_as_real(self):
        rows = list(replay())
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "probe"
            for changes in (dict(queries=True), dict(first_aliases=-1), dict(exposed=True),
                            dict(indexed=4), dict(phase="granted"), dict(fixture="a" * 64),
                            dict(wrong_identity=True), dict(cue_queries=2), dict(correct=None),
                            dict(provider=dict(rows[0]["provider"], served=["protocol-only"])), None):
                items = [dict(rows[0], **changes), *rows[1:]] if changes else rows[1:]
                path.write_text("".join(json.dumps(r) + "\n" for r in items))
                with self.assertRaises(ValueError):
                    vc.score(path)

    def test_fixed_transport_is_scored_at_the_model_boundary(self):
        rows = []
        for phase, *_ in vc.GRANTS:
            for app in vc.variants.APPS:
                for case, _ in transport.CASES if phase == "granted" else transport.CASES[:1]:
                    exact = case == "exact"
                    enabled = (phase, app) in (("granted", "desktop"), ("granted", "cli"),
                                               ("before", "desktop"), ("revoked", "desktop"))
                    calls = int(enabled and case not in ("exact", "missing"))
                    rows.append(dict(case=case, app=app, phase=phase, queries=calls, codes=int(exact),
                                     aliases=int(exact or case == "missing"), exact=exact,
                                     cue=bool(calls and case == "different_words")))
        self.assertEqual(transport.checks(rows)["passed"], 14)
        rows[0]["cue"] = False
        rows[1]["queries"] = 1
        self.assertEqual(transport.checks(rows)["passed"], 12)
        with self.assertRaises(ValueError):
            transport.checks(rows[1:])
