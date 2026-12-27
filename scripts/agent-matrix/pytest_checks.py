"""Independent pytest hook and frozen inputs. No candidate programs run here."""
import json
from pathlib import Path
import sys

from hard_code import EXERCISES, exercises
from python_projects import projects


def make(name, suite):
    (file,) = suite.reference.keys()
    return dict(name=name, file=file, tests=file[:-3] + '_test.py', starter=suite.files[file],
                reference=suite.reference[file], spec=suite.tests, count=suite.count)


def inputs(root):
    data = exercises(root)
    for name in EXERCISES:
        yield make(name, data['poly-' + name])
    for task, suite, _ in projects(root):
        yield make(task['name'], suite)


# Run only inside the offline CLI's temporary project. The hook uses report
# objects, independently of pytest's text renderer or WorldBase's parser.
HOOK = '''
from pathlib import Path
import json
import pytest

def pytest_collection_modifyitems(items):
    for n, item in enumerate(items):
        if MODE == 'skipped' or (MODE == 'mixed' and n == 0):
            item.add_marker(pytest.mark.skip(reason='inactive case'))
        if MODE == 'expected':
            item.add_marker(pytest.mark.xfail(reason='known problem', run=False))

checks = []
collection_errors = []
def pytest_collectreport(report):
    if report.failed:
        collection_errors.append(report.nodeid)

def pytest_runtest_logreport(report):
    if report.when != 'call' and not report.skipped and not report.failed:
        return
    status = 'expected' if hasattr(report, 'wasxfail') and report.skipped else report.outcome
    crash = getattr(getattr(report, 'longrepr', None), 'reprcrash', None)
    location = None
    if report.failed and crash:
        path = Path(crash.path).resolve()
        root = Path.cwd().resolve()
        if root in path.parents:
            location = [str(path.relative_to(root)), crash.lineno]
    checks.append([status, location])

@pytest.hookimpl(trylast=True)
def pytest_sessionfinish(session, exitstatus):
    result = dict(version=pytest.__version__, collected=session.testscollected,
                  checks=checks, collection_errors=len(collection_errors), exit=int(exitstatus))
    Path('observations.json').write_text(json.dumps(result))
'''


if __name__ == '__main__':
    json.dump(dict(inputs=list(inputs(Path(sys.argv[1]))), hook=HOOK), sys.stdout)
