"""Offline XLSX checks on first input files by descending size. No answers."""

from datetime import date, datetime, time, timedelta
from io import BytesIO
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.formula import ArrayFormula

from sheets import ARCHIVE


def value(item):
    if isinstance(item, timedelta):
        ms = round(item.total_seconds() * 1000)
        hours, remain = divmod(abs(ms), 3600_000)
        minutes, remain = divmod(remain, 60_000)
        seconds, fraction = divmod(remain, 1000)
        suffix = f'.{fraction:03}' if fraction else ''
        return ('-' if ms < 0 else '') + f'{hours:02}:{minutes:02}:{seconds:02}' + suffix
    if isinstance(item, datetime):
        if item.time() == time():
            return str(item.date())
        return item.isoformat(' ', timespec='milliseconds' if item.microsecond else 'seconds')
    if isinstance(item, time):
        return item.isoformat(timespec='milliseconds' if item.microsecond else 'seconds')
    if isinstance(item, date):
        return str(item)
    return item


def cached_empty_strings(package):
    # openpyxl maps both a missing formula cache and an empty string cache
    # to None. Only count the latter if the workbook explicitly stores it.
    result = {}
    with ZipFile(BytesIO(package)) as archive:
        paths = {r.get('Id'): r.get('Target') for r in
                 ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))
                 if r.get('Type', '').endswith('/worksheet')}
        tabs = ET.fromstring(archive.read('xl/workbook.xml')).findall('./{*}sheets/{*}sheet')
        for tab in tabs:
            ref = tab.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
            if ref not in paths:
                continue
            part = paths[ref]
            path = part.lstrip('/') if part.startswith('/') else 'xl/' + part
            assert archive.getinfo(path).file_size <= 16 * 1024 * 1024
            blank = set()
            with archive.open(path) as stream:
                for _, node in ET.iterparse(stream):
                    if node.tag.rsplit('}', 1)[-1] != 'c':
                        continue
                    if node.get('t') == 'str' and node.find('{*}f') is not None:
                        cache = node.find('{*}v')
                        if cache is not None and not cache.text:
                            blank.add(node.get('r'))
                    node.clear()
            result[tab.get('name')] = blank
    return result


def sample(tab, cached, blank):
    # Row-major. Ignore empty styled cells and avoid allocating the large
    # rectangle spanning two distant addresses. openpyxl version is pinned.
    cells = sorted(pos for pos, cell in tab._cells.items() if cell.value is not None)
    if not cells:
        return []
    cases = []
    for i in (0, (len(cells) - 1) // 2, len(cells) - 1):
        row, col = cells[i]
        top, left = min(1048573, max(1, row - 2)), min(16380, max(1, col - 2))
        area = f"{get_column_letter(left)}{top}:{get_column_letter(left + 4)}{top + 3}"
        rows = []
        formulas = {}
        for r in range(top, top + 4):
            line = []
            for c in range(left, left + 5):
                cell = tab.cell(r, c)
                raw = cell.value
                if cell.data_type == 'f':
                    if isinstance(raw, ArrayFormula):
                        raw = raw.text
                    assert isinstance(raw, str) and raw.startswith('='), type(raw)
                    formulas[cell.coordinate] = raw[1:]
                    saved = cached.cell(r, c).value
                    if cell.coordinate in blank:
                        assert saved in (None, '')
                        raw = ''
                    elif saved is not None:
                        raw = saved
                line.append(value(raw))
            rows.append(line)
        cases.append(dict(sheet=tab.title, range=area, rows=rows, formulas=formulas,
                          startRow=top, startColumn=left))
    return cases


def main(archive, output, limit):
    raw = archive.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == ARCHIVE
    with tarfile.open(fileobj=BytesIO(raw)) as tar:
        inputs = [i for i in tar if i.isfile() and
                  re.fullmatch(r'sample_data_200/spreadsheet/([^/]+)/1_\1_input.xlsx', i.name)]
        assert len(inputs) == 200
        for index, item in enumerate(sorted(inputs, key=lambda x: (-x.size, x.name))[:limit]):
            assert item.size <= 1024 * 1024
            data = tar.extractfile(item).read()
            with (output / f'{index}.xlsx').open('xb') as f:
                f.write(data)
            book = load_workbook(BytesIO(data), keep_links=False)
            cached = load_workbook(BytesIO(data), data_only=True, keep_links=False)
            assert book.sheetnames == cached.sheetnames
            empty = cached_empty_strings(data)
            cases = [sample(tab, cached[tab.title], empty[tab.title]) for tab in book.worksheets]
            print(json.dumps(dict(key=item.name.split('/')[-2], sheets=book.sheetnames, cases=cases),
                             allow_nan=False))
            book.close()
            cached.close()


if __name__ == '__main__':
    assert sys.argv[3] in ('5', '200')
    main(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))
