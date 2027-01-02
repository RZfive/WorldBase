import unittest

import locomo_passages as panel


class PassageTests(unittest.TestCase):
    def test_matching_is_by_full_text_and_ordered_prefix(self):
        labels = ["S: a whole turn", "A: a different turn"]
        self.assertTrue(panel.covers(["A: a different  \n turn", "S: a whole turn"], labels))
        self.assertFalse(panel.covers(["A: a different", labels[0]], labels))
        self.assertFalse(panel.covers(["S: A whole turn", labels[1]], labels))
        self.assertFalse(panel.covers(["first"] * 4 + labels, labels))
        with self.assertRaises(ValueError):
            panel.covers(["anything"], [])

    def test_pairing_tracks_changes_within_conversations(self):
        base = {"a:0": True, "a:1": False, "b:1": False}
        current = {"a:0": False, "a:1": True, "b:1": True}
        with self.assertRaises(ValueError):
            panel.paired(base, {"a:0": False})
        self.assertEqual(panel.paired(base, current),
                         dict(n=3, wins=2, losses=1, conversations=2, interval95_pp=[0.0, 100.0]))

    def test_projection_separates_references_from_queries(self):
        rows = [dict(dia_id="a", speaker="A", text="One"),
                dict(dia_id="b", speaker="B", text="Two", blip_caption="an apple")]
        qs = [dict(question=" Query ", category=1, evidence=["b, a;b"]),
              dict(question="Skip", category=4, evidence=["a;missing"]),
              dict(question="Skip", category=4, evidence=[]),
              dict(question="Skip", category=5, evidence=["a"])]
        raw = [dict(sample_id="test", conversation=dict(speaker_a="A", session_2=rows,
                    session_2_date_time="12:05 am on 5 June, 2020"), qa=qs)]
        groups, inputs, answers, counts = panel.prepare(raw)
        self.assertEqual(groups[0][1][0][1][0]["role"], "user")
        self.assertEqual(groups[0][1][0][1][1]["role"], "assistant")
        self.assertEqual(inputs[0]["qa"], [dict(question="Query", category=0, evidence=[])])
        self.assertEqual(answers, [("test:0", "multi-hop", ["B: Two [shares an image: an apple]", "A: One"])])
        self.assertEqual(counts, dict(empty=1, unresolved=1, adversarial=1, turns=2, captions=1))
        self.assertEqual(panel.millis("12:05 pm on 5 June, 2020") - groups[0][1][0][1][0]["timestamp"], 43200000)
