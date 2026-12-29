//! The model can opt into coding mode after the first successful edit.
//! Test the real conversation loop and the files and commands on disk.
use super::*;
use serde_json::json;

fn step(id: &str, name: &str, args: serde_json::Value) -> LlmMessage {
    protocol_assistant("", vec![protocol_tool_call(id, name, args)])
}

fn finish(id: &str) -> LlmMessage {
    step(
        id,
        FINISH_TASK_TOOL_NAME,
        json!({"status":"completed","task_summary":"Verified."}),
    )
}

#[tokio::test]
async fn a_document_only_check_after_a_source_edit_cannot_certify_the_source() {
    let mut docs = coding_verify_passed_evidence();
    docs["selection"] = json!({"changedFiles":1,"commands":[]});
    let mut full = coding_verify_passed_evidence();
    let command = json!({"kind":"test","program":"npm","args":["test"],"required":true,"description":"Unit tests"});
    full["profile"]["commands"] = json!([command]);
    full["selection"] = json!({"changedFiles":1,"commands":["test"]});
    full["outcomes"] = json!([{"kind":"test","program":"npm","args":["test"],"exitCode":0}]);
    let (hub, provider, verifier, dir, id) = protocol_test_hub_with_verify(
        vec![
            step(
                "edit",
                "write_file",
                json!({"path":"util.js","content":"module.exports = 42;\n"}),
            ),
            step(
                "docs",
                "coding_verify",
                json!({"changed_files":["README.md"]}),
            ),
            finish("too-soon"),
            step("verify", "coding_verify", json!({})),
            finish("done"),
        ],
        vec![docs, full],
    );
    let context = ChatRunContext {
        workspace_root: Some(dir.to_string_lossy().into_owned()),
        auto_approve_permissions: true,
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    let exists = dir.join("util.js").is_file();
    drop(hub);
    std::fs::remove_dir_all(dir).unwrap();
    assert!(exists);
    assert_eq!(verifier.calls(), 2);
    let requests = provider.requests();
    assert_eq!(requests.len(), 5);
    assert!(json!(requests[3].messages)
        .to_string()
        .contains("没有运行任何代码检查"));
    assert!(events.iter().any(|e| matches!(e, EventKind::Done { .. })));
}

#[tokio::test]
async fn first_verify_after_two_folder_edits_must_cover_both_roots() {
    if !coding_e2e_available() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let api = root.join("api");
    let ui = root.join("ui");
    let extra = root.join("unchanged");
    for folder in [&api, &ui, &extra] {
        std::fs::create_dir_all(folder).unwrap();
        let package = json!({"name":"example","private":true,
            "scripts":{"test":"node --check app.js && node -e \"require('fs').writeFileSync('tested', 'ok'); console.log('verified value '+require('./app.js'))\""}});
        std::fs::write(folder.join("package.json"), package.to_string()).unwrap();
    }
    let (hub, provider, dir, id) = protocol_test_hub(vec![
        step(
            "backend",
            "write_workspace_file",
            json!({"file_path":"app.js","content":"module.exports = 1;\n"}),
        ),
        step(
            "frontend",
            "write_workspace_file",
            json!({"file_path":ui.join("app.js"),"content":"module.exports = 2;\n"}),
        ),
        step("one", "coding_verify", json!({"changed_files":["app.js"]})),
        finish("early"),
        step("all", "coding_verify", json!({})),
        finish("verified"),
    ]);
    let context = ChatRunContext {
        workspace_root: Some(api.to_string_lossy().into_owned()),
        additional_workspace_roots: vec![
            ui.to_string_lossy().into_owned(),
            extra.to_string_lossy().into_owned(),
        ],
        auto_approve_permissions: true,
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    drop(hub);
    std::fs::remove_dir_all(dir).unwrap();
    assert!(
        api.join("app.js").is_file() && ui.join("app.js").is_file(),
        "{:?}",
        tool_result_order(&events)
    );
    // Check actual process output, including the value from each edited
    // module. The verification process writes only to its disposable copy.
    for value in [1, 2] {
        assert!(events.iter().any(|event| matches!(event,
             EventKind::ToolResult { name, content, is_error: false, .. }
                if name == "coding_verify" && content.contains(&format!("verified value {value}"))
        )), "missing output for edited module {value}");
    }
    assert!(!api.join("tested").exists());
    assert!(!ui.join("tested").exists());
    assert!(!extra.join("tested").exists());
    let requests = provider.requests();
    assert_eq!(requests.len(), 6);
    assert!(json!(requests[4].messages)
        .to_string()
        .contains("1 个已修改的工作区"));
    assert_eq!(
        tool_result_order(&events),
        ["backend", "frontend", "one", "all"].map(|c| (c.to_string(), false))
    );
    assert!(events.iter().any(|e| matches!(e, EventKind::Done { .. })));
}

#[test]
fn only_an_actual_runner_can_close_pending_edits() {
    for command in [
        "python exports.py --out logs/test.json",
        "python -m report check",
        "node tools/export.mjs --out test/data.json",
        "env LABEL=test node scripts/print.js",
        "CI=test npm run start",
        "pnpm run generate --out test/results.json",
        "yarn workspace test run update",
        "npm test && npm run export -- --out build/main.js",
        "pnpm --filter test dev",
        "npm test && cp generated.js app.js",
        "npm test && echo changed > app.js",
        "npm test && python update.py",
        "pytest && npm install lodash",
        "node --check src.js && echo updated >> src.js",
        "bash -n validate.sh && touch src.js && echo ready",
        "python -m unittest --help",
    ] {
        assert!(!is_coding_verification_command(command), "{command}");
    }
}

#[test]
fn valid_manual_unittest_and_node_runs_can_certify_edits() {
    for command in [
        "python3 -m unittest",
        ".venv/bin/python -m unittest discover -s unit -p 'test_*.py'",
        "env CI=1 python3 -B -m unittest -v module.TestUnit",
        "python3 -m pytest tests/test_cmd.py -p no:cacheprovider",
        "python3 -m coverage run -m unittest",
        "npm --workspace ui run test:unit",
        "pnpm --dir apps/electron run typecheck",
        "pnpm exec tsc --noEmit",
        "python tests/test_handler.py",
        "cd lib && node --check app.js && echo ready",
        "node --test tests/api.js",
        "node tests/cli.test.mjs",
        "python generate.py && python -m unittest discover",
        "npm test && cp generated.js app.js && npm test",
        "bash -n check.sh && sleep 7",
    ] {
        assert!(is_coding_verification_command(command), "{command}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_command_which_changes_the_checked_file_needs_another_check() {
    let (hub, provider, dir, id) = protocol_test_hub(vec![
        step(
            "edit",
            "write_workspace_file",
            json!({"file_path":"run.sh","content":"echo original\n"}),
        ),
        step(
            "changed",
            "run_shell_command",
            json!({"command":"bash -n run.sh && echo 'echo revised' > run.sh"}),
        ),
        finish("early"),
        step(
            "checked",
            "run_shell_command",
            json!({"command":"bash -n run.sh && echo checked"}),
        ),
        finish("done"),
    ]);
    let context = ChatRunContext {
        workspace_root: Some(dir.to_string_lossy().into_owned()),
        coding_mode: true,
        auto_approve_permissions: true,
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    let actual = std::fs::read_to_string(dir.join("run.sh"));
    drop(hub);
    std::fs::remove_dir_all(dir).unwrap();
    assert_eq!(actual.unwrap(), "echo revised\n");
    assert_eq!(
        tool_result_order(&events),
        ["edit", "changed", "checked"].map(|c| (c.to_string(), false))
    );
    assert_eq!(provider.requests().len(), 5);
    assert!(events.iter().any(|e| matches!(e, EventKind::Done { .. })));
}

#[cfg(unix)]
#[tokio::test]
async fn native_unittest_discovery_runs_the_edited_source_and_finishes() {
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        return;
    }
    let (hub, provider, dir, id) = protocol_test_hub(vec![
        step(
            "edit",
            "write_workspace_file",
            json!({"file_path":"logic.py","content":"def total(x, y): return x + y\n"}),
        ),
        step(
            "test",
            "run_shell_command",
            json!({"command":"python3 -B -m unittest discover -s . -p 'test_*.py'"}),
        ),
        finish("done"),
    ]);
    std::fs::write(dir.join("test_logic.py"), "import unittest, logic, pathlib\nclass Demo(unittest.TestCase):\n    def test_sum(self):\n        self.assertEqual(logic.total(7, -2), 5)\n        pathlib.Path('tested').write_text('ok')\n").unwrap();
    let context = ChatRunContext {
        workspace_root: Some(dir.to_string_lossy().into_owned()),
        coding_mode: true,
        auto_approve_permissions: true,
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    let tested = dir.join("tested").exists();
    drop(hub);
    std::fs::remove_dir_all(dir).unwrap();
    assert_eq!(
        tool_result_order(&events),
        [("edit".into(), false), ("test".into(), false)]
    );
    assert!(tested);
    assert_eq!(provider.requests().len(), 3);
    assert!(events.iter().any(|e| matches!(e, EventKind::Done { .. })));
}
