import json
import unittest

from peer_retrieval import compare, documents


class UserRetrieval(unittest.TestCase):
    def setUp(self):
        self.row = dict(question="Which city?", question_date="2025/04/12", question_id="test_gold",
                        haystack_session_ids=["answer_first", "answer_second"],
                        haystack_dates=["2025/03/01", "2025/04/01"],
                        haystack_sessions=[
                            [dict(role="user", content="welcome"),
                             dict(role="assistant", content="hidden", has_answer=True)],
                            [dict(role="user", content="past"),
                             dict(role="assistant", content="hidden"),
                             dict(role="user", content="Austin", has_answer=True)]])

    def test_sources_blind_to_labels_and_assistant(self):
        for granularity in ("turn", "session"):
            q, meta = documents(self.row, granularity, 0)
            self.assertEqual(q["answer_session_ids"], [])
            self.assertEqual(meta["status"], "scored")
            for secret in ("test_gold", "answer_first", "answer_second", "hidden", "has_answer"):
                self.assertNotIn(secret, json.dumps(q))
            changed, _ = documents(dict(self.row, question_id="second",
                                        haystack_session_ids=["abc", "def"]), granularity, 0)
            self.assertEqual(q, changed)
            if granularity == "session":
                self.assertEqual(meta["gold"], ["answer_second"])
                self.assertEqual(q["haystack_sessions"][-1][0]["content"], "past Austin")
            else:
                self.assertEqual(meta["gold"], ["answer_second_3"])
                self.assertEqual(len(q["haystack_sessions"]), 3)

    def test_reject_foreign_scores_without_support(self):
        _, m = documents(self.row, "session", 0)
        m["ranked_top"] = m["gold"]
        peer = dict(m, question_id="k", runtime_error=None, corpus_size=2, out_of_corpus_returned_count=0,
                    metrics={"session": {"recall_all@5": 1}})
        def evaluate():
            return compare(["k"], {"k": m}, "session", {"peer": [peer]})
        self.assertEqual(evaluate()["correct"], {"worldbase": 1, "peer": 1})
        peer["ranked_top"] = []
        with self.assertRaises(ValueError):
            evaluate()

    def test_exclusions_precede_scoring(self):
        self.row["haystack_sessions"][1][2].pop("has_answer")
        _, m = documents(self.row, "session", 0)
        self.assertEqual(m["status"], "excluded_no_user_target")
        self.row["question_id"] += "_abs"
        _, m = documents(self.row, "turn", 0)
        self.assertEqual(m["status"], "excluded_abstention")
