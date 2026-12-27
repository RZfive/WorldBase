"""Load a fixed list of Go modules. Never extract or import an archive member."""
import json
from pathlib import Path
import re
import sys

from hard_code import DIGEST, REVISION
from public_cases import archive, member

PROJECTS = """alphametics beer-song book-store bottle-song bowling connect dnd-character
dominoes error-handling food-chain forth hexadecimal kindergarten-garden matrix octal
paasio palindrome-products pig-latin poker pov protein-translation react robot-simulator
say scale-generator simple-linked-list sublist transpose tree-building trinary two-bucket
variable-length-quantity word-search wordy zebra-puzzle""".split()


def modules(root):
    with archive(root / "polyglot.tar.gz", DIGEST) as bundle:
        for name in PROJECTS:
            prefix = f"polyglot-benchmark-{REVISION}/go/exercises/practice/{name}/"
            files = {}
            for path in bundle.getnames():
                if not path.startswith(prefix):
                    continue
                filename = path[len(prefix):]
                if filename == 'go.mod' or re.fullmatch(r"[\w-]+\.go", filename):
                    files[filename] = member(bundle, path).decode("utf8")
            assert re.fullmatch(r"module [\w-]+\s+go 1\.18\s*", files["go.mod"]), name
            assert any("func Test" in v for f, v in files.items() if f.endswith("_test.go")), name
            starter, = [f for f, v in files.items() if not f.endswith("_test.go") and "panic(" in v]
            example = member(bundle, prefix + ".meta/example.go").decode("utf8")
            yield dict(name=name, files=files, source=starter, example=example)


if __name__ == "__main__":
    json.dump(list(modules(Path(sys.argv[1]))), sys.stdout)
