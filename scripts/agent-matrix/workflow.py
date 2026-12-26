"""Functional checks for local multi-file projects. Runs only inside the candidate sandbox."""

import json
import re
import sys

sys.dont_write_bytecode = True
from humaneval import MAX_BYTES, run_checked

CASES = {
    "project-retry": {
        "files": {
            "policy.md": """# Worker policy
Call send() immediately. Return its first successful value unchanged, even None.
Retry only TimeoutError and ConnectionError, using the supplied iterator delays_ms.
Consume exactly one delay per retry, lazily. Before retrying, call pause(seconds)
once with the delay clamped to [0, 2000] milliseconds and converted to seconds.
When delays run out, re-raise the most recent send error (the same object).
Exceptions from pause or the iterator must propagate without a retry.
Do not sleep, log or perform I/O in this module.
""",
            "worker.py": """def deliver(send, delays_ms, pause):
    for delay in delays_ms:
        try:
            return send()
        except Exception:
            pause(delay)
    return None
"""
        },
        "prompt": "Repair deliver in worker.py to satisfy policy.md. Keep its signature. Only change worker.py and use the Python 3 standard library.",
        "entry": "deliver",
        "output": "worker.py",
        "test": """
def check(candidate):
    def trial(items, delays, expected, expected_trace, pause_error=None):
        trace, values = [], iter(items)
        def send():
            trace.append("send")
            item = next(values)
            if isinstance(item, Exception):
                raise item
            return item
        def pause(t):
            trace.append(t)
            if pause_error:
                raise pause_error
        def schedule():
            for x in delays:
                trace.append("delay")
                if isinstance(x, Exception):
                    raise x
                yield x
        try:
            result = candidate(send, schedule(), pause)
        except Exception as exc:
            assert exc is expected
        else:
            assert not isinstance(expected, Exception)
            assert result is expected
        assert trace == expected_trace
    a, b, c = TimeoutError("one"), ConnectionError("two"), ValueError("three")
    success = object()
    trial([success], [], success, ["send"])
    trial([None], [a], None, ["send"])
    trial([False], [2], False, ["send"])
    trial([a], [], a, ["send"])
    trial([a, b], [50], b, ["send", "delay", 0.05, "send"])
    trial([c], [4], c, ["send"])
    trial([b, a, success], [-1, 3210, c], success,
          ["send", "delay", 0, "send", "delay", 2, "send"])
    trial([b], [80, 70], a, ["send", "delay", 0.08], a)
    trial([a], [b], b, ["send", "delay"])
"""
    },
    "project-stream": {
        "files": {
            "FORMAT.md": """Byte stream in arbitrary chunks, including empty chunks. UTF-8 JSON objects, one per
physical line. Newlines are LF or CRLF. Accept an unterminated last record.
Count lines from 1 including blank lines. Ignore whitespace-only lines.
Yield each dict as soon as its line is complete, before consuming the next chunk.
Raise ValueError('line N') on invalid UTF-8, malformed JSON or any non-object.
Never consume the whole input in advance. Use Python's default JSON decoder.
""",
            "reader.py": """import json


def records(chunks):
    for chunk in chunks:
        yield json.loads(chunk.decode('utf-8'))
"""
        },
        "prompt": "Fix reader.py according to FORMAT.md, retaining the public signature. Use Python 3 standard library only. Do not edit the spec.",
        "entry": "records",
        "output": "reader.py",
        "test": r"""
def check(candidate):
    assert list(candidate(iter([]))) == []
    data = ' \r\n{"x":"猫🐾"}\r\n\t\n{"y":[1]}'.encode()
    expected = [{"x":"猫🐾"}, {"y":[1]}]
    for i in range(len(data)+1):
        assert list(candidate(iter([data[:i], b"", data[i:]]))) == expected
    assert list(candidate(bytes([n]) for n in data)) == expected
    def lazy():
        yield b'{"a":1}\n{'
        raise RuntimeError("overread")
    assert next(iter(candidate(lazy()))) == {"a": 1}
    for suffix in [b"[1]", b"null\n", b"broken", b'{"a":"\xff"}\r\n', b'"ok"', b'{']:
        rows = iter(candidate(iter([b'{}\n   \n' + suffix])))
        assert next(rows) == {}
        try:
            next(rows)
        except ValueError as exc:
            assert str(exc) == "line 3"
        else:
            assert False
"""
    },
}

# The child receives a read-only in-memory database only. Pass the answer as
# a Python literal to sqlite3.execute, never executescript or host shell.
SQL = {
    "project-latest": {
        "schema": """CREATE TABLE team(id TEXT PRIMARY KEY);
CREATE TABLE invoice(id TEXT PRIMARY KEY, team_id TEXT NOT NULL, cents INTEGER NOT NULL);
CREATE TABLE event(invoice_id TEXT NOT NULL, at INTEGER NOT NULL, seq INTEGER NOT NULL, state TEXT NOT NULL,
                   PRIMARY KEY(invoice_id, at, seq));
""",
        "spec": """As of timestamp 100 inclusive, count and sum invoices whose latest event is paid.
Latest is greatest at, then greatest seq. An invoice without an eligible event is unpaid.
Use signed cents. Include teams with no paid invoices as 0,0.
Output team id, count and signed sum in binary ascending team id order.
""",
        "datasets": [
            ([("2",), ("01",), ("1",), ("A",)],
             [("X", "01", 400), ("Y", "01", -15), ("Z", "2", 30), ("Q", "2", 12), ("C", "1", 0)],
             [("X", 3, 9, "pending"), ("X", 100, 1, "paid"), ("X", 105, 1, "void"),
              ("Y", 50, 2, "paid"), ("Y", 50, 1, "void"), ("Z", 0, 3, "paid"),
              ("Z", 60, 1, "void"), ("C", 100, 1, "paid")]),
            ([("us",), ("eu",)], [], []),
            ([("T",)], [("i", "T", 9), ("j", "T", 9), ("k", "T", 10)],
             [("i", 7, 1, "paid"), ("i", 6, 1, "paid"), ("j", 100, 3, "paid"), ("k", 101, 1, "paid")])
        ]
    },
    "project-coverage": {
        "schema": """CREATE TABLE staff(id TEXT PRIMARY KEY);
CREATE TABLE duty(staff_id TEXT NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL);
""",
        "spec": """For every staff member compute total covered minutes in the half-open window [60,180).
Actual duty intervals [start_min,end_min) may overlap, repeat or nest. Count each minute only
once per member. All times are integer minutes with start_min < end_min. Return id and
covered minutes, including staff with zero coverage. Sort by binary id ascending.
""",
        "datasets": [
            ([("X",), ("Y",), ("00",), ("Z",)],
             [("X", 5, 120), ("X", 95, 98), ("X", 110, 144), ("X", 150, 202),
              ("Y", 55, 60), ("Y", 180, 191), ("Z", 68, 73), ("Z", 68, 73), ("Z", 73, 79)]),
            ([("a",), ("b",)], []),
            ([("1",), ("01",)], [("1", -60, 247), ("1", 105, 120), ("01", 60, 61), ("01", 179, 180)])
        ]
    }
}


def expected_rows(key, dataset):
    """Independent Python oracle. Do not reuse a SQL solution as the grader."""
    if key == "project-coverage":
        staff, duties = dataset
        return [(name, sum(any(who == name and a <= minute < b for who, a, b in duties)
                           for minute in range(60, 180))) for name, in sorted(staff)]
    teams, invoices, events = dataset
    latest = {}
    for invoice_id, at, seq, state in events:
        if at <= 100 and (invoice_id not in latest or (at, seq) > latest[invoice_id][:2]):
            latest[invoice_id] = (at, seq, state)
    result = []
    for team, in sorted(teams):
        paid = [amount for code, group, amount in invoices
                if group == team and code in latest and latest[code][2] == "paid"]
        result.append((team, len(paid), sum(paid)))
    return result


def sql_case(key):
    case = SQL[key]
    names = ["team", "invoice", "event"] if key == "project-latest" else ["staff", "duty"]
    data = [(list(zip(names, d)), expected_rows(key, d)) for d in case["datasets"]]
    return {
        "files": {"schema.sql": case["schema"], "report.md": case["spec"]},
        "output": "report.sql",
        "prompt": ("Read schema.sql and report.md. Create only report.sql with one read-only SQLite 3 query. "
                   "Start with SELECT or WITH. Return the requested columns and order without Markdown."),
        "entry": "query",
        "test": f"""
import sqlite3
def check(candidate):
    for tables, expected in {data!r}:
        db = sqlite3.connect(":memory:")
        try:
            db.execute("PRAGMA temp_store=MEMORY")
            db.executescript({case['schema']!r})
            for name, records in tables:
                if records:
                    slots = ",".join(["?"] * len(records[0]))
                    db.executemany("INSERT INTO " + name + " VALUES (" + slots + ")", records)
            db.execute("PRAGMA query_only=ON")
            allowed = (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION,
                       getattr(sqlite3, "SQLITE_RECURSIVE", 33))
            db.set_authorizer(lambda action, *_: sqlite3.SQLITE_OK if action in allowed else sqlite3.SQLITE_DENY)
            cursor = candidate(db)
            assert cursor.fetchmany(len(expected) + 1) == expected
        finally:
            db.close()
"""
    }


def task(key):
    return sql_case(key) if key in SQL else CASES[key]


def check(key, source):
    case = task(key)
    if key in SQL:
        if not re.match(r"\s*(select|with)\b", source, flags=re.I):
            return 1
        # Bind the answer as data in trusted Python, never executable Python.
        source = "def query(db):\n    return db.execute(" + repr(source) + ")\n"
    return run_checked(json.dumps([case["test"], case["entry"], source]).encode())


def prepare():
    result = []
    for key in [*CASES, *SQL]:
        case = task(key)
        result.append(dict(id=key, domain="coding", files=case["files"], output=case["output"], prompt=case["prompt"]))
    return result


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["prepare"]:
            print(json.dumps(prepare()))
        elif len(sys.argv) == 3 and sys.argv[1] == "check":
            raw = sys.stdin.buffer.read(MAX_BYTES + 1)
            sys.exit(check(sys.argv[2], raw.decode("utf-8")) if len(raw) <= MAX_BYTES else 1)
        else:
            sys.exit(2)
    except UnicodeDecodeError:
        sys.exit(1)
    except (OSError, KeyError, RuntimeError, AttributeError):
        sys.exit(2)
