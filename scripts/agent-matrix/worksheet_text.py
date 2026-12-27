"""Self-contained, generated XLSX text cells and their reference strings."""
from io import BytesIO
import json
from pathlib import Path
import sys
from zipfile import ZipFile

from lxml import etree as ET
import openpyxl

S = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
XML_SPACE = '{http://www.w3.org/XML/1998/namespace}space'


def inputs():
    yield 'ordinary', 'Pending 台账', None
    yield 'ordinary-formula', 'approved', '"approved"'
    yield 'ascii', 'x' * 32767, None
    yield 'chinese', '核对订单' * 8000, None
    yield 'escapes', 'A\t"\\<>&' * 4300, None
    yield 'unicode', '🍀e\u0301' * 8000, None
    yield 'rich', ' 收货 记录 ' * 4000, None
    yield 'shared', 'line ' * 6400, None
    yield 'cached', '件' * 32000, 'REPT("件",32000)'
    pieces = ['甲乙丙丁' * 48] * 36
    yield 'combined', ''.join(pieces), '&'.join('"' + v + '"' for v in pieces)


def text_element(parent, text):
    part = ET.SubElement(parent, S + 't')
    part.set(XML_SPACE, 'preserve')
    part.text = text


def build(base, name, value, formula):
    assert len(value.encode('utf-16-le')) // 2 <= 32767
    assert not formula or len(formula) + 1 <= 8192
    with ZipFile(BytesIO(base)) as z:
        files = {n: z.read(n) for n in z.namelist()}
    target = 'xl/worksheets/sheet1.xml'
    sheet = ET.fromstring(files[target])
    cell = sheet.find('.//{*}c[@r="C7"]')
    for n in list(cell):
        cell.remove(n)
    if formula:
        cell.set('t', 'str')
        ET.SubElement(cell, S + 'f').text = formula
        ET.SubElement(cell, S + 'v').text = value
    elif name == 'shared':
        cell.set('t', 's')
        ET.SubElement(cell, S + 'v').text = '0'
        sst = ET.Element(S + 'sst', count='1', uniqueCount='1')
        text_element(ET.SubElement(sst, S + 'si'), value)
        files['xl/sharedStrings.xml'] = ET.tostring(sst, encoding='UTF-8')
        for path, key, attrs in [
            ('[Content_Types].xml', 'Override', dict(PartName='/xl/sharedStrings.xml',
             ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml')),
            ('xl/_rels/workbook.xml.rels', 'Relationship', dict(Id='rId99', Type=DOC + 'sharedStrings',
             Target='sharedStrings.xml')),
        ]:
            xml = ET.fromstring(files[path])
            ET.SubElement(xml, '{' + ET.QName(xml).namespace + '}' + key, **attrs)
            files[path] = ET.tostring(xml, encoding='UTF-8')
    else:
        cell.set('t', 'inlineStr')
        inline = ET.SubElement(cell, S + 'is')
        if name == 'rich':
            for s in [value[:1], value[1:-2], value[-2:]]:
                text_element(ET.SubElement(inline, S + 'r'), s)
        else:
            text_element(inline, value)
    files[target] = ET.tostring(sheet, encoding='UTF-8')
    buf = BytesIO()
    with ZipFile(buf, 'w') as z:
        for n, content in files.items():
            z.writestr(n, content)
    result = buf.getvalue()
    for cached in [True, False]:
        wb = openpyxl.load_workbook(BytesIO(result), data_only=cached, keep_links=False)
        assert wb.active['C7'].value == (value if cached or not formula else '=' + formula)
        assert wb.active['D7'].value == 'outside-selection'
        wb.close()
    return result


def main(directory):
    assert openpyxl.__version__ == '3.1.5'
    wb = openpyxl.Workbook()
    wb.active.title = 'Records 核对'
    wb.active['C7'] = 'placeholder'
    wb.active['D7'] = 'outside-selection'
    wb.active.row_dimensions[7].hidden = True
    out = BytesIO()
    wb.save(out)
    for name, value, formula in inputs():
        file = directory / (name + '.xlsx')
        file.write_bytes(build(out.getvalue(), name, value, formula))
        print(json.dumps(dict(name=name, value=value, formula=formula), ensure_ascii=False))


if __name__ == '__main__':
    main(Path(sys.argv[1]))
