//! Apply privacy settings at the last common boundary before the wire
//! adapters. The store, approval UI and tool executor keep their own inputs.

use crate::Hub;
use anyhow::{ensure, Result};
use futures::{stream, StreamExt};
use std::sync::Arc;
use worldbase_memory::Store;
use worldbase_privacy::{Redactor, ReplyBuffer, Restorer};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmTool, Provider, StreamChunk,
};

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
        let stream = self
            .inner
            .chat_stream(system.as_deref(), messages, tools, max_tokens, options)
            .await?;
        Ok(match restore {
            Some(restore) => restore_text(stream, restore),
            None => stream,
        })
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

// Restore only text for the local reader. Never expand model-controlled tool
// arguments, image URLs, IDs, or signed blocks into private values.
fn restore_text(stream: ChunkStream, restore: Restorer) -> ChunkStream {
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
                        for block in &mut assistant.content {
                            if let ContentBlock::Text { text } = block {
                                *text = restore.restore(text);
                            }
                        }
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

    #[tokio::test]
    async fn echoed_placeholders_restore_local_text_only() {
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
        let mut stream = restore_text(stream, mask.into_restorer().unwrap());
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
