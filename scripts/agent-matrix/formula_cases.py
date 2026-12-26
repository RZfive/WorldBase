"""Reusable Excel formulas, with a visible sheet and three blind recalculations."""

from copy import deepcopy
import io
import json
import math
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import range_boundaries

from public_cases import ARCHIVE, archive, member

# Worksheet extent, answer range and the precise semantics used by the oracle.
TASKS = {
    "52233": (10, 5, "B7:B10", "For each company in A7:A10, return the sum of rows 3:5 in the column whose heading in B2:E2 matches the company. Headings are unique. Queries can be reordered."),
    "52532": (8, 8, "H2:H8", "Count how many games each player wins. Each column B:G is a game. Everyone tied for its highest score among rows 2:8 wins that game."),
    "18385": (21, 13, "M3:M21", "For each student, count how many of the ten answers in C:L equal the answer key in row 1 in the same column."),
    "40510": (24, 10, "J4:J6", "For each query in I4:I6 sum column A's interest value once per matching cell in B4:G24. Include repeats even in one row. Match entire text ignoring case but keeping all spaces. If absent return numeric 0."),
    "59358": (23, 12, "L7:L9", "For each query in J7:K9, return the first operation text in F2:F23 where the work center D equals J and order B equals K. B stores digits as text, K as a number. Match their decimal digits. At least one row matches."),
    "36236": (6, 6, "F2:F6", 'In each row join the two nonempty names from A and B with comma and space in that order. If identical, return the name once.'),
    "58629": (11, 2, "B2:B11", "In each row count the comma-separated IDs in A. Nonempty cells contain one or more nonempty items. For a blank cell return numeric 0."),
    "57026": (4, 9, "I2:I4", "H contains digit strings of length at least 3, possibly with leading zeros. Remove the last two digits and return the rest as a number, not text."),
}


def coordinates(key):
    col, first, end, last = range_boundaries(TASKS[key][2])
    if col != end:
        raise ValueError("expected a single column")
    return [get_column_letter(col) + str(i) for i in range(first, last + 1)]


def expected(key, rows):
    if key == "52233":
        totals = {rows[1][c]: sum(r[c] for r in rows[2:5]) for c in range(1, 5)}
        return [totals[r[0]] for r in rows[6:]]
    if key == "52532":
        best = [max(col) for col in list(zip(*rows[1:]))[1:7]]
        return [sum(x == y for x, y in zip(r[1:7], best)) for r in rows[1:]]
    if key == "18385":
        return [sum(a == b for a, b in zip(r[2:12], rows[0][2:12])) for r in rows[2:]]
    if key == "40510":
        return [sum(r[0] for r in rows[3:] for x in r[1:7] if x and x.casefold() == q[8].casefold())
                for q in rows[3:6]]
    if key == "59358":
        return [next(r[5] for r in rows[1:] if (r[3], str(r[1])) == (q[9], str(q[10])))
                for q in rows[6:9]]
    if key == "36236":
        return [a if a == b else f"{a}, {b}" for a, b, *_ in rows[1:]]
    if key == "58629":
        return [r[0].count(",") + 1 if r[0] else 0 for r in rows[1:]]
    if key == "57026":
        return [int(r[7][:-2]) for r in rows[1:]]
    raise ValueError("unexpected task")


def matches(got, want):
    if type(want) in (int, float):
        return type(got) in (int, float) and math.isclose(got, want, rel_tol=1e-9, abs_tol=1e-10)
    return type(want) is str and want == got


def changed(key, visible):
    rows = deepcopy(visible)
    if key == "52233":
        rows[2][1:5] = [12, -3, 41.5, 7]
        for r, c in zip(rows[6:], (2, 4, 1, 3)):
            r[0] = rows[1][c]
    elif key == "52532":
        rows[1][1] = rows[7][1] = 820
        rows[3][6] = rows[2][6] = 920
        rows[5][2] = 830
    elif key == "18385":
        rows[0][2:12] = list("BDCACACBDB")
        rows[2][2:12] = rows[0][2:12]
        rows[18][2:12] = list("ABCABCABCA")
    elif key == "40510":
        rows[3][0] = 0.033
        rows[3][1:3] = ["Alpha", "alpha"]
        rows[4][3:5] = ["ALPHA", " Alpha"]
        rows[5][5] = "alpha "
        for r, q in zip(rows[3:], ("Alpha", " Alpha", "Alpha ")):
            r[8] = q
    elif key == "59358":
        rows[4][5] = "Inspect station"
        for r, src in zip(rows[6:], (4, 11, 18)):
            r[9:11] = [rows[src][3], int(rows[src][1])]
    elif key == "36236":
        rows[1][:2] = ["Tea", "Coffee"]
        rows[4][:2] = ["Sugar", "Sugar"]
        rows[5][:2] = ["Honey", "Tea"]
    elif key == "58629":
        rows[1][0], rows[3][0], rows[8][0] = None, "AB,CD,EF", "42"
    elif key == "57026":
        rows[1][7], rows[2][7], rows[3][7] = "092", "0004210", "800918"
    else:
        raise ValueError("unexpected task")
    return rows


def variants(path, key):
    height, width, region, _ = TASKS[key]
    root = "sample_data_200/"
    matrices = []
    with archive(Path(path), ARCHIVE) as bundle:
        meta = json.loads(member(bundle, root + "dataset.json"))
        target = next(r["answer_position"] for r in meta if str(r["id"]) == key)
        if target.split("!")[-1] != region:
            raise ValueError("unexpected range")
        for i in (1, 2, 3):
            def sheet(kind):
                filename = f"{root}spreadsheet/{key}/{i}_{key}_{kind}.xlsx"
                data = member(bundle, filename)
                return load_workbook(io.BytesIO(data), data_only=True, keep_links=False).active

            source, answer = sheet("input"), sheet("answer")
            # The third official game input duplicates the first. Its answer
            # workbook has a changed score in C3. Align only this input, by
            # value, and still compute every expected win independently.
            if key == "52532" and i == 3:
                if (source["C3"].value, answer["C3"].value) != (483, 383):
                    raise ValueError("unexpected game score")
                source["C3"] = 383
            for cell in coordinates(key):
                source[cell].value = None
            rows = [list(r) for r in source.iter_rows(max_row=height, max_col=width, values_only=True)]
            if key == "52532":
                for n, r in enumerate(rows[1:], 1):
                    r[0] = f"Player {n}"
            if key == "18385":
                for r in rows[2:]:
                    r[1] = None
            results = expected(key, rows)
            if len(results) != len(coordinates(key)):
                raise ValueError("missing results")
            for cell, value in zip(coordinates(key), results):
                if not matches(answer[cell].value, value):
                    raise ValueError(f"incorrect oracle for {key}, variant {i}, {cell}")
            matrices.append(rows)
    matrices.append(changed(key, matrices[0]))
    if len({tuple(expected(key, r)) for r in matrices}) != 4:
        raise ValueError("every variant must exercise a different result")
    return matrices


def populate(sheet, rows):
    for y, row in enumerate(rows, 1):
        for x, value in enumerate(row, 1):
            cell = sheet.cell(y, x, value)
            if isinstance(value, str):
                # No text from an input workbook is treated as a formula.
                cell.data_type = "s"


def template(key, rows):
    book = Workbook()
    sheet = book.active
    sheet.title = "Data"
    populate(sheet, rows)
    sheet.freeze_panes = "B2"
    sheet.column_dimensions["A"].width = 21
    for cell in sheet[1]:
        cell.font = Font(name="Arial", bold=True, color="173963")
    for cell in coordinates(key):
        sheet[cell].fill = PatternFill("solid", fgColor="FAE6AB")
    kept = book.create_sheet("Kept")
    kept["A1"] = "Preserve this sheet"
    kept["B3"] = "=SUM(1,4)"
    kept["B3"].number_format = "0.00"
    return book
