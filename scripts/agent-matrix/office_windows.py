"""Build reproducible paragraph sequences, not visual design examples."""
from pathlib import Path
import json
import sys

from office_paragraphs import parts, inspect
import docx
import pptx
from pptx.util import Inches

SCENARIOS = (
    ('small', 6, 2, 2),
    ('middle', 280, 151, 10),
    ('many', 825, 689, 25),
    ('mixed', 353, 300, 12),
    ('wide', 18, 13, 6),
)


def content(case, i, target):
    if i == target:
        return '结算记录 Target-Pending（核对后归档）'
    if case == 'wide' and i == 7:
        return ('跨页✨"\\\t' * 4400) + '分隔符' + ('e\u0301🙂 abc <&> ' * 1800)
    if case == 'mixed':
        return ('操作记录 C:\\初稿\\复核 "A&B" — 已送审 \t' * (2 + i % 3)) + ('🙂🗒️' * (i % 4))
    if case == 'many':
        return f'Desk {i:04d} / 费用核销'
    return f'分部 {i} - ' + 'Delivery details | 中文简报 ' * 4


def make(directory, case, n, target, step, kind):
    word = kind == 'docx'
    obj = docx.Document() if word else pptx.Presentation()
    for i in range(n):
        if not word:
            if i % step == 0:
                slide = obj.slides.add_slide(obj.slide_layouts[6])
                shape = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(8), Inches(5))
                frame = shape.text_frame
            if case == 'mixed' and i % 7 == 2:
                frame.add_paragraph()
            p = frame.add_paragraph()
        else:
            if case == 'mixed' and i % 7 == 2:
                obj.add_paragraph()
            if case == 'many' and i % 95 == 0:
                p = obj.add_table(rows=1, cols=1).cell(0, 0).paragraphs[0]
            else:
                p = obj.add_paragraph()
            if i % 31 == 0:
                p.style = 'Heading 2'
        value = content(case, i, target)
        if i == target:
            p.add_run().text = value[:9]
            p.add_run().text = value[9:]
        else:
            p.add_run().text = value
    path = directory / (case + '.' + kind)
    with path.open('xb') as f:
        obj.save(f)
    rows, empty = inspect(parts(path.read_bytes(), word)[1], word)
    assert len(rows) == n
    for i, row in enumerate(rows):
        assert row[2] == content(case, i, target)
    print(json.dumps(dict(name=path.name, kind=kind, target=target, empty=empty,
                          rows=[r[:3] for r in rows]), ensure_ascii=False))


if __name__ == '__main__':
    if sys.argv[1] == 'generate':
        root = Path(sys.argv[2])
        for scenario in SCENARIOS:
            for fmt in ['docx', 'pptx']:
                make(root, *scenario, fmt)
    else:
        assert sys.argv[1] == 'draft'
        src, dst = map(Path, sys.argv[2:])
        word = src.suffix == '.docx'
        old, pages = parts(src.read_bytes(), word)
        new, revised = parts(dst.read_bytes(), word)
        before, blanks = inspect(pages, word)
        after, current = inspect(revised, word)
        line = 'Target-Pending'
        wanted = [(p, i, t.replace(line, 'Approved')) for p, i, t, _ in before]
        assert sum(line in t for _, _, t, _ in before) == 1
        print(json.dumps(old == new and blanks == current and len(pages) == len(revised)
                         and [(p, i, t) for p, i, t, _ in after] == wanted))
