"""Single-model OpenCode Go transport for explicit, isolated evaluation runs."""
import contextlib
import json
import os
from pathlib import Path
import subprocess
import threading
import time

MODEL = "deepseek/deepseek-v4.1-flash-1214"
ALIAS = "deepseek-v4.1-flash"
BRIDGE = Path(__file__).resolve().with_name("go.mjs")


def validate(body):
    if body.get("model") != ALIAS or not body.get("messages"):
        raise ValueError("Unexpected provider request")
    text = json.dumps(body, ensure_ascii=False)
    if len(text.encode()) > 3_000_000 or any(secret in text for secret in (
            str(Path.home()) + "/", str(BRIDGE.parents[2]), ".local/share/opencode/auth.json")):
        raise ValueError("Unexpected local paths in provider request")
    return text


class Go:
    """The client gets an independent ephemeral loopback token, never the Go credential."""
    def __init__(self):
        self.process = None
        self.lock = threading.Lock()

    def __enter__(self):
        if os.environ.get("WORLDBASE_MEMORY_GO") != "1":
            raise ValueError("Set WORLDBASE_MEMORY_GO=1 to use the existing OpenCode Go authorization")
        self.process = subprocess.Popen(
            ["node", str(BRIDGE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            encoding="utf-8", env={k: os.environ[k] for k in ("HOME", "PATH", "WORLDBASE_MEMORY_GO")})
        try:
            self.revision = self.receive()
            if self.revision.get("canonical") != MODEL or self.revision.get("model") != ALIAS:
                raise RuntimeError("Unexpected OpenCode Go revision")
        except BaseException:
            self.close()
            raise
        return self

    def receive(self):
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError("OpenCode Go transport stopped")
        data = json.loads(line)
        if data.get("error"):
            raise RuntimeError(data["error"])
        return data

    def healthy(self):
        return self.process and self.process.poll() is None

    def chat(self, body, limit=384, session=None):
        validate(body)
        with self.lock:
            if not self.healthy():
                raise RuntimeError("OpenCode Go transport unavailable")
            for delay in (0, 2, 6, 15):
                if delay:
                    time.sleep(delay)
                self.process.stdin.write(json.dumps({"body": body, "limit": limit, "session": session}, ensure_ascii=False) + "\n")
                self.process.stdin.flush()
                try:
                    record = self.receive()
                    break
                except RuntimeError as exc:
                    if delay == 15 or str(exc) not in {"go_http_502", "go_http_503", "go_http_504",
                                                      "go_timeout", "go_network", "go_http_500"}:
                        raise
            if record["served"] not in (ALIAS, MODEL):
                raise ValueError("Model mismatch")
            return record

    def answer(self, messages, limit=384):
        result = self.chat(dict(model=ALIAS, messages=messages, stream=False), limit=limit)
        raw = json.loads(result.pop("text"))
        answer = raw["choices"][0]["message"].get("content")
        if not isinstance(answer, str):
            raise ValueError("Missing answer")
        return dict(response=answer, **result)

    def close(self):
        if self.process:
            with contextlib.suppress(BrokenPipeError):
                self.process.stdin.close()
            try:
                self.process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                self.process.wait(timeout=10)
            self.process.stdout.close()

    def __exit__(self, *args):
        self.close()
