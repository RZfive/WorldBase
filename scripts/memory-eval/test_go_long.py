import copy
import json
from pathlib import Path
from unittest.mock import patch
import tempfile
import unittest

import go_long as run
from go_requests import verified
from opencode_go import ALIAS, MODEL


def question():
    return dict(id="internal_abs", date="2025-07-03", type="knowledge-update",
                question="When did we move?", answer="private gold")


def hit():
    return dict(conversationId="session", messageId=3, role="assistant", messageDate="2025-07-02",
                snippet="After the launch.", context=[
                    dict(messageId=2, role="user", provenance="supplied_text", messageDate="2025-07-01",
                         snippet="A story"), dict(messageId=4, role="assistant", messageDate="2025-07-02",
                                                  partial=True, snippet="Check the date")])


class OfflineTests(unittest.TestCase):
    def test_readers_do_not_receive_hidden_labels(self):
        case = question()
        prompt = json.dumps(run.answer_prompt(case, "example"))
        self.assertIn(case["date"], prompt)
        for field in ("id", "answer", "type"):
            self.assertNotIn(case[field], prompt)

    def test_rubric_selected_only_for_judgment(self):
        q = question()
        rules = [f"rule{i} {{}} {{}} {{}}" for i in range(5)]
        result = run.judge_prompt(rules, q, q["answer"], "answer")
        self.assertEqual(result, [{"role": "user", "content": "rule4 When did we move? private gold answer"}])
        q["id"] = "known"
        self.assertTrue(run.judge_prompt(rules, q, "day", "today")[0]["content"].startswith("rule2 "))

    def test_excerpt_keeps_original_sources_within_each_exchange(self):
        entry = hit()
        text = run.excerpt([entry, copy.deepcopy(entry)])
        self.assertEqual(text.count("After the launch"), 1)
        self.assertLess(text.index("A story"), text.index("After the launch"))
        self.assertLess(text.index("After the launch"), text.index("Check"))
        self.assertIn("assistant partial", text)
        self.assertIn("user supplied text", text)
        self.assertNotIn("session", text)
        self.assertEqual(run.excerpt([{**entry, "snippet": "大" * (run.PAGE_LIMIT // 3)}]), "")
        with self.assertRaises(ValueError):
            run.excerpt([entry] * 9)

    def test_do_not_reuse_a_different_question_prompt_or_stage(self):
        q = question()
        a = run.answer_prompt(q, "first")
        b = run.answer_prompt(q, "second")
        self.assertEqual(4, len({run.fingerprint("a", "answer", a), run.fingerprint("b", "answer", a),
                                 run.fingerprint("a", "judge", a), run.fingerprint("a", "answer", b)}))

    def test_reject_wrong_version_token_budget_and_incomplete_ballots(self):
        row = dict(id="a", model=MODEL, served=ALIAS, checked="check", response="yes", stage="judge",
                   finish="stop", usage=dict(input=30, output=1))
        self.assertIs(row, verified(row, "judge", "a"))
        for bad in (dict(stage="answer"), dict(usage=dict(input=30, output=11)), dict(served="mock")):
            with self.assertRaises(ValueError):
                verified({**row, **bad}, "judge", "a")
        with tempfile.TemporaryDirectory() as dirname:
            file = Path(dirname) / "ballots.jsonl"
            file.write_text(json.dumps(row) + "\n")
            with self.assertRaises(ValueError):
                run.load(file, "judge", {"a": [], "b": []})
            with self.assertRaises(ValueError):
                run.templates(file)
            with self.assertRaises(ValueError):
                run.prepare({"current": file})

    def test_selection_cannot_change_content_or_exceed_the_reader_budget(self):
        q = question()
        hits = [dict(hit(), conversationId=str(i)) for i in range(20)]
        pages = {q["id"]: dict(q, hits=hits)}
        with patch("go_session.prepare", return_value=(pages, {}, {q["id"]: "a"})), \
                patch("go_long.load", return_value={"a": dict(finish="stop", response="19,1")}):
            variants = run.review_pages(["candidate", "choice"])
        self.assertEqual(variants["sessions"][q["id"]]["hits"], hits[:8])
        chosen = variants["reviewed"][q["id"]]["hits"]
        self.assertEqual(chosen, [hits[18], *hits[:7]])
        self.assertNotIn("private gold", str(run.answer_prompt(q, run.excerpt(chosen))))

    def test_support_checks_anchor_identity_and_reads_reallocated_excerpts(self):
        import go_session
        q = question()
        hits = [dict(hit(), conversationId=str(i), messageId=1+i) for i in range(9)]
        pages = {q["id"]: dict(q, hits=hits)}
        revised = {q["id"]: dict(q, hits=[dict(h, snippet="expanded") for h in reversed(hits)])}
        with patch("go_session.prepare", return_value=(pages, {}, {q["id"]: "a"})), \
                patch("go_long.sha", return_value=go_session.SUPPORTED), \
                patch("go_long.load", return_value={"a": dict(finish="stop", response="1")}), \
                patch("go_long.answerability.read", return_value=revised):
            variants = run.review_pages(["candidate", "choice"], "local")
            page = variants["supported"][q["id"]]["hits"]
            self.assertEqual(len(page), 8)
            self.assertEqual(page[0]["snippet"], "expanded")
            self.assertEqual(page[0]["conversationId"], "8")
            self.assertEqual(variants["sessions"][q["id"]]["hits"], hits[:8])
            revised[q["id"]]["hits"][-1]["messageId"] = 77
            with self.assertRaises(ValueError):
                run.review_pages(["candidate", "choice"], "local")

    def test_automatic_does_not_consult_labels_or_pick_answers(self):
        base = {"a": dict(question(), hits=[]), "b": dict(question(), hits=[])}
        direct = {k: dict(r, defaultMode=m, hits=[hit()]) for k, r, m in
                  (("a", base["a"], "relevant"), ("b", base["b"], "sessions"))}
        with patch("go_long.sha", return_value=run.SESSION_PAGE), \
                patch("go_long.answerability.read", return_value=direct):
            result = run.routed_pages("fixture", base)
            self.assertIs(result["automatic"]["a"], base["a"])
            self.assertIs(result["automatic"]["b"], direct["b"])
            direct["a"]["hits"].append(hit())
            with self.assertRaises(ValueError):
                run.routed_pages("fixture", base)
            direct["a"].update(defaultMode="gold", hits=[])
            with self.assertRaises(ValueError):
                run.routed_pages("fixture", base)

    def test_expansion_cannot_substitute_or_reroute_conversations(self):
        prior = {"a": dict(question(), defaultMode="sessions", hits=[hit()]),
                 "b": dict(question(), defaultMode="relevant", hits=[])}
        current = copy.deepcopy(prior)
        wider = copy.deepcopy(prior)
        wider["a"]["hits"][0]["context"] = []
        with patch("go_long.sha", return_value=run.EXPANDED), \
                patch("go_long.answerability.read", return_value=wider):
            pages = run.expanded_pages("new", current, prior)
            self.assertEqual(pages["expanded"], wider)
            self.assertIs(pages["deployed"]["a"], wider["a"])
            self.assertIs(pages["deployed"]["b"], current["b"])
            wider["b"]["defaultMode"] = "sessions"
            with self.assertRaises(ValueError):
                run.expanded_pages("new", current, prior)
            wider["b"]["defaultMode"] = "relevant"
            wider["a"]["hits"][0]["conversationId"] = "different"
            with self.assertRaises(ValueError):
                run.expanded_pages("new", current, prior)
        with patch("go_long.sha", return_value=run.SESSION_PAGE), self.assertRaises(ValueError):
            run.expanded_pages("control", current, prior)

    def test_link_coverage_changes_to_the_same_answered_questions(self):
        from excerpt_audit import coverage
        rows = lambda pairs: {i: {"all_ids": found, "correct": yes}
                              for i, (found, yes) in enumerate(pairs)}
        a = rows([(0, 1), (1, 0), (1, 1), (0, 0), (1, 1)])
        b = rows([(1, 0), (1, 1), (0, 1), (0, 0), (1, 1)])
        report = coverage(a, b, a.keys(), "all_ids")
        self.assertEqual(report["gained"]["losses"], 1)
        self.assertEqual(report["lost"]["after"], 1)
        self.assertEqual(report["both"], dict(n=2, before=1, after=2, wins=1, losses=0))
        self.assertEqual(report["neither"]["n"], 1)

    def test_audit_counts_actual_reader_text_and_checks_identities(self):
        from excerpt_audit import measure
        message = dict(hit(), messageId=1, conversationId="0", context=[], snippet="May.")
        source = dict(haystack_session_ids=["chat"], answer_session_ids=["chat"], haystack_sessions=[
            [dict(role="assistant", content="In May.", has_answer=True)]])
        got = measure(source, [message], run.excerpt)
        self.assertEqual((got["all_sessions"], got["all_ids"], got["all_text"]), (1, 1, 0))
        message["snippet"] = "In May."
        self.assertEqual(measure(source, [message] * 2, run.excerpt)["all_text"], 1)
        message["snippet"] = "大" * run.PAGE_LIMIT
        short = measure(source, [message], run.excerpt)
        self.assertEqual((short["all_sessions"], short["found"], short["messages"]), (0, 0, 0))
        with self.assertRaises(ValueError):
            measure(source, [dict(message, snippet="In May.", role="user")], run.excerpt)

    def test_different_budgets_can_change_centers_but_not_ranked_conversations(self):
        a = {"a": {"hits": [dict(hit(), conversationId=str(i)) for i in range(20)]}}
        b = {"a": {"hits": copy.deepcopy(a["a"]["hits"][:8])}}
        b["a"]["hits"][0].update(messageId=4, context=[])
        change = run.compare_windows(a, b)
        self.assertEqual(change, {"same_ranked_conversations": 1, "changed_centers": 1,
                                  "context_before": 16, "context_after": 14})
        b["a"]["hits"].reverse()
        with self.assertRaises(ValueError):
            run.compare_windows(a, b)

    def test_scores_use_question_pairs_not_request_count(self):
        q = question()
        queries = {q["id"]: q, "regular": {**q, "id": "regular"}}
        arms = ["none", "current"]
        keys = {(k, m): m for k in queries for m in arms}
        responses = {m: {"response": m, "finish": "stop"} for m in arms}
        votes = {"none": {"response": "No"}, "current": {"response": "yes."}}
        result = run.score(queries, {"current": Path("fake")}, keys, dict.fromkeys(keys, 0), responses,
                           keys, votes)["scores"]
        self.assertEqual(result["unanswerable"]["current"]["correct"], 1)
        self.assertEqual(result["overall"]["current_vs"]["none"]["wins"], 2)
        self.assertEqual(result["knowledge-update"]["current"]["non_binary_votes"], 0)
