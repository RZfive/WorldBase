import unittest

import relations_clients as panel


class Relations(unittest.TestCase):
    def test_index_independent_of_question_support(self):
        ix = panel.Index()

        def embed(s):
            return ix.response({"model": "fixture-vector", "input": [s]})["data"][0]["embedding"]

        for _, alias, text, marker, prompts in panel.CASES:
            vector = embed("document: " + text)
            self.assertNotEqual(vector, panel.MISS)
            for question in prompts:
                self.assertNotIn(marker, question + alias)
                self.assertEqual(vector, embed("search: " + alias + question))
        ix.verify()
        self.assertEqual(len(panel.CASES), len(set(panel.VECTORS)))
        self.assertEqual(embed("search: other"), panel.MISS)

    def test_unsupported_answers_and_unnecessary_refusals_have_different_costs(self):
        rows = [dict(subject=k, question=j, client=a, cue=True, neighbor=False, value=False,
                     unknown=True, calls=1, queries=1) for k, j, a, *_ in panel.plan()]
        self.assertEqual(panel.validate(rows)["overall"], dict(n=40, supported=0, withheld=20,
                          unsupported=0, delivered=40, marked=0))
        for row in rows:
            row.update(unknown=False, value=True)
        self.assertEqual(panel.validate(rows)["desktop"], dict(n=20, supported=10, withheld=0,
                          unsupported=10, delivered=20, marked=0))
        with self.assertRaises(ValueError):
            panel.validate(rows[:-1])
        with self.assertRaises(ValueError):
            panel.validate(list(reversed(rows)))
        rows[0]["unknown"] = True
        with self.assertRaises(ValueError):
            panel.validate(rows)
