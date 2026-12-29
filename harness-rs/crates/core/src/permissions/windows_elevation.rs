//! Explicit Windows elevation and common ways of requesting it from a shell.
//! This is a consent check, not a sandbox for arbitrary scripts.
use super::{canonical_tool_name, Hub};
use regex::Regex;
use serde_json::Value;
use std::{path::Path, sync::LazyLock};

pub(super) fn declined(hub: &Hub, stream: &str) -> bool {
    hub.runs
        .lock()
        .unwrap()
        .get(stream)
        .is_some_and(|run| run.windows_elevation_declined)
}

pub(crate) fn decline(hub: &Hub, stream: &str) {
    if let Some(run) = hub.runs.lock().unwrap().get_mut(stream) {
        run.windows_elevation_declined = true;
    }
}

pub(crate) fn record_cancellation(
    hub: &Hub,
    stream: &str,
    tool: &str,
    result: &anyhow::Result<Value>,
) {
    if matches!(tool, "run_shell_command" | "get_command_status")
        && result
            .as_ref()
            .is_ok_and(|v| v["reason"] == "windows_user_cancelled")
    {
        decline(hub, stream);
    }
}

/// Offer a *fresh* human decision for one failed executable. Never replay a
/// batch, a script interpreter, a running background job, or an elevated call.
pub(crate) fn can_offer_retry(args: &Value, result: &Value) -> bool {
    if args.get("run_as_admin").is_some()
        || result["reason"] != "windows_elevation_required"
        || result["status"] != "failed"
        || result["timedOut"] == true
        || result["windowsElevation"] == true
        || result["command"] != args["command"]
    {
        return false;
    }
    let Some(command) = args["command"].as_str() else {
        return false;
    };
    if command.contains(['&', '|', '<', '>', ';', '\n', '\r', '%', '^', '!', '(', ')']) {
        return false;
    }
    let Some(exe) = super::first_shell_word(command) else {
        return false;
    };
    let file = exe
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&exe)
        .to_ascii_lowercase();
    if matches!(file.as_str(), "msiexec" | "msiexec.exe") {
        return true;
    }
    // Only a native elevation error can prompt for an arbitrary executable.
    // Text from an untrusted process alone is insufficient.
    result["exitCode"] == 740
        && file.ends_with(".exe")
        && !matches!(
            file.as_str(),
            "cmd.exe" | "powershell.exe" | "pwsh.exe" | "wscript.exe" | "cscript.exe"
        )
        && !requests_admin(command)
}

pub(crate) fn requires_confirmation(tool: &str, args: &Value, windows: bool) -> bool {
    match canonical_tool_name(tool) {
        "write_active_terminal" => windows && args["text"].as_str().is_some_and(requests_admin),
        "run_shell_command" => {
            if args["run_as_admin"] == true {
                return true;
            }
            if !windows {
                return false;
            }
            if args["command"].as_str().is_some_and(requests_admin) {
                return true;
            }
            // exec.run uses an executable plus argv, including separate
            // PowerShell switches, instead of a command string.
            let Some(program) = args["program"].as_str() else {
                return false;
            };
            argv_requests_admin(program, args)
        }
        "install_mcp_server" => {
            windows
                && args["transport"].as_str().map(str::trim) == Some("stdio")
                && args["command"]
                    .as_str()
                    .is_some_and(|program| argv_requests_admin(program, args))
        }
        "computer_action" => {
            windows && args["action"] == "type" && args["text"].as_str().is_some_and(requests_admin)
        }
        _ => false,
    }
}

fn argv_requests_admin(program: &str, args: &Value) -> bool {
    let mut line = program.to_owned();
    if let Some(argv) = args["args"].as_array() {
        for arg in argv.iter().filter_map(Value::as_str) {
            line.push(' ');
            line.push_str(arg);
        }
    }
    requests_admin(&line)
}

fn requests_admin(command: &str) -> bool {
    // Check the entire input, including chained commands and inline scripts
    // in otherwise auto-approved interpreters. Quoting, PowerShell backticks
    // and cmd carets can occur in the middle of a token.
    static REQUEST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:runas|gsudo)(?:\.exe)?\b|",
            r"\b(?:start-process|saps|start)\b[^\r\n|;&]*\s-verb[:\s]+[$(]|",
            r"\bmsiexec(?:\.exe)?\b[^\r\n|;&]*\s[/-](?:[ixaup]|uninstall|package|update)(?:\b|\{)|",
            r"\bwinget(?:\.exe)?\b[^\r\n|;&]*--scope[=\s]+machine\b|",
            r"\bschtasks(?:\.exe)?\b[^\r\n|;&]*/(?:rl\s+highest|ru\s+system)\b|",
            r"-runlevel[:\s]+highest\b|",
            r"\bpsexec(?:64)?(?:\.exe)?\b[^\r\n|;&]*\s-[hs]\b|",
            r"\b(?:powershell|pwsh)(?:\.exe)?\b[^\r\n|;&]*\s-(?:e|en|enc(?:odedcommand)?)\b",
        ))
        .expect("Windows administrator command pattern")
    });
    REQUEST.is_match(&command.replace(['"', '\'', '^', '\x60'], ""))
}

/// Keep the command complete and separate from model-controlled metadata.
/// Do not send unrelated fields (such as environment variables) to the card.
pub(super) fn summary(tool: &str, args: &Value, root: Option<&Path>) -> String {
    if tool == "write_active_terminal" {
        return format!("Terminal\n{}", args["text"].as_str().unwrap_or_default());
    }
    let mut lines = Vec::new();
    if let Some(project) = args
        .get("project_id")
        .or_else(|| args.get("project"))
        .filter(|p| p.as_str().is_some_and(|s| !s.trim().is_empty()))
    {
        lines.push(format!("project = {project}"));
    } else if let Some(root) = root {
        lines.push(format!("workspace = {}", root.display()));
    }
    if let Some(cwd) = args.get("cwd") {
        lines.push(format!("cwd = {cwd}"));
    }
    if args["run_as_admin"] == true {
        lines.push("run_as_admin = true".into());
    }
    if let Some(command) = args["command"].as_str() {
        lines.push(command.to_owned());
    } else {
        lines.push(format!(
            "program = {}\nargs = {}",
            args["program"], args["args"]
        ));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_offer_a_new_decision_for_one_identified_failed_operation() {
        let failed = |command: &str| {
            json!({
                "status": "failed", "reason": "windows_elevation_required", "exitCode": 740, "command": command
            })
        };
        let command = r#""C:\Program Files\Vendor\setup.exe" /install"#;
        let args = json!({"command": command});
        assert!(can_offer_retry(&args, &failed(command)));
        assert!(!can_offer_retry(
            &json!({"command": command, "run_as_admin":true}),
            &failed(command)
        ));
        for (field, value) in [
            ("status", json!("running")),
            ("timedOut", json!(true)),
            ("reason", json!("windows_user_cancelled")),
            ("windowsElevation", json!(true)),
            ("command", json!("different.exe")),
            ("exitCode", json!(1)),
        ] {
            let mut result = failed(command);
            result[field] = value;
            assert!(!can_offer_retry(&args, &result), "{field}");
        }
        for command in [
            "echo setup && setup.exe",
            "powershell.exe -File setup.ps1",
            "setup.exe > output",
            "setup.exe\nother.exe",
            "runas.exe /user:user setup.exe",
        ] {
            assert!(!can_offer_retry(
                &json!({"command":command}),
                &failed(command)
            ));
        }
        let msi = "msiexec /x {example}";
        let mut error = failed(msi);
        error["exitCode"] = json!(1603);
        assert!(can_offer_retry(&json!({"command":msi}), &error));
        error["reason"] = json!("completed");
        assert!(!can_offer_retry(&json!({"command":msi}), &error));
    }

    #[tokio::test]
    async fn ordinary_grants_cannot_replace_consent_and_denials_still_win() {
        use crate::permissions::{check, respond};
        use worldbase_protocol::event::EventKind;
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(
            worldbase_memory::Store::open(&dir.path().join("settings.db")).unwrap(),
        );
        let hub = Hub::with_tools(dir.path().to_owned(), store, vec![]).unwrap();
        let tool = "run_shell_command";
        hub.store
            .set_setting(
                "permissionRules",
                &json!([{"tool":"*", "decision":"allow"}]),
            )
            .unwrap();
        let args = json!({"run_as_admin":true, "command":"echo ok"});
        let mut events = hub.event_tx.subscribe();
        assert!(!check(&hub, "test", "allow", tool, &args, None, false, true, None).await);
        assert!(!check(&hub, "test", "deny", tool, &args, None, true, true, None).await);
        let blocked = json!({"run_as_admin":true, "command":"shutdown /s"});
        assert!(!check(&hub, "test", "allow", tool, &blocked, None, true, true, None).await);
        // A policy refusal can carry a redacted counter, never an approval prompt.
        for _ in 0..2 {
            assert!(matches!(events.try_recv().unwrap().kind,
                EventKind::ApprovalAudit { source, reason, .. } if source == "policy" && reason == "denied"
            ));
        }
        assert!(events.try_recv().is_err());
        for allow in [true, false] {
            let (decision, ()) = tokio::join!(
                check(&hub, "test", "allow", tool, &args, None, true, true, None),
                async {
                    let frame =
                        tokio::time::timeout(std::time::Duration::from_secs(3), events.recv())
                            .await
                            .unwrap()
                            .unwrap();
                    let EventKind::PermissionRequest {
                        request_id,
                        windows_elevation: true,
                        ..
                    } = frame.kind
                    else {
                        panic!("expected a one-shot Windows confirmation");
                    };
                    assert!(respond(&hub, &request_id, allow));
                    assert!(!respond(&hub, &request_id, !allow));
                }
            );
            assert_eq!(decision, allow);
        }
    }

    #[test]
    fn check_shell_terminal_and_argv_before_automatic_approval() {
        for command in [
            "PowerShell -Command \"Start-Process setup.exe -Verb 'RunAs'\"",
            "Start-Process installer.exe -Verb $adminVerb",
            "echo checking && RuN^As.exe /user:Administrator cmd",
            "python -c \"ShellExecuteW(None, 'runas', 'setup', None, None, 1)\"",
            r#""C:\Windows\System32\msiexec.exe" /qn /X{example}"#,
            "schtasks /create /rl HIGHEST /tn task",
            "winget install app --scope machine",
            "pwsh -NoProfile -EncodedCommand ZQ==",
        ] {
            for name in [
                "run_shell_command",
                "local_run_command",
                "run_project_command",
                "run_workspace_command",
            ] {
                let args = json!({"command":command});
                assert!(requires_confirmation(name, &args, true), "{command}");
                assert!(!requires_confirmation(name, &args, false));
            }
            assert!(requires_confirmation(
                "write_active_terminal",
                &json!({"text":command, "execute":false}),
                true
            ));
        }
        let argv = json!({"program":r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            "args":["-Command","Start-Process","setup.exe","-Verb","RunAs"]});
        assert!(requires_confirmation("execute_command", &argv, true));
        assert!(summary("execute_command", &argv, None).contains("setup.exe"));
        assert!(requires_confirmation(
            "install_mcp_server",
            &json!({
                "transport":"stdio","command":"powershell.exe","args":argv["args"]
            }),
            true
        ));
        assert!(requires_confirmation(
            "computer_action",
            &json!({
                "action":"type","text":"Start-Process setup -Verb RunAs"
            }),
            true
        ));
    }

    #[test]
    fn leave_normal_diagnostics_and_terminal_polls_alone() {
        for command in [
            "whoami /groups",
            "powershell -Command Get-Process",
            "msiexec /?",
            "winget list",
            "git status",
            "echo Administrator",
        ] {
            assert!(
                !requires_confirmation("run_shell_command", &json!({"command":command}), true),
                "{command}"
            );
        }
        assert!(!requires_confirmation(
            "write_active_terminal",
            &json!({"text":""}),
            true
        ));
        assert!(!requires_confirmation(
            "doc_write",
            &json!({"text":"runas"}),
            true
        ));
    }
}
