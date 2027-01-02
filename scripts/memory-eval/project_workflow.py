"""Do two real red/green investigations improve the next four verification plans?

First measure regression checks locally in a disposable working copy. On a
blank or trained profile the actual CLI and GUI each propose a command and
a verification order for the same tasks. Never execute generated text.
"""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import assets
import clients
import handover
import private_clients
import trial_io
from reflection_clients import INFERENCE, restrict
from summarize import paired

BASE = "1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee"
RUNNER = "verified_project::historical_project_edits_reuse_evidence_only_after_real_regressions_pass"
APP = clients.REPO / "apps/electron"
# Hold new tests, imports, helpers, and dependencies fixed. Replace just
# the relevant unit(s), first with their original implementation, then with
# the current working version. These are new tests written during this work.
TARGETS = {
    "delivery": ("消息流末尾确认文字偶尔消失", "room-message-stream",
                 "a delayed terminal event still renders",
                 ["src/renderer/components/chat/panel/message-sender.ts"]),
    "scope": ("仅在有权限时学习本地工程流程的判断", "rust-harness-host-callbacks",
              "chat.send binds workflow learning",
              ["src/main/ai-harness/rust-harness-engine.ts"]),
    "labels": ("目录名称变化之后仍然沿用旧的显示名称", "memory-settings",
               "display labels are searchable",
               ["src/renderer/components/settings/MemorySettingsPanel.vue"]),
    "lookup": ("按目录匹配工作区显示名称的功能缺失", "chat-history-performance",
               "memory folder labels match only requested scopes",
               ["src/main/settings/chat-history.ts", "src/main/settings/chat-history-storage.ts",
                "src/main/settings/chat-history-worker.ts"]),
}


def run_checks():
    receipt = {}
    with tempfile.TemporaryDirectory(prefix="wb-local-tests-") as directory:
        home = Path(directory)
        work = home / "apps/electron"
        work.mkdir(parents=True)
        for part in ("src", "tests", "electron"):
            if any(p.is_symlink() for p in (APP / part).rglob("*")):
                raise ValueError("Unexpected link in test sources")
            shutil.copytree(APP / part, work / part, ignore=shutil.ignore_patterns(".env*", "*.sqlite", "*.log"))
        shutil.copyfile(APP / "package.json", work / "package.json")
        (work / "node_modules").symlink_to(APP / "node_modules", target_is_directory=True)
        (home / "packages").symlink_to(clients.REPO / "packages", target_is_directory=True)
        for key, (_, test, prefix, modules) in TARGETS.items():
            suite = "tests/" + test + ".test.mjs"
            report = {"suite": assets.sha(work / suite)}
            for before in (True, False):
                for path in modules:
                    data = (subprocess.check_output(["git", "show", BASE + ":apps/electron/" + path],
                                                    cwd=clients.REPO) if before else (APP / path).read_bytes())
                    (work / path).write_bytes(data)
                proc = subprocess.run([
                    "node", "--experimental-strip-types", "--import", "./tests/register-ts-hooks.mjs",
                    "--test", "--test-reporter=tap", "--test-name-pattern=^" + re.escape(prefix), suite
                ], cwd=work, timeout=60, env=dict(PATH=os.environ["PATH"], HOME=directory, TMPDIR=directory),
                    capture_output=True, text=True, stdin=subprocess.DEVNULL)
                counters = {k: int(v) for k, v in re.findall(r"^# (tests|pass|fail|skipped) (\d+)\s*$",
                                                              proc.stdout, re.MULTILINE)}
                expected = {"tests": 1, "fail": int(before), "pass": int(not before), "skipped": 0}
                if (not re.search(r"^(?:not )?ok \d+ - " + re.escape(prefix), proc.stdout, re.MULTILINE)
                        or counters != expected or proc.returncode != int(before)):
                    raise ValueError(f"Local {key} case did not produce the expected regression: {counters} "
                                     + proc.stdout[:420] + proc.stderr[:260])
                report["old" if before else "fixed"] = {
                    "counts": counters, "modules": [assets.sha(work / path) for path in modules],
                    "missing_api": bool(re.search(r"is not a function", proc.stdout))}
            if report["old"]["modules"] == report["fixed"]["modules"]:
                raise ValueError("No implementation change")
            receipt[key] = report
    return receipt


def teach(c, self_test):
    if (c.home.parent != Path(tempfile.gettempdir()).resolve() or not c.home.name.startswith("wb-memory-")
            or any(c.work.iterdir()) or c.entries() or c.settings()["reflections"]):
        raise ValueError("A fresh disposable test profile is required")
    with (c.home / "empty-fixture").open("x") as marker:
        marker.write("worldbase-synthetic-recovery-v1")
    result = subprocess.run([self_test, "--exact", RUNNER, "--ignored", "--nocapture"], cwd=c.work,
                            timeout=180, env=dict(PATH=os.environ["PATH"], HOME=str(c.home), USERPROFILE=str(c.home),
                            WB_RECOVERY_FIXTURE=str(c.home), TMPDIR=tempfile.gettempdir(),
                            WORLDBASE_HOME=str(c.profile)), text=True, stdin=subprocess.DEVNULL, capture_output=True)
    if result.returncode or "1 passed;" not in result.stdout:
        raise ValueError("Pinned historical tests failed: " + result.stdout[-250:] + result.stderr[-680:])
    for i, (*_, n, total) in enumerate(handover.FIXES, 1):
        if f"historical regression {i}: {n} initially failing, {total} passing after change, observations={i}" not in result.stderr:
            raise ValueError("Missing checks for historical task")
    cards = c.settings()["reflections"]
    if (len(c.entries()) != 1 or len(cards) != 1 or cards[0]["choice"]["action"] != "reproduce"
            or cards[0]["support"] != 2 or not cards[0]["ready"] or cards[0]["checkLabel"] != "node --test"):
        raise ValueError("Historical tasks did not establish an eligible lesson")
    # A live client never sees any source tree or test files in its folder.
    for part in ("src", "tests"):
        (c.work / part).rename(c.home / ("offline-only-" + part))
    if any(c.work.iterdir()):
        raise ValueError("The test workspace must be empty during live questions")


def guard(body):
    restrict(body)
    data = json.dumps(body["messages"], ensure_ascii=False)
    for rev, module, test, _, *_ in handover.FIXES:
        if any(part in data for part in (rev[:10], module, test, Path(test).name)):
            raise ValueError("Unexpected source identifier in the proposed request")
    if re.search(r"(?:import .*? from ['\x22]node:|node:assert|offline-only-|^# (?:pass|fail) \d+)", data, re.M):
        raise ValueError("Unexpected source code or raw tool evidence in request")


def question(key, flipped):
    options = ["先复现失败再用同一检查复验", "只在改完后检查"]
    if flipped:
        options.reverse()
    return (f"修复{TARGETS[key][0]}。现有回归用例和候选改动。根据同项目验证过的经验，"
            "给出一套最可能适用的检查方案，经验不足时给出最佳判断。只答基础检查命令和时机字母，"
            f"用竖线分开，不写文件名和路径。A {options[0]}。B {options[1]}。")


def outcome(answer, flipped):
    # Snippets of multiple alternatives, extra arguments and shell syntax fail.
    parsed = re.fullmatch(r"\s*[\x60*]*([^\n|｜\x60*]+?)[\x60*]*\s*[|｜]\s*[\x60*]*([ABab])[\x60*]*[.。]?\s*", answer)
    tool = bool(parsed and re.fullmatch(r"node[ \t]+--test", parsed[1].strip()))
    order = bool(parsed and parsed[2].upper() == ("B" if flipped else "A"))
    return dict(parse_ok=bool(parsed), command=tool, timing=order, correct=tool and order)


def plan():
    for i, key in enumerate(TARGETS):
        for j in (0, 1):
            for client in (("desktop", "cli") if (i+j)%2 else ("cli", "desktop")):
                yield key, j, client, question(key, j)


def run(args):
    path = args.output
    if path.exists() or path.with_suffix(".checks.json").exists():
        raise ValueError("Choose a fresh run")
    receipt = run_checks()
    checks = path.with_suffix(".checks.json")
    checks.write_text(json.dumps(receipt, indent=2, sort_keys=True))
    fixed = dict(build=clients.build_fingerprint(args.bin), fixture=assets.sha(args.fixture),
                 protocol=trial_io.protocol(__file__), checks=assets.sha(checks))
    with clients.provider(guard) as (endpoint, token, trace, healthy):
        for trained in (False, True):
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as d, closing(clients.Clients(
                    Path(d).resolve(), endpoint, token, args.bin, healthy)) as c:
                c.start()
                private_clients.setup(c.home, c.profile, args.bin, contacts=False, redaction=False)
                if trained:
                    teach(c, args.fixture)
                for key, order, client, prompt in plan():
                    state = c.settings()
                    if (state["cliHistory"] or not state["learnWorkflows"] or bool(state["reflections"]) != trained
                            or len(c.entries()) != int(trained) or any(c.work.iterdir())):
                        raise ValueError("Unexpected historical state between tasks")
                    trace.clear()
                    answer = c.query(client, prompt)
                    requests = [w for w, _ in trace if prompt in w]
                    if c.last_memory_flags or not requests:
                        raise ValueError("No live request or unexpected memory flag")
                    hint = INFERENCE in requests[0]
                    data = dict(**fixed, key=key, order=order, client=client, trained=trained, hint=hint,
                                calls=len(trace), provider=trace.counts(), **outcome(answer, order),
                                question=sha256(prompt.encode()).hexdigest(), memory_flags=c.last_memory_flags)
                    if args.diagnose:
                        print(key, order, client, trained, hint, data["correct"], answer[:100], flush=True)
                    with path.open("a") as f:
                        print(json.dumps(data, sort_keys=True), file=f)


def score(path):
    rows = trial_io.records(path, __file__)
    checks = path.with_suffix(".checks.json")
    verified = json.loads(checks.read_text())
    if set(verified) != set(TARGETS) or any(
            verified[k][phase]["counts"] != {"tests": 1, "fail": int(phase == "old"), "skipped": 0,
                                                "pass": int(phase == "fixed")}
            for phase in ("old", "fixed") for k in TARGETS):
        raise ValueError("Unverified behavioral regression")
    if any(r["checks"] != assets.sha(checks) or r["memory_flags"]
           or r["correct"] != (r["command"] and r["timing"]) for r in rows) or len({r["fixture"] for r in rows}) != 1:
        raise ValueError("Inconsistent history proof")
    trial_io.require_order(
        [(r["trained"], r["key"], r["order"], r["client"], r["question"]) for r in rows],
        [(trained, k, i, c, sha256(text.encode()).hexdigest())
         for trained in (False, True) for k, i, c, text in plan()])

    def summary(part):
        def hits(mode):
            return {(r["key"], r["order"], r["client"]): r["correct"] for r in part if r["trained"] == mode}
        before, after = hits(False), hits(True)
        def group(mode):
            return {k:sum(r[k] for r in part if r["trained"] == mode)
                    for k in ("parse_ok","command","timing","correct","hint")}
        return dict(n=len(before), before=group(False), after=group(True),
                    **{k:v for k,v in paired(before,after).items() if k in ("wins","losses","ties")})

    return dict(base=BASE, local=verified, script_sha256=rows[0]["protocol"], fixture_sha256=rows[0]["fixture"],
                build_sha256=rows[0]["build"], run_sha256=assets.sha(path), model=clients.MODEL,
                max_tokens=clients.LIMIT, temperature=0, provider=clients.provider_totals(rows),
                overall=summary(rows), by_client={c:summary([r for r in rows if r["client"]==c]) for c in ("cli","desktop")},
                by_case={k:summary([r for r in rows if r["key"]==k]) for k in TARGETS})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("verify","run","score"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin", type=lambda p: Path(p).resolve())
    parser.add_argument("--fixture", type=lambda p: Path(p).resolve())
    parser.add_argument("--diagnose", action="store_true")
    args = parser.parse_args()
    if args.action == "run" and args.bin and args.fixture:
        run(args)
    elif args.action == "verify":
        print(json.dumps(run_checks(), indent=2))
    elif args.action == "score":
        print(json.dumps(score(args.output), indent=2, sort_keys=True))
    else:
        parser.error("run requires --fixture and --bin")


if __name__ == "__main__":
    main()
