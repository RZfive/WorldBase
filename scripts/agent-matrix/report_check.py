"""Grade constrained, portable Excel formula submissions against public data."""
import json
from pathlib import Path
import re
import sys
import tempfile
from openpyxl import Workbook
from openpyxl.formula import Tokenizer
from openpyxl.formula.tokenizer import TokenizerError
from openpyxl.utils.cell import range_boundaries

from formula_calc import run_engine
from formula_cases import matches, populate
from report_tasks import bundles, display, evaluate, inventory, matrices

SINGLE_OR_RANGE = re.compile(r"\$?[A-L]\$?[1-9][0-9]?(?::\$?[A-L]\$?[1-9][0-9]?)?")
LOCK = Path(__file__).with_name("reports.lock.json")
# Independently identified by reference to the labels and periods in each table.
REFERENCE = {
    "AON": "=SUM(B6:B8)", "BKR": "=SUM(C2:C4)", "V": "=SUM(B2:B4)",
    "HII": "=SUM(B2:E2)", "JPM": "=SUM(C2:C3)-SUM(D2:D3)", "AMT": "=SUM(C2:C4)",
    "MS": "=(B5+B8)/B14", "MSI": "=AVERAGE(B2:D2)", "K": "=AVERAGE(B4:D4)",
    "ZBH": "=SUM(E7:F7)/B7", "BLK": "=SUM(B2:B4)/B8", "UPS": "=(H4+H5)/H9",
    "GS": "=B12/C12-1", "ADI": "=B2/C2-1", "BLL": "=C2/D2-1",
    "ETR": "=B9/B2-1", "UNP": "=C3/C2-1", "AWK": "=B2/C2-1",
}


def safe(case, formula):
    if (not isinstance(formula, str) or not 2 <= len(formula) <= 256
            or not formula.startswith("=") or not re.fullmatch(r"=[A-Za-z0-9$.:, +*/()-]+", formula)):
        return False
    try:
        tokens = Tokenizer(formula).items
    except (TokenizerError, IndexError, ValueError):
        return False
    refs = 0
    stack = []
    for token in tokens:
        kind, t, value = token.type, token.subtype, token.value.upper()
        if kind in ("FUNC", "PAREN"):
            if t == "OPEN":
                if kind == "FUNC" and value not in ("SUM(", "AVERAGE(", "ABS("):
                    return False
                stack.append(kind)
                if len(stack) > 12:
                    return False
            elif t != "CLOSE" or not stack or stack.pop() != kind:
                return False
        elif kind == "OPERAND" and t == "RANGE":
            if not SINGLE_OR_RANGE.fullmatch(value):
                return False
            left, top, right, bottom = range_boundaries(value)
            table = case["table"]
            if not (left <= right <= len(table[0]) and top <= bottom <= len(table)):
                return False
            refs += 1
        elif kind == "OPERAND" and t == "NUMBER":
            if not re.fullmatch(r"(?:\d{1,16}(?:\.\d{0,16})?|\.\d{1,16})", value):
                return False
        elif kind in ("OPERATOR-INFIX", "OPERATOR-PREFIX"):
            if value not in ("+", "-", "*", "/"):
                return False
        elif kind == "SEP":
            if t != "ARG" or value != "," or not stack or stack[-1] != "FUNC":
                return False
        elif kind != "WHITE-SPACE":
            return False
    return not stack and 0 < refs <= 48


def recalculate(cases):
    """A new worksheet for each matrix. Do not open any client workbook."""
    book = Workbook()
    book.remove(book.active)
    targets = []
    for case, formulas in cases:
        if not all(safe(case, f) for f in formulas):
            raise ValueError("Unsafe formula")
        for values in matrices(case):
            sheet = book.create_sheet("Test" + str(len(targets) + 1))
            populate(sheet, case["table"])
            for cell, value in values.items():
                sheet[cell] = value
            for n, formula in enumerate(formulas, 1):
                sheet["Z" + str(n)] = formula
            targets.append((sheet.title, len(formulas), evaluate(case["steps"], values)))
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="wb-reports-") as folder:
        path = Path(folder)
        out = path / "out"
        out.mkdir()
        source = path / "check.xlsx"
        book.save(source)
        answer = run_engine(source, out)
        if answer.sheetnames != [t[0] for t in targets]:
            raise ValueError("Missing variant")
        return [[matches(answer[title]["Z" + str(i + 1)].value, expected) for i in range(count)]
                for title, count, expected in targets]


def unique(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate key")
    return fields


def grade(items, data):
    try:
        obj = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique)
    except (UnicodeError, RecursionError, ValueError):
        return "tests"
    if (not isinstance(obj, dict) or set(obj) != set(items)
            or not all(safe(case, obj[k]) for k, case in items.items())):
        return "tests"
    results = recalculate([(case, [obj[k]]) for k, case in items.items()])
    return "pass" if all(row[0] for row in results) else "tests"


def verify(selection):
    work = []
    for items in selection.values():
        for case in items.values():
            label = case["id"].split("/")[0]
            reference = REFERENCE[label]
            test = case["used"][0]
            # A formula that happens to work on this sheet alone.
            frozen = f"=({reference[1:]})+({test}-({case['cells'][test]}))"
            work.append((case, [reference, frozen, f"={test}+0.25"]))
            for bad in ['=NOW()', '=HYPERLINK("http://example.invalid")', '=DDE(A2,B3,A5)',
                        '=Other!A1', '=A1+X1', '=A100', '=B2+name', '=B2:B4)', '=([A1])',
                        '1', 42, '=1+2', '=1E309/A1', '=@A1', '=SUM(' * 20 + 'B2' + ')' * 20]:
                if safe(case, bad):
                    raise ValueError("Invalid formula accepted")
    ranked = recalculate(work)
    pointer = 0
    for case, _ in work:
        count = len(case["cells"]) + 2
        rows = ranked[pointer:pointer + count]
        pointer += count
        if (not all(r[0] for r in rows) or not rows[0][1] or all(r[1] for r in rows)
                or all(r[2] for r in rows)):
            raise RuntimeError("Incorrect positive or negative control: " + case["id"])
    if pointer != len(ranked) or pointer != 311 or len(work) != 18:
        raise RuntimeError("Incomplete preflight")
    return {"formulas": len(work), "reference_checks": pointer, "false_examples_rejected": len(work) * 2}


def main(op, file, *args):
    if inventory(file) != json.loads(LOCK.read_bytes()):
        raise ValueError("Input selection changed")
    selection = bundles(file)
    if op == "verify":
        return verify(selection)
    if op == "tasks":
        return {k: display(v) for k, v in selection.items()}
    if op == "grade":
        return grade(selection[args[0]], sys.stdin.buffer.read(16385))
    raise ValueError("Unknown operation")


if __name__ == "__main__":
    print(json.dumps(main(*sys.argv[1:])))
