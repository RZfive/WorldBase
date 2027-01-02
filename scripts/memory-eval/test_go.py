"""Controls for blinded, single-reader evaluations. No network or model is used."""

import json
from pathlib import Path
import unittest

import go_project as gp
import go_pref as prefs
import go_v2 as v2
import handover
from opencode_go import ALIAS, MODEL, validate
import project


def fixture():
    files = ["SecretOrg/editor/OrangeCache.ts", "SecretOrg/render/MangoChat.vue"]
    return dict(key="task-000201", task="Improve Orange cache for SecretOrg", choices=files,
                commit="c", listed=dict(activity=[files[1]], suggested=[files[0]]),
                policy=dict(emitted=[]), changed=[files[0]])


class ProjectChoices(unittest.TestCase):
    def test_only_closed_vocabulary_and_per_case_aliases_go_on_wire(self):
        case = project.card(fixture())
        task, files = gp.projection(case)
        self.assertIn("cache", task)
        self.assertTrue(any(tag.startswith("X") and tag in files[case["choices"][0]].split()
                            and tag not in files[case["choices"][1]].split() for tag in task.split()))
        queries = list(gp.packets(case))
        self.assertEqual(len(queries), 8)
        self.assertEqual(len({q[3] for q in queries}), 6)
        for mode, order, _, key, messages in queries:
            text = json.dumps(messages).lower()
            for leak in ("secret", "orange", "mango", "improve", ".ts", ".vue", "/", case["id"]):
                self.assertNotIn(leak, text)
            if mode == "memory":
                self.assertEqual(messages[1]["content"].splitlines()[-1], "B" if order else "A")
            if mode == "policy":
                self.assertEqual(messages[1]["content"].splitlines()[-1], "(none)")
        self.assertNotEqual(queries[0][3], queries[4][3])

    def test_reject_labels_contact_info_and_invented_hints(self):
        for replacement in (dict(changed=[]), dict(task="mail a@example.com"),
                            dict(policy=["Unknown.ts"]), dict(memory=["Bad.rs"]*7),
                            dict(id="../task"), dict(choices=["kit/Key.ts","kit/Key.ts"])):
            with self.assertRaises(ValueError):
                gp.projection({**project.card(fixture()), **replacement})

    def test_both_orders_and_missing_targets_are_scored_without_selection(self):
        row = fixture()
        miss = {**fixture(), "key": "task-000202", "commit": "d", "changed": ["Elsewhere.ts"]}
        audit = dict(rows=[row, miss], excluded={}, span=[201, 203], revision="test", split="test")
        predictions = {}
        for r in audit["rows"]:
            for mode, order, _, key, _ in gp.packets(project.card(r)):
                predictions[key] = dict(id=key, format=gp.FORMAT, model=MODEL, served=ALIAS,
                                        checked="verified", usage=dict(output=1, input=300, cached=0),
                                        choice="B" if mode == "memory" and order else "A")
        report = gp.evaluate(audit, predictions)
        self.assertEqual(report["pool_contains_target"], 1)
        self.assertEqual(report["arms"]["blind"], report["arms"]["policy"])
        self.assertEqual(report["arms"]["memory"]["n"], 4)
        self.assertEqual(report["arms"]["memory"]["by_order"], [1, 1])
        self.assertEqual(report["paired_first_memory_vs"]["blind"]["delta_pp"], 25)
        self.assertEqual(report["reused"], 4)
        predictions.popitem()
        with self.assertRaises(ValueError):
            gp.evaluate(audit, predictions)

    def test_no_lenient_partial_choices(self):
        for text in ("", "AB", "A or B", "B.", "a", "C"):
            self.assertIsNone(gp.choices.decode(text, 2))
        self.assertEqual(gp.choices.decode(" A\n", 2), "A")
        self.assertFalse(handover.matches("123, foo.ts.late", ("123", "foo.ts")))


class PublicAnswers(unittest.TestCase):
    def test_preference_rank_requests_do_not_expose_the_arm_or_gold_label(self):
        case = dict(id="sample", question="Choose one.", choices=["red", "blue", "green", "gray"],
                    memories=dict(none=[], keywords=[], vocabulary=[], released=["User likes blue"], device=["User likes gray"]))
        requests = list(prefs.packets(case, []))
        self.assertEqual(len(requests), 12)
        self.assertEqual(len({r[2] for r in requests}), 6)
        self.assertIn("A. red", requests[0][3][1]["content"])
        self.assertIn("D. red", requests[6][3][1]["content"])
        self.assertNotIn("User likes", requests[0][3][1]["content"])
        self.assertNotIn("sample", str(requests))
        with self.assertRaises(ValueError):
            list(prefs.packets({**case, "answer": 1}, []))

    def test_profile_bootstrap_counts_display_wins_but_weights_questions_once(self):
        labels = {"a": (1,), "b": (1,), "c": (2,)}
        hits = {"none": {"a":[0, 1], "b":[0, 1], "c":[0, 0]},
                "current": {"a":[1, 1], "b":[1, 0], "c":[0, 1]}}
        diff = prefs.paired(labels, hits, "none", "current", labels)
        self.assertEqual(diff["profiles"], 2)
        self.assertEqual((diff["wins"], diff["losses"], diff["delta_pp"]), (3, 1, 33.33))

    def test_no_labels_and_budget_in_bytes(self):
        sample = dict(question="Name?", answer="secret key")
        messages, size, digest = v2.packet(sample, "Format", ["一", "二"])
        self.assertNotIn("secret key", json.dumps(messages))
        self.assertEqual(size, 8)
        self.assertNotEqual(digest, v2.packet(sample, "Format", [])[2])
        with self.assertRaises(ValueError):
            v2.packet(sample, "", ["一" * (v2.MAX_BYTES // 3 + 1)])
        with self.assertRaises(ValueError):
            v2.packet(sample, "", [dict(text="Value")])

    def test_model_usage_and_evidence_must_match(self):
        row = dict(id="q", arm="none", model=MODEL, served=ALIAS, fingerprint="hash",
                   evidence_bytes=0, usage=dict(input=4, output=5))
        self.assertIs(v2.verified(row, "q", "none", 0, "hash"), row)
        for change in (dict(id="wrong"), dict(arm="flat"), dict(served="mock"), dict(model="other"),
                       dict(fingerprint="changed"), dict(evidence_bytes=1), dict(usage=dict(input=1, output=1025))):
            with self.assertRaises(ValueError):
                v2.verified({**row, **change}, "q", "none", 0, "hash")

    def test_reject_local_paths_and_wrong_models(self):
        with self.assertRaises(ValueError):
            validate(dict(model=ALIAS, messages=[str(Path.home() / "private.txt")]))
        with self.assertRaises(ValueError):
            validate(dict(model="local", messages=["hi"]))
        self.assertTrue(validate(dict(model=ALIAS, messages=["hi"])))


if __name__ == "__main__":
    unittest.main()
