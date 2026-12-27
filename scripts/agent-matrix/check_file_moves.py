"""Post-run diagnosis only. Uses saved unsuccessful submissions without re-querying a model."""
import csv
from hashlib import sha256
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from file_tasks import load, names, grade
from file_sandbox import judge

CLIENTS = ["worldbase", "pi", "opencode", "zcode", "codex", "gemini", "kilo", "qwen", "kimi"]
MOCK = "test_move_specified_extension_files"
ACTUAL = """
import unittest
from pathlib import Path

class TestCases(unittest.TestCase):
    def test_move_and_repeat(self):
        left, right = Path.cwd() / 'left', Path.cwd() / 'right'
        left.mkdir()
        right.mkdir()
        for name, value in [('stay.csv', b'local'), ('ready.csv', b'new'), ('ignore.txt', b'other')]:
            (left / name).write_bytes(value)
        (right / 'stay.csv').write_bytes(b'preserved')
        move = lambda: task_func(str(left), str(right), 'csv')
        self.assertEqual(move(), [str(right / 'ready.csv')])
        self.assertEqual(move(), [])
        self.assertEqual({p.name: p.read_bytes() for p in left.iterdir()},
                         {'stay.csv': b'local', 'ignore.txt': b'other'})
        self.assertEqual({p.name: p.read_bytes() for p in right.iterdir()},
                         {'ready.csv': b'new', 'stay.csv': b'preserved'})
"""


def observe(task, program):
    checks = names(task)
    assert len(checks) == 5 and MOCK in checks

    def subset(active):
        # Subsets are diagnostic; always grade all original tests as well.
        omit = "".join("\ndelattr(TestCases, %r)\n" % case for case in checks if case not in active)
        return int(judge(task["test"] + omit, active, program) == 0)

    return [
        int(grade(task, program) == 0),
        subset([MOCK]),
        subset([case for case in checks if case != MOCK]),
        int(judge(ACTUAL, ["test_move_and_repeat"], program) == 0),
    ]


def main(folder):
    data = Path(__file__).resolve().parents[2] / ".tmp/agent-matrix"
    task = load(data)["bcb-454"]
    out = csv.writer(sys.stdout, lineterminator="\n")
    out.writerow(["agent", "sha256", "all_five", "mocked_move", "remaining_four", "local_move_repeat"])
    for client in ["reference", *CLIENTS]:
        if client == "reference":
            code = task["complete_prompt"] + task["canonical_solution"]
        else:
            path = folder / ("bcb-454." + client + ".txt")
            assert path.is_file() and not path.is_symlink() and path.stat().st_size <= 65536
            code = path.read_bytes().decode()
        result = observe(task, code)
        assert result[0] == int(client == "reference"), "Unexpected baseline; do not substitute scores"
        out.writerow([client, sha256(code.encode()).hexdigest(), *result])
        sys.stdout.flush()


if __name__ == "__main__":
    main(Path(sys.argv[1]))
