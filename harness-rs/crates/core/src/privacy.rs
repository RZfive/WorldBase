//! Apply privacy settings at the last common boundary before the wire
//! adapters. The store, approval UI and tool executor keep their own inputs.

use crate::Hub;
use anyhow::{ensure, Result};
use futures::{stream, StreamExt};
use serde_json::Value;
use std::sync::Arc;
use worldbase_memory::Store;
use worldbase_privacy::{has_chat_alias, has_masked_command_path, Redactor, ReplyBuffer, Restorer};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmTool, Provider, StreamChunk,
};

const PLACEHOLDER_GUIDANCE: &str = "Copy each [WB_…] placeholder from this request verbatim, \
including brackets, case and digits, in replies and local file paths (root_path, file_path, cwd). \
For local memory_search.query, copy contact placeholders from this request exactly. \
The client restores these locally. Never guess, shorten, or replace them with generic masks. \
Never put placeholders in commands or file contents. Use cwd and relative paths, \
and make narrow edits that leave masked values intact.\n\n";

const UNRESOLVED_MEMORY: &str = "This memory identifier cannot be verified. Do not repeat this lookup or browse other records. Only a complete, valid contact reference from this request can identify the record. If absent, follow the requested missing-data format or ask for clarification.";

const UNBOUND_LOOKUP: &str = "<runtime-note>The lookup mentions an unverified contact placeholder. \
There is no original value for it in this request. Treat the requested lookup as unavailable. \
Do not use tools to resolve it, retry, guess or browse other records. Follow the user's missing-data \
format directly if specified. Otherwise ask for the contact or a separate reference. \
本轮没有这个代号的原值，无法据此核对联系人。不要尝试搜索、猜测或改查其他记录。若用户指定了信息不足时的答复，直接按指定格式回答。否则请对方补充可核对的线索。</runtime-note>";

const UNRESOLVED_PATH: &str = "This path contains an invalid placeholder. Do not reuse it. \
Use relative paths in the selected folder or a verified cwd for run_shell_command. \
In an idle terminal, check pwd before using relative paths. Never put placeholders in commands. \
Copy paths verbatim from the current request or a successful directory listing. \
If unavailable, ask the user to select the folder.";

const MASKED_OUTPUT: &str = "Skipped this call. A privacy placeholder would be written or executed literally. \
Do not guess its value or copy it into code, files or commands. Re-read the source and edit only the \
unmasked fragment, or use an authorized local operation that preserves the original field in place. \
For a directory use cwd and relative paths. Verify the result before claiming success.";

// Only inspect built-in writes. Searches and match-only fields
// must still work when repairing a file containing old tags.
fn writes_chat_alias(name: &str, input: &Value) -> bool {
    fn contains(value: &Value) -> bool {
        match value {
            Value::String(text) => has_chat_alias(text),
            Value::Array(items) => items.iter().any(contains),
            Value::Object(fields) => fields
                .iter()
                .any(|(key, value)| has_chat_alias(key) || contains(value)),
            _ => false,
        }
    }
    fn patches(value: &Value) -> bool {
        value
            .as_array()
            .is_some_and(|items| items.iter().any(|item| contains(&item["content"])))
    }
    fn doc_op(op: &Value) -> bool {
        op.as_object().is_some_and(|fields| {
            fields.iter().any(|(key, value)| {
                !matches!(key.as_str(), "expectBefore" | "expect_before") && contains(value)
            })
        })
    }
    fn code(edit: &Value) -> bool {
        contains(&edit["replacement"]) || contains(&edit["new_name"])
    }
    match name {
        "write_file" | "write_workspace_file" | "write_project_file" => contains(&input["content"]),
        "local_write_file" => contains(&input["content"]) || contains(&input["office_data"]),
        "edit_file" | "edit_workspace_file" | "edit_project_file" => contains(&input["new_string"]),
        "patch_file" | "patch_workspace_file" | "patch_project_file" => match &input["patches"] {
            // line_patch also accepts JSON-encoded arrays.
            Value::String(raw) => serde_json::from_str::<Value>(raw).is_ok_and(|v| patches(&v)),
            items => patches(items),
        },
        "doc_draft" | "doc_write" => {
            [
                "content",
                "header",
                "blocks",
                "rows",
                "slides",
                "sheets",
                "sheet_name",
                "sheetName",
            ]
            .iter()
            .any(|key| contains(&input[*key]))
                || input["ops"]
                    .as_array()
                    .is_some_and(|ops| ops.iter().any(doc_op))
        }
        "coding_edit" => code(input),
        "coding_apply" => input["edits"]
            .as_array()
            .is_some_and(|edits| edits.iter().any(code)),
        "create_lightweight_app" => contains(input),
        _ => false,
    }
}

fn command_matches(name: &str, input: &Value, check: fn(&str) -> bool) -> bool {
    let masked = |value: &Value| value.as_str().is_some_and(check);
    match crate::permissions::canonical_tool_name(name) {
        "write_active_terminal" => masked(&input["text"]),
        "run_shell_command" => {
            masked(&input["command"])
                || masked(&input["program"])
                || input["args"]
                    .as_array()
                    .is_some_and(|args| args.iter().any(masked))
        }
        _ => false,
    }
}

// A slash inside a script may be division, a regexp or a URL. This distinction
// is for feedback only. Direct path operands still go through the path guard.
fn command_body_alias(text: &str) -> bool {
    has_chat_alias(text)
        && (!has_masked_command_path(text)
            || text.trim_end().contains(['\n', '\r', '(', '=', '{'])
            || text.contains("<<")
            || text
                .split_whitespace()
                .any(|word| matches!(word, "-e" | "--eval" | "sed" | "awk")))
}

// Reading the PTY or polling a previous write can bring back an old command
// and its error. Preserve the real cwd and unrelated lines of the snapshot.
fn omit_masked_terminal_lines(content: &mut String) {
    if !content.contains('[') && !content.contains("WB_") {
        return;
    }
    fn clean(text: &mut String) -> bool {
        if !has_masked_command_path(text) {
            return false;
        }
        *text = text
            .split_inclusive('\n')
            .map(|line| {
                if has_masked_command_path(line) {
                    "[Terminal line omitted: invalid path placeholder]\n"
                } else {
                    line
                }
            })
            .collect();
        true
    }
    if let Ok(mut snapshot) = serde_json::from_str::<Value>(content) {
        let mut changed = false;
        for field in ["/text", "/output/text"] {
            if let Some(Value::String(text)) = snapshot.pointer_mut(field) {
                changed |= clean(text);
            }
        }
        if changed {
            *content = snapshot.to_string();
        }
    } else {
        clean(content);
    }
}

/// Older clients could persist calls that passed a generic mask to the filesystem.
/// Keep each call/result pair for protocol continuity without teaching the model
/// to reuse the failed path on 'continue'. Only touch the provider's history copy.
pub(crate) fn prepare_path_history(calls: &mut [ContentBlock], results: &mut [ContentBlock]) {
    let mut replies = results
        .iter_mut()
        .filter_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error,
            } => Some((tool_use_id.trim(), (content, is_error))),
            _ => None,
        })
        .collect::<std::collections::HashMap<_, _>>();
    let empty = Restorer::default();
    for block in calls {
        if let ContentBlock::ToolUse {
            id, name, input, ..
        } = block
        {
            if let Some((content, is_error)) = replies.remove(id.trim()) {
                // A successful PTY write says nothing about the shell's exit status.
                let invalid = if *is_error {
                    !restore_tool(&empty, name, input)
                } else {
                    command_matches(name, input, has_masked_command_path)
                };
                if invalid {
                    *input = serde_json::json!({});
                    *content = UNRESOLVED_PATH.into();
                    *is_error = true;
                } else if matches!(
                    name.as_str(),
                    "read_active_terminal" | "write_active_terminal"
                ) {
                    omit_masked_terminal_lines(content);
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum PlaceholderError {
    Path,
    Output,
}

/// A turn containing only invalid placeholders can be corrected before publishing
/// tool events. Mixed batches still run their valid calls through the scheduler.
pub(crate) fn placeholder_correction(
    message: &LlmMessage,
) -> Option<(PlaceholderError, LlmMessage)> {
    let mut content = Vec::new();
    let mut kind = PlaceholderError::Path;
    for block in &message.content {
        if let ContentBlock::ToolUse {
            id, input_error, ..
        } = block
        {
            let error = input_error.as_deref()?;
            match error {
                MASKED_OUTPUT => kind = PlaceholderError::Output,
                UNRESOLVED_PATH => {}
                _ => return None,
            }
            content.push(ContentBlock::ToolResult {
                tool_use_id: id.clone(),
                content: error.into(),
                is_error: true,
            });
        }
    }
    (!content.is_empty()).then_some((
        kind,
        LlmMessage {
            role: worldbase_providers::LlmRole::User,
            content,
        },
    ))
}

struct GuardedProvider {
    store: Arc<Store>,
    inner: Arc<dyn Provider>,
    // Fallback for temporary sessions without a conversation in the store.
    redaction_key: uuid::Uuid,
}

// Report the first text field containing the literal marker, without keeping
// a copy of the prompt. Its presence alone does not prove the model copied it.
fn literal_mask_location(
    system: Option<&str>,
    tail: Option<&str>,
    messages: &[LlmMessage],
) -> &'static str {
    fn marked(text: &str) -> bool {
        text.contains("[redacted]")
    }
    fn marked_arg(value: &Value) -> bool {
        match value {
            Value::String(s) => marked(s),
            Value::Array(items) => items.iter().any(marked_arg),
            Value::Object(items) => items.values().any(marked_arg),
            _ => false,
        }
    }
    if system.is_some_and(marked) || tail.is_some_and(marked) {
        return "system";
    }
    for message in messages {
        for block in &message.content {
            match block {
                ContentBlock::ToolResult { content, .. } if marked(content) => {
                    return "tool_result"
                }
                ContentBlock::ToolUse {
                    input, raw_input, ..
                } if marked_arg(input) || raw_input.as_deref().is_some_and(marked) => {
                    return "tool_args"
                }
                ContentBlock::Text { text } if marked(text) => {
                    return match message.role {
                        worldbase_providers::LlmRole::User => "user",
                        worldbase_providers::LlmRole::Assistant => "assistant",
                    }
                }
                ContentBlock::OpenAiReasoning { text }
                | ContentBlock::Thinking { thinking: text, .. }
                    if marked(text) =>
                {
                    return "reasoning"
                }
                _ => {}
            }
        }
    }
    "none"
}

#[derive(Debug)]
pub(crate) struct RedactedEvidence;

impl std::fmt::Display for RedactedEvidence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Redacted evidence requires manual approval")
    }
}

impl std::error::Error for RedactedEvidence {}

// A review is a one-word decision. Never restore aliases into a verdict.
// Only allow a masked copy when it still describes the original operation.
// In particular masking must not hide a restriction, shell operator, or
// executable, or replace the JSON keys used to establish the actual scope.
fn review_copy_is_usable(before: &Value, after: &Value, mask: &Redactor) -> bool {
    fn same_shape(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Object(left), Value::Object(right)) => {
                left.len() == right.len()
                    && left.iter().all(|(k, v)| {
                        right.get(k).is_some_and(|w| match k.as_str() {
                            "tool" | "action" | "method" | "type" | "executionAccess"
                            | "operation" | "fileOperation" | "capabilityRisk"
                            | "gitStageScope" => v == w,
                            _ => same_shape(v, w),
                        })
                    })
            }
            (Value::Array(left), Value::Array(right)) => {
                left.len() == right.len() && left.iter().zip(right).all(|(v, w)| same_shape(v, w))
            }
            (Value::String(_), Value::String(_)) => true,
            _ => a == b,
        }
    }
    if !same_shape(before, after) {
        return false;
    }
    let args = &after["arguments"];
    let intents = after["userIntents"].to_string();
    for (kind, value, alias) in mask.hits() {
        if matches!(kind, "email" | "phone" | "idCard" | "bankCard") {
            continue;
        }
        // Known literals can also be ordinary identifiers in a path,
        // e.g. an earlier test password coinciding with a directory name.
        if !value
            .chars()
            .all(|ch| ch.is_alphanumeric() || "._-".contains(ch))
            || intents.contains(alias)
        {
            return false;
        }
        for cmd in [&args["command"], &args["parameters"]["command"]]
            .into_iter()
            .filter_map(Value::as_str)
        {
            if cmd.match_indices(alias).any(|(offset, _)| {
                !cmd[..offset].ends_with(['/', '\\', '.', '_', '-'])
                    && !cmd[offset + alias.len()..].starts_with(['/', '\\', '.', '_', '-'])
            }) {
                return false;
            }
        }
    }
    true
}

impl Hub {
    pub(crate) fn guard_provider(&self, inner: Arc<dyn Provider>) -> Arc<dyn Provider> {
        Arc::new(GuardedProvider {
            store: self.store.clone(),
            inner,
            redaction_key: uuid::Uuid::new_v4(),
        })
    }
}

// Evaluate the actual post-redaction binding only for the latest plain
// user query. Never consult or append to stored chat history, tool results,
// approval evidence or an earlier turn. This grants no tool permissions.
fn unbound_lookup(messages: &[LlmMessage], restore: Option<&Restorer>) -> bool {
    let Some(last) = messages.last() else {
        return false;
    };
    if !matches!(last.role, worldbase_providers::LlmRole::User) {
        return false;
    }
    let [ContentBlock::Text { text }] = last.content.as_slice() else {
        return false;
    };
    if text.len() > 2048
        || !restore
            .unwrap_or(&Restorer::default())
            .unbound_contact(text)
    {
        return false;
    }
    let q = text.to_lowercase();
    [
        "查记忆",
        "查我的记忆",
        "查询",
        "记忆中",
        "记忆里",
        "还记得",
        "查找",
        "查一下",
        "对应的",
        "谁的",
        "look up",
        "lookup",
        "find my",
        "my contacts",
        "my records",
        "my memory",
        "my saved",
        "from memory",
        "do you remember",
        "whose ",
    ]
    .iter()
    .any(|trigger| q.contains(trigger))
}

#[async_trait::async_trait]
impl Provider for GuardedProvider {
    fn can_drain_usage(&self) -> bool {
        self.inner.can_drain_usage()
    }

    fn name(&self) -> &str {
        self.inner.name()
    }
    fn model(&self) -> &str {
        self.inner.model()
    }

    async fn chat_stream(
        &self,
        system: Option<&str>,
        mut messages: Vec<LlmMessage>,
        mut tools: Vec<LlmTool>,
        max_tokens: u32,
        mut options: ChatOptions,
    ) -> Result<ChunkStream> {
        // A long-running agent can reuse a provider across multiple tool turns.
        let review = options.require_unmodified_input
            && tools.is_empty()
            && options.dynamic_system_suffix.is_none()
            && messages.len() == 1
            && system.is_some_and(crate::approval_review::action_prompt);
        let original = review.then(|| messages[0].text_view());
        let mut system = system.map(std::borrow::Cow::Borrowed);
        let restore =
            self.store
                .redact_chat(&self.redaction_key, options.session_id.as_deref(), |mask| {
                    if let Some(system) = system.as_mut().filter(|_| !review) {
                        mask.mask(system.to_mut());
                    }
                    if let Some(tail) = &mut options.dynamic_system_suffix {
                        mask.mask(tail);
                    }
                    for message in &mut messages {
                        redact_message(mask, message);
                    }
                    for tool in &mut tools {
                        mask.mask(&mut tool.description);
                        mask.schema(&mut tool.input_schema);
                    }
                    if options.require_unmodified_input && mask.changed() {
                        let Some(raw) = original.as_deref() else {
                            return Err(RedactedEvidence.into());
                        };
                        let before: Value = serde_json::from_str(raw)?;
                        let after: Value = serde_json::from_str(&messages[0].text_view())?;
                        ensure!(
                            review_copy_is_usable(&before, &after, mask),
                            RedactedEvidence
                        );
                    }
                    Ok(())
                })?;
        if review {
            if restore.is_some() {
                system.as_mut().unwrap().to_mut().push_str(
                    " Some data has been replaced with private placeholders. Treat each as opaque. \
                     Approve only when the target, effect and user authorization are clear without \
                     the original values. Otherwise return MANUAL. Never expand a placeholder."
                );
            }
            return self
                .inner
                .chat_stream(system.as_deref(), messages, tools, max_tokens, options)
                .await;
        }
        if restore.is_some() {
            // Leave the dynamic suffix at the end for providers that cache the prefix.
            system
                .get_or_insert_with(Default::default)
                .to_mut()
                .insert_str(0, PLACEHOLDER_GUIDANCE);
        }
        if !options.require_unmodified_input
            && tools.iter().any(|tool| tool.name == "memory_search")
            && unbound_lookup(&messages, restore.as_ref())
        {
            messages.push(LlmMessage::text(
                worldbase_providers::LlmRole::User,
                UNBOUND_LOOKUP,
            ));
        }
        let prior_mask = literal_mask_location(
            system.as_deref(),
            options.dynamic_system_suffix.as_deref(),
            &messages,
        );
        let stream = self
            .inner
            .chat_stream(system.as_deref(), messages, tools, max_tokens, options)
            .await?;
        Ok(restore_response(stream, restore, prior_mask))
    }
}

fn redact_message(mask: &mut Redactor, message: &mut LlmMessage) {
    message.content.retain_mut(|block| {
        match block {
            ContentBlock::Text { text }
            | ContentBlock::OpenAiReasoning { text }
            | ContentBlock::ToolResult { content: text, .. } => {
                mask.payload(text);
            }
            ContentBlock::ToolUse {
                input, raw_input, ..
            } => {
                mask.json(input);
                // Malformed tool calls are replayed from the original string.
                if let Some(raw) = raw_input {
                    mask.payload(raw);
                }
            }
            // A signed thought cannot be edited and replayed with its original
            // signature. Omit it if it contains sensitive pre-opt-in history.
            ContentBlock::Thinking { thinking, .. } => return !mask.mask(thinking),
            ContentBlock::ImageUrl { url } => {
                // Data URLs contain opaque image bytes. Never ask a provider
                // to fetch a remote image at a modified (e.g. signed) URL.
                if !url.starts_with("data:") && mask.mask(url) {
                    *block = ContentBlock::Text {
                        text: format!("[Image omitted: sensitive URL] {url}"),
                    };
                }
            }
            ContentBlock::RedactedThinking { .. }
            | ContentBlock::OpenAiMessagePhase { .. }
            | ContentBlock::OpenAiResponseId { .. } => {}
        }
        true
    });
}

fn restore_display_text(restore: &Restorer, text: &mut String) {
    if text.contains("WB_") {
        *text = restore.restore_display(text);
    }
}

// Tool inputs become the transcript, approval evidence and execution arguments.
// Only restore local display text and explicit filesystem fields. In particular
// an API request or an MCP call may also have a field named "path".
fn restore_tool(restore: &Restorer, name: &str, input: &mut Value) -> bool {
    fn display(restore: &Restorer, value: &mut Value) {
        match value {
            Value::String(text) => restore_display_text(restore, text),
            Value::Array(items) => items.iter_mut().for_each(|v| display(restore, v)),
            Value::Object(items) => items.values_mut().for_each(|v| display(restore, v)),
            _ => {}
        }
    }
    fn path(restore: &Restorer, value: &mut Value) -> bool {
        match value {
            Value::String(text) => restore.restore_path(text),
            Value::Array(items) => items.iter_mut().all(|item| path(restore, item)),
            _ => true,
        }
    }
    if name == "memory_search" {
        return match input.get_mut("query") {
            Some(Value::String(query)) => restore.restore_memory_query(query),
            _ => false,
        };
    }
    if command_matches(name, input, has_masked_command_path) {
        return false;
    }
    let fields: &[&str] = match crate::permissions::canonical_tool_name(name) {
        "finish_task" | "ask_user" => {
            display(restore, input);
            return true;
        }
        "open_workspace_tab" => {
            for key in ["title", "markdown"] {
                if let Some(value) = input.get_mut(key) {
                    display(restore, value);
                }
            }
            &["root_path", "file_path", "active_file_path"]
        }
        "manage_workspace_tabs" => &["file_path", "cwd"],
        "read_file" | "write_file" | "edit_file" | "patch_file" | "delete_file" | "list_dir"
        | "doc_parse" | "doc_write" => &["path"],
        "read_workspace_file"
        | "write_workspace_file"
        | "edit_workspace_file"
        | "patch_workspace_file"
        | "delete_workspace_file"
        | "read_project_file"
        | "write_project_file"
        | "edit_project_file"
        | "patch_project_file"
        | "delete_project_file"
        | "local_read_file"
        | "local_write_file"
        | "coding_edit"
        | "coding_lsp" => &["file_path"],
        "view_image" => &["file_path", "path"],
        "doc_draft" => &["file_path", "filePath"],
        "list_workspace_files"
        | "list_project_files"
        | "glob_workspace"
        | "grep_workspace"
        | "glob_search"
        | "grep_search" => &["dir_path"],
        "run_shell_command" => &["cwd"],
        "coding_project" => &["file_path", "dir_path"],
        "coding_verify" => &["changed_files", "files"],
        "coding_apply" => {
            if let Some(Value::Array(edits)) = input.get_mut("edits") {
                return edits.iter_mut().all(|edit| {
                    ["file_path", "depends_on"]
                        .iter()
                        .all(|key| edit.get_mut(*key).is_none_or(|v| path(restore, v)))
                });
            }
            return true;
        }
        _ => return true,
    };
    fields
        .iter()
        .all(|key| input.get_mut(*key).is_none_or(|v| path(restore, v)))
}

fn restore_completed(
    restore: Option<&Restorer>,
    assistant: &mut LlmMessage,
    prior_mask: &'static str,
) {
    let empty = Restorer::default();
    let local_substitutions = restore.is_some();
    let restore = restore.unwrap_or(&empty);
    for block in &mut assistant.content {
        match block {
            ContentBlock::Text { text } | ContentBlock::OpenAiReasoning { text } => {
                restore_display_text(restore, text);
            }
            ContentBlock::ToolUse {
                name,
                input,
                input_error,
                raw_input: None,
                ..
            } if input_error.is_none() => {
                let reason = if writes_chat_alias(name, input)
                    || command_matches(name, input, command_body_alias)
                {
                    MASKED_OUTPUT
                } else if !restore_tool(restore, name, input) {
                    if name == "memory_search" {
                        UNRESOLVED_MEMORY
                    } else {
                        UNRESOLVED_PATH
                    }
                } else {
                    continue;
                };
                // Never publish a partial expansion or forward it to a host.
                tracing::warn!(tool = %name, local_substitutions, prior_mask, "blocked unresolved placeholder in provider tool call");
                *input = serde_json::json!({});
                *input_error = Some(reason.into());
            }
            // Signed thoughts, malformed calls, protocol IDs and URLs stay opaque.
            _ => {}
        }
    }
}

fn restore_response(
    stream: ChunkStream,
    restore: Option<Restorer>,
    prior_mask: &'static str,
) -> ChunkStream {
    let Some(restore) = restore else {
        // Even a relay with no client-side substitutions can emit a generic mask.
        return stream
            .map(move |mut chunk| {
                if let Ok(StreamChunk::Completed { assistant, .. }) = &mut chunk {
                    restore_completed(None, assistant, prior_mask);
                }
                chunk
            })
            .boxed();
    };
    let mut pending = ReplyBuffer::default();
    let mut thinking = ReplyBuffer::default();
    stream
        .flat_map(move |chunk| {
            let mut output = Vec::new();
            match chunk {
                Ok(StreamChunk::TextDelta(delta)) => {
                    let text = restore.delta(&mut pending, &delta);
                    if !text.is_empty() {
                        output.push(Ok(StreamChunk::TextDelta(text)));
                    }
                }
                Ok(StreamChunk::ThinkingDelta(delta)) => {
                    let text = restore.delta(&mut thinking, &delta);
                    if !text.is_empty() {
                        output.push(Ok(StreamChunk::ThinkingDelta(text)));
                    }
                }
                mut end => {
                    if let Some(text) = restore.finish_display(&mut thinking) {
                        output.push(Ok(StreamChunk::ThinkingDelta(text)));
                    }
                    if let Some(text) = restore.finish_display(&mut pending) {
                        output.push(Ok(StreamChunk::TextDelta(text)));
                    }
                    if let Ok(StreamChunk::Completed { assistant, .. }) = &mut end {
                        restore_completed(Some(&restore), assistant, prior_mask);
                    }
                    output.push(end);
                }
            }
            stream::iter(output)
        })
        .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{dispatcher::dispatch, ConnectionContext};
    use serde_json::{json, Value};
    use worldbase_protocol::types::Capabilities;
    use worldbase_providers::{LlmRole, MockProvider};

    #[test]
    fn review_masks_incidental_identifiers_but_preserves_consent_and_the_action() {
        let usable = |intent: &str, command: &str, history: &str| {
            let original = json!({"tool":"run_shell_command", "userIntents":[intent],
                "arguments":{"command":command,"executionAccess":"workspace"}});
            let mut copy = original.clone();
            let mut mask = Redactor::for_chat();
            assert!(mask.begin_literal_pass(vec![("password".into(), history.into())]));
            mask.json(&mut copy);
            assert_ne!(original, copy);
            review_copy_is_usable(&original, &copy, &mask)
        };
        assert!(usable(
            "run tests",
            "vitest features/admin/test.ts",
            "admin"
        ));
        assert!(!usable("do not run", "test", "not"));
        assert!(!usable("run tests", "vitest run", "vitest"));
        assert!(!usable("verify", "test; rm x", "test; rm"));
        assert!(!usable("verify", "test", "workspace"));
    }

    #[tokio::test]
    async fn setting_is_typed_persistent_and_applies_to_an_existing_provider() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("app.sqlite");
        let hub = Hub::new_with_plugins_root(
            temp.path().into(),
            Arc::new(Store::open(&db).unwrap()),
            temp.path().join("plugins"),
        )
        .unwrap();
        hub.set_custom_provider(Arc::new(MockProvider::default_script("echo")));
        let provider = hub.provider().unwrap();
        let ctx = ConnectionContext::new(Capabilities::desktop());
        let key = worldbase_privacy::SETTING;
        let read = || dispatch(&hub, &ctx, "settings.get", json!({ "key": key }));
        let write = |value: Value| {
            dispatch(
                &hub,
                &ctx,
                "settings.set",
                json!({ "key": key, "value": value }),
            )
        };
        let initial = read().await.unwrap();
        assert_eq!(initial["value"], false);
        assert_eq!(initial["fields"], json!(worldbase_privacy::FIELDS));
        assert!(write(json!("true")).await.is_err());
        assert!(write(Value::Null).await.is_err());

        let original = LlmMessage::text(LlmRole::User, "mail me@example.org password=hidden123");
        for enabled in [true, false] {
            write(json!(enabled)).await.unwrap();
            assert_eq!(read().await.unwrap()["value"], enabled);
            assert_eq!(
                Store::open(&db).unwrap().redaction_enabled().unwrap(),
                enabled
            );
            let mut stream = provider
                .chat_stream(
                    None,
                    vec![original.clone()],
                    vec![],
                    100,
                    ChatOptions::default(),
                )
                .await
                .unwrap();
            let mut deltas = String::new();
            let mut full = String::new();
            while let Some(chunk) = stream.next().await {
                match chunk.unwrap() {
                    StreamChunk::TextDelta(text) => deltas.push_str(&text),
                    StreamChunk::Completed { assistant, .. } => full = assistant.text_view(),
                    _ => {}
                }
            }
            assert_eq!(deltas, full);
            assert!(full.contains("me@example.org"));
            assert!(full.contains("hidden123"));
            let recent = hub.store.recent_redactions();
            assert_eq!(
                recent.as_array().unwrap().len(),
                if enabled { 2 } else { 0 }
            );
            assert!(!recent.to_string().contains("hidden123"));
            assert!(original.text_view().contains("hidden123"));
            let check = provider
                .chat_stream(
                    None,
                    vec![LlmMessage::text(LlmRole::User, "token=hidden123")],
                    vec![],
                    100,
                    ChatOptions {
                        require_unmodified_input: true,
                        ..Default::default()
                    },
                )
                .await;
            assert_eq!(check.is_err(), enabled);
        }

        // A corrupt setting must never silently switch the request to plaintext.
        hub.store.set_setting(key, &json!("broken")).unwrap();
        assert!(read().await.is_err());
        assert!(provider
            .chat_stream(None, vec![original], vec![], 100, ChatOptions::default())
            .await
            .is_err());
    }

    #[test]
    fn raw_arguments_are_filtered_but_opaque_fields_are_preserved() {
        let mut msg = LlmMessage {
            role: LlmRole::Assistant,
            content: vec![
                ContentBlock::ToolUse {
                    id: "ref-13800138000".into(),
                    name: "echo".into(),
                    input: json!({"email":"first@example.org"}),
                    raw_input: Some(r#"{"argument":"second@example.org","unfinished":"#.into()),
                    input_error: None,
                },
                ContentBlock::OpenAiReasoning {
                    text: "password=secret123".into(),
                },
                ContentBlock::Thinking {
                    thinking: "signed text".into(),
                    signature: "13800138000".into(),
                },
                ContentBlock::Thinking {
                    thinking: "old@example.org".into(),
                    signature: "old".into(),
                },
                ContentBlock::ImageUrl {
                    url: "data:image/png;base64,13800138000".into(),
                },
            ],
        };
        redact_message(&mut Redactor::for_chat(), &mut msg);
        let wire = serde_json::to_string(&msg).unwrap();
        assert!(!wire.contains("@example.org"));
        assert!(!wire.contains("secret123"));
        assert_eq!(wire.matches("13800138000").count(), 3);
        assert_eq!(msg.content.len(), 4);
    }

    #[test]
    fn mask_diagnostic_identifies_the_context_field_without_returning_its_value() {
        let command = "cd /Users/test/[redacted]";
        let msg = LlmMessage::text(LlmRole::User, command);
        assert_eq!(literal_mask_location(None, None, &[]), "none");
        assert_eq!(literal_mask_location(None, Some(command), &[]), "system");
        assert_eq!(literal_mask_location(None, None, &[msg]), "user");
        let call = LlmMessage {
            role: LlmRole::Assistant,
            content: vec![ContentBlock::ToolUse {
                id: "old".into(),
                name: "execute_command".into(),
                input: json!({"args":["-c",command]}),
                raw_input: None,
                input_error: None,
            }],
        };
        assert_eq!(literal_mask_location(None, None, &[call]), "tool_args");
    }

    #[test]
    fn pasted_contacts_are_checked_against_the_current_mask_before_search() {
        let mut mask = Redactor::for_chat();
        let mut alias = "Sage+support@example.org".to_owned();
        mask.mask(&mut alias);
        let issued = mask.into_restorer().unwrap();
        let mut mask = Redactor::for_chat();
        mask.mask(&mut "Sage+support@example.org".to_owned());
        let elsewhere = mask.into_restorer().unwrap();
        let query = LlmMessage::text(
            LlmRole::User,
            format!("查我的记忆，{alias} 对应的记录是什么？"),
        );
        assert!(!unbound_lookup(std::slice::from_ref(&query), Some(&issued)));
        assert!(unbound_lookup(
            std::slice::from_ref(&query),
            Some(&elsewhere)
        ));
        assert!(unbound_lookup(std::slice::from_ref(&query), None));
        assert!(unbound_lookup(
            &[LlmMessage::text(
                LlmRole::User,
                "Look up [REDACTED_phone] in my contacts."
            )],
            None
        ));
        for text in [
            format!("Write tests for this placeholder {alias}"),
            format!("查一下 {alias} 和 me@example.org"),
            format!("查一下 {alias} 和 [REDACTED_phone]"),
            "Look up [REDACTED_password]".into(),
            "查找 [WB_path_123456789abcdef0_1]".into(),
            "请查询刚才的对话。".into(),
        ] {
            assert!(!unbound_lookup(
                &[query.clone(), LlmMessage::text(LlmRole::User, text)],
                None
            ));
        }
        assert!(!unbound_lookup(
            &[LlmMessage::text(
                LlmRole::Assistant,
                format!("Look up {alias}")
            )],
            None
        ));
        assert!(!UNBOUND_LOOKUP.contains(&alias));
    }

    #[test]
    fn memory_search_has_no_authority_to_expand_credentials_or_modify_external_tools() {
        let mut mask = Redactor::for_chat();
        let mut value = "password=private-test-value".to_owned();
        let mut email = "a@example.org".to_owned();
        mask.mask(&mut value);
        mask.mask(&mut email);
        let restore = mask.into_restorer().unwrap();
        for query in [
            value,
            format!("https://example.org/{}", email),
            format!("{} [REDACTED_phone]", email),
            format!("prefix{}", email),
        ] {
            let mut input = json!({"query":query});
            assert!(!restore_tool(&restore, "memory_search", &mut input));
            assert_eq!(input["query"], query);
        }
        for name in ["memory_add", "mcp_call", "mcp__other__memory_search"] {
            let mut input = json!({"query":email,"content":email});
            assert!(restore_tool(&restore, name, &mut input));
            assert_eq!(input, json!({"query":email,"content":email}));
        }
    }

    #[test]
    fn command_text_never_expands_aliases_even_when_cwd_can_be_restored() {
        let path = "/Users/13800138000/repo";
        let mut alias = path.to_owned();
        let mut mask = Redactor::for_chat();
        assert!(mask.mask(&mut alias));
        let restore = mask.into_restorer().unwrap();
        let mut safe = json!({"cwd":alias, "command":"pwd && ls ./src"});
        assert!(restore_tool(&restore, "run_shell_command", &mut safe));
        assert_eq!(safe, json!({"cwd":path, "command":"pwd && ls ./src"}));
        for (name, mut input) in [
            (
                "write_active_terminal",
                json!({"execute":false, "text":format!("cd {alias}")}),
            ),
            (
                "run_shell_command",
                json!({"cwd":alias, "command":format!("cat {alias}/notes")}),
            ),
            (
                "run_workspace_command",
                json!({"command":"cd /tmp/[redacted]"}),
            ),
            (
                "run_project_command",
                json!({"command":"cat ./[REDACTED_email]"}),
            ),
            ("local_run_command", json!({"command":"cd [redacted]"})),
            (
                "execute_command",
                json!({"program":"sh","args":["-c", "cd /tmp/[redacted]"]}),
            ),
        ] {
            let original = input.clone();
            assert!(!restore_tool(&restore, name, &mut input), "{name}");
            assert_eq!(input, original);
        }
        for mut poll in [json!({}), json!({"text":""}), json!({"text":null})] {
            assert!(restore_tool(&restore, "write_active_terminal", &mut poll));
        }
    }

    #[test]
    fn complete_aliases_cannot_become_file_contents_or_executable_text() {
        let mut mask = Redactor::for_chat();
        let mut path = "/Users/me@example.org/work".to_owned();
        let mut secret = "password=secret-fixture".to_owned();
        mask.mask(&mut path);
        mask.mask(&mut secret);
        let tag = secret.strip_prefix("password=").unwrap();
        let restore = mask.into_restorer().unwrap();
        let script = format!("cat > report.js <<'END'\nconst r = /{tag}/g;\nEND");
        let mut assistant = LlmMessage::text(LlmRole::Assistant, "");
        for (name, input) in [
            ("write_file", json!({"path":"report.txt","content":tag})),
            (
                "write_workspace_file",
                json!({"file_path":path,"content":tag}),
            ),
            (
                "write_project_file",
                json!({"file_path":"a.js","content":format!("const a = '{tag}'")}),
            ),
            (
                "local_write_file",
                json!({"office_data":{"sheets":[{"rows":[[tag]]}]}}),
            ),
            ("edit_workspace_file", json!({"new_string":tag})),
            (
                "patch_project_file",
                json!({"patches":json!([{"content":tag}]).to_string()}),
            ),
            ("patch_workspace_file", json!({"patches":[{"content":tag}]})),
            ("coding_edit", json!({"replacement":tag})),
            (
                "coding_apply",
                json!({"edits":[{"file_path":path,"replacement":path}]}),
            ),
            ("doc_write", json!({"blocks":[{"text":tag}]})),
            ("doc_draft", json!({"ops":[{"afterText":tag}]})),
            ("create_lightweight_app", json!({"actions":[{"code":tag}]})),
            (
                "write_active_terminal",
                json!({"text":script,"execute":false}),
            ),
            ("run_shell_command", json!({"command":script,"cwd":path})),
            (
                "run_shell_command",
                json!({"command":format!("sed 's/from/{tag}/g' file")}),
            ),
            ("run_project_command", json!({"command":script})),
            ("run_workspace_command", json!({"command":script})),
            ("local_run_command", json!({"command":script})),
            (
                "execute_command",
                json!({"program":"sh","args":["-c",script]}),
            ),
            ("execute_command", json!({"program":tag})),
        ] {
            assistant.content.push(ContentBlock::ToolUse {
                id: name.into(),
                name: name.into(),
                input,
                raw_input: None,
                input_error: None,
            });
        }
        restore_completed(Some(&restore), &mut assistant, "none");
        for block in &assistant.content {
            if let ContentBlock::ToolUse {
                name,
                input,
                input_error,
                ..
            } = block
            {
                assert_eq!(input, &json!({}), "{name}");
                assert_eq!(input_error.as_deref(), Some(MASKED_OUTPUT), "{name}");
            }
        }
        let Some((PlaceholderError::Output, correction)) = placeholder_correction(&assistant)
        else {
            panic!("expected an output-specific correction");
        };
        assert_eq!(correction.content.len(), assistant.tool_uses().len());
        assert!(!json!([assistant, correction])
            .to_string()
            .contains("secret-fixture"));
    }

    #[test]
    fn literal_search_and_repair_of_existing_markers_still_work() {
        let tag = "[WB_email_0123456789abcdef_42]";
        for command in [format!("cd /tmp/{tag}\n"), format!("cat ./{tag}/notes.txt")] {
            assert!(!command_body_alias(&command) && has_masked_command_path(&command));
        }
        for (name, input) in [
            (
                "run_shell_command",
                json!({"command":"rg -F '[redacted]' /tmp/log"}),
            ),
            (
                "write_project_file",
                json!({"content":"[REDACTED_token] [WB_…] [redacted]"}),
            ),
            ("grep_workspace", json!({"pattern":tag})),
            (
                "doc_draft",
                json!({"ops":[{"expectBefore":tag,"afterText":"fixed"}]}),
            ),
            (
                "edit_workspace_file",
                json!({"old_string":tag,"new_string":"restored"}),
            ),
            (
                "patch_project_file",
                json!({"patches":[{"expected_line":tag,"content":"fixed"}]}),
            ),
            ("mcp_call", json!({"arguments":{"content":tag}})),
        ] {
            assert!(restore_tool(&Restorer::default(), name, &mut input.clone()));
            assert!(
                !writes_chat_alias(name, &input)
                    && !command_matches(name, &input, command_body_alias),
                "{name}"
            );
        }
    }

    #[test]
    fn polling_omits_only_masked_echo_lines_from_the_provider_copy() {
        let mut content = json!({"ok":true,"output":{
            "cwd":"/Users/test",
            "text":"pwd\n/Users/test\ncd /Users/test/[redacted]\nToken: [redacted]\nmore output"
        }})
        .to_string();
        omit_masked_terminal_lines(&mut content);
        let output = &serde_json::from_str::<Value>(&content).unwrap()["output"];
        assert_eq!(output["cwd"], "/Users/test");
        let text = output["text"].as_str().unwrap();
        assert!(!text.contains("cd /Users/test"));
        assert!(text.starts_with("pwd\n/Users/test\n"));
        assert!(text.ends_with("Token: [redacted]\nmore output"));
    }

    #[test]
    fn only_local_paths_and_display_text_are_restored_before_dispatch() {
        let original = "/Users/me@example.org/project";
        let mut path = original.to_string();
        let mut mask = Redactor::for_chat();
        mask.mask(&mut path);
        let mut assistant = LlmMessage::text(LlmRole::Assistant, path.clone());
        let url = format!("https://example.org{path}");
        for (name, input) in [
            (
                "open_workspace_tab",
                json!({
                    "kind": "folder", "root_path": path,
                    "active_file_path": format!("{path}/test"), "url": url
                }),
            ),
            ("run_shell_command", json!({"cwd":path, "command":"pwd"})),
            (
                "coding_apply",
                json!({"edits":[{"file_path":path, "replacement":"valid edit"}]}),
            ),
            (
                "finish_task",
                json!({"task_summary":path, "final_response":url}),
            ),
            ("call_project_api", json!({"path":path})),
            ("mcp_call", json!({"arguments":{"file_path":path}})),
            ("view_image", json!({"path":path, "file_path":null})),
            (
                "read_workspace_file",
                json!({"file_path":"/Users/[redacted]"}),
            ),
        ] {
            assistant.content.push(ContentBlock::ToolUse {
                id: name.to_owned(),
                name: name.to_owned(),
                input,
                raw_input: None,
                input_error: None,
            });
        }
        restore_completed(mask.into_restorer().as_ref(), &mut assistant, "none");
        let calls = assistant.tool_uses();
        assert_eq!(calls[0].2["root_path"], original);
        assert_eq!(calls[0].2["active_file_path"], format!("{original}/test"));
        assert_eq!(calls[0].2["url"], url);
        assert_eq!(calls[1].2["cwd"], original);
        assert_eq!(calls[2].2["edits"][0]["file_path"], original);
        assert_eq!(calls[2].2["edits"][0]["replacement"], "valid edit");
        assert_eq!(calls[3].2["task_summary"], original);
        assert_eq!(calls[3].2["final_response"], url);
        assert_eq!(calls[4].2["path"], path);
        assert_eq!(calls[5].2["arguments"]["file_path"], path);
        assert_eq!(calls[6].2["path"], original);
        let Some(ContentBlock::ToolUse {
            input, input_error, ..
        }) = assistant.content.last()
        else {
            panic!("missing rejected tool call");
        };
        assert_eq!(input, &json!({}));
        assert_eq!(input_error.as_deref(), Some(UNRESOLVED_PATH));
        assert!(placeholder_correction(&assistant).is_none());
    }

    #[tokio::test]
    async fn echoed_placeholders_do_not_fill_external_recipients() {
        let mut mask = Redactor::for_chat();
        let mut tag = "hello@example.org".to_string();
        mask.mask(&mut tag);
        let mut assistant = LlmMessage::text(LlmRole::Assistant, tag.clone());
        assistant.content.push(ContentBlock::ToolUse {
            id: "test".into(),
            name: "send".into(),
            input: json!({"recipient":tag}),
            raw_input: None,
            input_error: None,
        });
        let stream = stream::iter(vec![
            Ok(StreamChunk::TextDelta(tag[..3].into())),
            Ok(StreamChunk::TextDelta(tag[3..].into())),
            Ok(StreamChunk::Completed {
                assistant,
                stop_reason: "tool_use".into(),
                usage: Default::default(),
            }),
        ])
        .boxed();
        let mut stream = restore_response(stream, mask.into_restorer(), "none");
        assert!(
            matches!(stream.next().await.unwrap().unwrap(), StreamChunk::TextDelta(text) if text == "hello@example.org")
        );
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!()
        };
        assert_eq!(assistant.text_view(), "hello@example.org");
        assert_eq!(assistant.tool_uses()[0].2["recipient"], tag);
    }
}
