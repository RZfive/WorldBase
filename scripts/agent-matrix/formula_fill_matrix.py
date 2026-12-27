"""Independent two-axis translation check on a generated XLSX. No model, no calculation."""

from base64 import b64decode, b64encode
from io import BytesIO
import json
import sys

from openpyxl import Workbook, load_workbook
from openpyxl.formula.translate import Translator
from openpyxl.styles import Font

TEMPLATES = [
    'SUM($A2:B$5,Z1:$AB$12)',
    'IF(Q1!$A1="","A1",Q1!B2)',
    """IF('O''Brien 1'!A1=0,"Q1!B2",'O''Brien 1'!$B2)""",
    'SUM(数据!A:B,数据!$C:D,数据!$1:5)',
    'LOG10(MAX(A1,$B$1))+1.25E-6',
    'IF(A2="B3""Q4",B2&"A3",C2)',
    'SUM(AA1:AC4)/COUNT($BA$1:BC6)',
    'ROUND($A9*B$2-$C$1,2)',
]


def edits():
    for i, expression in enumerate(TEMPLATES):
        row = 110 + i * 10
        yield dict(op='xlsx_fill_formula', sheet='Output', range=f'Z{row}:AX{row + 9}', formula=expression)


def source():
    work = Workbook()
    sheet = work.active
    sheet.title = 'Output'
    sheet.freeze_panes = 'C5'
    sheet.merge_cells('A24:E24')
    sheet['A24'] = 'Control'
    sheet['A1'] = 99
    sheet['C11'] = '=A1+52'
    sheet['Z110'].font = Font(bold=True)
    sheet['AX189'].number_format = '0.0000'
    for i, name in enumerate(['Q1', "O'Brien 1", '数据']):
        tab = work.create_sheet(name)
        tab['A1'] = i + 1
    tab.sheet_state = 'hidden'
    data = BytesIO()
    work.save(data)
    return dict(xlsx=b64encode(data.getvalue()).decode('ascii'), ops=list(edits()))


def verify(draft):
    work = load_workbook(BytesIO(b64decode(draft, validate=True)), keep_links=False)
    assert work.sheetnames == ['Output', 'Q1', "O'Brien 1", '数据']
    sheet = work['Output']
    assert sheet.freeze_panes == 'C5' and str(sheet.merged_cells) == 'A24:E24'
    assert sheet['A24'].value == 'Control' and sheet['A1'].value == 99 and sheet['C11'].value == '=A1+52'
    assert sheet['Z110'].font.bold and sheet['AX189'].number_format == '0.0000'
    assert work['数据'].sheet_state == 'hidden'
    assert [tab['A1'].value for tab in work.worksheets[1:]] == [1, 2, 3]
    count = 0
    for op in edits():
        area = op['range']
        translator = Translator('=' + op['formula'], origin=area.split(':')[0])
        for row in sheet[area]:
            for cell in row:
                assert cell.data_type == 'f' and cell.value == translator.translate_formula(cell.coordinate), cell.coordinate
                count += 1
    assert sum(cell.data_type == 'f' for cell in sheet._cells.values()) == count + 1
    return dict(rectangles=len(TEMPLATES), formulas=count)


if __name__ == '__main__':
    data = json.load(sys.stdin)
    print(json.dumps(source() if data is None else verify(data)))
