import json
from hashlib import sha256
import unittest

import history_scale as scale


class HistoryScaleTests(unittest.TestCase):
    def test_every_boundary_and_complete_release_check(self):
        rows = [dict(a=["literal\n    }", "中文"]), dict(b=1)]
        data = json.dumps(rows, ensure_ascii=False, indent=4).encode()
        digest = sha256(data).hexdigest()
        blocks = (bytes([byte]) for byte in data)
        actual = list(scale.records(blocks, len(data), digest))
        self.assertEqual([json.loads(b) for b in actual], rows)
        for bad in [data[:-1], data+b" ", data.replace(b"1", b"2")]:
            with self.assertRaises(ValueError):
                list(scale.records([bad], len(data), digest))

    def test_eligible_recalls_distinguish_partial_evidence_and_unanswerable(self):
        rows = {"known": dict(gold=["left", "right"], anchor=[2, 7]),
                "empty_abs": dict(gold=[], anchor=[]),
                "omitted": dict(gold=["missing"], anchor=[])}
        scores = scale.retrieval(rows, "anchor")
        self.assertEqual(scores["hit5"], {"known": True, "omitted": False})
        self.assertEqual(scores["all5"], {"known": False, "omitted": False})
        self.assertEqual(scores["all10"], {"known": True, "omitted": False})
        with self.assertRaises(ValueError):
            scale.retrieval({"known": rows["empty_abs"]}, "anchor")

    def test_rank_pair_cannot_mix_question_method_or_duplicate_hits(self):
        q = dict(question_id="a", question_type="knowledge-update", question="Which one?",
                 question_date="2024-03-01", answer_session_ids=["1", "2"], haystack_sessions=[[1, 2], [3, 4]])
        row = dict(id="a", type=q["question_type"], chunks=4, gold=2, history=True,
                   dates=True, distinctPage=True, defaultPage=False, returned=2, ranks=[2])
        updated = dict(row, support=True, ranks=[1, 2])
        self.assertEqual(scale.summarize(q, row, updated)["support"], [1, 2])
        earlier = dict(updated, centersOnly=True, ranks=[1])
        self.assertEqual(scale.summarize(q, row, updated, earlier)["previous"], [1])
        with self.assertRaises(ValueError):
            scale.summarize(q, row, updated, updated)
        with self.assertRaises(ValueError):
            scale.summarize(q, row, earlier, updated)
        for bad in (dict(id="b"), dict(support=False), dict(ranks=[2, 2]), dict(returned=1), dict(chunks=3)):
            with self.assertRaises(ValueError):
                scale.summarize(q, row, {**updated, **bad})
        with self.assertRaises(ValueError):
            scale.report({}, {})


if __name__ == "__main__":
    unittest.main()
