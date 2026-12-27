"""Re-enrol and grade multilingual maintenance tasks without project scripts."""
from pathlib import Path
import hashlib
import json
import os
import re
import sys
import tempfile

import maintenance as mt
import poly_sandbox as supervisor

PIN = Path(__file__).with_name("poly-issues.lock.json")
SEED = "wb-projects-v1:"
ROOTS = {"java": "gson/src/main/java/", "cpp": "include/fmt/", "go": ""}
TYPES = {"java": ".java", "cpp": ".h", "go": ".go"}
EXCLUDE = re.compile(r"(?i)(denial.of.service|vulnerab|csrf|xss|inject|exploit|(?:^|\W)(?:ssl|tls|aes|rsa|cve|x509|auth|ssrf|ssh)(?:\W|$)|password|credential|crypto|malicious|security|attack)")


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def files(row, field="patch"):
    return re.findall(r"^diff --git a/\S+ b/(\S+)$", row[field], re.M)


def accepts(row):
    p = row["repo"]
    if p not in supervisor.PROJECT:
        return False
    paths = files(row)
    return (not EXCLUDE.search(row["problem_statement"] + " " + " ".join(paths)) and
            1 <= len(paths) <= 6 and len(row["patch"]) <= 9500 and len(row["problem_statement"]) <= 10000 and
            1 <= len(row["FAIL_TO_PASS"]) <= 3 and 1 <= len(row["PASS_TO_PASS"]) <= 120 and
            all(pth.endswith(TYPES[supervisor.PROJECT[p]]) for pth in paths))


def candidates(directory):
    values = []
    for page in (0, 100, 200):
        rows = json.loads((directory / "rows" / f"poly-{page}.json").read_bytes())["rows"]
        mt.require(len(rows) == 100, "Incomplete dataset page")
        for item in rows:
            if not item["truncated_cells"] and accepts(item["row"]):
                values.append({f: item["row"][f] for f in mt.FIELDS})
    values.sort(key=lambda t: sha((SEED + t["instance_id"]).encode()))
    return {r["instance_id"]: r for r in values}


def prepare(d, row):
    name = row["instance_id"]
    mt.require(re.fullmatch(r"[\w-]+__\w+-\d+", name), "Invalid ID")
    archive = d / "tgz" / (name + ".tar.gz")
    target = d / (name + ".tgz")
    if not target.exists():
        os.link(archive, target)
    mt.require(archive.read_bytes() == target.read_bytes(), "Source mismatch")
    data = d / (name + ".json")
    raw = json.dumps(row, sort_keys=True, separators=(",", ":")).encode()
    if not data.exists():
        with data.open("xb") as f:
            f.write(raw)
    mt.require(data.read_bytes() == raw, "Inconsistent row")
    fixed, prior = row["FAIL_TO_PASS"], row["PASS_TO_PASS"]
    return {"repo": row["repo"], "base": row["base_commit"], "data": sha(raw),
            "archive": sha(archive.read_bytes()), "fixed": len(fixed), "prior": len(prior),
            "tests": len(fixed + prior), "names": sha("\n".join(sorted(fixed + prior)).encode())}


def evaluate(d, row, changes=None):
    if changes is None:
        supervisor.verify_modules(d, row)
    wanted = {k: "pass" for k in row["PASS_TO_PASS"] + row["FAIL_TO_PASS"]}
    with tempfile.TemporaryDirectory(prefix="wb-ml-source-", dir="/private/tmp") as path:
        repo = Path(path).resolve()
        mt.unpack(d, row, repo)
        mt.apply_patch(repo, row["test_patch"])
        if changes is None:
            original = supervisor.check(repo, row, d / "deps")
            if set(original) != set(wanted):
                return "incomplete-baseline"
            before = {**wanted, **dict.fromkeys(row["FAIL_TO_PASS"], "fail")}
            if original != before:
                return "mismatched-baseline"
            mt.apply_patch(repo, row["patch"])
        else:
            for p, body in changes.items():
                (repo / p).write_bytes(body)
        observed = supervisor.check(repo, row, d / "deps")
        return "pass" if observed == wanted else "tests"


def compare(d, row, work):
    inventory = mt.inventory(work)
    updates = {}
    lang = supervisor.PROJECT[row["repo"]]
    for path, content in mt.members(d, row):
        mt.require(path in inventory, "scope")
        full, size = inventory.pop(path)
        mt.require(size <= max(mt.LIMIT, len(content)), "scope")
        actual = full.read_bytes()
        if content == actual:
            continue
        mt.require(path.startswith(ROOTS[lang]) and path.endswith(TYPES[lang]) and
                   not {"vendor", "test", "tests", "testdata"} & set(Path(path).parts) and
                   not path.endswith("_test.go") and len(updates) < 8 and
                   size <= mt.LIMIT and b"\0" not in actual, "scope")
        actual.decode("utf-8")
        updates[path] = actual
    mt.require(not inventory, "scope")
    return updates


def main(action, source, name=None, workspace=None):
    d = Path(source).resolve(strict=True)
    if action in ("candidates", "diagnose", "enroll", "prepare"):
        pool = candidates(d)
        if action == "candidates":
            for k, r in pool.items():
                print(k, r["repo"], r["base_commit"])
            return
        if action == "diagnose":
            supervisor.DIAGNOSTIC = True
            prepare(d, pool[name])
            print(name, evaluate(d, pool[name]), flush=True)
            return
        if action == "enroll":
            selected, out = {}, {}
            for project in supervisor.PROJECT:
                count = 0
                for k, r in pool.items():
                    if r["repo"] != project:
                        continue
                    print("checking", k, flush=True)
                    info = prepare(d, r)
                    result = evaluate(d, r)
                    print(k, result, info["fixed"], info["prior"], flush=True)
                    if result == "pass":
                        selected[k] = info
                        count += 1
                    else:
                        out[k] = {**info, "reason": result}
                    if count == 3:
                        break
                mt.require(count == 3, "Insufficient reproducible cases")
            with PIN.open("x") as f:
                json.dump({"seed": SEED, "runtime": supervisor.runtime(), "cases": selected,
                           "excluded": out}, f, indent=2)
                f.write("\n")
            return
    pin = json.loads(PIN.read_bytes())
    mt.CASES = pin["cases"]
    if action == "prepare":
        for k, info in mt.CASES.items():
            mt.require(prepare(d, pool[k]) == info, "Wrong inputs")
        return
    if action in {"tasks", "verify"}:
        mt.require(pin["runtime"] == supervisor.runtime(), "Different runtime")
        tasks = []
        for k, v in mt.CASES.items():
            row = mt.check_data(d, k)
            if action == "tasks":
                supervisor.verify_modules(d, row)
            lang = supervisor.PROJECT[row["repo"]]
            tasks.append({"id": k, "repo": row["repo"], "language": lang, "root": ROOTS[lang],
                          "extension": TYPES[lang], "issue": row["problem_statement"]})
            if action == "verify":
                mt.require(evaluate(d, row) == "pass", "Reference no longer passes")
                print(k, "verified", v["tests"], flush=True)
        if action == "tasks":
            print(json.dumps(tasks))
        return
    row = mt.check_data(d, name)
    work = Path(workspace)
    if action == "unpack":
        return mt.unpack(d, row, work)
    if action == "grade":
        try:
            changes = compare(d, row, work)
        except (ValueError, OSError, UnicodeError):
            print("scope")
            return
        print(evaluate(d, row, changes) if changes else "unchanged")
        return
    raise ValueError("Invalid command")


if __name__ == "__main__":
    main(*sys.argv[1:])
