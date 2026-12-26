"""Reopen small native deliverables without using WorldBase's own parser."""

import io
import json
from pathlib import Path
import sys
import zipfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / ".tmp/agent-matrix/office-python"))


def inspect(kind, data):
    # The CLI can only create one local product. Never extract its archive,
    # fetch relationships, follow macros, or evaluate spreadsheet formulas.
    if not data or len(data) > 65536:
        raise ValueError("size")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        parts = z.infolist()
        if (len(parts) > 256 or sum(p.file_size for p in parts) > 4 * 1024 * 1024
                or len(set(z.namelist())) != len(parts) or z.testzip()):
            raise ValueError("invalid package")
        from lxml import etree

        for part in parts:
            name = part.filename
            if name.startswith("/") or ".." in Path(name).parts or name.endswith(".bin"):
                raise ValueError("unexpected package entry")
            if not name.endswith((".xml", ".rels")):
                continue
            raw = z.read(part)
            if b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
                raise ValueError("unexpected declaration")
            root = etree.fromstring(raw, etree.XMLParser(resolve_entities=False, no_network=True))
            if name.endswith(".rels") and any(p.get("TargetMode") == "External" for p in root):
                raise ValueError("external link")
    if kind == "xlsx":
        from openpyxl import load_workbook
        book = load_workbook(io.BytesIO(data), data_only=False, keep_links=False)
        result = []
        for sheet in book:
            if sheet.max_column > 100 or sheet.max_row > 500:
                raise ValueError("sheet bounds")
            rows = []
            for row in sheet.iter_rows():
                if any(c.data_type in ("e", "f") for c in row):
                    raise ValueError("formula or error in literal data")
                rows.append([c.value for c in row])
            result.append([sheet.title, rows])
        return result
    if kind == "docx":
        from docx import Document
        from docx.oxml.ns import qn
        from docx.opc.constants import RELATIONSHIP_TYPE as RT
        doc = Document(io.BytesIO(data))
        if doc.tables:
            raise ValueError("unexpected tables")
        result = []
        for paragraph in doc.paragraphs:
            style = paragraph.style.name
            num = paragraph._p.find(".//" + qn("w:numId"))
            if num is not None:
                ident = num.get(qn("w:val"))
                # Require an actual package part and a resolved bullet
                # definition. A decimal list or an orphaned numId won't do.
                numbering = doc.part.part_related_by(RT.NUMBERING).element
                instance = next(n for n in numbering.findall(qn("w:num"))
                                if n.get(qn("w:numId")) == ident)
                ref = instance.find(qn("w:abstractNumId")).get(qn("w:val"))
                definition = next(n for n in numbering.findall(qn("w:abstractNum"))
                                  if n.get(qn("w:abstractNumId")) == ref)
                depth = paragraph._p.find(".//" + qn("w:ilvl"))
                level = depth.get(qn("w:val")) if depth is not None else "0"
                entry = next(lvl for lvl in definition.findall(qn("w:lvl"))
                             if lvl.get(qn("w:ilvl")) == level)
                if entry.find(qn("w:numFmt")).get(qn("w:val")) != "bullet":
                    raise ValueError("expected a bullet list")
                style = "Bullet"
            elif paragraph.runs and all(r.bold for r in paragraph.runs):
                style = "Bold"
            result.append([style, paragraph.text])
        return result
    if kind in ("pptx", "pptx-layout"):
        from pptx import Presentation
        deck = Presentation(io.BytesIO(data))
        if kind == "pptx-layout":
            # Additional offline regression for our writer. Keep the live
            # text-and-order rubric identical across all historical builds.
            result = []
            for slide in deck.slides:
                title = slide.shapes.title
                if title is None or not title.text or not title.is_placeholder:
                    raise ValueError("missing slide title placeholder")
                body = [s for s in slide.shapes if s.has_text_frame and s.shape_id != title.shape_id]
                if len(body) != 1 or title.top + title.height > body[0].top:
                    raise ValueError("missing or overlapping body")
                for shape in (title, body[0]):
                    if (shape.left < 0 or shape.top < 0 or shape.width <= 0 or shape.height <= 0
                            or shape.left + shape.width > deck.slide_width
                            or shape.top + shape.height > deck.slide_height):
                        raise ValueError("shape bounds")
                result.append([title.text, [p.text for p in body[0].text_frame.paragraphs]])
            return result
        return [[p.text for shape in s.shapes if shape.has_text_frame
                 for p in shape.text_frame.paragraphs if p.text] for s in deck.slides]
    raise ValueError("unknown kind")


if __name__ == "__main__":
    try:
        print(json.dumps(inspect(sys.argv[1], sys.stdin.buffer.read(65537))))
    except (ImportError, ModuleNotFoundError):
        sys.exit(2)
    except Exception:
        sys.exit(1)
