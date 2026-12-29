//! The scheduler bridge has no chat transcript. Send only a bounded target
//! and measurements or fixed labels, never shell text, URLs or receipt text.
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use worldbase_protocol::event::EventKind;

fn identifier(value: &str) -> bool {
    (1..=200).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

// A display label only. Neither paths following -C nor arguments following
// the Git verb are ever captured, even when the command was rejected.
fn git_label(command: &str) -> Option<&'static str> {
    static GIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"^[ \t]*git(?:[ \t]+(?:--no-pager|-C[ \t]+(?:"[^"\r\n]+"|'[^'\r\n]+'|[^'"\s]+)))*[ \t]+([a-z-]+)(?:\s|$)"#,
        )
        .unwrap()
    });
    if command.len() > 4096 {
        return None;
    }
    match &GIT.captures(command)?[1] {
        "log" => Some("git log"),
        "status" => Some("git status"),
        "show" => Some("git show"),
        "diff" => Some("git diff"),
        "rev-parse" => Some("git rev-parse"),
        "rev-list" => Some("git rev-list"),
        "ls-files" => Some("git ls-files"),
        "branch" => Some("git branch"),
        _ => None,
    }
}

// Only classify known diagnostics. Unknown errors, including arbitrary
// messages from MCP and stdout/stderr, have no text fallback on this bridge.
fn failure_code(content: &str) -> Option<&'static str> {
    if content.len() > 256 * 1024 {
        return None;
    }
    let receipt;
    let text = content.trim_start();
    let message = if text.starts_with('{') {
        receipt = serde_json::from_str::<Value>(text).ok()?;
        receipt["error"]
            .as_str()
            .or_else(|| receipt["error"]["message"].as_str())
            .or_else(|| receipt["message"].as_str())?
    } else {
        text
    };
    let code = if message.starts_with("read-only workspace only accepts approved read-only queries")
    {
        "unsupportedQuery"
    } else if message.starts_with("No such file or directory")
        || message.starts_with("The system cannot find the file specified")
        || message.starts_with("The system cannot find the path specified")
    {
        "notFound"
    } else if message.starts_with("权限被拒绝")
        || message.starts_with("Permission denied")
        || message.starts_with("permission denied")
        || message.starts_with("read-only workspace does not permit writes")
    {
        "denied"
    } else if message.starts_with("path escapes workspace")
        || message.starts_with("working directory escapes sandbox")
        || message.starts_with("no folder workspace is selected")
    {
        "outsideWorkspace"
    } else if message.starts_with("protected workspace path") {
        "protectedPath"
    } else if message.starts_with("read-only workspace changed") {
        "workspaceChanged"
    } else if message.starts_with("unknown tool:") {
        "unknownTool"
    } else {
        return None;
    };
    Some(code)
}

fn target<'a>(name: &str, args: &'a Value) -> Option<&'a str> {
    let key = match name {
        "run_shell_command"
        | "run_workspace_command"
        | "run_project_command"
        | "local_run_command"
        | "execute_command" => return git_label(args["command"].as_str()?),
        "read_workspace_file"
        | "write_workspace_file"
        | "patch_workspace_file"
        | "edit_workspace_file"
        | "delete_workspace_file"
        | "read_project_file"
        | "write_project_file"
        | "patch_project_file"
        | "edit_project_file"
        | "delete_project_file"
        | "local_read_file"
        | "local_write_file"
        | "coding_lsp"
        | "coding_edit"
        | "doc_draft"
        | "view_image" => "file_path",
        "read_file" | "write_file" | "edit_file" | "patch_file" | "delete_file" | "list_dir"
        | "doc_parse" | "doc_write" => "path",
        "list_workspace_files"
        | "list_project_files"
        | "grep_workspace"
        | "grep_search"
        | "glob_workspace"
        | "glob_search" => "dir_path",
        "select_work_mode" | "read_current_page" => "mode",
        "interact_current_page" | "manage_workspace_tabs" => "action",
        "open_workspace_tab" => "kind",
        "coding_project" => "operation",
        "get_project_status"
        | "get_project_logs"
        | "query_project_database"
        | "analyze_project_data"
        | "open_project_app"
        | "rebuild_project"
        | "finalize_project"
        | "coding_verify" => "project_id",
        "read_document" => "artifact_id",
        "read_lightweight_app" => "id",
        "skill_run" | "run_skill" => "skill_name",
        "mcp_call" => "tool",
        "get_task_status" => "task_id",
        _ => return None,
    };
    let field = args
        .get(key)
        .or_else(|| match key {
            "file_path" => args.get("path"),
            "skill_name" => args.get("name"),
            _ => None,
        })?
        .as_str()?;
    if field.len() > 4096 || field.contains(['?', '#', '@', '=']) || field.contains("://") {
        return None;
    }
    // Never retain a user directory or turn a shortened path into a file link.
    let label = if matches!(key, "file_path" | "path" | "dir_path") {
        field
            .trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()?
    } else {
        field
    }
    .trim();
    if label.is_empty()
        || label.len() > 160
        || !label
            .chars()
            .all(|c| c.is_alphanumeric() || " ._()-".contains(c))
    {
        return None;
    }
    let lower = label.to_ascii_lowercase();
    (!["sk-", "ghp_", "github_pat_", "bearer ", "basic "]
        .iter()
        .any(|prefix| lower.contains(prefix)))
    .then_some(label)
}

fn metrics(name: &str, content: &str) -> Option<Value> {
    // The field list controls both the size of the projection and which tools
    // are eligible. Never attempt to decode a persisted or oversized receipt.
    let keys: &[&str] = match name {
        "read_workspace_file" | "read_project_file" => &[
            "start_line",
            "end_line",
            "total_lines",
            "truncated",
            "has_more",
            "next_start_line",
        ],
        "write_workspace_file" | "write_project_file" => {
            &["bytes_written", "new_lines", "verified"]
        }
        "edit_workspace_file" | "edit_project_file" => &["replacements", "new_lines", "verified"],
        "patch_workspace_file" | "patch_project_file" => {
            &["patches_applied", "new_lines", "verified"]
        }
        "list_workspace_files" | "list_project_files" => {
            &["totalEntries", "total_entries", "truncated"]
        }
        "grep_workspace" | "grep_search" | "glob_workspace" | "glob_search" => {
            &["total_matches", "files_matched", "truncated"]
        }
        "read_file" | "write_file" | "local_read_file" | "local_write_file" | "doc_parse"
        | "doc_write" | "read_document" => {
            &["size", "bytes_written", "pages", "slide_count", "truncated"]
        }
        "run_shell_command"
        | "run_workspace_command"
        | "run_project_command"
        | "local_run_command"
        | "execute_command"
        | "get_command_status"
        | "get_workspace_command_status"
        | "get_project_command_status" => &["exit_code", "exitCode", "status", "timedOut"],
        "coding_edit" => &["bytesWritten"],
        "coding_apply" => &["totalEdits"],
        "coding_verify" => &["passed", "outcomes"],
        "query_project_database" => &["rowCount"],
        "call_project_api" => &["status"],
        "search_conversations" => &["resultCount", "truncated"],
        "memory_search" | "recall_context" | "search_transcript" => {
            &["hitCount", "hits", "truncated"]
        }
        "web_search" | "fetch_webpage" | "spawn_subagents" => &["results"],
        "search_tools" => &["candidates"],
        "list_documents" => &["documents"],
        "skill_list" => &["skills"],
        "project_list" => &["projects"],
        "manage_todo_list" => &["items"],
        "read_transcript_range" | "read_room_messages" => &["messages"],
        _ => return None,
    };
    if content.len() > 256 * 1024 {
        return None;
    }
    let receipt: Value = serde_json::from_str(content).ok()?;
    let mut out = serde_json::Map::new();
    for &key in keys {
        let Some(value) = receipt.get(key) else {
            continue;
        };
        if value.is_boolean() || value.as_i64().is_some_and(|n| i32::try_from(n).is_ok()) {
            out.insert(key.into(), value.clone());
        } else if key == "status"
            && matches!(
                value.as_str(),
                Some("running" | "completed" | "failed" | "timed_out" | "cancelled")
            )
        {
            out.insert(key.into(), value.clone());
        } else if let Some(items) = value.as_array() {
            out.insert("itemCount".into(), json!(items.len()));
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

pub(super) fn payload(schedule_id: &str, event: &EventKind) -> Option<Value> {
    let (name, call_id, stage, label, counts) = match event {
        EventKind::ToolCall {
            name,
            call_id,
            args,
        } => (name, call_id, "tool_start", target(name, args), None),
        EventKind::ToolResult {
            name,
            call_id,
            is_error,
            content,
            ..
        } => (
            name,
            call_id,
            if *is_error { "tool_error" } else { "tool_end" },
            None,
            metrics(name, content),
        ),
        _ => return None,
    };
    let mut payload = json!({ "scheduleId": schedule_id, "stage": stage, "toolName": name });
    if identifier(call_id) {
        payload["callId"] = json!(call_id);
    }
    if let Some(label) = label {
        payload["target"] = json!(label);
    }
    if let Some(counts) = counts {
        payload["metrics"] = counts;
    }
    if let EventKind::ToolResult {
        is_error: true,
        content,
        ..
    } = event
    {
        if let Some(code) = failure_code(content) {
            payload["failureCode"] = json!(code);
        }
    }
    Some(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(name: &str, args: Value) -> Value {
        payload(
            "schedule",
            &EventKind::ToolCall {
                call_id: "call-1".into(),
                name: name.into(),
                args,
            },
        )
        .unwrap()
    }

    fn result(name: &str, content: &str, is_error: bool) -> Value {
        payload(
            "schedule",
            &EventKind::ToolResult {
                call_id: "call-1".into(),
                name: name.into(),
                content: content.into(),
                is_error,
                application_read: false,
                preview_id: None,
            },
        )
        .unwrap()
    }

    #[test]
    fn file_target_and_measures_preserve_call_identity_without_bodies() {
        let start = call(
            "read_workspace_file",
            json!({"file_path":"/private/报告.md","text":"private"}),
        );
        assert_eq!(
            start,
            json!({"scheduleId":"schedule","stage":"tool_start","toolName":"read_workspace_file","callId":"call-1","target":"报告.md"})
        );
        let end = result(
            "read_workspace_file",
            r#"{"start_line":1,"end_line":7,"content":"private","truncated":false}"#,
            false,
        );
        assert_eq!(end["callId"], start["callId"]);
        assert_eq!(
            end["metrics"],
            json!({"start_line":1,"end_line":7,"truncated":false})
        );
        assert!(!end.to_string().contains("private"));
        assert_eq!(
            result(
                "web_search",
                r#"{"results":[{"url":"private","snippet":"private"}]}"#,
                false
            )["metrics"],
            json!({"itemCount":1})
        );
        assert_eq!(
            result("grep_workspace", r#"{"total_matches":0}"#, false)["metrics"]["total_matches"],
            0
        );
    }

    #[test]
    fn scheduled_command_labels_and_failure_codes_never_include_arguments_or_receipts() {
        let shell = "run_shell_command";
        for (line, label) in [
            ("git status --short", "git status"),
            ("git show deadbeef", "git show"),
            (
                "git --no-pager log -p --since='private' --author=sk-secret",
                "git log",
            ),
            ("git -C /private/path status --short", "git status"),
            (r#"git -C "/private path" --no-pager diff HEAD"#, "git diff"),
        ] {
            let event = call(shell, json!({"command": line, "cwd": "/private/repo"}));
            assert_eq!(
                event,
                json!({
                    "scheduleId":"schedule", "stage":"tool_start", "toolName":shell,
                    "callId":"call-1", "target":label
                })
            );
        }
        for line in [
            "echo git log",
            "git private",
            "git log;echo private",
            "git -C private",
        ] {
            assert!(call(shell, json!({"command":line})).get("target").is_none());
        }
        for (content, code) in [
            ("read-only workspace only accepts approved read-only queries. Use git log --author=private", "unsupportedQuery"),
            ("No such file or directory (os error 2)", "notFound"),
            ("权限被拒绝：private", "denied"),
            (r#"{"error":{"message":"path escapes workspace: /private"},"stdout":"private"}"#, "outsideWorkspace"),
            ("protected workspace path /private/key", "protectedPath"),
            ("read-only workspace changed: /private", "workspaceChanged"),
            ("unknown tool: private", "unknownTool"),
        ] {
            assert_eq!(result(shell, content, true), json!({
                "scheduleId":"schedule", "stage":"tool_error", "toolName":shell,
                "callId":"call-1", "failureCode":code
            }));
        }
        assert!(result(shell, "No such file or directory", false)
            .get("failureCode")
            .is_none());
        assert!(failure_code(r#"{"stderr":"Permission denied: sk-private"}"#).is_none());
        assert!(failure_code("sk-private").is_none());
    }

    #[test]
    fn rejects_unsafe_targets_and_keeps_only_command_outcome() {
        for (name, args) in [
            ("web_fetch", json!({"url":"https://private"})),
            ("run_shell_command", json!({"command":"private"})),
            ("mcp__custom", json!({"tool":"private"})),
            (
                "read_workspace_file",
                json!({"file_path":"https://example.org/private"}),
            ),
            (
                "read_workspace_file",
                json!({"file_path":"private".repeat(50)}),
            ),
            (
                "read_workspace_file",
                json!({"file_path":"sk-private-abcdef"}),
            ),
        ] {
            assert!(call(name, args).get("target").is_none());
        }
        let action = call(
            "interact_current_page",
            json!({"action":"input","value":"private","selector":"private"}),
        );
        assert_eq!(action["target"], "input");
        assert!(!action.to_string().contains("private"));
        let end = result(
            "run_shell_command",
            r#"{"exitCode":3,"status":"failed","command":"private","stderr":"private"}"#,
            true,
        );
        assert_eq!(end["stage"], "tool_error");
        assert_eq!(end["metrics"], json!({"exitCode":3,"status":"failed"}));
        assert!(!end.to_string().contains("private"));
        assert!(metrics("unknown", r#"{"total_matches":9}"#).is_none());
        assert!(metrics("grep_search", r#"{"total_matches":"private"}"#).is_none());
        assert!(metrics("grep_search", &"x".repeat(300_000)).is_none());
        assert!(!identifier("a\nb"));
        assert!(!identifier(&"a".repeat(201)));
    }
}
