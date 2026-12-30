//! Preserve verification evidence when a build is slow or noisy. Nothing
//! here launches a process, polls a command or grants execution permission.
pub(super) mod commands;
mod coverage;

use super::{
    apply_coding_tool_outcome, apply_verification, coding_verification_nudge,
    is_coding_mutation_tool, is_coding_verification_tool, take_chars, take_last_chars, CodingState,
    CodingToolOutcome, DiagnosisReport, RunToolExecution, VerificationEvidence,
    TOOL_RESULT_INLINE_THRESHOLD_CHARS,
};
use serde_json::{json, Value};
use std::path::PathBuf;

/// Only compact automatically collected paths. Never slice away changes to
/// fit the public tool schema. Keep unrelated or invalid paths intact so
/// the native tool rejects the request instead of checking another project.
pub(super) fn verification_files(
    dirty: &std::collections::BTreeSet<PathBuf>,
    workspace: &std::path::Path,
    multi: Option<&worldbase_tools::FolderWorkspace>,
) -> Vec<String> {
    use worldbase_tools::coding_verify::MAX_CHANGED_FILES;
    let mut paths = std::collections::BTreeSet::new();
    for file in dirty {
        // An absolute name may denote a nested secondary root. Converting
        // it to a relative path would select the primary repository.
        let relative = if multi.is_none() {
            file.strip_prefix(workspace).unwrap_or(file)
        } else {
            file
        };
        if !relative.as_os_str().is_empty() {
            paths.insert(relative.to_string_lossy().into_owned());
        }
    }
    if paths.len() > MAX_CHANGED_FILES {
        if let Some(compact) = whole_projects(&paths, multi) {
            return compact;
        }
    }
    paths.into_iter().collect()
}

fn whole_projects(
    paths: &std::collections::BTreeSet<String>,
    multi: Option<&worldbase_tools::FolderWorkspace>,
) -> Option<Vec<String>> {
    use std::path::{Component, Path};
    use worldbase_coding::verification::documentation_only;
    // A path equal to a selected root has no relative components. The
    // profile selector then keeps the complete profile for that root.
    // A docs-only group still selects zero commands via a real member.
    let mut groups = std::collections::BTreeMap::<&Path, Option<&str>>::new();
    for name in paths {
        let path = Path::new(name);
        if name.trim().is_empty()
            || path
                .components()
                .any(|part| matches!(part, Component::ParentDir))
        {
            return None;
        }
        let (root, docs) = match multi {
            Some(folders) => {
                let (root, full) = folders.resolve(path).ok()?;
                let canonical = full.canonicalize().unwrap_or(full);
                (root, documentation_only(canonical.strip_prefix(root).ok()?))
            }
            None if path.is_absolute() => return None,
            None => (Path::new("."), documentation_only(path)),
        };
        let representative = groups.entry(root).or_insert(Some(name));
        if !docs {
            *representative = None;
        }
    }
    if multi.is_none() && groups.values().all(Option::is_none) {
        // An omitted list requests the full single-root profile.
        return Some(Vec::new());
    }
    groups
        .into_iter()
        .map(|(root, doc)| match doc {
            Some(path) => Some(path.to_string()),
            None => root.to_str().map(str::to_owned),
        })
        .collect()
}

pub(super) fn multiple_roots<'a>(
    services: &'a worldbase_tools::ToolServices,
    input: &Value,
) -> Option<&'a worldbase_tools::FolderWorkspace> {
    let folders = services
        .folder_workspace
        .as_ref()
        .filter(|f| !f.additional.is_empty())?;
    // Managed projects have their own root even in a multi-folder chat.
    if input
        .get("project_id")
        .or_else(|| input.get("project"))
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty())
        || services
            .target_project_id
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty())
        || services.created_project_id.lock().ok()?.is_some()
    {
        return None;
    }
    Some(folders)
}

/// Annotate only the provider's next request. A parsed proposal is not a
/// filesystem check or a reason to alter the project's verification state.
pub(super) fn review_edits(
    messages: &mut [super::LlmMessage],
    tools: &[std::sync::Arc<dyn worldbase_tools::Tool>],
    overrides: &std::collections::HashSet<String>,
) {
    use super::{ContentBlock, LlmRole};
    if !overrides.contains("read_workspace_file")
        && tools
            .iter()
            .any(|tool| tool.name() == "read_workspace_file" && tool.electron_native())
    {
        super::output_review::contract(messages);
    }
    let Some((reply, preceding)) = messages.split_last_mut() else {
        return;
    };
    let Some(calls) = preceding.last() else {
        return;
    };
    if reply.role != LlmRole::User
        || calls.role != LlmRole::Assistant
        || !(1..=8).contains(&reply.content.len())
        || calls.content.len() > 32
    {
        return;
    }
    let mut ids = std::collections::HashSet::new();
    if !reply.content.iter().all(|block| matches!(block,
        ContentBlock::ToolResult { tool_use_id, .. } if !tool_use_id.is_empty() && ids.insert(tool_use_id.as_str())))
    {
        return;
    }
    for block in &mut reply.content {
        let ContentBlock::ToolResult {
            tool_use_id,
            content,
            is_error: false,
        } = block
        else {
            continue;
        };
        let mut matches = calls
            .content
            .iter()
            .filter(|b| matches!(b,ContentBlock::ToolUse{id,..} if id==tool_use_id));
        let Some(ContentBlock::ToolUse {
            name,
            input,
            input_error: None,
            ..
        }) = matches.next()
        else {
            continue;
        };
        if matches.next().is_some() || overrides.contains(name) || content.len() > 131_072 {
            continue;
        }
        if !matches!(
            name.as_str(),
            "write_file"
                | "write_workspace_file"
                | "edit_workspace_file"
                | "patch_workspace_file"
                | "write_project_file"
                | "edit_project_file"
                | "patch_project_file"
        ) || !tools.iter().any(|t| {
            t.name() == name
                && (t.electron_native() || (name == "write_file" && t.source().is_none()))
        }) {
            continue;
        }
        if let Some(annotated) = review_edit(name, input, content) {
            *content = annotated;
        }
    }
}

fn review_edit(name: &str, input: &Value, result: &str) -> Option<String> {
    let mut receipt: Value = serde_json::from_str(result).ok()?;
    if receipt.get("static_review").is_some()
        || receipt["content_truncated"] == true
        || receipt["verified"] == false
        || receipt["success"] == false
    {
        return None;
    }
    let (path, before, after) = if name == "write_file" {
        // The legacy receipt reports a byte count, not a readback. Inspect
        // only the submitted text from the corresponding call.
        let path = input["path"].as_str()?;
        let submitted = input["content"].as_str()?;
        if receipt["path"] != path
            || receipt["bytes_written"].as_u64() != Some(submitted.len() as u64)
        {
            return None;
        }
        (path, "", submitted)
    } else {
        let path = input["file_path"].as_str()?;
        if receipt["success"] != true
            || receipt["file_path"] != path
            || receipt["content_truncated"] != false
            || (name.contains("_workspace_") && receipt["verified"] != true)
        {
            return None;
        }
        (
            path,
            receipt["before_content"].as_str()?,
            receipt["after_content"].as_str()?,
        )
    };
    if path.len() > 512 || before == after {
        return None;
    }
    let finding = match super::syntax_review::check(path, before, after)? {
        super::output_review::Review::Advisory(hint)
        | super::output_review::Review::Discrepancy(hint) => hint,
    };
    receipt["static_review"]=json!(format!(
        "Static check of the proposed change only. {finding} Run the required verification on the final edits."
    ));
    let s = receipt.to_string();
    (s.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS).then_some(s)
}

// Preserve every invocation and result code. Truncating the serialized
// object would turn a long, successful verification into a failed parse.
pub(super) fn compact(
    serialized: &str,
    saved: Option<&std::io::Result<PathBuf>>,
) -> Option<String> {
    let mut record: Value = serde_json::from_str(serialized).ok()?;
    worldbase_coding::verification_evidence_from_value(&record).ok()?;
    record["outputTruncated"] = json!(true);
    match saved {
        Some(Ok(path)) => record["resultFile"] = json!(path.display().to_string()),
        Some(Err(e)) => record["resultFileError"] = json!(e.to_string()),
        None => {}
    }
    let count = record["diagnostics"].as_array().map_or(0, Vec::len);
    let mut limit = 4096;
    while limit >= 64 {
        if let Some(outcomes) = record.get_mut("outcomes").and_then(Value::as_array_mut) {
            for item in outcomes {
                for field in ["stdout", "stderr"] {
                    if let Some(Value::String(text)) = item.get_mut(field) {
                        shorten(text, limit);
                    }
                }
            }
        }
        if let Some(items) = record.get_mut("diagnostics").and_then(Value::as_array_mut) {
            items.truncate((limit / 64).min(16));
            for item in items.iter_mut() {
                for field in ["message", "raw"] {
                    if let Some(Value::String(text)) = item.get_mut(field) {
                        shorten(text, limit.min(1024));
                    }
                }
            }
            let omitted = count - items.len();
            if omitted > 0 {
                record["omittedDiagnostics"] = json!(omitted);
            }
        }
        let encoded = record.to_string();
        if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            return Some(encoded);
        }
        limit /= 2;
    }
    // A huge command definition cannot be safely shortened into a different
    // command. Fall back to the generic preview without accepting success.
    None
}

fn shorten(text: &mut String, limit: usize) {
    if text.chars().count() > limit {
        let head = take_chars(text, limit / 2);
        let tail = take_last_chars(text, limit / 2);
        *text = format!("{head}\n…[TRUNCATED]…\n{tail}");
    }
}

// Match across a single-root report and the combined multi-folder shape.
// A package-manager change can alter the invocation of the same check.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct ProjectCheck {
    project: Option<String>,
    folder: Option<String>,
    kind: String,
}

fn project_checks(report: &Value) -> impl Iterator<Item = (ProjectCheck, bool)> + '_ {
    report["outcomes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let check = ProjectCheck {
                project: report["projectId"].as_str().map(str::to_owned),
                folder: item["workspaceRoot"]
                    .as_str()
                    .or_else(|| report["workspaceRoot"].as_str())
                    .map(str::to_owned),
                kind: item["kind"].as_str()?.to_owned(),
            };
            let ok = item["exitCode"] == 0
                && item["passed"] != false
                && item["cancelled"] != true
                && item["timedOut"] != true;
            Some((check, ok))
        })
}

#[derive(Default)]
pub(super) struct CommandCheck {
    pending: Option<PendingCommand>,
    coverage: coverage::Coverage,
    // The reporting list of dirty files includes already verified changes.
    // Track only whether *this* cycle has a non-documentation change.
    code_dirty: bool,
    skipped_code: bool,
    failed: std::collections::BTreeSet<ProjectCheck>,
}

struct PendingCommand {
    id: String,
    poll: &'static str,
}

enum Observation {
    Waiting,
    Finished(bool),
    Cancelled,
    Other,
}

impl CommandCheck {
    pub(super) fn for_folders(folders: Option<&worldbase_tools::FolderWorkspace>) -> Self {
        Self {
            coverage: coverage::Coverage::new(folders),
            ..Self::default()
        }
    }

    pub(super) fn active(&self) -> bool {
        self.pending.is_some()
            || self.skipped_code
            || !self.failed.is_empty()
            || self.coverage.missing() > 0
    }

    pub(super) fn discard_poll(&mut self) {
        // A user correction invalidates an in-flight command ID, not the
        // unverified edits or a known failure in the same workspace.
        self.pending = None;
    }

    pub(super) fn nudge(&self, state: &CodingState, diagnosis: Option<&DiagnosisReport>) -> String {
        match &self.pending {
            Some(PendingCommand { id, poll }) => format!(
                "{}\n验证仍在后台运行。请用 {poll} 查询已有命令 {id} 的最终退出状态。不要重复启动。如果无法查询，请报告 partial 或 blocked。",
                super::CODING_VERIFICATION_GATE_PREFIX,
            ),
            None => {
                let mut note = coding_verification_nudge(state, diagnosis);
                if !self.failed.is_empty() {
                    note.push_str("\n上次项目验证有检查失败。其他命令成功不代表这些检查已通过。请在原项目重新运行 coding_verify 并覆盖失败项，无法验证时说明限制。");
                } else if self.skipped_code {
                    note.push_str("\n上次选择没有运行任何代码检查，仍有源码改动未验证。请在原项目省略 changed_files 和 files，让 coding_verify 使用实际改动范围。");
                }
                if self.coverage.missing() > 0 {
                    note.push_str(&format!("\n还有 {} 个已修改的工作区缺少验证。请省略文件列表运行 coding_verify，或在各目录分别验证。", self.coverage.missing()));
                }
                note
            }
        }
    }

    pub(super) fn apply(
        &mut self,
        state: &mut CodingState,
        name: &str,
        input: &Value,
        execution: &RunToolExecution,
        signatures: &mut Vec<String>,
        native: bool,
    ) -> Option<CodingToolOutcome> {
        let event = self.observe(name, input, execution, native);
        if !execution.is_error && !execution.permission_denied && is_coding_mutation_tool(name) {
            let files = super::coding_mutation_targets(name, input);
            self.coverage.edit(name, input, &files);
            self.code_dirty |= files
                .iter()
                .any(|file| !worldbase_coding::verification::documentation_only(file));
        }
        if name == "coding_verify" && !execution.is_error {
            if let Ok(result) = serde_json::from_str::<Value>(&execution.content) {
                let selected =
                    result["selection"]["commands"].is_array() || result["workspaces"].is_array();
                let ran = result["outcomes"].as_array().is_some_and(|o| !o.is_empty());
                // A no-command pass is a legitimate outcome for documents.
                // It does not verify changes to code made earlier in the turn.
                if selected && result["passed"] == true && !ran && self.code_dirty {
                    self.skipped_code = true;
                    return None;
                }
                if selected && result["passed"] == false {
                    if !execution.permission_denied && result["workspaces"].is_array() {
                        self.coverage.managed(&result);
                    }
                    // An unsupported project (no outcomes) can still use
                    // manual verification. Remember actual failed checks.
                    self.failed.extend(
                        project_checks(&result).filter_map(|(key, ok)| (!ok).then_some(key)),
                    );
                } else if result["passed"] == true
                    && !execution.permission_denied
                    && super::coding_verification_passed(false, &execution.content)
                    && worldbase_coding::verification_evidence_from_value(&result)
                        .is_ok_and(|e| e.succeeded())
                {
                    self.coverage.managed(&result);
                    for (key, ok) in project_checks(&result) {
                        if ok {
                            self.failed.remove(&key);
                        }
                    }
                    if !self.failed.is_empty() || self.coverage.missing() > 0 {
                        state.record_partial_verification();
                        return None;
                    }
                }
            }
        }
        if self.coverage.missing() > 0
            && (matches!(&event, Observation::Finished(true))
                || (matches!(&event, Observation::Other)
                    && name != "coding_verify"
                    && is_coding_verification_tool(name, input)
                    && super::coding_verification_passed(execution.is_error, &execution.content)))
        {
            if native && execution.name == name && !execution.permission_denied {
                self.coverage.command(&execution.content);
            }
            if self.coverage.missing() > 0 {
                state.record_partial_verification();
                return None;
            }
        }
        let outcome = match event {
            Observation::Waiting => {
                state.continue_after_verification();
                state.begin_verification();
                return None;
            }
            Observation::Other
                if !self.failed.is_empty()
                    && name != "coding_verify"
                    && is_coding_verification_tool(name, input)
                    && super::coding_verification_passed(
                        execution.is_error,
                        &execution.content,
                    ) =>
            {
                return None
            }
            Observation::Other => {
                apply_coding_tool_outcome(state, name, input, execution, signatures)?
            }
            Observation::Finished(true) if !self.failed.is_empty() => return None,
            Observation::Finished(ok) => {
                apply_verification(state, &VerificationEvidence::command_gate(ok), signatures)
            }
            Observation::Cancelled => apply_verification(
                state,
                &VerificationEvidence {
                    cancelled: true,
                    ..VerificationEvidence::command_gate(false)
                },
                signatures,
            ),
        };
        if state.stop_reason == Some(worldbase_coding::CodingStopReason::VerificationPassed)
            && !outcome.notice.is_empty()
        {
            self.code_dirty = false;
            self.skipped_code = false;
            self.failed.clear();
        }
        Some(outcome)
    }

    fn observe(
        &mut self,
        name: &str,
        input: &Value,
        out: &RunToolExecution,
        native: bool,
    ) -> Observation {
        // Only the most recent check can certify the current files. Another
        // shell command might also have written files, even if it failed.
        if is_coding_mutation_tool(name)
            || matches!(name, "coding_verify" | "rebuild_project")
            || matches!(
                name,
                "run_shell_command"
                    | "open_workspace_tab"
                    | "create_project"
                    | "run_project_command"
                    | "run_workspace_command"
                    | "execute_command"
                    | "local_run_command"
            )
        {
            self.pending = None;
        }
        if !native || out.name != name || out.permission_denied {
            return Observation::Other;
        }
        if matches!(name, "run_shell_command" | "run_workspace_command")
            && !out.is_error
            && is_coding_verification_tool(name, input)
        {
            let Ok(start) = serde_json::from_str::<Value>(&out.content) else {
                return Observation::Other;
            };
            let Some(id) = start["command_id"].as_str() else {
                return Observation::Other;
            };
            if start["status"] == "running"
                && start["background"] == true
                && id.starts_with("command-")
                && (9..=96).contains(&id.len())
                && id
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
            {
                self.pending = Some(PendingCommand {
                    id: id.to_string(),
                    poll: if name == "run_workspace_command" {
                        "get_workspace_command_status"
                    } else {
                        "get_command_status"
                    },
                });
                return Observation::Waiting;
            }
        }
        let Some(pending) = self.pending.as_ref() else {
            return Observation::Other;
        };
        if !matches!(name, "get_command_status" | "get_workspace_command_status")
            || Some(pending.id.as_str()) != input["command_id"].as_str()
        {
            return Observation::Other;
        }
        let Ok(end) = serde_json::from_str::<Value>(&out.content) else {
            return Observation::Other;
        };
        if Some(pending.id.as_str()) != end["command_id"].as_str() || end["background"] != false {
            return Observation::Other;
        }
        // timedOut records only the foreground wait on this native path.
        // The final record must have the original ID, terminal status and
        // a real process exit code. Never apply this rule to coding_verify.
        let result = match end["status"].as_str() {
            Some("cancelled") => Observation::Cancelled,
            Some("failed") => Observation::Finished(false),
            Some("completed") if end["exitCode"].is_i64() => {
                let passed = !out.is_error
                    && end["exitCode"] == 0
                    && end["cancelled"] != true
                    && end["success"] != false
                    && end["passed"] != false
                    && matches!(end["reason"].as_str(), Some("completed" | "output_limit"));
                Observation::Finished(passed)
            }
            _ => return Observation::Other,
        };
        self.pending = None;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use worldbase_coding::{CodingPolicy, CodingStopReason};

    #[test]
    fn an_explicitly_failed_project_check_stays_failed_even_at_exit_zero() {
        let receipt = json!({"outcomes":[
            {"kind":"test","exitCode":0,"passed":false},
            {"kind":"test","exitCode":0,"passed":true},
            {"kind":"test","exitCode":0},
            {"kind":"test","exitCode":1,"passed":true}
        ]});
        let results: Vec<_> = project_checks(&receipt).map(|(_, ok)| ok).collect();
        assert_eq!(results, [false, true, true, false]);
    }

    #[test]
    fn candidate_checks_do_not_infer_missing_or_truncated_readbacks() {
        let input = json!({"file_path":"lib/rows.js"});
        let current = json!({
            "success":true, "verified":true, "content_truncated":false,
            "file_path":"lib/rows.js", "before_content":"", "after_content":"const r = Array(5).fill({});"
        });
        let tool = "edit_workspace_file";
        let annotated = review_edit(tool, &input, &current.to_string()).unwrap();
        let mut record: Value = serde_json::from_str(&annotated).unwrap();
        let note = record
            .as_object_mut()
            .unwrap()
            .remove("static_review")
            .unwrap();
        assert!(note.as_str().unwrap().contains("single reference"));
        assert_eq!(record, current);
        for (key, value) in [
            ("file_path", json!("other.js")),
            ("after_content", Value::Null),
            ("verified", Value::Null),
            ("verified", json!(false)),
            ("success", json!(false)),
            ("content_truncated", json!(true)),
            ("static_review", json!("existing")),
        ] {
            let mut invalid = current.clone();
            invalid[key] = value;
            assert!(
                review_edit(tool, &input, &invalid.to_string()).is_none(),
                "{key}"
            );
        }
        assert!(review_edit("patch_project_file", &input, &json!({"success":true,
            "file_path":"lib/rows.js","before_content":"","after_content":"let = ;","content_truncated":false
        }).to_string()).unwrap().contains("parse error"));
        let simple = json!({"path":"note.py","content":"def private_text(: pass"});
        for result in [
            json!({"path":"note.py","bytes_written":3}),
            json!({"path":"renamed.py","bytes_written":23}),
        ] {
            assert!(review_edit("write_file", &simple, &result.to_string()).is_none());
        }
    }

    #[test]
    fn ignore_overridden_duplicated_mismatched_and_failed_calls() {
        use super::super::{ContentBlock, LlmMessage, LlmRole};
        use std::collections::HashSet;
        let tools = worldbase_tools::builtin_tools();
        let source = "def private_text(: pass";
        let call = ContentBlock::ToolUse {
            id: "a".into(),
            name: "write_file".into(),
            input: json!({"path":"x.py","content":source}),
            raw_input: None,
            input_error: None,
        };
        let run = |names: &[&str], ids: &[&str], duplicate: bool, failed: bool| {
            let mut calls = vec![call.clone()];
            if duplicate {
                calls.push(call.clone());
            }
            let results = ids
                .iter()
                .map(|id| ContentBlock::ToolResult {
                    tool_use_id: id.to_string(),
                    is_error: failed,
                    content: json!({"path":"x.py","bytes_written":source.len()}).to_string(),
                })
                .collect();
            let mut messages = [
                LlmMessage {
                    role: LlmRole::Assistant,
                    content: calls,
                },
                LlmMessage {
                    role: LlmRole::User,
                    content: results,
                },
            ];
            let overrides: HashSet<_> = names.iter().map(|key| key.to_string()).collect();
            review_edits(&mut messages, &tools, &overrides);
            let result = json!(messages[1]).to_string();
            assert!(!result.contains("private_text"));
            result.contains("static_review")
        };
        assert!(run(&[], &["a"], false, false));
        assert!(!run(&[], &["b"], false, false));
        assert!(!run(&[], &["a", "a"], false, false));
        assert!(!run(&[], &["a"], true, false));
        assert!(!run(&[], &["a"], false, true));
        assert!(!run(&["write_file"], &["a"], false, false));
    }

    #[test]
    fn coding_reads_only_annotate_the_matching_native_receipt() {
        use super::super::{ContentBlock, LlmMessage, LlmRole};
        use std::collections::HashSet;
        let tools = worldbase_tools::builtin_tools();
        let native = "read_workspace_file";
        let source = "Accept signed integers. Only ASCII digits in the magnitude.";
        let run = |file: &str, overridden: bool, duplicate: bool, error: bool| {
            let read = ContentBlock::ToolUse {
                name: native.into(),
                id: "a".into(),
                input: json!({"file_path":file}),
                raw_input: None,
                input_error: None,
            };
            let receipt = ContentBlock::ToolResult {
                tool_use_id: "a".into(),
                is_error: error,
                content: json!({"file_path":"grammar.md","content":format!("1\t{source}"),
                    "start_line":1,"end_line":1,"total_lines":1,"total_chars":source.len(),
                    "truncated":false,"has_more":false})
                .to_string(),
            };
            let mut msgs = [
                LlmMessage {
                    role: LlmRole::Assistant,
                    content: vec![read],
                },
                LlmMessage {
                    role: LlmRole::User,
                    content: vec![receipt; 1 + usize::from(duplicate)],
                },
            ];
            let overrides = if overridden {
                HashSet::from([native.to_owned()])
            } else {
                HashSet::new()
            };
            review_edits(&mut msgs, &tools, &overrides);
            json!(msgs[1]).to_string().contains("negative literal")
        };
        assert!(run("grammar.md", false, false, false));
        assert!(!run("other.md", false, false, false));
        assert!(!run("grammar.md", true, false, false));
        assert!(!run("grammar.md", false, true, false));
        assert!(!run("grammar.md", false, false, true));
    }

    #[test]
    fn verification_scope_preserves_documents_paths_and_invalid_inputs() {
        use std::collections::BTreeSet;
        use std::path::Path;
        use worldbase_coding::verification::documentation_only;
        let mut docs: BTreeSet<_> = (0..200)
            .map(|i| PathBuf::from(format!("docs/doc-{i}.md")))
            .collect();
        let root = Path::new("/test");
        assert_eq!(verification_files(&docs, root, None).len(), 200);
        docs.insert(PathBuf::from("photos/x.png"));
        let collapsed = verification_files(&docs, root, None);
        assert_eq!(collapsed.len(), 1);
        assert!(documentation_only(Path::new(&collapsed[0])));
        docs.insert(PathBuf::from("requirements.txt"));
        assert!(!documentation_only(Path::new("requirements.txt")));
        assert!(verification_files(&docs, root, None).is_empty());
        // The tool must still reject invalid or out-of-scope selections.
        for path in ["../outside.py", "missing/../file.py"] {
            let mut unsafe_set = docs.clone();
            unsafe_set.insert(path.into());
            let result = verification_files(&unsafe_set, root, None);
            assert!(result.len() > 200 && result.contains(&path.to_string()));
        }
    }

    #[tokio::test]
    async fn verification_scope_runs_changed_projects_and_skips_the_untouched_one() {
        use worldbase_tools::{coding_verify::CodingVerifyTool, FolderWorkspace, Tool};
        if !["node", "npm"].iter().all(|p| {
            std::process::Command::new(p)
                .arg("--version")
                .output()
                .is_ok_and(|out| out.status.success())
        }) {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let primary = base.join("one");
        let nested = primary.join("two");
        let unused = base.join("three");
        for dir in [&primary, &nested, &unused] {
            std::fs::create_dir_all(dir).unwrap();
            let manifest = json!({"name":"example","private":true,
                "scripts":{"test":"node -e \"const fs=require('fs'); fs.writeFileSync('tested', 'ok'); console.log(fs.readFileSync('tested','utf8'))\""}});
            std::fs::write(dir.join("package.json"), manifest.to_string()).unwrap();
        }
        let folders = FolderWorkspace {
            primary: primary.clone(),
            additional: vec![nested.clone(), unused.clone()],
        };
        let store =
            std::sync::Arc::new(worldbase_memory::Store::open(&base.join("db.sqlite")).unwrap());
        let hub = crate::hub::Hub::new_with_plugins_root(base.clone(), store, base.join("plugins"))
            .unwrap();
        let services = hub.services_for_run(Some(folders), None, None);
        let multi = multiple_roots(&services, &json!({}));
        assert!(multi.is_some());
        assert!(multiple_roots(&services, &json!({"project_id":"managed"})).is_none());
        let mut dirty = std::collections::BTreeSet::from([nested.join("src/sub.ts")]);
        assert_eq!(
            verification_files(&dirty, &primary, multi),
            [nested.join("src/sub.ts").to_string_lossy()]
        );
        dirty.extend((0..203).map(|i| PathBuf::from(format!("src/file-{i}.ts"))));
        let paths = verification_files(&dirty, &primary, multi);
        assert_eq!(paths, [primary.to_string_lossy(), nested.to_string_lossy()]);
        let report = CodingVerifyTool
            .execute(json!({"changed_files":paths}), &services)
            .await
            .unwrap();
        assert_eq!(report["passed"], true, "{report}");
        assert_eq!(report["workspaces"].as_array().unwrap().len(), 2);
        assert_eq!(report["outcomes"].as_array().unwrap().len(), 2);
        for folder in [primary, nested] {
            assert!(
                report["outcomes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|outcome| {
                        outcome["workspaceRoot"] == json!(folder)
                            && outcome["passed"] == true
                            && outcome["stdout"]
                                .as_str()
                                .unwrap()
                                .lines()
                                .any(|line| line.trim() == "ok")
                    }),
                "{report}"
            );
            assert!(!folder.join("tested").exists());
        }
        assert!(!report["outcomes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["workspaceRoot"] == json!(unused)));
        assert!(!unused.join("tested").exists());
    }

    #[tokio::test]
    async fn verify_each_edited_folder_even_when_the_first_selection_is_green() {
        use worldbase_tools::{coding_verify::CodingVerifyTool, FolderWorkspace, Tool};
        if !["node", "npm"].iter().all(|program| {
            std::process::Command::new(program)
                .arg("--version")
                .output()
                .is_ok_and(|out| out.status.success())
        }) {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let api = base.join("api");
        let ui = base.join("ui");
        for dir in [&api, &ui] {
            std::fs::create_dir_all(dir).unwrap();
            let manifest =
                json!({"name":"test","private":true,"scripts":{"test":"node --check app.js"}});
            std::fs::write(dir.join("package.json"), manifest.to_string()).unwrap();
            std::fs::write(dir.join("app.js"), "const ready = true;").unwrap();
        }
        let folders = FolderWorkspace {
            primary: api.clone(),
            additional: vec![ui.clone()],
        };
        let store =
            std::sync::Arc::new(worldbase_memory::Store::open(&base.join("db.sqlite")).unwrap());
        let hub = crate::hub::Hub::new_with_plugins_root(base.clone(), store, base.join("plugins"))
            .unwrap();
        let services = hub.services_for_run(Some(folders), None, None);
        let mut state = CodingState::new(CodingPolicy {
            enabled: true,
            ..Default::default()
        });
        state.begin();
        let mut check = CommandCheck::for_folders(multiple_roots(&services, &json!({})));
        for path in [PathBuf::from("app.js"), ui.join("app.js")] {
            check.apply(
                &mut state,
                "write_workspace_file",
                &json!({"file_path":path}),
                &operation("write_workspace_file", json!({})),
                &mut vec![],
                true,
            );
        }
        assert!(!state.can_finish());
        for (index, path) in [api.join("app.js"), ui.join("app.js")]
            .into_iter()
            .enumerate()
        {
            let input = json!({"files":[path]});
            let report = CodingVerifyTool
                .execute(input.clone(), &services)
                .await
                .unwrap();
            assert_eq!(report["passed"], true, "{report}");
            assert_eq!(report["outcomes"].as_array().unwrap().len(), 1);
            check.apply(
                &mut state,
                "coding_verify",
                &input,
                &operation("coding_verify", report),
                &mut vec![],
                true,
            );
            assert_eq!(
                state.can_finish(),
                index == 1,
                "Only the tested repository is green"
            );
            assert_eq!(state.verification_attempts, index as u32 + 1);
            assert_eq!(state.repair_round, 0);
        }
        assert!(!check.active());
        // Retest a later edit. A full check of the primary project alone,
        // even with no file filter, cannot cover the secondary project.
        check.apply(
            &mut state,
            "edit_workspace_file",
            &json!({"file_path":ui.join("app.js")}),
            &operation("edit_workspace_file", json!({})),
            &mut vec![],
            true,
        );
        let primary = CodingVerifyTool
            .execute(json!({"changed_files":[]}), &services)
            .await
            .unwrap();
        assert_eq!(primary["workspaceRoot"], json!(api));
        check.apply(
            &mut state,
            "coding_verify",
            &json!({"changed_files":[]}),
            &operation("coding_verify", primary),
            &mut vec![],
            true,
        );
        assert!(check.active() && !state.can_finish());
        assert_eq!(check.coverage.missing(), 1);
        // A matching manual workspace check is also valid evidence.
        let request = json!({"cwd":ui,"command":"node --check app.js"});
        let manual = worldbase_tools::WorkspaceCommandTool
            .execute(request.clone(), &services)
            .await
            .unwrap();
        assert_eq!(manual["workspace_root"], json!(ui));
        check.apply(
            &mut state,
            "run_workspace_command",
            &request,
            &operation("run_workspace_command", manual),
            &mut vec![],
            true,
        );
        assert!(state.can_finish() && !check.active());
        assert_eq!(state.verification_attempts, 4);
        assert_eq!(state.repair_round, 0);

        // Two projects in one check. After fixing the one failing file
        // only that project should require another run.
        std::fs::write(ui.join("app.js"), "const broken = ;").unwrap();
        let changed = [api.join("app.js"), ui.join("app.js")];
        let edit = |check: &mut CommandCheck, state: &mut CodingState, path: &std::path::Path| {
            check.apply(
                state,
                "edit_workspace_file",
                &json!({"file_path":path}),
                &operation("edit_workspace_file", json!({})),
                &mut vec![],
                true,
            );
        };
        for path in &changed {
            edit(&mut check, &mut state, path);
        }
        let both = json!({"changed_files":changed});
        let partial = CodingVerifyTool
            .execute(both.clone(), &services)
            .await
            .unwrap();
        assert_eq!(partial["passed"], false);
        check.apply(
            &mut state,
            "coding_verify",
            &both,
            &operation("coding_verify", partial),
            &mut vec![],
            true,
        );
        assert_eq!(check.coverage.missing(), 1);
        assert_eq!(check.failed.len(), 1);
        assert!(!state.can_finish());
        std::fs::write(&changed[1], "const fixed = 1;").unwrap();
        edit(&mut check, &mut state, &changed[1]);
        let retry = json!({"files":[changed[1]]});
        let fixed = CodingVerifyTool
            .execute(retry.clone(), &services)
            .await
            .unwrap();
        assert_eq!(fixed["passed"], true);
        check.apply(
            &mut state,
            "coding_verify",
            &retry,
            &operation("coding_verify", fixed),
            &mut vec![],
            true,
        );
        assert!(state.can_finish() && !check.active());
        assert_eq!(state.verification_attempts, 6);
        assert_eq!(state.repair_round, 1);
    }

    #[test]
    fn workspace_runner_waits_for_its_native_status_before_certifying_an_edit() {
        let mut state = dirty();
        let mut check = CommandCheck::default();
        let call = "run_workspace_command";
        let status = "get_workspace_command_status";
        let mut waiting = start();
        waiting.name = call.into();
        check.apply(
            &mut state,
            call,
            &json!({"command":"cargo test"}),
            &waiting,
            &mut vec![],
            true,
        );
        assert!(check.active() && !state.can_finish());
        assert!(check.nudge(&state, None).contains(status));
        assert_eq!(state.repair_round, 0);
        check.apply(
            &mut state,
            status,
            &json!({"command_id":ID}),
            &operation(status, ended()),
            &mut vec![],
            true,
        );
        assert!(state.can_finish() && !check.active());
        assert_eq!(state.verification_attempts, 1);
    }

    #[test]
    fn partial_managed_checks_cannot_turn_unverified_code_green() {
        let mut state = CodingState::new(CodingPolicy {
            enabled: true,
            ..Default::default()
        });
        state.begin();
        let mut check = CommandCheck::default();
        let mut signatures = vec![];
        let mut step = |state: &mut CodingState, name: &str, input: Value, output: Value| {
            check.apply(
                state,
                name,
                &input,
                &operation(name, output),
                &mut signatures,
                true,
            )
        };
        let empty = json!({
            "passed":true,"selection":{"changedFiles":1,"commands":[]},
            "profile":{"projectKind":"frontendNode","commands":[]},"outcomes":[]});
        let failed = json!({
            "passed":false,"selection":{"changedFiles":2,"commands":["test"]},
            "profile":{"projectKind":"frontendNode","commands":[
                {"kind":"test","program":"npm","args":["test"],"required":true,"description":"test"}
            ]},
            "outcomes":[{"kind":"test","program":"npm","args":["test"],"exitCode":1}]
        });
        let mut passed = failed.clone();
        passed["passed"] = json!(true);
        passed["outcomes"][0]["exitCode"] = json!(0);
        step(
            &mut state,
            "write_file",
            json!({"path":"readme.md"}),
            json!({}),
        );
        step(&mut state, "coding_verify", json!({}), empty.clone());
        assert!(state.can_finish());
        step(
            &mut state,
            "write_file",
            json!({"path":"src/math.ts"}),
            json!({}),
        );
        step(
            &mut state,
            "coding_verify",
            json!({"files":["readme.md"]}),
            empty,
        );
        assert!(
            !state.can_finish(),
            "a documentation-only selection missed the code"
        );
        assert_eq!(state.repair_round, 0);
        step(&mut state, "coding_verify", json!({}), failed);
        assert!(!state.can_finish());
        let round = state.repair_round;
        step(
            &mut state,
            "run_shell_command",
            json!({"command":"node --check src/helper.js"}),
            json!({"status":"completed","exitCode":0}),
        );
        assert!(
            !state.can_finish(),
            "a supplemental syntax check cannot clear a failed project test"
        );
        assert_eq!(state.repair_round, round);
        let mut unrelated = passed.clone();
        unrelated["selection"]["commands"] = json!(["lint"]);
        unrelated["profile"]["commands"][0]["kind"] = json!("lint");
        unrelated["outcomes"][0]["kind"] = json!("lint");
        step(&mut state, "coding_verify", json!({}), unrelated);
        assert!(!state.can_finish(), "lint did not rerun the failed test");
        let mut other = passed.clone();
        other["workspaceRoot"] = json!("/other");
        step(&mut state, "coding_verify", json!({}), other);
        assert!(!state.can_finish(), "same test in a different project");
        assert_eq!(state.repair_round, round);
        step(
            &mut state,
            "write_file",
            json!({"path":"src/math.ts"}),
            json!({}),
        );
        step(&mut state, "coding_verify", json!({}), passed);
        assert!(state.can_finish());
        assert!(!check.active());
    }

    fn operation(name: &str, content: Value) -> RunToolExecution {
        RunToolExecution {
            name: name.into(),
            call_id: "test".into(),
            content: content.to_string(),
            is_error: false,
            original_fingerprint: None,
            permission_denied: false,
            images: vec![],
        }
    }

    const RUN: &str = "run_shell_command";
    const STATUS: &str = "get_command_status";
    const ID: &str = "command-123";

    fn start() -> RunToolExecution {
        operation(
            RUN,
            json!({"command_id": ID, "status":"running", "background":true, "timedOut":true}),
        )
    }

    fn ended() -> Value {
        json!({"command_id":ID,"status":"completed","exitCode":0,"reason":"completed","background":false,"timedOut":true})
    }

    fn dirty() -> CodingState {
        let mut state = CodingState::new(CodingPolicy::default());
        state.begin();
        state.record_mutation(["check.sh".into()]);
        state
    }

    fn track() -> (CommandCheck, CodingState) {
        let mut check = CommandCheck::default();
        let mut state = dirty();
        let data = json!({"command":"cargo test"});
        assert!(check
            .apply(&mut state, RUN, &data, &start(), &mut vec![], true)
            .is_none());
        assert!(check.active() && !state.can_finish());
        assert_eq!(state.repair_round, 0);
        assert_eq!(state.verification_attempts, 0);
        assert!(check.nudge(&state, None).contains(ID));
        (check, state)
    }

    #[test]
    fn only_the_linked_native_poll_can_complete_the_current_check_once() {
        let (mut check, mut state) = track();
        let query = json!({"command_id":ID});
        let other = json!({"command_id":"command-different"});
        let mut foreign = ended();
        foreign["command_id"] = other["command_id"].clone();
        for (input, result, native) in [
            (&other, ended(), true),
            (&query, foreign, true),
            (&query, ended(), false),
            (
                &query,
                json!({"command_id":ID,"status":"running","background":true}),
                true,
            ),
            (
                &query,
                json!({"command_id":ID,"status":"completed","background":false}),
                true,
            ),
        ] {
            assert!(check
                .apply(
                    &mut state,
                    STATUS,
                    input,
                    &operation(STATUS, result),
                    &mut vec![],
                    native
                )
                .is_none());
            assert!(check.active() && !state.can_finish());
        }
        let complete = operation(STATUS, ended());
        for expected in [true, false] {
            let result = check.apply(&mut state, STATUS, &query, &complete, &mut vec![], true);
            assert_eq!(result.is_some(), expected);
            assert!(!check.active() && state.can_finish());
            assert_eq!(state.verification_attempts, 1);
        }
    }

    #[test]
    fn intervening_edits_and_commands_invalidate_the_background_result() {
        for action in [
            "write_workspace_file",
            "coding_apply",
            RUN,
            "open_workspace_tab",
        ] {
            let (mut check, mut state) = track();
            let update = operation(action, json!({"success":true}));
            check.apply(&mut state, action, &json!({}), &update, &mut vec![], true);
            let query = json!({"command_id":ID});
            check.apply(
                &mut state,
                STATUS,
                &query,
                &operation(STATUS, ended()),
                &mut vec![],
                true,
            );
            assert!(!check.active() && !state.can_finish());
            assert_eq!(state.verification_attempts, 0);
        }
    }

    #[test]
    fn failed_or_cancelled_checks_cannot_be_completed_by_a_later_poll() {
        for status in ["failed", "cancelled", "completed"] {
            let (mut check, mut state) = track();
            let query = json!({"command_id":ID});
            let mut failure = ended();
            failure["status"] = json!(status);
            failure["exitCode"] = json!(1);
            for row in [failure, ended()] {
                check.apply(
                    &mut state,
                    STATUS,
                    &query,
                    &operation(STATUS, row),
                    &mut vec![],
                    true,
                );
                assert!(!state.can_finish() && !check.active());
                assert_eq!(state.verification_attempts, 1);
            }
            if status == "cancelled" {
                assert_eq!(state.stop_reason, Some(CodingStopReason::Cancelled));
            } else {
                assert_eq!(state.repair_round, 1);
            }
        }
    }

    #[tokio::test]
    async fn multi_folder_checks_use_the_complete_receipt_before_publishing() {
        let skip = "?   \texample.org/empty\t[no test files]\n".repeat(45);
        for ran in [true, false] {
            let mut outcomes = Vec::new();
            let mut folders = Vec::new();
            for i in 0..12 {
                let active = if ran || i != 7 {
                    "ok  \texample.org/api\t0.013s\n"
                } else {
                    ""
                };
                let folder = format!("repo-{i}");
                let passed = !active.is_empty();
                folders.push(json!({"workspaceRoot":folder,"passed":passed}));
                outcomes.push(json!({"kind":"test","program":"go","args":["test","./..."],
                    "required":true,"passed":passed,"workspaceRoot":folder,"exitCode":0,
                    "stdout":format!("{skip}{active}{skip}")}));
            }
            let mut call = operation(
                "coding_verify",
                json!({"passed":ran,"outcomes":outcomes,
                "workspaces":folders,"diagnostics":[]}),
            );
            assert!(call.content.len() > TOOL_RESULT_INLINE_THRESHOLD_CHARS);
            let mut state = dirty();
            apply_coding_tool_outcome(&mut state, "coding_verify", &json!({}), &call, &mut vec![]);
            assert_eq!(state.can_finish(), ran);
            call.bound_verification(None).await;
            assert!(call.content.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
            let shown: Value = serde_json::from_str(&call.content).unwrap();
            assert_eq!(shown["outputTruncated"], true);
            assert_eq!(shown["outcomes"].as_array().unwrap().len(), 12);
            assert_eq!(shown["outcomes"][7]["passed"], ran);
            assert_eq!(shown["passed"], ran);
            assert_eq!(state.can_finish(), ran);
        }
    }

    #[tokio::test]
    async fn failed_or_unused_verification_calls_still_have_a_bounded_message() {
        for error in [false, true] {
            let mut call = operation("coding_verify", json!({"unparseable":"消息".repeat(25000)}));
            call.is_error = error;
            call.bound_verification(None).await;
            assert!(call.content.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
            assert_eq!(call.is_error, error);
        }
        let mut other = operation("another_tool", json!({"data":"x".repeat(40000)}));
        let before = other.content.clone();
        other.bound_verification(None).await;
        assert_eq!(other.content, before);
    }

    #[tokio::test]
    async fn large_managed_checks_keep_typed_evidence_and_original_logs() {
        let dir = tempfile::tempdir().unwrap();
        for ok in [true, false] {
            let code = if ok { 0 } else { 7 };
            let command = json!({"kind":"test","program":"cargo","args":["test"],"required":true});
            let result = json!({
                "profile":{"commands":[command]},
                "passed":ok,
                "outcomes":[{"kind":"test","program":"cargo","args":["test"],"exitCode":code,
                    "stderr":format!("start{}end", "界\n\"".repeat(120000))}],
                "diagnostics":vec![json!({"severity":"warning","message":"x".repeat(3000)});80]
            });
            let (text, error, _, _) = super::super::process_tool_result(
                Ok(result.clone()),
                "coding_verify",
                "long",
                Some(dir.path()),
            )
            .await;
            assert!(!error && text.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(parsed["profile"], result["profile"]);
            assert_eq!(parsed["outcomes"][0]["exitCode"], code);
            let stderr = parsed["outcomes"][0]["stderr"].as_str().unwrap();
            assert!(stderr.starts_with("start") && stderr.ends_with("end"));
            assert_eq!(stderr.matches("[TRUNCATED]").count(), 1);
            let path = parsed["resultFile"].as_str().unwrap();
            let original: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(original, result);
            let mut state = dirty();
            let verify = operation("coding_verify", parsed);
            apply_coding_tool_outcome(
                &mut state,
                "coding_verify",
                &json!({}),
                &verify,
                &mut vec![],
            );
            assert_eq!(state.can_finish(), ok);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_native_status_completes_a_check_after_the_foreground_wait() {
        use worldbase_tools::{GetCommandStatusTool, Tool, WorkspaceShellCommandTool};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let store =
            std::sync::Arc::new(worldbase_memory::Store::open(&root.join("db.sqlite")).unwrap());
        let hub = crate::hub::Hub::new_with_plugins_root(root.clone(), store, root.join("plugins"))
            .unwrap();
        let services = hub.services_for_run(Some(root.clone().into()), None, None);
        std::fs::write(root.join("check.sh"), "echo ok\n").unwrap();
        let input = json!({"command":"bash -n check.sh && sleep 7", "timeout_seconds":5});
        let initial = WorkspaceShellCommandTool
            .execute(input.clone(), &services)
            .await
            .unwrap();
        let query = json!({"command_id":initial["command_id"]});
        let mut state = dirty();
        let mut check = CommandCheck::default();
        check.apply(
            &mut state,
            RUN,
            &input,
            &operation(RUN, initial),
            &mut vec![],
            true,
        );
        assert!(check.active() && !state.can_finish());
        for _ in 0..75 {
            let result = GetCommandStatusTool
                .execute(query.clone(), &services)
                .await
                .unwrap();
            check.apply(
                &mut state,
                STATUS,
                &query,
                &operation(STATUS, result),
                &mut vec![],
                true,
            );
            if !check.active() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert!(state.can_finish());
        assert_eq!(state.verification_attempts, 1);
        assert_eq!(state.repair_round, 0);
    }
}
