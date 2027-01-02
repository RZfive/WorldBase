import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import trajectory_clients as exp


class TrajectoryClients(unittest.TestCase):
    def test_same_multiline_input_with_no_other_rewrites(self):
        original = "Which one? \n\n  A  or  B\t\r\n   next "
        expected = "Which one?\n\n  A  or  B\r\n   next "
        self.assertEqual(exp.trajectories.client_text(original), expected)
        self.assertEqual(exp.trajectories.client_text(expected), expected)
        self.assertEqual(exp.trajectories.retrieval_query("Which one? \n\nAction Space:\nvalues"),
                         "Which one?")

    def test_query_is_not_a_gold_label_or_environment_action(self):
        text = exp.question("Take dates into account.", dict(question="Which form?", answer="SECRET", id="row21"))
        self.assertNotIn("SECRET", text)
        self.assertNotIn("row21", text)
        self.assertIn("Which form?", text)
        self.assertIn("Do not execute", text)
        self.assertIn(r"\boxed", text)

    def test_report_check_separates_per_call_and_fixed_reader_limits(self):
        import check_reports
        report = dict(sample=exp.PILOT, build="a"*64, model="fixed", temperature=0, reader_limit=384,
                      provider=dict(verified_turns=48), raw_sha256="b"*64, protocol="c"*64,
                      tools=[])
        control = dict(model="fixed", max_tokens=1024, temperature=0)
        # Passing the limit check must reach the next (bad toolset) check.
        with self.assertRaisesRegex(ValueError, "Different V2 controls"):
            check_reports.trajectory_clients(report, set(), "fixed", control, pilot=True)
        for app, fixed in [(384, 384), (1024, 1024), (1024, 384)]:
            with self.assertRaisesRegex(ValueError, "Client trajectory trial"):
                check_reports.trajectory_clients(dict(report, reader_limit=app), set(), "fixed",
                                                dict(control, max_tokens=fixed), pilot=True)

    def test_read_pairing_is_independent_of_final_answer_scoring(self):
        rows = {}
        for client in ("desktop", "cli"):
            for key in "abcd":
                read = dict(args="query", result="docs")
                if client == "cli":
                    read = {"a": read, "b": None, "c": dict(args="other", result="docs"),
                            "d": dict(args="query", result="other")}[key]
                rows[client + "/" + key] = dict(first_read=read)
        marks = {"desktop": dict.fromkeys("abcd", True), "cli": dict(a=False, b=True, c=False, d=True)}
        self.assertEqual(exp.compare_reads(rows, "abcd", marks),
                         dict(both_read=3, same_query=2, same_result=1, diverged_after_same_result=1, both_correct=2))

    def test_build_pair_keeps_blank_and_capped_responses_in_denominator(self):
        import trajectory_change
        def arm(build, reverse):
            result = {}
            for app in exp.hx.APPS:
                for key, cap in [("a", reverse), ("b", not reverse)]:
                    result[app+"/"+key] = dict(build=build, protocol="fixed", cap=cap,
                        visible=not cap, response="" if cap else "valid", requests=12 if cap else 3,
                        modes=["steps"] if reverse else ["relevant"], provider=dict(
                            model=exp.clients.MODEL, served=[exp.clients.MODEL], checked="now",
                            tokens=dict(input=10, output=5, cached=1)))
            return result
        a, b = arm("old", False), arm("new", True)
        groups = trajectory_change.compare(a, b, {"a": {}, "b": {}}, lambda _, text: text == "valid")
        for record in groups.values():
            self.assertEqual(record["change"]["losses"], 1)
            self.assertEqual(record["recovered_from_cap"], 1)
            self.assertEqual(record["lost_to_cap"], 1)
            self.assertEqual(record["after"]["calls"], 15)
            self.assertEqual(record["after"]["steps"], 2)
        with self.assertRaises(ValueError):
            trajectory_change.compare(a, a, {"a": {}}, lambda *_: True)

    def test_same_tasks_omit_original_ids_and_adapter_queries(self):
        with tempfile.TemporaryDirectory() as home:
            f = Path(home) / "tasks.jsonl"
            rows = []
            for i in range(100):
                rows.extend((dict(session=f"secret{i}"), dict(message=0, role="user", text="Find route"),
                             dict(message=1, role="assistant", text="Recorded action")))
            rows.append(dict(id="q", query="Question to withhold"))
            f.write_text("".join(json.dumps(r)+"\n" for r in rows))
            with patch.object(exp.trajectories, "prepared", return_value=(f, exp.sha(f))):
                records = exp.records("web")
                self.assertNotIn("secret", str(records))
                self.assertNotIn("Question to withhold", str(records))
                self.assertEqual(100, len({r[0] for r in records}))
                self.assertEqual("", records[-1][1])
                self.assertEqual("Recorded action", records[-1][2][1][2])
                f.write_text("altered")
                with self.assertRaises(ValueError):
                    exp.records("web")
