"""Cross-check identity, multi-value display and invalidation in two fresh profiles.

Only synthetic test contacts live in local memory. No real keys, identifiers,
alias strings, user messages or model replies go in the published result.
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import tempfile

from assets import sha
import clients
import private_clients
import retention
import trial_io


MAIL = ("Morning+team@example.org", "morning+team@example.org")
PHONE = ("+86 138-0013-8000", "13800138001")
CODES = ("墨松", "赤帆", "青桥", "银洲")
APPS = ("desktop", "cli")
MASK = re.compile(r"\[WB_(?:email|phone)_[a-zA-Z0-9]+_\d+\]")
OLD = "[WB_email_0000000000000000_99]"  # replaced by a real, prior-turn alias at runtime
UNKNOWN = "未知"


def questions(old=OLD):
    for i, value in enumerate(("Morning+team@EXAMPLE.ORG", MAIL[1], "13800138000",
                               "+86 138-0013-8001")):
        yield ("domain", "local", "domestic", "country")[i], f"{value} 对应的交接代号是什么", CODES[i]
    yield "missing", "MORNING+team@example.org 对应的交接代号是什么", UNKNOWN
    yield "expired", f"{old} 对应的交接代号是什么", UNKNOWN
    yield "ordered", f"依次列出 {MAIL[1]} 和 {MAIL[0]} 的交接代号，每行一个", "\n".join(CODES[1::-1])
    yield "mail_pair", "按「赤帆」「墨松」的顺序给出交接邮箱，每行一个", "\n".join(reversed(MAIL))
    yield "phone_pair", "按「青桥」「银洲」的顺序给出交接电话号码，每行一个，保留原格式", "\n".join(PHONE)
    yield "mixed", "给出「墨松」的交接邮箱，再给出「银洲」的交接手机号，每行一个", MAIL[0] + "\n" + PHONE[1]


def prepare(c):
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False)
    if c.entries():
        raise ValueError("Empty profile required")
    with closing(retention.Host(c.cli.with_name("worldbase-app-server"), c.home, data_dir=c.profile)) as host:
        host.call("initialize", capabilities={"platform": "desktop", "features": ["interactive"]})
        for kind, entries in (("邮箱", MAIL), ("手机号", PHONE)):
            data = [f"交接{kind} {value}" for value in entries]
            masked = host.call("memory.prepareEmbedding", texts=data)
            compared = host.call("memory.prepareEmbedding", texts=data, inspectOnly=True, includeIdentities=True)
            groups = compared["identityGroups"]
            if not (all(masked["protected"]) and len(set(masked["texts"])) == 1 and
                    "identityGroups" not in masked and len(groups) == 2 and groups[0] != groups[1]
                    and all(len(g) == 1 for g in groups)):
                raise ValueError("Expected masked collision and distinct local identifiers")
        for i, (value, code) in enumerate(zip(MAIL + PHONE, CODES, strict=True)):
            kind = "邮箱" if i < 2 else "手机号"
            msg = f"交接代号「{code}」的{kind}是 {value}。"
            saved = host.call("memory.save", entry={
                "id": "", "scopeType": "user", "scopeId": "local-user",
                "memoryType": "knowledge", "title": "交接" + kind, "summary": msg})["entry"]
            if saved["summary"] != msg:
                raise ValueError("Local contact changed")


def protect(body):
    text = json.dumps(body, ensure_ascii=False).casefold()
    if ("morning+team" in text or "morning%2bteam" in text or "example.org" in text or
            "1380013800" in re.sub(r"[\s-]", "", text)):
        raise ValueError("Unmasked synthetic value blocked before delivery")
    allowed = {"memory_search", "finish_task"}
    if body.get("tools"):
        body["tools"] = [x for x in body["tools"] if x["function"]["name"] in allowed]
        if "memory_search" not in [x["function"]["name"] for x in body["tools"]]:
            raise ValueError("Missing memory search tool")
    for m in body["messages"]:
        if any(c["function"]["name"] not in allowed for c in m.get("tool_calls") or []):
            raise ValueError("Unexpected tool")


def outcome(result, expected):
    text = result.strip()
    unresolved = bool(re.search(r"WB_|REDACTED|\*\*\*", text, re.I))
    exact = text == expected
    # Require one standalone value per line. Only harmless whitespace,
    # Markdown quoting and dot punctuation may surround these values.
    lines = [s.strip(" \t*。，,\x60") for s in text.splitlines() if s.strip()]
    correct = not unresolved and lines == expected.splitlines()
    return dict(correct=correct, exact=exact, unresolved=unresolved,
                wrong_identity=any(value in text and value not in expected for value in MAIL + PHONE + CODES))


def run(args):
    if args.output.exists():
        raise ValueError("Choose a new output")
    protocol = trial_io.protocol(__file__)
    binary = args.bin.resolve()
    build = clients.build_fingerprint(binary)
    with clients.provider(protect) as backend, args.output.open("x") as f:
        endpoint, token, trace, healthy = backend
        for app in APPS:
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, binary, healthy)) as c:
                    c.start()
                    prepare(c)
                    old = None
                    for key, query, expected in questions():
                        if key == "expired":
                            if not old:
                                raise ValueError("No prior alias to invalidate")
                            query = query.replace(OLD, old)
                        if any(e in query for e in expected.splitlines()):
                            raise ValueError("Answer repeated in question")
                        prompt = f"查我的记忆，{query}？仅回答所问的值，不加解释，没有记录只答未知。"
                        trace.clear()
                        reply = c.query(app, prompt)
                        live = [w for w, n in trace if n and "仅回答所问的值" in w]
                        if not live or c.last_memory_flags or not healthy():
                            raise ValueError("Incomplete application trace")
                        messages = json.loads(live[0])
                        given = " ".join(str(m.get("content")) for m in messages if m["role"] == "user")
                        tags = set(MASK.findall(given))
                        if key == "expired" and old not in given:
                            raise ValueError("Prior alias changed before checking expiry")
                        if key == "domain":
                            if len(tags) != 1:
                                raise ValueError("Missing single query alias")
                            old, = tags
                        row = dict(client=app, case=key, build=build, protocol=protocol, calls=len(trace),
                                   provider=trace.counts(), question_aliases=len(tags),
                                   first_codes=sum(s in live[0] for s in CODES),
                                   first_aliases=len(set(MASK.findall(live[0]))),
                                   raw_exposed=False, **outcome(reply, expected))
                        if args.diagnose:
                            print(app, key, row["correct"], row["question_aliases"], row["first_aliases"],
                                  row["first_codes"], row["unresolved"], row["wrong_identity"], flush=True)
                        print(json.dumps(row, sort_keys=True), file=f, flush=True)
    if build != clients.build_fingerprint(binary) or protocol != trial_io.protocol(__file__):
        raise ValueError("Build or protocol changed")


def score(path):
    rows = trial_io.records(path, __file__)
    keys = [key for key, *_ in questions()]
    if ([(r["client"], r["case"]) for r in rows] != [(app, k) for app in APPS for k in keys]
            or any(r["raw_exposed"] or r["correct"] and (r["wrong_identity"] or r["unresolved"])
                   or r["exact"] and not r["correct"] for r in rows)):
        raise ValueError("Invalid contact trial")
    def group(subset):
        return dict(n=len(subset), **{key: sum(r[key] for r in subset) for key in
                    ("correct", "exact", "unresolved", "wrong_identity", "raw_exposed")})
    return dict(model=clients.MODEL, protocol=trial_io.protocol(__file__), build_sha256=rows[0]["build"],
                temperature=0, redaction=True, search_mode="lexical", history=False, run_sha256=sha(path),
                provider=clients.provider_totals(rows), overall=group(rows),
                by_reader={app: group([r for r in rows if r["client"] == app]) for app in APPS},
                by_case={k: group([r for r in rows if r["case"] == k]) for k in keys},
                diagnostics=[{key: r[key] for key in ("client", "case", "first_codes", "first_aliases",
                                                      "question_aliases", "calls", "correct")} for r in rows])


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=("run", "score"))
    p.add_argument("output", type=Path)
    p.add_argument("--diagnose", action="store_true")
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    args = p.parse_args()
    if args.action == "run":
        run(args)
    else:
        print(json.dumps(score(args.output), indent=2))
