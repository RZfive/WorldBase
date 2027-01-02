import json
import unittest

import directory_clients as trial
from project import Change


class DirectoryTest(unittest.TestCase):
    def cards(self):
        files = ["src/quiet/chat.cs.ts", "src/project/helper.ts"]
        return [{"id": "task-000002", "task": "update quiet chat", "choices": files,
                 "recent": [], "memory": [], "policy": []}]

    def changes(self):
        a, b = self.cards()[0]["choices"]
        return [Change("a", "", "add chat", (("A", a),), False, 0),
                Change("b", "a", "change helper", (("A", b),), False, 16 * 86400),
                Change("c", "b", "update quiet chat", (("M", a),), False, 17 * 86400)]

    def test_prior_window_excludes_expired_edits_and_current_label(self):
        cards = self.cards()
        history = self.changes()
        projected = trial.panel(cards, history)
        row = projected[cards[0]["id"]]
        self.assertEqual(len(row["past"]), 1)
        self.assertEqual(row["past"][0]["files"], row["aliases"][1:])
        for text in ["quiet", "cs.ts", "src/", "update quiet chat", "change helper"]:
            self.assertNotIn(text, str(row))
        alternate = Change("c", "b", "update quiet chat", (("M", cards[0]["choices"][1]),), False, 17 * 86400)
        self.assertEqual(projected, trial.panel(cards, history[:2] + [alternate]))
        cards[0]["choices"] = ["future.vue"]
        with self.assertRaises(ValueError):
            trial.panel(cards, history)

    def test_only_fixed_technical_tags_and_workspace_listing(self):
        for bad in ("my-filename", "file/path", "unlisted", "chat chat"):
            with self.assertRaises(ValueError):
                trial.words(bad)
        body = dict(messages=[], tools=[{"function": {"name": k}} for k in [trial.LIST, "write"]])
        trial.guard(body)
        self.assertEqual(body["tools"], [{"function": {"name": trial.LIST}}])
        body["messages"].append(dict(tool_calls=[{"function": {"name": "write"}}]))
        with self.assertRaises(ValueError):
            trial.guard(body)
        self.assertLessEqual(len(trial.compact(["长"] * 280, 100, "-").encode()), 100)

    def test_evidence_must_be_a_tool_response_with_visible_choices(self):
        labels = ["A-main.ts", "B-test.ts"]
        result = dict(entries=[dict(path=k) for k in labels], truncated=False,
                      candidate_files=[dict(path=labels[1])])

        def send(role):
            msg = dict(role=role, content=json.dumps(result))
            return trial.evidence([(json.dumps([msg]), 2)], labels)
        self.assertEqual(send("assistant"), (False, [], None))
        self.assertEqual(send("tool")[0:2], (True, [1]))
        result["tree"] = [{"file": r["path"]} for r in result.pop("entries")]
        self.assertEqual(send("tool")[0:2], (True, [1]))
        result["candidate_files"] = [dict(path="C-other.ts")]
        with self.assertRaises(ValueError):
            send("tool")
        result["truncated"] = True
        with self.assertRaises(ValueError):
            send("tool")

    def test_complete_pair_plan(self):
        ids = ["task-a", "task-b", "task-c"]
        plan = list(trial.plan(ids))
        self.assertEqual(len(plan), 12)
        self.assertEqual(set(plan), {(k, trained, a) for k in ids for trained in (False, True) for a in trial.APPS})
        self.assertNotEqual(plan[0][1], plan[4][1])
