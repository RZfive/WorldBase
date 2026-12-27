"""Read-only coordinate challenges from untouched CPython C, header and manual files."""
from collections import defaultdict
from pathlib import Path
import json
import sys
import tarfile

from method_owners import ARCHIVE, digest

TYPES = ('.c', '.h', '.rst')
PREFIX = 'Python-3.13.1/'


def sample(archive, output=None, far=False):
    assert digest(archive.read_bytes()) == ARCHIVE
    groups = defaultdict(list)
    with tarfile.open(archive, 'r:xz') as source:
        for entry in source:
            name = entry.name[len(PREFIX):]
            ext = Path(name).suffix
            if not entry.isfile() or not entry.name.startswith(PREFIX) or ext not in TYPES:
                continue
            if not 512 <= entry.size <= 128 * 1024 or any(c in name for c in ('..', ' ', '\\')):
                continue
            raw = source.extractfile(entry).read()
            try:
                text = raw.decode('utf-8')
            except UnicodeDecodeError:
                continue
            if '\r' in text or '\0' in text or text.startswith('\ufeff'):
                continue
            lines = text.split('\n')
            by_line = defaultdict(list)
            for n, line in enumerate(lines, 1):
                if line.strip() and len(line) <= 100:
                    by_line[line].append(n)
            # Nonblank anchors with more matches than fit in one short error.
            # The intended row and displacement are chosen without client data.
            repeated = sorted(n for ns in by_line.values() if len(ns) > 12 for n in ns)
            if not repeated:
                continue
            rank = digest(('shifted-v1/' + name).encode())
            target = repeated[int(rank[:8], 16) % len(repeated)]
            direction = 1 if int(rank[8], 16) % 2 else -1
            drift = 1 + int(rank[9:11], 16) % 12
            stale = target + direction * drift
            if stale < 1 or stale >= len(lines) or lines[target - 1] == lines[stale - 1]:
                continue
            groups[ext].append((rank, name, raw, target, stale))
    for ext in TYPES:
        usable = sorted(groups[ext])
        pool = usable[:48]
        if far:
            # A disjoint sensitivity check on shifts of 13–128 lines. The
            # candidate limit and distance rule were decided on the first set.
            pool = []
            for rank, name, raw, target, _ in usable[48:]:
                lines = raw.decode('utf-8').split('\n')
                direction = 1 if int(rank[11], 16) % 2 else -1
                stale = target + direction * (13 + int(rank[12:16], 16) % 116)
                if 1 <= stale < len(lines) and lines[target - 1] != lines[stale - 1]:
                    pool.append((rank, name, raw, target, stale))
        for i, (_, name, raw, target, stale) in enumerate(pool[:48]):
            key = 'source-' + str(i) + ext
            if output:
                with (output / key).open('xb') as fp:
                    fp.write(raw)
            yield dict(path=name, key=key, sha256=digest(raw), eligible=len(pool) if far else len(usable), target=target, stale=stale)


if __name__ == '__main__':
    for row in sample(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None, '--far' in sys.argv):
        print(json.dumps(row))
