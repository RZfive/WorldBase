//! Run-scoped assignment ownership, versioned review and local leaf execution.
//! The parent is the authority. A retry rebinds the original assignment to a
//! new stream, with the same conversation, executor, tools and material set.

use super::*;
use crate::approval_review::PendingReview;
use anyhow::ensure;
use serde_json::json;
use std::time::Duration;

const MAX_ATTEMPTS: u8 = 3;

/// Shared by all levels of one root run, independently of other chats.
#[derive(Default)]
pub(super) struct Resources {
    writers: std::sync::Mutex<HashMap<String, String>>,
    invited: std::sync::Mutex<HashSet<String>>,
    demo_batch: std::sync::OnceLock<()>,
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

pub(crate) fn team_prompt(context: &ChatRunContext) -> String {
    let mut sections = vec![
        "## Parallel work with subagents · managed team".to_string(),
        format!("The user chose managed delegation. Share {} execution slots across the tree. This is a concurrency limit, not a target headcount. Derive the team shape from the actual deliverables, dependencies and verification cost. Do simple, indivisible work directly.", context.subagents.unwrap_or_default().parallelism()),
        "Use spawn_subagents for independent work. Assign direct workers and appoint leads only where a module benefits from local coordination and review. Teams may be uneven. Queue more tasks than slots as needed, use additional waves for dependencies and avoid padding, duplication or fixed group sizes. A lead may delegate once to leaf workers or implement its own module. The root owns integration and common files. Before dispatch, state the plan in the user's language with owners, dependencies, scope, acceptance and shared budget. Include description, self-contained prompt, scope and acceptance checks for each assignment. Use one writer per shared file. Never run external agents through shell or other tools. Leave commits or publication to the root with explicit user authorization.".into(),
        "You review only your direct reports. Inspect the output or independently run its check. A return is NOT a pass. Call spawn_subagents again with reviews only (in batches of up to 24), one {task_id, decision, evidence} per submission. Use accept for verified results, retry for a concrete failure (provide expected vs actual; same assignment, at most twice), or unverified for gaps. Each retry returns a NEW task_id to verify. Never reassign refused or stopped work. Surface unverified items as partial. Keep reports short with artifact references and evidence.".into(),
    ];
    if !context.subagent_executors.is_empty() {
        sections.push(format!(
            "Available local executors for leaves only: {}. Claude Code uses executor=\"claude\", Codex \"codex\", OpenCode \"opencode\". When asked to involve a worker or demonstrate delegation, give it a real assignment with spawn_subagents even for a simple task. Include scope, acceptance and zero to eight relative text-file materials. Omit system_prompt, allowed_tools and denied_tools on local leaves. {} Include no secrets or conversation history. The host handles authorization according to the current mode. Do not ask again in chat. A denied request is final.",
            context.subagent_executors.join(", "),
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
        sections.push("No local CLI is available this turn. If one is requested, explain that the user must select it in the team picker or Bot settings. Never simulate its participation or use a shell fallback.".into());
    }
    sections.join("\n")
}

/// A saved Bot roster is availability only. The host must name exactly one
/// installed executor in a fresh request before it can constrain the batch.
pub(crate) fn local_demo(context: &ChatRunContext) -> Option<(&str, usize)> {
    let count = context.subagent_demo_count.filter(|n| *n > 0)?;
    if context.subagents?.mode != SubagentMode::Team
        || context.side_chat_history.is_some()
        || context.subagent_requested_executors.len() != 1
    {
        return None;
    }
    Some((requested_executors(context).next()?, usize::from(count)))
}

fn requested_executors(context: &ChatRunContext) -> impl Iterator<Item = &str> {
    context
        .subagent_requested_executors
        .iter()
        .filter(|name| context.subagent_executors.contains(name))
        .map(String::as_str)
        .filter(|name| matches!(*name, "claude" | "codex" | "opencode"))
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
    /// Check the entire batch before opening any streams. An invalid attempt
    /// can be corrected without starting duplicate or substitute processes.
    pub(super) fn claim_demo_batch(&self, tasks: &[SubagentTaskRequest]) -> Result<()> {
        let Some((executor, count)) = local_demo(&self.context) else {
            return Ok(());
        };
        ensure!(
            tasks.len() == count && tasks.iter().all(|task| {
                task.brief.executor.as_deref() == Some(executor)
                    && task.brief.materials.is_empty()
                    && !task.brief.proposal
            }),
            "No tasks started. Send one spawn_subagents batch with exactly {count} independent text-only tasks, each with executor=\"{executor}\", scope and acceptance. No files, internal workers or substitutes."
        );
        ensure!(
            self.team.demo_batch.set(()).is_ok(),
            "The demo batch was already dispatched. Review its actual task IDs, do not start another batch."
        );
        Ok(())
    }

    pub(super) fn managed(&self) -> bool {
        self.context.subagents.unwrap_or_default().mode == SubagentMode::Team
    }

    pub(super) fn validate_assignment(&self, task: &SubagentTaskRequest) -> Result<()> {
        let brief = &task.brief;
        let executor = brief.executor.as_deref().unwrap_or("worldbase");
        if self.managed() {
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
        ensure!(
            self.managed()
                && self.context.side_chat_history.is_none()
                && self.group_collaboration.is_none()
                && self.interactive
                && self.capabilities.platform == "electron"
                && matches!(executor, "codex" | "claude" | "opencode")
                && self
                    .context
                    .subagent_executors
                    .iter()
                    .any(|s| s == executor),
            "Local executor is not enabled by the host for this run. Report the missing worker and ask the user to select it in managed delegation or Bot settings. Never run a substitute through a shell or script."
        );
        ensure!(task.system_prompt_sections.is_none() && task.allowed_tools.is_none() && task.denied_tools.is_none(),
            "A local leaf accepts only a task and a bounded material package, never custom tools or system prompts.");
        ensure!(
            brief.materials.len() <= 8
                && (!brief.proposal
                    || (self.context.subagent_proposals == Some(true)
                        && !brief.materials.is_empty())),
            "A proposal needs explicit host permission and one to eight specific files."
        );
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
            self.managed() && !self.parent_abort.is_cancelled(),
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
            reply = self.hub.host_request(&progress.task_id, "subagent.run", json!({}), Duration::from_secs(1500)) => reply?,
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
