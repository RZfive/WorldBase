import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from prefeval import batch, digest, divisions, profiles, score


def fixture():
    return [dict(preference=f"I like fruit {i}", question=f"What about menu {i}?",
                 topic=f"topic-{i % 6}", explanation="hidden-answer") for i in range(47)]


class ExplicitPreferenceTests(unittest.TestCase):
    def test_split_duplicates_and_balance_each_profile(self):
        data = fixture()
        data[17]["preference"] = data[2]["preference"].upper()
        data[23]["question"] = data[17]["question"]
        part = divisions(data)
        self.assertEqual(part[2], part[17])
        self.assertEqual(part[2], part[23])
        groups = profiles(data, "test") + profiles(data, "dev")
        self.assertEqual(sorted(i for g in groups for i in g), list(range(len(data))))
        for group in groups:
            self.assertEqual(len({data[i]["topic"] for i in group}), len(group))
            ids, queries, inputs = batch(data, group, True)
            self.assertFalse(set(ids) & set(queries))
            self.assertEqual(set(inputs), {"statements", "queries"})
            self.assertNotIn("hidden-answer", json.dumps(inputs))
            self.assertNotIn("topic-", json.dumps(inputs))

    def test_a_scored_result_must_reference_a_real_source(self):
        data = fixture()
        groups = profiles(data, "test")
        raw = []
        payload = ""
        for group in groups:
            for omit in (False, True):
                ids, queries, inputs = batch(data, group, omit)
                payload += json.dumps(inputs) + "\n"
                pages = [[] if omit else [None, ids.index(i)] for i in queries]
                raw.append(dict(captured=list(range(len(ids))), results=pages))

        with TemporaryDirectory() as d:
            path = Path(d) / "response.json"

            def replay():
                path.write_text(json.dumps(dict(input_sha256=digest(payload), split="test", answers=raw)))
                return score(data, groups, path, "test")

            results = replay()
            for (_, omit), (_, row) in results.items():
                if omit:
                    self.assertFalse(row["any_return"])
                else:
                    self.assertEqual((row["hit1"], row["hit2"], row["mrr5"]), (0, 1, 0.5))
                    self.assertEqual((row["returned_without_target2"], row["other_source2"]), (0, 1))
            raw[0]["results"][0] = [None]
            self.assertTrue(any(r["returned_without_target2"] for (_, omit), (_, r) in replay().items() if not omit))
            raw[0]["results"][0] = [999]
            with self.assertRaises(ValueError):
                replay()


if __name__ == "__main__":
    unittest.main()
