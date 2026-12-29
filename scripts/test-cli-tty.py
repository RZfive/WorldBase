"""Isolated POSIX smoke test. Usage: python3 scripts/test-cli-tty.py <worldbase>."""
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


PRIVATE_REASONING = "tty-private-reasoning-marker"
ORBIT = "\x1b[22;3H"  # 100 x 24 terminal, activity above the fixed separator.
FIELD = "\x1b[24;1H\x1b[2K  ▌ "
CARET = "\x1b[24;5H\x1b[?25h"
FOLLOWUP = "直接输入补充指令"
COLOR = re.compile(rb"\x1b\[[\d;]*m")


def tool_call(call_id, name, args, index=0):
    return {
        "index": index, "id": call_id, "type": "function",
        "function": {"name": name, "arguments": json.dumps(args)},
    }


def tool_delta(call_id, name, args):
    return {"tool_calls": [tool_call(call_id, name, args)]}


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def auxiliary_response(self, body):
        return None

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == "terminal-test"
        assert self.headers.get("Authorization") == "Bearer isolated-test-key"
        response = self.auxiliary_response(body)
        if response is None:
            self.server.bodies.append(body)
            if not self.server.script:
                self.server.unexpected += 1
                self.send_error(400, "unexpected request")
                return
            command, data = self.server.script.pop(0)
        else:
            command, data = response
        if command == "wait":
            data.wait(timeout=20)
            return
        if command == "stream":
            # Keep the HTTP/1.0 stream open between deltas until the PTY
            # observes the corresponding phase, even on a slow machine.
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, gate in data:
                reason = None if gate else ("tool_calls" if "tool_calls" in delta else "stop")
                chunk = {"choices": [{"delta": delta, "finish_reason": reason}]}
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
                self.wfile.flush()
                if gate and not gate.wait(timeout=15):
                    return
            self.wfile.write(b"data: [DONE]\n\n")
            return
        if command == "say":
            delta = {"content": data}
        else:
            delta = tool_delta("call-" + str(len(self.server.bodies)), command, data)
        chunk = {"choices": [{"delta": delta, "finish_reason": "stop" if command == "say" else "tool_calls"}]}
        msg = ("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(msg)))
        self.end_headers()
        self.wfile.write(msg)


class PhaseProvider(Provider):
    def auxiliary_response(self, body):
        # Tool evidence extraction runs concurrently with the second chat stream.
        first = body["messages"][0]
        if (not body.get("tools") and first["role"] == "system"
                and first["content"].startswith("Extract run-state evidence from one tool observation.")):
            return "say", '{"facts":[],"deadEnd":null}'
        return None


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
        assert PRIVATE_REASONING.encode() not in self.data
        before, self.data = self.data.split(target.encode(), 1)
        return before

    def send(self, text):
        os.write(self.master, text.encode())

    def expect_field(self, text):
        before = COLOR.sub(b"", self.expect(text))
        assert before.endswith(FIELD.encode()), before[-300:]

    def close(self):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait()
        os.close(self.master)


def wait_for_request(api, count):
    deadline = time.monotonic() + 10
    while len(api.bodies) < count and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(api.bodies) == count, (count, len(api.bodies))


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
        tty.expect("输入任务")
        tty.send("/sta\t\r")
        tty.expect("工作区")
        tty.expect("输入任务")
        tty.send("\x1b[200~创建文件\n然后追问\x1b[201~\r")
        tty.expect("允许一次")
        tty.send("y\r")
        tty.expect("选择回答")
        tty.send("\x1b[B\r")
        tty.expect("交互已完成")
        tty.expect("输入任务")
        assert (repo / "verified.txt").read_text() == "terminal works"
        assert "TTY_WORKSPACE_GUIDANCE" in json.dumps(api.bodies[0])
        assert "创建文件\n然后追问" in str(next(m["content"] for m in api.bodies[0]["messages"] if m["role"] == "user"))
        assert "红色" in json.dumps(api.bodies[2], ensure_ascii=False)
        tty.send("长任务\r")
        before = tty.expect("思考中")
        assert "Tab 排队".encode() not in before
        shortcuts = tty.expect("Esc 停止")
        assert b"\x1b" not in shortcuts
        assert all(label.encode() in shortcuts for label in ("Enter 立即补充", "Tab 排队"))
        tty.expect(FOLLOWUP)
        wait_for_request(api, 4)
        time.sleep(0.4)  # NO_COLOR keeps the icon static.
        tty.send("先看")
        tty.expect("Enter 立即补充")
        tty.expect("Tab 排队")
        tty.expect("Esc 取消")
        tty.expect_field("先看")
        tty.send("\x1b[200~测试\n日志\x1b[201~")
        tty.expect("先看测试↵日志")
        tty.send("\x1b")
        tty.expect(FOLLOWUP)
        assert len(api.bodies) == 4
        tty.send("\t")
        busy = tty.expect("Esc 取消")
        tty.expect(CARET)
        assert ORBIT.encode() not in busy and "PgUp / PgDn 回看".encode() not in busy
        tty.send("请只读\r")
        tty.expect("补充指令已加入本轮")
        # Steering interrupts the pending provider call, then the agent
        # sends the updated instruction on a fresh stream.
        wait_for_request(api, 5)
        assert "请只读" in json.dumps(api.bodies[4], ensure_ascii=False)
        assert "先看测试" not in json.dumps(api.bodies[4], ensure_ascii=False)
        tty.send("\x03")
        tty.expect("已停止本轮")
        hold.set()
        tty.expect("输入任务")
        tty.send("/new\r")
        tty.expect("已开始新会话")
        tty.expect("输入任务")
        tty.send("你好 @AG\t\r")
        tty.expect("取消后可继续")
        assert "AGENTS.md" in str(next(m["content"] for m in api.bodies[-1]["messages"] if m["role"] == "user"))
        tty.expect("输入任务")
        tty.send("\x12")
        tty.expect("搜索本次输入")
        tty.send("status\r\r")
        tty.expect("工作区")
        tty.expect("输入任务")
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


def phase_profile(root, api):
    home = root / "phase-home"
    home.mkdir()
    env = {"HOME": str(root), "WORLDBASE_HOME": str(home), "PATH": os.defpath,
           "TERM": "xterm-256color", "TUI_TEST_KEY": "isolated-test-key"}
    (home / "providers.json").write_text(json.dumps({
        "id": "test", "model": "terminal-test", "apiKeyEnv": "TUI_TEST_KEY",
        "baseUrl": f"http://127.0.0.1:{api.server_port}/v1",
    }))
    return home, env


def streaming_turn(binary, root, api):
    _, env = phase_profile(root, api)
    repo = root / "phase-project"
    repo.mkdir()
    tool, answer, finish = threading.Event(), threading.Event(), threading.Event()
    thinking = {"reasoning_content": PRIVATE_REASONING}
    call = tool_delta("wait-one-second", "run_shell_command", {"command": "sleep 1"})
    done = tool_delta("done", "finish_task", {"summary": "等待结束", "status": "completed"})
    api.bodies, api.unexpected = [], 0
    api.script = [
        ("stream", [(thinking, tool), (call, None)]),
        ("stream", [(thinking, answer), ({"content": "流式回答"}, finish),
                    ({"content": "已完成", **done}, None)]),
    ]
    tty = Terminal([binary], repo, env)
    icons = {}

    def phase(name, editing=False):
        before = tty.expect(name)
        badge = before.rsplit(b"\x1b[2K", 1)[-1]
        icons[name] = COLOR.sub(b"", badge).decode().strip()
        assert len(icons[name]) == 11, icons
        keys = COLOR.sub(b"", tty.expect("Esc 取消" if editing else "Esc 停止"))
        assert b"\x1b" not in keys
        assert all(label.encode() in keys for label in ("Enter 立即补充", "Tab 排队"))
        if editing:
            tty.expect_field("等我确认")
        # Each phase must live for at least one partial icon update.
        tty.expect(ORBIT, seconds=3)
        return before

    try:
        tty.expect("输入任务")
        tty.send("等待一秒后回复\r")
        phase("思考中")
        # A permission dialog owns a separate editor. Its response should
        # neither contain the draft nor overwrite it when the tool resumes.
        tty.send("等我确认")
        tty.expect_field("等我确认")
        tool.set()
        tty.expect("允许一次")
        tty.send("y\r")
        phase("调用工具", editing=True)
        tty.send("\x1b")
        tty.expect(FOLLOWUP)
        completed = COLOR.sub(b"", phase("思考中")).decode()
        assert "✓ run_shell_command" in completed and "执行 sleep 1" in completed, completed
        answer.set()
        draft = phase("生成回复")
        assert "流式回答".encode() in draft
        assert len(set(icons.values())) == 3, icons
        tty.send("再核实一次")
        tty.expect_field("再核实一次")
        tty.expect(ORBIT, seconds=3)
        finish.set()
        tty.expect("流式回答已完成")
        tty.expect("已保留为草稿")
        tty.expect_field("再核实一次")
        tty.send("\x15")  # Clear the unsent draft before quitting.
        tty.expect("输入任务")
        assert len(api.bodies) == 2 and not api.script and not api.unexpected
        result = next(m for m in api.bodies[1]["messages"] if m["role"] == "tool")
        assert json.loads(result["content"])["exitCode"] == 0
        tty.send("\x04")
        tty.expect("\x1b[?1049l")
        assert tty.child.wait(timeout=5) == 0
    finally:
        for event in (tool, answer, finish):
            event.set()
        tty.close()


def queued_turns(binary, root, api):
    _, env = phase_profile(root, api)
    env["NO_COLOR"] = "1"
    repo = root / "queue-project"
    repo.mkdir()
    hold, finish, next_turn = threading.Event(), threading.Event(), threading.Event()
    api.bodies, api.unexpected = [], 0
    api.script = [
        ("wait", hold),
        ("stream", [({"content": "收到补充"}, finish), ({"content": "本轮完成"}, None)]),
        ("stream", [({"content": "第一项开始"}, next_turn), ({"content": "第一项完成"}, None)]),
        ("say", "第二项完成"),
    ]
    tty = Terminal([binary, "tui", "--title", "排队测试"], repo, env)

    def enqueue(text, count):
        tty.send(text)
        tty.expect(FIELD + text)
        tty.send("\t")
        tty.expect(f"已排队 {count}")
        tty.expect("↑ 编辑")
        tty.expect(FOLLOWUP)

    def select_item(text, steps=1):
        tty.send("\x1b[A" * steps)
        tty.expect("Enter 保存")
        tty.expect("Ctrl+D 撤回")
        tty.expect(FIELD + text)

    try:
        tty.expect("输入任务")
        tty.send("整理原任务\r")
        tty.expect(FOLLOWUP)
        wait_for_request(api, 1)
        enqueue("甲项原稿", 1)
        enqueue("乙项原稿", 2)
        select_item("甲项原稿", 2)
        tty.send("\x15甲项定稿\r")
        tty.expect("甲项定稿")
        tty.expect(FOLLOWUP)
        select_item("乙项原稿")
        tty.send("\x15误改内容")
        tty.expect(FIELD + "误改内容")
        tty.send("\x1b")
        tty.expect(FOLLOWUP)
        enqueue("需要撤回", 3)
        select_item("需要撤回")
        tty.send("\x04")
        tty.expect("已排队 2")
        tty.expect(FOLLOWUP)
        assert len(api.bodies) == 1

        # Only Enter may interrupt the in-flight provider. Queued prompts
        # must remain local until this turn completes successfully.
        tty.send("立即补充只读\r")
        tty.expect("补充指令已加入本轮")
        tty.expect("收到补充")
        hold.set()
        assert len(api.bodies) == 2
        updated = json.dumps(api.bodies[1]["messages"], ensure_ascii=False)
        assert "立即补充只读" in updated and "甲项定稿" not in updated
        # A turn finishing mid-edit must wait for confirmation before it
        # drains the queue. Neither the original nor the partial edit may run.
        select_item("乙项原稿")
        # Queued text beginning with a slash must not run a local command.
        tty.send("\x15/new 乙项定稿")
        tty.expect(FIELD + "/new 乙项定稿")
        finish.set()
        tty.expect("本轮已结束")
        assert len(api.bodies) == 2
        tty.send("\r")
        tty.expect("第一项开始")
        assert len(api.bodies) == 3
        tty.send("待确认草稿")
        tty.expect(FIELD + "待确认草稿")
        # Clicking the summary edits the next item without losing the draft.
        tty.send("\x1b[<0;5;21M\x1b[<0;5;21m")
        tty.expect(FIELD + "/new 乙项定稿")
        tty.send("\x1b")
        tty.expect(FIELD + "待确认草稿")
        next_turn.set()
        tty.expect("第二项完成")
        tty.expect_field("待确认草稿")
        assert len(api.bodies) == 4 and not api.script and not api.unexpected
        for body, text, prior in zip(api.bodies[2:], ("甲项定稿", "/new 乙项定稿"), ("本轮完成", "第一项完成")):
            messages = body["messages"]
            users = [str(m["content"]) for m in messages if m["role"] == "user"]
            assert text in users[-1] and any("整理原任务" in m for m in users)
            assert any(m["role"] == "assistant" and prior in str(m["content"]) for m in messages)
        assert "乙项定稿" not in str(api.bodies[2]["messages"])
        for excluded in ("甲项原稿", "乙项原稿", "误改内容", "需要撤回", "待确认草稿"):
            assert excluded not in str(api.bodies), excluded
        tty.send("\x15\x04")
        assert tty.child.wait(timeout=5) == 0
    finally:
        for gate in (hold, finish, next_turn):
            gate.set()
        tty.close()


def paused_queue(binary, root, api):
    _, env = phase_profile(root, api)
    env["NO_COLOR"] = "1"
    repo = root / "stopped-project"
    repo.mkdir()
    hold = threading.Event()
    api.bodies, api.unexpected = [], 0
    api.script = [("wait", hold), ("say", "确认后执行成功"),
                  ("wait", hold), ("say", "新任务独立执行")]
    tty = Terminal([binary, "tui", "--title", "暂停测试"], repo, env)

    def stop_with_queue(count, task, queued, stop):
        tty.send(task + "\r")
        tty.expect(FOLLOWUP)
        wait_for_request(api, count)
        tty.send(queued + "\t")
        tty.expect("已排队 1")
        tty.expect(queued)
        tty.send(stop)
        tty.expect("队列已暂停")
        assert len(api.bodies) == count

    try:
        tty.expect("输入任务")
        stop_with_queue(1, "运行甲", "需要确认", "\x03")
        tty.send("\r")
        tty.expect("确认后执行成功")
        tty.expect("输入任务")
        assert "需要确认" in str(api.bodies[1]["messages"])
        stop_with_queue(3, "运行乙", "应当丢弃", "\x1b")
        tty.send("\x1b")
        tty.expect("已清空待发送队列")
        tty.expect("输入任务")
        tty.send("/new\r")
        tty.expect("已开始新会话")
        tty.expect("输入任务")
        tty.send("新会话内容\r")
        tty.expect("新任务独立执行")
        tty.expect("输入任务")
        assert not api.script and not api.unexpected and len(api.bodies) == 4
        assert "应当丢弃" not in str(api.bodies)
        assert "新会话内容" in str(api.bodies[3]["messages"])
        tty.send("\x04")
        assert tty.child.wait(timeout=5) == 0
    finally:
        hold.set()
        tty.close()


def parallel_reads(binary, root, api):
    home, env = phase_profile(root, api)
    env["NO_COLOR"] = "1"
    repo = home / "projects"
    repo.mkdir()
    names = ["alpha.txt", "beta.txt", "gamma.txt"]
    calls = []
    for index, name in enumerate(names):
        os.mkfifo(repo / name, mode=0o600)
        calls.append(tool_call(f"read-{index}", "read_file", {"path": name}, index))
    answer = "## 核对结果\n\n**三份报告** 均已收到。\n\n```txt\n中文代码示例\n```"
    api.bodies, api.unexpected = [], 0
    api.script = [("stream", [({"tool_calls": calls}, None)]), ("say", answer)]
    tty = Terminal([binary, "tui", "--allowed-tools", "read_file"], repo, env)
    writers = []
    live_times = {}

    def show_details(state, trigger="\x1b[17~"):  # F6
        tty.send(trigger)
        tty.expect("F6 收起")
        for name in names:
            detail = tty.expect(state).decode().rsplit("\x1b[2K", 1)[-1]
            assert all(part in detail for part in ("read_file", "读取", name)), detail
            if state == "完成":
                # The duration printed before the next cursor command must
                # survive replay verbatim, including sub-second timings.
                timing = tty.expect("\x1b").strip()
                assert re.fullmatch(rb"\d+(?:\.\d+)?m?s", timing), timing
                assert live_times.setdefault(name, timing) == timing, (name, live_times, timing)

    def collapse():
        tty.send("\x1b[17~")
        tty.expect("F6 展开")

    def release(index):
        writers[index].write(f"report-{index}")
        writers[index].close()

    def markdown(output):
        text = output.decode()
        for phrase in ("核对结果", "三份报告", "均已收到。", "中文代码示例"):
            assert phrase in text, text
        assert not any(mark in text for mark in ("#", "**", "```")), text

    def restored_tools(click=False):
        # Only inspect the new prompt frame, not the slash menu being edited.
        output = tty.expect("输入任务").rsplit(b"\x1b[?25l", 1)[-1]
        markdown(output)
        text = output.decode()
        rows = re.findall(r"\x1b\[(\d+);1H\x1b\[2K[^\x1b]*3/3[^\x1b]*F6 展开", text)
        assert rows and "F6 收起" not in text, text
        assert "report-" not in text and not any(name in text for name in names), text
        if click:
            # SGR mouse coordinates use the same one-based row as MoveTo.
            row = rows[-1]
            show_details("完成", f"\x1b[<0;5;{row}M\x1b[<0;5;{row}m")
        else:
            show_details("完成")
        collapse()

    def quit_tui():
        tty.send("\x04")
        tty.expect("\x1b[?1049l")
        assert tty.child.wait(timeout=5) == 0

    try:
        tty.expect("输入任务")
        tty.send("并行查看三份报告\r")
        # Open all writers before releasing any read. Non-blocking opens
        # keep a serialization regression from hanging the test indefinitely.
        deadline = time.monotonic() + 10
        for name in names:
            while True:
                try:
                    fd = os.open(repo / name, os.O_WRONLY | os.O_NONBLOCK)
                    writers.append(os.fdopen(fd, "w"))
                    break
                except OSError as exc:
                    if exc.errno != errno.ENXIO or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.02)

        group = tty.expect("0/3") + b"0/3" + tty.expect("调用工具")
        rows = group.rsplit(b"\x1b[?25l", 1)[-1].decode().split("\x1b[2K")
        tools = [row for row in rows if "read_file" in row or any(name in row for name in names)]
        assert len(tools) == 1, rows
        assert all(part in tools[0] for part in ("0/3", "read_file", "读取", "F6 展开")), rows
        # A click on the last row must not take F6 away from the live group.
        tty.send("\x1b[<0;5;24M\x1b[<0;5;24m")
        tty.expect("Esc 取消")
        tty.expect(CARET)
        show_details("运行中")
        # Release the middle read first. Results sent to the model must
        # retain call order while progress reflects each actual completion.
        release(1)
        tty.expect("1/3")
        tty.expect("2 项运行中")
        tty.expect("✓ read_file")
        tty.expect("读取 beta.txt")
        collapse()
        tty.send("\x1b")
        # Empty focus and blur only change the hint. The composer stays put.
        tty.expect("Esc 停止")
        assert FIELD.encode() not in tty.expect(CARET)
        release(0)
        tty.expect("2/3")
        tty.expect("读取 gamma.txt")
        release(2)
        output = tty.expect("输入任务")
        assert b"3/3" in output, output
        markdown(output)
        show_details("完成")
        collapse()
        tty.send("/clear\r")
        tty.expect("输入任务")
        tty.send("/resume last\r")
        restored_tools()
        tty.send("/history\r")
        restored_tools(click=True)
        results = [m for m in api.bodies[1]["messages"] if m["role"] == "tool"]
        receipts = [json.loads(m["content"])["content"] for m in results]
        assert receipts == ["report-0", "report-1", "report-2"], receipts
        quit_tui()
    finally:
        for writer in writers:
            writer.close()
        tty.close()

    # A new process must restore the same completed group from disk.
    tty = Terminal([binary, "resume", "--last"], repo, env)
    try:
        restored_tools()
        quit_tui()
        assert len(api.bodies) == 2 and not api.script and not api.unexpected
    finally:
        tty.close()


if __name__ == "__main__":
    binary = str(Path(sys.argv[1]).resolve())
    for scenario, handler in ((test, Provider), (streaming_turn, PhaseProvider),
                              (queued_turns, PhaseProvider), (paused_queue, PhaseProvider),
                              (parallel_reads, PhaseProvider)):
        with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                scenario(binary, Path(temp), server)
            finally:
                server.shutdown()
    print("WorldBase TTY smoke passed")
