"""Read every JS practice pair with a direct relative ES import from the pinned tarball."""
import json
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True
from hard_code import DIGEST, REVISION
from public_cases import archive, member


def samples(directory):
    prefix = f"polyglot-benchmark-{REVISION}/javascript/exercises/practice/"
    suffix = "/.meta/proof.ci.js"
    with archive(directory / "polyglot.tar.gz", DIGEST) as bundle:
        names = sorted(path[len(prefix):-len(suffix)] for path in bundle.getnames()
                       if path.startswith(prefix) and path.endswith(suffix))
        if len(set(names)) != 49 or len(names) != 49:
            raise ValueError("changed archive")
        omitted = []
        for name in names:
            folder = prefix + name
            suite = member(bundle, folder + f"/{name}.spec.js").decode()
            provider = member(bundle, folder + suffix).decode()
            match = re.match(r"^import (.+?) from '\./" + re.escape(name) + "';", suite, re.S)
            if not match:
                omitted.append(name)
                continue
            yield dict(name=name, provider=provider, suite=suite, imports=match.group(1))
        if omitted != ["grep"]:
            raise ValueError("changed imports")


if __name__ == "__main__":
    json.dump(list(samples(Path(sys.argv[1]))), sys.stdout)
