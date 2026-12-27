"""Evaluate the same public source through unittest's structured callbacks."""
import ast
import json
from pathlib import Path
import subprocess
import sys

from hard_code import DIGEST, REVISION
from humaneval import sandbox_command
from public_cases import archive, member

# Previously inspected under pytest and additional single-file suites.
COMMON = "book-store bowling connect dominoes forth go-counting react sgf-parsing dot-dsl poker rest-api scale-generator two-bucket zipper".split()
ADDED = "beer-song bottle-song food-chain grade-school hangman list-ops phone-number pig-latin pov proverb robot-name simple-linked-list transpose tree-building variable-length-quantity wordy zebra-puzzle".split()

# This runs in a separate, restricted interpreter. Extract locations from
# exception frames, without parsing the format of the terminal output.
OBSERVER = r"""
import contextlib, io, json, os, resource, sys, types, unittest
resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
modules = json.load(sys.stdin)
observations = []
class Record(unittest.TestResult):
    def addSuccess(self, test):
        observations.append(["pass", None])
    def record_failure(self, err):
        exc = err[2]
        pos = None
        while exc:
            path = exc.tb_frame.f_code.co_filename
            if path in modules:
                pos = [path, exc.tb_lineno]
            exc = exc.tb_next
        observations.append(["fail", pos])
    def addFailure(self, test, err):
        self.record_failure(err)
    def addError(self, test, err):
        self.record_failure(err)
    def addSkip(self, test, reason):
        observations.append(["skip", None])
    def addExpectedFailure(self, test, err):
        observations.append(["expected", None])

with contextlib.redirect_stdout(io.StringIO()):
    try:
        for path, source in modules.items():
            name = path[:-3]
            mod = types.ModuleType(name)
            sys.modules[name] = mod
            mod.__file__ = path
            exec(compile(source, path, "exec"), mod.__dict__)
    except ImportError as error:
        frame = error.__traceback__
        pos = None
        while frame:
            path = frame.tb_frame.f_code.co_filename
            if path in modules:
                pos = [path, frame.tb_lineno]
            frame = frame.tb_next
        observations.append(["import", pos])
    else:
        suite = unittest.defaultTestLoader.loadTestsFromModule(mod)
        suite.run(Record())
print(json.dumps(observations))
"""


def independent(files):
    cmd = sandbox_command()
    cmd[-1] = OBSERVER
    p = subprocess.run(cmd, cwd='/', env={}, timeout=7, input=json.dumps(files).encode(),
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if p.returncode:
        raise ValueError('Independent unittest observer stopped')
    return json.loads(p.stdout)


def prepare(root, sample):
    with archive(root / 'polyglot.tar.gz', DIGEST) as bundle:
        for name in (['forth'] if sample else COMMON + ADDED):
            prefix = f"polyglot-benchmark-{REVISION}/python/exercises/practice/{name}/"
            def read(filename):
                return member(bundle, prefix + filename).decode('utf-8')
            module = name.replace('-', '_')
            file, test = module + '.py', module + '_test.py'
            spec = read(test)
            count = sum(n.name.startswith('test') for n in ast.walk(ast.parse(spec))
                        if isinstance(n, ast.FunctionDef))
            for mode, source in [('starter', read(file)), ('reference', read('.meta/example.py'))]:
                files = {file: source, test: spec}
                events = independent(files)
                if mode == 'reference':
                    assert len(events) == count and all(kind == 'pass' for kind, _ in events), name
                if not (len(events) == count or (len(events) == 1 and events[0][0] == "import")):
                    raise ValueError(name)
                yield dict(name=name, mode=mode, count=count, files=files, events=events)


if __name__ == '__main__':
    json.dump(list(prepare(Path(sys.argv[1]), '--sample' in sys.argv)), sys.stdout)
