//! Apply privacy settings at the last common boundary before the wire
//! adapters. The store, approval UI and tool executor keep their own inputs.

use crate::Hub;
use anyhow::{ensure, Result};
use futures::{stream, StreamExt};
use serde_json::Value;
use std::sync::Arc;
use worldbase_memory::Store;
use worldbase_privacy::{Redactor, ReplyBuffer, Restorer};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmTool, Provider, StreamChunk,
};

const PLACEHOLDER_GUIDANCE: &str = "Copy each [WB_…] placeholder from this request verbatim, \
including brackets, case and digits, in replies and local file paths (root_path, file_path, cwd). \
The client restores these locally. Never guess, shorten, or substitute [redacted]. \
Use cwd and relative paths instead of embedding placeholders in shell commands.\n\n";

const UNRESOLVED_PATH: &str = "This path contains an invalid placeholder. Do not reuse it. \
Use a relative path in the selected folder, or copy the exact path verbatim from the current \
request or a successful directory listing. If unavailable, ask the user to select the folder.";

/// Older clients could persist calls that passed a generic mask to the filesystem.
/// Keep each call/result pair for protocol continuity without teaching the model
/// to reuse the failed path on 'continue'. Only touch the provider's history copy.
pub(crate) fn prepare_path_history(calls: &mut [ContentBlock], results: &mut [ContentBlock]) {
    let mut failures = results
        .iter_mut()
        .filter_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error: true,
            } => Some((tool_use_id.trim(), content)),
            _ => None,
        })
        .collect::<std::collections::HashMap<_, _>>();
    if failures.is_empty() {
        return;
    }
    let empty = Restorer::default();
    for block in calls {
        if let ContentBlock::ToolUse {
            id, name, input, ..
        } = block
        {
            if let Some(error) = failures.remove(id.trim()) {
                if !restore_tool(&empty, name, input) {
                    *input = serde_json::json!({});
                    *error = UNRESOLVED_PATH.into();
                }
            }
        }
    }
}

/// A turn containing only unusable paths can be corrected before publishing
/// tool events. Mixed batches still run their valid calls through the scheduler.
pub(crate) fn path_correction(message: &LlmMessage) -> Option<LlmMessage> {
    let mut content = Vec::new();
    for block in &message.content {
        if let ContentBlock::ToolUse {
            id, input_error, ..
        } = block
        {
            if input_error.as_deref() != Some(UNRESOLVED_PATH) {
                return None;
            }
            content.push(ContentBlock::ToolResult {
                tool_use_id: id.clone(),
                content: UNRESOLVED_PATH.into(),
                is_error: true,
            });
        }
    }
    (!content.is_empty()).then_some(LlmMessage {
        role: worldbase_providers::LlmRole::User,
        content,
    })
}

struct GuardedProvider {
    store: Arc<Store>,
    inner: Arc<dyn Provider>,
}

impl Hub {
    pub(crate) fn guard_provider(&self, inner: Arc<dyn Provider>) -> Arc<dyn Provider> {
        Arc::new(GuardedProvider {
            store: self.store.clone(),
            inner,
        })
    }
}

#[async_trait::async_trait]
impl Provider for GuardedProvider {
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
        let mut system = system.map(std::borrow::Cow::Borrowed);
        let restore = self.store.redact_outbound("chat", |mask| {
            if let Some(system) = &mut system {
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
            ensure!(
                !options.require_unmodified_input || !mask.changed(),
                "Redacted evidence requires manual approval"
            );
            Ok(())
        })?;
        if restore.is_some() {
            // Leave the dynamic suffix at the end for providers that cache the prefix.
            system
                .get_or_insert_with(Default::default)
                .to_mut()
                .insert_str(0, PLACEHOLDER_GUIDANCE);
        }
        let stream = self
            .inner
            .chat_stream(system.as_deref(), messages, tools, max_tokens, options)
            .await?;
        Ok(restore_response(stream, restore))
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
            ContentBlock::RedactedThinking { .. } | ContentBlock::OpenAiResponseId { .. } => {}
        }
        true
    });
}

fn restore_display_text(restore: &Restorer, text: &mut String) {
    if text.contains("[WB_") {
        *text = restore.restore(text);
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
    let fields: &[&str] = match name {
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
        | "view_image"
        | "coding_edit"
        | "coding_lsp" => &["file_path"],
        "doc_draft" => &["file_path", "filePath"],
        "list_workspace_files"
        | "list_project_files"
        | "glob_workspace"
        | "grep_workspace"
        | "glob_search"
        | "grep_search" => &["dir_path"],
        "run_shell_command"
        | "run_workspace_command"
        | "run_project_command"
        | "execute_command"
        | "local_run_command" => &["cwd"],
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

fn restore_completed(restore: &Restorer, assistant: &mut LlmMessage) {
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
                if !restore_tool(restore, name, input) {
                    // Never publish a partial expansion or forward it to a host.
                    *input = serde_json::json!({});
                    *input_error = Some(UNRESOLVED_PATH.into());
                }
            }
            // Signed thoughts, malformed calls, protocol IDs and URLs stay opaque.
            _ => {}
        }
    }
}

fn restore_response(stream: ChunkStream, restore: Option<Restorer>) -> ChunkStream {
    let Some(restore) = restore else {
        // Even a relay with no client-side substitutions can emit a generic mask.
        let empty = Restorer::default();
        return stream
            .map(move |mut chunk| {
                if let Ok(StreamChunk::Completed { assistant, .. }) = &mut chunk {
                    restore_completed(&empty, assistant);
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
                    if let Some(text) = thinking.finish() {
                        output.push(Ok(StreamChunk::ThinkingDelta(text)));
                    }
                    if let Some(text) = pending.finish() {
                        output.push(Ok(StreamChunk::TextDelta(text)));
                    }
                    if let Ok(StreamChunk::Completed { assistant, .. }) = &mut end {
                        restore_completed(&restore, assistant);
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
                json!({"edits":[{"file_path":path, "replacement":path}]}),
            ),
            (
                "finish_task",
                json!({"task_summary":path, "final_response":url}),
            ),
            ("call_project_api", json!({"path":path})),
            ("mcp_call", json!({"arguments":{"file_path":path}})),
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
        restore_completed(&mask.into_restorer().unwrap(), &mut assistant);
        let calls = assistant.tool_uses();
        assert_eq!(calls[0].2["root_path"], original);
        assert_eq!(calls[0].2["active_file_path"], format!("{original}/test"));
        assert_eq!(calls[0].2["url"], url);
        assert_eq!(calls[1].2["cwd"], original);
        assert_eq!(calls[2].2["edits"][0]["file_path"], original);
        assert_eq!(calls[2].2["edits"][0]["replacement"], path);
        assert_eq!(calls[3].2["task_summary"], original);
        assert_eq!(calls[3].2["final_response"], url);
        assert_eq!(calls[4].2["path"], path);
        assert_eq!(calls[5].2["arguments"]["file_path"], path);
        let Some(ContentBlock::ToolUse {
            input, input_error, ..
        }) = assistant.content.last()
        else {
            panic!("missing rejected tool call");
        };
        assert_eq!(input, &json!({}));
        assert_eq!(input_error.as_deref(), Some(UNRESOLVED_PATH));
        assert!(path_correction(&assistant).is_none());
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
        let mut stream = restore_response(stream, mask.into_restorer());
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
