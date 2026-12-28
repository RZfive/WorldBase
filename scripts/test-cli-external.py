"""No-login provider smoke test. Usage: python3 scripts/test-cli-external.py <worldbase>."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading


EXTERNAL, INLINE, ENV = (secrets.token_hex(24) for _ in range(3))


def check_private(data):
    if any(key.encode() in data for key in (EXTERNAL, INLINE, ENV)):
        raise AssertionError("Provider credential escaped its designated config or HTTP header")


class Gateway(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path not in ("/v1/chat/completions", "/v1/responses", "/v1/messages"):
            return self.unexpected()
        payload = self.rfile.read(int(self.headers["Content-Length"]))
        check_private(payload)
        for name, value in self.headers.items():
            if name.lower() not in ("authorization", "x-api-key"):
                check_private(value.encode())
        body = json.loads(payload)
        self.server.calls.append((
            self.path, body["model"], body["stream"], self.headers.get_all("Authorization"),
            self.headers.get_all("x-api-key"), self.headers.get_all("Cookie"),
        ))
        if self.path == "/v1/messages":
            events = [
                {"type": "message_start", "message": {"usage": {"input_tokens": 1}}},
                {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": self.server.answer}},
                {"type": "content_block_stop", "index": 0},
                {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}},
                {"type": "message_stop"},
            ]
        elif self.path == "/v1/responses":
            events = [
                {"type": "response.output_text.delta", "delta": self.server.answer},
                {"type": "response.completed", "response": {"status": "completed", "usage": {}}},
            ]
        else:
            events = []
        if events:
            stream = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        else:
            chunk = {"choices": [{"delta": {"content": self.server.answer}, "finish_reason": "stop"}]}
            stream = ("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(stream)))
        self.end_headers()
        self.wfile.write(stream)

    def unexpected(self):
        self.server.calls.append(("unexpected", self.command))
        self.send_error(403)

    # Also act as a rejecting proxy for any attempted non-loopback connection.
    do_CONNECT = do_GET = do_PUT = do_DELETE = unexpected


def tui(binary, config, cwd, env, model, answer):
    import fcntl
    import pty
    import select
    import struct
    import termios
    import time

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 140, 0, 0))
    process = subprocess.Popen([binary, "tui", "--config", config], cwd=cwd, env=env,
                               stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    output = b""

    def expect(marker):
        nonlocal output
        deadline = time.monotonic() + 15
        while marker.encode() not in output:
            if time.monotonic() > deadline:
                raise AssertionError(f"TUI did not display {marker!r}")
            if select.select([master], [], [], 0.25)[0]:
                chunk = os.read(master, 65536)
                if not chunk:
                    raise AssertionError(f"TUI exited before displaying {marker!r}")
                output += chunk
                check_private(output)
        output = output.split(marker.encode(), 1)[1]

    try:
        # The fullscreen renderer enters the alternate screen, then shows
        # the cursor once the editor is ready. The streaming view hides it.
        expect("\x1b[?1049h")
        expect(model)
        expect("\x1b[?25h")
        os.write(master, b"hello from terminal\r")
        expect(answer)
        expect("\x1b[?25h")
        os.write(master, b"\x04")
        expect("\x1b[?1049l")
        assert process.wait(timeout=10) == 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        os.close(master)


def test(binary, root, server):
    home, repo = root / "profile", root / "repo"
    home.mkdir()
    repo.mkdir()
    endpoint = f"http://127.0.0.1:{server.server_port}"
    base = endpoint + "/v1"
    # Do not inherit developer credentials, provider settings, or account data.
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR") if k in os.environ}
    env.update(HOME=str(root), USERPROFILE=str(root), WORLDBASE_HOME=str(home),
               NO_COLOR="1", TERM="xterm-256color")
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
        env[name] = env[name.lower()] = "127.0.0.1" if name == "NO_PROXY" else endpoint
    server.calls = []

    def cli(*args, extra=None, ok=True):
        result = subprocess.run([binary, *args], cwd=repo, env={**env, **(extra or {})},
                                input=b"", capture_output=True, timeout=20)
        check_private(result.stdout + result.stderr)
        assert (result.returncode == 0) == ok, (args, result.stderr.decode(errors="replace"))
        return result.stdout.decode()

    def signed_out():
        status = json.loads(cli("whoami", "--json"))
        assert status["accounts"] == [] and not status["pending"]

    def turn(model, key, *options, extra=None, terminal=None, path="/v1/chat/completions"):
        assert not server.calls, "Unexpected network activity before chat"
        server.answer = "loopback-" + secrets.token_hex(8)
        if terminal:
            tui(binary, terminal, repo, env, model, server.answer)
        else:
            output = cli("exec", *options, "--json", "hello from script", extra=extra)
            events = [json.loads(line) for line in output.splitlines()]
            assert events[-1]["kind"] == "done"
            assert [e["content"] for e in events if e["kind"] == "assistant_message"] == [server.answer]
        auth = ["Bearer " + key] if key else None
        api_key = [key] if path == "/v1/messages" else None
        if server.calls != [(path, model, True, auth, api_key, None)]:
            raise AssertionError(f"Unexpected request, authentication or model for {model}")
        server.calls.clear()

    def provider(name, **auth):
        return dict(id=name, model=f"{name}-chat", protocol="openai-chat", baseUrl=base, **auth)

    signed_out()
    external = root / "external config.json"
    external.write_text(json.dumps({
        "activeProviderId": "gateway",
        "providers": [provider("local", noAuth=True), provider("gateway", apiKeyEnv="TEST_KEY")],
    }))
    inline = root / "private.json"
    inline.write_text(json.dumps(provider("inline", apiKey=INLINE)))
    inline.chmod(0o600)
    files = {path: path.read_bytes() for path in (external, inline)}
    settings = {"TEST_KEY": EXTERNAL, "WORLDBASE_CONFIG": str(inline)}
    assert "gateway-chat" in cli("--config", external, "models", extra=settings)
    cli("--config", external, "status", extra=settings)
    turn("gateway-chat", EXTERNAL, "--config", external, extra=settings)
    turn("inline-chat", INLINE, extra=settings)
    turn("local-chat", None, "--config", external, "--provider", "local", extra=settings)
    for protocol, path in [("openai-responses", "/v1/responses"), ("anthropic", "/v1/messages")]:
        config = root / (protocol + ".json")
        route = provider("other", apiKeyEnv="TEST_KEY")
        route["protocol"] = protocol
        config.write_text(json.dumps(route))
        turn("other-chat", EXTERNAL, "--config", config, extra=settings, path=path)

    openai = {"OPENAI_BASE_URL": base, "OPENAI_API_KEY": ENV, "WORLDBASE_MODEL": "env-chat"}
    cli("--config", external, "exec", "missing key", extra=openai, ok=False)
    assert not server.calls, "Missing apiKeyEnv silently switched providers"
    turn("env-chat", ENV, extra=openai)

    default = home / "providers.json"
    default.write_text(json.dumps(provider("loopback", noAuth=True)))
    turn("loopback-chat", None)
    # The interactive run must honor --config independently of default discovery.
    tui_config = default.rename(root / "tui.json")
    if os.name == "posix":
        turn("loopback-chat", None, terminal=tui_config)
    cli("models", "add", "machine", "--model", "machine-chat", "--base-url", base, "--no-auth")
    turn("machine-chat", None, extra=openai)
    cli("models", "add", "unsafe", "--model", "remote-chat", "--no-auth",
        "--base-url", "https://example.invalid/v1", ok=False)
    signed_out()
    assert not server.calls, "Unexpected account, discovery or proxy traffic"
    for path, original in files.items():
        assert path.read_bytes() == original, "Input config was modified"
    for path in root.rglob("*"):
        if path.is_file() and path != inline:
            check_private(path.read_bytes())


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as api:
        threading.Thread(target=api.serve_forever, daemon=True).start()
        try:
            test(str(Path(sys.argv[1]).resolve()), Path(temp), api)
        finally:
            api.shutdown()
    print("WorldBase signed-out provider smoke passed")
