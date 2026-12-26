//! Detect a run of inspection-only calls during a requested repair.
//! Report progress, never permission. No extra file access or new execution.
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use worldbase_providers::{ContentBlock, LlmMessage, LlmRole};
use worldbase_tools::Tool;

const READ: &str = "read_workspace_file";
const SEARCH: &str = "grep_workspace";
const GLOB: &str = "glob_workspace";
const LIST: &str = "list_workspace_files";
const EDIT: &str = "edit_workspace_file";

fn repair(request: &str) -> bool {
    // An advisory only. Do not use file or tool text to decide the user's intent.
    let head = request
        .chars()
        .take(512)
        .collect::<String>()
        .to_ascii_lowercase();
    let mut words = head.split(|c: char| !c.is_ascii_alphabetic());
    let edit = words.any(|word| {
        matches!(
            word,
            "fix" | "repair" | "resolve" | "implement" | "refactor"
        )
    }) || ["修复", "修好", "改正", "解决", "实现", "重构"]
        .iter()
        .any(|s| head.contains(s));
    edit && ![
        "read-only review",
        "only review",
        "review only",
        "just explain",
        "do not edit",
        "do not change",
        "do not modify",
        "don't edit",
        "don't change",
        "don't modify",
        "只分析",
        "只读",
        "不要改",
        "不修改",
        "不要修改",
        "仅解释",
    ]
    .iter()
    .any(|s| head.contains(s))
}

fn source_file(path: &str) -> bool {
    const TYPES: &[&str] = &[
        "py", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "go", "rs", "java", "kt", "rb", "php",
        "c", "cc", "cpp", "h", "hpp", "cs", "swift", "dart", "lua", "scala", "sql", "sh",
    ];
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| TYPES.iter().any(|t| ext.eq_ignore_ascii_case(t)))
}

fn inspection(messages: &[LlmMessage], native: impl Fn(&str) -> bool) -> Option<Value> {
    let mut rounds = 0;
    let mut searches = 0;
    let mut reads = 0;
    let mut files = HashSet::new();
    let mut ids = HashSet::new();
    // A batch of simultaneous lookups is one decision. Stop at the current
    // user request. A write, denied call, override or unrelated tool must
    // never be mistaken for progress towards an authorized edit.
    for pair in messages.rchunks_exact(2).take(7) {
        let [assistant, results] = pair else {
            return None;
        };
        if results.role != LlmRole::User {
            return None;
        }
        if results
            .content
            .iter()
            .any(|b| matches!(b, ContentBlock::Text { .. }))
        {
            break;
        }
        if assistant.role != LlmRole::Assistant || results.content.is_empty() {
            return None;
        }
        let mut pending = HashSet::new();
        for block in &assistant.content {
            if let ContentBlock::ToolUse {
                id,
                name,
                input,
                input_error,
                ..
            } = block
            {
                if id.is_empty() || !ids.insert(id) || input_error.is_some() || !native(name) {
                    return None;
                }
                pending.insert(id);
                match name.as_str() {
                    SEARCH | GLOB => searches += 1,
                    READ => {
                        let path = input.get("file_path")?.as_str()?;
                        if source_file(path) {
                            files.insert(path.trim_start_matches("./"));
                            reads += 1;
                        }
                    }
                    LIST => {}
                    _ => return None,
                }
            }
        }
        for result in &results.content {
            let ContentBlock::ToolResult {
                tool_use_id,
                is_error: false,
                ..
            } = result
            else {
                return None;
            };
            if !pending.remove(tool_use_id) {
                return None;
            }
        }
        if !pending.is_empty() {
            return None;
        }
        rounds += 1;
    }
    if searches == 0 || reads == 0 || !matches!(rounds, 3 | 6) {
        return None;
    }
    let next = if rounds == 3 {
        "Trace the reported case through the implementation and callers. Include where state is written and where it is consumed. Batch any missing targeted reads. Reserve time for a focused edit and verification."
    } else {
        "Check the smallest failing example against the evidence already gathered. If the cause is clear and a change was requested and allowed, make the minimal edit now, then verify affected callers and edge cases. Otherwise identify the missing fact and target only that gap. Avoid repeating broad searches."
    };
    Some(json!({
        "inspection_rounds": rounds,
        "searches": searches,
        "source_reads": reads,
        "distinct_source_paths": files.len(),
        "review": next,
        "scope": "Advisory only. No change to instructions or permissions. Never edit a read-only target or guess."
    }))
}

pub(super) fn prepare(
    messages: &mut [LlmMessage],
    request: &str,
    tools: &[Arc<dyn Tool>],
    overrides: &HashSet<String>,
) {
    let native = |name: &str| {
        !overrides.contains(name)
            && tools
                .iter()
                .any(|t| t.name() == name && t.electron_native())
    };
    if messages.len() < 6 || !native(EDIT) || !repair(request) {
        return;
    }
    let Some(note) = inspection(messages, native) else {
        return;
    };
    let Some(ContentBlock::ToolResult { content, .. }) =
        messages.last_mut().and_then(|m| m.content.last_mut())
    else {
        return;
    };
    if content.len() > 128 * 1024 {
        return;
    }
    if let Ok(Value::Object(mut fields)) = serde_json::from_str(content) {
        if !fields.contains_key("inspection_review") {
            fields.insert("inspection_review".to_owned(), note);
            *content = Value::Object(fields).to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Vec<Arc<dyn Tool>> {
        vec![
            Arc::new(worldbase_tools::WorkspaceGrepTool),
            Arc::new(worldbase_tools::WorkspaceReadFileTool),
            Arc::new(worldbase_tools::WorkspaceEditFileTool),
        ]
    }

    fn history(count: usize) -> Vec<LlmMessage> {
        let mut messages = vec![LlmMessage::text(LlmRole::User, "resolve the bug")];
        for i in 0..count {
            let mut request = LlmMessage {
                role: LlmRole::Assistant,
                content: vec![],
            };
            let mut results = LlmMessage {
                role: LlmRole::User,
                content: vec![],
            };
            for sub in 0..=usize::from(i == 1) {
                let id = format!("call-{i}-{sub}");
                let (name, input) = if i == 0 {
                    (SEARCH, json!({"pattern":"secret-symbol"}))
                } else {
                    (
                        READ,
                        json!({"file_path":"private-path.py","start_line":i+sub}),
                    )
                };
                request.content.push(ContentBlock::ToolUse {
                    id: id.clone(),
                    name: name.to_owned(),
                    input,
                    raw_input: None,
                    input_error: None,
                });
                results.content.push(ContentBlock::ToolResult {
                    tool_use_id: id,
                    content: json!({"content":"private content"}).to_string(),
                    is_error: false,
                });
            }
            messages.extend([request, results]);
        }
        messages
    }

    #[test]
    fn long_repair_inspections_count_rounds_not_calls_and_do_not_copy_data() {
        for i in 1..=10 {
            let original = history(i);
            let mut wire = original.clone();
            prepare(&mut wire, "请修复这个错误", &tools(), &HashSet::new());
            let note = super::super::request_annotations::extract(&original, &wire).unwrap();
            assert_eq!(note.is_some(), matches!(i, 3 | 6));
            if let Some(note) = note {
                let text = serde_json::to_string(&note).unwrap();
                assert!(!text.contains("private") && !text.contains("secret"));
                let ContentBlock::ToolResult { content, .. } = &wire.last().unwrap().content[0]
                else {
                    panic!()
                };
                let entry: Value = serde_json::from_str(content).unwrap();
                assert_eq!(entry["content"], "private content");
                assert_eq!(entry["inspection_review"]["inspection_rounds"], i);
                assert_eq!(entry["inspection_review"]["source_reads"], i);
                assert_eq!(entry["inspection_review"]["distinct_source_paths"], 1);
            }
        }
    }

    #[test]
    fn a_review_needs_a_repair_request_native_tools_and_an_unbroken_inspection_sequence() {
        let original = history(3);
        let unchanged = |mut messages: Vec<LlmMessage>,
                         request: &str,
                         tools: &[Arc<dyn Tool>],
                         overrides: HashSet<String>| {
            let before = serde_json::to_value(&messages).unwrap();
            prepare(&mut messages, request, tools, &overrides);
            assert_eq!(serde_json::to_value(messages).unwrap(), before);
        };
        for request in [
            "只分析怎么修复",
            "Review only. Explain the fix.",
            "List occurrences",
            "",
        ] {
            unchanged(original.clone(), request, &tools(), HashSet::new());
        }
        let request = "Fix an incorrect return value";
        for name in [EDIT, READ, SEARCH] {
            unchanged(
                original.clone(),
                request,
                &tools(),
                HashSet::from([name.to_owned()]),
            );
        }
        unchanged(original.clone(), request, &tools()[..2], HashSet::new());
        let mut wrong = original.clone();
        if let ContentBlock::ToolResult { tool_use_id, .. } = &mut wrong[4].content[0] {
            *tool_use_id = "old".into();
        }
        unchanged(wrong, request, &tools(), HashSet::new());
        let mut denied = original.clone();
        if let ContentBlock::ToolResult { is_error, .. } = &mut denied[2].content[0] {
            *is_error = true;
        }
        unchanged(denied, request, &tools(), HashSet::new());
        let mut mixed = original.clone();
        if let ContentBlock::ToolUse { name, .. } = &mut mixed[3].content[1] {
            *name = EDIT.into();
        }
        unchanged(mixed, request, &tools(), HashSet::new());
        let mut resumed = original;
        resumed.extend(history(2));
        unchanged(resumed, request, &tools(), HashSet::new());
    }
}
