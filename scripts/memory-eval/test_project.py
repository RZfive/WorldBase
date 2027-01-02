"""No git history or model files are needed for these protocol tests."""
import unittest
import project_reader

from project import Change, candidates, measure, replay


class Spy:
    def __init__(self):
        self.done_ids = []
        self.events = []

    def ask(self, task):
        self.events.append(("ask", task, len(self.done_ids)))
        return {"lexical": self.done_ids[-2:]}

    def suggest(self, task, tree, stamp):
        return {"names": sorted(tree), "activity": [], "suggested": [], "policy": []}

    def done(self, key, task, paths, stamp):
        self.events.append(("done", key, tuple(paths)))
        self.done_ids.append(key)


class Project(unittest.TestCase):
    def test_reveals_current_paths_only_after_query_and_excludes_future(self):
        def change(n, name, *rows):
            return Change(str(n), str(n-1), name, rows, False)

        log = [change(1, "add editor", ("A", "App.vue"), ("A", "Data.ts")),
               change(2, "delete data", ("D", "Data.ts")),
               change(3, "adjust editor", ("M", "App.vue"), ("A", "Panel.rs")),
               change(4, "polish panel", ("M", "Panel.rs")),
               change(5, "bug in App.vue", ("M", "App.vue")),
               change(6, "fix the editor", ("M", "App.vue"))]
        spy = Spy()
        dev = replay(log, "dev", spy)
        self.assertEqual(spy.events[1], ("ask", "adjust editor", 1))
        self.assertEqual(spy.events[-1][1], "task-000003")
        self.assertEqual(dev["rows"][0]["ranked"]["lexical"], ["App.vue"])
        self.assertEqual(dev["rows"][1]["ranked"]["lexical"][0], "Panel.rs")
        self.assertNotIn("Panel.rs", dev["rows"][0]["choices"])
        report = project_reader.project.policy_report(dev["rows"])
        self.assertEqual(report["n_with_hints"], 0)
        self.assertEqual(report["arms"]["names"], report["arms"]["applied"])
        item = project_reader.project.card(dev["rows"][0])
        self.assertNotIn("changed", item)
        self.assertNotIn("commit", item)
        with self.assertRaises(ValueError):
            project_reader.fingerprint({**item, "changed": ["App.vue"]})
        with self.assertRaises(ValueError):
            project_reader.fingerprint({**item, "memory": ["Panel.rs"]})
        with self.assertRaises(ValueError):
            project_reader.evaluate(dev, {})
        test = replay(log, "test", Spy())
        self.assertEqual(test["excluded"], {"filename_in_task": 1})
        self.assertEqual([r["commit"] for r in test["rows"]], ["6"])

    def test_same_candidates_pair_the_first_file_and_charge_missing_targets(self):
        audit = {"span": [1, 3], "excluded": {}, "split": "dev", "revision": "sample", "rows": [
            {"key": f"task{n}", "task": "Fix editor", "choices": ["mock.rs", "main.rs"],
             "commit": str(n), "policy": {"emitted": ["main.rs", "other.rs"]}, "listed": {"activity": [], "suggested": ["main.rs"]},
             "changed": [path]} for n, path in enumerate(("main.rs", "unseen.rs"))]}
        answers = {row["key"]: {"fingerprint": project_reader.fingerprint(project_reader.project.card(row)),
                    "memory": [1, 0], "policy": [0, 1], "recent": [0, 1], "blind": [0, 1]} for row in audit["rows"]}
        scores = project_reader.evaluate(audit, answers)
        self.assertEqual((scores["n"], scores["pool_contains_target"]), (2, 1))
        self.assertEqual(scores["n_with_visible_policy_hints"], 2)
        self.assertEqual(scores["paired_first_policy_vs"]["blind"]["delta_pp"], 0)
        self.assertEqual(scores["arms"]["memory"]["hit1"], 1)
        self.assertEqual(scores["paired_first_memory_vs"]["blind"]["delta_pp"], 50)
        with self.assertRaises(ValueError):
            project_reader.evaluate({**audit, "span": [1, 4]}, answers)
        answers["task0"]["memory"] = [0, 0]
        with self.assertRaises(ValueError):
            project_reader.evaluate(audit, answers)

    def test_mismatched_history_cannot_influence_the_reader_pool(self):
        choices = project_reader.project.file_choices
        tree = {f"item{i}.rs" for i in range(30)}
        listed = {"names": ["item1.rs"], "suggested": ["item2.rs"], "activity": []}
        before = choices("query", tree, listed)
        outside = sorted(tree - set(before))
        self.assertEqual(before, choices("query", tree, {**listed, "shifted": outside}))

    def test_duplicate_hits_cannot_inflate_prior_or_resurrect_paths(self):
        old = {"a": ("older", ["a", "gone"]), "b": ("earlier", ["b"])}
        self.assertEqual(candidates({"a", "b"}, "unrelated", old, ["a", "b", "b"]), ["a", "b"])

    def test_no_hits_count_as_misses_and_report_regressions(self):
        rows = [{"ranked": {"tree": ["a"], "lexical": []},
                 "visible": {"tree": False, "lexical": False}, "changed": ["a", "b"]}]
        report = measure(rows)
        self.assertEqual(report["arms"]["tree"]["mean_recall5"], 0.5)
        self.assertEqual(report["arms"]["tree"]["mean_rank_capped_at_6"], 1)
        self.assertEqual(report["arms"]["lexical"]["mean_rank_capped_at_6"], 6)
        self.assertEqual(report["arms"]["lexical"]["first_at_1_to_5_or_miss"], [0, 0, 0, 0, 0, 1])
        self.assertEqual(report["paired_hit5"]["lexical_vs_tree"]["losses"], 1)


if __name__ == "__main__":
    unittest.main()
