//! A verified save is a useful place to remind the model of the closing
//! protocol. It is never, by itself, a declaration of task completion.
mod confirmation;
mod deliveries;
mod imports;
mod scope;
use super::{
    output_review::Review, ContentBlock, LlmMessage, LlmRole, RunToolExecution,
    TOOL_RESULT_INLINE_THRESHOLD_CHARS,
};
pub(super) use deliveries::Missing;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use worldbase_providers::OpenAiMessagePhase;
use worldbase_tools::{Tool, ToolServices};

pub(super) const SAVE_DENIED: &str = "文件保存未获授权，已停止该操作。";
pub(super) const NEXT_STEP: &str = "Verify requirements against after_content without rereading unless stale. Fix errors. If complete, call finish_task now with outcome and limits.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SaveFailure {
    Denied,
    NeedsReview,
}

/// Evidence is local to this turn. A successful delivery to one destination
/// does not resolve the other outstanding files. Only keep fingerprints of
/// requested contents, never another copy of a file or a user prompt.
#[derive(Default)]
pub(super) struct SaveReview {
    pub failure: Option<SaveFailure>,
    pub confirmation: confirmation::Confirmation,
    pub imports: imports::Modules,
    pub exports: Option<super::source_reuse::Exports>,
    pub rules: super::source_reuse::Rules,
    output: Option<scope::Output>,
    deliveries: Option<deliveries::Deliveries>,
    pending: HashMap<PathBuf, Option<ExpectedWrite>>,
    unnamed: bool,
}

struct ExpectedWrite {
    path: String,
    digest: [u8; 32],
}

impl ExpectedWrite {
    fn new(services: &ToolServices, args: &Value) -> Option<Self> {
        let path = args["file_path"].as_str()?.trim_start_matches("./");
        if path.len() > 192 {
            return None;
        }
        let digest = super::source_reuse::identity(services, path, args["content"].as_str()?)?;
        Some(Self {
            path: path.to_owned(),
            digest,
        })
    }

    fn matches(&self, services: &ToolServices, content: &str) -> bool {
        super::source_reuse::identity(services, &self.path, content) == Some(self.digest)
    }
}

// Compare the requested locations, without resolving links, opening files or
// using any paths claimed in tool output. Mirror the native writer's root.
fn destination(services: &ToolServices, name: &str, args: &Value) -> Option<PathBuf> {
    let key = if name == "doc_write" {
        "path"
    } else {
        "file_path"
    };
    let raw = args[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)?;
    match name {
        "doc_write" => Some(services.workspace_path(raw)),
        "local_write_file" if Path::new(raw).is_absolute() => Some(PathBuf::from(raw)),
        "local_write_file" => Some(std::env::current_dir().ok()?.join(raw)),
        "write_workspace_file"
        | "edit_workspace_file"
        | "patch_workspace_file"
        | "read_workspace_file" => {
            let path = raw.trim();
            if Path::new(path).is_absolute() {
                Some(PathBuf::from(path))
            } else {
                Some(
                    services
                        .folder_workspace_root()
                        .join(path.replace('\\', "/")),
                )
            }
        }
        _ => None,
    }
}

fn save_tool(name: &str) -> bool {
    matches!(
        name,
        "write_workspace_file"
            | "edit_workspace_file"
            | "patch_workspace_file"
            | "doc_write"
            | "local_write_file"
    )
}

fn native(name: &str, tools: &[Arc<dyn Tool>], overrides: &HashSet<String>) -> bool {
    !overrides.contains(name)
        && tools
            .iter()
            .find(|t| t.name() == name)
            .is_some_and(|t| t.electron_native())
}

pub(super) fn check_proposal(
    contract: &mut super::json_contract::Contract,
    request: &str,
    calls: &[(String, String, Value)],
    tools: &[Arc<dyn Tool>],
    overrides: &HashSet<String>,
) -> Option<(String, String)> {
    let [(id, name, args)] = calls else {
        return None;
    };
    if name != "write_workspace_file"
        || !native(name, tools, overrides)
        || !confirmation::named_input(request, args)
    {
        return None;
    }
    let feedback = contract.before_write(request, args)?;
    Some((id.clone(), feedback.to_owned()))
}

impl SaveReview {
    pub fn requested(services: &ToolServices, request: &str) -> Self {
        let folder = services
            .folder_workspace
            .as_ref()
            .filter(|w| w.additional.is_empty());
        let deliveries =
            folder.and_then(|w| deliveries::Deliveries::requested(request, &w.primary));
        let output =
            folder.and_then(|w| scope::Output::requested(request, &w.primary, deliveries.as_ref()));
        let exports = deliveries
            .as_ref()
            .and_then(deliveries::Deliveries::exclusive_paths)
            .and_then(|paths| super::source_reuse::Exports::requested(request, paths));
        Self {
            output,
            deliveries,
            exports,
            rules: super::source_reuse::Rules::requested(request),
            ..Self::default()
        }
    }

    pub fn missing_deliveries(
        &mut self,
        services: &ToolServices,
        tools: &[Arc<dyn Tool>],
        overrides: &HashSet<String>,
    ) -> Option<Missing> {
        let deliveries = self.deliveries.as_mut()?;
        let office = native("local_write_file", tools, overrides)
            || (services.workspace == services.folder_workspace_root()
                && native("doc_write", tools, overrides));
        if self.failure.is_some()
            || !deliveries.supported(native("write_workspace_file", tools, overrides), office)
        {
            return None;
        }
        deliveries.missing()
    }

    pub fn outstanding(&self) -> Option<String> {
        self.deliveries.as_ref()?.outstanding()
    }

    // Withhold only the offending proposals. Preserve sibling operations,
    // the native permission gate, and one receipt per original call.
    pub fn protect_inputs(
        &mut self,
        services: &ToolServices,
        calls: &[(String, String, Value)],
        tools: &[Arc<dyn Tool>],
        overrides: &HashSet<String>,
        errors: &mut HashMap<String, String>,
    ) {
        let Some(output) = &mut self.output else {
            return;
        };
        output.declined.clear();
        for (id, name, args) in calls {
            if !matches!(
                name.as_str(),
                "write_workspace_file" | "edit_workspace_file" | "patch_workspace_file"
            ) || !native(name, tools, overrides)
                || !destination(services, name, args).is_some_and(|p| output.protected.contains(&p))
            {
                continue;
            }
            errors.entry(id.clone()).or_insert_with(||
                "Not saved. This file was read as input. Leave the input unchanged and verify or write only the requested outputs.".into()
            );
            output.declined.insert(id.clone());
            // A closed list already tracks every missing destination and
            // supports verification of an existing correct copy. Keep the
            // fallback for an unlisted single export, never the input.
            if let [target] = output.targets.as_slice() {
                if !output.sole_delivered {
                    self.pending.entry(target.clone()).or_default();
                }
            }
        }
    }

    pub fn observe(
        &mut self,
        services: &ToolServices,
        calls: &[(String, String, Value)],
        executions: &[RunToolExecution],
        tools: &[Arc<dyn Tool>],
        overrides: &HashSet<String>,
        request: &str,
    ) {
        match failed_save(executions, tools, overrides) {
            Some(SaveFailure::Denied) => self.failure = Some(SaveFailure::Denied),
            None if self.failure.is_none()
                && self.output.is_none()
                && self.deliveries.is_none()
                && !executions.iter().any(|e| e.name == "read_workspace_file") =>
            {
                return
            }
            _ => {}
        }
        // An unrelated write, command or follow-up read cannot revoke a
        // denial. The next actual user correction starts a fresh review.
        if self.failure == Some(SaveFailure::Denied) {
            return;
        }
        for out in executions {
            let name = out.name.as_str();
            let native_file = (save_tool(name) || name == "read_workspace_file")
                && native(name, tools, overrides);
            // Only track a workspace-only interaction. An external action
            // has its own outcome, even when interrupted or rejected. Never
            // suggest switching routes after a permission denial.
            if self.deliveries.is_some() {
                let workspace_write = native_file
                    && save_tool(name)
                    && (name != "doc_write"
                        || services.workspace == services.folder_workspace_root());
                if out.permission_denied
                    || (!workspace_write && !super::concurrency_safe_tool(name))
                {
                    self.deliveries = None;
                }
            }
            if !native_file {
                continue;
            }
            let mut matching = calls
                .iter()
                .filter(|(id, n, _)| id == &out.call_id && n == name);
            let args = matching
                .next()
                .filter(|_| matching.next().is_none())
                .map(|(_, _, a)| a);
            let target = args.and_then(|args| destination(services, name, args));
            // A local writer may target a different volume. Its results
            // cannot attest to delivery within the selected workspace.
            if name == "local_write_file"
                && target
                    .as_ref()
                    .is_none_or(|p| !p.starts_with(services.folder_workspace_root()))
            {
                self.deliveries = None;
            }
            if let (Some(deliveries), Some(path)) = (&mut self.deliveries, &target) {
                deliveries.observe(
                    path,
                    name == "read_workspace_file",
                    out.is_error,
                    &out.content,
                );
            }
            if let Some(output) = &mut self.output {
                if out.is_error && output.declined.remove(&out.call_id) {
                    // The blocked source was never owed as a delivery.
                    continue;
                }
                if let Some(path) = &target {
                    if name == "read_workspace_file"
                        && !out.is_error
                        && !output.targets.contains(path)
                        && output.protected.len() < 64
                        && args.is_some_and(|a| {
                            confirmation::named_source(
                                request,
                                services.folder_workspace_root(),
                                path,
                                a,
                            )
                        })
                    {
                        output.protected.insert(path.clone());
                    } else if save_tool(name)
                        && output.targets.len() == 1
                        && path == &output.targets[0]
                    {
                        output.sole_delivered = !out.is_error;
                    }
                }
            }
            if name == "read_workspace_file" {
                if !out.is_error {
                    if let Some(file) = args.and_then(|a| a["file_path"].as_str()) {
                        self.rules.read(services, file, &out.content);
                    }
                }
                if let Some(path) = &target {
                    self.confirmation.read(
                        path.clone(),
                        out.is_error && args.is_some_and(|a| confirmation::named_input(request, a)),
                        out.is_error,
                    );
                }
            }
            if out.is_error {
                if !save_tool(name) {
                    continue;
                }
                if let Some(path) = target {
                    let expected = if name == "write_workspace_file" {
                        args.and_then(|a| ExpectedWrite::new(services, a))
                    } else {
                        None
                    };
                    self.pending.insert(path, expected);
                } else {
                    self.unnamed = true;
                }
                continue;
            }
            let Some(path) = target else { continue };
            if name == "read_workspace_file" {
                let Some(Some(expected)) = self.pending.get(&path) else {
                    continue;
                };
                if super::source_reuse::read_text(&expected.path, &out.content)
                    .is_some_and(|text| expected.matches(services, &text))
                {
                    self.pending.remove(&path);
                }
                continue;
            }
            self.unnamed = false;
            if self.pending.remove(&path).is_some() {
                continue;
            }
            // A single full write can use a user-specified fallback. Require
            // the exact bytes in a verified native receipt. Never let one
            // replacement satisfy multiple outstanding destinations.
            if name == "write_workspace_file"
                && self.pending.len() == 1
                && executions.len() == 1
                && args.is_some_and(|a| confirmation::alternate(request, a))
            {
                let Some(Some(expected)) = self.pending.values().next() else {
                    continue;
                };
                if serde_json::from_str::<Value>(&out.content).is_ok_and(|v| {
                    v["success"] == true
                        && v["verified"] == true
                        && v["content_truncated"] != true
                        && destination(services, name, &v).as_ref() == Some(&path)
                        && v["after_content"]
                            .as_str()
                            .is_some_and(|text| expected.matches(services, text))
                }) {
                    self.pending.clear();
                }
            }
        }
        self.failure =
            (self.unnamed || !self.pending.is_empty()).then_some(SaveFailure::NeedsReview);
    }
}

/// Classify from the local permission gate, never from untrusted error
/// text. A denial takes precedence even in a mixed batch.
pub(super) fn failed_save(
    executions: &[RunToolExecution],
    tools: &[Arc<dyn Tool>],
    overrides: &HashSet<String>,
) -> Option<SaveFailure> {
    let mut result = None;
    for out in executions
        .iter()
        .filter(|out| out.is_error && save_tool(&out.name) && native(&out.name, tools, overrides))
    {
        if out.permission_denied {
            return Some(SaveFailure::Denied);
        }
        result = Some(SaveFailure::NeedsReview);
    }
    result
}

// Only native workspace operations are eligible. A denied operation has
// its own terminal outcome. Other failed saves must be retried or reported
// independently, and a read can never attest to a successful save here.
pub(super) fn pending_save(
    executions: &[RunToolExecution],
    tools: &[Arc<dyn Tool>],
    overrides: &HashSet<String>,
    clean: bool,
) -> Option<super::PendingSave> {
    if !(1..=8).contains(&executions.len()) {
        return None;
    }
    let mut ids = Vec::new();
    let mut companions = Vec::new();
    let mut seen = HashSet::new();
    for out in executions {
        if out.permission_denied
            || out.call_id.is_empty()
            || !seen.insert(&out.call_id)
            || !native(&out.name, tools, overrides)
        {
            return None;
        }
        match out.name.as_str() {
            "write_workspace_file" | "edit_workspace_file" | "patch_workspace_file"
                if !out.is_error =>
            {
                ids.push(out.call_id.clone());
            }
            "read_workspace_file"
            | "write_workspace_file"
            | "edit_workspace_file"
            | "patch_workspace_file" => {
                companions.push((out.call_id.clone(), out.is_error));
            }
            _ => return None,
        }
    }
    (!ids.is_empty()).then(|| super::PendingSave {
        ids,
        companions,
        clean_history: clean
            && executions.len() == 1
            && executions[0].name != "patch_workspace_file",
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SaveCheck {
    // Keep the explicit finish gate. This includes heuristic advice.
    Normal,
    // Recheck a correction or patch against sources, but never let a
    // provider's final phase silently settle prior actions or errors.
    ReviewOnly,
    Ready,
    // A concrete discrepancy warrants one last review before "completed".
    Discrepancy,
}

impl SaveCheck {
    pub fn reviewable(self) -> bool {
        matches!(self, Self::Ready | Self::ReviewOnly)
    }
}

/// Missing status is the documented default. A malformed status is never
/// evidence of success, even when the provider didn't enforce the schema.
pub(super) fn reported_status(input: &Value) -> &'static str {
    match input.get("status") {
        None if input.is_object() => "completed",
        Some(Value::String(status)) if status.trim() == "completed" => "completed",
        Some(Value::String(status)) if status.trim() == "blocked" => "blocked",
        _ => "partial",
    }
}

/// An earlier success must not hide an explicit blocker or an unparseable
/// completion signal in the same response. Preserve the first equally
/// specific report and never display unparsed provider arguments.
pub(super) fn signal(message: &LlmMessage) -> Option<Value> {
    let mut best = None;
    let mut priority = 0;
    for block in &message.content {
        let ContentBlock::ToolUse {
            name,
            input,
            input_error,
            ..
        } = block
        else {
            continue;
        };
        if name != super::FINISH_TASK_TOOL_NAME {
            continue;
        }
        let input = if input_error.is_some() {
            &Value::Null
        } else {
            input
        };
        let level = match reported_status(input) {
            "blocked" => 4,
            "partial" if input.is_object() => 3,
            "partial" => 2,
            _ => 1,
        };
        if level > priority {
            best = Some(input);
            priority = level;
        }
    }
    best.cloned()
}

// Only touch this request's copy. Never change the durable receipt, a
// previous turn, or the call/result pairing for reasoning continuations.
pub(super) fn prepare(
    messages: &mut [LlmMessage],
    id: &str,
    clean_history: bool,
    contract: &super::json_contract::Contract,
    confirmation: &mut confirmation::Confirmation,
    remaining: Option<&str>,
) -> SaveCheck {
    let Some(LlmMessage {
        role: LlmRole::User,
        content,
    }) = messages.last_mut()
    else {
        return SaveCheck::Normal;
    };
    let [ContentBlock::ToolResult {
        tool_use_id,
        content,
        is_error: false,
    }] = content.as_mut_slice()
    else {
        return SaveCheck::Normal;
    };
    if tool_use_id != id {
        return SaveCheck::Normal;
    }
    prepare_receipt(content, clean_history, contract, confirmation, remaining)
}

// Verify the entire batch before annotating any result. Review only the
// successful native saves. Read and error receipts must remain untouched.
pub(super) fn prepare_batch(
    messages: &mut [LlmMessage],
    save: &super::PendingSave,
    contract: &super::json_contract::Contract,
    confirmation: &mut confirmation::Confirmation,
    remaining: Option<&str>,
) {
    let Some(LlmMessage {
        role: LlmRole::User,
        content,
    }) = messages.last_mut()
    else {
        return;
    };
    let mut pending: HashMap<_, _> = save
        .ids
        .iter()
        .map(|id| (id, false))
        .chain(save.companions.iter().map(|(id, error)| (id, *error)))
        .collect();
    if !(2..=8).contains(&pending.len())
        || save.ids.is_empty()
        || pending.len() != save.ids.len() + save.companions.len()
        || content.len() != pending.len()
        || !content.iter().all(|block| {
            matches!(block,
            ContentBlock::ToolResult { tool_use_id, is_error, .. }
            if pending.remove(tool_use_id) == Some(*is_error))
        })
    {
        return;
    }
    let mut left = save.ids.len();
    for block in content {
        if let ContentBlock::ToolResult {
            tool_use_id,
            content,
            ..
        } = block
        {
            if !save.ids.contains(tool_use_id) {
                continue;
            }
            left -= 1;
            let check = prepare_receipt(
                content,
                false,
                contract,
                confirmation,
                remaining.filter(|_| left == 0),
            );
            confirmation.check(check);
        }
    }
    confirmation.forget_revision();
}

fn prepare_receipt(
    content: &mut String,
    clean_history: bool,
    contract: &super::json_contract::Contract,
    confirmation: &mut confirmation::Confirmation,
    remaining: Option<&str>,
) -> SaveCheck {
    let Ok(mut result) = serde_json::from_str::<Value>(content) else {
        return SaveCheck::Normal;
    };
    if result["success"] != true
        || result["verified"] != true
        || result["content_truncated"] == true
        || !result["after_content"].is_string()
    {
        return SaveCheck::Normal;
    }
    let review = contract.review(&result);
    // Keep an outstanding check if a second edit still has an error that
    // was already present, even when it merits only an advisory by itself.
    let advisory = matches!(review, Some(Review::Advisory(_)));
    let status = match (review, remaining) {
        (Some(Review::Discrepancy(note)), _) => {
            result["output_review"] = json!(note);
            SaveCheck::Discrepancy
        }
        (Some(Review::Advisory(note)), _) => {
            result["output_review"] = json!(note);
            SaveCheck::Normal
        }
        (None, Some(paths)) => {
            result["next_step"] = json!(format!(
                "Check after_content. Remaining requested outputs to verify or deliver: {paths}. Respect existing permissions."
            ));
            SaveCheck::ReviewOnly
        }
        (None, None) if clean_history || confirmation.is_revision(&result) => {
            result["next_step"] = json!(NEXT_STEP);
            if clean_history {
                SaveCheck::Ready
            } else {
                SaveCheck::ReviewOnly
            }
        }
        (None, None) => {
            confirmation.verified(&result);
            return SaveCheck::Normal;
        }
    };
    let encoded = result.to_string();
    if encoded.chars().count() > TOOL_RESULT_INLINE_THRESHOLD_CHARS {
        return SaveCheck::Normal;
    }
    if !advisory {
        confirmation.verified(&result);
    }
    *content = encoded;
    status
}

// Some providers supply an explicit final answer phase. Never infer this
// from a stop token alone or from language-specific completion phrases.
pub(super) fn explicit_final(message: &LlmMessage) -> bool {
    let mut final_text = false;
    for (i, block) in message.content.iter().enumerate() {
        let ContentBlock::Text { text } = block else {
            continue;
        };
        if text.trim().is_empty() {
            continue;
        }
        let Some(ContentBlock::OpenAiMessagePhase { phase }) = message.content.get(i + 1) else {
            return false;
        };
        final_text = *phase == OpenAiMessagePhase::FinalAnswer;
    }
    message.role == LlmRole::Assistant && final_text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn receipt(result: Value) -> LlmMessage {
        LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "result".into(),
                content: result.to_string(),
                is_error: false,
            }],
        }
    }

    #[test]
    fn a_malformed_status_cannot_become_success() {
        assert_eq!(reported_status(&json!({})), "completed");
        assert_eq!(
            reported_status(&json!({"status":" completed "})),
            "completed"
        );
        assert_eq!(reported_status(&json!({"status":"blocked"})), "blocked");
        for bad in [
            json!(null),
            json!(false),
            json!(""),
            json!("error"),
            json!("partial"),
        ] {
            assert_eq!(reported_status(&json!({"status":bad})), "partial");
        }
        assert_eq!(reported_status(&Value::Null), "partial");
    }

    #[test]
    fn conflicting_reports_prefer_the_specific_blocker_and_ignore_unparsed_arguments() {
        let call = |status: &str, invalid: bool| ContentBlock::ToolUse {
            id: status.into(),
            name: super::super::FINISH_TASK_TOOL_NAME.into(),
            input: json!({"task_summary": status, "status": status}),
            raw_input: None,
            input_error: invalid.then(|| "invalid JSON".to_string()),
        };
        let mut message = LlmMessage::text(LlmRole::Assistant, "progress");
        assert!(signal(&message).is_none());
        message.content.push(call("completed", false));
        assert_eq!(reported_status(&signal(&message).unwrap()), "completed");
        message.content.push(call("completed", true));
        assert_eq!(signal(&message), Some(Value::Null));
        message.content.push(call("partial", false));
        assert_eq!(signal(&message).unwrap()["task_summary"], "partial");
        message.content.push(call("blocked", false));
        for _ in 0..2 {
            assert_eq!(signal(&message).unwrap()["task_summary"], "blocked");
            message.content.reverse();
        }
    }

    #[test]
    fn a_correction_still_gets_readback_review_without_waiving_explicit_completion() {
        let saved = json!({"success":true, "verified":true, "file_path":"notes.txt","after_content":"text"});
        let mut confirmation = confirmation::Confirmation::default();
        let mut messages = [receipt(saved.clone())];
        let mut first = saved.clone();
        first["after_content"] = json!("old text");
        confirmation.verified(&first);
        confirmation.check(SaveCheck::Ready);
        let check = prepare(
            &mut messages,
            "result",
            false,
            &Default::default(),
            &mut confirmation,
            None,
        );
        assert_eq!(check, SaveCheck::ReviewOnly);
        assert!(check.reviewable() && check != SaveCheck::Ready);
        assert!(
            matches!(&messages[0].content[0], ContentBlock::ToolResult {content,..} if content.contains("finish_task"))
        );
        confirmation.check(check);
        let mut other = saved.clone();
        other["file_path"] = json!("other.txt");
        assert!(!confirmation.is_revision(&other));
        confirmation.read("missing.txt".into(), true, true);
        assert!(!confirmation.is_revision(&saved));
        confirmation.read("missing.txt".into(), true, false);
        assert!(confirmation.is_revision(&saved));
        confirmation.forget_revision();
        assert!(!confirmation.is_revision(&saved));
    }

    #[test]
    fn refuse_incomplete_unverified_stale_or_oversize_receipts() {
        let full = json!({"success":true, "verified":true, "after_content":"text"});
        for result in [
            json!({"verified":true, "after_content":"text"}),
            json!({"success":true, "verified":false, "after_content":"text"}),
            json!({"success":true, "verified":true}),
            json!({"success":true, "verified":true, "after_content":"text", "content_truncated":true}),
            json!({"success":true, "verified":true, "after_content":"a".repeat(TOOL_RESULT_INLINE_THRESHOLD_CHARS - 80)}),
        ] {
            let mut messages = [receipt(result)];
            let original = serde_json::to_string(&messages).unwrap();
            assert_eq!(
                prepare(
                    &mut messages,
                    "result",
                    true,
                    &Default::default(),
                    &mut Default::default(),
                    None
                ),
                SaveCheck::Normal
            );
            assert_eq!(serde_json::to_string(&messages).unwrap(), original);
        }
        assert_eq!(
            prepare(
                &mut [receipt(full.clone())],
                "other",
                true,
                &Default::default(),
                &mut Default::default(),
                None
            ),
            SaveCheck::Normal
        );
        assert_eq!(
            prepare(
                &mut [
                    receipt(full),
                    LlmMessage::text(LlmRole::User, "updated request")
                ],
                "result",
                true,
                &Default::default(),
                &mut Default::default(),
                None
            ),
            SaveCheck::Normal
        );
    }

    #[test]
    fn the_permission_gate_is_authoritative_over_error_text_and_sibling_calls() {
        let failure = |permission_denied| RunToolExecution {
            name: "write_workspace_file".into(),
            call_id: "save".into(),
            content: "权限被拒绝：write_workspace_file".into(),
            is_error: true,
            original_fingerprint: None,
            permission_denied,
            images: vec![],
        };
        let tools: Vec<Arc<dyn Tool>> = vec![Arc::new(worldbase_tools::WorkspaceWriteFileTool)];
        assert_eq!(
            failed_save(&[failure(false)], &tools, &Default::default()),
            Some(SaveFailure::NeedsReview)
        );
        assert_eq!(
            failed_save(
                &[failure(true), failure(false)],
                &tools,
                &Default::default()
            ),
            Some(SaveFailure::Denied)
        );
        let overrides = ["write_workspace_file".to_string()].into_iter().collect();
        assert!(failed_save(&[failure(true)], &tools, &overrides).is_none());
        assert!(failed_save(&[failure(true)], &[], &Default::default()).is_none());
    }

    #[test]
    fn a_host_override_cannot_confirm_its_own_result() {
        let execution = RunToolExecution {
            name: "write_workspace_file".into(),
            call_id: "save".into(),
            content: String::new(),
            is_error: false,
            original_fingerprint: None,
            permission_denied: false,
            images: vec![],
        };
        let tools: Vec<Arc<dyn Tool>> = vec![Arc::new(worldbase_tools::WorkspaceWriteFileTool)];
        let overrides = [execution.name.clone()].into_iter().collect();
        assert!(pending_save(&[execution], &tools, &overrides, true).is_none());
    }

    #[test]
    fn mixed_saves_require_native_operations_and_distinct_ids() {
        let tools: Vec<Arc<dyn Tool>> = vec![
            Arc::new(worldbase_tools::WorkspaceReadFileTool),
            Arc::new(worldbase_tools::WorkspaceWriteFileTool),
        ];
        let op = |id: &str, name: &str, denied| RunToolExecution {
            name: name.into(),
            call_id: id.into(),
            content: String::new(),
            is_error: denied,
            original_fingerprint: None,
            permission_denied: denied,
            images: vec![],
        };
        let save = || op("write", "write_workspace_file", false);
        let read = || op("read", "read_workspace_file", false);
        let no_overrides = HashSet::new();
        let batch = pending_save(&[save(), read()], &tools, &no_overrides, true).unwrap();
        assert_eq!(batch.ids, ["write"]);
        assert_eq!(batch.companions, [("read".to_string(), false)]);
        assert!(!batch.clean_history);
        for sibling in [
            op("", "read_workspace_file", false),
            op("write", "read_workspace_file", false),
            op("denied", "write_workspace_file", true),
            op("shell", "exec_command", false),
        ] {
            assert!(pending_save(&[save(), sibling], &tools, &no_overrides, true).is_none());
        }
        let overrides = ["read_workspace_file".to_string()].into_iter().collect();
        assert!(pending_save(&[save(), read()], &tools, &overrides, true).is_none());
        assert!(pending_save(&[read()], &tools, &no_overrides, true).is_none());
    }

    #[test]
    fn mixed_receipts_match_all_ids_and_statuses_before_any_inspection() {
        let plan = super::super::PendingSave {
            ids: vec!["result".into()],
            companions: vec![("other".into(), true)],
            clean_history: false,
        };
        let broken =
            json!({"success":true, "verified":true, "file_path":"view.json", "after_content":"["});
        for (id, error, expected) in [
            ("other", false, false),
            ("result", true, false),
            ("unknown", true, false),
            ("other", true, true),
        ] {
            let mut messages = [receipt(broken.clone())];
            let original = broken.to_string();
            messages[0].content.insert(
                0,
                ContentBlock::ToolResult {
                    tool_use_id: id.into(),
                    content: original.clone(),
                    is_error: error,
                },
            );
            let mut state = confirmation::Confirmation::default();
            prepare_batch(&mut messages, &plan, &Default::default(), &mut state, None);
            assert_eq!(state.pending(), expected);
            for (i, block) in messages[0].content.iter().enumerate() {
                let ContentBlock::ToolResult { content, .. } = block else {
                    panic!()
                };
                if expected && i == 1 {
                    assert!(content.contains("output_review"));
                } else {
                    assert_eq!(content, &original);
                }
            }
        }
    }
}
