"""POSIX fullscreen slash commands. Run python3 scripts/test-cli-slash.py <worldbase>."""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

Terminal = runpy.run_path(str(Path(__file__).with_name("test-cli-tty.py")))["Terminal"]
SHOW = "\x1b[?25h"
ESC, CLEAR, EXIT = "\x1b", "\x15", "\x04"


def ready(tty):
    tty.expect("Ctrl+D 退出")
    tty.expect(SHOW)


def clear(tty, key=CLEAR):
    # Do not send the next key while Esc could still be read as an Alt prefix.
    tty.send(key)
    tty.expect("输入任务")
    tty.expect(SHOW)


def quit_editor(tty):
    tty.send(EXIT)
    tty.expect("\x1b[?1049l")
    assert tty.child.wait(timeout=5) == 0


def menu(tty):
    tty.expect("\x1b[?1049h")
    ready(tty)
    # Start from a clean editor each time. A bracketed paste renders one
    # frame, so a result from a shorter prefix cannot satisfy the assertion.
    for query in ("/模型", "/m"):
        tty.send("\x1b[200~" + query + "\x1b[201~")
        tty.expect("› /model")
        tty.expect(SHOW)
        clear(tty)

    tty.send("\x1b[200~/provider\x1b[201~")
    tty.expect(SHOW)
    tty.send(" ")
    tty.expect("/provider add")
    tty.expect("/provider init")
    tty.expect(SHOW)
    clear(tty)

    # Explicit aliases win over other commands sharing the same prefix.
    tty.send("/p\r")
    tty.expect("计划模式 · 仅读取工作区")
    ready(tty)
    tty.send("/plan off\r")
    tty.expect("已退出计划模式")
    ready(tty)

    tty.send("/next\r")
    tty.expect("下一步  ›")
    tty.expect("Esc 取消")
    tty.send(ESC)
    ready(tty)

    # Draft shortcuts are editable, never sent directly to the model.
    tty.send("/go\r")
    tty.expect("下一步  ›")
    tty.expect("填入草稿")
    tty.send("\r")
    tty.expect("请梳理当前项目的目录结构")
    tty.expect("Enter 发送")
    clear(tty)

    # Dismissing the slash menu leaves an empty prompt ready for EOF.
    tty.send("/")
    tty.expect("› /")  # selected command
    tty.expect("› /")  # composer
    tty.expect(SHOW)
    clear(tty, ESC)
    quit_editor(tty)


def guided(tty):
    tty.expect("\x1b[?1049h")
    ready(tty)
    # The editor itself shows two slashes. Only the model should see one.
    tty.send("//slash-body\r")
    tty.expect("（mock）已收到：/slash-body")
    ready(tty)

    tty.send("/rename\r")
    tty.expect("新标题 ›")
    tty.expect(SHOW)
    tty.send("斜杠菜单测试\r")
    tty.expect("已更新标题")
    ready(tty)

    tty.send("/image\r")
    tty.expect("图片路径 ›")
    tty.expect(SHOW)
    tty.send(ESC)
    ready(tty)
    tty.send("/skill\r")
    tty.expect("暂无可用技能")
    tty.expect("SKILL.md")
    ready(tty)
    quit_editor(tty)


def test(binary, root):
    repo, home = root / "repo", root / "profile"
    repo.mkdir()
    home.mkdir()
    # No inherited accounts, provider keys, skills or user configuration.
    env = {
        "HOME": str(root), "WORLDBASE_HOME": str(home), "PATH": os.defpath,
        "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "NO_COLOR": "1",
    }

    def sessions():
        result = subprocess.run(
            [binary, "sessions", "--json"], cwd=repo, env=env, input=b"",
            capture_output=True, check=True, timeout=10,
        )
        return json.loads(result.stdout)

    def run(scenario):
        tty = Terminal([binary, "tui", "--provider", "mock"], repo, env)
        try:
            scenario(tty)
        finally:
            tty.close()

    run(menu)
    assert sessions() == [], "Menu navigation unexpectedly created a session"
    run(guided)
    rows = sessions()
    assert len(rows) == 1 and rows[0]["title"] == "斜杠菜单测试", rows
    assert not any(repo.iterdir()), "Commands changed the test workspace"
    for name in ("cli-models.json", "providers.json", "settings.json"):
        assert not (home / name).exists(), f"Unexpected configuration write: {name}"


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        test(str(Path(sys.argv[1]).resolve()), Path(temp))
    print("WorldBase slash menu and guided arguments passed")
