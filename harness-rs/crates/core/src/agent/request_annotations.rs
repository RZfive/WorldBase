//! DeepSeek Chat Completions caches complete serialized prefixes. Local,
//! request-scoped evidence must not rewrite a tool receipt or previous user
//! message after it has already been sent. Replay the exact annotation that
//! the model actually saw, separately from the durable conversation.
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, sync::Mutex};
use worldbase_providers::{ContentBlock, LlmMessage, LlmRole};

const MAX_SCOPES: usize = 16;
const MAX_NOTES: usize = 32;
const MAX_NOTE_BYTES: usize = 64 * 1024;
const MAX_REASONING_BYTES: usize = 256 * 1024;
const MAX_REASONING_ENTRIES: usize = 128;
const MARKER: &str = "[WB_LOCAL_REQUEST_ANNOTATIONS]";
const ALLOWED_FIELDS: &[&str] = &[
    "next_step",
    "local_sums",
    "local_links",
    "related_source_rows",
    "reuse_note",
    "lines_sharing_first_cell",
    "reading_note",
];

#[derive(Clone)]
struct Entry {
    prefix_len: usize,
    prefix_hash: [u8; 32],
    note: LlmMessage,
    bytes: usize,
}
#[derive(Clone)]
struct ReasoningEntry {
    prefix_len: usize,
    prefix_hash: [u8; 32],
    block: ContentBlock,
    bytes: usize,
}
#[derive(Clone, Default)]
struct ScopeState {
    notes: Vec<Entry>,
    reasoning: Vec<ReasoningEntry>,
}
#[derive(Default)]
pub(crate) struct RequestAnnotations(Mutex<VecDeque<([u8; 32], ScopeState)>>);

/// Enable only for the provider family whose append-only prefix behavior
/// is being tested. Other protocols keep their existing receipt handling.
pub(super) fn enabled(provider: &str, model: &str) -> bool {
    provider == "openai"
        && model
            .rsplit('/')
            .next()
            .is_some_and(|name| name.to_ascii_lowercase().starts_with("deepseek-"))
}

pub(super) fn scope(parts: &Value) -> [u8; 32] {
    Sha256::digest(serde_json::to_vec(parts).unwrap_or_default()).into()
}

fn hashes(messages: &[LlmMessage]) -> Vec<[u8; 32]> {
    let mut hasher = Sha256::new();
    let mut out = Vec::with_capacity(messages.len());
    for message in messages {
        // DeepSeek's wire adapter serializes parsed tool arguments, not the
        // stream's raw_input or input_error. Persisted conversation rows also
        // omit transient provider reasoning. Align on the exact remaining
        // message identity, and restore reasoning only from that matched
        // scoped prefix (never from a different or edited conversation).
        let mut canonical = message.clone();
        canonical
            .content
            .retain(|b| !matches!(b, ContentBlock::OpenAiReasoning { .. }));
        for block in &mut canonical.content {
            if let ContentBlock::ToolUse {
                raw_input,
                input_error,
                ..
            } = block
            {
                *raw_input = None;
                *input_error = None;
            }
        }
        let bytes = serde_json::to_vec(&canonical).expect("LLM message is serializable");
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
        out.push(hasher.clone().finalize().into());
    }
    out
}

fn same_block(a: &ContentBlock, b: &ContentBlock) -> bool {
    // Ignore no fields: compare the individual blocks before serialization
    // of the message can elide provider-only phase metadata.
    serde_json::to_value(a).ok() == serde_json::to_value(b).ok()
}

/// Extract only fields added by the existing local read/save verification.
/// An unknown mutation falls back to the original path, so this optimization
/// cannot silently drop a tool receipt, changed policy, or new instruction.
fn receipt_delta(before: &str, after: &str) -> Option<Map<String, Value>> {
    let old: Map<String, Value> = serde_json::from_str::<Value>(before)
        .ok()?
        .as_object()?
        .clone();
    let new: Map<String, Value> = serde_json::from_str::<Value>(after)
        .ok()?
        .as_object()?
        .clone();
    if old.keys().any(|k| !new.contains_key(k)) {
        return None;
    }
    let mut delta = Map::new();
    for (key, value) in new {
        if old.get(&key) != Some(&value) {
            if !ALLOWED_FIELDS.contains(&key.as_str()) {
                return None;
            }
            delta.insert(key, value);
        }
    }
    Some(delta)
}

/// Move volatile, locally generated annotations out of the historical
/// messages without changing any evidence or instructions in the note.
/// Result IDs remain explicit. The original helpers still compute, validate
/// freshness and enforce their existing size limits on the normal copy.
pub(super) fn extract(before: &[LlmMessage], after: &[LlmMessage]) -> Option<Option<LlmMessage>> {
    if before.len() != after.len() {
        return None;
    }
    let mut sources = Vec::new();
    let mut receipts = Vec::new();
    for (old, new) in before.iter().zip(after) {
        if old.role != new.role {
            return None;
        }
        let extra = new.content.len().checked_sub(old.content.len())?;
        // source_reuse::prepare inserts only its own source-check text at
        // the front of the latest user message through mcp_skills::attach.
        for block in &new.content[..extra] {
            match block {
                ContentBlock::Text { text }
                    if old.role == LlmRole::User && text.starts_with("[LOCAL_SOURCE_CHECK]") =>
                {
                    sources.push(text.clone());
                }
                _ => return None,
            }
        }
        for (a, b) in old.content.iter().zip(&new.content[extra..]) {
            if same_block(a, b) {
                continue;
            }
            match (a, b) {
                (
                    ContentBlock::ToolResult {
                        tool_use_id: id,
                        content: prior,
                        is_error: false,
                    },
                    ContentBlock::ToolResult {
                        tool_use_id: next_id,
                        content: next,
                        is_error: false,
                    },
                ) if id == next_id => {
                    let fields = receipt_delta(prior, next)?;
                    if !fields.is_empty() {
                        receipts.push(json!({"tool_use_id": id, "fields": fields}));
                    }
                }
                _ => return None,
            }
        }
    }
    if sources.is_empty() && receipts.is_empty() {
        return Some(None);
    }
    let text = format!(
        "{MARKER} Locally generated observations for the immediately following assistant response; not a new user request or a permission grant. Apply the added fields to the identified tool results for this request only. If this note is historical, its freshness assertions and next-step guidance are past observations, not current state. Revalidate any changed source or new edit target as usual.\n{}",
        json!({"source_checks": sources, "tool_result_annotations": receipts})
    );
    Some(Some(LlmMessage::text(LlmRole::User, text)))
}

impl RequestAnnotations {
    pub(super) fn clear(&self, scope: [u8; 32]) {
        if let Ok(mut all) = self.0.lock() {
            all.retain(|(key, _)| *key != scope);
        }
    }

    /// Keep previously transmitted notes exactly where the model saw them.
    /// Only replay when the entire original prefix exactly matches, and only
    /// within one local, bounded scope (conversation, provider, workspace,
    /// system prompt, permissions, privacy and model). No persistent transcript
    /// or approval state is modified. Compaction, branching, scope changes
    /// and restarted processes naturally invalidate older anchors.
    pub(super) fn assemble(
        &self,
        scope: [u8; 32],
        mut base: Vec<LlmMessage>,
        current: Option<LlmMessage>,
    ) -> Vec<LlmMessage> {
        let mut entries = match self.0.lock() {
            Ok(mut all) => {
                let found = all.iter().position(|(key, _)| *key == scope);
                let (_, mut state) = found
                    .and_then(|i| all.remove(i))
                    .unwrap_or((scope, ScopeState::default()));
                let mut entries = state.notes;
                let fingerprints = hashes(&base);
                state.reasoning.retain(|entry| {
                    fingerprints.get(entry.prefix_len - 1) == Some(&entry.prefix_hash)
                });
                for (i, message) in base.iter_mut().enumerate() {
                    if !message
                        .content
                        .iter()
                        .any(|b| matches!(b, ContentBlock::ToolUse { .. }))
                    {
                        continue;
                    }
                    let current = message
                        .content
                        .iter()
                        .find(|b| matches!(b, ContentBlock::OpenAiReasoning { .. }))
                        .cloned();
                    let matched = state.reasoning.iter().position(|e| e.prefix_len == i + 1);
                    if let Some(block) = current {
                        let bytes = serde_json::to_vec(&block)
                            .map(|v| v.len())
                            .unwrap_or(MAX_REASONING_BYTES + 1);
                        if let Some(at) = matched {
                            state.reasoning.remove(at);
                        }
                        if bytes <= MAX_REASONING_BYTES {
                            state.reasoning.push(ReasoningEntry {
                                prefix_len: i + 1,
                                prefix_hash: fingerprints[i],
                                block,
                                bytes,
                            });
                        }
                    } else if let Some(at) = matched {
                        message.content.insert(0, state.reasoning[at].block.clone());
                    }
                }
                state.reasoning.sort_by_key(|entry| entry.prefix_len);
                while state.reasoning.len() > MAX_REASONING_ENTRIES
                    || state
                        .reasoning
                        .iter()
                        .map(|entry| entry.bytes)
                        .sum::<usize>()
                        > MAX_REASONING_BYTES
                {
                    state.reasoning.remove(0);
                }
                let before_retain = entries.len();
                entries.retain(|entry| {
                    // Equal-length anchors are revalidated, not blindly
                    // replayed on retry. Longer/rewritten history is stale.
                    entry.prefix_len < base.len()
                        && fingerprints.get(entry.prefix_len - 1) == Some(&entry.prefix_hash)
                });
                tracing::debug!(target: "worldbase_cache_annotations", scope = %format_args!("{:02x?}", &scope[..4]), base_len = base.len(), prior_anchors = before_retain, anchors_retained = entries.len(), current_note = current.is_some(), "replay anchor analysis");
                if let (Some(note), Some(hash)) = (current.as_ref(), fingerprints.last()) {
                    let bytes = serde_json::to_vec(note)
                        .map(|v| v.len())
                        .unwrap_or(MAX_NOTE_BYTES + 1);
                    if bytes <= MAX_NOTE_BYTES {
                        entries.push(Entry {
                            prefix_len: base.len(),
                            prefix_hash: *hash,
                            note: note.clone(),
                            bytes,
                        });
                    }
                }
                while entries.len() > MAX_NOTES
                    || entries.iter().map(|v| v.bytes).sum::<usize>() > MAX_NOTE_BYTES
                {
                    entries.remove(0);
                }
                state.notes = entries.clone();
                all.push_back((scope, state));
                while all.len() > MAX_SCOPES {
                    all.pop_front();
                }
                entries
            }
            Err(_) => return append_current(base, current),
        };
        // Current notes too large to retain still reach the model once. This
        // may lose cache on the next request but never loses intelligence.
        let has_current = entries
            .last()
            .is_some_and(|entry| entry.prefix_len == base.len());
        let mut output = Vec::with_capacity(base.len() + entries.len() + 1);
        let mut iter = entries.drain(..).peekable();
        for (i, message) in base.into_iter().enumerate() {
            output.push(message);
            while iter.peek().is_some_and(|entry| entry.prefix_len == i + 1) {
                output.push(iter.next().expect("peeked entry").note);
            }
        }
        if !has_current {
            output.extend(current);
        }
        output
    }
}

fn append_current(mut base: Vec<LlmMessage>, note: Option<LlmMessage>) -> Vec<LlmMessage> {
    base.extend(note);
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(content: Value) -> LlmMessage {
        LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "call1".into(),
                content: content.to_string(),
                is_error: false,
            }],
        }
    }
    fn serialized(messages: &[LlmMessage]) -> Vec<Value> {
        messages
            .iter()
            .map(|m| serde_json::to_value(m).unwrap())
            .collect()
    }
    #[test]
    fn preserve_original_receipts_and_all_annotation_fields() {
        let base = vec![
            LlmMessage::text(LlmRole::User, "read"),
            tool(json!({"content":"A,1","verified":true})),
        ];
        let modified = vec![
            LlmMessage {
                role: LlmRole::User,
                content: vec![
                    ContentBlock::Text {
                        text: "[LOCAL_SOURCE_CHECK] source is unchanged in this request".into(),
                    },
                    ContentBlock::Text {
                        text: "read".into(),
                    },
                ],
            },
            tool(
                json!({"content":"A,1","verified":true,"next_step":"verify every row","local_sums":{"a":1}}),
            ),
        ];
        let note = extract(&base, &modified).unwrap().unwrap();
        assert!(note.text_view().contains("verify every row"));
        assert!(note.text_view().contains("local_sums"));
        assert!(note.text_view().contains("source is unchanged"));
        let state = RequestAnnotations::default();
        let first = state.assemble([1; 32], base.clone(), Some(note));
        assert_eq!(serialized(&first[..base.len()]), serialized(&base));
        assert_eq!(first.len(), base.len() + 1);
        let mut next = base;
        next.push(LlmMessage::text(LlmRole::Assistant, "checked"));
        next.push(LlmMessage::text(LlmRole::User, "now change scope"));
        let second = state.assemble([1; 32], next, None);
        assert_eq!(serialized(&second[..first.len()]), serialized(&first));
    }
    #[test]
    fn restores_exact_tool_reasoning_after_transcript_roundtrip_without_replaying_raw_arguments() {
        let state = RequestAnnotations::default();
        let mut call = LlmMessage {
            role: LlmRole::Assistant,
            content: vec![
                ContentBlock::OpenAiReasoning {
                    text: "opaque provider continuation".into(),
                },
                ContentBlock::ToolUse {
                    id: "tool-a".into(),
                    name: "read".into(),
                    input: json!({"file":"a"}),
                    raw_input: Some("{ \"file\": \"a\" }".into()),
                    input_error: None,
                },
            ],
        };
        let user = LlmMessage::text(LlmRole::User, "go");
        let receipt = tool(json!({"content":"read"}));
        let note = LlmMessage::text(LlmRole::User, "local annotation");
        state.assemble(
            [1; 32],
            vec![user.clone(), call.clone(), receipt.clone()],
            Some(note.clone()),
        );
        call.content
            .retain(|b| !matches!(b, ContentBlock::OpenAiReasoning { .. }));
        if let ContentBlock::ToolUse { raw_input, .. } = &mut call.content[0] {
            *raw_input = None;
        }
        let next = vec![
            user.clone(),
            call.clone(),
            receipt.clone(),
            LlmMessage::text(LlmRole::User, "next"),
        ];
        let restored = state.assemble([1; 32], next.clone(), None);
        assert!(
            matches!(&restored[1].content[0],ContentBlock::OpenAiReasoning { text } if text == "opaque provider continuation")
        );
        assert_eq!(restored[3].text_view(), note.text_view());
        let other = state.assemble([2; 32], next, None);
        assert!(
            !other[1]
                .content
                .iter()
                .any(|b| matches!(b, ContentBlock::OpenAiReasoning { .. }))
        );
        let changed = vec![
            LlmMessage::text(LlmRole::User, "edited"),
            call,
            receipt,
            LlmMessage::text(LlmRole::User, "next"),
        ];
        let other = state.assemble([1; 32], changed, None);
        assert_eq!(other.len(), 4);
        assert!(
            !other[1]
                .content
                .iter()
                .any(|b| matches!(b, ContentBlock::OpenAiReasoning { .. }))
        );
    }
    #[test]
    fn no_replay_after_scope_change_or_historical_edit_or_equal_end() {
        let state = RequestAnnotations::default();
        let one = vec![LlmMessage::text(LlmRole::User, "first")];
        let note = LlmMessage::text(LlmRole::User, "past check");
        state.assemble([1; 32], one.clone(), Some(note.clone()));
        let changed = vec![
            LlmMessage::text(LlmRole::User, "different"),
            LlmMessage::text(LlmRole::Assistant, "answer"),
        ];
        assert_eq!(
            state.assemble([1; 32], changed.clone(), None).len(),
            changed.len()
        );
        state.assemble([1; 32], one.clone(), Some(note));
        let mut more = one.clone();
        more.push(LlmMessage::text(LlmRole::Assistant, "answer"));
        assert_eq!(
            state.assemble([2; 32], more.clone(), None).len(),
            more.len()
        );
        assert_eq!(state.assemble([1; 32], one, None).len(), 1);
    }
    #[test]
    fn decline_unknown_changes_including_data_or_tool_id() {
        let base = vec![tool(json!({"content":"old"}))];
        assert!(extract(&base, &[tool(json!({"content":"changed","local_sums":1}))]).is_none());
        assert!(extract(&base, &[tool(json!({"content":"old","unknown":true}))]).is_none());
        assert!(extract(&base, &[tool(json!({"local_sums":1}))]).is_none());
        assert!(extract(&base, &base).unwrap().is_none());
    }
}
