"""Create visible inputs and grade a submitted JSON map or an actual XLSX draft."""

from base64 import b64decode, b64encode
import io
import json
from hashlib import sha256
import sys
from zipfile import ZipFile

import openpyxl

from formula_cases import TASKS, coordinates, template, variants
from formula_calc import FUNCTIONS, LIMIT, executable, recalculate, safe


def tasks(path):
    for key, (height, width, target, question) in TASKS.items():
        rows = variants(path, key)[0]
        xlsx = io.BytesIO()
        template(key, rows).save(xlsx)
        yield {
            "id": key, "target": target, "cells": len(coordinates(key)),
            "question": question, "extent": f"A1:{chr(64 + width)}{height}",
            "json": json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n",
            "xlsx": b64encode(xlsx.getvalue()).decode("ascii"),
        }


def dimensions(items):
    return {k: dict(v) for k, v in items.items()}


def extract(key, source, draft):
    # Compare untouched parts byte-for-byte. The document editor rewrites
    # workbook and sheet XML, so compare their cells and presentation instead.
    with ZipFile(io.BytesIO(source)) as src, ZipFile(io.BytesIO(draft)) as dst:
        sheets = {"xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"}
        if (sorted(src.namelist()) != sorted(dst.namelist())
                or sum(item.file_size for item in dst.infolist()) > 1024 * 1024):
            raise ValueError("unexpected package")
        for name in dst.namelist():
            data = dst.read(name)
            if name in sheets:
                if b"<!" in data or b"\0" in data:
                    raise ValueError("unsupported XML")
            elif data != src.read(name):
                raise ValueError("changed package part")

    original, edited = (openpyxl.load_workbook(io.BytesIO(f), keep_links=False) for f in (source, draft))
    if (edited.sheetnames != original.sheetnames or edited.defined_names != original.defined_names
            or edited.active.title != original.active.title):
        raise ValueError("changed workbook")
    formulas = {}
    targets = coordinates(key)
    for base, after in zip(original, edited):
        if (after.sheet_state != base.sheet_state or after.freeze_panes != base.freeze_panes
                or after.merged_cells != base.merged_cells
                or dimensions(after.column_dimensions) != dimensions(base.column_dimensions)
                or dimensions(after.row_dimensions) != dimensions(base.row_dimensions)
                or after.max_row != base.max_row or after.max_column != base.max_column):
            raise ValueError("changed layout")
        for row in base:
            for cell in row:
                other = after[cell.coordinate]
                if other.style_id != cell.style_id:
                    raise ValueError("changed style")
                if base.title == "Data" and cell.coordinate in targets:
                    formulas[cell.coordinate] = other.value if other.data_type == "f" else None
                elif cell.value != other.value or cell.data_type != other.data_type:
                    raise ValueError("changed input")
    return formulas


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate keys")
    return result


def grade(key, path, data):
    if "source" in data:
        try:
            formulas = extract(key, b64decode(data["source"], validate=True), b64decode(data["file"], validate=True))
        except Exception:
            return {"grade": "template"}
    else:
        try:
            formulas = json.loads(b64decode(data["file"], validate=True).decode(), object_pairs_hook=unique)
        except (UnicodeError, ValueError, RecursionError):
            return {"grade": "json"}
    if not isinstance(formulas, dict) or set(formulas) != set(coordinates(key)):
        return {"grade": "coverage"}
    if not all(safe(key, f) for f in formulas.values()):
        return {"grade": "formula"}
    scores = recalculate(key, variants(path, key), formulas)
    return {"grade": "pass" if min(scores) == len(formulas) else "value", "scores": scores}


def reference(key):
    def formula(i):
        if key == "52233":
            return "+".join(f"SUMIF($B$2:$E$2,A{i},$B${j}:$E${j})" for j in range(3, 6))
        if key == "52532":
            return "+".join(f"({c}{i}=MAX({c}$2:{c}$8))" for c in "BCDEFG")
        if key == "18385":
            return f"SUMPRODUCT(--(C{i}:L{i}=$C$1:$L$1))"
        if key == "40510":
            return "+".join(f"SUMIF({c}$4:{c}$24,I{i},$A$4:$A$24)" for c in "BCDEFG")
        if key == "59358":
            return f'INDEX($F$2:$F$23,MATCH(1,INDEX(($D$2:$D$23=J{i})*($B$2:$B$23=(K{i}&"")),0),0))'
        if key == "36236":
            return f'IF(A{i}=B{i},A{i},A{i}&", "&B{i})'
        if key == "58629":
            return f'IF(A{i}="",0,1+LEN(A{i})-LEN(SUBSTITUTE(A{i},",","")))'
        if key == "57026":
            return f'VALUE(LEFT(H{i},LEN(H{i})-2))'
        raise ValueError("unknown key")

    return {c: "=" + formula(int(c[1:])) for c in coordinates(key)}


def preflight(path):
    scores = {}
    for key in TASKS:
        matrices = variants(path, key)
        solutions = reference(key)
        result = recalculate(key, matrices, solutions)
        if result != [len(solutions)] * 4:
            raise ValueError(f"reference failed for {key}")
        scores[key] = result
    return scores


def engine():
    bundle, binary = executable()
    rc = (bundle / "Contents/Resources/versionrc").read_text().splitlines()
    return {"openpyxl": openpyxl.__version__,
            "build": next(line.split("=", 1)[1] for line in rc if line.startswith("buildid=")),
            "binary": sha256(binary.read_bytes()).hexdigest()}


if __name__ == "__main__":
    op, dataset = sys.argv[1:3]
    if op == "tasks":
        print(json.dumps({"tasks": list(tasks(dataset)), "functions": sorted(FUNCTIONS), "limit": LIMIT}))
    elif op == "engine":
        print(json.dumps(engine()))
    elif op == "verify":
        print(json.dumps(preflight(dataset)))
    elif op == "grade":
        print(json.dumps(grade(sys.argv[3], dataset, json.load(sys.stdin))))
    else:
        raise ValueError("unknown operation")
