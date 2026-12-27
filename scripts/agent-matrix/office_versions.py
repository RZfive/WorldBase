"""Generate matched Office copies. An independent XML reader checks each change."""
import contextlib
import io
import json
from pathlib import Path
import sys
from zipfile import ZipFile

import office_windows as windows
from office_paragraphs import inspect, parts

original = windows.content


def version(base, position):
    def content(case, i, target):
        value = original(case, i, target)
        return '改' + value[1:] if i == position else value
    windows.content = content
    try:
        with contextlib.redirect_stdout(io.StringIO()) as text:
            windows.make(*base)
        return json.loads(text.getvalue())
    finally:
        windows.content = original


def main(root):
    for name in ['base', 'same', 'first', 'last']:
        (root / name).mkdir()
    for scenario in windows.SCENARIOS[1:]:
        for kind in ['docx', 'pptx']:
            record = version((root / 'base', *scenario, kind), None)
            name = record['name']
            src = (root / 'base' / name).read_bytes()
            # Change only the archive comment. The paragraph stream has not changed.
            other = root / 'same' / name
            other.write_bytes(src)
            with ZipFile(other, 'a') as archive:
                archive.comment = b'new container, same paragraphs'
            assert other.read_bytes() != src
            rows, empty = inspect(parts(other.read_bytes(), kind == 'docx')[1], kind == 'docx')
            assert [r[:3] for r in rows] == record['rows'] and empty == record['empty']
            for key, pos in [('first', 0), ('last', len(rows) - 1)]:
                updated = version((root / key, *scenario, kind), pos)
                expected = json.loads(json.dumps(record))
                value = expected['rows'][pos][2]
                assert value and not value.startswith('改')
                expected['rows'][pos][2] = '改' + value[1:]
                assert updated == expected
            print(json.dumps(record, ensure_ascii=False))


if __name__ == '__main__':
    main(Path(sys.argv[1]))
