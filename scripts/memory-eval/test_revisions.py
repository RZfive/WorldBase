import json
import tempfile
from pathlib import Path
import unittest

import clients
import revisions
import feedback_clients


class RevisionChecks(unittest.TestCase):
    def test_blind_followups(self):
        stages = list(revisions.planned())
        self.assertEqual((len(stages), sum(len(x[1]) for x in stages)), (6, 8))
        for _, _, query, current, stale in stages:
            self.assertTrue(clients.excludes(query, current + stale))
            self.assertFalse(set(current) & set(stale))

    def test_revised_workflow_needs_all_steps_without_old_values(self):
        _, _, _, required, stale = list(revisions.planned())[2]
        reply = "、".join(required)
        wires = [json.dumps([{"content": reply}], ensure_ascii=False)]
        self.assertTrue(revisions.evaluate(wires, reply, required, stale)["exact"])
        for text in ["".join(required[::-1]), reply + stale[0], required[0]]:
            self.assertFalse(revisions.evaluate(wires, text, required, stale)["correct"])

    def test_stale_in_tool_results_is_detected_even_when_answer_says_unknown(self):
        _, _, _, required, stale = list(revisions.planned())[4]
        result = revisions.evaluate(["[]", json.dumps([{"content": stale[0]}], ensure_ascii=False)], "未知", required, stale)
        self.assertTrue(result["correct"] and result["in_first"])
        self.assertTrue(result["stale_in_any"])
        self.assertFalse(result["in_any"])

    def test_history_can_be_present_in_either_order_but_answer_must_be_chronological(self):
        _, _, _, required, stale = list(revisions.planned())[-1]
        text = "、".join(reversed(required))
        requests = ["[]", json.dumps([{"content": text, "tool_calls": [{"function": {
            "name": "search_conversations", "arguments": '{"strategy":"sessions"}'}}]}], ensure_ascii=False)]
        parsed = revisions.evaluate(requests, text, required, stale, history=True)
        self.assertTrue(parsed["in_any"])
        self.assertFalse(parsed["in_first"] or parsed["correct"])
        self.assertEqual(parsed["modes"], ["sessions"])

    def test_behavioral_feedback_is_blind_to_targets_and_changes(self):
        plan = list(feedback_clients.schedule())
        probes = [(q, w) for _, q, w in plan if w is not None]
        self.assertEqual((len(plan), len(probes)), (11, 6))
        self.assertTrue(all(clients.excludes(q, feedback_clients.VALUES) for q, _ in probes))
        self.assertNotEqual(probes[1][1], probes[2][1])
        self.assertEqual(probes[2], probes[3])
        call = dict(name="search_conversations", arguments=json.dumps({"strategy":"feedback"}))
        self.assertEqual(revisions.search_modes([json.dumps([{"tool_calls": [{"function":call}]}])]),
                         ["feedback"])

    def test_unspecified_strategy_does_not_prove_a_literal_keyword_search(self):
        call = dict(name="search_conversations", arguments=json.dumps({"query": "How often did I switch?"}))
        wire = json.dumps([{"tool_calls": [{"function": call}]}])
        self.assertEqual(revisions.search_modes([wire]), ["default"])

    def test_missing_direction_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "run.jsonl"
            path.write_text("")
            with self.assertRaises(ValueError):
                revisions.score(path)
