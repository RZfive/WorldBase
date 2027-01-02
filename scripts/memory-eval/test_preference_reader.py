import unittest

import preference_reader as mcq


class PreferenceChoiceTests(unittest.TestCase):
    def test_the_label_and_non_retrieved_text_are_never_prompted(self):
        case = {"id": "hidden-id", "choices": ["first", "second", "third", "fourth"],
                "question": "Pick one", "memories": {"none": [], "released": ["old data"],
                    "keywords": [], "device": ["retrieved"]}}
        original = mcq.fingerprint(case)
        answer = str(mcq.prompt(case, "device", True))
        self.assertNotIn("hidden-id", answer)
        self.assertNotIn("old data", answer)
        self.assertIn("A. fourth", answer)
        self.assertIn("retrieved", answer)
        self.assertNotIn("retrieved", str(mcq.prompt(case, "none")))
        case["memories"]["device"] = ["changed"]
        self.assertNotEqual(mcq.fingerprint(case), original)
        for k in ("label", "correct", "explanation", "preference"):
            with self.assertRaises(ValueError):
                mcq.prompt({**case, k: "hidden"}, "device")

    def test_do_not_match_on_question_alone_or_discard_the_correct_index(self):
        data = [dict(topic="a", preference="I like pears.", question="Which fruit?"),
                dict(topic="b", preference="I like tea.", question="Which drink?")]
        options = {("a", "I like pears.", "Which fruit?"): ["pear", "plum", "apple", "banana"],
                   ("b", "I like juice.", "Which drink?"): ["juice", "water", "tea", "coffee"]}
        rows = list(mcq.match(data, "all", options))
        self.assertEqual(len(rows), 1)
        key, (_, order, target) = rows[0]
        self.assertEqual(key, "0")
        self.assertEqual(order[target], "pear")
        self.assertEqual(list(mcq.match(data, "all", options)), rows)
