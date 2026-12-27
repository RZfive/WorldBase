"""Independent, standard-library recount of the three archived 1214 cohorts.

This checks recorded decisions and metering, without importing the JS harness
or rerunning the model or task graders. Only the completed 2026-12-27 release
is accepted. Digest pins detect changes relative to this copy of the verifier.
"""
import argparse
import csv
import hashlib
import io
import json
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLIENTS = ("worldbase", "pi", "opencode")
# SHA-256 of each captures.json binds both the serialized plan and all rounds.
COHORTS = [
    ("blind", "primary", 24, "e43edef71091f469d86647709b4187896864c791cf84cff2924f73bad8581a1c"),
    ("poly", "multilingual", 9, "70f55123e3023e0ebf499779b95ae5fb0f7046e2cfceb8d014f145d394d5190a"),
    ("reports", "reports", 6, "7cd127a395c7fec0e42eca242ae3ca0590c857c79e232d4f26c6b0e9c5233887"),
]
FIELDS = ("position", "first", "final", "submissions", "interrupted", "requests",
          "input", "cache_read", "uncached_input", "output", "total", "elapsed_ms")


def check(condition, label):
    if not condition:
        raise ValueError("Verification failed: " + str(label))


def recorded_pass(attempt):
    # A correct file alone cannot turn a timeout or request cap into a pass.
    return int(attempt["status"] == "ok" and not attempt["over"] and attempt["grade"] == "pass")


def recount(job, provider, limits):
    key = (job["task"], job["round"], job["agent"])
    check(all(job["revision"][k] == provider[k] for k in ("model", "canonical", "release")), key)
    attempts = job["attempts"]
    check(not job["aborted"] and 1 <= len(attempts) <= limits["attempts"], key)
    totals = Counter()
    for attempt in attempts:
        steps = attempt["steps"]
        check(not attempt.get("failure") and attempt["grade"] != "grader_error", key)
        check(0 < len(steps) == attempt["requests"] <= limits["requests"], key)
        for name in ("input", "cached", "output"):
            values = [s[name] for s in steps]
            check(all(type(n) is int and n >= 0 for n in values), key)
            check(sum(values) == attempt[name], key)
            totals[name] += sum(values)
        check(all(s["cached"] <= s["input"] and s["http"] == 200 for s in steps), key)
        totals.update(requests=len(steps), elapsed_ms=attempt["elapsedMs"])
    check(totals["requests"] == len(job["trace"]) == len(job["sizes"]), key)
    for trace in job["trace"]:
        check(trace["agent"] == job["agent"] and trace["http"] == 200, key)
        check(trace["served"] in (provider["model"], provider["canonical"]), key)
    first = recorded_pass(attempts[0])
    check(not first or len(attempts) == 1, key)
    return dict(position=job["position"], first=first, final=recorded_pass(attempts[-1]),
                submissions=len(attempts), interrupted=0, requests=totals["requests"],
                input=totals["input"], cache_read=totals["cached"],
                uncached_input=totals["input"] - totals["cached"], output=totals["output"],
                total=totals["input"] + totals["output"], elapsed_ms=totals["elapsed_ms"])


def verify(root=ROOT):
    files = {}

    def read(name, digest=None):
        raw = (root / "docs/evals" / name).read_bytes()
        if digest:
            check(hashlib.sha256(raw).hexdigest() == digest, name)
        files["docs/evals/" + name] = raw
        return raw

    model = json.loads(read("agent-go-model-2026-12-27.json",
                            "3207223b622667ded26e79119a0e05a8f467c9b9650fdacf474305f91eb128a4"))
    pairs = defaultdict(dict)
    settings = None
    parent = None
    for tag, cohort, count, pin in COHORTS:
        base = "agent-" + tag + "-2026-12-27/"
        registry = json.loads(read(base + "captures.json", pin))
        source = read(base + "plan.json")
        plan = json.loads(source)
        check(source == (json.dumps(plan, ensure_ascii=False, indent=2) + "\n").encode(), base)
        packed = json.dumps(plan, ensure_ascii=False, separators=(",", ":")).encode()
        check(hashlib.sha256(packed).hexdigest() == registry["plan"], base)
        current = [plan[k] for k in ("provider", "clients", "build", "binary", "limits", "rounds", "rule")]
        if settings is None:
            settings, parent = current, registry["plan"]
        else:
            check(settings == current and plan["parent"] == parent, base)
        provider = plan["provider"]
        check(provider["model"] == model["id"] and provider["canonical"] == model["canonical_id"], base)
        check(len(plan["inputs"]) == count and plan["rounds"] == [1, 2, 3], base)
        jobs = []
        for rnd in plan["rounds"]:
            name = f"round-{rnd}.jsonl"
            rows = [json.loads(line) for line in read(base + name, registry["files"][name]).splitlines()]
            check(len(rows) == count * len(CLIENTS) and all(r["round"] == rnd for r in rows), name)
            jobs.extend(rows)
        scheduled = {(task, rnd, a) for task in plan["inputs"] for rnd in plan["rounds"] for a in CLIENTS}
        check(len(jobs) == len(plan["order"]) == len(scheduled), base)
        check({(r["task"], r["round"], r["agent"]) for r in jobs} == scheduled, base)
        for job, spec in zip(jobs, plan["order"]):
            check(job["plan"] == registry["plan"] and all(job[k] == v for k, v in spec.items()), spec)
            key = (cohort, job["domain"], job["task"], job["round"])
            agent = job["agent"]
            check(job["task"] in plan["inputs"] and agent in CLIENTS and agent not in pairs[key], key)
            pairs[key][agent] = recount(job, provider, plan["limits"])

    # Generate all 40 columns from the plans and request records, then compare
    # the published CSV byte for byte. Never use CSV values as input to scores.
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(["cohort", "domain", "task", "round"] + [a + "_" + f for a in CLIENTS for f in FIELDS])
    for key, trio in pairs.items():
        check(sorted(r["position"] for r in trio.values()) == [1, 2, 3], key)
        writer.writerow([*key, *(trio[a][f] for a in CLIENTS for f in FIELDS)])
    table = "agent-holdouts-2026-12-27.csv"
    check(out.getvalue().encode() == read(table), table)
    return pairs, files


def summary(pairs):
    rows = [r for group in pairs.values() for r in group.values()]
    lines = [f'{len(rows)} jobs, {sum(r["submissions"] for r in rows)} submissions, '
             f'{sum(r["requests"] for r in rows)} requests, {len(pairs)} matched rows',
             "", "Sample     Client     First   Final   First3  Final3       Tokens    Cache"]
    groups = {"Combined": ("repo", "sql", "office"), "Repos": ("repo",), "SQL": ("sql",),
              "Office": ("office",), "Reports": ("reports",)}
    for label, included in groups.items():
        for agent in CLIENTS:
            tasks = defaultdict(Counter)
            total = Counter()
            for (batch, domain, task, _), trio in pairs.items():
                category = "reports" if batch == "reports" else domain
                if category not in included:
                    continue
                total.update(trio[agent])
                tasks[batch, task].update(trio[agent])
            check(tasks and total["input"] > 0, label)
            scores = [f"{total[k]}/{3 * len(tasks)}" for k in ("first", "final")]
            scores += [f"{sum(t[k] == 3 for t in tasks.values())}/{len(tasks)}" for k in ("first", "final")]
            lines.append(f"{label:10} {agent:10} " + "".join(f"{s:8}" for s in scores)
                         + f'{total["total"]:11,}  {total["cache_read"] / total["input"]:7.2%}')
    return "\n".join(lines)


def bundle(path, files, results):
    guide = """# WorldBase C96 · DeepSeek V4.1 Flash 1214

本批由项目维护方选题并验收。WorldBase C96、Pi 0.74.2 和 OpenCode 1.19.3
统一通过 OpenCode Go 调用 DeepSeek V4.1 Flash 1214，采用各自的提示和工具。
每次提交最多 24 次请求、720 秒。每次作业最多允许一次修订。超时和超限均计失分。
每组计划与三轮记录见 docs/evals，CSV 的每行对齐同题同轮的三款客户端。

解压后在本目录运行以下命令。只需要 Python 3.9 或更高版本的标准库。

    python3 -I scripts/agent-matrix/verify_holdouts.py

每道题独立运行三轮。First 和 Final 分别统计首交和最多一次修订后的通过次数。
First3 和 Final3 统计三轮都通过的题数。Combined 含仓库、SQL 和多文件办公题。
Reports 的三表公式任务另计。总 token 为输入加输出，缓存命中率为缓存读取除以总输入。

程序核对计划、摘要与返回型号，从逐请求记录重建同题同轮 CSV。包内不含提交物、
原始会话或凭据。可以复算记录中的成绩，无法重新判题或独立验证服务端权重。
摘要只用于检查与这份脚本固定的数据是否一致。完整报告见原仓库的
benchmarks/results/agent-generalization.md。

## 复算结果

"""
    contents = {**files, "scripts/agent-matrix/verify_holdouts.py": Path(__file__).read_bytes(),
                "README.md": (guide + "".join("    " + line + "\n" for line in results.splitlines())).encode()}
    with zipfile.ZipFile(path, "x") as archive:
        for name, data in sorted(contents.items()):
            info = zipfile.ZipInfo("worldbase-1214-audit/" + name, (2026, 12, 27, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", type=Path, help="also create a new self-contained audit ZIP")
    args = parser.parse_args()
    pairs, files = verify()
    results = summary(pairs)
    print(results)
    if args.zip:
        bundle(args.zip, files, results)
