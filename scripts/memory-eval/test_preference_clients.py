import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import preference_clients as pc


class PreferenceClients(unittest.TestCase):
    def test_options_cannot_be_counted_as_exposure(self):
        text = "I keep my peanut snacks at home."
        cue = {pc.clients.normalize(text)}
        for role in ("user", "assistant", "tool", "system", "developer"):
            wire = json.dumps([dict(role=role, content=text)])
            self.assertEqual(pc.exposed(wire, cue), role not in ("user", "assistant"))

    def test_non_answers_do_not_count_and_empty_cannot_receive_a_write(self):
        turns = dict(provider={}, cap=False, requests=1, visible=True)
        items = {"0": ("a statement", "a question", "A")}
        rows = {}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "turns.jsonl"
            for arm, (writer, _) in pc.ARMS.items():
                i = arm + "/0"
                rows[i] = dict(id=i, protocol=pc.sha(Path(pc.__file__)), build="binary",
                               write=turns if writer else None, read=turns,
                               choice="A" if arm == "DC" else None, saved=bool(writer),
                               initial=False, any=False)
            path.write_text("".join(json.dumps(r) + "\n" for r in rows.values()))
            checked = pc.checked(path, items)
            with patch.object(pc.clients, "provider_totals", return_value={}):
                stats = pc.score(checked, items, path)
            self.assertEqual(stats["arms"]["CD"]["invalid"], 1)
            self.assertEqual(stats["cli"]["wins"], 1)
            self.assertEqual(stats["desktop"]["ties"], 1)
            rows["emptyC/0"]["write"] = turns
            path.write_text("".join(json.dumps(r) + "\n" for r in rows.values()))
            with self.assertRaises(ValueError):
                pc.checked(path, items)
