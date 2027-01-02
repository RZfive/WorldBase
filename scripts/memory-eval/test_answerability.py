import unittest
from types import SimpleNamespace

from answerability import BUDGET, OPTIONS, fingerprint, pairs, prompt, snippets


class AbstentionSelectionTests(unittest.TestCase):
    def test_a_control_is_never_used_twice(self):
        items = {name: {"type": "user"} for name in ("one_abs", "two_abs", "two", "other")}
        items["irrelevant"] = {"type": "assistant"}
        self.assertEqual(list(pairs(items)), [
            ("one_abs", "other", False), ("two_abs", "two", True)
        ])

    def test_keep_a_complete_statement_and_avoid_duplicate_messages(self):
        class Counter:
            def encode(self, text, add_special_tokens):
                self.unused = add_special_tokens
                return SimpleNamespace(ids=range(len(text)))
        hit = dict(role="user", messageDate="2024-01-01", messageId=1,
                   conversationId="0", snippet="one", provenance="supplied_text")
        text = snippets([hit, hit, {**hit, "messageId": 2, "snippet": "a" * BUDGET}], Counter())
        self.assertEqual(text, "[2024-01-01 user supplied text] one\n")

    def test_the_reader_cannot_see_the_id_or_label(self):
        case = dict(id="something_abs", question="What do I like?", choices=OPTIONS,
                    date="2024-03-01", evidence={"device": "fact", "keywords": "other", "none": ""})
        inputs = prompt(case, "device")
        self.assertNotIn("something_abs", str(inputs))
        self.assertNotEqual(inputs, prompt(case, "device", True))
        self.assertEqual(fingerprint(case), fingerprint({**case, "id": "something"}))
        self.assertNotEqual(fingerprint(case), fingerprint({**case, "date": "new date"}))
        with self.assertRaises(ValueError):
            prompt({**case, "correct": 0}, "device")
