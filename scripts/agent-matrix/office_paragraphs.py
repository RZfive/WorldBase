"""Independent XML reader for frozen, public python-docx and python-pptx fixtures.

Extract only Office bytes to numeric names in the caller's new temporary directory.
Do not execute package code, follow relationships outside the zip, or fetch media.
"""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import posixpath
import re
import sys
import tarfile
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / ".tmp/agent-matrix/office-python"))
from lxml import etree as ET

ARCHIVES = {
    'python-docx-v1.2.0.tar.gz': 'a0ddaa6b69027590db0813a6e8f1b84426770e59b6c00096483f04ce90b6672f',
    'python-pptx-v1.0.2.tar.gz': '1eddfbb81fa264345a205f53714d0ee0c544bada7d7e866b8d531bc7d4a30989',
}
W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
RID = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'


def tree(buf):
    return ET.fromstring(buf, ET.XMLParser(no_network=True, load_dtd=False, resolve_entities=False))


def parts(data, word):
    with ZipFile(BytesIO(data)) as book:
        assert len(book.namelist()) == len(set(book.namelist())) < 2048
        assert sum(f.file_size for f in book.infolist()) < 64 * 1024 * 1024
        raw = {n: book.read(n) for n in book.namelist()}
    if word:
        paths = ['word/document.xml']
    else:
        rels = {e.get('Id'): e.get('Target') for e in tree(raw['ppt/_rels/presentation.xml.rels'])
                if e.get('TargetMode') != 'External'}
        paths = [posixpath.normpath(posixpath.join('ppt', rels[slide.get(RID)])).lstrip('/')
                 for slide in tree(raw['ppt/presentation.xml']).findall('{*}sldIdLst/{*}sldId')]
    pages = [tree(raw.pop(name)) for name in paths]
    return raw, pages


def text(p, word, revise=False):
    result = []
    ns = W if word else A
    for e in p.iter():
        if e.tag == ns + 't':
            part = e.text or ''
            if revise and e.getparent().tag == ns + 'r':
                # Hold field values, tags and all separators fixed. Change
                # one ASCII letter per editable run, including after breaks.
                part = re.sub(r'[A-Za-z]', lambda m: m[0].swapcase(), part, count=1)
            result.append(part)
        elif word and e.getparent().tag == W + 'r':
            if e.tag == W + 'tab':
                result.append('\t')
            elif e.tag == W + 'cr' or (e.tag == W + 'br' and e.get(W + 'type', 'textWrapping') == 'textWrapping'):
                result.append('\n')
        elif not word and e.tag == A + 'br':
            result.append('\n')
    return ''.join(result)


def inspect(pages, word):
    rows, empty = [], 0
    for number, page in enumerate(pages, 1):
        for index, p in enumerate(page.iter((W if word else A) + 'p')):
            before = text(p, word)
            if before.strip():
                rows.append([number, index, before, text(p, word, revise=True)])
            else:
                empty += 1
    return rows, empty


def verify(src, draft, word):
    other, originals = parts(src, word)
    current, revised = parts(draft, word)
    old, _ = inspect(originals, word)
    new, _ = inspect(revised, word)
    located = {(n, i): s for n, i, s, _ in new}

    def structural(pages):
        for page in pages:
            for e in page.iter((W if word else A) + 't'):
                e.text = None
                e.attrib.pop('{http://www.w3.org/XML/1998/namespace}space', None)
        return [ET.tostring(page, method='c14n') for page in pages]

    return dict(unchanged=other == current and structural(originals) == structural(revised),
                delivered=len(new),
                matched=sum(located.get((n, i)) == expected for n, i, _, expected in old))


def prepare(root, output):
    index = 0
    for filename, expected in ARCHIVES.items():
        path = root / filename
        assert sha256(path.read_bytes()).hexdigest() == expected
        with tarfile.open(path) as archive:
            for member in sorted(archive, key=lambda v: v.name):
                if not member.isfile() or not member.name.endswith(('.docx', '.pptx')):
                    continue
                assert 0 < member.size < 4 * 1024 * 1024
                src = archive.extractfile(member).read()
                kind = member.name[-4:]
                word = kind == 'docx'
                with (output / f'{index}.{kind}').open('xb') as f:
                    f.write(src)
                _, pages = parts(src, word)
                rows, empty = inspect(pages, word)
                print(json.dumps(dict(key=member.name, input=sha256(src).hexdigest(), kind=kind,
                                      pages=len(pages), rows=rows, empty=empty)))
                index += 1
    assert index == 114


if __name__ == '__main__':
    if sys.argv[1] == 'prepare':
        prepare(*map(Path, sys.argv[2:]))
    else:
        assert sys.argv[1] == 'verify'
        src, dst = map(Path, sys.argv[2:])
        print(json.dumps(verify(src.read_bytes(), dst.read_bytes(), src.suffix == '.docx')))
