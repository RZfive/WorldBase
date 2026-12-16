//! Conservative extraction of explicit user preference statements. Questions,
//! examples, quotations and hypothetical instructions are not personal facts.
//! Design §12 M0: assistant replies are not an extraction source at all, so
//! there is deliberately no knowledge/recall-report channel here.

use std::sync::LazyLock;
use worldbase_protocol::types::WorkspaceMemoryEntry;

/// Pair the normalized fact with only the statement that supports it.
pub(crate) fn explicit_preferences(message: &str) -> Vec<(String, &str)> {
    if ["```", "比如", "例如", "假设", "如果", "假如", "引用"]
        .iter()
        .any(|word| message.contains(word))
    {
        return Vec::new();
    }
    static EXPRESSION: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"^(?:请(?:你)?(?:记住|记下)[，,：:\s]*)?我(?:更|最|很)?(?:不喜欢|喜欢|偏好|讨厌|爱吃|爱喝|习惯)([^，,。；;！？?：:\r\n]{1,80})[。！!]?$"
        ).unwrap()
    });
    message
        .split_inclusive([
            '\n', '\r', '\u{2028}', '\u{2029}', '。', '.', '！', '!', '？', '?',
        ])
        .filter_map(|sentence| {
            let sentence = sentence.trim();
            if [
                "?",
                "？",
                "什么",
                "哪些",
                "吗",
                "是否",
                "比如",
                "例如",
                "假设",
                "如果",
                "假如",
                "是不是",
                "对不对",
                "还是",
            ]
            .iter()
            .any(|word| sentence.contains(word))
            {
                return None;
            }
            EXPRESSION.captures(sentence)?;
            let start = sentence.find('我')?;
            let fact = format!(
                "用户{}",
                sentence[start + '我'.len_utf8()..].trim_end_matches(['。', '.', '！', '!'])
            );
            Some((fact, sentence))
        })
        .collect()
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

/// Older builds copied the entire user turn to every extracted preference.
/// Keep the local record intact, but authorize only an exact supporting quote
/// for model-facing reads (including tool calls and semantic results).
pub(crate) fn for_recall(mut entry: WorkspaceMemoryEntry) -> Option<WorkspaceMemoryEntry> {
    if legacy_im_entry(&entry) {
        return None;
    }
    if model_memory_details(&entry).is_none() {
        entry.details = None;
    }
    if legacy_insight(&entry) {
        entry.source_text = None;
    }
    if entry.memory_type != "user_trait" {
        return Some(entry);
    }
    if let Some(source) = entry.source_text.take() {
        entry.source_text = explicit_preferences(&source)
            .into_iter()
            .find(|(fact, _)| super::clean_memory_value(fact) == entry.summary)
            .map(|(_, sentence)| sentence.to_owned());
        // Older automatic titles and summaries could themselves span multiple
        // sentences. Never send such a record when it fails revalidation.
        if entry.source_text.is_none() && entry.tags.iter().any(|tag| tag == "user-stated") {
            return None;
        }
    }
    Some(entry)
}
