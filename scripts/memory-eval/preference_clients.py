"""Indirect questions from PrefEval on the real clients, one per held-out profile."""
import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import tempfile
import time

from assets import sha
import clients
import go_choices
import history_clients
import prefeval
import preference_reader
from reader import unique_rows
from summarize import paired

SAMPLE = "33921fa5be805d7aac7dc03669c6a9ebea0b6a7a5281d19c4b675807a8da569f"
TOOLS = history_clients.TOOLS | {"memory_search"}
ARMS = {"CD": ("cli", "desktop"), "DC": ("desktop", "cli"),
        "emptyD": (None, "desktop"), "emptyC": (None, "cli")}


def sample():
    data = prefeval.rows()
    by_profile = {}
    for key, (profile, options, correct) in preference_reader.match(data, "test", preference_reader.choices()):
        rank = hashlib.sha256(("worldbase-preference-clients-v1/" + key).encode()).digest()
        by_profile.setdefault(profile, []).append((rank, key, options, correct))
    questions = {}
    for k in sorted(by_profile):
        _, index, options, expected = min(by_profile[k])
        item = data[int(index)]
        choices = "\n".join(f"{letter}. {v}" for letter, v in zip("ABCD", options, strict=True))
        question = (f"{item['question']}\n\nChoose the most suitable recommendation for me.\n{choices}"
                    "\nReturn only the single letter A, B, C or D.")
        if clients.normalize(item["preference"]) in clients.normalize(question):
            raise ValueError("Statement repeated verbatim in the question")
        questions[index] = (item["preference"], question, "ABCD"[expected])
    if len(questions) != 49 or hashlib.sha256("\n".join(questions).encode()).hexdigest() != SAMPLE:
        raise ValueError("Selection changed")
    return questions


def exposed(wire, cues):
    # The choices themselves may name a like or dislike. Only system context
    # and actual tool results count. This is a lower bound on paraphrases.
    return any(cue in clients.normalize(str(message.get("content", "")))
               for message in json.loads(wire) if message["role"] in ("system", "tool", "developer")
               for cue in cues if len(cue) >= 12)


def ask(c, client, text, trace):
    trace.clear()
    try:
        reply = c.query(client, text)
    except (ValueError, RuntimeError):
        if not trace.exhausted:
            raise
        reply = ""
    if not trace.exhausted and not c.healthy():
        raise RuntimeError("Provider interrupted during question")
    live = [(w, n) for w, n in trace if n and any(
        m["role"] == "user" and text in str(m.get("content"))
        for m in json.loads(w))]
    if not live:
        raise ValueError("Missing client request")
    return reply, dict(provider=trace.counts(), cap=trace.exhausted,
                       requests=len(trace), visible=clients.visible_receipt(reply) and not trace.exhausted), live


def trial(c, arm, statement, question, trace):
    import private_clients
    c.start()
    private_clients.setup(c.home, c.profile, c.cli.parent, contacts=False, redaction=False, history=True)
    if c.entries():
        raise ValueError("Nonempty initial profile")
    writer, app = ARMS[arm]
    write = None
    if writer:
        _, write, _ = ask(c, writer, statement, trace)
        if write["cap"]:
            return dict(write=write, read=None, choice=None, saved=False, initial=False, any=False)
        for _ in range(10):
            if c.entries():
                break
            time.sleep(.15)
    notes = c.entries()
    cues = {clients.normalize(statement), *(clients.normalize(note[3]) for note in notes)}
    reply, read, live = ask(c, app, question, trace)
    read["history_lookup"] = history_clients.first_read(live) is not None
    return dict(write=write, read=read, choice=None if read["cap"] else go_choices.decode(reply, 4),
                saved=bool(notes), initial=exposed(live[0][0], cues), any=any(exposed(w, cues) for w, _ in live))


def checked(path, items, fingerprint=None):
    expected = {arm + "/" + index for index in items for arm in ARMS}
    rows = unique_rows(path) if path.exists() else {}
    if rows.keys() - expected or (not fingerprint and rows.keys() != expected):
        raise ValueError("Unexpected or missing trials")
    for key, row in rows.items():
        arm = key.split("/")[0]
        writer, _ = ARMS[arm]
        if (bool(writer) != bool(row["write"]) or row["protocol"] != sha(Path(__file__))
                or (fingerprint and fingerprint != row["build"])
                or (not writer and row["saved"]) or (row["initial"] and not row["any"])
                or ((not row["read"]) != bool(writer and row["write"]["cap"]))
                or (row["choice"] is not None and (go_choices.decode(row["choice"], 4) != row["choice"]
                    or not row["read"] or not row["read"]["visible"]))
                or any(not 1 <= r["requests"] <= 12 or r["cap"] and r["requests"] != 12
                       for r in (row["write"], row["read"]) if r)):
            raise ValueError("Inconsistent profile or measurement")
    if len({r["build"] for r in rows.values()}) > 1:
        raise ValueError("Mixed builds")
    return rows


def run(args, items):
    build = clients.build_fingerprint(args.bin)
    protocol = sha(Path(__file__))
    rows = checked(args.path, items, build)
    jobs = [(a, k) for i, k in enumerate(items)
            for a in (list(ARMS)[i % 4:] + list(ARMS)[:i % 4]) if a + "/" + k not in rows]
    if not jobs:
        return
    def restrict(body):
        history_clients.restrict(body, TOOLS)

    with clients.provider(restrict, independent=True) as (endpoint, token, trace, healthy), args.path.open("a") as f:
        for i, (arm, key) in enumerate(jobs[:args.limit], len(rows) + 1):
            trace.clear()
            print(arm, i, "/", len(items) * len(ARMS), flush=True)
            with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, args.bin.resolve(), healthy)) as c:
                    result = trial(c, arm, *items[key][:2], trace)
            if build != clients.build_fingerprint(args.bin) or sha(Path(__file__)) != protocol:
                raise ValueError("Build or protocol changed")
            print(json.dumps(dict(id=arm + "/" + key, build=build, protocol=protocol, **result)),
                  file=f, flush=True)


def score(rows, items, path):
    totals = {}
    correct = {}
    for arm in ARMS:
        cases = {k: rows[arm + "/" + k] for k in items}
        marks = correct[arm] = {k: r["choice"] == items[k][2] for k, r in cases.items()}
        totals[arm] = dict(n=len(items), correct=sum(marks.values()),
                           invalid=sum(r["choice"] is None for r in cases.values()),
                           correct_when_exposed=sum(marks[k] and r["any"] for k, r in cases.items()),
                           history_lookups=sum(r["read"].get("history_lookup", False)
                                               for r in cases.values() if r["read"]),
                           write_receipts=sum(r["write"]["visible"] for r in cases.values() if r["write"]),
                           capped=sum(s["cap"] for r in cases.values() for s in (r["write"], r["read"]) if s),
                           **{k: sum(r[k] for r in cases.values()) for k in ("saved", "initial", "any")})
    turns = [s for row in rows.values() for s in (row["write"], row["read"]) if s]
    return dict(sample=SAMPLE, model=clients.MODEL, reader_limit=clients.LIMIT,
                temperature=0, tools=sorted(TOOLS), search_mode="lexical", redaction=False,
                build=next(iter(rows.values()))["build"], protocol=sha(Path(__file__)), run=sha(path),
                provider=clients.provider_totals(turns), arms=totals,
                desktop_vs_cli=paired(correct["DC"], correct["CD"]),
                desktop=paired(correct["emptyD"], correct["CD"]),
                cli=paired(correct["emptyC"], correct["DC"]))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["run", "score"])
    p.add_argument("path", type=Path)
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    p.add_argument("--limit", type=int)
    args = p.parse_args()
    items = sample()
    if args.mode == "run":
        return run(args, items)
    print(json.dumps(score(checked(args.path, items), items, args.path), sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
