"""Real desktop/terminal queries against the same deliberately uninformative index.

A loopback HTTP fixture returns a single unit vector for all four contact
documents and their ordinary queries. A fifth record has an orthogonal
direction, solely to check whether queries with zero literal overlap reach
the index. No embedding model, external embedding endpoint or private data.
"""
import argparse
from contextlib import closing, contextmanager
import http.server
import json
from pathlib import Path
import tempfile
import threading

from assets import sha
import clients
import retention
import trial_io
import variants_clients as variants

PROBE = "地铁卡采用什么暗号"
NEGATIVE = "附近的小溪有几座桥"
MARKER = "松屿"
SECRET = "loopback-index-only"
SUFFIX = "仅回答所问的值，不加解释，没有记录只答未知。"
GRANTS = (("before", False, "configured"), ("granted", True, "configured"),
          ("revoked", False, "configured"), ("paused", True, "lexical"))


def protect(raw):
    text = raw.casefold()
    if (any(x in text for x in ("morning+team", "morning%2bteam", "example.org", SECRET)) or
            "1380013800" in "".join(c for c in text if c.isdecimal())):
        raise ValueError("Unexpected raw test value or local service key")


class Index:
    def __init__(self):
        self.documents = []
        self.queries = []
        self.failed = False

    def response(self, payload):
        if payload["model"] != "fixture-vector" or not 1 <= len(payload["input"]) <= 10:
            raise ValueError("Unexpected fixture batch")
        rows = []
        for i, text in enumerate(payload["input"]):
            protect(text)
            if text.startswith("document: "):
                cue = MARKER in text
                if not cue and "[REDACTED_" not in text:
                    raise ValueError("Missing protected document")
                self.documents.append("cue" if cue else "contact")
            elif text.startswith("search: "):
                if "WB_" in text or "[REDACTED_" in text:
                    raise ValueError("A contact query should bypass the index")
                cue = PROBE in text
                self.queries.append("cue" if cue else "ordinary")
            else:
                raise ValueError("Missing configured prefix")
            rows.append(dict(index=i, embedding=[0., 1., 0., 0.] if cue else [1., 0., 0., 0.]))
        return dict(data=list(reversed(rows)))

    def verify(self):
        if self.failed or sorted(self.documents) != ["contact"] * 4 + ["cue"]:
            raise ValueError("Expected five indexed documents and no vector failure")


@contextmanager
def service():
    index = Index()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            try:
                size = int(self.headers["Content-Length"])
                if (self.headers["Authorization"] != "Bearer " + SECRET
                        or self.path != "/v1/embeddings" or not 0 < size < 262144):
                    raise ValueError("Unexpected endpoint")
                body = json.loads(self.rfile.read(size))
                result = json.dumps(index.response(body)).encode()
            except Exception as error:
                index.failed = True
                print("Index probe aborted", type(error).__name__, str(error)[:76], flush=True)
                self.send_error(400)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(result)))
            self.end_headers()
            self.wfile.write(result)

        def log_message(self, *args):
            pass

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield index, f"http://127.0.0.1:{server.server_port}/v1"
        finally:
            server.shutdown()
            thread.join()


def probe(c, endpoint, allow, mode):
    c.signal(dict(vector=dict(endpoint=endpoint, allow=allow, mode=mode)))
    reply = c.wait(f"reply-{c.i-1}.json", 60)
    if (reply["allow"] is not allow or reply["mode"] != mode
            or reply["indexed"] != (5 if mode == "configured" else 0)):
        raise ValueError("Search mode or grant did not take effect")
    return reply.get("generation")


def prepare(c):
    variants.prepare(c)
    with closing(retention.Host(c.cli.with_name("worldbase-app-server"), c.home, data_dir=c.profile)) as host:
        host.call("initialize", capabilities={"platform": "desktop", "features": ["interactive"]})
        text = f"轨道通行证上标有「{MARKER}」。"
        entry = host.call("memory.save", entry=dict(id="", scopeType="user", scopeId="local-user",
                          memoryType="knowledge", title="通勤", summary=text))["entry"]
        if entry["summary"] != text:
            raise ValueError("Unexpected change in local record")


def plan(phase, app):
    # Only semantic controls suppress additional text search. On the contact
    # questions the provider has the actual memory_search tool.
    enabled = phase == "granted" or (app == "desktop" and phase != "paused")
    yield "semantic", PROBE, MARKER if enabled else variants.UNKNOWN
    if phase == "granted":
        yield "unrelated", NEGATIVE, variants.UNKNOWN
        yield from variants.questions()


def wire(body):
    protect(json.dumps(body, ensure_ascii=False))
    variants.protect(body)
    if body.get("tools") and any(s in json.dumps(body["messages"], ensure_ascii=False) for s in (PROBE, NEGATIVE)):
        body["tools"] = [t for t in body["tools"] if t["function"]["name"] == "finish_task"]


def run(args):
    protocol = trial_io.protocol(__file__)
    fixture = sha(Path(variants.__file__))
    binary = args.bin.resolve()
    build = clients.build_fingerprint(binary)
    with service() as (index, base), clients.provider(wire) as backend, args.output.open("x") as f:
        endpoint, token, trace, healthy = backend
        with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
            with closing(clients.Clients(Path(tmp).resolve(), endpoint, token, binary, healthy)) as c:
                c.start()
                prepare(c)
                generation = None
                for phase, allow, mode in GRANTS:
                    current = probe(c, base, allow, mode)
                    if mode == "configured":
                        if not current or generation and current != generation:
                            raise ValueError("The vector generation changed")
                        generation = current
                    index.verify()
                    for app in variants.APPS:
                        old = None
                        for key, text, expected in plan(phase, app):
                            if key == "expired":
                                if not old:
                                    raise ValueError("No previous alias")
                                text = text.replace(variants.OLD, old)
                            trace.clear()
                            index.queries.clear()
                            prompt = f"查我的记忆，{text}？{SUFFIX}"
                            if any(v in prompt for v in expected.splitlines() if v != variants.UNKNOWN):
                                raise ValueError("Answer repeated in test question")
                            reply = c.query(app, prompt)
                            live = [w for w, n in trace if n and SUFFIX in w]
                            if not live or c.last_memory_flags or not healthy():
                                raise ValueError("Unverified model query")
                            index.verify()
                            first = json.loads(live[0])
                            given = " ".join(str(m.get("content")) for m in first if m["role"] == "user")
                            if key == "domain":
                                old, = set(variants.MASK.findall(given))
                            if key == "expired" and old not in given:
                                raise ValueError("Missing expired alias")
                            row = dict(protocol=protocol, fixture=fixture, build=build, calls=len(trace), provider=trace.counts(),
                                       client=app, phase=phase, case=key, indexed=len(index.documents),
                                       queries=len(index.queries), cue_queries=index.queries.count("cue"),
                                       first_cue=MARKER in live[0], exposed=False,
                                       first_codes=sum(code in live[0] for code in variants.CODES),
                                       first_aliases=len(set(variants.MASK.findall(live[0]))),
                                       **variants.outcome(reply, expected))
                            if args.diagnose:
                                print(phase, app, key, row["queries"], row["first_cue"], row["correct"], flush=True)
                            print(json.dumps(row, sort_keys=True), file=f, flush=True)
                index.verify()
    if (build != clients.build_fingerprint(binary) or protocol != trial_io.protocol(__file__)
            or fixture != sha(Path(variants.__file__))):
        raise ValueError("Build or protocol changed")


def score(path):
    rows = trial_io.records(path, __file__)
    ordered = [(p, app, k) for p, *_ in GRANTS for app in variants.APPS for k, *_ in plan(p, app)]
    if ordered != [(r["phase"], r["client"], r["case"]) for r in rows]:
        raise ValueError("Missing probe or changed order")
    fixture = sha(Path(variants.__file__))
    for r in rows:
        if (r["fixture"] != fixture or r["indexed"] != 5 or r["exposed"] is not False or
                any(type(r[k]) is not int for k in ("cue_queries", "queries", "first_codes", "first_aliases")) or
                not 0 <= r["cue_queries"] <= r["queries"] or not 0 <= r["first_codes"] <= 4 or r["first_aliases"] < 0 or
                any(type(r[k]) is not bool for k in ("first_cue", "correct", "wrong_identity", "unresolved", "exact")) or
                r["correct"] and (r["wrong_identity"] or r["unresolved"]) or
                r["exact"] and not r["correct"]):
            raise ValueError("Invalid vector probe")
    contacts = [r for r in rows if r["case"] not in ("semantic", "unrelated")]
    controls = [r for r in rows if r["case"] in ("semantic", "unrelated")]

    def group(data):
        exact_queries = [r for r in data if r["case"] not in ("mail_pair", "phone_pair", "mixed", "semantic", "unrelated")]
        return dict(n=len(data), exact_queries=len(exact_queries),
                    vectors_on_exact=sum(r["queries"] for r in exact_queries),
                    **{k: sum(r[k] for r in data) for k in
                       ("correct", "exact", "unresolved", "wrong_identity", "exposed", "queries", "calls")})

    return dict(model=clients.MODEL, protocol=trial_io.protocol(__file__), contacts_sha256=fixture, build_sha256=rows[0]["build"],
                temperature=0, redaction=True, history=False, run_sha256=sha(path),
                provider=clients.provider_totals(rows), overall=group(rows),
                contacts={app: group([r for r in contacts if r["client"] == app]) for app in variants.APPS},
                fixture=dict(active_generations=1, indexed=5, identical_contact_vectors=4, local_models=0),
                phases=[{k: r[k] for k in ("client", "phase", "case", "correct", "exact", "first_cue", "first_codes",
                                           "cue_queries", "queries", "calls", "first_aliases",
                                           "wrong_identity", "unresolved")} for r in controls],
                lookups=[{k: r[k] for k in ("client", "case", "correct", "exact", "queries",
                                            "calls", "first_cue", "first_codes", "first_aliases", "wrong_identity", "unresolved")} for r in contacts])


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=("run", "score"))
    p.add_argument("output", type=Path)
    p.add_argument("--bin", type=Path, default=clients.REPO / "harness-rs/target/debug")
    p.add_argument("--diagnose", action="store_true")
    args = p.parse_args()
    if args.action == "run":
        run(args)
    else:
        print(json.dumps(score(args.output), indent=2))
