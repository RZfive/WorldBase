"""Prepare and assess five public repository maintenance tasks on macOS.

Use fresh source archives for all test runs. Only changed source bytes are
transferred into the grading copy. Test patches and reference edits never
enter a model workspace. No code from a submission runs in this process.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
import tarfile
import tempfile

from maintenance_sandbox import run

LOCK = json.loads(Path(__file__).with_name("maintenance.lock.json").read_text())
CASES = LOCK["cases"]
FIELDS = ("repo", "instance_id", "base_commit", "problem_statement", "patch", "test_patch",
          "FAIL_TO_PASS", "PASS_TO_PASS")
ALIASES = {
    "A reference in a local scope can't be serialized.":
        "test_serialize_local_function_reference (migrations.test_writer.WriterTests)",
    "An unbound method used within a class body can be serialized.":
        "test_serialize_unbound_method_reference (migrations.test_writer.WriterTests)",
}
LIMIT = 256 * 1024


def packages_digest(directory):
    # Wheel code, data and metadata, ignoring launcher scripts and local
    # installer records which contain machine-specific paths.
    h = hashlib.sha256()
    for path in sorted(directory.rglob('*')):
        if path.is_symlink():
            raise ValueError('unexpected link in package tree')
        rel = path.relative_to(directory)
        if rel.parts[0] == 'bin' or '__pycache__' in rel.parts or path.name == '.lock':
            continue
        if path.parent.name.endswith('.dist-info') and path.name in {'RECORD', 'REQUESTED', 'INSTALLER', 'uv_cache.json'}:
            continue
        if path.is_file():
            h.update(rel.as_posix().encode() + b'\0' + hashlib.sha256(path.read_bytes()).digest())
    return h.hexdigest()


def require(value, message):
    if not value:
        raise ValueError(message)


def check_data(root, task):
    lock = CASES[task]
    raw = (root / (task + ".json")).read_bytes()
    require(hashlib.sha256(raw).hexdigest() == lock["data"], "Incorrect dataset entry")
    entry = json.loads(raw)
    require(entry["instance_id"] == task and lock["repo"] == entry["repo"]
            and entry["base_commit"] == lock["base"], "Wrong task")
    require(len(entry["FAIL_TO_PASS"]) == lock["fixed"] and len(entry["PASS_TO_PASS"]) == lock["prior"],
            "Incomplete test set")
    require(hashlib.sha256((root / (task + ".tgz")).read_bytes()).hexdigest() == lock["archive"],
            "Incorrect source archive")
    return entry


def prepare(directory):
    # Relies only on canonical fields. Upstream ordering, generated scripts
    # and hints do not enter the graded cases or the problem statement.
    todo = set(CASES)
    for path in sorted(directory.parent.glob("verified-rows-*.json")):
        for item in json.loads(path.read_text())["rows"]:
            entry = item["row"]
            task = entry["instance_id"]
            if task not in todo or item["truncated_cells"]:
                continue
            raw = json.dumps({k: entry[k] for k in FIELDS}, sort_keys=True, separators=(",", ":")).encode()
            require(hashlib.sha256(raw).hexdigest() == CASES[task]["data"], "Dataset changed")
            dst = directory / (task + ".json")
            if not dst.exists():
                with dst.open("xb") as f:
                    f.write(raw)
            check_data(directory, task)
            todo.remove(task)
    require(not todo, "Missing dataset pages")


def package(entry):
    return entry["repo"].split("/")[1]


def module_root(entry):
    return "django/" if package(entry) == "django" else "src/"


def members(directory, entry):
    archive = directory / (entry["instance_id"] + ".tgz")
    prefix = package(entry) + "-" + entry["base_commit"] + "/"
    with tarfile.open(archive, "r:gz") as tf:
        for member in tf:
            if not member.isfile():
                continue
            require(member.name.startswith(prefix), "Mismatched source directory")
            name = member.name[len(prefix):]
            path = PurePosixPath(name)
            require(not path.is_absolute() and not {"..", ".git"} & set(path.parts) and
                    path.as_posix() == name and "\\" not in name, "Invalid archive member")
            yield name, tf.extractfile(member).read()


def unpack(directory, entry, workspace):
    require(workspace.is_dir() and not workspace.is_symlink() and not any(workspace.iterdir()),
            "Use an empty workspace")
    for name, body in members(directory, entry):
        dst = workspace / name
        dst.parent.mkdir(exist_ok=True, parents=True)
        with dst.open("xb") as f:
            f.write(body)


def apply_patch(repo, body):
    # Only the hash-pinned dataset patches go through git. No checkout,
    # hooks, shell scripts, builds or candidate-supplied patch arguments.
    subprocess.run(["/usr/bin/git", "apply", "--whitespace=nowarn", "-"], cwd=repo, input=body.encode(),
                   env={"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
                        "GIT_CEILING_DIRECTORIES": str(repo.parent)}, check=True, timeout=15)


def inventory(workspace):
    files = {}

    def failed(error):
        raise error

    require(workspace.is_dir() and not workspace.is_symlink(), "scope")
    for dirname, children, leaves in os.walk(workspace, onerror=failed):
        require(not any((Path(dirname) / name).is_symlink() for name in children), "scope")
        for name in leaves:
            path = Path(dirname) / name
            meta = path.lstat()
            require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, "scope")
            files[path.relative_to(workspace).as_posix()] = (path, meta.st_size)
    return files


def changes(directory, entry, workspace):
    files = inventory(workspace)
    updated = {}
    for name, original in members(directory, entry):
        require(name in files, "scope")
        path, size = files.pop(name)
        require(size <= max(LIMIT, len(original)), "scope")
        content = path.read_bytes()
        if content != original:
            require(name.startswith(module_root(entry)) and name.endswith(".py") and
                    len(updated) < 8 and len(content) <= LIMIT and b"\0" not in content, "scope")
            content.decode("utf-8")
            updated[name] = content
    require(not files, "scope")
    return updated


def test_copy(directory, entry, updates, mode):
    task = entry["instance_id"]
    lock = CASES[task]
    packages = directory / "packages"
    require(packages_digest(packages) == LOCK["dependencies"], "Unexpected test packages")
    with tempfile.TemporaryDirectory(prefix="wb-repo-tests-", dir="/private/tmp") as temp:
        repo = Path(temp).resolve(strict=True)
        unpack(directory, entry, repo)
        apply_patch(repo, entry["test_patch"])
        if package(entry) == "pytest":
            # The archive omits this tiny setuptools-scm generated module.
            with (repo / "src/_pytest/_version.py").open("x") as f:
                f.write("version='7.2.0.dev0'\nversion_tuple=(7,2,0,'dev0')\n")
        for name, body in updates.items():
            (repo / name).write_bytes(body)
        fixed = entry["FAIL_TO_PASS"]
        prior = [ALIASES.get(k, k) for k in entry["PASS_TO_PASS"]]
        require(len(set(prior + fixed)) == len(prior) + len(fixed), "Duplicate test")
        if mode == "verify":
            require(run(repo, packages, package(entry), prior), "Regression on the original source")
            for case in fixed:
                require(not run(repo, packages, package(entry), [case]), "Issue did not reproduce")
            apply_patch(repo, entry["patch"])
        return run(repo, packages, package(entry), fixed + prior, lock["tests"], lock["names"])


def grade(directory, entry, workspace):
    try:
        updates = changes(directory, entry, workspace)
    except (ValueError, UnicodeError, OSError):
        return "scope"
    if not updates:
        return "unchanged"
    return "pass" if test_copy(directory, entry, updates, "assess") else "tests"


def main(action, path, task=None, workspace=None):
    directory = Path(path).resolve(strict=True) / "maintenance"
    if action == "prepare":
        prepare(directory)
    elif action == "tasks":
        require(packages_digest(directory / "packages") == LOCK["dependencies"], "Check wheel versions")
        tasks = []
        for name in CASES:
            entry = check_data(directory, name)
            tasks.append({"id": name, "domain": "coding", "root": module_root(entry),
                          "repo": entry["repo"], "issue": entry["problem_statement"]})
        print(json.dumps(tasks))
    elif action == "verify":
        for name in [task] if task else CASES:
            entry = check_data(directory, name)
            require(test_copy(directory, entry, {}, "verify"), "Reference rejected")
            print(name, "baseline reproduced", CASES[name]["fixed"], "reference passed", CASES[name]["tests"],
                  flush=True)
    elif action == "unpack":
        unpack(directory, check_data(directory, task), Path(workspace))
    elif action == "grade":
        print(grade(directory, check_data(directory, task), Path(workspace)))
    else:
        raise ValueError("Expected prepare, tasks, verify, unpack or grade")


if __name__ == "__main__":
    main(*sys.argv[1:])
