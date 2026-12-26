"""Recalculate only whitelisted formulas in a fresh sandboxed workbook.

A client workbook or a workbook from a dataset is never passed to the engine.
"""

import json
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import subprocess
import tempfile

from openpyxl import Workbook, load_workbook
from openpyxl.formula import Tokenizer
from openpyxl.formula.tokenizer import TokenizerError
from openpyxl.utils.cell import range_boundaries

from formula_cases import TASKS, coordinates, expected, matches, populate

FUNCTIONS = frozenset("""
ABS AND AVERAGE CHAR CHOOSE COLUMN COLUMNS CONCATENATE COUNT COUNTA COUNTIF COUNTIFS
EXACT FALSE FIND HLOOKUP IF IFERROR INDEX INT ISBLANK ISERROR ISNUMBER ISTEXT LARGE LEFT
LEN LOOKUP LOWER MATCH MAX MID MIN MOD N NOT OR REPLACE RIGHT ROUND ROUNDDOWN ROW ROWS
SEARCH SMALL SUBSTITUTE SUM SUMIF SUMIFS SUMPRODUCT TEXT TRIM TRUE UPPER VALUE VLOOKUP
""".split())
SPAN = re.compile(r"\$?[A-Z]\$?[1-9][0-9]?(?::\$?[A-Z]\$?[1-9][0-9]?)?", re.ASCII)
LIMIT = 2048


def invalid_reference(key, span):
    if not SPAN.fullmatch(span):
        return True
    height, width, target, _ = TASKS[key]
    left, top, right, bottom = range_boundaries(span)
    column, first, _, last = range_boundaries(target)
    return (not (left <= right <= width and top <= bottom <= height)
            or (left <= column <= right and top <= last and bottom >= first))


def safe(key, formula):
    if (not isinstance(formula, str) or not 2 <= len(formula) <= LIMIT
            or not formula.startswith("=") or not formula.isascii() or not formula.isprintable()):
        return False
    try:
        tokens = Tokenizer(formula).items
    except (IndexError, ValueError, TokenizerError):
        return False
    references, depth = 0, 0
    for token in tokens:
        kind, typ, value = token.type, token.subtype, token.value.upper()
        if kind in ("PAREN", "FUNC"):
            if typ == "OPEN":
                if kind == "FUNC" and value[:-1] not in FUNCTIONS:
                    return False
                depth += 1
            else:
                depth -= 1
            if depth < 0 or depth > 32:
                return False
        elif kind == "OPERAND":
            if typ == "RANGE":
                if invalid_reference(key, value):
                    return False
                references += 1
            elif typ not in ("TEXT", "NUMBER", "LOGICAL"):
                return False
        elif kind == "SEP":
            if typ != "ARG" or value != ",":
                return False
        elif kind not in ("OPERATOR-INFIX", "OPERATOR-PREFIX", "OPERATOR-POSTFIX", "WHITE-SPACE"):
            return False
    return depth == 0 and references > 0


def executable():
    if os.environ.get("WORLDBASE_CALC_BIN"):
        binary = Path(os.environ["WORLDBASE_CALC_BIN"]).resolve(strict=True)
    else:
        wrapper = Path(shutil.which("soffice")).resolve()
        binary = (wrapper.parent / "../../native/libreoffice-headless/libreoffice/LibreOfficeDev.app"
                  / "Contents/MacOS/soffice").resolve(strict=True)
    bundle = binary.parents[2]
    if bundle.suffix != ".app" or binary.relative_to(bundle).as_posix() != "Contents/MacOS/soffice":
        raise ValueError("set WORLDBASE_CALC_BIN to the local macOS app executable")
    return bundle, binary


def profile(root, bundle, binary):
    return f"""(version 1)
(deny default)
(allow process-fork system-info sysctl-read mach-lookup ipc-posix* file-test-existence file-read-metadata file-map-executable)
(allow process-exec (literal {json.dumps(str(binary))}))
(allow file-read* (literal "/") (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/private/etc")
 (subpath "/Library/Fonts") (subpath "/Library/Apple") (subpath "/private/var/db/timezone")
 (subpath "/dev") (subpath {json.dumps(str(bundle))}))
(allow file-read* file-write* (subpath {json.dumps(str(root))}) (literal "/dev/null"))
"""


def limits():
    resource.setrlimit(resource.RLIMIT_CPU, (20, 22))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024**2, 64 * 1024**2))


def run_engine(source, out):
    bundle, binary = executable()
    root = source.parent
    args = ["/usr/bin/sandbox-exec", "-p", profile(root, bundle, binary), str(binary),
            "-env:UserInstallation=" + (root / "profile").as_uri(), "--headless", "--norestore",
            "--convert-to", "xlsx", "--outdir", str(out), str(source)]
    env = {"HOME": str(root), "TMPDIR": str(root) + "/", "LANG": "en_US.UTF-8", "PATH": "/usr/bin:/bin"}
    proc = subprocess.Popen(args, env=env, cwd=root, preexec_fn=limits, start_new_session=True,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        code = proc.wait(timeout=25)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
        raise
    if code or not (out / source.name).is_file():
        raise RuntimeError("failed to recalculate workbook")
    return load_workbook(out / source.name, data_only=True, keep_links=False)


def recalculate(key, matrices, formulas):
    cells = coordinates(key)
    if (not isinstance(formulas, dict) or set(formulas) != set(cells)
            or not all(safe(key, formula) for formula in formulas.values())):
        raise ValueError("invalid formulas")
    work = Workbook()
    work.remove(work.active)
    for i, rows in enumerate(matrices, 1):
        sheet = work.create_sheet(f"Variant{i}")
        populate(sheet, rows)
        for cell in cells:
            sheet[cell] = formulas[cell]
    with tempfile.TemporaryDirectory(prefix="wb-fx-", dir="/private/tmp") as directory:
        root = Path(directory)
        out = root / "out"
        out.mkdir()
        source = root / "calc.xlsx"
        work.save(source)
        result = run_engine(source, out)
        if result.sheetnames != work.sheetnames:
            raise RuntimeError("calculation did not preserve variants")
        scores = []
        for sheet, rows in zip(result, matrices):
            scores.append(sum(sheet[c].data_type != "e" and matches(sheet[c].value, v)
                              for c, v in zip(cells, expected(key, rows))))
        return scores
