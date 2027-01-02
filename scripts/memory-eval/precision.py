"""Run PrecisionMemBench's AVA tests against the Rust memory store on loopback.

Only the provider registration is added. The pinned fixtures, external adapters,
assertions, and scoring code run unchanged, in a fresh directory per suite.
"""
import argparse
import contextlib
import hashlib
import http.server
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading

COMMIT = "61a712a1754e7d27b6dee42da32a2c214b003ece"
CHECKSUM = "b78b2b6be2b8ccdb6000a6253c39acf3bebb1d98c0cc4906c7fb46f32a080c31"
FILES = """
LICENSE package.json package-lock.json tsconfig.json providers.config.json
fixtures/beliefs.seed.json
fixtures/retrieval.cases.json
fixtures/session-retrieval.cases.json
src/adapters/baseAdapter.ts
src/adapters/universalSessionAdapter.ts
src/retrieval.external.eval.test.ts
src/session-retrieval.external.eval.test.ts
src/types/belief.ts
src/utils/buildRetrievalReport.ts
src/utils/runProvenance.ts
""".split()


def stage(repo, root):
    h = hashlib.sha256()
    for name in FILES:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        data = (repo / name).read_bytes()
        h.update(hashlib.sha256(data).digest())
        target.write_bytes(data)
    if h.hexdigest() != CHECKSUM:
        raise ValueError("Expected upstream PrecisionMemBench commit " + COMMIT)
    config = root / "providers.config.json"
    providers = json.loads(config.read_text())
    providers["worldbase"] = dict(envVar="WB_PROVIDER", defaultUrl="http://127.0.0.1:0",
                                  seedDelayMs=0, supportsUpdate=True, supportsMultiScope=True,
                                  beliefToText="canonical_name_aliases")
    config.write_text(json.dumps(providers))


@contextlib.contextmanager
def provider(exe, broad):
    proc = subprocess.Popen([exe] + (["--broad"] if broad else []), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            text=True, encoding="utf-8")
    prefix = "/" + secrets.token_hex(32)
    errors = []
    stats = {"reset": 0, "add": 0, "update": 0, "search": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle_command(self):
            op = self.path.removeprefix(prefix + "/")
            methods = {"reset": "DELETE", "add": "POST", "update": "PUT", "search": "POST"}
            size = int(self.headers.get("Content-Length", "0"))
            if (self.path != prefix + "/" + op or methods.get(op) != self.command
                    or size < 0 or size > 65536):
                self.send_error(400)
                return
            try:
                body = json.loads(self.rfile.read(size)) if size else {}
                if op == "search" and set(body) - {"query", "user_id", "limit", "scope"}:
                    raise ValueError("Unexpected search inputs")
                body["op"] = "add" if op == "update" else op
                print(json.dumps(body), file=proc.stdin, flush=True)
                result = proc.stdout.readline().encode()
                if not isinstance(json.loads(result), dict):
                    raise ValueError("Missing provider result")
                stats[op] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(result)))
                self.end_headers()
                self.wfile.write(result)
            except Exception as problem:
                errors.append(str(problem))
                self.send_error(502)

        do_POST = do_PUT = do_DELETE = handle_command

    try:
        with http.server.HTTPServer(("127.0.0.1", 0), Handler) as httpd:
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{httpd.server_port}{prefix}", stats
            finally:
                httpd.shutdown()
                thread.join()
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()
    if errors or proc.returncode:
        raise RuntimeError(f"Rust provider failed {proc.returncode}, {errors[:3]}")


def run(repo, exe, session, raw, broad):
    with tempfile.TemporaryDirectory(dir=repo, prefix="wb-trial-") as tmp:
        root = Path(tmp)
        stage(repo, root)
        case_type = "session-retrieval" if session else "retrieval"
        cases = json.loads((root / f"fixtures/{case_type}.cases.json").read_text())
        seeds = json.loads((root / "fixtures/beliefs.seed.json").read_text())
        report = root / f"test-results/{case_type}-report-worldbase.json"
        with provider(exe, broad) as (url, stats):
            env = dict(PATH=os.environ["PATH"], HOME=tmp, TMPDIR=tmp, NO_COLOR="1",
                       MEMORY_PROVIDER="worldbase", WB_PROVIDER=url, RESEED="true", CI="true",
                       GIT_CEILING_DIRECTORIES=str(repo), NO_PROXY="127.0.0.1")
            ret = subprocess.run([repo / "node_modules/.bin/ava", "--serial",
                                  f"src/{case_type}.external.eval.test.ts"],
                                 cwd=tmp, env=env, stdin=subprocess.DEVNULL,
                                 capture_output=True, text=True, timeout=300)
        if not report.exists() or ret.returncode not in (0, 1):
            raise RuntimeError((ret.stdout + ret.stderr).replace(url, "[provider]")[-1300:])
        data = json.loads(report.read_text())
        rows = data["cases"]
        expected = ([(case["caseId"], t["turnIndex"]) for case in cases for t in case["turns"]]
                    if session else [(case["caseId"], None) for case in cases])
        if ([(r["caseId"], r.get("turnIndex")) for r in rows] != expected or
                data["provider"] != "worldbase" or stats["reset"] != 1 or stats["add"] < len(seeds)
                or not stats["search"] or (ret.returncode == 0) != all(r["passed"] for r in rows)):
            raise ValueError(f"Incomplete or failed AVA trial: {stats}, {len(rows)} rows")
        if raw:
            (raw / report.name).write_bytes(report.read_bytes())
        out = {"n": len(rows), "passed": sum(r["passed"] for r in rows), "provider_calls": stats,
               "failures": [r["caseId"] + ("#" + str(r["turnIndex"]) if session else "")
                            for r in rows if not r["passed"]]}
        if session:
            out.update(sessions=len(cases), all_turns_passed=len(cases) - len({
                r["caseId"] for r in rows if not r["passed"]}),
                turns_with_drift_noise=sum(bool(r["noiseBeliefIds"]) for r in rows))
        else:
            active = [r for r in rows if r["retrievalRecall"] is not None]
            other = [r for r in rows if r["retrievalRecall"] is None]
            no_targets = [r for r, case in zip(rows, cases)
                          if case["expect"].get("relevantBeliefs", {}).get("shouldOnlyInclude") == []]
            out.update(active=len(active), active_passed=sum(r["passed"] for r in active),
                       mean_precision=sum(r["retrievalPrecision"] for r in active) / len(active),
                       mean_recall=sum(r["retrievalRecall"] for r in active) / len(active),
                       remaining=len(other), remaining_passed=sum(r["passed"] for r in other),
                       explicitly_empty=len(no_targets),
                       empty_with_noise=sum(bool(r["relevantBeliefs"]) for r in no_targets))
        return out


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("repo", type=Path)
    p.add_argument("--bin", type=Path, default=Path("harness-rs/target/debug/examples/precision"))
    p.add_argument("--raw", type=Path)
    p.add_argument("--broad", action="store_true", help="Use explicit search without automatic prompt filtering")
    args = p.parse_args()
    if args.raw:
        args.raw.mkdir(parents=True, exist_ok=False)
    results = dict(benchmark="PrecisionMemBench", commit=COMMIT, upstream_sha256=CHECKSUM,
                   provider="worldbase", automatic_background=not args.broad,
                   device=bool(os.environ.get("WORLDBASE_EVAL_MODEL_DIR")),
                   executable_sha256=hashlib.sha256(args.bin.read_bytes()).hexdigest())
    for key in ("single", "session"):
        results[key] = run(args.repo.resolve(), args.bin.resolve(), key == "session", args.raw, args.broad)
    print(json.dumps(results, indent=2))
