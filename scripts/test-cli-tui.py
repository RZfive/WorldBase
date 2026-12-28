"""POSIX full-screen provider setup. Run python3 scripts/test-cli-tui.py <worldbase>."""

import json
import fcntl
import os
from pathlib import Path
import runpy
import signal
import struct
import sys
import tempfile
import termios


Terminal = runpy.run_path(str(Path(__file__).with_name("test-cli-tty.py")))["Terminal"]
# Terminal.expect also rejects this synthetic key in every PTY read.
SECRET = "isolated-test-key"
READY = "Ctrl+D 退出"
ESC, UP, DOWN = "\x1b", "\x1b[A", "\x1b[B"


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
        tty.expect(READY)

        # A menu can be opened from the chat shortcut without submitting a message.
        tty.send("\x07")  # Ctrl+G
        tty.expect("添加供应商并设为默认")
        tty.send(ESC)
        tty.expect(READY)

        # Back from a text field and then from the protocol picker.
        begin("discarded")
        enter("/back", "2/5 接口协议")
        enter(UP, "1/5 供应商 ID")
        tty.send("\x03")
        tty.expect(READY)
        assert not local.exists()

        # Esc cancels credential entry without saving the draft.
        key_prompt()
        tty.send(f"\x1b[200~{SECRET}\x1b[201~")
        tty.send(ESC)
        tty.expect(READY)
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
        tty.expect(READY)
        tty.send("保留的草稿\x10")  # Ctrl+P, command palette
        tty.expect("命令面板")
        tty.send("/plan\r")
        tty.expect("只读计划")
        tty.expect("保留的草稿")
        tty.expect("Enter 发送")
        tty.send("\x15/help\r")  # Ctrl+U, replace draft with a long transcript
        tty.expect(READY)
        tty.send("\x1b[5~")
        tty.expect("↑ 回看")
        tty.send("\x0c")
        tty.expect("执行中按 Tab 补充指令")
        # PTYs opened without a controlling foreground process group do not
        # reliably propagate SIGWINCH. Notify the child after resizing.
        for h, w in [(14, 45), (35, 125)]:
            fcntl.ioctl(tty.master, termios.TIOCSWINSZ, struct.pack("HHHH", h, w, 0, 0))
            tty.child.send_signal(signal.SIGWINCH)
            tty.expect(f"\x1b[{h};1H")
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
        inline.expect(READY)
        inline.send("/status\r")
        inline.expect("工作区")
        inline.expect(READY)
        inline.send("\x04")
        assert inline.child.wait(timeout=5) == 0
    finally:
        inline.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        test(str(Path(sys.argv[1]).resolve()), Path(tmp))
        navigation(str(Path(sys.argv[1]).resolve()), Path(tmp))
    print("WorldBase full-screen provider setup passed")
