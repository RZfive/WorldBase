//! Exercise the actual terminal process. Keep the selected folder separate
//! from the data directory and never depend on installed desktop providers.
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

fn invoke(home: &Path, args: &[&str], input: &str) -> Value {
    let repo = home.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_worldbase"))
        .current_dir(home)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("WORLDBASE_HOME", home)
        .env_remove("WORLDBASE_CONFIG")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("RUST_LOG")
        .arg("-C")
        .arg(repo)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!stdout.contains("sensitive-fixture") && !stderr.contains("sensitive-fixture"));
    assert!(output.status.success(), "{args:?}: {stderr}");
    serde_json::from_str(&stdout).unwrap_or_else(|_| panic!("invalid JSON for {args:?}: {stdout}"))
}

#[test]
fn terminal_catalog_matches_dispatch_and_current_folder() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let skills = home.join("repo/.worldbase/skills");
    fs::create_dir_all(&skills).unwrap();
    fs::write(
        skills.join("build.md"),
        "---\nname: build-here\ndescription: Assemble\n---\nUse pnpm",
    )
    .unwrap();
    fs::write(home.join("repo/report.md"), "# Notes\ncontent").unwrap();
    let rows = invoke(home, &["skills", "--json"], "");
    assert_eq!(rows[0]["name"], "build-here");
    let docs = invoke(home, &["docs", "--import", "report.md", "--json"], "");
    assert_eq!(docs[0]["fileName"], "report.md");
    let shared = invoke(home, &["rpc", "doc.list"], "");
    assert_eq!(shared["documents"][0]["id"], docs[0]["id"]);
    let catalog = invoke(home, &["capabilities", "schedule", "--json"], "");
    assert!(catalog["rpc"]
        .as_array()
        .unwrap()
        .contains(&json!("schedule.run")));
    let host = "read_current_page";
    let local = invoke(home, &["tools", "--json"], "");
    let bridged = invoke(home, &["tools", "--desktop", "--json"], "");
    for entry in local.as_array().unwrap() {
        assert!(
            bridged
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == entry["name"]),
            "missing terminal tool {}",
            entry["name"]
        );
    }
    let contains_host = |rows: &Value| {
        rows.as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == host)
    };
    assert!(!contains_host(&local));
    assert!(contains_host(&bridged));
    let apps = invoke(home, &["apps", "--json"], "");
    assert!(apps
        .as_array()
        .unwrap()
        .iter()
        .all(|app| app["runtimeKind"] != "electron_host"));
}

#[test]
fn attached_terminal_covers_the_electron_handshake() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let mut caps = worldbase_protocol::types::Capabilities::desktop();
    caps.platform = "electron".into();
    let handshake =
        json!({"id":1,"jsonrpc":"2.0","method":"initialize","params":{"capabilities":caps}});
    let desktop = invoke(home, &["app-server"], &format!("{handshake}\n"));
    let terminal = invoke(home, &["tools", "--desktop", "--json"], "");
    let available = desktop["result"]["availableTools"].as_array().unwrap();
    assert!(!available.is_empty());
    for entry in available {
        let tool = terminal
            .as_array()
            .unwrap()
            .iter()
            .find(|candidate| candidate["name"] == entry["name"])
            .unwrap_or_else(|| panic!("missing desktop tool {}", entry["name"]));
        assert_eq!(tool["permission"], entry["permission"], "{}", entry["name"]);
    }
}

#[test]
fn mcp_uses_desktop_edits_and_does_not_echo_credentials() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let servers = json!({"servers":[
        {"name":"old","transport":"stdio","target":"missing-executable","env":{"ALT":"sensitive-fixture"}}
    ]});
    invoke(home, &["rpc", "mcp.reload", "-"], &servers.to_string());
    let old = invoke(home, &["mcp", "--json"], "");
    assert_eq!(old[0]["id"], "old");
    assert_eq!(old[0]["status"], "disconnected");
    let settings = json!({"mcpServers":[
        {"id":"new","name":"Edited","transport":"stdio","enabled":false,"command":"missing-executable","cwd":""}
    ]});
    fs::write(home.join("settings.json"), settings.to_string()).unwrap();
    let now = invoke(home, &["mcp", "--json"], "");
    assert_eq!(now[0]["id"], "new");
    assert_eq!(now[0]["enabled"], false);
    invoke(
        home,
        &["rpc", "settings.get", r#"{"key":"mcpServers"}"#],
        "",
    );
    let pong = invoke(
        home,
        &["app-server"],
        "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\n",
    );
    assert_eq!(pong["result"]["pong"], true);
}

#[test]
fn manual_task_waits_for_the_scheduler_report() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let schedule = json!({"name":"Smoke","cron":"0 9 * * *","task":"test-schedule","enabled":false,"providerId":"mock"});
    let created = invoke(
        home,
        &["rpc", "schedule.create", "-"],
        &schedule.to_string(),
    );
    let id = created["entry"]["id"].as_str().unwrap();
    let result = invoke(home, &["tasks", "--run", id, "--json"], "");
    assert_eq!(result["report"]["scheduleId"], id);
    assert!(result["report"]["outputText"]
        .as_str()
        .unwrap()
        .contains("test-schedule"));
}
