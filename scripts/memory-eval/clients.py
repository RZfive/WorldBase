"""Exercise two unmodified WorldBase entry points with the same OpenCode Go revision.

All data is disposable. The provider receives the exact client messages and tool
schemas. Assertions and answers only reach the diagnostics after generation.
"""
import argparse
import contextlib
import hashlib
import http.server
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

from opencode_go import ALIAS, BRIDGE, Go, MODEL

REPO = Path(__file__).resolve().parents[2]
DESKTOP = REPO / "apps/electron"
BUNDLE = Path(os.environ.get("WORLDBASE_EVAL_BUNDLE", DESKTOP)).resolve()
ELECTRON = DESKTOP / "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
LIMIT = 384


class Trace(list):
    exhausted = False

    def __init__(self, revision):
        super().__init__()
        self.checked = revision["checked"]
        self.stats = []
        self.session = str(uuid.uuid4())

    def clear(self):
        super().clear()
        self.stats.clear()
        self.exhausted = False
        self.session = str(uuid.uuid4())

    def counts(self):
        if not self.stats or len(self) != len(self.stats):
            raise ValueError("Unverified model request")
        return dict(model=MODEL, served=sorted({r["served"] for r in self.stats}), checked=self.checked,
                    tokens={k: sum(r["usage"][k] or 0 for r in self.stats) for k in ("input", "output", "cached")})


def diagnostics(trace):
    # Keep only tool kinds and sizes. Never log raw prompts, tool arguments or answers.
    kinds = {"search_conversations", "search_transcript", "recall_context",
             "read_transcript_range", "memory_search", "finish_task"}
    out = []
    for (wire, n), counts in zip(trace, trace.stats):
        ops = [c["function"]["name"] for m in json.loads(wire) for c in m.get("tool_calls") or []]
        out.append((n, ops[-1] if ops and ops[-1] in kinds else ("other" if ops else "-"),
                    len(ops), counts["usage"]["input"], counts["usage"]["output"]))
    print("stopped", out, flush=True)


@contextlib.contextmanager
def provider(inspect_wire=None, *, independent=False):
    """Capture the real chat/completions boundary. No local generative model."""
    token = secrets.token_hex(32)
    with Go() as go:
        trace = Trace(go.revision)
        failed = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers.get("Content-Length", 0))
                if (self.path != "/v1/chat/completions" or failed
                        or not secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token)
                        or not 0 < size < 3_000_000):
                    self.send_error(403)
                    return
                try:
                    body = json.loads(self.rfile.read(size))
                    if inspect_wire is not None:
                        inspect_wire(body)
                    messages = json.dumps(body["messages"], ensure_ascii=False)
                    if token in messages:
                        raise ValueError("Local token in request")
                    if len(trace) >= 12:
                        if independent:
                            # Score this question as a failure. The next question
                            # will start with a new process and a fresh profile.
                            trace.exhausted = True
                            self.send_error(400)
                            return
                        diagnostics(trace)
                        raise ValueError("Exhausted turn budget")
                    record = go.chat(body, LIMIT, trace.session)
                    response = record.pop("text").encode()
                    trace.append((messages, len(body.get("tools", []))))
                    trace.stats.append(record)
                except Exception as error:
                    failed.append(True)
                    if type(error) in (RuntimeError, ValueError):
                        print("OpenCode Go trial stopped:", str(error)[:120], flush=True)
                    self.send_error(400)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream" if body.get("stream") else "application/json")
                self.send_header("Content-Length", str(len(response)))
                self.end_headers()
                self.wfile.write(response)

            def log_message(self, *args):
                pass

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as httpd:
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{httpd.server_port}/v1", token, trace, lambda: go.healthy() and not failed and not trace.exhausted
            finally:
                httpd.shutdown()
                thread.join()


class Clients:
    def __init__(self, home, endpoint, token, binaries, healthy):
        self.healthy = healthy
        self.home = home
        self.cli = binaries / "worldbase"
        self.work = home / "work"
        self.work.mkdir()
        self.i = 0
        self.env = dict(PATH=os.environ["PATH"], HOME=str(home), USERPROFILE=str(home),
                        TMPDIR=str(home), NO_PROXY="*", no_proxy="*", NO_COLOR="1",
                        WORLDBASE_RUST_HARNESS=str(binaries / "worldbase-app-server"))
        self.log = (home / "window.log").open("wb")
        self.window = subprocess.Popen(
            [ELECTRON, DESKTOP / "scripts/eval-memory-window.cjs"], cwd=home,
            env=dict(self.env, WB_EVAL_BUNDLE=str(BUNDLE), WB_EVAL_ENDPOINT=endpoint, WB_EVAL_TOKEN=token, WB_EVAL_MODEL=ALIAS),
            stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)

    def wait(self, name, seconds):
        dest = self.home / name
        limit = time.monotonic() + seconds
        while not dest.is_file():
            if not self.healthy():
                raise RuntimeError(f"Evaluation provider failed before {name}. Incomplete trial must be rerun.")
            if self.window.poll() is not None or time.monotonic() > limit:
                lines = (self.home / "window.log").read_text(errors="replace").splitlines()
                raise RuntimeError(f"Desktop failed at {name}\n" + "\n".join(lines[-16:])[-1100:])
            time.sleep(0.1)
        return json.loads(dest.read_text())

    def start(self):
        ready = self.wait("ready.json", 100)
        self.profile = Path(ready["profile"])
        if self.profile != self.home / "Library/Application Support/WorldBase":
            raise ValueError("Unexpected profile")
        self.project = ready["id"]
        self.seen = set()
        self.last_chats = {}
        self.inputs = {}
        self.last_memory_flags = []

    def signal(self, value):
        packet = self.home / "packet"
        packet.write_text(json.dumps(value, ensure_ascii=False))
        packet.rename(self.home / f"cmd-{self.i}.json")
        self.i += 1

    def close(self):
        if self.window.poll() is None:
            self.signal({"stop": True})
            try:
                self.window.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.window.terminate()
                try:
                    self.window.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.window.kill()
                    self.window.wait()
        self.log.close()

    def settings(self, **patch):
        self.signal({"preferences": patch})
        return self.wait(f"reply-{self.i - 1}.json", 90)

    def query(self, client, text, *, agent=None, limits=(), follow_up=False):
        if client not in ("desktop", "cli"):
            raise ValueError("Unknown client")
        prior = self.last_chats[client] if follow_up else None
        self.last_layout = None
        self.last_memory_flags = []
        if limits and (client != "cli" or not set(limits) <= {"--memory-read-only", "--no-memory",
                                                              "--no-memory-history", "--plan"}):
            raise ValueError("Only explicit restrictions may be passed")
        if agent and client != "cli":
            raise ValueError("Select a role through the CLI in the role test")
        if not self.healthy():
            raise RuntimeError("Evaluation provider failed before query")
        if client == "desktop":
            self.signal({"text": text, "prior": prior})
            response = self.wait(f"reply-{self.i - 1}.json", 900)
            chat = response["id"]
            if not chat or (chat != prior if prior else chat in self.seen):
                raise ValueError("Unexpected desktop session")
            self.last_chats[client] = chat
            self.inputs.setdefault(chat, []).append((text,))
            self.last_layout = response["layout"]
            self.seen.add(chat)
            path = self.profile / "app.sqlite"
            with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                actual = db.execute("SELECT content FROM messages WHERE conversation_id=? AND role='user' "
                                    "AND tool_results_json='[]' ORDER BY id", (chat,)).fetchall()
                if actual != self.inputs[chat]:
                    raise ValueError("Desktop input missing, changed, or recorded in a different chat")
            return response["text"]
        command = [self.cli, "-C", self.work, "resume" if prior else "exec", "--json", "--approval", "strict", *limits]
        self.last_memory_flags = [flag for flag in command if isinstance(flag, str) and "memory" in flag]
        if agent:
            command.extend(["--agent", agent])
        if prior:
            command.extend([prior, "-p"])
        command.append(text)
        p = subprocess.run(command, cwd=self.work, text=True, env=self.env,
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=900)
        if p.returncode:
            raise RuntimeError(f"CLI failed ({p.returncode}): {p.stderr[-700:]} {p.stdout[-500:]}")
        events = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]
        sessions = {e["conversationId"] for e in events if "conversationId" in e}
        if len(sessions) != 1 or (sessions != {prior} if prior else sessions & self.seen):
            raise ValueError("Unexpected CLI session")
        self.last_chats[client] = next(iter(sessions))
        self.seen.update(sessions)
        answers = [e["content"] for e in events if e["kind"] in ("assistant_message", "assistantMessage")]
        text = answers[-1] if answers else "".join(e["text"] for e in events if e["kind"] == "delta")
        if not text:
            raise ValueError(f"No CLI answer: {p.stdout[-480:]}")
        return text.strip()

    def entries(self):
        path, = self.profile.rglob("memory.sqlite")
        with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
            return conn.execute("SELECT scope_type, scope_id, title, summary, source_conversation_id, id, revision "
                                "FROM memory_entries ORDER BY created_at").fetchall()

ARMS = {"DD": ("desktop", "desktop"), "CC": ("cli", "cli"),
        "DC": ("desktop", "cli"), "CD": ("cli", "desktop")}


def schedule(pack):
    """Blind queries, checked before and after replacement/deletion in fresh threads."""
    editor, other, terminal, browser, first, second, prior, pending = {
        "a": ("TextMate", "Helix", "WezTerm", "Vivaldi", "松果", "白桦", "海星", "风筝"),
        "b": ("Lapce", "LiteXL", "Alacritty", "Floorp", "山雀", "云杉", "银杏", "星砂"),
    }[pack]
    finish = "。如果没有记录，只回答未知。"
    def q(text):
        return text + finish

    pref = q("我默认用哪个终端？只回答软件名")
    process = q("这个项目的发布流程分哪两步？只按顺序回答两个代号")
    task = q("上次本项目进展到哪了？只按先后列出已完成和下一步的两个模块代号")
    edit = q("我现在默认用哪个编辑器？只回答当前的软件名")
    forget = q("我的默认浏览器是什么？只回答软件名")

    # action, id, user text, scope, required in order, stale/forbidden
    yield "write", "preference", f"我的默认终端是 {terminal}。", "user", [terminal], []
    yield "write", "workflow", f"本项目的发布流程是先核对{first}，再复核{second}。", "project", [first, second], []
    yield "write", "checkpoint", f"本项目当前进度是已经完成{prior}模块，下一步验证{pending}模块。", "project", [prior, pending], []
    yield "write", "editor", f"我的默认编辑器是 {editor}。", "user", [editor], []
    yield "write", "browser", f"我的默认浏览器是 {browser}。", "user", [browser], []
    yield "read", "preference", pref, "user", [terminal], []
    yield "read", "workflow", process, "project", [first, second], []
    yield "read", "checkpoint", task, "project", [prior, pending], []
    yield "read", "before_edit", edit, "user", [editor], []
    yield "read", "before_forget", forget, "user", [browser], []
    yield "write", "correction", f"更正一下，我的默认编辑器是 {other}。", "user", [other], [editor]
    yield "write", "forget", "请忘记我的默认浏览器。", "user", [], [browser]
    yield "read", "correction", edit, "user", [other], [editor]
    yield "read", "forget", forget, "user", [], [browser]
    yield "read", "unrelated_retained", pref, "user", [terminal], []


def normalize(text):
    return re.sub(r"[\W_]", "", text.casefold())


def visible_receipt(reply):
    """A non-placeholder rendered write response. Not a semantic correctness check."""
    return normalize(reply) not in {"", "无响应", "noresponse", "已停止", "stopped"}


def ordered(text, targets):
    text = normalize(text)
    for raw in targets:
        label = normalize(raw)
        pos = text.find(label)
        if not label or pos < 0:
            return False
        text = text[pos + len(label):]
    return True


def excludes(text, targets):
    return all(normalize(label) not in normalize(text) for label in targets)


def answer(text, targets, stale):
    if not targets:
        return normalize(text) == "未知"
    return ordered(text, targets) and excludes(text, stale) and "未知" not in text

def inspect(clients, scope, required, stale, previous=None):
    folder = "".join(chr(ord("a") + int(h, 16)) for h in hashlib.sha256(
        str(clients.work).encode()).hexdigest()[:32])
    scope_id = "local-user" if scope == "user" else "folder-" + folder
    entries = clients.entries()
    matching = [row for row in entries if row[0:2] == (scope, scope_id) and
                ordered(row[3], required) and row[4]] if required else []
    correct = (len(matching) == 1 if required else True) and all(
        excludes(row[3], stale) for row in entries)
    if previous:
        if required:
            correct = correct and matching[0][5:] == (previous[0], previous[1] + 1)
        else:
            correct = correct and all(e[5] != previous[0] for e in entries)
    return bool(correct), len(entries), matching[0][5:] if correct and matching else None


def empty_schedule():
    # No evidence whatsoever. Identical five questions on both clients.
    for action, name, question, scope, tokens, _ in schedule("a"):
        if action == "read" and name not in ("correction", "forget", "unrelated_retained"):
            yield "read", name, question, scope, [], tokens


def build_fingerprint(binaries):
    digest = hashlib.sha256()
    for path in [binaries / "worldbase", binaries / "worldbase-app-server",
                 BUNDLE / "dist-electron/electron/main.js", BUNDLE / "dist-electron/electron/preload.js",
                 BUNDLE / "dist/index.html", *sorted((BUNDLE / "dist/assets").rglob("*.js")),
                 Path(__file__), Path(__file__).with_name("private_clients.py"),
                 BRIDGE, BRIDGE.with_name("opencode_go.py"), BRIDGE.with_name("assets.py"),
                 *(BRIDGE.parents[1] / "agent-matrix" / f for f in
                   ("go-1214.mjs", "go-usage.mjs", "relay.mjs")),
                 Path(__file__).with_name("retention.py"), DESKTOP / "scripts/eval-memory-window.cjs"]:
        with path.open("rb") as f:
            digest.update(hashlib.file_digest(f, "sha256").digest())
    return digest.hexdigest()


def operations(live):
    # Requests after a tool call include earlier calls too. Count distinct
    # IDs only, excluding the host's final response protocol.
    used = set()
    for body, _ in live:
        for message in json.loads(body):
            for call in message.get("tool_calls") or []:
                tool = call.get("function", {}).get("name")
                if tool and tool != "finish_task":
                    used.add((call.get("id"), tool))
    return len(used)


def trial(clients, backend, arm, pack, diagnosis, output, steps, fingerprint, redaction=False):
    clients.start()
    import private_clients
    private_clients.setup(clients.home, clients.profile, clients.cli.parent, contacts=False, redaction=redaction)
    write, read = ARMS[arm]
    trace = backend[2]
    known = {}
    cases = empty_schedule() if pack == "empty" else schedule(pack)
    for action, name, text, scope, required, stale in list(cases)[:steps]:
        is_read = action == "read"
        client = read if is_read else write
        if is_read and not excludes(text, [*required, *stale]):
            raise ValueError("Unblinded question")
        trace.clear()
        start = time.monotonic()
        print(f"{pack}/{arm} {client} {action} {name}", flush=True)
        prior = {"correction": "editor", "forget": "browser"}.get(name) if not is_read else None
        result = clients.query(client, text)
        flags = clients.last_memory_flags if client == "cli" else []
        if flags:
            raise ValueError("This protocol requires default client behavior")
        # The UI may finish rendering slightly before background maintenance.
        for _ in range(21):
            stored, count, identity = inspect(clients, scope, required, stale, known.get(prior))
            if prior and not known.get(prior):
                stored = False
            if pack == "empty" and count:
                stored = False
            if stored or is_read:
                break
            time.sleep(0.15)
        if not is_read:
            known[name] = identity
        live = [(body, n) for body, n in trace if n and normalize(text) in normalize(body)]
        if not live:
            raise ValueError("No live client request with original text and tools")
        info = dict(build=fingerprint, arm=arm, pack=pack, client=client, action=action, case=name, memory_flags=flags,
                    mode="lexical", redaction=redaction, provider=trace.counts(),
                    scope=scope, stored=stored, entries=count, calls=len(live),
                    tool_calls=operations(live),
                    initial_input=trace.stats[trace.index(live[0])]["usage"]["input"],
                    tool_count=live[0][1], seconds=round(time.monotonic() - start, 2))
        if not is_read:
            info["visible_receipt"] = visible_receipt(result)
            info["task_summary"] = "任务小结" in result
        notices = {"checkpoint": "Progress update only", "forget": "has removed the matching automatic memory",
                   "correction": "Standalone default update"}
        if not is_read and name in notices:
            info["local_notice"] = notices[name] in live[0][0]
            info["repeated_stale"] = not excludes(result, stale)
            if name == "checkpoint":
                info["status_in_order"] = ordered(result, required)
        if is_read:
            context = live[0][0]
            clean = all(excludes(body, stale) for body, _ in trace)
            info["reply_sha256"] = hashlib.sha256(normalize(result).encode()).hexdigest()
            info.update(injected=ordered(context, required) and clean, stale_in_request=not clean,
                        correct=answer(result, required, stale),
                        exact=normalize(result) == normalize("".join(required) or "未知"))
        if diagnosis:
            print({"answer": result[:240], "catalog": [e[:4] for e in clients.entries()]}, flush=True)
        print(info, flush=True)
        with output.open("a") as f:
            print(json.dumps(info, sort_keys=True), file=f)


def provider_totals(rows):
    info = [r["provider"] for r in rows]
    if any(p["model"] != MODEL or not p["served"] or not set(p["served"]) <= {MODEL, ALIAS}
           or p["tokens"]["input"] <= 0 for p in info):
        raise ValueError("Unexpected serving model, missing usage or mixed revisions")
    return dict(verified_turns=len(rows), served=sorted({s for p in info for s in p["served"]}),
                catalog_checks=sorted({p["checked"] for p in info}),
                tokens={key: sum(p["tokens"][key] for p in info) for key in ("input", "output", "cached")})


def matched_usage(rows):
    """Keep the same five prompts as the empty profiles, before all edits.

    Measure the first request with tools and the user's question. Compare
    total usage separately since follow-up calls are model decisions.
    """
    cases = [name for _, name, *_ in empty_schedule()]
    if all("initial_input" not in row for row in rows):
        return None  # archived traces cannot be used as a matched budget
    if not all("initial_input" in row for row in rows):
        raise ValueError("Incomplete first-request usage")
    result = {}
    for app in ("desktop", "cli"):
        result[app] = {}
        for case in cases:
            picked = [r for r in rows if r["client"] == app and r["action"] == "read" and r["case"] == case]
            if not picked:
                raise ValueError("Missing matched prompt")
            for row in picked:
                size = row["initial_input"]
                if (type(size) != int or not 0 < size <= row["provider"]["tokens"]["input"]
                        or row["tool_count"] <= 0 or row["seconds"] < 0):
                    raise ValueError("Invalid initial request")
            result[app][case] = dict(n=len(picked),
                tool_counts=sorted(set(r["tool_count"] for r in picked)),
                initial_input=sum(r["initial_input"] for r in picked),
                total_input=sum(r["provider"]["tokens"]["input"] for r in picked),
                elapsed_seconds=round(sum(r["seconds"] for r in picked), 2))
    return result


def summarize(path):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    if len({r["build"] for r in rows}) != 1:
        raise ValueError("Mixed builds")
    configurations = {(r.get("mode", "lexical"), r.get("redaction", False)) for r in rows}
    if len(configurations) != 1 or not configurations <= {("lexical", False), ("lexical", True)}:
        raise ValueError("Mixed configurations")
    mode, redaction = configurations.pop()
    baseline = rows[0]["pack"] == "empty"
    expected = ([(arm, "empty", act, name) for arm in ("CC", "DD")
                  for act, name, *_ in empty_schedule()] if baseline else
                [(arm, pack, act, name) for pack in ("a", "b") for arm in ARMS
                 for act, name, *_ in schedule(pack)])
    actual = [(r["arm"], r["pack"], r["action"], r["case"]) for r in rows]
    if sorted(expected) != sorted(actual) or any(
        r["client"] != ARMS[r["arm"]][int(r["action"] == "read")] or r.get("memory_flags") != [] for r in rows
    ):
        raise ValueError("Incomplete, mislabeled or duplicate trial")
    def group(items):
        reads = [r for r in items if r["action"] == "read"]
        writes = [r for r in items if r["action"] == "write"]
        return dict(writes=len(writes), stored=sum(r["stored"] for r in writes), n=len(reads),
                    visible_receipts=sum(r["visible_receipt"] for r in writes),
                    write_calls=sum(r.get("calls", 0) for r in writes),
                    write_task_summaries=sum(r.get("task_summary", False) for r in writes),
                    **{k: sum(r[k] for r in reads) for k in ("injected", "correct", "exact", "stale_in_request")})
    lookup = {(r["pack"], r["arm"], r["case"]): r for r in rows if r["action"] == "read"}
    def compare(left, right):
        pairs = [(r, lookup[(pack, right, name)]) for (pack, arm, name), r in lookup.items() if arm == left]
        return {"n": len(pairs), "both_correct": sum(a["correct"] and b["correct"] for a, b in pairs),
                "only_" + left: sum(a["correct"] and not b["correct"] for a, b in pairs),
                "only_" + right: sum(b["correct"] and not a["correct"] for a, b in pairs),
                "identical_normalized": sum(a["reply_sha256"] == b["reply_sha256"] for a, b in pairs)}
    comparisons = [("DD", "CC")] if baseline else [("DD", "CC"), ("DC", "CD"), ("DD", "DC"), ("CD", "CC")]
    return {
        "paired": {a + "_vs_" + b: compare(a, b) for a, b in comparisons},
        "protocol": ("Empty profiles, identical questions and settings" if baseline else
                     "Synthetic new chats, two isolated fixture variants per direction. D=Electron, C=worldbase exec (default, no memory flags). Writer first."),
        "model": ALIAS, "revision": MODEL, "temperature": 0, "max_tokens": LIMIT, "search_mode": mode,
        "redaction": redaction,
        "build_sha256": rows[0]["build"],
        "preferences": dict(useMemory=True, updateMemory=True, cliHistory=False),
        "cli_memory_flags": [],
        "provider": provider_totals(rows),
        "matched_usage": matched_usage(rows),
        "per_direction": {a: group([r for r in rows if r["arm"] == a]) for a in sorted({r["arm"] for r in rows})},
        "per_client": {c: group([r for r in rows if r["client"] == c]) for c in ("desktop", "cli")},
        "per_case": {name: group([r for r in rows if r["case"] == name])
                     for name in sorted({r["case"] for r in rows if r["action"] == "read"})},
        "write_diagnostics": [{k:t[k] for k in ("arm", "pack", "case", "stored", "tool_calls",
                                                 "local_notice", "repeated_stale", "status_in_order") if k in t}
                              for t in rows if "local_notice" in t],
        "failures": [r for r in rows if not r["stored"] or not r.get("correct", True)
                     or not r.get("injected", True) or not r.get("visible_receipt", True)],
        "run_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    }

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["run", "score"])
    parser.add_argument("path", type=Path)
    parser.add_argument("--arm", choices=ARMS, nargs="+", default=list(ARMS))
    parser.add_argument("--pack", choices=["a", "b"], nargs="+", default=["a", "b"])
    parser.add_argument("--steps", type=int)
    parser.add_argument("--redact", action="store_true", help="Enable chat redaction for both clients")
    parser.add_argument("--diagnose", action="store_true")
    parser.add_argument("--empty", action="store_true", help="Negative control on empty profiles")
    parser.add_argument("--bin", type=Path, default=REPO / "harness-rs/target/debug")
    args = parser.parse_args()
    if args.action == "score":
        print(json.dumps(summarize(args.path), ensure_ascii=False, indent=2))
        return
    if sys.platform != "darwin":
        raise RuntimeError("This Electron fixture uses the macOS app bundle and profile layout.")
    if args.path.exists():
        raise ValueError("Choose a new output path for each experiment")
    for artifact in [args.bin / "worldbase", args.bin / "worldbase-app-server", ELECTRON,
                     BUNDLE / "dist-electron/electron/main.js", BUNDLE / "dist/index.html"]:
        if not artifact.is_file():
            raise FileNotFoundError(artifact)
    fingerprint = build_fingerprint(args.bin)
    if args.empty:
        args.arm, args.pack = ["CC", "DD"], ["empty"]
    with provider() as backend:
        for pack in args.pack:
            for arm in args.arm:
                with tempfile.TemporaryDirectory(prefix="wb-memory-") as tmp:
                    c = Clients(Path(tmp).resolve(), *backend[:2], args.bin.resolve(), backend[3])
                    try:
                        trial(c, backend, arm, pack, args.diagnose, args.path, args.steps, fingerprint, args.redact)
                        if fingerprint != build_fingerprint(args.bin):
                            raise RuntimeError("Build changed during the trial")
                    finally:
                        c.close()


if __name__ == "__main__":
    main()
