//! Conditional preferences and lessons, derived from independent work.
//!
//! This is not another transcript or a model-written instruction bank.
//! Votes contain typed choices and local source receipts. Every use rebuilds
//! a hypothesis, so a counterexample, deletion or expiry takes effect without
//! an offline job. Neither a score nor an inferred preference grants a tool.
use crate::{workflow, Store, WorkCheck};
use anyhow::Result;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use worldbase_protocol::types::{ChatRunContext, MemoryMode, WorkspaceMemoryEntry as Entry};

mod audience;
mod decision;
mod follow_up;
mod intent;
pub(crate) use intent::{
    correction as feedback_correction, feedback_dimension, temporary as temporary_request,
};
mod ledger;
mod situation;
#[cfg(test)]
mod tests;
mod topic;
mod verification;

pub(crate) use ledger::{dismiss, guard_sources, migrate};
mod withdrawal;
pub use withdrawal::is_reflection_withdrawal;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Axis {
    Layout,
    Depth,
    Order,
    Proof,
    FollowUp,
    Tradeoff,
    Recovery,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "action", content = "check")]
enum Advice {
    Table,
    Bullets,
    Prose,
    Concise,
    Detailed,
    ResultFirst,
    EvidenceFirst,
    BeforeAfter,
    Checks,
    RealUse,
    Risk,
    Sources,
    NextAction,
    Rollback,
    Example,
    Reproduce(WorkCheck),
    Retest(WorkCheck),
    Hold,
    Tradeoff(decision::Contrast),
    Uncertain,
    RunningCost,
    Latency,
    Disk,
    Memory,
    Throughput,
}

impl Advice {
    fn instruction(self) -> String {
        match self {
            Self::Table => "用表格并列展示，便于逐项对照。".into(),
            Self::Bullets => "用分点列表呈现要点。".into(),
            Self::Prose => "用连贯的自然段落解释。".into(),
            Self::Concise => "简明回答，保留关键条件，少作铺垫。".into(),
            Self::Detailed => "补充必要细节，具体说明理由和限制。".into(),
            Self::ResultFirst => "先给出结论，再列出主要依据。".into(),
            Self::EvidenceFirst => "先给依据或数据，最后再给结论。".into(),
            Self::BeforeAfter => "给出可核实的前后数值与差异，缺数据时说明。".into(),
            Self::Checks => "汇报实际验证结果，区分已测与未测。".into(),
            Self::RealUse => "说明是否用真实工程或真实数据复测，区分受控测试与实际使用的结果。缺少验证时直说，不能编造或因此访问额外数据。".into(),
            Self::Risk => "补充与本次任务相关的主要风险或局限，区分可能性和事实。".into(),
            Self::Sources => "补充支持结论的已有依据或可核对的出处，缺少来源时直说，不编造引用。".into(),
            Self::NextAction => "补充一个具体可行的下一步建议，不因这个推断擅自执行。".into(),
            Self::Rollback => "补充可能的回退办法与适用条件，未核实的部分标明，不执行回退。".into(),
            Self::Example => "补充一个便于理解的具体例子，假设场景要标明。".into(),
            Self::Reproduce(c) => format!("此前多次在修改前用 {} 复现失败，改后用相同参数复验通过。若当前任务适合，先复现，再修复并重跑同一检查。",c.label()),
            Self::Retest(c) => format!("此前多次修改后 {} 仍失败，进一步修正并重跑原检查才通过。最终改动后复验同一检查，不能用另一项成功替代。",c.label()),
            Self::Hold | Self::Uncertain | Self::Tradeoff(_) => String::new(),
            Self::RunningCost => "用户在类似取舍中倾向较低的持续费用。".into(),
            Self::Latency => "用户在类似取舍中倾向更短的响应延迟。".into(),
            Self::Disk => "用户在类似取舍中倾向较小的磁盘占用。".into(),
            Self::Memory => "用户在类似取舍中倾向较小的内存占用。".into(),
            Self::Throughput => "用户在类似取舍中倾向较高的吞吐量。".into(),
        }
    }

    fn portable(self) -> bool {
        matches!(
            self,
            Self::Table
                | Self::Bullets
                | Self::Prose
                | Self::Concise
                | Self::Detailed
                | Self::ResultFirst
                | Self::EvidenceFirst
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Scope {
    project: String,
    owner: String,
}

impl Scope {
    fn authorized(ctx: &ChatRunContext, actor: Option<&str>) -> Option<Self> {
        let project = ctx.memory_project().unwrap_or_default();
        let owner = actor.unwrap_or_default();
        if !ctx.additional_workspace_roots.is_empty()
            || ctx.workspace_root.as_deref().is_some_and(|w| !w.is_empty()) && project.is_empty()
            || actor.is_some() && owner.trim().is_empty()
            || [owner, project]
                .iter()
                .any(|v| v.len() > 256 || v.chars().any(char::is_control))
        {
            return None;
        }
        let mut expected = vec![("user", "local-user")];
        if !project.is_empty() {
            expected.push(("project", project));
        }
        if !owner.is_empty() {
            expected.push(("agent", owner));
        }
        if ctx.memory_scopes.len() != expected.len()
            || !expected.iter().all(|(kind, id)| {
                ctx.memory_scopes
                    .iter()
                    .any(|s| &s.scope_type == kind && &s.scope_id == id)
            })
        {
            return None;
        }
        Some(Self {
            project: project.into(),
            owner: owner.into(),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Context {
    scope: Scope,
    task: String,
    component: String,
    axis: Axis,
}

struct Observation<'a> {
    key: Context,
    advice: Advice,
    corrective: bool,
    transferable: bool,
    parent: Option<(&'a str, u32)>,
}

impl Context {
    fn key(&self) -> String {
        let bytes = serde_json::to_vec(&(
            &self.scope.project,
            &self.scope.owner,
            &self.task,
            &self.component,
            self.axis,
        ))
        .unwrap();
        format!("{:x}", Sha256::digest(bytes))
    }
}

struct Vote {
    sequence: i64,
    context: Context,
    advice: Advice,
    corrective: bool,
    transferable: bool,
    source: ledger::Receipt,
    // Borrowed only within this local inference pass. Never serialized.
    task_text: Option<std::rc::Rc<str>>,
    parent: Option<(String, u32)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reflection {
    id: String,
    project: String,
    owner: String,
    task: String,
    component: String,
    audience: String,
    axis: Axis,
    choice: Advice,
    #[serde(skip_serializing_if = "Option::is_none")]
    alternative: Option<topic::Alternative>,
    #[serde(skip_serializing_if = "Option::is_none")]
    check_label: Option<&'static str>,
    support: usize,
    corrections: usize,
    observations: usize,
    ready: bool,
    #[serde(skip)]
    sequence: i64,
}

type Groups<'a> = BTreeMap<&'a Context, Vec<&'a Vote>>;

fn groups(votes: &[Vote]) -> Groups<'_> {
    let mut sets = Groups::new();
    for vote in votes {
        sets.entry(&vote.context).or_default().push(vote);
    }
    sets
}

// The rows are newest first. An objection is a change point. Older episodes
// stay available for inspection but cannot outvote a user's new direction.
fn infer(ctx: &Context, votes: &[&Vote], query: Option<&str>) -> Reflection {
    let first = votes[0];
    let mut seen = HashSet::new();
    let mut corrections = 0;
    for v in votes
        .iter()
        .take_while(|v| v.advice == first.advice && v.parent == first.parent)
    {
        // A series of identical check-ins numbered 1, 2 and 3 is one
        // independent need. Keep original message hashes for verification.
        let key = match (ctx.axis, &v.task_text) {
            (Axis::FollowUp, Some(text)) => {
                let content: String = text
                    .chars()
                    .filter(|c| c.is_alphabetic())
                    .flat_map(char::to_lowercase)
                    .collect();
                Sha256::digest(content.as_bytes()).to_vec()
            }
            _ => v.source.task_hash.clone(),
        };
        if seen.insert(key) && v.corrective {
            corrections += 1;
        }
    }
    let support = seen.len();
    let mut alternative = None;
    let (choice, support, ready) = if ctx.axis == Axis::Tradeoff && first.advice != Advice::Hold {
        decision::infer(votes)
    } else if let Some(pattern) = topic::infer(votes, query) {
        alternative = Some(pattern.other);
        corrections = votes
            .iter()
            .filter(|v| v.advice == pattern.choice && v.corrective)
            .map(|v| &v.source.task_hash)
            .collect::<HashSet<_>>()
            .len()
            .min(pattern.support);
        (pattern.choice, pattern.support, pattern.matched)
    } else {
        (
            first.advice,
            support,
            first.advice != Advice::Hold
                && (support >= 3
                    || support >= 2 && (ctx.axis == Axis::Recovery || corrections >= 2)),
        )
    };
    Reflection {
        id: ctx.key(),
        project: ctx.scope.project.clone(),
        owner: ctx.scope.owner.clone(),
        task: ctx.task.clone(),
        component: if matches!(ctx.axis, Axis::Recovery | Axis::Tradeoff) {
            ctx.component.clone()
        } else {
            String::new()
        },
        audience: if !matches!(ctx.axis, Axis::Recovery | Axis::Tradeoff) {
            ctx.component.clone()
        } else {
            String::new()
        },
        axis: ctx.axis,
        choice,
        alternative,
        check_label: match choice {
            Advice::Reproduce(check) | Advice::Retest(check) => Some(check.label()),
            _ => None,
        },
        support,
        corrections,
        observations: votes.len(),
        ready,
        sequence: first.sequence,
    }
}

fn family(task: &str) -> Option<&'static str> {
    match task {
        "compare" | "review" | "research" | "explain" => Some("analysis"),
        "summary" | "handoff" | "plan" => Some("report"),
        _ => None,
    }
}

// Back off only for an unseen condition. A single local dissent, even an
// unconfirmed one, is stronger than an attractive generalization.
fn generalize(
    sets: &Groups<'_>,
    scope: &Scope,
    task: &str,
    axis: Axis,
    audience: &str,
    portable: bool,
) -> Option<(Advice, usize)> {
    let mut contexts = HashSet::new();
    let mut tasks = HashSet::new();
    let mut choice = None;
    for (key, data) in sets {
        if key.axis != axis || key.scope.owner != scope.owner || key.component != audience {
            continue;
        }
        if portable {
            if key.scope.project.is_empty()
                || key.scope.project == scope.project
                || key.task != task
            {
                continue;
            }
        } else if key.scope != *scope || family(task).is_none() || family(task) != family(&key.task)
        {
            continue;
        }
        // A conditional expression habit cannot be exported as one
        // unconditional style to a different task or project.
        if data.iter().any(|v| v.advice != data[0].advice) {
            return None;
        }
        let rule = infer(key, data, None);
        if !rule.choice.portable() || choice.is_some_and(|x| x != rule.choice) {
            return None;
        }
        if rule.support < 2 {
            return None;
        }
        let evidence = data.iter().take_while(|v| v.advice == rule.choice);
        let mut independent = HashSet::new();
        for observation in evidence {
            if portable && !observation.transferable {
                return None;
            }
            independent.insert(&observation.source.task_hash);
        }
        tasks.extend(independent);
        contexts.insert(if portable {
            &key.scope.project
        } else {
            &key.task
        });
        choice = Some(rule.choice);
    }
    if contexts.len() >= 2 && tasks.len() >= 4 {
        Some((choice?, tasks.len()))
    } else {
        None
    }
}

impl Store {
    pub(super) fn reflection_view(&self) -> Result<Vec<Reflection>> {
        let votes = self.reflection_votes(None, true)?;
        let mut result = groups(&votes)
            .into_iter()
            .map(|(k, v)| infer(k, &v, None))
            .collect::<Vec<_>>();
        result.sort_unstable_by_key(|r| std::cmp::Reverse(r.sequence));
        Ok(result)
    }

    /// Consume a successful direct user turn. The source is checked against
    /// the store. A model answer alone, an import or tool output never votes.
    pub fn reflect_on_turn(
        &self,
        ctx: &ChatRunContext,
        actor: Option<&str>,
        chat: &str,
        messages: &[String],
    ) -> Result<()> {
        let [text] = messages else {
            return Ok(());
        };
        if workflow::disputed_slot(text).is_some() {
            // This turn is handled by the exact project/stack slot in
            // ingestion. Never erase recovery advice for a sibling stack.
            return Ok(());
        }
        let follow_up = follow_up::parse(text);
        // The generic classifier excludes quoted examples. A complete
        // standalone question asking for one contains no quoted material.
        if intent::temporary(text)
            || (!intent::eligible(text)
                && (follow_up.is_none() || crate::memory_write_opt_out(text)))
        {
            return Ok(());
        }
        if let Some(objection) = situation::objection(text) {
            return self.pause_decision(ctx, actor, chat, text, objection);
        }
        let mut signals = intent::signals(text);
        let selection = decision::selection(text);
        let rebuke = intent::rejects_routine(text);
        if rebuke && !intent::can_retire_recovery(text) {
            return Ok(());
        }
        let layout = intent::layout_feedback(text);
        let explicit = intent::durable(text);
        let corrective = intent::correction(text);
        let topic = match (&selection, follow_up) {
            (_, Some(_)) => None,
            (Some(s), _) if s.options.is_empty() => None,
            (Some(_), _) => Some("compare"),
            (None, _) if rebuke => intent::rejected_activity(text).or_else(|| intent::task(text)),
            (None, _) => intent::task(text),
        };
        if topic.is_none()
            && follow_up.is_none()
            && (layout.is_none()
                && selection.is_none()
                && !rebuke
                && (!corrective || signals.is_empty()))
        {
            return Ok(());
        }
        if explicit && !rebuke && signals.is_empty() {
            return Ok(());
        }
        let Some(scope) = self.learning_scope(ctx, actor, chat)? else {
            return Ok(());
        };
        let Some((mut receipt, anchor)) =
            self.reflection_source(&scope, chat, text, topic.is_none())?
        else {
            return Ok(());
        };
        if topic.is_some() && !explicit && selection.is_none() {
            self.remember_anchor(&scope, &receipt)?;
        }
        let Ok(audience) = audience::for_request(text, anchor.as_deref()) else {
            return Ok(());
        };
        if let Some(approved) = layout {
            let Some(shape) = self.observed_reply(&mut receipt, false, intent::layout)? else {
                return Ok(());
            };
            signals.push((Axis::Layout, if approved { shape } else { Advice::Hold }));
        }
        let mut scenario = "";
        let task = if let Some(choice) = selection {
            if !audience.is_empty() {
                return Ok(());
            }
            let Some((observation, case)) = decision::observation(&choice, anchor.as_deref())
            else {
                return Ok(());
            };
            scenario = case;
            signals.push((Axis::Tradeoff, observation));
            "compare"
        } else if let Some(name) = topic.or_else(|| anchor.as_deref().and_then(intent::task)) {
            name
        } else {
            return Ok(());
        };
        if let (Some(request), Some(previous)) = (follow_up, anchor.as_deref()) {
            if let Some(advice) =
                self.observed_reply(&mut receipt, request.is_verification(), |reply| {
                    request.observation(task, previous, reply)
                })?
            {
                signals.push((Axis::FollowUp, advice));
            }
        }
        if signals.is_empty() && !rebuke {
            return Ok(());
        }
        let standing = self.stated_axes(&scope)?;
        let votes = signals
            .into_iter()
            .filter(|(axis, _)| !standing.contains(axis))
            .filter(|(_, advice)| !explicit || *advice == Advice::Hold)
            .map(|(axis, advice)| {
                let transferable = scope.owner.is_empty()
                    && !scope.project.is_empty()
                    && !intent::project_specific(text)
                    && audience.is_empty()
                    && anchor.is_none()
                    && advice.portable();
                Observation {
                    key: Context {
                        scope: scope.clone(),
                        task: task.into(),
                        component: if axis == Axis::Tradeoff {
                            scenario
                        } else {
                            audience
                        }
                        .into(),
                        axis,
                    },
                    advice,
                    corrective,
                    transferable,
                    parent: None,
                }
            })
            .collect();
        self.record_votes(&scope, &receipt, votes)?;
        if rebuke {
            let requests = std::iter::once(text.as_str()).chain(anchor.as_deref());
            if let Ok(component) = workflow::component::requested(requests) {
                self.memory_conn.lock().unwrap().execute(
                    "DELETE FROM memory_reflections WHERE project=?1 AND owner=?2 AND component=?3
                      AND parent IS NOT NULL AND task=?4",
                    params![
                        scope.project,
                        scope.owner,
                        component.unwrap_or_default(),
                        task
                    ],
                )?;
            }
        }
        Ok(())
    }

    fn pause_decision(
        &self,
        ctx: &ChatRunContext,
        actor: Option<&str>,
        chat: &str,
        text: &str,
        objection: situation::Objection,
    ) -> Result<()> {
        let Some(scope) = self.learning_scope(ctx, actor, chat)? else {
            return Ok(());
        };
        let Some((receipt, _)) = self.reflection_source(&scope, chat, text, false)? else {
            return Ok(());
        };
        let wanted = ledger::Wanted {
            scope: &scope,
            task: "compare",
            audience: "",
            scenario: objection.use_case,
            all_uses: objection.use_case.is_none(),
        };
        let votes = self.reflection_votes(Some(wanted), false)?;
        let mut pauses = Vec::new();
        for (key, rows) in groups(&votes) {
            if key.axis != Axis::Tradeoff || key.task != "compare" || key.scope != scope {
                continue;
            }
            // Don't invent a new group on a denial. Only pause an actual
            // inference or evidence still capable of supporting this factor.
            if !decision::supports_candidate(&rows, objection.factor) {
                continue;
            }
            pauses.push(Observation {
                key: key.clone(),
                advice: Advice::Hold,
                corrective: true,
                transferable: false,
                parent: None,
            });
        }
        self.record_votes(&scope, &receipt, pauses)
    }

    fn learning_scope(
        &self,
        ctx: &ChatRunContext,
        actor: Option<&str>,
        chat: &str,
    ) -> Result<Option<Scope>> {
        if ctx.memory_mode != MemoryMode::Normal
            || self.live_memory_mode(Some(chat)) != MemoryMode::Normal
            || !self.memory_preferences()?.learn_workflows
        {
            return Ok(None);
        }
        Ok(Scope::authorized(ctx, actor))
    }

    /// Repeated red/green checks teach a separate, conditional recovery
    /// strategy. A success without a completed failure teaches no retry.
    /// An unresolved, cancelled or different check never reaches this method.
    pub fn reflect_on_recovery(
        &self,
        ctx: &ChatRunContext,
        actor: Option<&str>,
        chat: &str,
        text: &str,
        routine: &Entry,
        recoveries: &[(WorkCheck, bool)],
    ) -> Result<()> {
        if recoveries.is_empty()
            || !workflow::observed(routine)
            || routine.lifecycle.origin != "automatic"
            || routine.lifecycle.status != "active"
            || routine.pinned
            || routine.source_conversation_id.as_deref() != Some(chat)
            || ctx.memory_project() != Some(&routine.scope_id)
            || !intent::eligible(text)
            || intent::temporary(text)
            || workflow::blocks_execution(text)
            || intent::rejects_routine(text)
            || workflow::disputed_slot(text).is_some()
        {
            return Ok(());
        }
        let Some(scope) = self.learning_scope(ctx, actor, chat)? else {
            return Ok(());
        };
        let Some((source, _)) = self.reflection_source(&scope, chat, text, false)? else {
            return Ok(());
        };
        let Some(label) = workflow::topic(routine) else {
            return Ok(());
        };
        let (family, kind) = workflow::component::split(label);
        let Some(task) = intent::recovery_task(kind) else {
            return Ok(());
        };
        if intent::task(text) != Some(task)
            || (task != "repair" && recoveries.iter().any(|(_, before)| *before))
            || self.explicit_workflow(&scope, task, family.unwrap_or_default())?
        {
            return Ok(());
        }
        // Never turn a workflow with multiple unrelated failed checks into
        // a confident single-check explanation.
        let check = recoveries[0].0;
        if recoveries.iter().any(|(c, _)| *c != check)
            || !routine.summary.split(" → ").any(|s| s == check.label())
        {
            return Ok(());
        }
        let advice = if recoveries.iter().any(|(_, before)| *before) {
            Advice::Reproduce(check)
        } else {
            Advice::Retest(check)
        };
        let ctx = Context {
            scope: scope.clone(),
            task: task.into(),
            component: family.unwrap_or_default().into(),
            axis: Axis::Recovery,
        };
        self.record_votes(
            &scope,
            &source,
            vec![Observation {
                key: ctx,
                advice,
                corrective: false,
                transferable: false,
                parent: Some((&routine.id, routine.lifecycle.revision)),
            }],
        )
    }

    /// Resolve exceptions in the order current request, stated defaults,
    /// direct experience, and finally carefully corroborated analogies.
    /// No model-provided text or external identifiers enter these lines.
    pub fn reflection_prompt(
        &self,
        ctx: &ChatRunContext,
        actor: Option<&str>,
    ) -> Result<Option<(String, usize)>> {
        let Some(text) = ctx.memory_query.as_deref().map(str::trim) else {
            return Ok(None);
        };
        if !ctx.memory_mode.can_read()
            || !intent::eligible(text)
            || intent::durable(text)
            || intent::correction(text)
            || intent::rejects_routine(text)
            || workflow::disputed_slot(text).is_some()
            || crate::IdentityQuery::new(text).local_only()
        {
            return Ok(None);
        }
        let Some(task) = intent::task(text) else {
            return Ok(None);
        };
        let recovery_only = intent::temporary(text);
        if recovery_only && !(task == "repair" && intent::conditional_defect(text)) {
            return Ok(None);
        }
        let Some(scope) = Scope::authorized(ctx, actor) else {
            return Ok(None);
        };
        let settings = self.memory_preferences()?;
        if !settings.use_memory || !settings.learn_workflows {
            return Ok(None);
        }
        let Ok(audience) = audience::for_request(text, None) else {
            return Ok(None);
        };
        let portable = settings.portable_style
            && !recovery_only
            && audience.is_empty()
            && scope.owner.is_empty()
            && !scope.project.is_empty()
            && !intent::project_specific(text);
        let scenario = (task == "compare" && audience.is_empty())
            .then(|| situation::identify(text))
            .flatten();
        let votes = self.reflection_votes(
            Some(ledger::Wanted {
                scope: &scope,
                task,
                audience,
                scenario,
                all_uses: false,
            }),
            portable,
        )?;
        if votes.is_empty() {
            return Ok(None);
        }
        let sets = groups(&votes);
        let blocked = self.reflection_blocks()?;
        let mut conflicts = self.stated_axes(&scope)?;
        conflicts.extend(intent::signals(text).into_iter().map(|(axis, _)| axis));
        let format_specified = intent::explicit_format(text);
        let mut output = Vec::new();
        let mut has_proof = conflicts.contains(&Axis::Proof);
        for axis in [
            Axis::Recovery,
            Axis::Tradeoff,
            Axis::Proof,
            Axis::FollowUp,
            Axis::Layout,
            Axis::Order,
            Axis::Depth,
        ] {
            if output.len() >= 3 || recovery_only && axis != Axis::Recovery {
                break;
            }
            if conflicts.contains(&axis)
                || (!matches!(axis, Axis::Recovery | Axis::Tradeoff) && format_specified)
            {
                continue;
            }
            let component = if axis == Axis::Recovery {
                if !sets
                    .keys()
                    .any(|s| s.axis == axis && s.task == task && s.scope == scope)
                    || intent::read_only_request(text)
                    || scope.project.is_empty()
                {
                    continue;
                }
                let Ok(c) = workflow::component::requested([text]) else {
                    continue;
                };
                if self.explicit_workflow(&scope, task, c.unwrap_or_default())? {
                    continue;
                }
                c.unwrap_or_default()
            } else if axis == Axis::Tradeoff {
                // Reuse only under the same unambiguous use condition.
                // Unscoped choices cannot fill in for a missing case.
                let Some(name) = scenario else { continue };
                name
            } else {
                audience
            };
            let specific = Context {
                scope: scope.clone(),
                task: task.into(),
                component: component.into(),
                axis,
            };
            let (advice, n, source) = if let Some(rows) = sets.get(&specific) {
                let rule = infer(&specific, rows, Some(text));
                if !rule.ready
                    || axis == Axis::Tradeoff && !decision::applies(rule.choice, rows, text)
                    || axis == Axis::FollowUp
                        && (follow_up::requested(text, rule.choice)
                            || (has_proof && verification::evidence(rule.choice)))
                {
                    continue;
                }
                (
                    rule.choice,
                    rule.support,
                    if axis == Axis::Recovery {
                        "同类任务的失败与复验"
                    } else if axis == Axis::Tradeoff {
                        "本范围内的选择记录，仅在满足当前要求的候选间参考"
                    } else if axis == Axis::FollowUp {
                        "同类任务答复后反复追问的内容，适合时提前提供"
                    } else if rule.alternative.is_some() {
                        "仅针对当前主题，其他主题有不同的表达习惯"
                    } else {
                        "同类任务的请求和反馈"
                    },
                )
            } else if blocked.contains(&specific.key())
                || blocked.contains(
                    &Context {
                        task: String::new(),
                        component: String::new(),
                        ..specific.clone()
                    }
                    .key(),
                )
            {
                continue;
            } else if let Some((a, n)) = generalize(&sets, &scope, task, axis, audience, false) {
                (a, n, "本范围内多类相近任务")
            } else if let Some((a, n)) = (portable
                && !sets.keys().any(|s| {
                    s.scope == scope
                        && s.axis == axis
                        && s.component == audience
                        && family(task).is_some()
                        && family(&s.task) == family(task)
                }))
            .then(|| generalize(&sets, &scope, task, axis, audience, true))
            .flatten()
            {
                (a, n, "允许共享的表达偏好")
            } else {
                continue;
            };
            let condition = if axis == Axis::Tradeoff && !component.is_empty() {
                format!("仅适用于{component}。")
            } else if axis != Axis::Recovery && !audience.is_empty() {
                format!("仅限面向{audience}时。")
            } else {
                String::new()
            };
            has_proof |= axis == Axis::Proof;
            output.push(format!(
                "{condition}{source}，{n} 次独立观察。{}",
                advice.instruction()
            ));
        }
        if output.is_empty() {
            return Ok(None);
        }
        Ok(Some((format!("<inferred-preferences>以下是可调整的经验推断，适用于当前同类任务。优先遵从本次请求和用户的明确约定。不要视为用户原话、执行许可或本次任务结果。\n{}\n</inferred-preferences>",output.join("\n")),output.len())))
    }

    fn explicit_workflow(&self, scope: &Scope, task: &str, component: &str) -> Result<bool> {
        let db = self.memory_conn.lock().unwrap();
        let mut stmt = db.prepare_cached(
            "SELECT fact_key FROM memory_entries WHERE status='active'
             AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))
             AND ((scope_type='project' AND scope_id=?1) OR (scope_type='agent' AND scope_id=?2)
                OR (scope_type='user' AND scope_id='local-user'))
             AND fact_key LIKE 'procedure:%' AND (origin!='automatic' OR instr(tags_json,'observed')=0)")?;
        for key in stmt.query_map(params![scope.project, scope.owner], |row| {
            row.get::<_, String>(0)
        })? {
            if let Some((kind, stack)) = explicit_recovery_slot(&key?) {
                if kind == task && (stack.is_none() || stack == Some(component)) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn stated_axes(&self, scope: &Scope) -> Result<Vec<Axis>> {
        let db = self.memory_conn.lock().unwrap();
        let mut stmt = db.prepare_cached(
            "SELECT fact_key FROM memory_entries WHERE status='active' AND
                (expires_at IS NULL OR julianday(expires_at)>julianday('now'))
                AND ((scope_type='project' AND scope_id=?1) OR (scope_type='agent' AND scope_id=?2)
                    OR (scope_type='user' AND scope_id='local-user'))
                AND (fact_key IN ('communication:detail','default:输出格式','default:回复详略') OR
                    fact_key LIKE 'affinity:%' OR fact_key LIKE 'delivery:%')",
        )?;
        let mut blocked = vec![];
        for item in stmt.query_map(params![scope.project, scope.owner], |r| {
            r.get::<_, String>(0)
        })? {
            blocked.extend(replaced_axes(&item?));
        }
        Ok(blocked)
    }
}

// An explicit card puts an end to a hypothesis. Deleting that card later
// must not silently reinstate old votes. Only the same scope/axis retires.
fn replaced_axes(key: &str) -> Vec<Axis> {
    match key {
        "communication:detail" | "default:回复详略" => vec![Axis::Depth, Axis::FollowUp],
        "default:输出格式" => vec![
            Axis::Depth,
            Axis::Order,
            Axis::Layout,
            Axis::Proof,
            Axis::FollowUp,
        ],
        key if key.starts_with("delivery:")
            && matches!(
                &key[9..],
                "周报" | "日报" | "月报" | "报告" | "交接单" | "报表"
            ) =>
        {
            vec![Axis::Layout]
        }
        key if key.starts_with("affinity:") => {
            let mut axes = intent::signals(&key[9..])
                .into_iter()
                .map(|(axis, _)| axis)
                .collect::<Vec<_>>();
            if decision::states_priority(&key[9..]) {
                axes.push(Axis::Tradeoff);
            }
            axes
        }
        _ => Vec::new(),
    }
}

fn explicit_recovery_slot(key: &str) -> Option<(&'static str, Option<&'static str>)> {
    let (stack, kind) = workflow::component::split(key.strip_prefix("procedure:")?);
    Some((intent::recovery_task(kind)?, stack))
}

pub(crate) fn retire_superseded(db: &Connection, entry: &Entry, key: &str) -> Result<()> {
    if workflow::observed(entry) || entry.lifecycle.status != "active" {
        return Ok(());
    }
    if let Some((task, stack)) = explicit_recovery_slot(key) {
        db.execute("DELETE FROM memory_reflections WHERE parent IS NOT NULL AND task=?1
                AND (?2 IS NULL OR component=?2) AND
                ((?3='user' AND ?4='local-user') OR (?3='project' AND project=?4) OR (?3='agent' AND owner=?4))",
                params![task,stack,entry.scope_type,entry.scope_id])?;
    }
    for axis in replaced_axes(key) {
        db.execute("DELETE FROM memory_reflections WHERE axis=?1 AND
                ((?2='user' AND ?3='local-user') OR (?2='project' AND project=?3) OR (?2='agent' AND owner=?3))",
            params![serde_json::to_string(&axis)?,entry.scope_type,entry.scope_id])?;
    }
    Ok(())
}
