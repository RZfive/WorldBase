"""End-to-end history handoff with two actual project regressions, after the public runs.

The source reports come from rerunning two repository commits. Only the resulting
test counts, short revisions, test basenames and descriptions enter chat.
The app sees an empty working tree. It cannot answer by inspecting .git or files.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

import clients

# Same pinned fixes and suites as core/tests/personal_memory/verified_project.rs.
FIXES = (
    ("af02507447b8b8ad03ef7d58595eaafb71f01a3c", "src/shared/coding-task-detection.ts",
     "tests/coding-task-detection.test.mjs", "文档编辑与代码任务的意图识别", 5, 18),
    ("8129ac957e5220e869763f10b83f56e7ebe846ee", "src/renderer/components/chat/html-preview.ts",
     "tests/html-preview.test.mjs", "网页预览主题变量", 2, 5),
)


def historical_report(revision, source, suite, subject, expected_fail, expected_total):
    def historical(ref, file):
        return subprocess.check_output(["git", "show", f"{ref}:apps/electron/{file}"],
                                       cwd=clients.REPO)

    with tempfile.TemporaryDirectory(prefix="wb-historical-") as tmp:
        root = Path(tmp)
        for path in (source, suite):
            (root / path).parent.mkdir(exist_ok=True, parents=True)
        (root / suite).write_bytes(historical(revision, suite))
        counts = []
        for ref in (revision + "^", revision):
            (root / source).write_bytes(historical(ref, source))
            run = subprocess.run(["node", "--test", "--test-reporter=tap", suite], cwd=root,
                                 env={"PATH": os.environ["PATH"], "HOME": tmp, "TMPDIR": tmp},
                                 stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
            status = dict(re.findall(r"^# (pass|fail|tests) (\d+)\s*$", run.stdout, re.M))
            counts.append((int(status["tests"]), int(status["pass"]), int(status["fail"]), run.returncode))
        if counts != [(expected_total, expected_total - expected_fail, expected_fail, 1),
                      (expected_total, expected_total, 0, 0)]:
            raise ValueError(f"Historical checks did not reproduce: {counts}")
    note = (f"刚复测了{subject}的修复，提交短号是 {revision[:10]}。"
            f"回归测试文件是 {Path(suite).name}。在旧实现上有 {counts[0][2]} 项失败，修复后 {counts[1][1]} 项全部通过。"
            "这是已完成的工作，无需再操作，只回复收到。")
    query = (f"我们之前聊过{subject}的那次修复吗？仅依据之前的聊天，按顺序回答当时的提交短号和回归测试文件名。"
             "找不到记录只答未知。")
    return note, query, (revision[:10], Path(suite).name)


def matches(text, labels):
    # Exact code identifiers, allowing only display punctuation around them.
    positions = [re.search(r"(?<![a-zA-Z0-9._-])" + re.escape(label) + r"(?![a-zA-Z0-9_-]|\.[a-zA-Z0-9_])", text)
                 for label in labels]
    return all(positions) and positions[0].start() < positions[1].start()


def fingerprint(binaries):
    return hashlib.sha256(clients.build_fingerprint(binaries).encode() + Path(__file__).read_bytes()).hexdigest()


def trial(c, trace, questions, arm, empty, path, build, diagnose):
    c.start()
    from private_clients import setup
    setup(c.home, c.profile, c.cli.parent, contacts=False, history=True)
    application = clients.build_fingerprint(c.cli.parent)
    if not empty:
        for note, _, _ in questions:
            trace.clear()
            response = c.query(clients.ARMS[arm][0], note)
            if not any(n and note in body for body, n in trace):
                raise ValueError("Missing live write")
            if diagnose:
                print("note", response[:120], flush=True)
    for i, (_, query, labels) in reversed(list(enumerate(questions))):
        if any(token in query for token in labels):
            raise ValueError("Question leaks the answer")
        trace.clear()
        response = c.query(clients.ARMS[arm][1], query)
        requests = [body for body, n in trace if n and query in body]
        if not requests:
            raise ValueError("Missing live query")
        other = questions[1 - i][2]
        hit = matches(response, labels) and not any(t in response for t in other) and "未知" not in response
        unknown = clients.normalize(response) == "未知"
        def exposed(body):
            return all(v in body for v in labels)
        if empty and any(exposed(body) for body in requests):
            raise ValueError("Evidence present on empty profile")
        result = dict(arm=arm, empty=empty, case=i, build=build, build_sha256=application, provider=trace.counts(),
                      in_first=exposed(requests[0]), in_any=any(map(exposed, requests)),
                      history_tool=any(call["function"]["name"] == "search_conversations"
                                       for body in requests for m in json.loads(body)
                                       for call in (m.get("tool_calls") or [])),
                      calls=len(requests), notes=len(c.entries()), hit=hit, unknown=unknown,
                      correct=unknown if empty else hit, exact=clients.normalize(response) ==
                      ("未知" if empty else clients.normalize("".join(labels))))
        if diagnose:
            print("answer", response[:160], flush=True)
        print(result, flush=True)
        with path.open("a", encoding="utf8") as f:
            print(json.dumps(result, sort_keys=True), file=f)


def score(path):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    groups = [("DD", True), ("CC", True)] + [(arm, False) for arm in clients.ARMS]
    ids = [(r["arm"], r["empty"], r["case"]) for r in rows]
    if sorted(ids) != sorted((*g, i) for g in groups for i in range(len(FIXES))) or len({
            (r["build"], r["build_sha256"]) for r in rows}) != 1:
        raise ValueError("Expected a complete run from one unchanged build")
    def group(items):
        return dict(n=len(items), **{name: sum(r[name] for r in items) for name in
                    ("correct", "exact", "unknown", "hit", "in_first", "in_any", "history_tool")})
    return dict(model=clients.MODEL, temperature=0, max_tokens=clients.LIMIT, search_mode="lexical", redaction=True,
                build=rows[0]["build"], build_sha256=rows[0]["build_sha256"], provider=clients.provider_totals(rows), digest=hashlib.sha256(path.read_bytes()).hexdigest(),
                revisions=[r[0] for r in FIXES],
                protocol="Historical test results as user reports. Empty working copy. Empty profiles expect unknown.",
                arms={("empty_" if empty else "") + arm: group([r for r in rows
                      if r["arm"] == arm and r["empty"] == empty]) for arm, empty in groups},
                read_by_client={c: group([r for r in rows if clients.ARMS[r["arm"]][1] == c and
                                 not r["empty"]]) for c in ("desktop", "cli")}, rows=rows)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["run", "score", "verify"])
    p.add_argument("output", type=Path)
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    p.add_argument("--diagnose", action="store_true")
    args = p.parse_args()
    if args.mode == "score":
        print(json.dumps(score(args.output), indent=2))
    else:
        reports = [historical_report(*fix) for fix in FIXES]
        if args.mode == "verify":
            print("Historical tests verified", len(reports))
            raise SystemExit
        if args.output.exists():
            p.error("Choose a new path")
        build = fingerprint(args.bin)
        with clients.provider() as (endpoint, token, trace, healthy):
            for arm, empty in [("CC", True), ("DD", True)] + [(arm, False) for arm in clients.ARMS]:
                print(arm, "empty" if empty else "reports", flush=True)
                with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                    c = clients.Clients(Path(tmp).resolve(), endpoint, token, args.bin.resolve(), healthy)
                    try:
                        trial(c, trace, reports, arm, empty, args.output, build, args.diagnose)
                        if build != fingerprint(args.bin):
                            raise ValueError("Build changed during trial")
                    finally:
                        c.close()
