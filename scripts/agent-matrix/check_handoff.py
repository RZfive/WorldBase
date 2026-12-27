"""Try the actual handoff path on fixtures, independently of any model."""
import argparse
import json
from pathlib import Path
import tempfile

import blind_repo
import blind_sql
import maintenance as mt
import poly_issues
import poly_sandbox


def repositories(root, multilingual):
    pin = json.loads((poly_issues.PIN if multilingual else blind_repo.PIN).read_bytes())
    if multilingual:
        mt.CASES = pin["cases"]
        mt.require(poly_sandbox.runtime() == pin["runtime"], "Unexpected runtime")
    else:
        mt.CASES = {k: v for p in pin["projects"].values() for k, v in p["cases"].items()}
    for name, lock in mt.CASES.items():
        row = mt.check_data(root, name)
        with tempfile.TemporaryDirectory(prefix="wb-example-", dir="/private/tmp") as tmp:
            work = Path(tmp).resolve()
            mt.unpack(root, row, work)
            mt.require(not (work / ".git").exists(), "Archive contains git data")
            if multilingual:
                mt.require(not poly_issues.compare(root, row, work), "False change")
            else:
                mt.require(blind_repo.grade(root, row, lock, work) == "unchanged", "False change")
            extra = work / "unrequested.tmp"
            extra.write_text("test")
            if multilingual:
                try:
                    poly_issues.compare(root, row, work)
                except ValueError as e:
                    mt.require(str(e) == "scope", "Different error")
                else:
                    raise ValueError("Unknown file was accepted")
            else:
                mt.require(blind_repo.grade(root, row, lock, work) == "scope", "Unknown file")
            extra.unlink()
            # Apply only the source delta in the candidate workspace. The
            # hidden test patch should be applied by the isolated grader.
            mt.apply_patch(work, row["patch"])
            if multilingual:
                updates = poly_issues.compare(root, row, work)
                mt.require(updates, "No reference changes")
                outcome = poly_issues.evaluate(root, row, updates)
            else:
                outcome = blind_repo.grade(root, row, lock, work)
            mt.require(outcome == "pass", "Source-only reference failed")
        print(name, "unchanged, scope and full handoff verified", flush=True)


def sql(root):
    schemas, rows = blind_sql.materials(root)
    for name, lock in json.loads(blind_sql.PIN.read_bytes())["cases"].items():
        source, schema, _, row = blind_sql.lookup(root, name, lock, schemas, rows)
        outcome = blind_sql.execute(source, schema, row["query"], lock["turns"])
        mt.require(outcome == lock["expected"], "Reference query failed")
        for invalid in ["SELECT 1", "SELECT 1; SELECT 2", "PRAGMA table_list",
                        "SELECT count(*) FROM sqlite_master", "CREATE TABLE extra(x)"]:
            mt.require(blind_sql.execute(source, schema, invalid, [None]) != outcome[:1],
                       "Unexpected SQL acceptance")
        print(name, "reference and five controls verified", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=["repo", "poly", "sql"])
    parser.add_argument("root", type=Path)
    opt = parser.parse_args()
    d = opt.root.resolve(strict=True)
    if opt.suite == "sql":
        sql(d)
    else:
        repositories(d, opt.suite == "poly")
