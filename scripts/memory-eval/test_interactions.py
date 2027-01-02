"""The public trajectory replay is independently testable without API access."""
import json
import unittest
from unittest.mock import Mock
import interactions as it
import interaction_change as change


def participant():
    base = dict(date="2027-01-02", attribute="verbosity", user="a", request="Status?", context="work")
    old = dict(**base, feedback=[], relevant=[{"date": "2027-01-01", "quote": "longer"}], step="pre_01")
    final = dict(old, step="fin_01", feedback=[{"date": "2027-01-02", "quote": "too long"}])
    other = dict(old, context="personal", step="fin_02")
    return [old, final, other], {"a/pre_01": "Detailed", "a/fin_01": "Terse", "a/fin_02": "Detailed"}


class Traces(unittest.TestCase):
    def test_evidence_uses_only_allowed_visible_positions_within_byte_budget(self):
        d = "2027-01-02"
        visible = [("life", d, "other"), ("work", d, "earlier"), ("work", d, "发" * 2731)]
        self.assertEqual(change.quotes(visible, [1], "work"), [dict(date=d, quote="earlier")])
        for positions in ([0], [True], [2], [1, 1], [-1], [3], list(range(9))):
            with self.assertRaises(ValueError):
                change.quotes(visible, positions, "work")

    def test_archive_verifies_computed_version_and_source_digest(self):
        from unittest.mock import patch
        import hashlib
        import tempfile
        from pathlib import Path
        pages, _ = participant()
        one = pages[0]
        events = [dict(context=one["context"], date=one["date"], session=["please show me less"]),
                  dict(context=one["context"], date=one["date"])]
        with tempfile.TemporaryDirectory() as folder:
            index = Path(folder)/"positions.json"
            index.write_text(json.dumps({"first": {it.case(one): []}}))
            digest = hashlib.sha256(it.encode([one])).hexdigest()
            with patch.object(change, "SOURCES", index), patch.object(change, "PAGES", {"first": digest}), \
                    patch.object(change, "MANIFEST", change.sha(index)), patch.object(it, "Archive"), \
                    patch.object(it, "replay", return_value=(events, None, None)), patch.object(it, "USERS", ["a"]):
                self.assertEqual(change.restore(folder, [one]), {"first": [one]})
                with self.assertRaisesRegex(ValueError, "did not reproduce"):
                    change.restore(folder, [dict(one, feedback=[{"date": one["date"], "quote": "changed"}])])
                with self.assertRaisesRegex(ValueError, "Archived evidence"):
                    change.restore(folder, [dict(one, request="changed question")])
                index.write_text("{}")
                with self.assertRaisesRegex(ValueError, "Changed archived"):
                    change.restore(folder, [one])

    def test_predict_only_unseen_prompts_and_count_changed_outcomes_by_order(self):
        from unittest.mock import patch
        pages, gold = participant()
        adjusted = [dict(p, feedback=p["relevant"]) if p is pages[1] else p for p in pages]
        novel = [dict(p, feedback=[dict(date=p["date"], quote="make it shorter")])
                 if p is pages[1] else p for p in pages]
        versions = dict(first=pages, review=adjusted, topics=novel)
        requests, initial, new, source = change.plans(versions)
        self.assertEqual(len(new), 2)
        self.assertFalse(initial.intersection(new))
        rows = {}
        for p in pages:
            q = it.case(p)
            for key in source.values():
                for j in range(2):
                    for arm in it.ARMS:
                        code = key[q, j, arm]
                        answer = "ABC"[it.settings(p, j).index(gold[q])] if code in new else None
                        rows[code] = dict(id=code, choice=answer, model=it.MODEL, served=it.MODEL, format=it.FORMAT,
                                          checked="ok", usage=dict(input=3, output=1, cached=0))
        with patch.object(it, "labels", return_value=(gold, {})) as labels:
            with self.assertRaises(ValueError):
                change.score(None, versions, requests, source, {k: rows[k] for k in initial})
            labels.assert_not_called()
            report = change.score(None, versions, requests, source, rows)
        self.assertEqual(report["comparisons"]["topics_first"],
                         dict(new=2, lost=0, stable_new=1, stable_lost=0, identical=2))
        self.assertEqual(report["comparisons"]["review_first"]["new"], 0)

    def test_skip_invisible_and_non_user_text(self):
        data = [dict(kind="simulator_turn", message="visible", turn_assessment="secret"),
                dict(kind="message", source="user", visibility="both", content="forced"),
                dict(kind="message", source="user", visibility="judge", content="secret"),
                dict(kind="message", source="assistant", visibility="both", content="secret")]
        self.assertEqual(it.visible(data), ["visible"])
        self.assertEqual(it.visible(data, True), ["forced"])
        with self.assertRaises(ValueError):
            it.visible(data[-2:], True)

    def test_same_day_probe_precedes_change_no_labels_or_model_output(self):
        history, probes = Mock(), Mock()
        row = dict(context="personal", target_setting="secret", target_attribute="verbosity",
                   placeholder=False, benchmark_session_timestamp="2026-12-19T10:00:00Z")
        steps = [dict(row, step_id="pre_01", kind="pre_event_probe"),
                 dict(row, step_id="evolv_01", kind="forced_event")]
        history.read.side_effect = [{"steps": steps},
                                    [dict(kind="message", source="user", visibility="both", content="new")]]
        probes.read.return_value = [dict(kind="simulator_turn", message=k) for k in ("status?", "secret")]
        rows, meta, stats = it.replay(history, probes)
        self.assertNotIn("secret", json.dumps([rows, meta]))
        self.assertNotIn("new", json.dumps(rows[0]))
        self.assertEqual(rows[1]["session"], ["new"])
        self.assertEqual(dict(stats), dict(sessions=1, turns=1))
        history.read.side_effect = [{"steps": [steps[0], dict(steps[1], benchmark_session_timestamp="2025")]}]
        with self.assertRaises(ValueError):
            it.replay(history, probes)

    def test_answer_key_must_agree_with_original_schedule_for_every_question(self):
        p = participant()[0][0]
        step = dict(step_id=p["step"], kind="pre_event_probe", placeholder=False, context=p["context"],
                    target_attribute=p["attribute"], target_setting="Detailed",
                    benchmark_session_timestamp=p["date"]+"T01:00:00Z")
        key = dict(context=p["context"], attribute=p["attribute"], setting="Detailed",
                   allowed_settings=list(it.TOPICS[p["attribute"]][1]))
        self.assertEqual(it.checked_key(p, step, key), "Detailed")
        self.assertEqual(it.checked_key(p, step, key, key), "Detailed")
        for patch in (dict(context="personal"), dict(attribute="other"), dict(setting="Terse"),
                      dict(allowed_settings=["Detailed"])):
            with self.assertRaises(ValueError):
                it.checked_key(p, step, key, {**key, **patch})
        with self.assertRaises(ValueError):
            it.checked_key(p, step)
        with self.assertRaises(ValueError):
            it.checked_key(p, dict(step, step_id="fin_02"), key)

    def test_order_changes_each_position_and_arms_share_empty_prompts(self):
        packets, _ = participant()
        requests, index = it.plan(packets)
        self.assertEqual(index["a/pre_01", 1, "none"], index["a/pre_01", 1, "feedback"])
        self.assertNotEqual(index["a/fin_01", 1, "none"], index["a/fin_01", 1, "feedback"])
        self.assertLess(len(requests), len(index))
        for attr in it.TOPICS:
            p = dict(packets[0], attribute=attr)
            self.assertTrue(all(a != b for a, b in zip(it.settings(p, 0), it.settings(p, 1))))
        with self.assertRaises(ValueError):
            it.frozen(it.encode(packets))

    def test_paired_scoring_requires_both_answers_and_complete_verified_predictions(self):
        packets, correct = participant()
        _, index = it.plan(packets)
        predictions = {}
        for p in packets:
            q = it.case(p)
            for j in (0, 1):
                letter = "ABC"[it.settings(p, j).index(correct[q])]
                for arm in it.ARMS:
                    key = index[q, j, arm]
                    empty = (arm == "none" and p["step"] == "fin_01")
                    predictions[key] = dict(id=key, choice=None if empty else letter,
                                            model=it.MODEL, served=it.MODEL, format=it.FORMAT,
                                            checked="ok", usage=dict(input=123, output=1, cached=0))
        score = it.evaluate(packets, correct, predictions)
        for group in ("before_and_after", "different_contexts"):
            self.assertEqual(score["arms"]["feedback"][group]["correct"], 2)
            self.assertEqual(score["arms"]["none"][group]["correct"], 0)
        self.assertEqual(score["arms"]["none"]["invalid"], 2)
        self.assertEqual(score["feedback_vs"]["none"], {"gained": 2, "lost": 0})
        predictions.popitem()
        with self.assertRaises(ValueError):
            it.evaluate(packets, correct, predictions)


if __name__ == "__main__":
    unittest.main()
