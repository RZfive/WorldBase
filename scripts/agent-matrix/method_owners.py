"""One repeated method name per eligible CPython library module, chosen without model outputs."""
import ast
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile


SOURCE = 'https://www.python.org/ftp/python/3.13.1/Python-3.13.1.tar.xz'
ARCHIVE = '9cf9427bee9e2242e3877dd0f6b641c1853ca461f39d6503ce260a59c80bf0d9'
PREFIX = 'Python-3.13.1/Lib/'
FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def candidates(text):
    tree = ast.parse(text)
    classes = [n for n in tree.body if isinstance(n, ast.ClassDef)]
    all_counts = Counter(n.name for n in ast.walk(tree) if isinstance(n, FUNCTION + (ast.ClassDef,)))
    methods = defaultdict(list)
    for cls in classes:
        if all_counts[cls.name] != 1 or not re.fullmatch('[A-Za-z_][A-Za-z_0-9]{0,63}', cls.name):
            continue
        local = Counter(n.name for n in cls.body if isinstance(n, FUNCTION))
        for node in cls.body:
            if not isinstance(node, FUNCTION) or local[node.name] != 1:
                continue
            if not re.fullmatch('[A-Za-z_][A-Za-z_0-9]{0,63}', node.name):
                continue
            start = min([d.lineno for d in node.decorator_list] + [node.lineno])
            methods[node.name].append(dict(
                symbol=cls.name + '.' + node.name, owner=cls.lineno, line=node.lineno,
                start=start, end=node.end_lineno))
    for name, rows in sorted(methods.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        if not (2 <= len(rows) == all_counts[name] <= 12):
            continue
        # Require an unambiguous mapping from text matches to direct method headers.
        pattern = re.compile(r'^\s*(?:async\s+)?def\s+' + name + r'\s*\(')
        hits = [i for i, line in enumerate(text.split('\n'), 1) if pattern.search(line)]
        if hits == [r['line'] for r in rows]:
            return name, rows


def collect(path, output):
    assert digest(path.read_bytes()) == ARCHIVE
    with tarfile.open(path, 'r:xz') as tar:
        # Read each entry once in archive order. Never unpack archive paths or run library code.
        number = 0
        for item in tar:
            if not item.isfile() or not item.name.startswith(PREFIX):
                continue
            name = item.name[len(PREFIX):]
            if not name.endswith('.py') or item.size > 256 * 1024 or 'test' in name.split('/') or 'tests' in name.split('/'):
                continue
            data = tar.extractfile(item).read()
            try:
                selected = candidates(data.decode('utf8'))
            except (SyntaxError, UnicodeError):
                continue
            if not selected:
                continue
            method, rows = selected
            key = f'{number}.py'
            with (output / key).open('xb') as f:
                f.write(data)
            print(json.dumps(dict(path=name, key=key, sha256=digest(data), method=method, rows=rows)))
            number += 1


if __name__ == '__main__':
    assert sys.version_info[:2] == (3, 9)
    collect(Path(sys.argv[1]), Path(sys.argv[2]))
