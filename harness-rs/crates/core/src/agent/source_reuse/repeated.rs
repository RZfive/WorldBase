//! A repeated, complete data read sometimes consumes the time needed to
//! produce all requested outputs. Compare authenticated receipts already
//! present in this turn. Never infer disk freshness or permission to write.
use super::{
    read_text, ContentBlock, LlmMessage, LlmRole, Origins, ToolServices, Value, READ,
    TOOL_RESULT_INLINE_THRESHOLD_CHARS,
};
use std::collections::{HashMap, HashSet};

pub(super) fn observe(
    messages: &[LlmMessage],
    origins: &Origins,
    services: &ToolServices,
) -> Option<(String, usize)> {
    if messages.len() < 6 {
        return None;
    }
    let mut calls = HashSet::new();
    let mut history = HashMap::new();
    let mut budget = 128 * 1024usize;
    let mut rounds = 0;
    let mut candidate = None;
    for pair in messages.rchunks_exact(2).take(8) {
        let [assistant, results] = pair else {
            return None;
        };
        if assistant.role != LlmRole::Assistant
            || results.role != LlmRole::User
            || results.content.is_empty()
            || results
                .content
                .iter()
                .any(|b| matches!(b, ContentBlock::Text { .. }))
        {
            break;
        }
        let mut pending = HashMap::new();
        for block in &assistant.content {
            if let ContentBlock::ToolUse {
                name,
                input,
                id,
                input_error,
                ..
            } = block
            {
                if name != READ || input_error.is_some() || calls.len() >= 16 || !calls.insert(id) {
                    return None;
                }
                let path = input.get("file_path")?.as_str()?;
                if !matches!(
                    path.rsplit_once('.')?.1.to_ascii_lowercase().as_str(),
                    "tsv" | "csv" | "json" | "jsonl" | "md" | "txt"
                ) {
                    return None;
                }
                pending.insert(id, path);
            }
        }
        if pending.len() != results.content.len() {
            return None;
        }
        for result in &results.content {
            let ContentBlock::ToolResult {
                tool_use_id,
                is_error: false,
                content,
            } = result
            else {
                return None;
            };
            let path = pending.remove(tool_use_id)?;
            budget = budget.checked_sub(content.len())?;
            if !origins.contains(services, tool_use_id, content)
                || read_text(path, content)?.is_empty()
            {
                return None;
            }
            let (newest, id, round) =
                *history
                    .entry(path)
                    .or_insert((content, tool_use_id, rounds));
            if content != newest {
                return None;
            }
            if rounds > 0 && round == 0 {
                candidate = Some(id);
            }
        }
        rounds += 1;
    }
    if rounds < 3 {
        return None;
    }
    Some((candidate?.clone(), rounds))
}

pub(super) fn attach(messages: &mut [LlmMessage], id: &str, rounds: usize) {
    let Some(ContentBlock::ToolResult { content, .. }) = messages.last_mut().and_then(|m| {
        m.content.iter_mut().find(|b| {
            matches!(b,
            ContentBlock::ToolResult { tool_use_id, is_error: false, .. } if tool_use_id == id)
        })
    }) else {
        return;
    };
    let Ok(mut receipt @ Value::Object(_)) = serde_json::from_str(content) else {
        return;
    };
    if receipt.get("reuse_note").is_some() {
        return;
    }
    receipt["reuse_note"] = Value::String(format!(
        "This complete read matches an earlier read in the last {rounds} read-only rounds. Reuse current evidence and target any unresolved gap. If delivery is requested and permitted, reserve time to produce and check every requested file, including any accompanying notes. No new permissions."
    ));
    let encoded = receipt.to_string();
    if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
        *content = encoded;
    }
}
