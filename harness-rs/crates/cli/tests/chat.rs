//! Exercise the actual terminal entrypoint, with no inherited account or key.
use serde_json::Value;
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

fn run(home: &Path, dir: &Path, args: &[&str], input: &str, success: bool) -> String {
    let mut process = Command::new(env!("CARGO_BIN_EXE_worldbase"))
        .current_dir(dir)
        .env("WORLDBASE_HOME", home)
        .env_remove("WORLDBASE_CONFIG")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("RUST_LOG")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let out = process.wait_with_output().unwrap();
    let stdout = String::from_utf8(out.stdout).unwrap();
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert_eq!(
        out.status.success(),
        success,
        "{args:?}\n{stdout}\n{stderr}"
    );
    assert!(!stdout.contains('\x1b'));
    if success {
        stdout
    } else {
        stderr
    }
}

#[test]
fn piped_multiline_prompt_and_shortcuts() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let home = base.join("profile");
    let invoke = |args: &[&str], input: &str| run(&home, base, args, input, true);
    let reply = invoke(&["--provider", "mock"], "第一行\n/exit\n末行\n");
    assert!(reply.contains("第一行\n/exit\n末行"), "{reply}");
    assert!(invoke(&["--provider", "mock", "hello"], "").contains("hello"));
    assert!(invoke(&["chat", "hello", "--provider", "mock"], "").contains("hello"));
    assert!(!base.join("app.sqlite").exists());
    assert!(home.join("app.sqlite").is_file());
    assert!(!run(&home, base, &["exec", "--provider", "mock"], "", false).is_empty());
}

#[test]
fn events_resume_search_and_cross_workspace_fork() {
    let temp = tempfile::tempdir().unwrap();
    let a = temp.path();
    let home = a.join("home");
    let b = a.join("other");
    std::fs::create_dir(&b).unwrap();
    let invoke = |dir: &Path, args: &[&str]| run(&home, dir, args, "", true);
    let initial = invoke(
        a,
        &[
            "exec",
            "--title",
            "first",
            "--provider",
            "mock",
            "--json",
            "once",
        ],
    );
    let events = initial
        .lines()
        .map(|s| serde_json::from_str::<Value>(s).unwrap())
        .collect::<Vec<_>>();
    let id = events[0]["conversationId"].as_str().unwrap();
    assert!(events.iter().any(|e| e["kind"] == "delta"));
    assert_eq!(events.last().unwrap()["kind"], "done");
    assert!(!initial.contains("runCapabilityToken"));
    assert!(invoke(
        a,
        &["resume", "--last", "--provider", "mock", "-p", "twice"]
    )
    .contains("twice"));
    let search: Value = serde_json::from_str(&invoke(a, &["sessions", "twice", "--json"])).unwrap();
    assert_eq!(search[0]["id"], id);
    assert_eq!(search[0]["messageCount"], 4);
    assert!(run(
        &home,
        &b,
        &["resume", "--last", "--provider", "mock", "-p", "wrong"],
        "",
        false
    )
    .contains("当前目录"));
    invoke(
        &b,
        &["resume", &id[..8], "--provider", "mock", "-p", "branch"],
    );
    let rows: Vec<Value> = serde_json::from_str(&invoke(a, &["sessions", "--json"])).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .any(|c| c["forkedFromConversationId"] == id && c["messageCount"] == 6));
    assert!(rows.iter().any(|c| c["id"] == id && c["messageCount"] == 4));
}

#[test]
fn reject_missing_host_and_invalid_folder_before_sending() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let message = |args: &[&str]| run(root, root, args, "", false);
    assert!(message(&["--desktop", "--provider", "mock", "x"]).contains("--cli-host"));
    assert!(message(&["-C", "missing", "--provider", "mock", "x"]).contains("工作目录"));
    assert!(message(&["--skill", "absent", "--provider", "mock", "x"]).contains("找不到技能"));
    assert!(message(&["--image", "missing.png", "--provider", "mock", "x"]).contains("打不开图片"));
    assert_eq!(
        run(root, root, &["sessions", "--json"], "", true).trim(),
        "[]"
    );
}

#[test]
fn explicit_review_accepts_piped_and_json_turns_without_enabling_desktop_input() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let home = root.join("profile");
    let prompt = "按原任务检查\n/permissions auto\n/permissions full";
    let reply = run(
        &home,
        root,
        &["--approval", "review", "chat", "--provider", "mock", "-"],
        prompt,
        true,
    );
    assert!(reply.contains(prompt), "{reply}");
    let events = run(
        &home,
        root,
        &[
            "exec",
            "--provider",
            "mock",
            "--json",
            "--approval",
            "review",
            "继续",
        ],
        "",
        true,
    );
    let last: Value = serde_json::from_str(events.lines().last().unwrap()).unwrap();
    assert_eq!(last["kind"], "done");
    let error = run(
        &home,
        root,
        &["exec", "--approval", "review", "--computer-use", "test"],
        "",
        false,
    );
    assert!(error.contains("--computer-use 需要交互式终端"), "{error}");
}

#[test]
fn chat_flags_are_honored_on_both_sides_of_a_command() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let out = run(
        root,
        root,
        &["--provider", "mock", "--json", "exec", "--plan", "hi"],
        "",
        true,
    );
    let event: Value = serde_json::from_str(out.lines().next().unwrap()).unwrap();
    assert_eq!(event["model"], "mock-1");
    let out = run(
        root,
        root,
        &["--provider", "mock", "run", "--task", "plain"],
        "",
        true,
    );
    assert!(out.contains("plain"));
    run(
        root,
        root,
        &["exec", "--provider", "mock", "--allowed-tools", ",", "x"],
        "",
        false,
    );
    run(
        root,
        root,
        &[
            "exec",
            "--provider",
            "mock",
            "--plan",
            "--allowed-tools",
            "run_shell_command",
            "x",
        ],
        "",
        false,
    );
}
