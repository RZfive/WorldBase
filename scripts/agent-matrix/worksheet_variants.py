"""Verify the three input files per SpreadsheetBench sample. No answer files."""
from io import BytesIO
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import tarfile

import openpyxl
from worksheet_samples import ARCHIVE, ArrayFormula, cached_empty_strings, sample, value

INPUT = re.compile(r'sample_data_200/spreadsheet/([^/]+)/([123])_\1_input.xlsx')


def observations(tab, cached, blank):
    """One reference row per populated coordinate, including uncached formulas."""
    cells = []
    for (r, c), cell in sorted(tab._cells.items()):
        if cell.value is None:
            continue
        original = cell.value
        formula = None
        if cell.data_type == "f":
            if isinstance(original, ArrayFormula):
                original = original.text
            if not isinstance(original, str) or not original.startswith("="):
                raise ValueError("unsupported formula type")
            formula = original[1:]
            result = cached.cell(r, c).value
            if cell.coordinate in blank:
                assert result in (None, "")
                original = ""
            elif result is not None:
                original = result
        cells.append([r, c, value(original), formula])
    return cells


def main(source, output, variant, limit):
    assert openpyxl.__version__ == "3.1.5"
    raw = source.read_bytes()
    assert sha256(raw).hexdigest() == ARCHIVE
    with tarfile.open(fileobj=BytesIO(raw)) as bundle:
        pairs = [(i, INPUT.fullmatch(i.name)) for i in bundle if i.isfile()]
        selected = [(i, hit[1]) for i, hit in pairs if hit and hit[2] == variant]
        assert len(selected) == len({key for i, key in selected}) == 200
        for index, (item, key) in enumerate(sorted(selected, key=lambda pair: (-pair[0].size, pair[0].name))[:limit]):
            assert 0 < item.size <= 1024 * 1024
            file = bundle.extractfile(item).read()
            with (output / f"{index}.xlsx").open("xb") as f:
                f.write(file)
            book = openpyxl.load_workbook(BytesIO(file), keep_links=False)
            cache = openpyxl.load_workbook(BytesIO(file), data_only=True, keep_links=False)
            assert book.sheetnames == cache.sheetnames
            empty = cached_empty_strings(file)
            windows = [sample(tab, cache[tab.title], empty[tab.title]) for tab in book.worksheets]
            all_cells = [observations(tab, cache[tab.title], empty[tab.title]) for tab in book.worksheets]
            with (output / f"{index}.json").open("x", encoding="utf-8") as ref:
                json.dump(all_cells, ref, allow_nan=False)
            print(json.dumps(dict(key=key, variant=int(variant), input=sha256(file).hexdigest(),
                                  sheets=book.sheetnames, cases=windows), allow_nan=False))
            book.close()
            cache.close()


if __name__ == "__main__":
    assert sys.argv[3] in ("1", "2", "3") and sys.argv[4] in ("5", "200")
    main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], int(sys.argv[4]))
