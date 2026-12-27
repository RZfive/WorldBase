"""Sample source declarations without accessing problems, patches, or task labels."""

import ast
from collections import Counter
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tarfile

ROOTS = {"django/django": "django/", "pallets/flask": "src/flask/", "pytest-dev/pytest": "src/_pytest/"}
SOURCES = json.loads(Path(__file__).with_name("function-sources.json").read_text())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def declarations(text):
    funcs = (ast.FunctionDef, ast.AsyncFunctionDef)
    tree = ast.parse(text)
    counts = Counter(n.name for n in ast.walk(tree) if isinstance(n, funcs))
    options = []
    for outer in tree.body:
        for node in outer.body if isinstance(outer, ast.ClassDef) else [outer]:
            if not isinstance(node, funcs) or counts[node.name] != 1:
                continue
            if not re.fullmatch('[a-zA-Z_][a-zA-Z_0-9]*', node.name):
                continue
            start = min([d.lineno for d in node.decorator_list] + [node.lineno])
            options.append(dict(name=node.name, start=start, line=node.lineno, end=node.end_lineno))
    return options


def enclosing(text):
    """Include nested functions, not classes. Innermost ranges win."""
    spans = []
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            start = min([d.lineno for d in node.decorator_list] + [node.lineno])
            spans.append((start, node.end_lineno))
    return sorted(spans, key=lambda pair: (pair[1] - pair[0], -pair[0]))


def files(archive_root, output, count):
    used = set()
    for key, meta in list(SOURCES.items())[:count]:
        raw = (archive_root / (key + '.tgz')).read_bytes()
        assert sha(raw) == meta["archive"]
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as bundle:
            members = []
            for item in bundle:
                top, _, path = item.name.partition('/')
                if (not item.isfile() or not top.endswith('-' + meta['base'])
                        or not path.startswith(ROOTS[meta["repo"]]) or not path.endswith('.py')
                        or not (2048 <= item.size <= 256 * 1024)
                        or (meta['repo'], path) in used):
                    continue
                order = sha((meta["base"] + '/' + path).encode())
                members.append((order, path, item))
            selected = 0
            for _, path, item in sorted(members, key=lambda t: t[:2]):
                data = bundle.extractfile(item).read()
                try:
                    names = declarations(data.decode("utf-8"))
                except (UnicodeError, SyntaxError):
                    continue
                if len(names) < 5:
                    continue
                used.add((meta['repo'], path))
                idx = len(used) - 1
                with (output / f'{idx}.py').open('xb') as f:
                    f.write(data)
                queries = [names[(len(names) - 1) * j // 4] for j in range(5)]
                yield dict(key=key, path=path, input=sha(data), queries=queries, ranges=enclosing(data.decode("utf-8")))
                selected += 1
                if selected == 2:
                    break
            assert selected == 2, key


if __name__ == '__main__':
    assert sys.argv[3] in ('1', '22')
    for sample in files(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])):
        print(json.dumps(sample))
