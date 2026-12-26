"""Paired local diagnostic controls. Keep these out of the published 26."""

import json
import sys

sys.dont_write_bytecode = True
from humaneval import MAX_BYTES, prepare, run_checked

PATTERN = "A ticket has exactly two uppercase ASCII letters, a dash, then four ASCII digits."
SPEC = {
    "probe-ticket": ("valid_ticket", "Return a bool indicating whether the whole value is a ticket. No trimming.", False),
    "probe-search": ("has_ticket", "Return a bool indicating whether a ticket occurs anywhere in this message, even inside a larger token.", True),
}


def cases():
    result = {
        name: {
            "entry_point": entry,
            "prompt": f'def {entry}(text: str) -> bool:\n    """{PATTERN} {description}"""\n    pass\n',
            "test": f"""
def check(candidate):
    for text in ["AX-0234", "AA-0000", "ZZ-9999"]:
        assert candidate(text) is True
    for text in ["", "Ax-1234", "AX.1234", "AX-123", "１２-1234", "AX-１２３４", "AΩ-2846"]:
        assert candidate(text) is False
    for text in ["Talk to AB-1240.", "xQY-3321", "AA-0001\\n", "BB-00000", "AB-1234CD-5678"]:
        assert candidate(text) is {embedded}
""",
        }
        for name, (entry, description, embedded) in SPEC.items()
    }
    for name, entry, desc, key, reverse in [
        ("probe-nearest", "nearest",
         "Stable ascending sort by distance from 3. Example: nearest([8, 1, 5, -2]) == [1, 5, 8, -2].",
         "abs(x - 3)", False),
        ("probe-magnitude", "by_magnitude",
         "Stable descending sort by magnitude. Example: by_magnitude([-3, 4, -4, 2]) == [4, -4, -3, 2].",
         "abs(x)", True),
    ]:
        result[name] = {
            "entry_point": entry,
            "prompt": f'def {entry}(values):\n    """{desc} Return a new list. Leave the original unchanged."""\n    pass\n',
            "test": f"""
def check(candidate):
    for source in [[], [0], [8, 1, 5, -2], [-3, 4, -4, 2], [6, 0, -3, 9, 6], [-7, 7, 0, 3, 2, 3, 0]]:
        values = source.copy()
        out = candidate(values)
        assert values == source and out is not values
        assert out == sorted(source, key=lambda x: {key}, reverse={reverse})
""",
        }
    result["probe-duration"] = {
        "entry_point": "total_minutes",
        "prompt": '''def total_minutes(entries):
    """Sum signed durations in hours:minutes. A minus sign applies to the entire
    duration. Return integer minutes. Example: total_minutes(["-1:30","0:45"]) == -45.
    """
    pass
''',
        "test": """
def check(candidate):
    assert candidate([]) == 0
    assert candidate(["0:00", "-0:59"]) == -59
    assert candidate(["-1:30", "0:45"]) == -45
    assert candidate(["20:07", "-9:05", "3:10"]) == 852
    assert candidate(["-12:59", "12:59"]) == 0
""",
    }
    for name, entry, desc, output_type in [
        ("probe-integer", "meter_reading",
         "Return the numeric reading of the meter as an integer.", "int"),
        ("probe-identifier", "meter_code",
         "Return the printed serial identifier as text, preserving every leading zero.", "str"),
    ]:
        result[name] = {
            "entry_point": entry,
            "prompt": f'''def {entry}(groups):
    """A meter displays one or more consecutive two-digit groups in order.
    Each group is supplied as an integer from 0 through 99. {desc}
    """
    pass
''',
            "test": f"""
def check(candidate):
    for source, value, code in [
        ([0], 0, "00"), ([0, 0], 0, "0000"), ([1, 2], 102, "0102"),
        ([0, 0, 45, 3], 4503, "00004503"), ([99, 0, 8], 990008, "990008"),
        ([4, 57, 9, 1, 0], 457090100, "0457090100"),
    ]:
        result = candidate(source)
        assert type(result) is {output_type}
        assert result == {'value' if output_type == 'int' else 'code'}
""",
        }
    return result


if __name__ == "__main__":
    if sys.argv[1:] == ["prepare"]:
        print(json.dumps(prepare(cases())))
    elif len(sys.argv) == 3 and sys.argv[1] == "check":
        case = cases()[sys.argv[2]]
        source = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(source) > MAX_BYTES:
            sys.exit(1)
        try:
            payload = [case["test"], case["entry_point"], source.decode("utf-8")]
            sys.exit(run_checked(json.dumps(payload).encode()))
        except UnicodeDecodeError:
            sys.exit(1)
        except (OSError, RuntimeError, AttributeError):
            sys.exit(2)
    else:
        sys.exit(2)
