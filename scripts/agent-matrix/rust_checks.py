"""A fixed subset of single-library Rust exercises without external dependencies."""
import json
from pathlib import Path
import re
import sys

from hard_code import DIGEST, REVISION
from public_cases import archive, member

PROJECTS = """accumulate acronym alphametics book-store bowling dot-dsl fizzy forth
grade-school luhn-from nucleotide-codons ocr-numbers parallel-letter-frequency pig-latin
poker react robot-name say scale-generator two-bucket variable-length-quantity word-count wordy""".split()


def modules(root):
    with archive(root / "polyglot.tar.gz", DIGEST) as bundle:
        for name in PROJECTS:
            prefix = f"polyglot-benchmark-{REVISION}/rust/exercises/practice/{name}/"
            files = {}
            for path in bundle.getnames():
                if not path.startswith(prefix):
                    continue
                filename = path[len(prefix):]
                if filename == 'Cargo.toml' or re.fullmatch(r"(src|tests)/[\w-]+\.rs", filename):
                    files[filename] = member(bundle, path).decode("utf8")
            assert not re.search(r'^\[(?:dev-|build-)?dependencies\]\s*\w', files["Cargo.toml"], re.M), name
            assert list(f for f in files if f.startswith('src/')) == ['src/lib.rs'], name
            tests = [f for f in files if f.startswith('tests/')]
            assert tests and all('#[test]' in files[f] for f in tests), name
            example = member(bundle, prefix + ".meta/example.rs").decode("utf8")
            yield dict(name=name, files=files, example=example)


if __name__ == "__main__":
    json.dump(list(modules(Path(sys.argv[1]))), sys.stdout)
