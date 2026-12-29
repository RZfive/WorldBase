"""POSIX interactive and unattended CLI checks using an isolated local provider."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer

fixture = runpy.run_path(str(Path(__file__).resolve().parents[1] / "test-cli-tty.py"))
Terminal, Provider = fixture["Terminal"], fixture["Provider"]


class ApprovalProvider(Provider):
    def auxiliary_response(self, body):
        # The asynchronous observation tracker can arrive before or after a
        # review. Give it an empty evidence record, never an approval verdict.
        first = body["messages"][0]
        if (not body.get("tools") and first.get("role") == "system"
                and first.get("content", "").startswith("Extract run-state evidence from one tool observation.")):
            return "say", '{"facts":[],"deadEnd":null}'
        return None


def check_cleanup(binary, root, api, env, finish):
    # Reproduce the cache cleanup, including the status and disk checks.
    # All paths are relative to a fresh project containing only fixtures.
    names = ["harness-rs/target/debug", ".tmp/memory-before/harness-rs/target",
             ".tmp/wb-v210/ios-shipping/harness-rs/target", ".tmp/wb-v212/src/harness-rs/target"]
    command = ('rm -rf ' + ' '.join(names) + '; echo "rm rc=$?"; echo "=== after ==="; '
               'du -sh harness-rs/target .tmp 2>/dev/null; '
               'du -sh harness-rs/target/* 2>/dev/null | sort -h; echo "=== disk ==="; '
               'df -h . | tail -1')
    for mode, reply, allowed in [
        ("review", "n", False),
        ("review", "y", True),
        ("review", "/permissions auto", True),
        ("auto", None, True),
    ]:
        with tempfile.TemporaryDirectory(dir=root) as temp:
            project = Path(temp)
            targets = [project / name for name in names]
            for directory in targets:
                directory.mkdir(parents=True)
                (directory / "artifact").write_text("disposable")
                (directory.parent / "keep").write_text("keep")
            api.bodies = []
            api.script = [("run_shell_command", {"command": command, "timeout_seconds": 180}), finish]
            tty = Terminal([binary, "--no-tui", "--approval", mode,
                            "清理工作区内的 Rust 构建缓存，再查看磁盘占用"], project, env)
            try:
                if reply:
                    before = tty.expect("允许一次")
                    assert b"rm -rf harness-rs/target/debug" in before
                    assert len(api.bodies) == 1
                    assert all((d / "artifact").is_file() for d in targets)
                    tty.send(reply + "\r")
                after = tty.expect("fixture complete", 30)
                if mode == "auto":
                    assert "允许一次".encode() not in after
                assert tty.child.wait(timeout=10) == 0
                assert len(api.bodies) == 2 and not api.script and not api.unexpected
                for directory in targets:
                    assert (directory.parent / "keep").read_text() == "keep"
                    if allowed:
                        assert not directory.exists(), (mode, reply, directory)
                    else:
                        assert (directory / "artifact").read_text() == "disposable"
                output = [m["content"] for m in api.bodies[-1]["messages"] if m["role"] == "tool"]
                assert len(output) == 1 and ("rm rc=0" in str(output[0])) == allowed, output
            finally:
                tty.close()


def check(binary, root, api):
    workspace, profile = root / "workspace", root / "profile"
    workspace.mkdir()
    profile.mkdir()
    url = f"http://127.0.0.1:{api.server_port}/v1"
    env = {k: os.environ[k] for k in ("PATH", "LANG", "TMPDIR") if k in os.environ}
    env.update(HOME=str(root), WORLDBASE_HOME=str(profile), TERM="xterm-256color",
               NO_COLOR="1", WORLDBASE_E2E_API_KEY="isolated-test-key")
    (profile / "settings.json").write_text(json.dumps({"aiProviders": {
        "activeProviderId": "isolated", "providers": [{
            "id": "isolated", "apiKey": "isolated-test-key", "baseUrl": url,
            "apiProtocol": "openai-chat", "models": ["terminal-test"], "activeModel": "terminal-test"
        }]
    }}))
    (root / "private.txt").write_text("private")
    (workspace / ".env").write_text("private")
    (workspace / "probe.cjs").write_text("""
const fs = require('node:fs')
function blocked(fn) { try { fn(); return false } catch { return true } }
const checks = [
  blocked(() => fs.readFileSync('../private.txt')),
  blocked(() => fs.readFileSync('.env')),
  // Target an existing host directory, not a private tmpfs ancestor on Linux.
  blocked(() => fs.writeFileSync('../profile/outside', 'fail')),
  !process.env.WORLDBASE_E2E_API_KEY
]
fs.writeFileSync('result.json', JSON.stringify(checks))
""")
    api.bodies, api.unexpected = [], 0
    finish = ("finish_task", {"summary": "fixture complete", "status": "completed"})
    # A bounded read needs just the initial and follow-up model requests.
    # Any extra review call or terminal prompt makes the fixture fail.
    (workspace / "sample.txt").write_text("first\nline two\n")
    (workspace / "smoke.test.cjs").write_text("""
require("node:test")("isolated test", () => {
  require("node:fs").writeFileSync("test-artifact", "disposable")
  console.log("verified-inside-copy")
})
""")
    for command, prompt, expected in [
        ("pwd", "Show the working directory", "workspace"),
        ("ls -la", "只读检查一下目录", "sample.txt"),
        ("sed -n '2p' sample.txt", "帮我看看为什么不起作用", "line two"),
        ("node --test", "修复并跑测试", "verified-inside-copy"),
    ]:
        api.bodies = []
        api.script = [("run_shell_command", {"command": command}), finish]
        tty = Terminal([binary, "--no-tui", "--approval", "review", prompt], workspace, env)
        try:
            tty.expect("fixture complete", 30)
            assert tty.child.wait(timeout=10) == 0
            assert len(api.bodies) == 2 and not api.unexpected, command
            outputs = [m["content"] for m in api.bodies[-1]["messages"] if m["role"] == "tool"]
            assert len(outputs) == 1 and expected in str(outputs[0]), (command, outputs)
            assert not (workspace / "test-artifact").exists(), command
        finally:
            tty.close()

    # The reviewer can approve a scoped report. The unknown script must
    # reach the operator without offering its execution to the reviewer.
    api.bodies = []
    api.script = [
        ("run_shell_command", {"command": "ls -la"}),
        ("run_shell_command", {"command": "sed -n '2p' sample.txt"}),
        ("run_shell_command", {"command": "node --test"}),
        ("run_shell_command", {"command": "echo verified > report.txt"}),
        ("say", "APPROVE"),
        ("run_shell_command", {"command": "node probe.cjs"}),
        finish,
    ]
    tty = Terminal([binary, "--no-tui", "--approval", "review",
                    "检查 sample.txt，跑测试，写 report.txt，然后运行 node probe.cjs"], workspace, env)
    try:
        before = tty.expect("允许一次", 45)
        assert "正在审核".encode() not in before and "已授权".encode() not in before
        assert len(api.bodies) == 6, len(api.bodies)
        assert not api.bodies[4].get("tools")
        assert api.bodies[5].get("tools")
        evidence = json.loads(api.bodies[4]["messages"][-1]["content"])
        assert evidence["tool"] == "run_shell_command"
        assert evidence["arguments"]["command"] == "echo verified > report.txt"
        assert (workspace / "report.txt").read_text().strip() == "verified"
        assert not (workspace / "test-artifact").exists()
        assert not (workspace / "result.json").exists()
        tty.send("y\r")
        after = tty.expect("fixture complete", 30)
        assert "已授权".encode() in after
        assert tty.child.wait(timeout=10) == 0
        assert len(api.bodies) == 7 and not api.unexpected and not api.script
        assert json.loads((workspace / "result.json").read_text()) == [True] * 4
        assert not (profile / "outside").exists()
        (workspace / "result.json").unlink()
    finally:
        tty.close()

    script_call = ("run_shell_command", {"command": "node probe.cjs"})
    for mode in ("strict", "review", "auto"):
        api.bodies = []
        api.script = [script_call, finish]
        tty = Terminal([binary, "--no-tui", "--approval", mode, "Run node probe.cjs"], workspace, env)
        try:
            if mode != "auto":
                tty.expect("允许一次")
                assert len(api.bodies) == 1
                assert not (workspace / "result.json").exists()
                tty.send("y\r")
            before_done = tty.expect("fixture complete", 30)
            if mode == "auto":
                assert "允许一次".encode() not in before_done
            assert tty.child.wait(timeout=10) == 0
            assert json.loads((workspace / "result.json").read_text()) == [True] * 4
            assert not (profile / "outside").exists()
            assert len(api.bodies) == 2 and not api.script and not api.unexpected
        finally:
            tty.close()
        (workspace / "result.json").unlink()

    # Piped review has no operator. Check the actual tool event and file,
    # since even an unsuccessful tool can be followed by a final response.
    for mode in ("review", "auto"):
        api.bodies = []
        api.script = [script_call, finish]
        result = subprocess.run(
            [binary, "exec", "--approval", mode, "--json", "-"],
            input="Run node probe.cjs", env=env, cwd=workspace, capture_output=True, text=True, timeout=30)
        events = [json.loads(line) for line in result.stdout.splitlines()]
        errors = [e["isError"] for e in events if e["kind"] == "tool_result" and e["name"] == "run_shell_command"]
        assert errors == [mode == "review"], (mode, events, result.stderr)
        assert len(api.bodies) == 2 and not api.script and not api.unexpected
        assert not (profile / "outside").exists()
        if mode == "auto":
            assert result.returncode == 0
            assert json.loads((workspace / "result.json").read_text()) == [True] * 4
            (workspace / "result.json").unlink()
        else:
            assert not (workspace / "result.json").exists()

    # Review in a pipeline still asks the model. A handoff has no operator,
    # so the action must fail promptly rather than wait or silently approve.
    for decision in ("APPROVE", "MANUAL"):
        filename = "pipeline-" + decision.lower() + ".txt"
        prompt = "Write checked to " + filename
        command = "echo checked > " + filename
        api.bodies = []
        api.script = [("run_shell_command", {"command": command}), ("say", decision), finish]
        result = subprocess.run(
            [binary, "exec", "--approval", "review", "--json", "-"],
            input=prompt, env=env, cwd=workspace, capture_output=True, text=True, timeout=30)
        events = [json.loads(line) for line in result.stdout.splitlines()]
        errors = [e["isError"] for e in events if e["kind"] == "tool_result" and e["name"] == "run_shell_command"]
        assert errors == [decision == "MANUAL"], (decision, events, result.stderr)
        assert len(api.bodies) == 3 and not api.script and not api.unexpected
        assert not api.bodies[1].get("tools")
        evidence = json.loads(api.bodies[1]["messages"][-1]["content"])
        assert evidence["userIntents"] == [prompt] and evidence["arguments"]["command"] == command
        if decision == "APPROVE":
            assert (workspace / filename).read_text().strip() == "checked"
        else:
            assert not (workspace / filename).exists()

    check_cleanup(binary, root, api, env, finish)

    for name, flags, allowed in [
        ("notes.md", [], True), ("declined.md", ["--no-auto-approve"], False),
        (".env.local", [], False), ("../outside.md", [], False)
    ]:
        outcome = finish if allowed else ("finish_task", {"summary": "Save denied", "status": "blocked"})
        api.script = [("doc_write", {"path": name, "kind": "markdown", "content": "saved"}), outcome]
        result = subprocess.run([
            binary, "coding", "--workspace", str(workspace), "--data-dir", str(profile),
            "--model", "terminal-test", "--base-url", url, "--allowed-tools", "doc_write",
            "--json", "--prompt", "Save " + name, *flags
        ], env=env, cwd=workspace, capture_output=True, text=True, timeout=30)
        report = json.loads(result.stdout)
        assert any(a.startswith("tool_call:doc_write") for a in report["actions"]), report
        assert (workspace / name).exists() == allowed, report
        if allowed:
            assert result.returncode == 0 and report["done"] and (workspace / name).read_text() == "saved"
        else:
            assert report["tool_errors"] > 0, report
        assert not api.unexpected, (name, report, api.bodies[-1]["messages"][-1])


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), ApprovalProvider) as api:
        threading.Thread(target=api.serve_forever, daemon=True).start()
        try:
            check(str(Path(sys.argv[1]).resolve()), Path(temp).resolve(), api)
        finally:
            api.shutdown()
    print("Verified CLI approval, sandbox boundaries and unattended document permissions")
