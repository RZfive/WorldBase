"""Version checks over the large SpreadsheetBench input workbooks.

Only trusted digest-pinned data is unpacked, to new numeric filenames. Edit
one XML cell at a time, retaining formulas, caches and other ZIP members.
"""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import sys
import tarfile
from zipfile import ZipFile

from lxml import etree as ET
import openpyxl
from openpyxl.utils import coordinate_to_tuple, get_column_letter
from openpyxl.worksheet.formula import ArrayFormula

from sheets import ARCHIVE
from worksheet_samples import value


def parse(data):
    return ET.fromstring(data, parser=ET.XMLParser(no_network=True, load_dtd=False, resolve_entities=False))


def part_name(archive, sheet):
    paths = {r.get('Id'): r.get('Target') for r in parse(archive.read('xl/_rels/workbook.xml.rels'))
             if r.get('Type', '').endswith('/worksheet')}
    tabs = parse(archive.read('xl/workbook.xml')).findall('./{*}sheets/{*}sheet')
    tab = next(t for t in tabs if t.get('name') == sheet)
    key = tab.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
    part = paths[key]
    path = part[1:] if part.startswith('/') else 'xl/' + part
    assert archive.getinfo(path).file_size <= 16 * 1024 * 1024
    return path


def modify(package, sheet, target, new_text):
    y, x = coordinate_to_tuple(target)
    stream = BytesIO()
    with ZipFile(BytesIO(package)) as src, ZipFile(stream, 'w') as dest:
        path = part_name(src, sheet)
        root = parse(src.read(path))
        data = root.find('{*}sheetData')
        ns = '{' + ET.QName(data).namespace + '}'
        row = next((r for r in data if int(r.get('r')) == y), None)
        if row is None:
            at = next((i for i, r in enumerate(data) if int(r.get('r')) > y), len(data))
            row = ET.Element(ns + 'row', r=str(y))
            data.insert(at, row)
        cell = next((c for c in row if c.get('r') == target), None)
        if cell is None:
            at = next((i for i, c in enumerate(row) if coordinate_to_tuple(c.get('r'))[1] > x), len(row))
            cell = ET.Element(ns + 'c', r=target)
            row.insert(at, cell)
        for child in list(cell):
            cell.remove(child)
        for key in ['s', 'cm', 'vm']:
            cell.attrib.pop(key, None)
        cell.set('t', 'inlineStr')
        ET.SubElement(ET.SubElement(cell, ns + 'is'), ns + 't').text = new_text
        for info in src.infolist():
            dest.writestr(info, ET.tostring(root, encoding='UTF-8', xml_declaration=True)
                          if info.filename == path else src.read(info))
    return stream.getvalue()


def reference(package):
    def load(cached):
        return openpyxl.load_workbook(BytesIO(package), data_only=cached, read_only=True, keep_links=False)
    main = load(False)
    tab = main.worksheets[0]
    if tab.max_row < 1000 or tab.max_column < 6:
        main.close()
        return None
    title = tab.title
    cache = load(True)
    with ZipFile(BytesIO(package)) as src:
        root = parse(src.read(part_name(src, title)))
    blanks = {cell.get('r') for cell in root.iterfind('.//{*}c[@t="str"]')
              if cell.find('{*}f') is not None and cell.find('{*}v') is not None and not cell.find('{*}v').text}
    rows = []
    formulas = {}
    def cells(t):
        return t.iter_rows(min_row=1, min_col=1, max_row=850, max_col=6)
    for y, (a, b) in enumerate(zip(cells(tab), cells(cache[title])), 1):
        row = []
        for x, (cell, saved) in enumerate(zip(a, b), 1):
            address = get_column_letter(x) + str(y)
            raw = cell.value
            if cell.data_type == 'f':
                if isinstance(raw, ArrayFormula):
                    raw = raw.text
                assert isinstance(raw, str) and raw.startswith('=')
                formulas[address] = raw[1:]
                if address in blanks:
                    raw = ''
                elif saved.value is not None:
                    raw = saved.value
            row.append(value(raw))
        rows.append(row)
    assert len(rows) == 850 and all(len(r) == 6 for r in rows)
    cache.close()
    main.close()
    return dict(sheet=title, rows=rows, formulas=formulas)


def main(path, out, sample):
    assert openpyxl.__version__ == '3.1.5'
    data = path.read_bytes()
    assert sha256(data).hexdigest() == ARCHIVE
    with tarfile.open(fileobj=BytesIO(data)) as tar:
        files = [f for f in tar if f.isfile() and
                 re.fullmatch(r'sample_data_200/spreadsheet/([^/]+)/1_\1_input.xlsx', f.name)]
        assert len(files) == 200
        count = 0
        for item in sorted(files, key=lambda f: (-f.size, f.name))[:20]:
            assert item.size <= 1024 * 1024
            src = tar.extractfile(item).read()
            spec = reference(src)
            if spec is None:
                continue
            (out / f'{count}.base.xlsx').write_bytes(src)
            for key, address in [('first', 'A1'), ('last', 'F850')]:
                text = '调整记录 ' + address
                changed = modify(src, spec['sheet'], address, text)
                expected = json.loads(json.dumps(spec))
                y, x = coordinate_to_tuple(address)
                assert expected['rows'][y-1][x-1] != text
                expected['rows'][y-1][x-1] = text
                expected['formulas'].pop(address, None)
                assert reference(changed) == expected
                (out / f'{count}.{key}.xlsx').write_bytes(changed)
            print(json.dumps(dict(key=item.name.split('/')[-2], source=sha256(src).hexdigest(), **spec),
                             separators=(',', ':'), allow_nan=False, ensure_ascii=False))
            count += 1
            if sample:
                break
        assert count == (1 if sample else 8)


if __name__ == '__main__':
    main(Path(sys.argv[1]), Path(sys.argv[2]), '--sample' in sys.argv[3:])
