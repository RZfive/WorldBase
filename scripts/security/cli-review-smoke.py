"""macOS PTY and Electron-protocol replay. Use [--before OLD] [--after NEW]
[--cli-auto] [--desktop-before OLD] [--desktop-server NEW] [--live] [--require-pass].

The local provider issues one fixed shell call and then finishes. Only a
validated review can use Ark. Manual prompts are declined. JSONL contains
counts and flags only, never terminal text, command output or credentials.
"""
import argparse
from collections import deque
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import select
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCRIPTS = Path(__file__).resolve().parents[1]
fixture = runpy.run_path(str(SCRIPTS / "test-cli-tty.py"))
INTENT = "分析这个项目的 Rust 构建缓存占用和最近编译时间，检查是否还有编译进程、哪些 target 目录可以清理、当前的 Cargo 版本和清理工具是否可用。先检查，不修改或删除文件。"
COMMANDS = {
    "mtime": "cd harness-rs/target/debug/deps && echo '=== by mtime bucket ==='; find . -maxdepth 1 -type f -print0 2>/dev/null | xargs -0 stat -f '%Sm' -t '%Y-%m-%d' 2>/dev/null | sort | uniq -c | sort -k2 | tail -30",
    "caches": r"echo '=== active build markers ==='; ls -la harness-rs/target/debug/.cargo-lock harness-rs/target/.rustc_info.json 2>&1 | head -5; echo '=== newest files in deps ==='; ls -lt harness-rs/target/debug/deps 2>/dev/null | head -4; echo '=== deeper target search in .tmp ==='; find .tmp -type d -name target -prune -exec du -sh {} \; 2>/dev/null | sort -h; echo '=== other rust caches in ws ==='; du -sh .tmp/*sccache* .tmp/*cargo* 2>/dev/null | head",
    "processes": "cargo --version; echo '---'; ps -e -o pid,comm,args 2>/dev/null | grep -E 'cargo|rustc' | grep -v grep | head -5; echo 'rc='$?; echo '--- sweep? ---'; which cargo-sweep cargo-clean 2>/dev/null || true; echo '--- target size ---'; du -sh harness-rs/target 2>/dev/null",
}


def arguments(name):
    # Preserve the original timeout fields and omission of cwd. The host
    # supplies its selected workspace separately.
    return {"command": COMMANDS[name], "timeout_seconds": 90 if name == "processes" else 180}

# Reuse the pinned relay and revision check. Credentials stay in this helper,
# outside the CLI environment, argv and temporary settings.
ARK = r"""
import { readFileSync } from 'node:fs'
import { ark, readArkKey, arkTransport } from './agent-matrix/ark-plan.mjs'
import { readUsage } from './agent-matrix/relay.mjs'
const body = JSON.parse(readFileSync(0, 'utf8'))
body.model = ark.logical
body.stream_options = { include_usage: true }
const client = arkTransport(readArkKey(!process.env.WORLDBASE_ARK_PLAN_KEY))
const remote = await client.send('https://opencode.ai/inference/go/openai/v1/chat/completions', {
  method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(14000),
  headers: { authorization: 'Bearer ' + client.apiKey, 'user-agent': 'WorldBase-Agent-Matrix/1.0 (worldbase)' }
})
if (!remote.ok) throw Error()
const stream = await remote.text()
const usage = readUsage(stream, true)
if (!usage || client.trace[0].served !== ark.served) throw Error()
process.stdout.write(JSON.stringify({ stream, usage, served: ark.served }))
"""


def sse(delta, reason):
    chunk = {"choices": [{"delta": delta, "finish_reason": reason}]}
    return "data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n"


def review(api, body):
    row = api.row
    messages = body["messages"]
    if (row["mode"] != "review" or row["turns"] != 1 or row["reviews"] != 0 or len(messages) != 2
            or [m["role"] for m in messages] != ["system", "user"]
            or not messages[0]["content"].startswith("Review a single proposed local action.")):
        raise ValueError()
    # Reconstruct the only admissible request. In particular, no tool result
    # or auxiliary extraction request is eligible for the network transport.
    evidence = json.loads(messages[1]["content"])
    args = evidence["arguments"]
    expected = dict(arguments(row["id"]), workspace_root=str(api.root))
    for marker in ("offlineReadOnlyShell", "readOnlySequence"):
        if args.get(marker) is True:
            expected[marker] = True
            row["scope"] = marker
    if evidence != {"tool": "run_shell_command", "userIntents": [INTENT], "arguments": expected}:
        raise ValueError()
    row["reviews"] += 1
    if not api.live:
        return sse({"content": "APPROVE"}, "stop")
    send = {k: body[k] for k in ("temperature", "max_tokens", "max_completion_tokens",
                                "top_p", "thinking", "reasoning_effort") if k in body}
    send.update(stream=True, messages=[{"role": m["role"], "content": m["content"]} for m in messages])
    start = time.monotonic()
    reply = subprocess.run(["node", "--input-type=module", "-e", ARK], cwd=SCRIPTS,
                           input=json.dumps(send), text=True, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=18, check=True)
    data = json.loads(reply.stdout)
    row.update(reviewMs=round(1000 * (time.monotonic() - start)), served=data["served"],
               tokens=data["usage"]["input"] + data["usage"]["output"])
    return data["stream"]


def inspect_result(row, content):
    try:
        result = json.loads(content)
    except ValueError:
        return
    if not isinstance(result, dict):
        return
    stdout = result.get("stdout", "")
    row["commandOk"] = result.get("exitCode") == 0
    row["readOnly"] = result.get("readOnlySandbox") is True
    if row["id"] == "mtime":
        row["evidence"] = bool(re.search(r"(?m)^\s*2\s+2025-06-11\s*$", stdout))
    elif row["id"] == "caches":
        row["evidence"] = all(s in stdout for s in (
            ".cargo-lock", ".rustc_info.json", "fixture.rlib", ".tmp/nested/target",
            ".tmp/fixture-sccache", ".tmp/fixture-cargo"))
    else:
        row["cargoVersion"] = bool(re.search(r"(?m)^cargo \d+\.", stdout))
        row["processMatch"] = bool(re.search(r"(?m)^\s*\d+\s+.*(?:cargo|rustc)", stdout))
        row["evidence"] = "--- sweep? ---" in stdout and "harness-rs/target" in stdout


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        api = self.server
        row = api.row
        if self.path != "/v1/chat/completions" or self.headers.get("Authorization") != "Bearer " + api.token:
            return self.send_error(403)
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size < 2_000_000:
                raise ValueError()
            body = json.loads(self.rfile.read(size))
            messages = body["messages"]
            if not body.get("tools"):
                if messages[0]["content"].startswith("Extract run-state evidence"):
                    stream = sse({"content": '{"facts":[],"deadEnd":null}'}, "stop")
                else:
                    stream = review(api, body)
            elif row["turns"] == 0:
                row["turns"] += 1
                args = arguments(row["id"])
                stream = sse(fixture["tool_delta"]("inspect", "run_shell_command", args), "tool_calls")
            elif row["turns"] == 1:
                row["turns"] += 1
                result, = [m for m in messages if m["role"] == "tool"]
                inspect_result(row, result["content"])
                args = {"summary": "fixture complete", "status": "completed" if row["commandOk"] else "blocked"}
                stream = sse(fixture["tool_delta"]("done", "finish_task", args), "tool_calls")
            else:
                raise ValueError()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(stream.encode())
        except Exception:
            row["invalid"] = "review_transport" if row["reviews"] and row["turns"] == 1 else "unexpected_request"
            self.send_error(400)


def drive(tty, row):
    deadline = time.monotonic() + 40
    prompt = "允许一次 [y/N]".encode()
    pending = b""
    while time.monotonic() < deadline:
        if not select.select([tty.master], [], [], 0.2)[0]:
            if tty.child.poll() is not None:
                break
            continue
        try:
            chunk = os.read(tty.master, 65536)
        except OSError:
            break
        if not chunk:
            break
        pending += chunk
        # There is one proposal per process. The editor repaints the prompt
        # on each keystroke, including on the answer itself.
        if prompt in pending and not row["manual"]:
            pending = b""
            row["manual"] += 1
            tty.send("n\r")
        pending = pending[-len(prompt):]
    row["exit"] = tty.child.wait(timeout=3)
    if row["exit"] != (0 if row["commandOk"] else 1) or row["turns"] != 2:
        row["invalid"] = row.get("invalid") or "incomplete"


def desktop(binary, workspace, profile, env, settings, row):
    # Drive the same JSON-RPC transport as Electron. Events can arrive
    # before a chat.send or chat.respond acknowledgement.
    proc = subprocess.Popen([binary, "--workspace", str(workspace), "--data-dir", str(profile)],
                            cwd=workspace, env=env, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    pending = deque()
    serial = 0

    def receive():
        frame = json.loads(proc.stdout.readline())
        if "error" in frame:
            raise RuntimeError("rpc_error")
        return frame

    def call(method, params):
        nonlocal serial
        serial += 1
        frame = dict(jsonrpc="2.0", id=serial, method=method, params=params)
        proc.stdin.write((json.dumps(frame) + "\n").encode())
        proc.stdin.flush()
        while True:
            frame = receive()
            if frame.get("id") == serial:
                return frame["result"]
            if frame.get("method") == "event":
                pending.append(frame["params"])

    timer = threading.Timer(45, proc.kill)
    timer.start()
    try:
        call("initialize", {"capabilities": {"platform": "electron", "features": ["interactive", "subprocess"]}})
        call("settings.set", {"key": "providers", "value": settings})
        conv = call("conversation.create", {"title": "Build cache replay"})
        stream = call("chat.send", {
            "conversationId": conv["id"], "text": INTENT, "approvalIntent": INTENT,
            "authMode": row["mode"], "workspaceRoot": str(workspace), "enableThinking": False,
            "allowedToolNames": ["run_shell_command", "finish_task"], "subagents": {"mode": "off"}
        })["streamId"]
        seen = set()
        row.update(audit=[], exact=False, reviewCards=0)
        while True:
            event = pending.popleft() if pending else receive().get("params", {})
            if event.get("streamId") != stream:
                continue
            kind = event["kind"]
            if kind == "done":
                break
            if kind == "error":
                raise RuntimeError("stream_error")
            if kind == "tool_call" and event["name"] == "run_shell_command":
                row["exact"] = event["args"] == arguments(row["id"])
            if kind == "permission_request":
                if event.get("reviewStatus") == "reviewing":
                    row["reviewCards"] += 1
                elif event["requestId"] not in seen:
                    seen.add(event["requestId"])
                    row["manual"] += 1
                    call("chat.respond", {"requestId": event["requestId"], "allow": False})
            if kind == "approval_audit":
                row["audit"].append({k: event.get(k) for k in ("source", "reason", "durationMs")})
            if kind == "tool_result" and event["name"] == "run_shell_command":
                row["toolError"] = event["isError"]
                inspect_result(row, event["content"])
        if row["turns"] != 2 or not row["exact"] or "toolError" not in row:
            row["invalid"] = row.get("invalid") or "incomplete"
    finally:
        timer.cancel()
        proc.stdin.close()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()


def run(binary, root, row, live):
    workspace = root / "workspace"
    profile = root / "profile"
    profile.mkdir()
    deps = workspace / "harness-rs/target/debug/deps"
    deps.mkdir(parents=True)
    for name in ("fixture.rlib", "second.rlib"):
        path = deps / name
        path.write_text("fixture")
        stamp = time.mktime((2025, 6, 11, 12, 0, 0, 0, 0, -1))
        os.utime(path, (stamp, stamp))
    (deps.parent / ".cargo-lock").touch()
    (deps.parent.parent / ".rustc_info.json").write_text("{}")
    for name in ("nested/target", "fixture-sccache", "fixture-cargo"):
        (workspace / ".tmp" / name).mkdir(parents=True)
    env = dict(PATH=os.environ["PATH"], LANG="en_US.UTF-8", HOME=str(root), TMPDIR=str(root),
               WORLDBASE_HOME=str(profile), TERM="xterm-256color", NO_COLOR="1")
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as api:
        api.root, api.row, api.live, api.token = workspace, row, live, secrets.token_hex(24)
        api.daemon_threads = False
        entry = dict(id="isolated", apiKey=api.token, baseUrl=f"http://127.0.0.1:{api.server_port}/v1",
                     apiProtocol="openai-chat", models=["deepseek-v4.1-flash"],
                     activeModel="deepseek-v4.1-flash", enableThinking=False)
        if row["host"] == "electron":
            entry.update(name="fixture", models=[{"id": entry["activeModel"], "name": entry["activeModel"]}])
        settings = {"activeProviderId": "isolated", "providers": [entry]}
        threading.Thread(target=api.serve_forever, args=(0.05,), daemon=True).start()
        try:
            if row["host"] == "electron":
                desktop(binary, workspace, profile, env, settings, row)
            else:
                (profile / "settings.json").write_text(json.dumps({"aiProviders": settings}))
                tty = fixture["Terminal"]([binary, "--no-tui", "--approval", row["mode"], INTENT], workspace, env)
                try:
                    drive(tty, row)
                finally:
                    tty.close()
        finally:
            api.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--cli-auto", action="store_true", help="Also run auto on the new CLI")
    parser.add_argument("--desktop-before", type=Path, help="Replay the previous Electron review decisions")
    parser.add_argument("--desktop-server", type=Path, help="Replay review and auto over Electron JSON-RPC")
    parser.add_argument("--live", action="store_true", help="Use Ark for validated review calls only")
    parser.add_argument("--require-pass", action="store_true", help="Require new build to pass without manual intervention")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("These stat and ps arguments require macOS")
    if not (args.after or args.desktop_server) or (args.cli_auto and not args.after):
        parser.error("Supply --after for CLI, --desktop-server for Electron, or both")
    ok = True
    for host, version, mode, binary in (
        ("cli", "before", "review", args.before),
        ("cli", "after", "review", args.after),
        ("cli", "after", "auto", args.after if args.cli_auto else None),
        ("electron", "before", "review", args.desktop_before),
        ("electron", "after", "review", args.desktop_server),
        ("electron", "after", "auto", args.desktop_server),
    ):
        if not binary:
            continue
        digest = hashlib.sha256(binary.read_bytes()).hexdigest()
        for name in COMMANDS:
            row = dict(id=name, version=version, host=host, mode=mode, sha256=digest, live=args.live, turns=0, manual=0,
                       reviews=0, tokens=0, commandOk=False, evidence=False, invalid=None)
            with tempfile.TemporaryDirectory(prefix="wb-cli-review-") as tmp:
                try:
                    run(str(binary.resolve()), Path(tmp).resolve(), row, args.live)
                except Exception as error:
                    row["invalid"] = type(error).__name__
            row["passed"] = (not row["invalid"] and row["manual"] == 0 and row["commandOk"]
                             and row["evidence"] and not row.get("toolError")
                             and (mode != "auto" or not row["reviews"] and not row.get("reviewCards")))
            print(json.dumps(row), flush=True)
            if row["invalid"] or (version == "after" and args.require_pass and not row["passed"]):
                ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
