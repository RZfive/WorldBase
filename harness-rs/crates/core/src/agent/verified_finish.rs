//! A verified save is a useful place to remind the model of the closing
//! protocol. It is never, by itself, a declaration of task completion.
use super::{
    ContentBlock, LlmMessage, LlmRole, RunToolExecution, TOOL_RESULT_INLINE_THRESHOLD_CHARS,
};
use serde_json::{json, Value};
use std::sync::Arc;
use worldbase_providers::OpenAiMessagePhase;
use worldbase_tools::Tool;

pub(super) fn native_save(
    executions: &[RunToolExecution],
    tools: &[Arc<dyn Tool>],
    overrides: &std::collections::HashSet<String>,
) -> Option<String> {
    let [execution] = executions else { return None };
    if execution.is_error
        || execution.call_id.is_empty()
        || !matches!(
            execution.name.as_str(),
            "write_workspace_file" | "edit_workspace_file"
        )
        || overrides.contains(&execution.name)
        || !tools
            .iter()
            .find(|t| t.name() == execution.name)
            .is_some_and(|t| t.electron_native())
    {
        return None;
    }
    Some(execution.call_id.clone())
}

// Only touch this request's copy. Never change the durable receipt, a
// previous turn, or the call/result pairing for reasoning continuations.
pub(super) fn prepare(messages: &mut [LlmMessage], id: &str) -> bool {
    let Some(LlmMessage {
        role: LlmRole::User,
        content,
    }) = messages.last_mut()
    else {
        return false;
    };
    let [ContentBlock::ToolResult {
        tool_use_id,
        content,
        is_error: false,
    }] = content.as_mut_slice()
    else {
        return false;
    };
    if tool_use_id != id {
        return false;
    }
    let Ok(mut result) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    if result["success"] != true
        || result["verified"] != true
        || result["content_truncated"] == true
        || !result["after_content"].is_string()
    {
        return false;
    }
    result["next_step"] = json!("Use the verified after_content to check requirements and unchanged fields. Continue remaining work. If complete, call finish_task now with a concise task_summary. No extra reply or duplicate read is needed.");
    let encoded = result.to_string();
    if encoded.chars().count() > TOOL_RESULT_INLINE_THRESHOLD_CHARS {
        return false;
    }
    *content = encoded;
    true
}

// Some providers supply an explicit final answer phase. Never infer this
// from a stop token alone or from language-specific completion phrases.
pub(super) fn explicit_final(message: &LlmMessage) -> bool {
    let mut final_text = false;
    for (i, block) in message.content.iter().enumerate() {
        let ContentBlock::Text { text } = block else {
            continue;
        };
        if text.trim().is_empty() {
            continue;
        }
        let Some(ContentBlock::OpenAiMessagePhase { phase }) = message.content.get(i + 1) else {
            return false;
        };
        final_text = *phase == OpenAiMessagePhase::FinalAnswer;
    }
    message.role == LlmRole::Assistant && final_text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn receipt(result: Value) -> LlmMessage {
        LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "result".into(),
                content: result.to_string(),
                is_error: false,
            }],
        }
    }

    #[test]
    fn refuse_incomplete_unverified_stale_or_oversize_receipts() {
        let full = json!({"success":true, "verified":true, "after_content":"text"});
        for result in [
            json!({"verified":true, "after_content":"text"}),
            json!({"success":true, "verified":false, "after_content":"text"}),
            json!({"success":true, "verified":true}),
            json!({"success":true, "verified":true, "after_content":"text", "content_truncated":true}),
            json!({"success":true, "verified":true, "after_content":"a".repeat(TOOL_RESULT_INLINE_THRESHOLD_CHARS - 80)}),
        ] {
            let mut messages = [receipt(result)];
            let original = serde_json::to_string(&messages).unwrap();
            assert!(!prepare(&mut messages, "result"));
            assert_eq!(serde_json::to_string(&messages).unwrap(), original);
        }
        assert!(!prepare(&mut [receipt(full.clone())], "other"));
        assert!(!prepare(
            &mut [
                receipt(full),
                LlmMessage::text(LlmRole::User, "updated request")
            ],
            "result"
        ));
    }

    #[test]
    fn a_host_override_cannot_confirm_its_own_result() {
        let execution = RunToolExecution {
            name: "write_workspace_file".into(),
            call_id: "save".into(),
            content: String::new(),
            is_error: false,
            images: vec![],
        };
        let tools: Vec<Arc<dyn Tool>> = vec![Arc::new(worldbase_tools::WorkspaceWriteFileTool)];
        let overrides = [execution.name.clone()].into_iter().collect();
        assert!(native_save(&[execution], &tools, &overrides).is_none());
    }
}
