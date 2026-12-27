"""Select three kinds of public FinQA problems without running any client."""
import collections
import hashlib
import json
import math
import operator
from pathlib import Path
import re

PIN = "0f16e2867befa6840783e58be38c9efb9229d742"
ARCHIVE = "831dbfb2e785dbc227f895ce3f24046433467aec67b09db2bd6ac7692a8a30dc"
SEED = "wb-reports-1:"
OPS = {"add": operator.add, "subtract": operator.sub, "multiply": operator.mul, "divide": operator.truediv}
ORDER = ("combine", "ratio", "change")
NUMBER = re.compile(r"^\s*\$?\s*(-?\d+(?:\.\d+)?)\s*(?:\(\s*(\d+(?:\.\d+)?)\s*\))?\s*$")
ARITHMETIC = re.compile(r"(add|subtract|divide|multiply)\(([^,()]+), ([^,()]+)\)")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def scalar(value):
    match = NUMBER.fullmatch(value)
    if not match:
        return value
    v = float(match[1])
    if match[2] and v != -float(match[2]):
        return value
    return v if not v.is_integer() else int(v)


def evaluate(steps, cells):
    history = []

    def value(arg):
        if isinstance(arg, int):
            return arg
        if arg.startswith("#"):
            return history[int(arg[1:])]
        return cells[arg]

    for op, a, b in steps:
        history.append(OPS[op](value(a), value(b)))
    return history[-1]


def eligible(row):
    q, grid = row["qa"], row["table"]
    marks = q["gold_inds"]
    if not marks or not all(k.startswith("table_") for k in marks):
        return
    if not isinstance(q["exe_ans"], float) or not (2 <= len(grid) <= 33 and 2 <= len(grid[0]) <= 12):
        return
    if len(set(grid[0][1:])) != len(grid[0]) - 1 or any(len(r) != len(grid[0]) for r in grid):
        return
    program = ARITHMETIC.findall(q["program"])
    if len(program) < 2 or ", ".join(f"{op}({x}, {y})" for op, x, y in program) != q["program"]:
        return
    cells = {}
    indices = collections.defaultdict(list)
    table = []
    for r, values in enumerate(grid, 1):
        line = []
        for c, raw in enumerate(values, 1):
            val = scalar(raw) if r > 1 and c > 1 else raw
            line.append(val)
            if isinstance(val, (int, float)):
                label = chr(64 + c) + str(r)
                cells[label] = val
                indices[val].append(label)
        table.append(line)

    used = set()
    steps = []
    for i, (op, a, b) in enumerate(program):
        args = []
        for arg in (a, b):
            if arg.startswith("#") and arg[1:].isdigit() and int(arg[1:]) < i:
                args.append(arg)
            elif arg == "const_3" and op == "divide" and i == len(program) - 1 and arg == b:
                args.append(3)
            elif re.fullmatch(r"-?\d+(?:\.\d+)?", arg):
                values = indices[float(arg)]
                if len(values) != 1:
                    return
                used.add(values[0])
                args.append(values[0])
            else:
                return
        steps.append([op, *args])
    if len(used) >= 3 and all(s[0] in ("add", "subtract") for s in steps):
        kind = "combine"
    elif (len(used) >= 3 and steps[-1][0] == "divide"
          and all(s[0] == "add" for s in steps[:-1])
          and steps[-1][2] not in [v for s in steps[:-1] for v in s[1:]]):
        kind = "ratio"
    elif (len(used) == 2 and len(steps) == 2 and steps[0][0] == "subtract"
          and steps[1] == ["divide", "#0", steps[0][2]] and cells[steps[0][2]] > 0
          and re.search(r"\b(percent|percentage|rate|growth|%)", q["question"], re.I)):
        kind = "change"
    else:
        return
    value = evaluate(steps, cells)
    if not math.isfinite(value) or not math.isclose(value, q["exe_ans"], rel_tol=1e-10, abs_tol=5e-5):
        return
    return {"id": row["id"], "table": table, "kind": kind, "cells": cells, "steps": steps,
            "question": q["question"].strip(), "answer": q["exe_ans"], "used": sorted(used)}


def candidates(path):
    raw = Path(path).read_bytes()
    if digest(raw) != ARCHIVE:
        raise ValueError("Wrong FinQA test.json digest")
    source = json.loads(raw)
    if len(source) != 1147 or len({x["id"] for x in source}) != len(source):
        raise ValueError("Wrong sample count or repeated id")
    choices = {kind: [] for kind in ORDER}
    for row in sorted(source, key=lambda x: digest((SEED + x["id"]).encode())):
        parsed = eligible(row)
        if parsed:
            choices[parsed["kind"]].append(parsed)
    return choices


def selected(path):
    choices = candidates(path)
    seen = set()
    items = {}
    for kind in ORDER:
        found = []
        for case in choices[kind]:
            company = case["id"].split("/")[0]
            if company in seen:
                continue
            seen.add(company)
            found.append(case)
            if len(found) == 6:
                break
        if len(found) != 6:
            raise ValueError("Missing eligible case")
        items[kind] = found
    return items


# Localized instructions used to remove OCR noise and identify the unit and
# period. These are independent of the program used to generate expected values.
QUESTIONS = {
    "AON": "Net change in unpaid restructuring liabilities for 2006 from the individual movements, excluding balance rows.",
    "BKR": "Net change in cash from the three activities in 2016.",
    "V": "Total volume and support incentives for the three fiscal years starting in 2009.",
    "HII": "Full-year sales and service revenues for 2014 from the four quarters.",
    "JPM": "Increase in total trading assets from 2007 to 2008 in millions. Use asset lines only and the year in the column heading.",
    "AMT": "Combined area in square feet of all properties in Massachusetts (MA).",
    "MS": "Share of total corporate lending exposure in consumer industries. Use industry entries with consumer in the name.",
    "MSI": "Mean annual segment net sales for the three years 2005 through 2007, in millions.",
    "K": "Mean annual cash flow over 2004 through 2006. Use the reported cash flow measure.",
    "ZBH": "Share of total contractual obligations due from 2012 onward. Use the published totals row.",
    "BLK": "Proportion of the total future minimum operating lease commitments falling in 2016 through 2018.",
    "UPS": "Proportion of total commitments accounted for by principal and interest on debt. Use the total column.",
    "GS": "Growth rate of total operating expenses in 2014 versus 2013.",
    "ADI": "Growth rate of money market fund balances in 2010 versus 2009.",
    "BLL": "Relative change from 2008 to 2009 in operating cash flow including discontinued operations.",
    "ETR": "Growth in net revenue from 2014 to 2015, using each year's stated revenue.",
    "UNP": "Projected growth rate of capital lease payments from 2019 to 2020.",
    "AWK": "Signed relative change in average borrowings from 2016 to 2017.",
}


def bundles(path):
    selection = selected(path)
    bundles = {}
    # Do not put the same kind of question first in every packet.
    for i in range(6):
        bundle = {}
        for j, label in enumerate("ABC"):
            case = selection[ORDER[(i + j) % 3]][i]
            issuer = case["id"].split("/")[0]
            case["request"] = QUESTIONS[issuer]
            bundle[label] = case
        bundles[f"reports-{i + 1}"] = bundle
    return bundles


def matrices(case):
    # Every labelled number is independent, even a reported subtotal.
    # Vary one input at a time, then all inputs together.
    original = case["cells"]
    yield original
    changed = {}
    for i, (key, value) in enumerate(original.items(), 1):
        replacement = value + (1 if value >= 0 else -1) * (i + 0.25)
        yield {**original, key: replacement}
        changed[key] = replacement
    yield changed


def display(items):
    def show(case):
        return json.dumps({"question": case["request"], "values": case["table"]},
                          ensure_ascii=False, indent=2) + "\n"
    return {label + ".json": show(case) for label, case in items.items()}


def inventory(path):
    choices = candidates(path)
    selected_cases = {}
    for name, items in bundles(path).items():
        selected_cases[name] = {}
        for label, case in items.items():
            values = [evaluate(case["steps"], v) for v in matrices(case)]
            if not all(math.isfinite(v) for v in values):
                raise ValueError("Invalid expected result")
            spec = json.dumps([case, values], sort_keys=True, separators=(",", ":")).encode()
            selected_cases[name][label] = {"id": case["id"], "kind": case["kind"],
                                           "checks": len(values), "sha256": digest(spec)}
    return {"commit": PIN, "file": ARCHIVE, "seed": SEED, "rows": 1147,
            "eligible": {name: len(cases) for name, cases in choices.items()}, "items": selected_cases}
