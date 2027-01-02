import json
import unittest

from go_session import order, permutation, prompt, ranks
from test_go_long import question, hit


class SessionTests(unittest.TestCase):
    def test_new_page_requires_its_own_digest_and_uses_same_prompt(self):
        from unittest.mock import patch
        import go_session as g
        pages = {"a": {**question(), "hits": [hit()]}}
        with patch("go_session.sha", return_value=g.FRESH), \
                patch("go_session.answerability.read", return_value=pages):
            with self.assertRaises(ValueError):
                g.prepare("file")
            _, requests, keys = g.prepare("file", current=True)
            self.assertEqual(requests[keys["a"]], g.prompt(pages["a"]))
        with patch("go_session.sha", return_value=g.EVIDENCE), self.assertRaises(ValueError):
            g.prepare("file", current=True)

    def test_only_numbered_excerpts_are_sent(self):
        q = question()
        record = hit()
        messages = prompt({**q, "hits": [record]})
        wire = json.dumps(messages)
        for field in ("id", "answer", "type"):
            self.assertNotIn(q[field], wire)
        self.assertNotIn(record["conversationId"], wire)
        self.assertIn("Chat 1", wire)
        self.assertIn(q["question"], wire)
        self.assertIn("assistant partial", wire)
        with self.assertRaises(ValueError):
            prompt({**q, "hits": [record, record]})
        with self.assertRaises(ValueError):
            prompt({**q, "hits": [{**record, "snippet": "长" * 14401}]})

    def test_retain_candidates_in_rank_order_without_guessing_numbers(self):
        for bad in ("Chat 2", "2,4", "0,2", "1,1", "2 1", "2,1.", "", "3,2,1,1,1,1"):
            self.assertEqual(order(bad, 3), ([0, 1, 2], "invalid"))
        self.assertEqual(order("0", 3), ([0, 1, 2], "none"))
        self.assertEqual(order("3, 2\n", 4), ([2, 1, 0, 3], "valid"))
        self.assertEqual(order("1,2,3,4,5,6", 6), (list(range(6)), "invalid"))

    def test_fallback_may_only_reorder_identical_unselected_anchors(self):
        hits = [dict(conversationId=str(i), messageId=i+10) for i in range(5)]
        reverse = permutation(hits, hits[::-1])
        self.assertEqual(order("3,5", 5, reverse), ([2, 4, 3, 1, 0], "valid"))
        self.assertEqual(order("no", 5, reverse), (reverse, "invalid"))
        self.assertEqual(order("0", 5, reverse), (reverse, "none"))
        for incorrect in (hits[:-1], hits[:4]+[hits[1]], hits[:4]+[dict(hits[4], messageId=1)]):
            with self.assertRaises(ValueError):
                permutation(hits, incorrect)
        with self.assertRaises(ValueError):
            order("2", 2, [0, 0])

    def test_only_distinct_original_chats_receive_credit(self):
        item = dict(haystack_session_ids=["g", "x", "y", "g"], answer_session_ids=["g", "y"])
        hits = [dict(conversationId=str(i)) for i in range(4)]
        self.assertEqual(ranks(item, hits[:3], [1, 2, 0]), [2, 3])
        with self.assertRaises(ValueError):
            ranks(item, hits, [0, 1, 2, 3])
        with self.assertRaises(ValueError):
            ranks(item, hits[:3], [0, 2, 2])
