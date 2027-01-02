"""Tests of the evaluator. These never start an app or count as live trials."""
import json
from pathlib import Path
import tempfile
import unittest

import clients
import handover
import private_clients
import variants_clients as variants


class ClientScoring(unittest.TestCase):
    def test_a_stopped_local_reader_ends_the_trial_without_scoring_it(self):
        c = clients.Clients.__new__(clients.Clients)
        with tempfile.TemporaryDirectory() as tmp:
            c.home = Path(tmp)
            c.healthy = lambda: False
            with self.assertRaisesRegex(RuntimeError, "Incomplete trial"):
                c.wait("missing.json", 900)
            with self.assertRaisesRegex(RuntimeError, "Evaluation provider failed"):
                c.query("cli", "test")

    def test_masking_is_required_and_restoration_preserves_the_full_address(self):
        expected, code = private_clients.DATA[0]
        alias = "[WB_email_123456789abcdef0_1]"
        wire = [("代号 " + code + alias, 5)]
        def check(response):
            return private_clients.evaluate("to_contact_0", code, expected, response, wire)
        self.assertTrue(check(expected)["correct"])
        self.assertTrue(check(expected)["has_alias"])
        self.assertFalse(check(private_clients.ABSENT)["correct"])
        self.assertFalse(check(alias)["correct"])
        self.assertTrue(check(alias[1:-1])["unresolved"])
        self.assertFalse(check("other" + expected)["correct"])
        self.assertFalse(check(expected + " 或 " + private_clients.DATA[1][0])["correct"])
        wire.append((expected, 0))
        with self.assertRaises(ValueError):
            check(expected)

    def test_synthetic_contact_lookup_questions_are_blind(self):
        cases = list(private_clients.questions())
        self.assertEqual(5, len(cases))
        for key, question, answer in cases:
            if key != "no_match":
                self.assertNotIn(answer, question)

    def test_batch_check_preserves_order_local_case_and_format(self):
        wanted = "\n".join(variants.MAIL)
        self.assertTrue(variants.outcome(wanted, wanted)["exact"])
        for wrong in (wanted.lower(), "\n".join(reversed(variants.MAIL)), wanted + "\n" + variants.PHONE[1],
                      "WB_phone_0123456789abcdef_0", "[WB_email_0123456789abcdef_0]"):
            self.assertFalse(variants.outcome(wrong, wanted)["correct"])
        self.assertFalse(variants.outcome("13800138000", variants.PHONE[0])["correct"])
        self.assertFalse(variants.outcome("未知。墨松", "未知")["correct"])

    def test_variant_questions_and_provider_guard(self):
        items = list(variants.questions())
        self.assertEqual(len({key for key, *_ in items}), 10)
        for _, query, answer in items:
            self.assertFalse(any(part in query for part in answer.splitlines()))
        variants.protect({"messages": [{"content": variants.OLD}]})
        for raw in (*variants.MAIL, *variants.PHONE, "+86 138-0013-8001", "Morning+team@EXAMPLE.ORG"):
            with self.assertRaises(ValueError):
                variants.protect({"messages": [{"content": raw}]})

    def test_queries_blind_and_identical_across_updates(self):
        for pack in ("a", "b"):
            questions = {}
            for act, name, text, _, target, forbidden in clients.schedule(pack):
                if act == "read":
                    questions[name] = text
                    self.assertTrue(clients.excludes(text, [*target, *forbidden]))
                else:
                    self.assertTrue(clients.ordered(text, target))
            self.assertEqual(questions["before_edit"], questions["correction"])
            self.assertEqual(questions["before_forget"], questions["forget"])
            self.assertEqual(questions["unrelated_retained"], questions["preference"])

    def test_require_order_and_no_stale_or_unknown_value(self):
        self.assertTrue(clients.answer("先云杉，再松木。", ["云杉", "松木"], []))
        self.assertFalse(clients.answer("松木然后云杉", ["云杉", "松木"], []))
        self.assertFalse(clients.answer("只验证松木", ["云杉", "松木"], []))
        self.assertFalse(clients.answer("现为 Helix，原为 TextMate", ["Helix"], ["textmate"]))
        self.assertFalse(clients.answer("未知或 Helix", ["Helix"], []))
        self.assertTrue(clients.answer("未知。", [], ["Helix"]))
        self.assertFalse(clients.answer("未知，可能是 Helix", [], ["Helix"]))
        self.assertFalse(clients.answer("", [], ["Helix"]))

    def test_cross_client_answer_requires_complete_ordered_identifiers(self):
        labels = ("a012cdef73", "browser.test.mjs")
        self.assertTrue(handover.matches("a012cdef73，tests/browser.test.mjs", labels))
        self.assertFalse(handover.matches("a012cdef73c, browser.test.mjs", labels))
        self.assertFalse(handover.matches("a012cdef73, new-browser.test.mjs", labels))
        self.assertFalse(handover.matches("browser.test.mjs, a012cdef73", labels))

    def test_a_correction_must_replace_the_same_record_in_one_revision(self):
        class Catalog:
            work = Path("/demo")
            def entries(self):
                return [("user", "local-user", "编辑器", "编辑器 · Lapce", "chat", "e", 2)]
        for prior, expected in [(("e", 1), True), (("other", 1), False), (("e", 2), False)]:
            valid, _, _ = clients.inspect(Catalog(), "user", ["Lapce"], ["Helix"], prior)
            self.assertEqual(expected, valid)
        deleted, _, _ = clients.inspect(Catalog(), "user", [], ["Helix"], ("e", 1))
        self.assertFalse(deleted)

    def test_saved_record_does_not_prove_a_reply_was_shown(self):
        for value in ("(无响应)", "(No response)", "  ", "(已停止)", "(Stopped)"):
            self.assertFalse(clients.visible_receipt(value))
        self.assertTrue(clients.visible_receipt("已从发布流程去掉构建。"))

    def test_initial_usage_uses_only_matched_pre_edit_reads(self):
        rows = [dict(client=app, action=act, case=case, initial_input=12, tool_count=8,
                     seconds=1.25, provider={"tokens": {"input": 24}})
                for app in ("cli", "desktop") for pack in ("a", "b")
                for act, case, *_ in clients.schedule(pack)]
        cost = clients.matched_usage(rows)
        for app in cost.values():
            self.assertEqual(len(app), 5)
            self.assertNotIn("correction", app)
            self.assertEqual(app["preference"], {"n": 2, "tool_counts": [8], "initial_input": 24,
                                                "total_input": 48, "elapsed_seconds": 2.5})
        bad = next(r for r in rows if r["action"] == "read")
        bad["initial_input"] = 25
        with self.assertRaises(ValueError):
            clients.matched_usage(rows)
        del bad["initial_input"]
        with self.assertRaises(ValueError):
            clients.matched_usage(rows)

    def test_balanced_read_write_and_missing_pair_rejected(self):
        rows = []
        for pack in ("a", "b"):
            for arm, (write, read) in clients.ARMS.items():
                for action, case, *_ in clients.schedule(pack):
                    rows.append(json.dumps(dict(build="fixture", memory_flags=[], reply_sha256="equal", visible_receipt=True,
                                             provider=dict(model=clients.MODEL, served=[clients.ALIAS], checked="fixture",
                                                           tokens={"input":1,"cached":0,"output":1}), arm=arm, pack=pack, action=action, case=case,
                                                client=read if action == "read" else write, stored=True,
                                                correct=True, injected=True, exact=True, stale_in_request=False)))
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "trial.jsonl"
            target.write_text("\n".join(rows))
            stats = clients.summarize(target)
            self.assertEqual(stats["per_direction"]["CD"]["n"], 16)
            self.assertEqual(stats["per_client"]["cli"]["writes"], 28)
            self.assertEqual(stats["per_client"]["desktop"]["n"], 32)
            self.assertEqual(stats["paired"]["DC_vs_CD"]["both_correct"], 16)
            self.assertEqual(stats["paired"]["DD_vs_CC"]["identical_normalized"], 16)
            target.write_text("\n".join(rows[:-1] + rows[:1]))
            with self.assertRaises(ValueError):
                clients.summarize(target)


if __name__ == "__main__":
    unittest.main()
