//! Run-local recovery. Only real calls and observations belong in the transcript.
use super::{
    tool_observation, ContentBlock, LlmMessage, LlmRole, LlmTool, PromptToolContext,
    RunToolExecution, FINISH_TASK_TOOL_NAME,
};
use crate::privacy::PlaceholderError;
use serde_json::Value;
use std::collections::{HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};

// Bound discarded proposals, never the number of different approaches.
const MAX_REDIRECTS: usize = 4;
// Count *only* steps without new successful evidence. These are shared by
// desktop chat, scheduled execution and Bots, across compaction boundaries.
const NUDGE_AFTER_STALLS: usize = 4;
const STOP_AFTER_STALLS: usize = 12;
const RECENT_OBSERVATIONS: usize = 512;
const RAPID_POLL_GRACE: usize = 8;
const BATCH_GUIDE: &str = r#"For a page batch pass a nonempty actions array, e.g. {"action":"batch","actions":[{"action":"input","ref":"<field>","text":"<value>"},{"action":"click","ref":"<button>"},{"action":"wait_for","text":"<expected>"}]}. Use actual refs from the latest snapshot and only the requested steps."#;

/// Give a Bot a cold-start observation only for its sole bound project.
/// Do not expose private runtime state through host overrides or prompt for
/// extra permissions to obtain a hint. This never launches a project.
pub(super) async fn project_start_hint(
    hub: &std::sync::Arc<super::Hub>,
    services: &worldbase_tools::ToolServices,
    tools: &[std::sync::Arc<dyn worldbase_tools::Tool>],
    overrides: &HashSet<String>,
    stream_id: &str,
    abort: &tokio_util::sync::CancellationToken,
) -> Option<LlmMessage> {
    let id = services.target_project_id.as_ref()?;
    if abort.is_cancelled()
        || services.allowed_project_ids.as_deref() != Some(std::slice::from_ref(id))
    {
        return None;
    }
    let native = |name: &str| {
        tools
            .iter()
            .find(|tool| tool.name() == name && tool.electron_native() && !overrides.contains(name))
    };
    native("call_project_api")?;
    native("start_project_server")?;
    let name = "get_project_status";
    let reader = native(name)?;
    let args = serde_json::json!({"project_id":id});
    let policy = super::worldbase_policy_for(&hub.store, Some(reader), name, &args);
    if !crate::permissions::check_with_risk(
        hub,
        stream_id,
        &policy,
        name,
        &args,
        None,
        false,
        false,
        Some(abort),
        reader.risk(),
    )
    .await
        || !services.projects.server_known_stopped(id)
    {
        return None;
    }
    Some(LlmMessage::text(
        LlmRole::User,
        "[PROJECT_RUNTIME] The bound project's server is stopped. If HTTP is needed and startup is authorized, use start_project_server once and wait for a ready result before call_project_api. Do not batch them. This status grants no permissions.",
    ))
}

/// Some providers emit the ordered steps without the outer discriminator.
/// Normalize only the unambiguous batch shape. Keep every child intact for
/// permission checks and full validation by the page controller.
pub(super) fn normalize_page_batches(message: &mut LlmMessage) {
    for block in &mut message.content {
        let ContentBlock::ToolUse { name, input, .. } = block else {
            continue;
        };
        if name != "interact_current_page" {
            continue;
        }
        let Some(fields) = input.as_object_mut() else {
            continue;
        };
        if fields
            .keys()
            .all(|key| matches!(key.as_str(), "actions" | "tab_id" | "include_snapshot"))
            && fields
                .get("actions")
                .and_then(Value::as_array)
                .is_some_and(|steps| !steps.is_empty() && steps.iter().all(Value::is_object))
        {
            fields.insert("action".into(), Value::from("batch"));
        }
    }
}

#[derive(Default)]
pub(super) struct ToolRecovery {
    receipts: Receipts,
    last: Option<u64>,
    identical: usize,
    stalled: Vec<u64>,
    recent: VecDeque<u64>,
    stale_inputs: HashSet<u64>,
    idle_turns: usize,
    last_poll: Option<tokio::time::Instant>,
    rapid_polls: usize,
    redirects: usize,
    advice: Option<Advice>,
    // Store fingerprints, never a second copy of form data or request bodies.
    failed_gets: HashSet<(u64, u64)>,
    writes: HashSet<u64>,
    interrupted_page_actions: HashSet<u64>,
}

enum Advice {
    PageBatch,
    File { image: bool, project: bool },
    MaskedOutput,
    Address,
    Access,
    UnknownTool,
    DraftTarget,
    DraftConflict,
    SheetOperation,
    Replay(Replay),
    Failure,
    Reuse,
}

// Compact run-local evidence survives checkpointing. Never interpolate paths,
// file contents or model-generated arguments into trusted guidance.
#[derive(Default)]
struct Receipts {
    full_reads: HashSet<u64>,
    workspace_writes: usize,
    page_snapshot: bool,
}

impl Receipts {
    fn record(&mut self, results: &[RunToolExecution]) {
        self.page_snapshot = false;
        for result in results
            .iter()
            .filter(|r| !r.is_error && !r.permission_denied)
        {
            match result.name.as_str() {
                "read_current_page" => self.page_snapshot = true,
                "write_workspace_file" => self.workspace_writes += 1,
                "read_workspace_file" => {
                    let Ok(row) = serde_json::from_str::<Value>(&result.content) else {
                        continue;
                    };
                    if row["truncated"] == false
                        && row["has_more"] == false
                        && row["start_line"].as_u64().is_some_and(|n| n <= 1)
                        && row["symbol_range"].is_null()
                    {
                        if let Some(path) = row["file_path"].as_str() {
                            self.full_reads.insert(fingerprint(path));
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Replay {
    Page,
    ProjectRead,
    ProjectWrite,
}

impl Replay {
    fn hint(self) -> &'static str {
        match self {
            Self::Page => "Check the original tab and the action receipt. Do not replay completed steps or submit again. Verify uncertain effects and continue only the missing steps with fresh refs.",
            Self::ProjectRead => "Check the project route, response body and server logs. Correct the request or resolve the cause before checking again. Do not rebuild just to repeat a failed request.",
            Self::ProjectWrite => "The project write may already have taken effect. Never resend the same write to verify it. Use a read-only check of the target state and report any uncertainty.",
        }
    }
}

fn fingerprint(value: impl Hash) -> u64 {
    let mut hash = DefaultHasher::new();
    value.hash(&mut hash);
    hash.finish()
}

fn project(input: &Value) -> Option<u64> {
    let id = input
        .get("project_id")
        .or_else(|| input.get("project"))?
        .as_str()?;
    Some(fingerprint(id.trim()))
}

// Match the actual request, including query parameters and the GET body.
// Provider IDs, unused arguments and casing of the method are immaterial.
fn api_request(input: &Value) -> Option<(u64, u64, bool)> {
    let scope = project(input)?;
    let method = input["method"].as_str()?.to_ascii_uppercase();
    let request = fingerprint((scope, &method, input["path"].as_str()?, &input["body"]));
    Some((scope, request, method == "GET"))
}

fn http_receipt(content: &str) -> bool {
    serde_json::from_str::<Value>(content)
        .is_ok_and(|v| v["status"].is_number() || v["ok"] == false)
}

fn page_request(name: &str, input: &Value) -> u64 {
    // Changing only the observation preference still sends the same action.
    let mut action = input.clone();
    if let Some(fields) = action.as_object_mut() {
        fields.remove("include_snapshot");
    }
    fingerprint((name, action))
}

fn partial_page_action(action: &Value) -> bool {
    action["navigationTimedOut"] == true
        || (action["type"] == "batch"
            && action["ok"] == false
            && action["completed"].as_u64().is_some_and(|n| n > 0))
        || (action["type"] == "batch_input"
            && action["filled"].as_u64().is_some_and(|n| n > 0)
            && action["skipped"].as_u64().is_some_and(|n| n > 0))
        || action["results"]
            .as_array()
            .is_some_and(|steps| steps.iter().any(partial_page_action))
}

// Keep untrusted tool output in its original result block. Only a fixed
// category and names from the currently visible catalog go into the nudge.
fn failure_advice(input: &Value, result: &RunToolExecution) -> Option<Advice> {
    let error = result.content.as_str();
    let name = result.name.as_str();
    if !result.is_error {
        // A batched fetch reports failures per page, not at the top level.
        if name == "fetch_webpage"
            && serde_json::from_str::<Value>(error)
                .is_ok_and(|v| v["failure_count"].as_u64().is_some_and(|n| n > 0))
        {
            return Some(Advice::Address);
        }
        return None;
    }
    if error.starts_with("unknown tool:") {
        return Some(Advice::UnknownTool);
    }
    // Do not classify a project's arbitrary HTTP body as a harness denial.
    if name == "call_project_api" && !result.permission_denied && http_receipt(error) {
        return Some(Advice::Replay(
            if input["method"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("GET"))
            {
                Replay::ProjectRead
            } else {
                Replay::ProjectWrite
            },
        ));
    }
    if [
        "权限被拒绝",
        "未获授权",
        "did not authorize",
        "outside the",
        "outside this",
        "Permission denied",
        "Blocked target host",
    ]
    .iter()
    .any(|marker| error.contains(marker))
    {
        return Some(Advice::Access);
    }
    if matches!(name, "interact_current_page" | "fill_current_page_form") {
        return Some(Advice::Replay(Replay::Page));
    }
    if name == "doc_draft" {
        if error.starts_with("draftConflict:") || error.starts_with("draftSourceChanged:") {
            return Some(Advice::DraftConflict);
        }
        if error.starts_with("invalid document artifact id")
            || error.starts_with("文档不存在:")
            || error.starts_with("doc_draft 需要 artifact_id")
        {
            return Some(Advice::DraftTarget);
        }
        if input["kind"] == "xlsx" && error.starts_with("ops[") {
            return Some(Advice::SheetOperation);
        }
    }
    if matches!(name, "web_fetch" | "fetch_webpage") || input["url"].is_string() {
        return Some(Advice::Address);
    }
    let image = name == "view_image";
    let path_input = ["file_path", "path", "dir_path", "root_path", "cwd"]
        .iter()
        .any(|&key| input[key].is_string());
    if image
        || (path_input
            && [
                "No such file",
                "ENOENT",
                "file not found",
                "path not found",
                "does not exist",
                "not a file",
                "not a directory",
                "cannot find the path",
                "cannot find the file",
                "不存在",
                "找不到",
            ]
            .iter()
            .any(|marker| error.contains(marker)))
    {
        return Some(Advice::File {
            image,
            project: input["project_id"].is_string(),
        });
    }
    None
}

impl ToolRecovery {
    pub(super) fn progress(&self, tools: &[LlmTool]) -> Option<LlmMessage> {
        let mut text = String::new();
        let reads = self.receipts.full_reads.len();
        if reads >= 8 {
            text = format!(
                "[RUN_RECEIPTS] Since the last user instruction, read_workspace_file returned {reads} distinct file paths in full in single reads. Successful write_workspace_file calls: {}. Compare the actual receipts with the requested items and order. Complete any missing batches before summarizing. Proposed calls do not count. Never repeat a completed write. ",
                self.receipts.workspace_writes
            );
        }
        if self.receipts.page_snapshot && (PromptToolContext { tools }).has("interact_current_page")
        {
            text.push_str(BATCH_GUIDE);
        }
        (!text.is_empty()).then(|| LlmMessage::text(LlmRole::User, text))
    }

    /// Project requests and page actions are serial barriers. Record each
    /// result before the next group, even within one provider response.
    pub(super) fn record_attempt(&mut self, input: &Value, result: &RunToolExecution) {
        let name = result.name.as_str();
        if result.permission_denied {
            return;
        }
        if name == "call_project_api" {
            let Some((scope, request, read)) = api_request(input) else {
                return;
            };
            if read {
                if result.is_error && http_receipt(&result.content) {
                    self.failed_gets.insert((scope, request));
                }
            } else if !result.is_error
                || http_receipt(&result.content)
                || result.content.starts_with("error sending request")
                || result.content.starts_with("error decoding response body")
            {
                // An HTTP error or a lost response cannot prove no write ran.
                self.writes.insert(request);
                self.failed_gets.retain(|(id, _)| *id != scope);
            }
        } else if matches!(name, "interact_current_page" | "fill_current_page_form") {
            if serde_json::from_str::<Value>(&result.content)
                .is_ok_and(|v| partial_page_action(&v["action_result"]))
            {
                self.interrupted_page_actions
                    .insert(page_request(name, input));
            }
        } else if !result.is_error
            && (super::is_coding_mutation_tool(name)
                || matches!(
                    name,
                    "rebuild_project"
                        | "start_project_server"
                        | "restart_project_server"
                        | "project_dev_start"
                        | "project_dev_restart"
                ))
        {
            if let Some(scope) = project(input) {
                self.failed_gets.retain(|(id, _)| *id != scope);
            } else {
                self.failed_gets.clear();
            }
        }
    }

    pub(super) fn replay_error(&self, name: &str, input: &Value) -> Option<&'static str> {
        self.replay(name, input).map(Replay::hint)
    }

    fn replay(&self, name: &str, input: &Value) -> Option<Replay> {
        match name {
            "call_project_api" => {
                let (scope, request, read) = api_request(input)?;
                if read {
                    self.failed_gets
                        .contains(&(scope, request))
                        .then_some(Replay::ProjectRead)
                } else {
                    self.writes
                        .contains(&request)
                        .then_some(Replay::ProjectWrite)
                }
            }
            "interact_current_page" | "fill_current_page_form"
                if !self.interrupted_page_actions.is_empty() =>
            {
                self.interrupted_page_actions
                    .contains(&page_request(name, input))
                    .then_some(Replay::Page)
            }
            _ => None,
        }
    }

    pub(super) fn exhausted(&self) -> bool {
        self.idle_turns >= STOP_AFTER_STALLS
    }

    // A user correction changes the task, but cannot make a submitted
    // project write or half-executed browser action safe to repeat.
    pub(super) fn steer(&mut self) {
        *self = Self {
            writes: std::mem::take(&mut self.writes),
            interrupted_page_actions: std::mem::take(&mut self.interrupted_page_actions),
            ..Self::default()
        };
    }

    /// Return true only for a new successful tool observation. A different
    /// call ID, regrouping old calls, or another failed guess cannot refresh
    /// the time/continuation budget. Store only bounded fingerprints.
    pub(super) fn observe(
        &mut self,
        calls: &[(String, String, Value)],
        results: &[RunToolExecution],
    ) -> bool {
        if calls.len() != results.len() || calls.is_empty() {
            return false;
        }
        self.receipts.record(results);
        let mut fresh = false;
        let mut batch = Vec::with_capacity(calls.len());
        for ((_, name, input), result) in calls.iter().zip(results) {
            let key = if let Some(key) = tool_observation(name, input, result) {
                batch.push(key);
                key
            } else {
                // Running tasks may stream output between polls. Ignore clocks,
                // elapsed time and poll options, but renew on actual progress.
                let Ok(row) = serde_json::from_str::<Value>(&result.content) else {
                    continue;
                };
                fingerprint((
                    name,
                    &input["command_id"],
                    &input["task_id"],
                    &row["status"],
                    &row["progress"],
                    &row["stdout"],
                    &row["stderr"],
                    &row["stdoutTail"],
                    &row["stderrTail"],
                ))
            };
            if !result.is_error && !result.permission_denied && !self.recent.contains(&key) {
                if self.recent.len() == RECENT_OBSERVATIONS {
                    self.recent.pop_front();
                }
                self.recent.push_back(key);
                fresh = true;
            }
        }
        let current = (!batch.is_empty()).then(|| fingerprint(batch));
        // Waits on live jobs are not a stall. A tight loop of immediate
        // status checks still needs a backstop if the model never waits.
        if current.is_none() && !fresh {
            let now = tokio::time::Instant::now();
            let rapid = self
                .last_poll
                .replace(now)
                .is_some_and(|last| now.duration_since(last).as_secs() < 5);
            self.rapid_polls = if rapid { self.rapid_polls + 1 } else { 1 };
            if self.rapid_polls <= RAPID_POLL_GRACE {
                self.last = None;
                self.identical = 0;
                self.stalled.clear();
                self.advice = None;
                return false;
            }
        } else {
            self.last_poll = None;
        }
        if fresh {
            self.idle_turns = 0;
            self.stale_inputs.clear();
        } else {
            // A verification pass can revisit hundreds of distinct sources
            // unchanged. Only count actual cycles, failed guesses or hot polls.
            let revisiting = current.is_some()
                && calls.iter().zip(results).any(|((_, name, input), r)| {
                    !r.is_error
                        && !r.permission_denied
                        && !self.stale_inputs.contains(&fingerprint((name, input)))
                });
            self.idle_turns = if revisiting { 0 } else { self.idle_turns + 1 };
            for (_, name, input) in calls {
                if self.stale_inputs.len() >= RECENT_OBSERVATIONS {
                    self.stale_inputs.clear();
                }
                self.stale_inputs.insert(fingerprint((name, input)));
            }
        }
        self.identical = if current.is_some() && current == self.last {
            self.identical + 1
        } else {
            usize::from(current.is_some())
        };
        self.last = current;
        self.redirects = 0;
        self.stalled.clear();
        self.advice = calls
            .iter()
            .zip(results)
            .find_map(|((_, name, input), result)| {
                // Partial fills and navigation timeouts may be reported as
                // success with a warning. Guide recovery on that first turn.
                if matches!(self.replay(name, input), Some(Replay::Page)) {
                    return Some(Advice::Replay(Replay::Page));
                }
                failure_advice(input, result)
            });

        // Allow a transient failure to clear. Successful reads can legitimately
        // be repeated for confirmation. Live polls have no fingerprint.
        let failed = self.advice.is_some() || results.iter().any(|r| r.is_error);
        let threshold = if failed { 2 } else { 3 };
        if self.identical >= threshold {
            self.stalled = calls.iter().map(|(_, n, a)| fingerprint((n, a))).collect();
        }
        if !self.stalled.is_empty() || self.idle_turns >= NUDGE_AFTER_STALLS {
            self.advice.get_or_insert(if failed {
                Advice::Failure
            } else {
                Advice::Reuse
            });
        }
        fresh
    }

    // Drop wholly repeated proposals before persistence. For a mixed turn
    // the per-group check leaves new siblings and corrected requests intact.
    pub(super) fn repeats(&mut self, message: &LlmMessage) -> bool {
        // A malformed batch cannot run. Ask for a corrected proposal before
        // dispatching any siblings, so there are no partial effects to replay.
        if message.content.iter().any(|block| matches!(block,
            ContentBlock::ToolUse { name, input, .. } if name == "interact_current_page"
                && input["action"] == "batch"
                && !input["actions"].as_array().is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_object))
        )) {
            self.advice = Some(Advice::PageBatch);
            return true;
        }
        let mut replay = None;
        for block in &message.content {
            if let ContentBlock::ToolUse { name, input, .. } = block {
                if name == FINISH_TASK_TOOL_NAME {
                    continue;
                }
                replay = self.replay(name, input);
                if replay.is_none() {
                    break;
                }
            }
        }
        if let Some(reason) = replay {
            self.advice = Some(Advice::Replay(reason));
            return true;
        }
        if !self.pending_retry() {
            return false;
        }
        let proposed = message.content.iter().filter_map(|block| match block {
            ContentBlock::ToolUse { name, input, .. } if name != FINISH_TASK_TOOL_NAME => {
                Some(fingerprint((name, input)))
            }
            _ => None,
        });
        if !self.stalled.is_empty() && proposed.clone().eq(self.stalled.iter().copied()) {
            return true;
        }
        // A/B/A/B and regrouped variants. Allow a new sibling, a corrected
        // request, a plain answer, or finish_task to break the cycle.
        let mut proposed = proposed.peekable();
        self.idle_turns >= NUDGE_AFTER_STALLS
            && proposed.peek().is_some()
            && proposed.all(|key| self.stale_inputs.contains(&key))
    }

    pub(super) fn redirect(&mut self, issue: Option<PlaceholderError>) -> bool {
        self.redirects += 1;
        match issue {
            Some(PlaceholderError::Output) => {
                self.advice = (self.redirects > 1).then_some(Advice::MaskedOutput);
            }
            Some(PlaceholderError::Path) if self.redirects > 1 => {
                self.advice = Some(Advice::File {
                    image: false,
                    project: false,
                });
            }
            _ => {}
        }
        self.redirects <= MAX_REDIRECTS
    }

    pub(super) fn pending_retry(&self) -> bool {
        self.redirects > 0 || !self.stalled.is_empty() || self.idle_turns >= NUDGE_AFTER_STALLS
    }

    pub(super) fn nudge(&self, tools: &[LlmTool]) -> Option<LlmMessage> {
        let advice = self.advice.as_ref()?;
        let tools = PromptToolContext { tools };
        let mut text = String::from("[TOOL_LOOP_NUDGE]\n");
        if self.redirects > 0 {
            text.push_str(&format!(
                "Skipped unchanged or invalid proposals ({}). ",
                self.redirects
            ));
        }
        text.push_str(
            "Do not repeat the same call. Respect permissions and never bypass a denial. ",
        );
        match advice {
            Advice::PageBatch => {
                text.push_str("The entire proposal was skipped before dispatch. Correct the malformed page batch. ");
                text.push_str(BATCH_GUIDE);
                text.push(' ');
            }
            Advice::File { image, project } => {
                let candidates = if *project {
                    &["list_project_files", "glob_search"][..]
                } else {
                    &["list_workspace_files", "glob_workspace", "list_dir", "glob"][..]
                };
                let visible = tools.visible_names(candidates);
                text.push_str("Check the selected root and the original source. Copy the exact path from a successful result. Never guess paths or expand masks. ");
                if !visible.is_empty() {
                    text.push_str(&format!("Within the authorized folder or project, inspect the parent or search by filename with {}. ", visible.join(" or ")));
                }
                if *image {
                    text.push_str("For view_image use one source only. For a screenshot use the returned file_path (add project_id only for a project-relative file). For a chat attachment verify message_id and zero-based image_index. For a library image use only image_library_id. ");
                }
            }
            Advice::MaskedOutput => text.push_str("Preserve masked values at their source. Use a smaller edit or a local field reference. Do not send placeholders to a different writer or shell. "),
            Advice::Address => text.push_str("Keep successful pages. Check failed URLs against the original link or a verified public source. For public pages use an available browser fallback when suggested. Never bypass a policy block. "),
            Advice::Access => text.push_str("Leave the denied operation alone. Continue independent work using already authorized information. "),
            Advice::Replay(reason) => {
                text.push_str(reason.hint());
                text.push(' ');
                if matches!(reason, Replay::Page) && tools.has("read_current_page") {
                    text.push_str("Use read_current_page with the original tab_id if a current snapshot is missing. ");
                }
            }
            Advice::DraftConflict => text.push_str("Preserve the pending draft and source. Stop editing this file until the user has reviewed the conflict. Report what remains unresolved. "),
            Advice::DraftTarget if tools.has("doc_draft") => text.push_str("For doc_draft use only the original document's exact artifact_id from a successful read or its verified file_path. A sheet ID, version or preview path is not a document ID. Never guess a target. "),
            Advice::SheetOperation if tools.has("doc_draft") => text.push_str("Check the failing ops entry against the doc_draft schema. Use xlsx_set_range for a rectangular values matrix. For formulas use xlsx_set_cell with sheet, address and formula, or xlsx_fill_formula with sheet, range and one top-left formula. Include all intended edits together. "),
            Advice::DraftTarget | Advice::SheetOperation => text.push_str("The draft failed. Check the available document tools and report any unresolved edits. "),
            Advice::UnknownTool if tools.has("search_tools") => text.push_str("Use search_tools to discover an available capability and check its schema. "),
            Advice::UnknownTool | Advice::Failure => text.push_str("Check the diagnostic and available tool schemas. Resolve the cause or choose a different supported operation. "),
            Advice::Reuse => text.push_str("Reuse the unchanged result. Continue with the next missing step or answer from the evidence. Do not repeat side effects. "),
        }
        if self.redirects >= MAX_REDIRECTS {
            text.push_str("Unless you have a genuinely different next step, call finish_task now with status partial or blocked. Describe verified progress and the specific missing input in the user's language. ");
        } else if self.redirects > 0 && !matches!(advice, Advice::PageBatch) {
            text.push_str("Take a different step to gather new evidence before retrying. If no authorized route remains, report the specific blocker with finish_task. ");
        }
        text.push_str("Do not mention this internal reminder.");
        Some(LlmMessage::text(LlmRole::User, text))
    }

    pub(super) fn blocked_summary(&self) -> &'static str {
        match self.advice {
            Some(Advice::File { image: true, .. }) => {
                "我还没能查看到这张图片。请直接附上图片，或告诉我它在已选文件夹里的位置。"
            }
            Some(Advice::File { .. }) => {
                "我还没能确认文件位置。请提供文件在已选目录里的相对路径，或直接附上文件。"
            }
            Some(Advice::MaskedOutput) => {
                "待写入的内容或命令仍含脱敏占位符。为避免把占位符写进文件或当作命令执行，我已跳过这一步。"
            }
            Some(Advice::Address) => "我还没能读取目标页面。请核对链接，或直接发来需要处理的内容。",
            Some(Advice::Access) => "这一步需要当前范围以外的访问权限，我没有执行该操作。",
            Some(Advice::Replay(Replay::ProjectRead)) => "项目接口请求失败，尚未核实目标数据。我已停止重复请求。",
            Some(Advice::Replay(Replay::ProjectWrite)) => "项目写入的最终状态尚未核实。为避免重复提交，我已停止重试。",
            Some(Advice::Replay(Replay::Page)) => "网页操作尚未核实。我已保留已有进度，避免重复提交。",
            _ => "我还没能确认任务已完成。已有的执行结果保留在本次对话中。",
        }
    }
}
