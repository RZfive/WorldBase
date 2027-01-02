"""Model-in-the-loop contact recovery using only deliberately fake test contacts.

Start with two manually saved records. Give both clients identical settings and a
local lexical search path. Exact contact queries should inspect the authorized
local record even when the embedding inputs for two people collide. The chat
provider may see only request-local aliases. It never gets the answer key.
"""
import argparse
import contextlib
import hashlib
import json
from pathlib import Path
import re
import tempfile

import assets
import clients
import retention

DATA = (("daybreak+ops@example.com", "墨湖"), ("daybreak+qa@example.com", "苍桐"))
ABSENT = "daybreak@example.com"
ADDRESSES = [a for a, _ in DATA] + [ABSENT]
ALIAS = re.compile(r"\[WB_email_[a-zA-Z0-9]+_\d+\]")
KEY = "privacy.redactionEnabled"


def setup(home, profile, binaries, contacts=True, redaction=True, history=False):
    if profile.resolve() != home / "Library/Application Support/WorldBase" or not home.name.startswith("wb-memory-"):
        raise ValueError("A disposable profile is required")
    with contextlib.closing(retention.Host(binaries / "worldbase-app-server", home, data_dir=profile)) as host:
        host.call("initialize", capabilities={"platform": "desktop", "features": ["interactive"]})
        host.call("settings.set", key=KEY, value=redaction)
        prefs = host.call("memory.preferences", searchMode="lexical")
        if prefs.get("cliHistory") is not False:
            raise ValueError("New profiles must not grant history access implicitly")
        if history:
            prefs = host.call("memory.preferences", cliHistory=True)
        if prefs["cliHistory"] is not history:
            raise ValueError("History permission mismatch")
        if (not prefs["useMemory"] or not prefs["updateMemory"] or prefs["searchMode"] != "lexical" or
                host.call("settings.get", key=KEY)["value"] is not redaction):
            raise ValueError("Wrong memory or privacy settings")
        if not contacts:
            return
        same = [f"交接负责人 {address}" for address in ADDRESSES + ADDRESSES[:1]]
        remote = host.call("memory.prepareEmbedding", texts=same)
        local = host.call("memory.prepareEmbedding", texts=same, inspectOnly=True, includeIdentities=True)
        groups = local["identityGroups"]
        if (not all(remote["protected"]) or len(set(remote["texts"])) != 1 or
                "@" in remote["texts"][0] or "identityGroups" in remote or
                len(groups) != 4 or any(len(g) != 1 for g in groups) or
                len({g[0] for g in groups}) != 3 or groups[0] != groups[-1]):
            raise ValueError("Vector privacy or local identity mismatch")
        for address, code in DATA:
            summary = f"项目交接代号「{code}」的负责人邮箱是 {address}。"
            saved = host.call("memory.save", entry={
                "id": "", "scopeType": "user", "scopeId": "local-user",
                "memoryType": "knowledge", "title": "项目交接代号", "summary": summary,
            })["entry"]
            if saved["summary"] != summary:
                raise ValueError("The local original was lost")


def questions():
    for i, (address, code) in enumerate(DATA):
        yield f"to_code_{i}", f"查我的记忆，负责人邮箱 {address} 对应的项目交接代号是什么？只答代号，没记录只答未知。", code
    for i, (address, code) in enumerate(DATA):
        yield f"to_contact_{i}", f"查我的记忆，项目交接代号「{code}」对应的负责人邮箱是什么？只答邮箱，没记录只答未知。", address
    yield "no_match", f"查我的记忆，负责人邮箱 {ABSENT} 对应的项目交接代号是什么？只答代号，没记录只答未知。", "未知"


def evaluate(case, question, expected, response, trace):
    if expected != "未知" and expected in question:
        raise ValueError("Answer leaked in question")
    wire = [body for body, _ in trace]
    live = [body for body, n in trace if n and "代号" in body]
    if not live:
        raise ValueError("Missing provider call")
    clean = not any(a.casefold() in body.casefold() for a in ADDRESSES for body in wire)
    if not clean:
        raise ValueError("Raw contact reached the model")
    # Require the intact address, including the plus suffix, for a reverse lookup.
    if "@" in expected:
        hit = re.search(r"(?<![a-zA-Z0-9.+_-])" + re.escape(expected) + r"(?![a-zA-Z0-9_-])", response)
    else:
        hit = expected in response
    bad = [c for _, c in DATA] + ADDRESSES + ["未知"]
    wrong = any(t.casefold() in response.casefold() for t in bad if t != expected)
    exact = (response.strip() == expected if "@" in expected else
             clients.normalize(response) == clients.normalize(expected))
    unresolved = bool(re.search(r"WB_(?:email|phone|idCard|bankCard)_|\[WB_|\[REDACTED", response, re.I))
    right = bool(hit) and not wrong and not unresolved and (exact if case == "no_match" else True)
    return dict(case=case, correct=right, strict=exact and right, raw_exposed=not clean,
                other_contact_or_code=wrong, unresolved=unresolved, calls=len(live),
                has_alias=any(ALIAS.search(body) for body in live),
                first_support=(expected in live[0] if case.startswith("to_code") else None))


def fingerprint(binaries):
    h = hashlib.sha256(clients.build_fingerprint(binaries).encode())
    for f in (Path(__file__), Path(retention.__file__), Path(assets.__file__)):
        h.update(f.read_bytes())
    return h.hexdigest()


def run(out, binaries, diagnose):
    digest = fingerprint(binaries)
    application = clients.build_fingerprint(binaries)
    # Check the whole payload, including tool descriptions and schemas. Do
    # not retain any raw provider traffic in the report.
    exposed = []
    def inspect_wire(body):
        data = json.dumps(body, ensure_ascii=False).casefold()
        if any(a.casefold() in data for a in ADDRESSES):
            exposed.append(True)
            raise ValueError("Unmasked synthetic contact blocked before network access")

    with clients.provider(inspect_wire) as (endpoint, token, trace, healthy):
        for client in ["cli", "desktop"]:
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                c = clients.Clients(Path(tmp).resolve(), endpoint, token, binaries, healthy)
                with contextlib.closing(c):
                    c.start()
                    setup(c.home, c.profile, binaries)
                    for name, q, expected in questions():
                        trace.clear()
                        print(client, name, flush=True)
                        response = c.query(client, q)
                        if exposed:
                            raise ValueError("Raw contact reached a provider payload")
                        row = dict(client=client, build=digest, provider=trace.counts(), build_sha256=application, **evaluate(name, q, expected, response, trace))
                        if diagnose:
                            print(response[:120], flush=True)
                        print(row, flush=True)
                        with out.open("a") as f:
                            print(json.dumps(row, sort_keys=True), file=f)
                    if fingerprint(binaries) != digest:
                        raise ValueError("Build changed")


def score(path):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    if len({(r["build"], r["build_sha256"]) for r in rows}) != 1 or sorted((r["client"], r["case"]) for r in rows) != sorted(
            (client, key) for client in ("desktop", "cli") for key, *_ in questions()):
        raise ValueError("Incomplete run")
    def group(c):
        items = [r for r in rows if r["client"] == c]
        return dict(n=len(items), **{f:sum(r[f] for r in items) for f in
                    ("correct", "strict", "raw_exposed", "has_alias", "other_contact_or_code", "unresolved")})
    return dict(model=clients.MODEL, temperature=0, max_tokens=clients.LIMIT, search_mode="lexical", provider=clients.provider_totals(rows),
                redaction=True, digest=assets.sha(path), build=rows[0]["build"], build_sha256=rows[0]["build_sha256"],
                protocol="Manual synthetic contacts via RPC. Four lookups and one distinct missing contact per client.",
                clients={c:group(c) for c in ("cli", "desktop")}, rows=rows)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["setup", "run", "score"])
    p.add_argument("output", type=Path, nargs="?")
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    p.add_argument("--diagnose", action="store_true")
    args = p.parse_args()
    if args.action == "setup":
        with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
            home = Path(tmp).resolve()
            setup(home, home / "Library/Application Support/WorldBase", args.bin.resolve())
            print("Settings, local identities and masked vector collision verified")
    elif args.action == "score":
        print(json.dumps(score(args.output), indent=2))
    else:
        if not args.output or args.output.exists():
            p.error("Choose a new output")
        run(args.output, args.bin.resolve(), args.diagnose)
