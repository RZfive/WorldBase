import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import latency


class LatencyTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.paths = [Path(temp.name) / f"build-{n}" for n in range(3)]
        for i, p in enumerate(self.paths):
            p.write_text(str(i))
        self.ids = [latency.sha(p) for p in self.paths]
        self.parity = dict(executable_sha256=self.ids[-1], groups={"data": {}})

    @patch.dict("os.environ", {"WORLDBASE_EVAL_MODEL_DIR": ""})
    @patch("latency.latency")
    def test_rotate_without_cherry_picking(self, timer):
        calls = []

        def sample(program, report):
            calls.append(program)
            self.assertEqual(latency.sha(program), report["executable_sha256"])
            return dict(groups={"data": {"median_ms": 20 - len(calls)}},
                        executable_sha256=latency.sha(program), inputs_sha256={}, protocol="test")

        timer.side_effect = sample
        first, series = latency.run(self.parity, self.paths)
        self.assertEqual(len(calls), 9)
        for i in range(3):
            self.assertEqual(calls[i * 3:i * 3 + 3], self.paths[i:] + self.paths[:i])
        self.assertEqual(first["groups"]["data"]["median_ms"], 17)
        self.assertEqual(series["median_ms"][self.ids[2]]["data"], 15)
        self.assertEqual(series["order"][0], self.ids)
        self.assertNotIn(str(self.paths[0]), json.dumps(series))

    @patch.dict("os.environ", {"WORLDBASE_EVAL_MODEL_DIR": ""})
    def test_incompatible_or_repeated_binary(self):
        for builds in (self.paths[::-1], self.paths[2:] * 2, self.paths[2:]):
            with self.assertRaises(ValueError):
                latency.run(self.parity, builds)

    @patch.dict("os.environ", {"WORLDBASE_EVAL_MODEL_DIR": "unexpected"})
    def test_model_environment(self):
        with self.assertRaises(ValueError):
            latency.run(self.parity, self.paths)
