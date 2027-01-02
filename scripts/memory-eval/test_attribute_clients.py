import unittest

import attribute_clients as panel


def make_rows():
    return [dict(subject=k, slot=s, client=app, queries=1, calls=1,
                 choice=2 if s % 2 else s // 2, both=True, marked=True)
            for k, s, app, _, _ in panel.plan()]


class AttributeCases(unittest.TestCase):
    def test_distinct_subjects_and_no_values_in_questions(self):
        seen = {row[1] for row in panel.fixture.CASES}
        labels = [v for row in panel.SAMPLES for v in row[3]]
        self.assertEqual(len(labels), len(set(labels)))
        self.assertFalse(seen.intersection(row[1] for row in panel.SAMPLES))
        for _, _, _, q, _ in panel.plan():
            self.assertFalse(any(label in q for label in labels))

    def test_wrong_field_is_not_scored_as_a_hit(self):
        rows = make_rows()
        result = panel.validate(rows)
        self.assertEqual(result["overall"]["withheld"], 20)
        self.assertEqual(result["overall"]["supported"], 20)
        rows[10]["choice"] = 0
        rows[11]["choice"] = 2
        rows[0]["choice"] = 0
        rows[-1]["choice"] = -1
        changed = panel.validate(rows)["overall"]
        self.assertEqual((changed["supported"], changed["swapped"], changed["refused"]), (18, 1, 1))
        self.assertEqual((changed["withheld"], changed["invented"], changed["other"]), (18, 1, 1))
        with self.assertRaises(ValueError):
            panel.validate(rows[:30])
        with self.assertRaises(ValueError):
            panel.validate(list(reversed(rows)))
