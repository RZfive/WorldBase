"""Compare the latency of multiple builds on the same native recall path.

Rotate the first build on each lap. All programs see each corpus once per
lap. Use the first measurement of the last build for the existing single-run
report. Keep all measurements for the three-run comparison.
"""
import argparse
import json
import os
from pathlib import Path
import statistics

from assets import sha
from recall_parity import latency


def run(parity, builds):
    if os.getenv("WORLDBASE_EVAL_MODEL_DIR"):
        raise ValueError("Comparison requires the model-free path")
    programs = {sha(p): p for p in builds}
    if len(programs) != len(builds) or len(builds) < 2:
        raise ValueError("Expected different programs")
    current = parity["executable_sha256"]
    if current != sha(builds[-1]):
        raise ValueError("Specify the parity-checked program last")
    ids = list(programs)
    by_build = {key: [] for key in ids}
    order = []
    for lap in range(len(builds)):
        queries = ids[lap:] + ids[:lap]
        order.append(queries)
        for key in queries:
            trial = latency(programs[key], dict(parity, executable_sha256=key))
            by_build[key].append(trial["groups"])
    medians = {
        key: {name: statistics.median(r[name]["median_ms"] for r in measurements)
              for name in parity["groups"]}
        for key, measurements in by_build.items()
    }
    first = dict(trial, groups=by_build[current][0], executable_sha256=current)
    data = dict(protocol=trial["protocol"], inputs_sha256=trial["inputs_sha256"],
                final=current, order=order, samples=by_build, median_ms=medians)
    return first, data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--parity", type=Path, required=True)
    parser.add_argument("--first", type=Path, required=True)
    parser.add_argument("programs", type=Path, nargs="+")
    args = parser.parse_args()
    first, measurements = run(json.loads(args.parity.read_text()), args.programs)
    args.first.write_text(json.dumps(first, indent=2, sort_keys=True) + "\n")
    print(json.dumps(measurements, indent=2, sort_keys=True))
