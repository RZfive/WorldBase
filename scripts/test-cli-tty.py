"""Isolated POSIX smoke test. Usage: python3 scripts/test-cli-tty.py <worldbase>."""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == "terminal-test"
        assert self.headers.get("Authorization") == "Bearer isolated-test-key"
        self.server.bodies.append(body)
        if not self.server.script:
            self.server.unexpected += 1
            self.send_error(400, "unexpected request")
            return
        command, data = self.server.script.pop(0)
        if command == "wait":
            data.wait(timeout=20)
            return
        if command == "say":
            delta = {"content": data}
        else:
            delta = {"tool_calls": [{
                "index": 0, "id": "call-" + str(len(self.server.bodies)),
                "type": "function", "function": {"name": command, "arguments": json.dumps(data)}
            }]}
        chunk = {"choices": [{"delta": delta, "finish_reason": "stop" if command == "say" else "tool_calls"}]}
        msg = ("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(msg)))
        self.end_headers()
        self.wfile.write(msg)


class Terminal:
    def __init__(self, args, cwd, env):
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 100, 0, 0))
        self.child = subprocess.Popen(args, cwd=cwd, env=env, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        self.data = b""

    def expect(self, target, seconds=15):
        deadline = time.monotonic() + seconds
        while target.encode() not in self.data and time.monotonic() < deadline:
            if not select.select([self.master], [], [], 0.25)[0]:
                continue
            try:
                buf = os.read(self.master, 65536)
            except OSError:
                break
            if not buf:
                break
            self.data += buf
        assert target.encode() in self.data, (target, self.data[-1000:].decode(errors="replace"))
        assert b"isolated-test-key" not in self.data
        self.data = self.data.split(target.encode(), 1)[1]

    def send(self, text):
        os.write(self.master, text.encode())

    def close(self):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait()
        os.close(self.master)


def test(binary, root, api):
    repo, profile = root / "repo", root / "profile"
    repo.mkdir()
    profile.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
    env.pop("WORLDBASE_CONFIG", None)
    env.update(HOME=str(root), WORLDBASE_HOME=str(profile), TERM="xterm-256color", NO_COLOR="1")
    provider = {
        "id": "isolated", "name": "测试网关", "apiKey": "isolated-test-key",
        "baseUrl": f"http://127.0.0.1:{api.server_port}/v1", "apiProtocol": "openai-chat",
        "models": ["terminal-test"], "activeModel": "terminal-test"
    }
    (profile / "settings.json").write_text(json.dumps({"aiProviders": {
        "activeProviderId": "isolated", "providers": [provider]
    }}))
    (repo / "AGENTS.md").write_text("TTY_WORKSPACE_GUIDANCE")
    def cli(*args, check=True):
        return subprocess.run([binary, *args], env=env, cwd=repo, capture_output=True,
                              input="", text=True, timeout=20, check=check)

    cli("rpc", "settings.set", json.dumps({"key": "permissions", "value": {"write_workspace_file": "ask"}}))
    hold = threading.Event()
    write = {"file_path": "verified.txt", "content": "terminal works", "create_only": True}
    api.bodies = []
    api.unexpected = 0
    api.script = [
        ("write_workspace_file", write),
        ("ask_user", {"questions": [{"question": "选择颜色", "options": ["青色", "红色"]}]}),
        ("finish_task", {"summary": "交互已完成", "status": "completed"}),
        ("wait", hold),
        ("wait", hold),
        ("say", "取消后可继续"),
        ("write_workspace_file", {**write, "file_path": "denied.txt"}),
        ("finish_task", {"summary": "unattended", "status": "completed"}),
        ("say", "只读方案"),
        ("write_workspace_file", {**write, "file_path": "unsafe.txt"}),
        ("finish_task", {"summary": "计划中不能写入", "status": "blocked"}),
    ]
    tty = Terminal([binary], repo, env)
    try:
        tty.expect("Ctrl+D 退出")
        tty.send("/sta\t\r")
        tty.expect("工作区")
        tty.expect("Ctrl+D 退出")
        tty.send("\x1b[200~创建文件\n然后追问\x1b[201~\r")
        tty.expect("允许一次")
        tty.send("y\r")
        tty.expect("选择回答")
        tty.send("\x1b[B\r")
        tty.expect("交互已完成")
        tty.expect("Ctrl+D 退出")
        assert (repo / "verified.txt").read_text() == "terminal works"
        assert "TTY_WORKSPACE_GUIDANCE" in json.dumps(api.bodies[0])
        assert "创建文件\n然后追问" in str(next(m["content"] for m in api.bodies[0]["messages"] if m["role"] == "user"))
        assert "红色" in json.dumps(api.bodies[2], ensure_ascii=False)
        tty.send("长任务\r")
        tty.expect("工作中")
        deadline = time.monotonic() + 10
        while len(api.bodies) < 4 and time.monotonic() < deadline:
            time.sleep(0.02)
        tty.send("\t")
        tty.expect("补充 ›")
        tty.send("请只读\r")
        tty.expect("补充指令已加入本轮")
        # Steering interrupts the pending provider call, then the agent
        # sends the updated instruction on a fresh stream.
        deadline = time.monotonic() + 8
        while len(api.bodies) < 5 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert "请只读" in json.dumps(api.bodies[4], ensure_ascii=False)
        tty.send("\x03")
        tty.expect("已停止本轮")
        hold.set()
        tty.expect("Ctrl+D 退出")
        tty.send("/new\r")
        tty.expect("已开始新会话")
        tty.expect("Ctrl+D 退出")
        tty.send("你好 @AG\t\r")
        tty.expect("取消后可继续")
        assert "AGENTS.md" in str(next(m["content"] for m in api.bodies[-1]["messages"] if m["role"] == "user"))
        tty.expect("Ctrl+D 退出")
        tty.send("\x12")
        tty.expect("搜索本次输入")
        tty.send("status\r\r")
        tty.expect("工作区")
        tty.expect("Ctrl+D 退出")
        tty.send("\x04")
        assert tty.child.wait(timeout=5) == 0
        result = cli("exec", "创建 denied.txt", check=False)
        assert result.returncode == 1 and "本轮未完成" in result.stderr, result
        assert not (repo / "denied.txt").exists()
        result = cli("exec", "--plan", "只给计划")
        assert "只读方案" in result.stdout, result
        advertised = {tool["function"]["name"] for tool in api.bodies[-1]["tools"]}
        assert "read_workspace_file" in advertised, advertised
        assert advertised <= {"read_workspace_file", "list_workspace_files", "glob_workspace",
                              "grep_workspace", "ask_user", "search_tools", "finish_task"}, advertised
        # The shared harness retains search_tools as a discovery mechanism.
        # Even an attempted unadvertised call with a stored allow rule must fail.
        cli("rpc", "settings.set", json.dumps({"key": "permissions", "value": {"write_workspace_file": "allow"}}))
        guarded = cli("exec", "--plan", "--json", "请写入 unsafe.txt", check=False)
        assert not (repo / "unsafe.txt").exists(), guarded
        events = [json.loads(line) for line in guarded.stdout.splitlines()]
        assert any(event["kind"] == "tool_result" and event["isError"] for event in events), events
        assert not api.script and api.unexpected == 0, (api.unexpected, guarded)
    finally:
        hold.set()
        tty.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        test(str(Path(sys.argv[1]).resolve()), Path(temp), server)
        server.shutdown()
    print("WorldBase TTY smoke passed")
