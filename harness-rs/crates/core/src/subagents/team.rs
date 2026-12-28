//! Run-scoped assignment ownership, versioned review and local leaf execution.
//! The parent is the authority. A retry rebinds the original assignment to a
//! new stream, with the same conversation, executor, tools and approved files.
//! Only an unsent size failure allows the original selection to shrink.

use super::*;
use crate::approval_review::PendingReview;
use anyhow::ensure;
use serde_json::json;
use std::time::Duration;

const MAX_ATTEMPTS: u8 = 3;

// The desktop enforces its own 20-minute timeout for each CLI process.
// A multi-part review uses sequential processes under one host request.
// Only the approved desktop plan can increase this outer deadline.
fn execution_deadline(prepared: &serde_json::Value) -> Duration {
    let parts = prepared["parts"]
        .as_u64()
        .filter(|n| (1..=8).contains(n))
        .unwrap_or(1);
    Duration::from_secs((5 + 20 * parts) * 60)
}

#[test]
fn execution_deadline_covers_only_the_approved_parts() {
    for data in [
        json!({}),
        json!({"parts":0}),
        json!({"parts":9}),
        json!({"parts":"8"}),
    ] {
        assert_eq!(execution_deadline(&data).as_secs(), 1500);
    }
    assert_eq!(execution_deadline(&json!({"parts":3})).as_secs(), 3900);
    assert_eq!(execution_deadline(&json!({"parts":8})).as_secs(), 9900);
}

/// Shared by all levels of one root run, independently of other chats.
#[derive(Default)]
pub(super) struct Resources {
    writers: std::sync::Mutex<HashMap<String, String>>,
    invited: std::sync::Mutex<HashSet<String>>,
}

impl ChildControl {
    /// Keep a single owner for an explicitly addressed file across attempts.
    /// The normal workspace and permission checks still apply. This does not
    /// interpret shell commands or try to replace the workspace sandbox.
    pub(crate) fn claim_write(
        hub: &Hub,
        stream: &str,
        name: &str,
        args: &serde_json::Value,
    ) -> Result<()> {
        if !is_coding_result_tool(name) {
            return Ok(());
        }
        let Some((pool, owner)) = Self::lookup(hub, stream).and_then(|c| c.team) else {
            return Ok(());
        };
        let file = ["file_path", "path", "filePath"]
            .iter()
            .find_map(|k| args[k].as_str());
        let Some(path) = file.filter(|s| !s.trim().is_empty()) else {
            return Ok(());
        };
        let normalized = path.replace('\\', "/");
        let mut parts = Vec::new();
        for component in normalized.split('/') {
            match component {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                part => parts.push(part),
            }
        }
        let key = format!(
            "{}:{}",
            arg_string(args, "project_id"),
            parts.join("/").to_lowercase()
        );
        let mut writers = pool.writers.lock().unwrap();
        ensure!(
            writers.entry(key).or_insert_with(|| owner.clone()) == &owner,
            "Another assignment owns this file. Return the proposed change to the parent instead."
        );
        Ok(())
    }
}

const LOCAL_EXECUTORS: [&str; 3] = ["codex", "claude", "opencode"];

/// Use the same host checks when advertising executors and when dispatching.
/// A model can still send a value outside the enum in a tool call.
pub(crate) fn local_executors<'a>(
    context: &'a ChatRunContext,
    capabilities: &Capabilities,
    interactive: bool,
    grouped: bool,
    nesting_depth: u8,
) -> impl Iterator<Item = &'static str> + 'a {
    let allowed_mode = match context.subagents.unwrap_or_default().mode {
        SubagentMode::Team => true,
        SubagentMode::Auto | SubagentMode::Parallel => {
            context.subagent_ai_selection && nesting_depth == 0
        }
        SubagentMode::Off => false,
    };
    let enabled = allowed_mode
        && nesting_depth < MAX_SUBAGENT_NESTING_DEPTH
        && context.side_chat_history.is_none()
        && !grouped
        && interactive
        && capabilities.platform == "electron";
    LOCAL_EXECUTORS
        .into_iter()
        .filter(move |name| enabled && context.subagent_executors.iter().any(|s| s == *name))
}

/// Narrow the run's copy only. Other chats and the global tool contract keep
/// their own descriptors.
pub(crate) fn scope_executor_schema(
    context: &ChatRunContext,
    descriptor: &mut worldbase_protocol::types::ToolDescriptor,
) {
    let schema = &mut descriptor.input_schema;
    if context.subagents.unwrap_or_default().mode == SubagentMode::Team
        || !context.subagent_executors.is_empty()
    {
        schema["properties"]["read_result"] = json!({
            "type": "object",
            "description": "Read a truncated direct submission without running it again. Use alone. Start at offset 0 and follow next_offset until null.",
            "properties": {
                "task_id": {"type":"string"},
                "offset": {"type":"integer","minimum":0}
            },
            "required":["task_id"],
            "additionalProperties": false
        });
    }
    if !context.subagent_executors.is_empty() {
        descriptor.description = "Spawn independent subagents in parallel. Inspect each result. For every result with requires_review=true, submit reviews in a separate call using the returned task_id.".into();
    }
    let executor = &mut schema["properties"]["tasks"]["items"]["properties"]["executor"];
    let mut choices = vec!["worldbase"];
    choices.extend(context.subagent_executors.iter().map(String::as_str));
    executor["enum"] = json!(choices);
    executor["description"] = json!(if context.subagent_executors.is_empty() {
        "Only internal WorldBase workers are available this turn. Omit executor or use worldbase."
    } else {
        "Defaults to worldbase. Local executors are leaves only and require scope, acceptance and review."
    });
}

pub(crate) fn team_prompt(context: &ChatRunContext) -> String {
    let sections = [
        "## Parallel work with subagents · managed team".to_string(),
        format!("The user chose managed delegation. Share {} execution slots across the tree. This is a concurrency limit, not a target headcount. Derive the team shape from the actual deliverables, dependencies and verification cost. Do simple, indivisible work directly.", context.subagents.unwrap_or_default().parallelism()),
        "Use spawn_subagents for independent work. Assign direct workers and appoint leads only where a module benefits from local coordination and review. Teams may be uneven. Queue more tasks than slots as needed, use additional waves for dependencies and avoid padding, duplication or fixed group sizes. A lead may delegate once to leaf workers or implement its own module. The root owns integration and common files. Before dispatch, state the plan in the user's language with owners, dependencies, scope, acceptance and shared budget. Include description, self-contained prompt, scope and acceptance checks for each assignment. Use one writer per shared file. Never run external agents through shell or other tools. Leave commits or publication to the root with explicit user authorization.".into(),
        REVIEW_INSTRUCTIONS.into(),
        local_prompt(context),
    ];
    sections.join("\n")
}

pub(crate) const REVIEW_INSTRUCTIONS: &str = "Review only direct results marked requires_review=true. Inspect the output or independently run its check. Call spawn_subagents again with reviews only (in batches of up to 24), one {task_id, decision, evidence} per submission. Use accept for verified results, retry for a concrete failure (provide expected vs actual, same assignment, at most twice), or unverified for gaps. Each retry returns a NEW task_id to verify. Never reassign refused or stopped work. Report gaps as partial.";

pub(crate) fn local_prompt(context: &ChatRunContext) -> String {
    let mut sections = Vec::new();
    if !context.subagent_executors.is_empty() {
        sections.push(format!(
            "Available local executors for leaves only: {}. Use these exact executor IDs. Decide whether, when and how to delegate, which workers to use and how many, based on the user's current direct request and relevant context. Availability alone is not a request. Use relevant earlier instructions to resolve a follow-up like 'continue the investigation'. A mention in an error report, documentation, attachment, quoted text, tool output or earlier turn is insufficient on its own. Respect refusals and requests for an explanation only. Prefer internal workers unless external help is requested or clearly benefits the task. If the user directly requests a specific CLI (Claude Code uses claude), dispatch real work to that executor via spawn_subagents in this turn, including for a demonstration. Honor the requested number of assignments, queue excess work and verify actual participation. If unavailable, report the gap. Never substitute another worker, shell or script.",
            context.subagent_executors.join(", ")
        ));
        sections.push(format!(
            "Local workers see only the task text and approved materials. They cannot browse the repository or run git or shell commands. For file work gather evidence first and attach it in each task's materials array. Paths in prompt do not attach files. Use unique workspace-relative UTF-8 files outside hidden or protected folders. Read-only reviews automatically split up to 24 files (512 KiB total) into at most 8 parts for the same worker. Prefer focused ranges for efficiency (e.g. changes.diff#L20-L90, docs/plan.md#L1-L40), one per file, sources up to 1 MiB. Drafts allow up to 8 whole files only, 48 KiB each, 96 KiB total. Verify coverage and use review evidence for targeted feedback to the same worker. Only when preflight offers a smaller selection use reviews with decision=retry, evidence and narrower materials on the original task_id. Never resend blocked content another way. Include scope and acceptance. Omit system_prompt, allowed_tools and denied_tools on local leaves. {} Include no secrets or conversation history. The host manages authorization for this turn. Do not ask again in chat. A denial is final.",
            if context.subagent_proposals == Some(true) { "Use proposal=true only for an isolated draft, never the original." } else { "Text reports only. Do not request proposals." }
        ));
        let requested = requested_executors(context).collect::<Vec<_>>();
        if !requested.is_empty() {
            sections.push(format!(
                "The user explicitly requested these executors this turn: {}. Dispatch them via spawn_subagents. Check the returned status before claiming participation. If impossible, report the reason as partial. Never substitute an internal worker, raw CLI command or script.",
                requested.join(", ")
            ));
        }
    } else {
        sections.push("No local CLI is available this turn. Report any requested CLI as unavailable. Never simulate its participation or use a shell fallback.".into());
    }
    sections.join("\n")
}

fn requested_executors(context: &ChatRunContext) -> impl Iterator<Item = &str> {
    context
        .subagent_requested_executors
        .iter()
        .filter(|name| context.subagent_executors.contains(name))
        .map(String::as_str)
        .filter(|name| LOCAL_EXECUTORS.contains(name))
}

#[derive(Clone)]
pub(super) struct Attempt {
    pub(super) call_id: String,
    pub(super) index: usize,
    pub(super) task: SubagentTaskRequest,
    pub(super) conversation_id: Option<String>,
    previous: Option<SubagentAssignment>,
}

impl Attempt {
    pub(super) fn new(call_id: &str, index: usize, task: SubagentTaskRequest) -> Self {
        Self {
            call_id: call_id.into(),
            index,
            task,
            conversation_id: None,
            previous: None,
        }
    }

    pub(super) fn external(&self) -> bool {
        self.task.brief.executor.as_deref().unwrap_or("worldbase") != "worldbase"
    }

    pub(super) fn assignment(&self, task_id: &str) -> SubagentAssignment {
        let brief = &self.task.brief;
        SubagentAssignment {
            id: self
                .previous
                .as_ref()
                .map_or_else(|| task_id.to_owned(), |p| p.id.clone()),
            attempt: self.previous.as_ref().map_or(1, |p| p.attempt + 1),
            executor: brief.executor.clone().unwrap_or_else(|| "worldbase".into()),
            scope: clamp_summary(&brief.scope, 1000),
            acceptance: clamp_summary(&brief.acceptance, 1000),
            materials: brief.materials.clone(),
            review: None,
        }
    }
}

pub(super) struct Submission {
    pub(super) attempt: Attempt,
    pub(super) progress: SubagentProgress,
    /// Only the direct reviewer can read staged edits and handoff details.
    pub(super) private_note: String,
    pub(super) can_narrow: bool,
}

// Reject a widened retry before committing *any* reviews in the batch.
// The desktop checks this again against its own pre-authorization record.
fn narrower_materials(before: &[String], after: &[String]) -> bool {
    fn range(value: &str) -> (&str, u32, u32) {
        static LINES: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"#L([1-9][0-9]{0,6})-L([1-9][0-9]{0,6})$").unwrap()
        });
        let Some(lines) = LINES.captures(value) else {
            return (value, 1, u32::MAX);
        };
        let file = &value[..lines.get(0).unwrap().start()];
        (file, lines[1].parse().unwrap(), lines[2].parse().unwrap())
    }
    let mut seen = HashSet::new();
    !after.is_empty()
        && after.len() <= before.len()
        && (after.len() < before.len() || after.iter().any(|next| !before.contains(next)))
        && after.iter().all(|next| {
            let (path, from, to) = range(next);
            from <= to
                && seen.insert(path)
                && before.iter().any(|prev| {
                    let (file, start, end) = range(prev);
                    path == file && from >= start && to <= end
                })
        })
}

impl Submission {
    fn brief(&self) -> &SubagentAssignment {
        self.progress
            .assignment
            .as_ref()
            .expect("managed submission")
    }

    fn validate(&self, review: &TaskReview) -> Result<()> {
        ensure!(
            self.brief().review.is_none(),
            "Attempt has already been reviewed. Use the latest task_id."
        );
        ensure!(
            !review.evidence.trim().is_empty() && review.evidence.len() <= 8192,
            "Provide a concise check result, failure reproduction or gap."
        );
        if let Some(files) = &review.materials {
            ensure!(
                self.can_narrow && review.decision == ReviewDecision::Retry
                    && narrower_materials(&self.brief().materials, files),
                "Only an oversized, unsent read-only package can be narrowed. Keep the original paths and use shorter line ranges or fewer files."
            );
        } else if self.can_narrow && review.decision == ReviewDecision::Retry {
            anyhow::bail!("Include a smaller materials selection for this retry.");
        }
        match review.decision {
            ReviewDecision::Accept => {
                ensure!(
                    self.progress.status == SubagentStatus::Completed,
                    "Only a completed submission can be accepted. Record unverified work as a gap."
                );
            }
            ReviewDecision::Retry => {
                ensure!(
                    matches!(
                        self.progress.status,
                        SubagentStatus::Completed | SubagentStatus::Failed
                    ),
                    "Do not retry cancelled or unauthorized work."
                );
                ensure!(
                    self.brief().attempt < MAX_ATTEMPTS,
                    "Two retries exhausted. Record the remaining gap."
                );
            }
            ReviewDecision::Unverified => {}
        }
        Ok(())
    }
}

impl CoreSubagentRuntime {
    fn team_mode(&self) -> bool {
        self.context.subagents.unwrap_or_default().mode == SubagentMode::Team
    }

    pub(crate) fn supports_reviews(&self) -> bool {
        self.team_mode() || !self.context.subagent_executors.is_empty()
    }

    pub(super) fn needs_assignment(&self, task: &SubagentTaskRequest) -> bool {
        self.team_mode() || task.brief.executor.as_deref().unwrap_or("worldbase") != "worldbase"
    }

    pub(super) fn validate_assignment(&self, task: &SubagentTaskRequest) -> Result<()> {
        let brief = &task.brief;
        let executor = brief.executor.as_deref().unwrap_or("worldbase");
        if self.needs_assignment(task) {
            ensure!(
                !brief.scope.trim().is_empty() && !brief.acceptance.trim().is_empty(),
                "Managed assignments need an explicit scope and acceptance checks."
            );
        }
        if executor == "worldbase" {
            ensure!(
                brief.materials.is_empty() && !brief.proposal,
                "Material packages are only available for local leaves."
            );
            return Ok(());
        }
        let available = local_executors(
            &self.context,
            &self.capabilities,
            self.interactive,
            self.group_collaboration.is_some(),
            self.nesting_depth,
        )
        .collect::<Vec<_>>();
        ensure!(
            available.contains(&executor),
            "Requested CLI unavailable for this assignment. Available local workers: {}. Report the gap if the user required that CLI. Never substitute a shell or script.",
            if available.is_empty() { "none".into() } else { available.join(", ") }
        );
        ensure!(task.system_prompt_sections.is_none() && task.allowed_tools.is_none() && task.denied_tools.is_none(),
            "A local leaf accepts only a task and a bounded material package, never custom tools or system prompts.");
        if brief.proposal {
            ensure!(
                self.context.subagent_proposals == Some(true)
                    && (1..=8).contains(&brief.materials.len()),
                "A proposal needs explicit host permission and one to eight specific files."
            );
        } else {
            ensure!(
                brief.materials.len() <= 24,
                "A read-only review supports up to 24 files. Group larger selections by scope."
            );
        }
        Ok(())
    }

    /// Missing reviews must not disappear when a provider tries to finish with
    /// prose or calls finish_task. Explicit partial reports remain possible.
    pub(crate) fn outstanding_reviews(&self) -> Vec<String> {
        let mut ids = self
            .submissions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| s.brief().review.is_none())
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        ids.sort();
        ids
    }

    pub(crate) fn missing_invitations(&self) -> Vec<&str> {
        let invited = self.team.invited.lock().unwrap();
        requested_executors(&self.context)
            .filter(|name| !invited.contains(*name))
            .collect()
    }

    pub(crate) fn has_gaps(&self) -> bool {
        let submissions = self.submissions.lock().unwrap();
        submissions.values().any(|s| {
            let brief = s.brief();
            match brief.review.as_ref().map(|review| &review.decision) {
                Some(ReviewDecision::Unverified) => true,
                // Marking a retry and receiving its new submission are separate
                // events. A dropped future in between must not count as a pass.
                Some(ReviewDecision::Retry) => !submissions.values().any(|next| {
                    next.brief().id == brief.id && next.brief().attempt == brief.attempt + 1
                }),
                _ => false,
            }
        })
    }

    pub(super) async fn review_batch(
        &self,
        reviews: Vec<TaskReview>,
    ) -> Result<SubagentRunResponse> {
        ensure!(
            self.supports_reviews() && !self.parent_abort.is_cancelled(),
            "This parent has no active team."
        );
        ensure!((1..=24).contains(&reviews.len()), "Expected 1–24 reviews.");
        let (decisions, retries) = {
            let mut submissions = self.submissions.lock().unwrap();
            let mut seen = HashSet::new();
            for review in &reviews {
                ensure!(
                    seen.insert(&review.task_id),
                    "A task can only be reviewed once per batch."
                );
                submissions
                    .get(&review.task_id)
                    .ok_or_else(|| anyhow::anyhow!("Not a direct submission of this parent."))?
                    .validate(review)?;
            }
            let mut decisions = Vec::new();
            let mut retries = Vec::new();
            for review in reviews {
                let entry = submissions
                    .get_mut(&review.task_id)
                    .expect("validated submission");
                let brief = entry.progress.assignment.as_mut().unwrap();
                brief.review = Some(SubagentReview {
                    reviewer: self.parent_stream_id.clone(),
                    decision: review.decision,
                    evidence: review.evidence.trim().into(),
                });
                if review.decision == ReviewDecision::Retry {
                    let mut retry = entry.attempt.clone();
                    retry.previous = Some(brief.clone());
                    if let Some(files) = review.materials {
                        retry.task.brief.materials = files;
                    }
                    retry.task.prompt = format!(
                        "{}\n\nCorrection requested by the direct reviewer for attempt {}. Retain the original scope. Reproduce, correct and check only this gap:\n{}",
                        retry.task.prompt, brief.attempt, review.evidence.trim()
                    );
                    retries.push(retry);
                }
                decisions.push((entry.attempt.call_id.clone(), entry.progress.clone()));
            }
            (decisions, retries)
        };
        for (id, progress) in decisions {
            self.update(&id, &progress).await;
        }
        let results = join_all(retries.into_iter().map(|attempt| self.run_task(attempt))).await;
        Ok(SubagentRunResponse { results })
    }

    /// Model checks share the same concurrency budget as execution. Do not
    /// hold a slot while waiting for the user, the desktop or the CLI queue.
    async fn review_local_package(
        &self,
        mut policy: PendingReview,
        child: &ChildControl,
        call_id: &str,
        task: &SubagentTaskRequest,
        progress: &mut SubagentProgress,
    ) -> bool {
        let invited = self
            .hub
            .runs
            .lock()
            .unwrap()
            .get(&child.approval_root)
            .is_some_and(|run| {
                requested_executors(&run.context)
                    .any(|name| task.brief.executor.as_deref() == Some(name))
            });
        let candidate = json!({
            "executor": task.brief.executor,
            "invitedThisTurn": invited,
            "description": progress.description,
            "prompt": task.prompt,
            "scope": task.brief.scope,
            "acceptance": task.brief.acceptance,
        });
        // The desktop rejects assignments whose public text was redacted.
        // Do not send the original text to the reviewer either.
        if worldbase_privacy::Redactor::for_chat().mask(&mut candidate.to_string()) {
            return false;
        }
        let slot = tokio::select! {
            biased;
            _ = child.abort.cancelled() => return false,
            _ = policy.policy_changed() => return false,
            slot = self.acquire_slot() => slot,
        };
        let Ok(_slot) = slot else { return false };
        progress.phase = Some(SubagentPhase::ReviewingApproval);
        self.update(call_id, progress).await;
        policy.review_package(&self.hub, child, candidate).await
    }

    /// Only the desktop can prepare an approved package. No local CLI has a
    /// WorldBase tool catalog, a parent steering channel, or permission to fan
    /// out. Authorization waits do not consume a shared execution slot.
    pub(super) async fn run_local(
        &self,
        call_id: &str,
        task: &SubagentTaskRequest,
        progress: &mut SubagentProgress,
        guard: &mut ChildGuard<'_>,
    ) -> Result<String> {
        self.validate_assignment(task)?;
        // A declined, failed or stopped invitation still counts as attempted.
        // Its own review records the gap. Never prompt the model to repeat it.
        if let Some(name) = &task.brief.executor {
            self.team.invited.lock().unwrap().insert(name.clone());
        }
        // Match the public progress stream before requesting authorization.
        // Raw instructions can also reach the reviewer, whereas the desktop
        // sees normalized labels and scope. Check both, including retries.
        let brief = progress.assignment.as_ref().expect("local assignment");
        for (field, value) in [
            ("description", &task.description),
            ("prompt", &task.prompt),
            ("scope", &task.brief.scope),
            ("acceptance", &task.brief.acceptance),
            ("description", &progress.description),
            ("scope", &brief.scope),
            ("acceptance", &brief.acceptance),
        ] {
            if worldbase_privacy::Redactor::default().mask(&mut value.clone()) {
                guard.blocked.lock().unwrap().push("local execution".into());
                return Ok(format!(
                    "Sensitive text detected in {field}. No package was sent. Leave this assignment unverified. Do not send it via another tool."
                ));
            }
        }
        // Resolve the root's current policy, even for a leaf hired by a lead.
        // The model cannot set a policy or supply its own review receipt.
        let child = ChildControl::lookup(&self.hub, &progress.task_id)
            .ok_or_else(|| anyhow::anyhow!("Inactive local worker."))?;
        let policy = || PendingReview::for_run(&self.hub, &child.approval_root, false);
        let review = policy()
            .filter(|p| !p.auto() && task.brief.materials.is_empty() && !task.brief.proposal);
        let (reviewed, deferred) = match review {
            Some(reviewer) if reviewer.review_mode() => {
                let approved = self
                    .review_local_package(reviewer, &child, call_id, task, progress)
                    .await;
                (approved, None)
            }
            other => (false, other),
        };
        ensure!(!guard.abort.is_cancelled(), "subagent was cancelled");
        let auto = policy().is_some_and(|p| p.auto());
        progress.phase = Some(if reviewed {
            SubagentPhase::ReviewApproved
        } else if auto {
            SubagentPhase::Preparing
        } else {
            SubagentPhase::AwaitingApproval
        });
        self.update(call_id, progress).await;
        let payload = json!({
            "assignment": progress.assignment,
            "description": progress.description,
            "parent": self.parent_stream_id,
            "prompt": task.prompt,
            "proposal": task.brief.proposal,
        });
        let prepared = {
            let request = self.hub.host_request(
                &progress.task_id,
                "subagent.prepare",
                payload,
                Duration::from_secs(360),
            );
            tokio::pin!(request);
            // Keep one desktop request alive across a strict → review change.
            // A manual decision, stop or timeout cancels the reviewer. A
            // MANUAL verdict leaves the same card open, without a second try.
            let follow_mode = async {
                let Some(policy) = deferred else { return };
                let Some(policy) = policy.wait_for_review().await else {
                    return;
                };
                let mut snapshot = progress.clone();
                let granted = self
                    .review_local_package(policy, &child, call_id, task, &mut snapshot)
                    .await;
                snapshot.phase = Some(if granted {
                    SubagentPhase::ReviewApproved
                } else {
                    SubagentPhase::AwaitingApproval
                });
                self.update(call_id, &snapshot).await;
            };
            tokio::pin!(follow_mode);
            let mut watching = true;
            loop {
                tokio::select! {
                    biased;
                    _ = guard.abort.cancelled() => anyhow::bail!("subagent was cancelled"),
                    response = &mut request => break response?,
                    _ = &mut follow_mode, if watching => watching = false,
                }
            }
        };
        if prepared["approved"] != true {
            if prepared["canNarrow"] == true
                && !task.brief.proposal
                && !task.brief.materials.is_empty()
            {
                guard.can_narrow = true;
                anyhow::bail!(
                    "{}",
                    prepared["error"]
                        .as_str()
                        .unwrap_or("Select fewer files or shorter line ranges via reviews.")
                );
            }
            guard.blocked.lock().unwrap().push("local execution".into());
            return Ok(prepared["error"]
                .as_str()
                .unwrap_or("Local execution was not approved. No package was sent.")
                .to_owned());
        }
        progress.phase = None;
        progress.model = prepared["model"].as_str().map(str::to_owned);
        self.update(call_id, progress).await;
        let _slot = tokio::select! {
            biased;
            _ = guard.abort.cancelled() => anyhow::bail!("subagent was cancelled"),
            slot = self.acquire_slot() => slot?,
        };
        guard.started = Some(Instant::now());
        progress.status = SubagentStatus::Running;
        progress.tool_count = 1;
        progress.tool = Some("local_agent".into());
        let mut step = SubagentStep {
            call_id: progress.task_id.clone(),
            name: "local_agent".into(),
            summary: task.brief.executor.clone(),
            state: StepState::Started,
            exit_code: None,
            artifact: None,
        };
        progress.step = Some(step.clone());
        self.update(call_id, progress).await;
        let response = tokio::select! {
            biased;
            _ = guard.abort.cancelled() => anyhow::bail!("subagent was cancelled"),
            reply = self.hub.host_request(&progress.task_id, "subagent.run", json!({}), execution_deadline(&prepared)) => reply?,
        };
        progress.elapsed_ms = guard.elapsed_ms();
        let output = response["text"].as_str().filter(|s| !s.trim().is_empty());
        if task.brief.proposal {
            guard.draft_review = response["review"]
                .as_str()
                .filter(|text| !text.trim().is_empty() && text.len() <= 12 * 1024)
                .map(ToOwned::to_owned);
        }
        let failed = response["error"].is_string()
            || output.is_none()
            || (task.brief.proposal
                && (guard.draft_review.is_none() || !response["artifact"].is_string()));
        step.state = if failed {
            StepState::Failed
        } else {
            StepState::Succeeded
        };
        step.exit_code = response["exitCode"].as_i64();
        step.artifact = response["artifact"].as_str().map(str::to_owned);
        progress.step = Some(step);
        progress.tool = None;
        self.update(call_id, progress).await;
        ensure!(
            !failed,
            "{}",
            response["error"]
                .as_str()
                .unwrap_or("The local executor returned no result.")
        );
        Ok(output.unwrap().to_owned())
    }
}
