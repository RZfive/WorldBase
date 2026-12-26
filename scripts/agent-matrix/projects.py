"""Prepare six small JS projects. Never ship third-party test sources or solutions."""
import json
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True
from hard_code import DIGEST, REVISION
from public_cases import archive, member

COUNTS = {"book-store": 17, "wordy": 23, "connect": 10, "ocr-numbers": 16,
          "state-of-tic-tac-toe": 27, "variable-length-quantity": 26}
# Match only the known, pinned upstream layout. Validate every boundary.
BLOCK = re.compile(r"^( *)x?test\(.*?^\1}\);", re.M | re.S)


def split(spec, count):
    cases = list(BLOCK.finditer(spec))
    if len(cases) != count or spec.count("expect(") != count:
        raise ValueError("changed suite")
    for test in cases:
        if test[0].count("expect(") != 1 or test[0].count("test(") != 1:
            raise ValueError("unexpected test layout")
    # Keep every third test separate. Do not put its name or code on disk.
    public = spec
    for test in reversed(cases[2::3]):
        public = public[:test.start()] + public[test.end():]
    if public.count("expect(") != count - count // 3:
        raise ValueError("bad split")
    return public


def prepare(directory):
    prepared = []
    with archive(directory / "polyglot.tar.gz", DIGEST) as bundle:
        for name, count in COUNTS.items():
            folder = f"polyglot-benchmark-{REVISION}/javascript/exercises/practice/{name}/"

            def get(filename):
                return member(bundle, folder + filename).decode("utf8")

            parts = [get(".docs/instructions.md")]
            if folder + ".docs/instructions.append.md" in bundle.getnames():
                parts.append(get(".docs/instructions.append.md"))
            suite = get(name + ".spec.js")
            prepared.append(dict(name=name, count=count, docs="\n\n".join(parts), initial=get(name + ".js"),
                                 examples=split(suite, count), spec=suite, proof=get(".meta/proof.ci.js")))
    return prepared


if __name__ == "__main__":
    json.dump(prepare(Path(sys.argv[1])), sys.stdout)
