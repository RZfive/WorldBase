"""Independent worksheet layout reference from the first 200 public inputs."""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import sys
import tarfile

import openpyxl
from openpyxl.utils import column_index_from_string, get_column_letter
from sheets import ARCHIVE


def spans(numbers, labels):
    result = []
    for n in sorted(set(numbers)):
        if result and result[-1][1] + 1 == n:
            result[-1][1] = n
        else:
            result.append([n, n])
    return [f'{labels(start)}:{labels(end)}' for start, end in result]


def checks(sheet):
    merges = sorted((m.min_row, m.min_col, m.max_row, m.max_col) for m in sheet.merged_cells.ranges)
    hidden_rows = sorted(r for r, data in sheet.row_dimensions.items() if data.hidden)
    hidden_cols = []
    for col, data in sheet.column_dimensions.items():
        if data.hidden:
            index = column_index_from_string(col)
            hidden_cols.extend(range(data.min or index, (data.max or index) + 1))
    starts = [(1, 1)]
    if merges:
        # The first merged area's last cell may be far from the top-left.
        starts.append(merges[0][2:])
    if hidden_rows or hidden_cols:
        starts.append((hidden_rows[0] if hidden_rows else 1, min(hidden_cols, default=1)))
    # Exercise the sheet-wide default on rows beyond every defined row.
    # Do not infer default-row visibility from an empty cell value.
    last_defined = max([sheet.max_row, *sheet.row_dimensions])
    default_probe = (last_defined + 1, 1)
    if sheet.sheet_format.zeroHeight and last_defined <= 1048572:
        starts.append(default_probe)
    result = []
    for y, x in dict.fromkeys(starts):
        last_row, last_col = min(y+3, 1048576), min(x+4, 16384)
        area = f'{get_column_letter(x)}{y}:{get_column_letter(last_col)}{last_row}'
        merged = sorted(f'{get_column_letter(c)}{r}:{get_column_letter(d)}{s}'
                        for r, c, s, d in merges
                        if r <= last_row and c <= last_col and s >= y and d >= x)
        rows = [r for r in hidden_rows if y <= r <= last_row]
        if sheet.sheet_format.zeroHeight and (y, x) == default_probe:
            rows = list(range(y, last_row + 1))
        cols = set(c for c in hidden_cols if x <= c <= last_col)
        result.append(dict(range=area, visibility=sheet.sheet_state, merged_ranges=merged,
                           start=[y, x], shape=[last_row - y + 1, last_col - x + 1],
                           default_probe=bool(sheet.sheet_format.zeroHeight and (y, x) == default_probe),
                           hidden_rows=spans(rows, str), hidden_columns=spans(cols, get_column_letter),
                           hidden_row_count=len(rows), hidden_column_count=len(cols)))
    return result


def main(path, directory, limit):
    assert openpyxl.__version__ == '3.1.5'
    data = path.read_bytes()
    assert sha256(data).hexdigest() == ARCHIVE
    with tarfile.open(fileobj=BytesIO(data)) as tar:
        files = [f for f in tar if f.isfile() and
                 re.fullmatch(r'sample_data_200/spreadsheet/([^/]+)/1_\1_input.xlsx', f.name)]
        assert len(files) == 200
        for i, item in enumerate(sorted(files, key=lambda f: (-f.size, f.name))[:limit]):
            assert item.size <= 1024 * 1024
            payload = tar.extractfile(item).read()
            target = directory / f'{i}.xlsx'
            with target.open('xb') as f:
                f.write(payload)
            wb = openpyxl.load_workbook(BytesIO(payload), keep_links=False)
            groups = [dict(sheet=sheet.title, visibility=sheet.sheet_state, cases=checks(sheet))
                      for sheet in wb.worksheets]
            print(json.dumps(dict(input=sha256(payload).hexdigest(), key=item.name.split('/')[-2], groups=groups)))
            wb.close()


if __name__ == '__main__':
    assert sys.argv[3] in ('5', '200')
    main(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))
