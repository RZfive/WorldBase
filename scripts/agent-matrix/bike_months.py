"""Daily data from H. Fanaee-T (2013), UCI Bike Sharing, CC BY 4.0.
https://doi.org/10.24432/C5W894. Create a styled monthly template for
each month and verify CLI drafts independently, without loading them into Calc.
"""
import csv
from datetime import datetime
from hashlib import sha256
from io import BytesIO, StringIO
import json
from pathlib import Path
import re
import sys
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED

import openpyxl
from openpyxl.styles import Font, PatternFill

from formula_calc import run_engine

SOURCE = 'https://archive.ics.uci.edu/static/public/275/bike+sharing+dataset.zip'
ARCHIVE = 'b70182d0d0508e9abbb79306ce5c0cec34869000f8220175ac83d11dbe845401'
TAB = 'Daily 明细'
FIXED = datetime(2013, 12, 20)


def months(path):
    assert openpyxl.__version__ == '3.1.5'
    assert sha256(path.read_bytes()).hexdigest() == ARCHIVE
    with ZipFile(path) as z:
        data = z.read('day.csv').decode('utf8')
    by_month = {}
    for n, r in enumerate(csv.DictReader(StringIO(data)), 1):
        assert int(r['instant']) == n
        assert int(r['casual']) + int(r['registered']) == int(r['cnt'])
        by_month.setdefault(r['dteday'][:7], []).append(r)
    assert len(by_month) == 24 and n == 731
    return by_month


def values(r):
    return [r['instant'].zfill(6), r['dteday'], r['workingday'] == '1', int(r['casual']),
            int(r['registered']), float(r['hum']), '=ID-' + r['instant'], None]


def template(month, count):
    book = openpyxl.Workbook()
    book.properties.created = FIXED
    tab = book.active
    tab.title = TAB
    tab.merge_cells('B2:K2')
    tab['B2'] = month + ' / Bike Sharing'
    tab['B2'].font = Font(b=True, size=14)
    tab.freeze_panes = 'C7'
    tab.column_dimensions['I'].hidden = True
    tab.row_dimensions[15].hidden = True
    for j, label in enumerate(['ID', 'Date', 'Working', 'Casual', 'Registered', 'Humidity',
                               'Literal ID', 'Old flag', 'Total', 'Check'], 2):
        tab.cell(6, j, label).font = Font(b=True)
    fill = PatternFill('solid', fgColor='D2EFEB')
    for i in range(7, count + 7):
        for j in range(2, 11):
            cell = tab.cell(i, j, 'pending')
            if i % 2 == 0:
                cell.fill = fill
        tab[f'B{i}'].number_format = '@'
        tab[f'G{i}'].number_format = '0.00%'
        tab[f'J{i}'].number_format = '#,##0'
        tab[f'K{i}'] = f'=J{i}-E{i}'
    tab.auto_filter.ref = f'B6:K{count+6}'
    other = book.create_sheet('Reference')
    other['A1'] = 'Unchanged'
    other['C2'] = '=2+2'
    other.sheet_state = 'hidden'
    raw = BytesIO()
    book.save(raw)
    book.close()
    # Fix ZIP and workbook timestamps so independent runs use identical bytes.
    stable = BytesIO()
    with ZipFile(raw) as before, ZipFile(stable, 'w') as after:
        for name in sorted(before.namelist()):
            info = before.getinfo(name)
            data = before.read(name)
            if name == 'docProps/core.xml':
                data = re.sub(rb'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', b'2013-12-20T00:00:00Z', data)
            info.date_time = FIXED.timetuple()[:6]
            after.writestr(info, data, compress_type=ZIP_DEFLATED)
    return stable.getvalue()


def prepare(root, records):
    for key, rows in records.items():
        src = template(key, len(rows))
        (root / (key + '.xlsx')).write_bytes(src)
        print(json.dumps(dict(month=key, source=sha256(src).hexdigest(), sheet=TAB,
                              values=[values(r) for r in rows]), ensure_ascii=False))


def check_style(a, b):
    assert (a.title, a.sheet_state, a.freeze_panes, a.auto_filter.ref) == (
        b.title, b.sheet_state, b.freeze_panes, b.auto_filter.ref)
    assert str(a.merged_cells) == str(b.merged_cells)
    assert a.max_row == b.max_row and a.max_column == b.max_column
    for attrs in ['row_dimensions', 'column_dimensions']:
        def hidden(ws):
            return {n for n, v in getattr(ws, attrs).items() if v.hidden}
        assert hidden(a) == hidden(b)
    for row in a.iter_rows():
        for cell in row:
            other = b[cell.coordinate]
            assert cell.style_id == other.style_id
            if a.title == TAB and 7 <= cell.row and 2 <= cell.column <= 10:
                continue
            assert (cell.value, cell.data_type) == (other.value, other.data_type)


def check(root, records):
    clean = openpyxl.Workbook()
    clean.remove(clean.active)
    counts = []
    for key, rows in records.items():
        src = (root / (key + '.xlsx')).read_bytes()
        assert src == template(key, len(rows))
        original = openpyxl.load_workbook(BytesIO(src), keep_links=False)
        draft = openpyxl.load_workbook(root / (key + '-draft.xlsx'), keep_links=False)
        assert original.sheetnames == draft.sheetnames == [TAB, 'Reference']
        for title in original.sheetnames:
            check_style(original[title], draft[title])
        tab = draft[TAB]
        target = clean.create_sheet(key)
        for i, r in enumerate(rows, 7):
            for j, expected in enumerate(values(r), 2):
                cell = tab.cell(i, j)
                if type(expected) in (int, float):
                    assert cell.data_type == 'n' and type(cell.value) in (int, float)
                else:
                    assert cell.data_type != 'f' and type(cell.value) is type(expected)
                assert cell.value == expected, (key, cell.coordinate)
            # Rebuild only validated local numeric sums in a fresh workbook.
            assert tab[f'J{i}'].value == f'=SUM(E{i}:F{i})'
            assert tab[f'K{i}'].value == f'=J{i}-E{i}'
            for col in ('E', 'F', 'J', 'K'):
                target[f'{col}{i}'] = tab[f'{col}{i}'].value
        original.close()
        draft.close()
        counts.append(dict(month=key, rows=len(rows), values=len(rows)*8, total=sum(int(r['cnt']) for r in rows)))
    with tempfile.TemporaryDirectory(prefix='wb-bikes-', dir='/private/tmp') as stage:
        base = Path(stage)
        out = base / 'out'
        out.mkdir()
        clean.save(base / 'check.xlsx')
        clean.close()
        book = run_engine(base / 'check.xlsx', out)
        for key, rows in records.items():
            for i, r in enumerate(rows, 7):
                assert book[key][f'J{i}'].value == int(r['cnt'])
                assert book[key][f'K{i}'].value == int(r['registered'])
        book.close()
    print(json.dumps(counts))


if __name__ == '__main__':
    action, folder, source = sys.argv[1:4]
    entries = months(Path(source))
    if '--sample' in sys.argv:
        entries = {k: entries[k] for k in ['2011-01', '2012-02']}
    {'prepare': prepare, 'check': check}[action](Path(folder), entries)
