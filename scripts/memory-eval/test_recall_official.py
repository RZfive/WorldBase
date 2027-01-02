import json
import unittest

import check_reports
import recall_official as ref


class RecallBaselines(unittest.TestCase):
    def test_reference_paths_are_distinct_and_public(self):
        files = json.loads(ref.MANIFEST.read_text())["hits"]
        self.assertEqual(set(files), {ref.location(arm, group) for arm in ref.ARMS for group in ref.SETS})
        self.assertEqual(sum(v["bytes"] for v in files.values()), 2621150)
        self.assertEqual(len(files), 42)
        self.assertTrue(all(name.endswith(".jsonl") and ".." not in name for name in files))

    def test_reference_checker_rejects_mixed_scores(self):
        read = lambda name: json.loads((check_reports.ROOT / (name + ".json")).read_text())
        report = read("recall-official")
        items = read("recall-current-single")
        self.assertEqual(len(check_reports.official_recall(report, items)), 8)
        report["references"]["bm25"]["paired"]["overall"]["wins"] += 1
        with self.assertRaisesRegex(ValueError, "Inconsistent pairs"):
            check_reports.official_recall(report, items)
        report["limit"] = 9
        with self.assertRaisesRegex(ValueError, "protocol"):
            check_reports.official_recall(report, items)

    def test_paired_keys_include_the_source_dataset(self):
        rows = {"overall": {("funes", 7): {"found8": False}}, "heldout": {}}
        other = {"overall": {("pi", 7): {"found8": True}}, "heldout": {}}
        with self.assertRaises(ValueError):
            ref.changes(rows, other)
