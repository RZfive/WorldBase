"""Independent preflight and grading for the older pytest repository fixtures."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile

import maintenance as repo
import maintenance_sandbox as sandbox

LOCK = json.loads(Path(__file__).with_name('pytest.lock.json').read_text())
CASES = LOCK['cases']


def reproduce(tree, lib, checks):
    # Require actual failures in the test body on the unmodified tree. An
    # import error, skip, expected failure or missing test is insufficient.
    original = sandbox.PROGRAM
    try:
        before = 'not in self.seen and report.passed and'
        guard = 'if rc != 0 or len(seen)'
        repo.require(original.count(before) == original.count(guard) == 1, 'Unexpected supervisor')
        sandbox.PROGRAM = original.replace(before, 'not in self.seen and report.failed and').replace(
            guard, 'if rc != 1 or len(seen)')
        expected = hashlib.sha256('\n'.join(sorted(checks)).encode()).hexdigest()
        repo.require(sandbox.run(tree, lib, 'pytest', checks, len(checks), expected),
                     'Did not reproduce all failures')
    finally:
        sandbox.PROGRAM = original


def test_copy(directory, entry, updates, mode):
    lib = directory / 'pytest-packages'
    repo.require(repo.packages_digest(lib) == LOCK['dependencies'], 'Unexpected test packages')
    case = CASES[entry['instance_id']]
    fixed, prior = entry['FAIL_TO_PASS'], entry['PASS_TO_PASS']
    repo.require(len(set(fixed + prior)) == len(fixed) + len(prior), 'Duplicate test')
    with tempfile.TemporaryDirectory(prefix='wb-pytest-', dir='/private/tmp') as tmp:
        tree = Path(tmp).resolve(strict=True)
        repo.unpack(directory, entry, tree)
        repo.apply_patch(tree, entry['test_patch'])
        # Old archives omit the setuptools-scm generated module. Recreate
        # only the version fields from the published base release series.
        version = case['version'] + '.0'
        with (tree / 'src/_pytest/_version.py').open('x') as f:
            f.write('version=' + repr(version) + '\nversion_tuple=' +
                    repr(tuple(map(int, version.split('.')))) + '\n')
        for path, data in updates.items():
            (tree / path).write_bytes(data)
        if mode == 'verify':
            repo.require(sandbox.run(tree, lib, 'pytest', prior), 'Baseline regression')
            reproduce(tree, lib, fixed)
            repo.apply_patch(tree, entry['patch'])
        return sandbox.run(tree, lib, 'pytest', fixed + prior, case['tests'], case['names'])


def main(action, root, task=None, workspace=None):
    repo.CASES = CASES
    repo.test_copy = test_copy
    directory = Path(root).resolve(strict=True) / 'maintenance'
    if action == 'tasks':
        repo.require(repo.packages_digest(directory / 'pytest-packages') == LOCK['dependencies'], 'Check packages')
        entries = [repo.check_data(directory, key) for key in CASES]
        print(json.dumps([dict(id=e['instance_id'], domain='coding', root=repo.module_root(e),
                               repo=e['repo'], issue=e['problem_statement']) for e in entries]))
    elif action == 'inspect':
        entry = repo.check_data(directory, task)
        updates = repo.changes(directory, entry, Path(workspace))
        print(json.dumps({k: v.decode('utf-8') for k, v in updates.items()}))
    else:
        repo.main(action, root, task, workspace)


if __name__ == '__main__':
    main(*sys.argv[1:])
