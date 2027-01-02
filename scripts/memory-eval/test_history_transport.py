"""Fixed queries separate client evidence equality from model correctness."""
import json
from pathlib import Path
import tempfile
import unittest

import clients
import evidence_clients as ev
import history_transport as ht


class FixedQueries(unittest.TestCase):
    def test_queries_ignore_answer_labels_and_bound_tool_input(self):
        item = dict(question="why now?", question_date="2025/06/30 (Mon) 10:30", answer="Label")
        self.assertEqual(ht.arguments("history", item), dict(query="why now?", asOf="2025-06-30",
                                                          strategy="sessions", limit=8))
        item["question"] = "详细" * 800
        self.assertEqual(len(ht.arguments("trajectory", item)["query"]), 1000)
        self.assertEqual(ht.arguments("development", item)["strategy"], "steps")
        self.assertNotIn("Label", str(ht.arguments("trajectory", item)))

    def test_pairing_requires_same_build_protocol_and_question_arguments(self):
        items = {"key": dict(question="which one?")}
        row = dict(id="key", panel="development", sample=ht.PANELS["development"],
                   args=ht.digest(ht.arguments("development", items["key"])), build="a" * 64,
                   protocol=ht.protocol(), pair={app: dict(result="d"*64, calls=2, shown=3)
                                                 for app in ("desktop", "cli")})
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pair"
            path.write_text(json.dumps(row))
            self.assertEqual(ht.load(path, "development", items)["key"], row)
            with self.assertRaises(ValueError):
                ht.load(path, "development", items, "b"*64)
            for change in [dict(args="b"*64), dict(protocol="b"*64), dict(pair={"cli": row["pair"]["cli"]})]:
                path.write_text(json.dumps(dict(row, **change)))
                with self.assertRaises(ValueError):
                    ht.load(path, "development", items)

    def test_stub_stream_emits_one_lookup_and_stops(self):
        with ht.Echo() as e:
            e.lookup = dict(query="What changed?", strategy="steps", limit=8)
            body = dict(model=clients.MODEL, messages=[], tools=[{}], stream=True)
            first = e.chat(body)
            self.assertIn("search_conversations", first["text"])
            self.assertEqual(first["served"], "protocol-only")
            body["messages"] = [{"role":"tool"}]
            second = e.chat(body)
            self.assertNotIn("search_conversations", second["text"])
            self.assertIn("Received", second["text"])

    def test_synthetic_vector_followup_counts_tool_results_once(self):
        q = dict(role="user", content=ev.vc.SUFFIX)
        trace = clients.Trace({"checked":"test"})
        result = dict(role="tool", tool_call_id="id", content=ev.vc.MARKER)
        for messages in [[q], [q, result], [q, result]]:
            trace.append((json.dumps(messages, ensure_ascii=False), 1))
            trace.stats.append(dict(served="protocol-only", usage=dict(input=0, output=0, cached=0)))
        row = ev.collect(trace, ev.variants.UNKNOWN, ev.vc.MARKER)
        self.assertEqual((row["tool_results"], row["tools_with_cue"]), (1, 1))
        self.assertFalse(row["first_cue"] or row["correct"])
        self.assertTrue(row["unknown"])
        self.assertEqual(len(list(ev.plan())), 26)
