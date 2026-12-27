"""Load fixed sources, without extracting repository wrappers or build scripts."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import tarfile

ARCHIVE = "331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f"
PREFIX = "polyglot-benchmark-7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f/java/exercises/practice/"


def load(path):
    assert sha256(path.read_bytes()).hexdigest() == ARCHIVE
    projects = {}
    with tarfile.open(path) as tf:
        for m in tf:
            if not m.isfile() or not m.name.startswith(PREFIX) or not m.name.endswith('.java'):
                continue
            name, rest = m.name[len(PREFIX):].split('/', 1)
            project = projects.setdefault(name, dict(starter={}, reference={}, tests={}))
            assert '..' not in rest.split('/') and m.size < 512 * 1024
            if rest.startswith('.meta/src/reference/java/'):
                bucket = project['reference']
                dst = 'src/main/java/' + rest[len('.meta/src/reference/java/'):]
            elif rest.startswith('src/main/java/'):
                bucket, dst = project['starter'], rest
            else:
                assert rest.startswith('src/test/java/')
                bucket, dst = project['tests'], rest
            assert dst not in bucket
            bucket[dst] = tf.extractfile(m).read().decode('utf-8')
    assert len(projects) == 47
    for project in projects.values():
        assert all(project.values())
        assert set(project['starter']) <= set(project['reference'])
    return projects


if __name__ == '__main__':
    print(json.dumps(load(Path(sys.argv[1])), sort_keys=True))
