"""Build and exercise the CLI runtime's actual environment preparation on POSIX."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


HERE = Path(__file__).resolve().parent


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(manifest, binary):
    cmd = ['cargo', 'build', '--locked', '--offline', '--message-format=json',
           '--manifest-path', str(manifest), '-p', 'worldbase-cli', '-j', '3']
    env = dict(os.environ, CARGO_PROFILE_DEV_DEBUG='0')
    output = subprocess.check_output(cmd, text=True, env=env)
    libraries = {}
    for line in output.splitlines():
        item = json.loads(line)
        if item['reason'] != 'compiler-artifact':
            continue
        name = item['target']['name']
        if name in ('worldbase_project_runtime', 'tokio'):
            for file in item['filenames']:
                if file.endswith('.rlib'):
                    libraries.setdefault(name, set()).add(Path(file))
    cmd = ['rustc', '--edition=2021', str(HERE / 'runtime-race.rs'), '-o', str(binary)]
    for name in ('worldbase_project_runtime', 'tokio'):
        lib, = libraries[name]
        cmd += ['-L', 'dependency=' + str(lib.parent), '--extern', name + '=' + str(lib)]
    subprocess.run(cmd, check=True)


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix='wb-runtime-') as folder:
        root = Path(folder).resolve()
        pnpm = root / 'pnpm.cjs'
        pnpm.write_text('throw new Error("pnpm is not needed for this probe");\n')
        node = str(Path(shutil.which('node')).resolve())
        env = dict(TMPDIR=str(root), PATH=os.defpath, HOME=str(root),
                   WORLDBASE_RUNTIME_NODE=node, WORLDBASE_RUNTIME_PNPM=str(pnpm))
        out = subprocess.check_output([str(binary)], text=True, env=env, cwd=root, timeout=120)
        lines = sorted(line.split('\t') for line in out.splitlines())
        builders, readers = [], []
        for row in lines:
            stats = list(map(int, row[1:]))
            if row[0] == 'builder' and len(stats) == 3:
                builders.append(stats)
            elif row[0] == 'reader' and len(stats) == 6:
                readers.append(stats)
            else:
                raise ValueError('invalid probe row')
        assert len(builders) == 4 and len(readers) == 300
        return dict(builders=sorted(builders), readers=sorted(readers))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--rounds', type=int, default=3)
    args = parser.parse_args()
    if os.name != 'posix' or args.rounds < 1 or args.output.exists():
        parser.error('requires POSIX, positive rounds and an unused output filename')
    source = args.manifest.parent / 'crates/project-runtime/src'
    with tempfile.TemporaryDirectory(prefix='wb-probe-') as folder:
        binary = Path(folder).resolve() / 'runtime-race'
        build(args.manifest, binary)
        result = dict(
            node=subprocess.check_output(['node', '--version'], text=True).strip(),
            rustc=subprocess.check_output(['rustc', '--version'], text=True).strip(),
            platform=os.uname().sysname + '-' + os.uname().machine,
            probe=digest(HERE / 'runtime-race.rs'),
            sources={p.name: digest(p) for p in [source / 'lib.rs', source / 'runtime_wrapper.rs'] if p.is_file()},
            runs=[])
        for i in range(args.rounds):
            run = exercise(binary)
            result['runs'].append(run)
            print(i + 1, 'prepared', sum(x[1] for x in run['builders']),
                  'inconsistent', sum(x[2] for x in run['builders']),
                  'correct', sum(x[2:] == [3, 21000, 0, 1] for x in run['readers']),
                  'false success', sum(x[2] == 0 for x in run['readers']), flush=True)
        with args.output.open('x') as file:
            json.dump(result, file, separators=(',', ':'))
            file.write('\n')


if __name__ == '__main__':
    main()
