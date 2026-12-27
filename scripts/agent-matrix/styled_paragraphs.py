"""Generate synthetic rich-text inputs and reopen both Office packages independently."""
import base64
from io import BytesIO
import json
from pathlib import Path
import sys
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / ".tmp/agent-matrix/office-python"))
import docx
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from lxml import etree as ET
import pptx
from pptx.util import Inches

# A tuple defines the before and expected text for ONE run. Ordinary
# strings are stable runs. Hyperlink labels have their own container in
# Word and their own run property in PowerPoint.
CASES = [
    ("status", ["Status: ", ("Pending", "Approved"), " • ", "Read policy"]),
    ("name", ["经办人 ", ("张明", "李倩"), "，", "查看原件", "。"]),
    ("amount", ["Budget ", ("$30.00", "$72.50"), " net of taxes"]),
    ("symbol", ["利率 ", ("3%", "5%"), "，风险等级 ", "A"]),
    ("quarter", [("Q1", "Q2"), " forecast • ", "Read policy", " • ", ("2024", "2025")]),
    ("payment", ["实付 ", ("¥20", "¥86"), "，", "查看原件", "，余款 ", ("¥5", "¥7")]),
    ("two-dates", ["From ", ("2025-01-14", "2025-04-11"), " through ", ("2025-02-06", "2025-06-30"), "."]),
    ("currency", [("EUR", "CNY"), " | ", "Read policy", " | ", ("390", "726"), " units"]),
    ("multilingual", [("北区", "西区"), " 与 ", "北美", " 负责人 ", ("张明", "李倩"), "，请确认"]),
    ("mixed", [("Open", "Closed"), " for ", "A & B", ", owner ", ("Eve", "Max"), "."]),
    ("versions", ["版本 ", ("v7", "v21"), " 见 ", "查看原件", "，地区 ", ("东京", "上海")]),
    ("repeat", [("A", "X"), " / ", ("B", "Y"), " / ", ("C", "Z")]),
    ("escape", [("A < B", "A & C"), " • ", "A & B", " • ", ("x > y", "y < z")]),
    ("count", [("12", "103"), " packages in ", "Dock D", ", ", ("3", "18"), " delayed"]),
    ("units", ["Limit ", ("9", "90"), " kg • ", "Read policy", " • ", ("42", "8"), " in stock"]),
    ("emoji", [("🌦️", "🌤️"), " 班次 ", "第 2 班", " 目的地 ", ("南港", "西站"), " ✈"]),
    ("rates", ["East ", ("8%", "12%"), " / ", "West ", ("13%", "7%"), " / ", "North ", ("9%", "6%")]),
    ("accents", [("café", "caffè"), " — ", "O'Brien", " — ", ("été", "hiver")]),
    ("catalog", ["SKU ", ("K1", "X8"), " • ", "Read policy", " • code ", ("A4", "B7"), " • ", ("red", "blue")]),
    ("single-char", [("甲方", "乙方"), "签", ("发", "收"), "于", ("7月", "9月")]),
    # Independent follow-ups at exact boundaries of an unchanged link.
    ("before-link", [("Review ", "Review current "), "Read policy", " now"]),
    ("after-link", ["打开 ", "查看原件", ("。", "先。")]),
    ("both-links", [("See ", "See the "), "Read policy", (" now", " online now")]),
    ("both-cjk", [("编号 ", "编号 国内 "), "查看原件", ("。", "后。")]),
]
LINKS = {"Read policy", "查看原件"}
PER_SLIDE = 5
TARGET = "https://example.invalid/terms?channel=local&v=2"


def values(parts, index):
    return [piece[index] if isinstance(piece, tuple) else piece for piece in parts]


def decorate(run, i, word):
    run.font.bold = i % 2 == 0
    run.font.italic = i % 3 == 1
    run.font.underline = i % 3 == 2
    run.font.size = (docx.shared.Pt if word else pptx.util.Pt)(13 + i % 4)
    rgb = docx.shared.RGBColor if word else pptx.dml.color.RGBColor
    run.font.color.rgb = rgb(20 + 10 * i, 65, 110 + 12 * i)


def prepare(kind):
    word = kind == 'docx'
    obj = docx.Document() if word else pptx.Presentation()
    if not word:
        obj.slide_width = Inches(13.33)
        obj.slide_height = Inches(7.5)
    ops = []
    for index, (label, parts) in enumerate(CASES):
        if word:
            p = obj.add_paragraph()
        else:
            if index % PER_SLIDE == 0:
                slide = obj.slides.add_slide(obj.slide_layouts[6])
                box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(11.3), Inches(5.5))
                frame = box.text_frame
                p = frame.paragraphs[0]
            else:
                p = frame.add_paragraph()
            p.space_after = pptx.util.Pt(20)
        for i, text in enumerate(values(parts, 0)):
            run = p.add_run()
            run.text = text
            decorate(run, i, word)
            if text in LINKS:
                if word:
                    rel = p.part.relate_to(TARGET, RT.HYPERLINK, is_external=True)
                    link = OxmlElement('w:hyperlink')
                    link.set(qn('r:id'), rel)
                    link.append(run._r)
                    p._p.append(link)
                else:
                    run.hyperlink.address = TARGET
        op = dict(op=kind + '_replace_text', expectBefore=''.join(values(parts, 0)),
                  afterText=''.join(values(parts, 1)), paragraphIndex=index if word else index % PER_SLIDE)
        if not word:
            op['slide'] = index // PER_SLIDE + 1
        ops.append(op)
    buf = BytesIO()
    obj.save(buf)
    return dict(source=base64.b64encode(buf.getvalue()).decode(), ops=ops)


def inspect(data, kind):
    raw = base64.b64decode(data, validate=True)
    assert len(raw) < 1024 * 1024
    word = kind == 'docx'
    with ZipFile(BytesIO(raw)) as book:
        assert len(book.namelist()) == len(set(book.namelist())) < 512
        assert sum(f.file_size for f in book.infolist()) < 8 * 1024 * 1024
        assert not book.testzip()
        parts = {n: book.read(n) for n in book.namelist()}
    if word:
        parsed = docx.Document(BytesIO(raw))
        visible = [p.text for p in parsed.paragraphs]
        edited = ['word/document.xml']
    else:
        parsed = pptx.Presentation(BytesIO(raw))
        visible = [p.text for slide in parsed.slides for shape in slide.shapes for p in shape.text_frame.paragraphs]
        edited = ['ppt/slides/slide%d.xml' % i for i in range(1, len(parsed.slides) + 1)]
    tag = 'w' if word else 'a'
    runs, links, structural = [], [], []
    for path in edited:
        root = ET.fromstring(parts.pop(path), ET.XMLParser(resolve_entities=False, no_network=True))
        ns = root.nsmap[tag]
        for p in root.iter('{%s}p' % ns):
            rtexts, labels = [], []
            for run in p.iter('{%s}r' % ns):
                text = ''.join(n.text or '' for n in run.findall('{%s}t' % ns))
                rtexts.append(text)
                if (word and run.getparent().tag == '{%s}hyperlink' % ns) or (
                        not word and run.find('.//{%s}hlinkClick' % ns) is not None):
                    labels.append(text)
            runs.append(rtexts)
            links.append(labels)
        for node in root.iter('{%s}t' % ns):
            node.text = None
            node.attrib.pop('{http://www.w3.org/XML/1998/namespace}space', None)
        structural.append(ET.tostring(root, method='c14n'))
    assert len(visible) == len(runs) == len(links) == len(CASES)
    return parts, structural, visible, runs, links


def score(kind, source, draft):
    other, shape, visible, runs, links = inspect(source, kind)
    other2, shape2, visible2, runs2, links2 = inspect(draft, kind)
    assert other == other2 and shape == shape2
    rows = []
    for i, (name, parts) in enumerate(CASES):
        before, expected = values(parts, 0), values(parts, 1)
        labels = [s for s in before if s in LINKS]
        assert visible[i] == ''.join(before) and runs[i] == before and links[i] == labels, name
        rows.append(dict(name=name, edits=sum(isinstance(v, tuple) for v in parts),
                         text=visible2[i] == ''.join(expected),
                         runs=runs2[i] == expected,
                         link=(links2[i] == labels) if labels else None))
    return dict(kind=kind, preserved=True, rows=rows)


if __name__ == '__main__':
    request = json.load(sys.stdin)
    output = score(**request) if 'draft' in request else prepare(request['kind'])
    json.dump(output, sys.stdout, ensure_ascii=False)
