//! A small, disposable projection of the current evidence. Never save it
//! as a new fact or feed it back into extraction. A correction, expiration,
//! scope change or deletion therefore takes effect on the next read.
use super::{compaction, ingest, lifecycle, vector, workflow};
use serde::Serialize;
use std::collections::HashSet;
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInsight {
    pub category: &'static str,
    pub basis: &'static str,
    pub scope_type: String,
    pub scope_id: String,
    pub summary: String,
    pub entry_ids: Vec<String>,
    pub evidence_count: u32,
}

const GROUP_SIZE: usize = 6;
const SUMMARY_CHARS: usize = 280;

struct Group {
    insight: MemoryInsight,
    prefix: &'static str,
}

fn topic(e: &Entry, key: Option<&str>) -> &'static str {
    if workflow::is_project_checkpoint(e) {
        return "checkpoint";
    }
    if e.memory_type == "step" {
        return "workflow";
    }
    if e.scope_type == "project" {
        return "project";
    }
    let family = key
        .and_then(|s| s.split_once(':'))
        .map(|(prefix, _)| prefix);
    match family {
        Some("communication") => "communication",
        Some("affinity" | "avoidance" | "habit") => "interests",
        Some("delivery" | "workflow" | "default") => "defaults",
        _ if e.scope_type == "user" => "personal",
        _ => "knowledge",
    }
}

fn basis(e: &Entry) -> Option<&'static str> {
    if e.lifecycle.origin == "automatic" && workflow::observed(e) {
        return (e.lifecycle.evidence_count >= 2 || e.pinned).then_some("observed");
    }
    if e.lifecycle.origin == "manual" {
        return Some("manual");
    }
    if e.lifecycle.origin == "automatic"
        && e.source_text.is_some()
        && e.tags.iter().any(|t| t == "user-stated")
    {
        return Some("stated");
    }
    e.pinned.then_some("manual")
}

/// Fold repeated predicates only when polarity, modifiers and language
/// match exactly. Never join a dislike to a like or a condition to a default.
fn subject<'a>(e: &'a Entry, basis: &str) -> (&'static str, &'a str) {
    if basis == "stated" && e.scope_type == "user" && e.memory_type == "user_trait" {
        for prefix in [
            "用户不喜欢",
            "用户喜欢",
            "用户偏好",
            "用户讨厌",
            "用户习惯",
            "用户爱吃",
            "用户爱喝",
            "User likes ",
            "User prefers ",
            "User dislikes ",
            "User hates ",
            "User loves ",
        ] {
            if let Some(object) = e.summary.strip_prefix(prefix) {
                if !object.is_empty() && !object.contains(['，', '。', '、', '；', ',', ';', '\n'])
                {
                    return (prefix, object);
                }
            }
        }
    }
    ("", &e.summary)
}

/// Input order is authoritative (pins and the relevant scope come first).
/// The projection contains bounded current statements and source ids only,
/// never details, raw chat history, paths inferred from ids, or tool traces.
pub fn memory_insights(entries: &[Entry]) -> Vec<MemoryInsight> {
    let now = vector::now_iso();
    let mut seen = HashSet::new();
    let mut groups: Vec<Group> = Vec::new();
    for original in entries.iter().take(1024) {
        if original.lifecycle.status != "active"
            || original
                .lifecycle
                .expires_at
                .as_ref()
                .is_some_and(|t| t <= &now)
            || !matches!(original.scope_type.as_str(), "user" | "agent" | "project")
            || original.scope_id.starts_with("im-")
            || original.lifecycle.restricted
            || original.summary.chars().count() > SUMMARY_CHARS
            || original.summary.trim().is_empty()
            || original.summary.contains(['\n', '\r'])
        {
            continue;
        }
        let Some(e) = ingest::for_recall(original.clone()) else {
            continue;
        };
        let Some(basis) = basis(&e) else { continue };
        if compaction::sensitive_project_recall(&e)
            || super::IdentityQuery::contains_identifier(&e)
            || ingest::permission_statement(&e.summary)
        {
            continue;
        }
        let key = lifecycle::fact_key(&e);
        let category = topic(&e, key.as_deref());
        let (prefix, object) = subject(&e, basis);
        // Retain separate items for conflicting, independently edited notes.
        // A higher-priority explicit value suppresses automatic alternatives.
        let slot = (
            e.scope_type.clone(),
            e.scope_id.clone(),
            key.unwrap_or_else(|| e.summary.clone()),
        );
        if !seen.insert(slot) && basis != "manual" {
            continue;
        }
        let candidate = groups.iter_mut().rev().find(|group| {
            let i = &group.insight;
            i.category == category
                && i.basis == basis
                && group.prefix == prefix
                && i.scope_type == e.scope_type
                && i.scope_id == e.scope_id
                && i.entry_ids.len() < GROUP_SIZE
                && category != "workflow"
                && basis != "manual"
                && i.summary.chars().count() + object.chars().count() + 3 <= SUMMARY_CHARS
        });
        if let Some(group) = candidate {
            let item = &mut group.insight;
            item.summary.push_str(if prefix.is_empty() {
                " · "
            } else if prefix.starts_with("User ") {
                ", "
            } else {
                "、"
            });
            item.summary.push_str(object);
            item.entry_ids.push(e.id);
            item.evidence_count = item
                .evidence_count
                .saturating_add(e.lifecycle.evidence_count);
        } else {
            groups.push(Group {
                prefix,
                insight: MemoryInsight {
                    category,
                    basis,
                    scope_type: e.scope_type,
                    scope_id: e.scope_id,
                    summary: e.summary,
                    entry_ids: vec![e.id],
                    evidence_count: e.lifecycle.evidence_count,
                },
            });
        }
    }
    groups.into_iter().map(|group| group.insight).collect()
}
