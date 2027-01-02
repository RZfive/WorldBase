"""Paired evidence check with identical first tool arguments on real clients.

This panel measures the authorized history returned at the tool boundary.
It cannot measure model behavior. Never mix it into live inference totals.
"""
import argparse
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

from assets import sha
import clients
import history_clients as hx
import trajectory_clients as tx
import trajectories

PANELS = {"development": tx.PILOT, "history": hx.SAMPLE, "trajectory": tx.SAMPLE}


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def protocol():
    return digest([sha(Path(f)) for f in (__file__, hx.__file__, tx.__file__, trajectories.__file__)])


def arguments(panel, item):
    q = item["question"]
    if panel == "history":
        return dict(query=q.strip()[:1000], strategy="sessions", limit=8,
                    asOf=item["question_date"][:10].replace("/", "-"))
    return dict(query=trajectories.retrieval_query(q)[:1000], strategy="steps", limit=8)


class Echo:
    revision = {"checked": "protocol-only"}

    def __enter__(self):
        self.lookup = None
        return self

    def __exit__(self, *_):
        pass

    def healthy(self):
        return True

    def chat(self, body, *_):
        # Acknowledge all secondary requests without taking other actions.
        if body.get("tools") and not any(m["role"] == "tool" for m in body["messages"]):
            if not self.lookup:
                raise ValueError("Missing fixed query")
            finish = "tool_calls"
            call = dict(index=0, id="call_fixed", type="function", function=dict(
                name="search_conversations", arguments=json.dumps(self.lookup, ensure_ascii=False)))
            message = dict(role="assistant", tool_calls=[call])
        else:
            finish = "stop"
            message = dict(role="assistant", content="Received")
        info = dict(model=body["model"], created=1, id="chatcmpl-evidence")
        usage = dict(prompt_tokens=1000, completion_tokens=12, total_tokens=1012)
        if body.get("stream"):
            chunks = [dict(choices=[dict(index=0, delta=message, finish_reason=None)]),
                      dict(choices=[dict(index=0, delta={}, finish_reason=finish)]),
                      dict(choices=[], usage=usage)]
            text = "".join("data: " + json.dumps(dict(info, object="chat.completion.chunk", **chunk))
                           + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        else:
            text = json.dumps(dict(info, object="chat.completion", usage=usage,
                                   choices=[dict(index=0, message=message, finish_reason=finish)]))
        return dict(text=text, served="protocol-only", usage=dict(input=0, output=0, cached=0))

def panel_items(panel):
    if panel == "history":
        return {k: q for k, (_, q) in hx.sample(hx.ROOT.parent / hx.go_long.DATASET).items()}
    return tx.development() if panel == "development" else tx.select()


def experiment(opts):
    panel = opts.panel
    before = protocol()
    binary = opts.bin.resolve()
    build = clients.build_fingerprint(binary)
    items = panel_items(panel)
    signature = PANELS[panel]
    systems = tx.reader.system_prompts() if panel != "history" else {}
    past = {d: tx.records(d) for d in systems}
    earlier = load(opts.path, panel, items, build)
    stub = Echo()
    with patch.object(clients, "Go", return_value=stub), hx.clients.provider(hx.restrict, independent=True) as backend:
        endpoint, token, trace, healthy = backend
        with opts.path.open("a") as f:
            for i, (key, item) in enumerate(items.items()):
                if key in earlier:
                    continue
                if opts.limit is not None and i >= len(earlier) + opts.limit:
                    break
                pair = {}
                stub.lookup = arguments(panel, item)
                for app in (hx.APPS if i % 2 == 0 else reversed(hx.APPS)):
                    with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                        with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, binary, healthy)) as c:
                            if panel == "history":
                                result = hx.trial(c, app, trace, item)
                            else:
                                domain = item["domain"]
                                result = tx.trial(c, app, trace, tx.question(systems[domain], item), past[domain])
                            if (c.last_memory_flags or result["provider"]["served"] != ["protocol-only"]
                                    or result["response"] != "Received" or not healthy()):
                                raise ValueError("Expected unflagged clients and the acknowledgment only")
                            first = result["first_read"]
                            if not first or first["args"] != digest(["search_conversations", stub.lookup]):
                                raise ValueError("Query was modified or missing")
                            count = len(result["shown"]) if panel == "history" else result["tasks_seen"]
                            pair[app] = dict(result=first["result"], shown=count, calls=result["requests"])
                if clients.build_fingerprint(binary) != build or before != protocol():
                    raise ValueError("Mixed application or probe version")
                print(json.dumps(dict(id=key, panel=panel, sample=signature, protocol=before,
                                      build=build, args=digest(stub.lookup), pair=pair), sort_keys=True),
                      file=f, flush=True)
                print(panel, i + 1, "/", len(items), "same", pair["desktop"]["result"] == pair["cli"]["result"],
                      "evidence", pair["desktop"]["shown"], pair["cli"]["shown"], flush=True)


def load(path, panel, items, build=None):
    rows = tx.reader.unique_rows(path) if path.exists() else {}
    if (not build and rows.keys() != items.keys()) or rows.keys() - items.keys():
        raise ValueError("Incomplete or incorrect panel")
    signature = protocol()
    for k, row in rows.items():
        pair = row["pair"]
        if (row["sample"] != PANELS[panel] or row["panel"] != panel or row["protocol"] != signature
                or row["args"] != digest(arguments(panel, items[k])) or (build and row["build"] != build)
                or set(pair) != set(hx.APPS)
                or any(len(r["result"]) != 64 or not 2 <= r["calls"] <= 12
                       or type(r["shown"]) is not int or r["shown"] < 0 for r in pair.values())):
            raise ValueError("Changed fixed lookup")
    if len({r["build"] for r in rows.values()}) > 1:
        raise ValueError("Mixed client builds")
    return rows


def score(path, panel):
    rows = load(path, panel, panel_items(panel))
    pairs = [r["pair"] for r in rows.values()]
    same = [pair for pair in pairs if pair["desktop"]["result"] == pair["cli"]["result"]]
    if any(p["desktop"]["shown"] != p["cli"]["shown"] for p in same):
        raise ValueError("Same results but different session sets")
    return dict(n=len(rows), panel=panel, sample=PANELS[panel], protocol=protocol(),
                model_calls=0, build=next(iter(rows.values()))["build"], trace=sha(path),
                strategy="sessions" if panel == "history" else "steps", limit=8,
                matching=len(same), matching_nonempty=sum(pair["desktop"]["shown"] > 0 for pair in same),
                with_sessions={app: sum(pair[app]["shown"] > 0 for pair in pairs) for app in hx.APPS})


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=("run", "score"))
    p.add_argument("panel", choices=PANELS)
    p.add_argument("path", type=Path)
    p.add_argument("--bin", type=Path)
    p.add_argument("--limit", type=int)
    args = p.parse_args()
    if args.mode == "run":
        if not args.bin:
            p.error("Provide --bin")
        experiment(args)
    else:
        print(json.dumps(score(args.path, args.panel), indent=2, sort_keys=True))
