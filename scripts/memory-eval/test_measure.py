"""Fast offline checks. No public fixtures, model downloads or production profiles."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import assets
import engram
import reader
import recall
import recall_parity
import summarize
import trajectories


class Measurement(unittest.TestCase):
    def test_session_replay_does_not_reverse_messages_or_queries(self):
        a = b'{"session":"a"}\n{"message":1}\n{"message":2}\n'
        b = b'{"session":"b"}\n{"message":3}\n'
        queries = b'{"query":"x"}\n{"query":"y"}\n'
        order = recall_parity.newest_first
        self.assertEqual(order((a + b + queries).splitlines(True)), (b + a + queries, 2))
        with self.assertRaises(ValueError):
            order((a + queries + b).splitlines(True))

    def test_live_parity_requires_exact_reproduction(self):
        a, b = b'{"id":1,"hits":[1]}', b'{"id":1,"hits":[2]}'
        self.assertEqual(recall_parity.agreement(a, b, b, 1)["different_pages_in_original_order"], 1)
        with self.assertRaises(ValueError):
            recall_parity.agreement(a, b, a, 1)

    def test_session_ranks_count_full_coverage_and_reject_invalid_rows(self):
        score = engram.checks([2, 6], 2, 10)
        self.assertFalse(score["any@1"])
        self.assertTrue(score["any@5"])
        self.assertFalse(score["all@5"])
        self.assertTrue(score["all@10"])
        for ranks in [[2, 2], [0], [11], [4, 3], [1, 2, 3]]:
            with self.assertRaises(ValueError):
                engram.checks(ranks, 2, 10)

    def test_only_identical_greedy_prompts_are_reusable(self):
        row = {"fingerprint": "a", "evidence_tokens": 64, "completion_tokens": 2, "response": "result"}
        cache = {"1": row}
        self.assertEqual(reader.reusable(cache, "1", "a", "direct", 64), row)
        self.assertIsNone(reader.reusable(cache, "2", "a", "direct", 64))
        self.assertIsNone(reader.reusable(cache, "1", "b", "direct", 64))
        with self.assertRaises(ValueError):
            reader.reusable(cache, "1", "a", "boxed-prefix", 64)
        with self.assertRaises(ValueError):
            reader.reusable(cache, "1", "a", "direct", 34)

    def test_pairs_join_on_id_and_report_discordance(self):
        left = {str(i): False for i in range(8)}
        left["loss"] = True
        right = {k: k != "loss" for k in reversed(list(left))}
        comparison = summarize.paired(left, right)
        self.assertEqual((comparison["wins"], comparison["losses"], comparison["ties"]), (8, 1, 0))
        self.assertEqual(comparison["mcnemar_exact_two_sided_p"], 0.0390625)
        self.assertEqual(comparison, summarize.paired(left, right))
        equal = summarize.paired(left, left)
        self.assertEqual(equal["paired_question_bootstrap_95_pp"], [0, 0])
        self.assertEqual(equal["mcnemar_exact_two_sided_p"], 1)
        for other in [{}, {"unseen": True}, {**right, "new": True}]:
            with self.assertRaises(ValueError):
                summarize.paired(left, other)
        with self.assertRaises(ValueError):
            summarize.paired({}, {})

    def test_reader_rejects_duplicate_and_mislabeled_arms(self):
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "answers"
            source.write_text('{"id":"same"}\n{"id":"same"}\n')
            with self.assertRaises(ValueError):
                reader.unique_rows(source)
            question = {"id": "q", "domain": "web", "question_type": "procedure", "eval_function": "mc_choice_match"}
            for tokens in [0, 3]:
                with patch.object(reader, "judgments", return_value=[(question, (False, False, tokens, False))]):
                    with self.assertRaises(ValueError):
                        summarize.compare_reader(source, source)

    def test_paired_readers_cannot_differ_in_format(self):
        with tempfile.TemporaryDirectory() as temp:
            a, b = Path(temp) / "a", Path(temp) / "b"
            a.write_text('{"id":"first"}\n')
            b.write_text('{"id":"first","answer_style":"boxed-prefix"}\n')
            with self.assertRaisesRegex(ValueError, "same answer format"):
                summarize.compare_reader(a, b)
            a.write_text(a.read_text() + b.read_text())
            with self.assertRaisesRegex(ValueError, "mixed"):
                reader.response_style(a)

    def test_visible_messages_and_reference_budgets(self):
        ref = lambda s, i: {"session_id": s, "message": i}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "input"
            path.write_text('{"session":"a"}\n{"message":2}\n{"message":7}\n'
                            '{"session":"b"}\n{"message":4}\n{"id":"q","query":"text"}\n')
            ids = summarize.visible_messages(path)
            self.assertEqual(ids, {("a", 2), ("a", 7), ("b", 4)})
            a, b, c = ref("a", 2), ref("a", 7), ref("b", 4)
            summarize.check_references([[a, b], [c]], ids, False)
            summarize.check_references([[a], [b], [c]], ids, True)
            for hits in [[[]], [[ref("a", 3)]], [[a, c]], [[a], [a]], [[a] * 6], [[b]] * 9]:
                with self.assertRaises(ValueError):
                    summarize.check_references(hits, ids, False)
            with self.assertRaises(ValueError):
                summarize.check_references([[a, b]], ids, True)

    def test_known_inputs_are_disjoint_and_checked(self):
        self.assertFalse(recall.DEV.keys() & recall.TEST.keys())
        self.assertEqual(recall.DEV.keys() | recall.TEST.keys(), recall.INPUT_HASHES.keys())
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "file"
            path.write_bytes(b"verified")
            digest = assets.sha(path)
            self.assertEqual(assets.verified(path, "", 8, digest), path)
            path.write_bytes(b"modified")
            with self.assertRaises(ValueError):
                assets.verified(path, "", 8, digest)
            with self.assertRaises(ValueError):
                recall.verify_input(path, "funes")

    def test_state_and_repeated_actions_survive_without_answer_instructions(self):
        tree = ("RootWebArea 'Inbox'\n"
                "[10] textbox 'Project' value='Orchid', visible\n"
                "[12] option 'Amber', selected=True\n[13] button '\\ue602 More', clickable\nStaticText 'More'")
        labels, lines = trajectories.page(tree)
        self.assertEqual(labels["10"], "Project")
        self.assertEqual(lines, ["RootWebArea Inbox", "textbox Project = Orchid", "Amber (selected=True)", "button More"])
        trace = {"goal": "Show older", "outcome": "success", "states": [
            {"accessibility_tree": tree},
            {"action": "click('13')", "accessibility_tree": tree},
            {"action": "click('13')", "accessibility_tree": tree},
            {"action": "scroll(0, 12)", "accessibility_tree": tree},
        ]}
        history = list(trajectories.history(trace, set()))
        task = list(trajectories.history(trace, set(), by_task=True))
        self.assertEqual([text for role, text in task if role == "user"], ["Show older"])
        self.assertEqual(task[-1], history[-1])
        self.assertTrue(all(role == "assistant" for role, _ in task[1:]))
        self.assertIn("Orchid", task[1][1])
        self.assertIn("1. click('More') | 2. click('More') | 3. scroll(0, 12)", history[-1][1])
        self.assertEqual(trajectories.retrieval_query("Which?\n\nAction Space:\nscroll(x)"), "Which?")
        self.assertEqual(trajectories.retrieval_query("Which? A: x B: y\n\nMark your final answer."), "Which? A: x B: y")

    def test_history_only_retains_visible_evidence(self):
        trace = {"goal": "open settings", "outcome": "success", "states": [
            {"accessibility_tree": "RootWebArea 'Workspace'\n[b12] button 'Settings'\nStaticText 'World'",
             "thought": "never-include", "screenshot": "not-shown"},
            {"action": "click('b12')", "accessibility_tree": "RootWebArea 'Workspace'\n"
             "StaticText 'World'\n[44] textbox 'Theme' value='Light'", "hidden": "no-labels"},
        ]}
        text = "\n".join(f"{a}\n{b}" for a, b in trajectories.history(trace, set()))
        for forbidden in ("never-include", "not-shown", "no-labels", "b12"):
            self.assertNotIn(forbidden, text)
        self.assertIn("click('Settings')", text)
        self.assertIn("Light", text)
        self.assertEqual(text.count("World"), 1)
        self.assertTrue(all(len(s) <= 10 for s in trajectories.chunks(["a" * 99, "x", "y"], 10)))


if __name__ == "__main__":
    unittest.main()
