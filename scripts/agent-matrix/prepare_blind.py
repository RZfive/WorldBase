"""Download the public inputs for the *already selected* 24-task plan.

Requires no provider key. Variants, reference tests and official patches are
used only in the offline graders. The initial selection is not repeated.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

import blind_repo
import blind_sql

TABLE_DIGEST = "b68de9166952871d64554486fca4b25ff88509e983857a6af428250ffd58b67f"


def download(path, url, digest=None):
    def verify(file):
        if file.is_symlink() or not file.is_file():
            raise ValueError("Unexpected input location")
        if digest:
            if hashlib.sha256(file.read_bytes()).hexdigest() != digest:
                raise ValueError("Source checksum mismatch for " + file.name)
        else:
            json.loads(file.read_bytes())
    if path.exists():
        verify(path)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent) as temp:
        subprocess.run(["curl", "-q", "--proto", "=https", "--proto-redir", "=https",
                        "--silent", "--show-error", "--fail", "--location", "--retry", "2",
                        "--max-time", "150", "--output", temp.name, url], check=True)
        verify(Path(temp.name))
        os.link(temp.name, path)
    print("fetched", path.name, flush=True)


def main(root):
    repos = json.loads(blind_repo.PIN.read_bytes())
    sql = json.loads(blind_sql.PIN.read_bytes())
    raw = root / "raw"
    rows = "https://datasets-server.huggingface.co/rows?dataset="
    for pos in repos["pages"]:
        download(raw / f"verified-rows-{pos}.json", rows +
                 f"SWE-bench%2FSWE-bench_Verified&config=default&split=test&offset={pos}&length=100")
    for project in repos["projects"].values():
        for task, pin in project["cases"].items():
            if pin["repo"] not in blind_repo.PROJECTS or not re.fullmatch(r"[a-z_]+-\d+", task):
                raise ValueError("Unexpected project")
            url = "https://codeload.github.com/" + pin["repo"] + "/tar.gz/" + pin["base"]
            download(root / "tgz" / (task + ".tar.gz"), url, pin["archive"])
    for pos in range(0, 1100, 100):
        download(raw / f"spider-val-{pos}.json", rows +
                 f"xlangai%2Fspider&config=spider&split=validation&offset={pos}&length=100")
    download(raw / "spider-tables.json", "https://raw.githubusercontent.com/taoyds/test-suite-sql-eval/" +
             sql["tables"] + "/tables.json", TABLE_DIGEST)
    for entry in sql["cases"].values():
        db = entry["db"]
        url = ("https://huggingface.co/datasets/lklimkiewicz/Spider-Raw/resolve/" + sql["database"] +
               "/database/" + db + "/" + db + ".sqlite")
        download(blind_sql.database(root, db), url, entry["sqlite"])
    blind_repo.main("prepare", root)
    schemas, entries = blind_sql.materials(root)
    for task, pin in sql["cases"].items():
        blind_sql.lookup(root, task, pin, schemas, entries)
    print("Validated 8 repository inputs, 8 SQL inputs and test dependencies")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("directory", type=Path)
    main(p.parse_args().directory.resolve(strict=True))
