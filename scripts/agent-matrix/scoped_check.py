"""Independent reconstruction of every expected insertion, without executing a module."""
import ast
import json
from pathlib import Path
import sys
import tarfile

from method_owners import ARCHIVE, PREFIX, digest


def validate(archive, file):
    assert digest(archive.read_bytes()) == ARCHIVE
    records = [json.loads(row) for row in file.read_text().splitlines()]
    by_path = {r['path']: r for r in records}
    assert len(by_path) == len(records) == 308
    large = 0
    with tarfile.open(archive, 'r:xz') as z:
        for item in z:
            if not item.name.startswith(PREFIX):
                continue
            r = by_path.pop(item.name[len(PREFIX):], None)
            if not r:
                continue
            data = z.extractfile(item).read()
            assert digest(data) == r['sha256']
            text = data.decode('utf8')
            original = ast.parse(text)
            target = r['symbol'].split('.')
            hits = [f for c in original.body if isinstance(c, ast.ClassDef) and c.name == target[0]
                    for f in c.body if isinstance(f, (ast.FunctionDef, ast.AsyncFunctionDef)) and f.name == target[1]]
            assert len(hits) == 1 and hits[0].lineno == r['line']
            copy = text.splitlines(keepends=True)
            line = hits[0].lineno - 1
            indent = copy[line][:hits[0].col_offset]
            assert indent.strip() == ''
            copy.insert(line, indent + '# Reviewed entry point.\n')
            copy.insert(0, '# File header added after inspection.\n')
            updated = ''.join(copy)
            assert ast.dump(original) == ast.dump(ast.parse(updated))
            assert digest(updated.encode()) == r['output']
            assert (len(updated.encode()) > 65536) == r['large']
            large += r['large']
    assert not by_path
    print(len(records), 'exact, unchanged syntax trees,', large, 'over 64 KiB')


if __name__ == '__main__':
    assert sys.version_info[:2] == (3, 9)
    validate(Path(sys.argv[1]), Path(sys.argv[2]))
