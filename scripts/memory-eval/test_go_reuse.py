import tempfile
import unittest
from pathlib import Path
from unittest import mock

import go_v2 as runner
from opencode_go import ALIAS, MODEL


def previous():
    return dict(id="id1", arm="flat", model=MODEL, served=ALIAS, fingerprint="abc",
                evidence_bytes=3, response="original", usage=dict(input=1, output=3))


class ReuseTests(unittest.TestCase):
    def test_only_short_answer_items_are_in_the_step_exposure_table(self):
        items = {str(i): dict(eval_function="norm_phrase_set_match" if i < 4 else "mc_choice_match",
                              domain="web" if i < 2 else "enterprise") for i in range(5)}
        values = {"overall": {"tasks": {k: (k in ("1", "2"),) for k in items},
                              "steps": {k: (k in ("0", "2"),) for k in items}},
                  "development_matches": {"tasks": {"1": ()}, "steps": {"0": ()}},
                  "clients_matches": {"tasks": {"2": ()}, "steps": {"2": ()}}}
        stats = runner.step_changes(values, items, {"2", "3"})
        self.assertEqual(set(stats["development"]), {"gained", "lost"})
        self.assertEqual(stats["development_web"]["gained"]["wins"], 1)
        self.assertEqual(stats["development"]["lost"]["losses"], 1)
        self.assertEqual(set(stats["clients"]), {"both", "neither"})
        self.assertEqual(stats["clients_enterprise"]["both"]["tasks"], 1)
        self.assertEqual(sum(c["n"] for c in stats["overall"].values()), 4)

    def test_require_same_id_arm_model_tokens_and_prompt(self):
        row = previous()
        self.assertIs(runner.cached_request({"id1": row}, "id1", "flat", 3, "abc"), row)
        self.assertIsNone(runner.cached_request({"id1": row}, "q", "flat", 3, "abc"))
        self.assertIsNone(runner.cached_request({"id1": row}, "id1", "flat", 3, "modified"))
        for patch in ({"model": "other"}, {"served": "incorrect"}, {"arm": "tasks"},
                      {"evidence_bytes": 4}, {"usage": {"input": 0, "output": 1}}):
            with self.assertRaises(ValueError):
                runner.cached_request({"id1": {**row, **patch}}, "id1", "flat", 3, "abc")

    def test_only_new_packet_calls_provider_and_resume_is_checked(self):
        sample = previous()
        cases = [("id1", ([], 3, "abc")), ("id2", (["test"], 4, "def"))]
        with tempfile.TemporaryDirectory() as root, mock.patch.object(runner, "Go") as api, \
                mock.patch.object(runner, "cases", return_value=cases), \
                mock.patch.object(runner, "earlier_predictions", return_value={"id1": sample}):
            out = Path(root) / "trial.jsonl"
            go = api.return_value.__enter__.return_value
            go.revision = {"checked": "now"}
            go.answer.return_value = dict(response="new", usage=dict(input=2, output=3), served=ALIAS)
            runner.run("flat", None, out, 1)
            api.assert_not_called()
            runner.run("flat", None, out, None)
            runner.run("flat", None, out, None)
            go.answer.assert_called_once_with(["test"], runner.LIMIT)
            rows = runner.reader.unique_rows(out)
            self.assertEqual(rows["id1"], sample)
            self.assertEqual(rows["id2"]["response"], "new")
            out.write_text(out.read_text().replace("original", "revised"))
            with self.assertRaises(ValueError):
                runner.run("flat", None, out, None)
