//! Conservative extraction of explicit user preference statements. Questions,
//! examples, quotations and hypothetical instructions are not personal facts.
//! Design §12 M0: assistant replies are not an extraction source at all, so
//! there is deliberately no knowledge/recall-report channel here.

mod preferences;
mod provided;
pub(crate) use provided::supplied_text;
pub(crate) mod rules;
pub use preferences::selected_statement;
pub(crate) use preferences::{
    explicit_preferences, manual_preference, permission_statement, preference_changes,
    preference_key, project_convention, project_preference_key, resident_preference,
    storage_opt_out, PreferenceChange,
};
use worldbase_protocol::types::WorkspaceMemoryEntry;

pub(crate) fn preference_value(entry: &WorkspaceMemoryEntry) -> std::borrow::Cow<'_, str> {
    if entry.lifecycle.origin == "manual" {
        if let Some(value) = manual_preference(&entry.summary) {
            return value.into();
        }
    }
    entry.summary.as_str().into()
}

// The retired automatic knowledge extractor used these two tags and copied
// the user turn into source_text or up to 600 response characters into details.
fn legacy_insight(entry: &WorkspaceMemoryEntry) -> bool {
    entry.memory_type == "knowledge"
        && entry.tags.iter().any(|tag| tag == "knowledge")
        && entry.tags.iter().any(|tag| tag == "insight")
}

// Older IM replies wrote external senders' preferences as the local user.
// The origin is known but their identity cannot be reconstructed safely.
pub(crate) fn legacy_im_entry(entry: &WorkspaceMemoryEntry) -> bool {
    entry.scope_type == "user"
        && entry.scope_id == "local-user"
        && entry
            .source_session_id
            .as_deref()
            .is_some_and(|id| id.starts_with("im_"))
}

/// The settings UI keeps access to the original record. Never pass legacy
/// transcript copies to model prompts, embedding jobs or memory compaction.
pub fn model_memory_details(entry: &WorkspaceMemoryEntry) -> Option<&str> {
    if legacy_insight(entry)
        || (entry.memory_type == "user_trait"
            && (entry.source_text.is_some() || entry.tags.iter().any(|tag| tag == "preference")))
    {
        return None;
    }
    entry.details.as_deref()
}

/// A step edit names the operation to retire as well as the replacement.
/// Keep that instruction for local audit, but only give a model the current
/// sequence. The synthesized sequence must never be attributed as a quote.
pub fn model_memory_quote(entry: &WorkspaceMemoryEntry) -> Option<&str> {
    if legacy_insight(entry)
        || (entry.lifecycle.origin == "automatic" && rules::amend::from_entry(entry).is_some())
    {
        return None;
    }
    entry.source_text.as_deref()
}

pub(crate) fn contains_placeholder(entry: &WorkspaceMemoryEntry) -> bool {
    [&entry.title, &entry.summary]
        .into_iter()
        .chain(entry.tags.iter())
        .chain(entry.details.iter())
        .chain(entry.source_text.iter())
        .any(|v| worldbase_privacy::has_unresolved_mask(v))
}

/// Catalog-only hint, computed from the fields that can actually reach a model.
pub fn memory_needs_repair(entry: &WorkspaceMemoryEntry) -> bool {
    [&entry.title, &entry.summary]
        .into_iter()
        .chain(entry.tags.iter())
        .map(String::as_str)
        .chain(model_memory_details(entry))
        .chain(
            entry
                .source_text
                .as_deref()
                .filter(|_| !legacy_insight(entry)),
        )
        .any(worldbase_privacy::has_unresolved_mask)
}

/// Some hosts derive a title by taking the first 24 or 60 characters.
/// Keep the stored title intact. Omit any partial credential in model copies.
pub(crate) fn model_memory_title(title: &str, summary: &str) -> Option<String> {
    let prefix = title.trim_end_matches('…');
    if prefix.is_empty() || prefix.len() >= summary.len() || !summary.starts_with(prefix) {
        return None;
    }
    let excerpt = worldbase_privacy::memory_excerpt(summary, prefix.chars().count());
    (!excerpt.starts_with(prefix)).then_some(excerpt)
}

/// Older builds copied the entire user turn to every extracted preference.
/// Keep the local record intact, but authorize only an exact supporting quote
/// for model-facing reads (including tool calls and semantic results).
pub(crate) fn for_recall(entry: WorkspaceMemoryEntry) -> Option<WorkspaceMemoryEntry> {
    if entry.lifecycle.status == "trace_archived" || super::traces::unverified(&entry) {
        return None;
    }
    if entry.memory_type == "step"
        && entry.lifecycle.origin == "automatic"
        && !entry.pinned
        && !entry.tags.iter().any(|t| t == "standing-rule")
        && (entry.lifecycle.evidence_count < 2 || entry.tags.iter().any(|tag| tag == "tools"))
    {
        return None;
    }
    validated(entry)
}

pub(crate) fn validated(mut entry: WorkspaceMemoryEntry) -> Option<WorkspaceMemoryEntry> {
    if entry.lifecycle.restricted || legacy_im_entry(&entry) || memory_needs_repair(&entry) {
        return None;
    }
    if let Some(title) = model_memory_title(&entry.title, &entry.summary) {
        entry.title = title;
    }
    if model_memory_details(&entry).is_none() {
        entry.details = None;
    }
    if legacy_insight(&entry) {
        entry.source_text = None;
    }
    if let Some(predicate) = entry.lifecycle.source_predicate.as_deref() {
        if entry.scope_type != "user"
            || entry.memory_type != "user_trait"
            || !entry.tags.iter().any(|t| t == "user-stated")
            || preferences::item_fact(predicate, entry.source_text.as_deref()?)? != entry.summary
        {
            return None;
        }
        return Some(entry);
    }
    if entry.lifecycle.origin == "automatic" && entry.tags.iter().any(|tag| tag == "standing-rule")
    {
        let r = rules::supported_rule(&entry)?;
        if r.summary() != entry.summary
            || (r.kind == rules::Kind::Workflow) != (entry.memory_type == "step")
            || (r.kind == rules::Kind::Checkpoint) != rules::checkpoint(&entry)
        {
            return None;
        }
        return Some(entry);
    }
    if entry.lifecycle.origin == "automatic" && entry.tags.iter().any(|tag| tag == "ai-selected") {
        let source = entry.source_text.as_deref()?;
        if super::clean_memory_value(source) != entry.summary
            || selected_statement(source, source, &entry.scope_type).is_none()
        {
            return None;
        }
        return Some(entry);
    }
    if entry.memory_type != "user_trait" {
        return Some(entry);
    }
    if let Some(source) = entry.source_text.take() {
        entry.source_text = explicit_preferences(&source)
            .into_iter()
            .find(|(fact, sentence)| {
                super::clean_memory_value(fact) == entry.summary
                    || preferences::matches_legacy_summary(sentence, &entry.summary)
            })
            .map(|(_, sentence)| sentence.to_owned());
        // Older automatic titles and summaries could themselves span multiple
        // sentences. Never send such a record when it fails revalidation.
        if entry.source_text.is_none() && entry.tags.iter().any(|tag| tag == "user-stated") {
            return None;
        }
    }
    Some(entry)
}

/// Revocation applies only to a direct, verifiable, non-pinned preference.
/// Tags alone cannot turn a user edit or a model note into eligible evidence.
pub(crate) fn can_revoke(entry: &WorkspaceMemoryEntry) -> bool {
    entry.scope_type == "user"
        && !entry.scope_id.starts_with("im-")
        && entry.memory_type == "user_trait"
        && entry.lifecycle.origin == "automatic"
        && !entry.pinned
        && !entry
            .source_session_id
            .as_deref()
            .is_some_and(|id| id.starts_with("im_"))
        && entry.tags.iter().any(|tag| tag == "user-stated")
        && entry.source_text.as_deref().is_some_and(|text| {
            if let Some(predicate) = &entry.lifecycle.source_predicate {
                return preferences::item_fact(predicate, text).as_ref() == Some(&entry.summary);
            }
            explicit_preferences(text)
                .iter()
                .any(|(fact, _)| *fact == entry.summary)
        })
}
