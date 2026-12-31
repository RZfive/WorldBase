//! A model-only aid for reconciling several tables. No filesystem access,
//! inferred join key, new messages, or modification of durable tool results.
use super::{ContentBlock, LlmMessage, LlmRole, TOOL_RESULT_INLINE_THRESHOLD_CHARS};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

fn table(receipt: &ContentBlock, calls: &[ContentBlock]) -> Option<(String, Value)> {
    let ContentBlock::ToolResult {
        tool_use_id,
        content,
        is_error: false,
    } = receipt
    else {
        return None;
    };
    if !calls.iter().any(|call| {
        matches!(call, ContentBlock::ToolUse {id,name,..}
        if id == tool_use_id && name == "read_workspace_file")
    }) {
        return None;
    }
    let value: Value = serde_json::from_str(content).ok()?;
    let path = value.get("file_path")?.as_str()?;
    let ext = path.rsplit_once('.')?.1;
    if !(ext.eq_ignore_ascii_case("csv") || ext.eq_ignore_ascii_case("tsv"))
        || value["start_line"] != 1
        || value["truncated"] != false
        || value["has_more"] != false
        || !value["content"].is_string()
    {
        return None;
    }
    Some((path.into(), value))
}

// Exact line locations only. Do not interpret quoting, choose the winning
// record, reorder data, or imply that two identical first cells are duplicates.
fn shared_first_cells(path: &str, text: &str) -> Option<Vec<Vec<usize>>> {
    let sep = if path.to_ascii_lowercase().ends_with(".tsv") {
        '\t'
    } else {
        ','
    };
    if text.contains('"') || text.len() > 16_384 {
        return None;
    }
    let mut index = BTreeMap::<&str, Vec<usize>>::new();
    let mut width = 0;
    for (i, line) in text.lines().enumerate() {
        let (number, raw) = line.split_once('\t')?;
        if number.trim().parse::<usize>().ok()? != i + 1 {
            return None;
        }
        let fields = raw.split(sep).count();
        if i == 0 {
            width = fields;
            continue;
        }
        if fields != width || width < 2 {
            return None;
        }
        let first = raw.split_once(sep)?.0;
        if !first.is_empty() {
            index.entry(first).or_default().push(i + 1);
        }
    }
    let groups: Vec<_> = index
        .into_values()
        .filter(|lines| lines.len() > 1)
        .collect();
    if groups.is_empty() || groups.iter().map(Vec::len).sum::<usize>() > 32 {
        return None;
    }
    Some(groups)
}

pub(super) fn prepare(messages: &mut [LlmMessage], verified_save: bool) {
    let Some((last, previous)) = messages.split_last_mut() else {
        return;
    };
    if last.role != LlmRole::User {
        return;
    }
    let Some(assistant) = previous.last() else {
        return;
    };
    if assistant.role != LlmRole::Assistant {
        return;
    }
    let mut current = Vec::new();
    let mut sources = HashSet::new();
    for (i, block) in last.content.iter().enumerate() {
        if let Some((path, value)) = table(block, &assistant.content) {
            sources.insert(path.clone());
            current.push((i, path, value));
        }
    }
    if !verified_save && current.is_empty() {
        return;
    }
    // Use the current task and at most one preceding exchange. Do not scan
    // unbounded history or assert that a prior read is still fresh.
    let mut users = 0;
    for pair in previous.windows(2).rev().take(48) {
        if sources.len() >= 3 {
            break;
        }
        if pair[1].role != LlmRole::User {
            continue;
        }
        if pair[1]
            .content
            .iter()
            .any(|b| matches!(b, ContentBlock::Text { .. }))
        {
            users += 1;
            if users >= 2 {
                break;
            }
        }
        if pair[0].role != LlmRole::Assistant {
            continue;
        }
        for block in &pair[1].content {
            if let Some((path, _)) = table(block, &pair[0].content) {
                sources.insert(path);
            }
        }
    }
    if sources.len() < 3 {
        return;
    }
    let replace = |block: &mut ContentBlock, record: Value| {
        let encoded = record.to_string();
        if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            if let ContentBlock::ToolResult { content, .. } = block {
                *content = encoded;
            }
        }
    };
    if verified_save {
        if let [ContentBlock::ToolResult { content, .. }] = last.content.as_slice() {
            if let Ok(mut value) = serde_json::from_str::<Value>(content) {
                if value["next_step"].is_string() && value.get("output_review").is_none() {
                    value["next_step"] = json!(concat!(
                        "after_content is the complete disk readback. Use it directly, without another read. ",
                        "Cross-check each row against original sources, not just the previous answer. ",
                        "Verify exact identifiers, scope, cutoff, priority, coverage and preserved fields. ",
                        "Fix errors and complete any remaining steps. If all checks pass, call finish_task now. ",
                        "Use a short task_summary with the result and checks. Skip separate messages and row recaps unless requested."
                    ));
                    replace(&mut last.content[0], value);
                }
            }
        }
    }
    for (i, path, mut value) in current {
        if let Some(groups) =
            shared_first_cells(&path, value["content"].as_str().unwrap_or_default())
        {
            value["lines_sharing_first_cell"] = json!(groups);
            value["reading_note"] = json!(concat!(
                "Only the reader's leading number and tab are display labels. Preserve codes inside cells unless conversion is requested. ",
                "Check every matching row. File order does not establish priority or recency. ",
                "Use complete reads already in context unless stale. For corrections, recompute affected entries and preserve the rest."
            ));
            replace(&mut last.content[i], value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reads(paths: &[&str]) -> Vec<LlmMessage> {
        let mut calls = Vec::new();
        let mut receipts = Vec::new();
        for (i, path) in paths.iter().enumerate() {
            calls.push(ContentBlock::ToolUse {
                id: i.to_string(),
                name: "read_workspace_file".into(),
                input: json!({"file_path":path}),
                raw_input: None,
                input_error: None,
            });
            receipts.push(ContentBlock::ToolResult {
                tool_use_id: i.to_string(),
                content: json!({
                    "file_path":path, "start_line":1, "truncated":false, "has_more":false,
                    "content":"1\tid,value\n2\tA,10\n3\tB,4\n4\tA,5"
                })
                .to_string(),
                is_error: false,
            });
        }
        vec![
            LlmMessage {
                role: LlmRole::Assistant,
                content: calls,
            },
            LlmMessage {
                role: LlmRole::User,
                content: receipts,
            },
        ]
    }

    #[test]
    fn require_distinct_complete_reads_and_matching_calls() {
        for variant in ["duplicate", "partial", "error", "different_tool", "stale"] {
            let mut m = reads(&[
                "a.csv",
                "b.csv",
                if variant == "duplicate" {
                    "a.csv"
                } else {
                    "c.csv"
                },
            ]);
            if let ContentBlock::ToolResult {
                content,
                is_error,
                tool_use_id,
            } = &mut m[1].content[0]
            {
                match variant {
                    "partial" => {
                        *content = content.replace("\"has_more\":false", "\"has_more\":true")
                    }
                    "error" => *is_error = true,
                    "stale" => *tool_use_id = "stale".into(),
                    _ => {}
                }
            }
            if variant == "different_tool" {
                if let ContentBlock::ToolUse { name, .. } = &mut m[0].content[0] {
                    *name = "host_read".into();
                }
            }
            let before = serde_json::to_string(&m).unwrap();
            prepare(&mut m, false);
            assert_eq!(serde_json::to_string(&m).unwrap(), before, "{variant}");
        }
    }

    #[test]
    fn only_annotate_latest_read_and_keep_original_table() {
        let mut messages = reads(&["a.csv", "b.csv"]);
        let previous = serde_json::to_string(&messages).unwrap();
        messages.extend(reads(&["c.csv"]));
        prepare(&mut messages, false);
        assert_eq!(serde_json::to_string(&messages[..2]).unwrap(), previous);
        let ContentBlock::ToolResult { content, .. } = &messages[3].content[0] else {
            panic!()
        };
        let result: Value = serde_json::from_str(content).unwrap();
        assert_eq!(result["lines_sharing_first_cell"], json!([[2, 4]]));
        assert_eq!(result["content"], "1\tid,value\n2\tA,10\n3\tB,4\n4\tA,5");
        assert!(result.get("next_step").is_none());
    }

    #[test]
    fn groups_only_simple_complete_numbered_rows() {
        assert_eq!(
            shared_first_cells(
                "t.csv",
                "     1\tid,stamp\n     2\tF,11\n     3\tG,1\n     4\tF,9"
            ),
            Some(vec![vec![2, 4]])
        );
        assert_eq!(
            shared_first_cells("t.TSV", "1\tid\tv\n2\tα\t4\n3\tα\t5"),
            Some(vec![vec![2, 3]])
        );
        for text in [
            "1\tid,a\n2\tA,a\n3\tA,\"b\"",
            "1\tid,a\n2\tA,1\n3\tA",
            "1\tid,a\n2\tA,1\n4\tA,2",
        ] {
            assert!(shared_first_cells("t.csv", text).is_none());
        }
    }
}
