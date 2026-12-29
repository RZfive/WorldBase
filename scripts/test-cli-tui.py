"""POSIX full-screen CLI checks. Run python3 scripts/test-cli-tui.py <worldbase>."""

import json
import fcntl
import os
from pathlib import Path
import re
import runpy
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
from http.server import ThreadingHTTPServer


fixture = runpy.run_path(str(Path(__file__).with_name("test-cli-tty.py")))
Terminal, Provider = fixture["Terminal"], fixture["Provider"]
# Terminal.expect also rejects this synthetic key in every PTY read.
SECRET = "isolated-test-key"
READY, SETUP = "输入任务", "输入 /provider 添加供应商"
SHOW = "\x1b[?25h"
ESC, UP, DOWN = "\x1b", "\x1b[A", "\x1b[B"
F1, F2, F3, F4, F5 = "\x1bOP", "\x1bOQ", "\x1bOR", "\x1bOS", "\x1b[15~"


def quiet_prompt(tty, text=READY, height=24, menu=False):
    marker = "快捷命令" if menu else text
    frame = tty.expect(marker).rsplit(b"\x1b[?25l", 1)[-1]
    frame += marker.encode() + tty.expect(SHOW)
    screen = fixture["COLOR"].sub(b"", frame).decode()
    above, last, entry = screen.rpartition(f"\x1b[{height};1H\x1b[2K")
    # Both the editor and the final caret move must be on the bottom row.
    assert last and text in entry and re.fullmatch(rf"  ▌ [^\x1b]*\x1b\[{height};\d+H", entry), screen
    if menu:
        assert all(hint in above for hint in ("快捷命令", "↳", "Esc 返回")), screen
    for key in ("Enter 发送", "Ctrl+J 换行", "Ctrl+D 退出", "Enter 立即补充", "Tab 排队", "Esc 停止"):
        assert key not in entry, entry


def still(tty):
    assert not tty.data and not select.select([tty.master], [], [], 0.4)[0], "unexpected TUI redraw"


def resize(tty, h, w):
    # A PTY without a controlling foreground process group may not deliver SIGWINCH.
    fcntl.ioctl(tty.master, termios.TIOCSWINSZ, struct.pack("HHHH", h, w, 0, 0))
    tty.child.send_signal(signal.SIGWINCH)
    tty.expect(f"\x1b[{h};1H")
    tty.expect(SHOW)


def test(binary, root):
    repo, home = root / "project", root / "profile"
    repo.mkdir()
    home.mkdir()
    # Start from an empty profile, with no inherited provider or desktop settings.
    env = {
        "HOME": str(root), "WORLDBASE_HOME": str(home),
        "PATH": os.defpath, "TERM": "xterm-256color", "NO_COLOR": "1",
        "LANG": "en_US.UTF-8",
    }
    local = home / "cli-models.json"
    external = home / "providers.json"
    tty = Terminal([binary], repo, env)

    def enter(text, expected):
        tty.send(text + "\r")
        tty.expect(expected)

    def begin(provider):
        enter("/provider add", "1/5 供应商 ID")
        enter(provider, "2/5 接口协议")
        enter("", "3/5 API 地址")

    def key_prompt():
        begin("test-keyed")
        enter("https://gateway.invalid/v1", "4/5 模型名")
        enter("keyed-model", "5/5 保存并设为默认")
        enter("", "API Key（隐藏输入）")

    try:
        tty.expect("\x1b[?1049h")
        quiet_prompt(tty, SETUP)

        # A menu can be opened from the chat shortcut without submitting a message.
        tty.send("\x07")  # Ctrl+G
        tty.expect("添加供应商并设为默认")
        tty.send(ESC)
        tty.expect(SETUP)

        # Back from a text field and then from the protocol picker.
        begin("discarded")
        enter("/back", "2/5 接口协议")
        enter(UP, "1/5 供应商 ID")
        tty.send("\x03")
        tty.expect(SETUP)
        assert not local.exists()

        # Esc cancels credential entry without saving the draft.
        key_prompt()
        tty.send(f"\x1b[200~{SECRET}\x1b[201~")
        tty.send(ESC)
        tty.expect(SETUP)
        assert not local.exists()

        key_prompt()
        enter(f"\x1b[200~{SECRET}\x1b[201~", READY)
        config = json.loads(local.read_text())
        assert config["defaultProvider"] == "test-keyed"
        assert [p["id"] for p in config["providers"]] == ["test-keyed"]
        assert config["providers"][0]["apiKey"] == SECRET
        assert local.stat().st_mode & 0o077 == 0

        begin("test-loopback")
        enter("http://127.0.0.1:11434/v1", "4/5 模型名")
        enter("local-model", "本地服务免密保存")
        enter(DOWN, READY)
        config = json.loads(local.read_text())
        assert config["defaultProvider"] == "test-loopback"
        route = next(p for p in config["providers"] if p["id"] == "test-loopback")
        assert route["activeModel"] == "local-model"
        assert route["apiKey"] == "worldbase:local-no-auth"

        # Filter by model, not by the current selection or the order on disk.
        enter("/provider use", "设为终端默认模型")
        enter("keyed-model", READY)
        config = json.loads(local.read_text())
        assert (config["defaultProvider"], config["defaultModel"]) == ("test-keyed", "keyed-model")

        enter("/provider init", "创建外部配置模板")
        tty.send(ESC)
        tty.expect(READY)
        assert not external.exists()
        enter("/provider init", "创建外部配置模板")
        enter("", "模板已创建")
        tty.expect(READY)
        template = external.read_bytes()
        assert json.loads(template)["providers"]
        assert SECRET.encode() not in template
        # Make a valid user edit to distinguish a no-op from overwriting with
        # identical template bytes. A full-screen diff can omit an unchanged footer.
        modified = template + b"\n\n"
        external.write_bytes(modified)
        enter("/provider init", "路径已存在，保留原文件")
        assert external.read_bytes() == modified
        assert not (home / "settings.json").exists()

        tty.send("\x04")  # Ctrl+D
        tty.expect("\x1b[?1000l")  # release mouse capture
        tty.expect("\x1b[?25h")    # restore the cursor
        tty.expect("\x1b[?1049l")  # restore normal scrollback
        assert tty.child.wait(timeout=5) == 0
    finally:
        tty.close()


def navigation(binary, root):
    env = {"HOME": str(root), "WORLDBASE_HOME": str(root / "navigation"),
           "PATH": os.defpath, "TERM": "xterm-256color", "NO_COLOR": "1"}
    tty = Terminal([binary, "tui", "--provider", "mock", "初始任务"], root, env)
    try:
        tty.expect("初始任务")
        quiet_prompt(tty)
        tty.send("\x1b[200~保留的草稿\x1b[201~")
        quiet_prompt(tty, "▌ 保留的草稿")
        # Both dismissal keys restore the editor and its original insertion point.
        for close in (ESC, F1):
            tty.send(F1)
            tty.expect("  快捷键")
            tty.expect("F2 / Ctrl+G")
            tty.send(close)
            tty.expect(SHOW)
            tty.send("!")
            quiet_prompt(tty, "▌ 保留的草稿!")
            tty.send("\x7f")
            quiet_prompt(tty, "▌ 保留的草稿")
        tty.send("\x10")  # Ctrl+P, command palette
        tty.expect("命令面板")
        tty.send("/plan\r")
        tty.expect("只读计划")
        quiet_prompt(tty, "▌ 保留的草稿")
        tty.send("\x15/help\r")  # Ctrl+U, replace draft with a long transcript
        tty.expect(READY)
        tty.send("\x1b[5~")
        tty.expect("↑ 回看")
        tty.send("\x0c")
        tty.expect("Enter 立即补充，Tab 排队")
        for h, w in [(14, 45), (35, 125)]:
            resize(tty, h, w)
        tty.send("\x0e")  # Ctrl+N
        tty.expect("已开始新会话")
        tty.expect(READY)
        tty.send("\x14")  # Ctrl+T
        tty.expect("继续会话")
        tty.send("\r")
        tty.expect("初始任务")
        tty.expect(READY)
        tty.send("\x04")
        tty.expect("\x1b[?1049l")
        assert tty.child.wait(timeout=5) == 0
    finally:
        tty.close()

    inline = Terminal([binary, "--no-tui", "--provider", "mock"], root, env)
    try:
        inline.expect("Ctrl+D 退出")
        inline.send("/status\r")
        inline.expect("工作区")
        inline.expect("Ctrl+D 退出")
        inline.send("\x04")
        assert inline.child.wait(timeout=5) == 0
    finally:
        inline.close()


def mcp_warning(binary, root):
    # Exiting without a JSON-RPC handshake emits a genuine background warning.
    home = root / "warning-profile"
    home.mkdir()
    (home / "settings.json").write_text(json.dumps({"mcpServers": [{
        "id": "test-stdio", "name": "test-stdio", "transport": "stdio", "enabled": True,
        "command": "/bin/sleep", "args": ["0.1"],
    }]}))
    env = {"HOME": str(root), "WORLDBASE_HOME": str(home), "PATH": os.defpath,
           "TERM": "xterm-256color", "NO_COLOR": "1", "RUST_LOG": "warn"}
    args = ["--provider", "mock", "日志检查"]
    result = subprocess.run([binary, "exec", *args], cwd=root, env=env, input=b"",
                            capture_output=True, check=True, timeout=15)
    assert b"mcp connect failed" in result.stderr and b"test-stdio" in result.stderr
    assert b"mcp connect failed" not in result.stdout
    tty = Terminal([binary, "tui", *args], root, env)
    try:
        frame = tty.expect(READY)
        assert "（mock）已收到：日志检查".encode() in frame
        tty.send("\x04")
        frame += tty.expect("\x1b[?1049l")
        assert b"mcp connect failed" not in frame and b"worldbase_mcp_client" not in frame
        assert tty.child.wait(timeout=5) == 0
    finally:
        tty.close()


def welcome_motion(binary, root):
    def delta(globe):
        # Between DECSC and DECRC, only cursor moves, colors and changed
        # cells are allowed. No clearing rows or redrawing the prompt.
        tick = tty.expect("\x1b8", seconds=3)
        assert tick.startswith(b"\x1b7"), tick
        patch = fixture["COLOR"].sub(b"", tick[2:]).decode()
        assert re.fullmatch(r"(?:\x1b\[\d+;\d+H[^\x1b]+)+", patch), patch
        assert not any(part in patch for part in ("WorldBase", "▌", READY)), patch
        runs = re.findall(r"\x1b\[(\d+);(\d+)H([^\x1b]+)", patch)
        cells = [(int(y), int(x) + i) for y, x, text in runs for i in range(len(text))]
        rows, cols = zip(*cells)
        if globe:
            assert min(rows) > 3 and 0 < max(rows) - min(rows) < 10, patch
            assert max(cols) - min(cols) < 32 and len(cells) < 32 * 10, patch
        else:
            assert set(rows) == {1} and 3 <= min(cols) <= max(cols) <= 9, patch
        return tick

    def motion(globe=False):
        if disabled:
            still(tty)
        else:
            # A single patch could just be restoring the still image after a key.
            first = delta(globe)
            second = delta(globe)
            assert first != second, "repeated the same animation patch"

    for disabled in (None, "NO_COLOR", "WORLDBASE_REDUCED_MOTION"):
        env = {"HOME": str(root), "WORLDBASE_HOME": str(root / f"motion-{disabled}"),
               "PATH": os.defpath, "TERM": "xterm-256color"}
        if disabled:
            env[disabled] = "1"
        tty = Terminal([binary, "tui", "--provider", "mock"], root, env)
        try:
            quiet_prompt(tty)
            motion(globe=True)
            tty.send("草")
            quiet_prompt(tty, "草")
            motion(globe=True)
            tty.send("\x15/")  # Ctrl+U, open slash menu
            quiet_prompt(tty, "/", menu=True)
            motion(globe=True)
            tty.send(ESC)
            quiet_prompt(tty)
            resize(tty, 14, 45)  # Only the small masthead orbit fits.
            motion()
            tty.send("/")
            quiet_prompt(tty, "/", height=14, menu=True)
            motion()
            tty.send(ESC)
            quiet_prompt(tty, height=14)
            resize(tty, 24, 100)
            tty.send("hello\r")
            tty.expect("（mock）已收到：hello")
            quiet_prompt(tty)
            motion()
            tty.send("/clear\r")
            tty.expect("已清空当前会话")
            quiet_prompt(tty)
            motion(globe=True)
            tty.send("/resume last\r")
            tty.expect("（mock）已收到：hello")
            quiet_prompt(tty)
            motion()
            tty.send("\x04")
            tty.expect("\x1b[?1049l")
            assert tty.child.wait(timeout=5) == 0
        finally:
            tty.close()


def pickers(binary, root, api):
    repo, home = root / "picker-project", root / "picker-home"
    skills = repo / ".worldbase" / "skills"
    skills.mkdir(parents=True)
    home.mkdir()
    names = ("blue", "amber")
    for name in names:
        (skills / f"{name}.md").write_text(
            f"---\nname: {name}\ndescription: Test {name}\n---\nTUI_{name.upper()}_INSTRUCTIONS"
        )
    env = {"HOME": str(root), "WORLDBASE_HOME": str(home), "PATH": os.defpath,
           "TERM": "xterm-256color", "NO_COLOR": "1", "TUI_TEST_KEY": SECRET}
    url = f"http://127.0.0.1:{api.server_port}/v1"
    config = home / "providers.json"
    config.write_text(json.dumps({"activeProviderId": "base", "providers": [
        {"id": "base", "model": "base-model", "baseUrl": url, "noAuth": True},
        {"id": "lab", "model": "lab-model", "models": ["terminal-test"],
         "baseUrl": url, "apiKeyEnv": "TUI_TEST_KEY"},
    ]}))
    original = config.read_bytes()
    # The fixture checks both the lab credential and the exact model on every request.
    api.bodies, api.unexpected = [], 0
    api.script = [("say", f"answer-{i}") for i in range(1, 5)]
    tty = Terminal([binary], repo, env)

    def send(keys, expected):
        tty.send(keys)
        tty.expect(expected)

    def picker(keys, title):
        send(keys, title)
        tty.expect(SHOW)

    def draft(keys):
        tty.send(keys)
        quiet_prompt(tty, "▌ 保留这条草稿")

    def active_skills(body):
        messages = str(body["messages"])
        return {name for name in names if f"TUI_{name.upper()}_INSTRUCTIONS" in messages}

    try:
        tty.expect("思考 自动 ▾    技能 0 ▾")
        quiet_prompt(tty)
        # NO_COLOR suppresses animation even when the mouse moves.
        tty.send("\x1b[<35;50;13M" * 20)
        still(tty)
        # SGR coordinates are one-based. Click F4 in the 100x24 fixture and
        # the sixth option (high), then restore auto with the slash alias.
        picker("\x1b[<0;81;2M\x1b[<0;81;2m", "思考强度")
        send("\x1b[<0;9;19M\x1b[<0;9;19m", "思考强度  high")
        tty.expect(READY)
        send("/e auto\r", READY)
        draft("\x1b[200~保留这条草稿\x1b[201~")
        picker(F2, "模型供应商")
        picker("lab\r", "切换模型")
        draft("terminal-test\r")
        # Leaving the second step must discard the provisional provider.
        picker(F2, "模型供应商")
        picker("base\r", "切换模型")
        draft(ESC)
        picker(F4, "思考强度")
        picker("zzz", "没有匹配项")
        draft("\x15high\r")
        picker(F5, "选择技能")
        draft("blue \x15amber \r")
        picker(F5, "选择技能")
        draft("blue " + ESC)
        assert not api.bodies
        send("\r", "answer-1")
        tty.expect(READY)
        first = api.bodies[0]
        assert first.get("reasoning_effort") == "high"
        assert any(m["role"] == "user" and "保留这条草稿" in str(m["content"]) for m in first["messages"])
        assert active_skills(first) == {"blue", "amber"}

        send("/effort auto\r", READY)
        send("/model auto\r", READY)
        send("/skill\t", "选择技能")
        send("\x18\r", "已停用全部技能")  # Ctrl+X clear, Enter apply
        tty.expect(READY)
        send(F3, "切换模型")
        send("terminal-test\r", READY)
        send("使用默认强度\r", "answer-2")
        tty.expect(READY)
        assert "reasoning_effort" not in api.bodies[1]
        assert not active_skills(api.bodies[1])

        send("/effort high\r", READY)
        send(F5, "选择技能")
        send("amber\r", READY)
        send("单选检查\r", "answer-3")
        tty.expect(READY)
        assert api.bodies[2].get("reasoning_effort") == "high"
        assert active_skills(api.bodies[2]) == {"amber"}
        # Reset the active context without deleting history or changing the route.
        for command in ("/clear", "/c"):
            send(command + "\r", "今天想做什么？")
            tty.expect("已清空当前会话")
            quiet_prompt(tty)
            if command == "/clear":
                send("/resume last\r", "answer-3")
                quiet_prompt(tty)
        send("新上下文检查\r", "answer-4")
        quiet_prompt(tty)
        messages = api.bodies[3]["messages"]
        assert [m["content"] for m in messages if m["role"] == "user"] == ["新上下文检查"]
        assert not any(m["role"] == "assistant" for m in messages)
        assert not api.script and not api.unexpected
        send("\x04", "\x1b[?1049l")
        assert tty.child.wait(timeout=5) == 0
        assert config.read_bytes() == original and not (home / "cli-models.json").exists()
    finally:
        tty.close()


if __name__ == "__main__":
    binary = str(Path(sys.argv[1]).resolve())
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        test(binary, root)
        navigation(binary, root)
        mcp_warning(binary, root)
        welcome_motion(binary, root)
        with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                pickers(binary, root, server)
            finally:
                server.shutdown()
    print("WorldBase full-screen provider setup, navigation and pickers passed")
