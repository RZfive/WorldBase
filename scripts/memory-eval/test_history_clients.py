import json
from pathlib import Path
from contextlib import closing
import sqlite3
import tempfile
import unittest

import history_clients as bench


def fixture():
    return dict(question="Who came?", question_date="2026/04/03 (Fri) 15:00",
                haystack_session_ids=["answer_42"], answer_session_ids=["answer_42"], answer="Nobody",
                haystack_dates=["2026/03/12 (Thu) 17:10"],
                haystack_sessions=[[{"role": "user", "content": "No guests.", "has_answer": True}]])


class HistoryClients(unittest.TestCase):
    def test_present_identical_data_without_labels(self):
        row = fixture()
        chats = list(bench.records(row))
        self.assertEqual(chats, list(bench.records(dict(row, haystack_session_ids=["different"]))))
        for label in ("answer_42", "Nobody", "has_answer"):
            self.assertNotIn(label, json.dumps(chats) + bench.question(row))
        key, stamp, turns = chats[0]
        self.assertTrue(stamp.startswith("2026-03-12T17:10:00"))
        self.assertEqual(turns, [(key, "user", "No guests.", stamp)])

    def test_import_once_and_validate_catalog_after_turn(self):
        chats = list(bench.records(fixture()))
        with tempfile.TemporaryDirectory(prefix="wb-memory-") as d:
            profile = Path(d).resolve() / "Library/Application Support/WorldBase"
            profile.mkdir(parents=True)
            with closing(sqlite3.connect(profile / "app.sqlite")) as db:
                db.executescript("""
                    CREATE TABLE conversations(id,created_at,updated_at,catalog_listed,agent_id,
                                               memory_mode DEFAULT 'normal');
                    CREATE TABLE messages(id INTEGER PRIMARY KEY,conversation_id,role,content,created_at,
                                          memory_withheld DEFAULT 0);
                    """)
                with self.assertRaises(ValueError):
                    bench.seed(profile.parent, chats)
                bench.seed(profile, chats)
                bench.verify(profile, chats)
                with self.assertRaises(ValueError):
                    bench.seed(profile, chats)
                db.execute("UPDATE conversations SET catalog_listed=0")
                db.commit()
                with self.assertRaises(ValueError):
                    bench.verify(profile, chats)

    def test_no_non_history_tools(self):
        body = dict(tools=[dict(function=dict(name=n)) for n in bench.TOOLS | {"memory_delete"}],
                    messages=[dict(role="user", content="request")])
        bench.restrict(body)
        self.assertEqual([t["function"]["name"] for t in body["tools"]], sorted(bench.TOOLS))
        body["messages"].append(dict(role="assistant", tool_calls=[dict(function=dict(name="other"))]))
        with self.assertRaises(ValueError):
            bench.restrict(body)

    def test_count_only_actual_tool_result_ids(self):
        chats = list(bench.records(fixture()))
        result = lambda role: [(json.dumps([dict(role=role, content=chats[0][0])]), 5)]
        self.assertEqual(bench.seen(result("assistant"), chats), [])
        self.assertEqual(bench.seen(result("tool"), chats), [0])

    def test_compare_tool_arguments_and_results_separately_from_transport_ids(self):
        def run(call_id, args, body):
            call = dict(id=call_id, function=dict(name="search_conversations", arguments=args))
            trace = [dict(role="assistant", tool_calls=[call]),
                     dict(role="tool", content=body, tool_call_id=call_id)]
            read = bench.first_read([(json.dumps(trace), 5)])
            return dict(first_read=read, shown=[1, 2], failure=None, response="ok")
        a = run("x", '{"query":"h","limit":1}', "first")
        b = run("y", dict(limit=1, query="h"), "first")
        self.assertTrue(bench.compare(a, b)["same_query_and_result"])
        c = run("x", dict(limit=1, query="h"), "second")
        self.assertTrue(bench.compare(a, c)["same_query"])
        self.assertFalse(bench.compare(a, c)["same_query_and_result"])
        self.assertFalse(bench.compare(a, run("x", dict(query="b"), "first"))["same_query"])
        self.assertIsNone(bench.first_read([(json.dumps([dict(role="tool", content="first")]), 5)]))

    def test_exhausted_turn_is_a_failure_even_on_an_unanswerable_question(self):
        row = dict(fixture(), question_type="single-session-user")
        items = {"q":("abstain", row)}
        runs = {x + "/q": dict(response="", failure="budget") for x in bench.APPS}
        prompts, refs = bench.ballots(items, runs, ["{} {} {}"] * 5)
        self.assertFalse(prompts)
        self.assertFalse(refs)
        run = dict(first_read=None, shown=[], failure="budget", response="")
        self.assertFalse(bench.compare(run, run)["same_response"])
        self.assertFalse(bench.compare(run, run)["same_query"])

    def test_do_not_score_missing_app(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                bench.checked(Path(d) / "missing", {"q":("t", fixture())})

    def test_same_judgment_for_the_same_answer(self):
        row = dict(fixture(), question_type="single-session-user")
        items = {"q":("single-session-user", row)}
        runs = {x + "/q": dict(response="Nobody came.") for x in bench.APPS}
        prompts, refs = bench.ballots(items, runs, ["{} {} {}"] * 5)
        self.assertEqual(len(prompts), 1)
        self.assertEqual(refs["cli/q"], refs["desktop/q"])
        for marker in ("desktop", "cli", "answer_42", "No guests."):
            self.assertNotIn(marker, str(next(iter(prompts.values()))))
