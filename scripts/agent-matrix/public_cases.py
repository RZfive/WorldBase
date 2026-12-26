"""Post-freeze program repair and spreadsheet tasks. No archive is extracted."""

import ast
import hashlib
import io
import itertools
import json
from decimal import Decimal
from pathlib import Path
import sys
import tarfile

sys.dont_write_bytecode = True
from humaneval import MAX_BYTES, run_checked
from sheets import ARCHIVE

REV = "4257f44b0ff1181dedaedee6a447e133219fcebf"
QUIX = "b9f87db002c152e579f9fab860417b122ad9d7e6240f311dbf49082965151b1f"
# Alphabetical JSON fixtures with a list or string in the first example.
# Before any model run, skip knapsack in full. The original reference
# exceeds the runner limits on a case with capacity 6,404,180.
PROGRAMS = ("bucketsort", "find_first_in_sorted", "find_in_sorted", "flatten",
            "is_valid_parenthesization", "kheapsort", "kth", "lcs_length")
SHEETS = {"41978": "I2:I11", "49945": "G4:G6", "41575": "E2:E7", "43406": "C7:C20",
          "59511": "F2:F6", "38703": "H2:H24", "48745": "D5:D10", "59055": "M2:M5"}


def archive(path, digest):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("archive checksum mismatch")
    return tarfile.open(fileobj=io.BytesIO(data))


def member(bundle, filename):
    item = bundle.getmember(filename)
    if not item.isfile() or item.size > 2 * 1024 * 1024:
        raise ValueError("unexpected dataset member")
    return bundle.extractfile(item).read()


def quix(bundle, name, category):
    if name not in PROGRAMS:
        raise ValueError("unexpected program")
    ext = "json" if category == "json_testcases" else "py"
    return member(bundle, f"QuixBugs-{REV}/{category}/{name}.{ext}").decode("utf-8")


def program(bundle, name):
    filename = name + ".py"
    prompt = (f"Repair the defect in {filename} according to its documented behavior. "
              "Keep the public function name and parameters, prefer a minimal change, "
              "use the Python 3 standard library only and edit only that file.")
    if name == "find_in_sorted":
        prompt += (" Retain the original midpoint selection on duplicate matches. "
                   "Search a half-open range and return its midpoint immediately on equality.")
    return {"id": "repair-" + name, "domain": "coding", "output": filename,
            "prompt": prompt, "files": {filename: quix(bundle, name, "python_programs")}}


def examples(bundle, name):
    return [json.loads(line) for line in quix(bundle, name, "json_testcases").splitlines()
            if line.strip()]


def check(bundle, name, code):
    # Parse only the pinned fixture on the host. The candidate and the test
    # code are both compiled exclusively by HumanEval's restricted child.
    fn = ast.parse(quix(bundle, name, "python_programs")).body[0]
    args = tuple(a.arg for a in fn.args.args)
    assert fn.name == name and not fn.args.defaults
    tests = f"""
def check(candidate):
    import inspect
    assert tuple(inspect.signature(candidate).parameters) == {args!r}
    for args, expected in {examples(bundle, name)!r}:
        actual = candidate(*args)
        if {name in ('flatten', 'kheapsort')!r}:
            actual = list(actual)
        assert type(actual) is type(expected) and actual == expected
"""
    return run_checked(json.dumps([tests, name, code]).encode("utf-8"))


def verify_programs(bundle):
    first = []
    for path in sorted(bundle.getnames()):
        if "/json_testcases/" in path and path.endswith(".json"):
            args, _ = json.loads(member(bundle, path).decode("utf-8").splitlines()[0])
            if Path(path).stem != "knapsack" and any(isinstance(x, (str, list)) for x in args):
                first.append(Path(path).stem)
            if len(first) == len(PROGRAMS):
                break
    if tuple(first) != PROGRAMS:
        raise ValueError("program selection has changed")
    for name in PROGRAMS:
        if check(bundle, name, quix(bundle, name, "correct_python_programs")) != 0:
            raise ValueError("failed reference " + name)
        if check(bundle, name, quix(bundle, name, "python_programs")) != 1:
            raise ValueError("undetected defect " + name)
        print(name, len(examples(bundle, name)), "reference passed, original failed")


def cells(book, column, start, end):
    return [book[f"{column}{i}"].value for i in range(start, end + 1)]


def sheet_case(key, src, dest):
    # Select only task inputs. Never send the answer column, identifying
    # names, other case details, or the source workbook itself to a client.
    if key == "41978":
        years = cells(src, "G", 2, 11)
        events = [[year, state] for year, state in zip(cells(src, "G", 14, 185), cells(src, "J", 14, 185))
                  if year is not None or state is not None]
        files = {"cases.json": events, "years.json": years}
        prompt = ("In cases.json each record is [year, status]. For each year in years.json "
                  "count all records where status equals Open ignoring case. Include zeros.")
        derived = [sum(y == year and state.casefold() == "open" for y, state in events) for year in years]
    elif key == "49945":
        orders = list(zip(cells(src, "B", 4, 11), cells(src, "C", 4, 11), cells(src, "D", 4, 11)))
        models = cells(src, "F", 4, 6)
        files = {"orders.json": orders, "models.json": models}
        prompt = ("In orders.json each order is [year, model, quantity]. Sum all quantities "
                  "regardless of year for each model in models.json, in that order.")
        derived = [sum(qty for _, item, qty in orders if item == model) for model in models]
    elif key == "41575":
        tests = list(zip(cells(src, "A", 2, 7), cells(src, "B", 2, 7)))
        files = {"battery.json": tests}
        prompt = ("For each [rated, measured] pair in battery.json return 1 if measured is "
                  "at most 65 percent of rated, 0 otherwise. Use numbers.")
        derived = [int(Decimal(str(m)) * 100 <= 65 * r) for r, m in tests]
    elif key == "43406":
        levels = cells(src, "D", 7, 20)
        files = {"levels.json": levels}
        prompt = ("Number the entries of levels.json. H starts a new main section at the next integer, "
                  "starting at 1. Each S in that section appends the next subsection number after "
                  "a decimal point, starting at 1. Emit numbers, including each main section.")
        derived = []
        main = sub = 0
        for mark in levels:
            if mark == "H":
                main, sub = main + 1, 0
                derived.append(main)
            elif mark == "S" and main:
                sub += 1
                derived.append(float(f"{main}.{sub}"))
            else:
                raise ValueError("unexpected outline")
    elif key == "59511":
        values = cells(src, "E", 2, 6)
        files = {"values.json": values}
        prompt = ("Assign each number in values.json to a band. Band 1 includes 0 through 1000. "
                  "Then increase the band by 1 for each additional block of up to 1000. "
                  "Include the upper endpoint of each band. Use integers.")
        derived = [max(1, (v + 999) // 1000) for v in values]
    elif key == "38703":
        entries = list(zip(cells(src, "C", 2, 24), cells(src, "E", 2, 24)))
        files = {"movements.json": entries}
        prompt = ("In movements.json each record is [operation, item]. For each consecutive run of "
                  "one operation count distinct items. Put that count on the last row of its run "
                  "and null on each other row. Include the final run and reset at every change of operation.")
        derived = []
        for _, group in itertools.groupby(entries, key=lambda pair: pair[0]):
            chunk = list(group)
            derived.extend([None] * (len(chunk) - 1) + [len(set(chunk))])
    elif key == "48745":
        groups = dict(zip(cells(src, "G", 5, 10), cells(src, "H", 5, 10)))
        products = cells(src, "C", 5, 10)
        files = {"groups.json": groups, "products.json": products}
        prompt = ("Each entry of products.json has product codes separated by semicolons. "
                  "Ignore empty codes. Use groups.json to replace each code by its group. "
                  "Within each entry deduplicate groups in first appearance order, "
                  "then join them with comma and one space.")
        derived = [", ".join(dict.fromkeys(groups[p] for p in row.split(";") if p)) for row in products]
    elif key == "59055":
        values, queries = cells(src, "A", 1, 19), cells(src, "L", 2, 5)
        files = {"rows.json": values, "keys.json": queries}
        prompt = ("For each key in keys.json report the one-based index of its first exact "
                  "match in rows.json. Count blank rows as rows. Use integers.")
        derived = [values.index(value) + 1 for value in queries]
    else:
        raise ValueError("unrecognized sheet")
    expected = [row[0].value for row in dest[SHEETS[key]]]
    if derived != expected:
        raise ValueError("derived values disagree with the workbook for " + key)
    return {"id": "cell-" + key, "domain": "office", "output": "result.json",
            "files": {path: json.dumps(value, separators=(",", ":")) for path, value in files.items()},
            "prompt": prompt + " Write only result.json, a flat JSON array in input order.",
            "expected": expected}


def sheets(bundle):
    from openpyxl import load_workbook
    dataset = json.loads(member(bundle, "sample_data_200/dataset.json"))
    positions = {str(r["id"]): r["answer_position"] for r in dataset}
    for key, target in SHEETS.items():
        if positions[key] != target:
            raise ValueError("answer position changed")
        def book(kind):
            path = f"sample_data_200/spreadsheet/{key}/1_{key}_{kind}.xlsx"
            return load_workbook(io.BytesIO(member(bundle, path)), data_only=True, keep_links=False).active
        yield sheet_case(key, book("input"), book("answer"))


def main(mode, folder, *args):
    root = Path(folder)
    with archive(root / "quix.tar.gz", QUIX) as bundle:
        if mode == "check":
            code = sys.stdin.buffer.read(MAX_BYTES + 1)
            if len(code) > MAX_BYTES:
                return 1
            try:
                source = code.decode("utf-8")
            except UnicodeDecodeError:
                return 1
            return check(bundle, args[0].removeprefix("repair-"), source)
        if mode == "verify":
            verify_programs(bundle)
        elif mode != "prepare":
            raise ValueError("unknown command")
        coding = [program(bundle, name) for name in PROGRAMS]
    with archive(root / "ss.tar.gz", ARCHIVE) as bundle:
        office = list(sheets(bundle))
    if mode == "verify":
        print(len(office), "spreadsheet cases agree with their answer workbooks")
    else:
        print(json.dumps(coding + office))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except Exception as exc:
        print(f"Public task unavailable: {exc}", file=sys.stderr)
        sys.exit(2)
