//! LLM provider 抽象与实现。
//!
//! - `AnthropicProvider`: Messages API SSE 流式（含 tool_use 块）
//! - `OpenAIProvider`: Chat Completions SSE 流式（含 tool_calls，支持 base_url
//!   覆盖以兼容 OpenAI 兼容端点）
//! - `OpenAIResponsesProvider`: Responses API SSE 流式（OpenAI 官方新协议）
//! - `MockProvider`: 脚本化回复，供测试与无 key 演示
//!
//! 协议在运行时由条目的 `apiProtocol` 归一化（`api_protocol::ApiProtocol`），
//! 自动探测见 `detect`。
//!
//! SSE 解析使用跨网络 chunk 的缓冲行解析器，修复 P0 版本按 chunk 边界
//! 截断事件的问题。

use anyhow::Result;
use futures::stream::BoxStream;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use worldbase_protocol::types::ProviderConfig;

pub mod anthropic;
pub mod api_protocol;
mod compat_store;
mod context_error;
pub mod detect;
pub mod entry;
mod http;
pub mod latency;
pub mod lua_provider;
pub mod mock;
pub mod openai;
pub mod openai_responses;
mod remote_models;
mod request_repair;
pub mod sse;
#[cfg(test)]
mod test_support;
mod tool_input;
mod urls;
mod usage;

pub use anthropic::AnthropicProvider;
pub use api_protocol::{plugin_id_from_protocol, plugin_protocol_id, ApiProtocol};
pub use context_error::is_context_overflow_error;
pub use detect::{
    detect_protocol, detect_protocol_with_plugins, DetectProtocolResult, ProtocolProbe,
};
pub use entry::{
    create_provider_from_entry, create_provider_from_entry_with_config, generate_images,
    pixel_size, resolve_protocol, size_for, GeneratedImage, ImageParams,
};
pub use http::{interrupted_usage, retry_exhausted};
/// Internal marker for explicit, keyless local OpenAI-compatible endpoints.
/// An empty key retains its existing meaning (demo provider).
pub const LOCAL_NO_AUTH_KEY: &str = "worldbase:local-no-auth";
pub use lua_provider::LuaChatProvider;
pub use mock::{MockProvider, MockTurn};
pub use openai::OpenAIProvider;
pub use openai_responses::{
    supports_persistent_reasoning, OpenAIResponsesProvider, PERSISTENT_REASONING_DEADLINE,
};
pub use remote_models::{
    fetch_remote_catalog, fetch_remote_catalog_with_config, fetch_remote_models,
    parse_remote_models,
};

/// Only these two explicit phases can be replayed on Responses assistant items.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenAiMessagePhase {
    Commentary,
    FinalAnswer,
}

/// 消息内容块（对齐 Anthropic content blocks / OpenAI tool 消息）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    /// A data URL or remote URL supplied by the host as a user image part.
    /// OpenAI-compatible endpoints accept this directly; Anthropic maps data
    /// URLs to base64 sources and remote URLs to URL sources.
    ImageUrl {
        url: String,
    },
    /// Anthropic extended-thinking content. The signature is opaque and must
    /// be replayed byte-for-byte when a tool result continues the response.
    Thinking {
        thinking: String,
        signature: String,
    },
    /// Anthropic may encrypt thinking that trips a safety classifier. This
    /// opaque payload must also be replayed unchanged on continuation.
    RedactedThinking {
        data: String,
    },
    OpenAiReasoning {
        text: String,
    },
    OpenAiResponseId {
        id: String,
    },
    /// In-memory metadata for the immediately preceding assistant text.
    #[serde(skip_deserializing)]
    OpenAiMessagePhase {
        phase: OpenAiMessagePhase,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
        /// Original provider text when arguments could not be parsed. OpenAI
        /// can replay it verbatim; object-only protocols use `input` instead.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw_input: Option<String>,
        /// Parsing failures remain a tool-level error so the model can repair
        /// its next call instead of terminating the entire response stream.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_error: Option<String>,
    },
    ToolResult {
        tool_use_id: String,
        content: String,
        #[serde(default)]
        is_error: bool,
    },
}

/// LLM 层消息。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmMessage {
    pub role: LlmRole,
    #[serde(serialize_with = "serialize_message_content")]
    pub content: Vec<ContentBlock>,
}

// Generic serialization (including Lua provider requests) cannot transport
// Responses-only phase metadata. Only the Responses adapter replays it.
fn serialize_message_content<S: serde::Serializer>(
    content: &[ContentBlock],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.collect_seq(
        content
            .iter()
            .filter(|block| !matches!(block, ContentBlock::OpenAiMessagePhase { .. })),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LlmRole {
    User,
    Assistant,
}

impl LlmMessage {
    pub fn text(role: LlmRole, text: impl Into<String>) -> Self {
        Self {
            role,
            content: vec![ContentBlock::Text { text: text.into() }],
        }
    }

    /// Only the last visible assistant message can signal an unfinished update.
    pub fn is_openai_commentary(&self) -> bool {
        if self.role != LlmRole::Assistant {
            return false;
        }
        let Some(index) = self
            .content
            .iter()
            .rposition(|block| matches!(block, ContentBlock::Text { text } if !text.is_empty()))
        else {
            return false;
        };
        matches!(
            self.content.get(index + 1),
            Some(ContentBlock::OpenAiMessagePhase {
                phase: OpenAiMessagePhase::Commentary
            })
        )
    }

    /// Extract the final text only when the provider explicitly separated
    /// progress and answer. Leave mixed legacy (unphased) responses intact.
    pub fn openai_final_after_commentary(&self) -> Option<String> {
        if self.role != LlmRole::Assistant
            || !self.content.iter().any(|block| {
                matches!(
                    block,
                    ContentBlock::OpenAiMessagePhase {
                        phase: OpenAiMessagePhase::Commentary
                    }
                )
            })
        {
            return None;
        }
        let mut answer = String::new();
        for (i, block) in self.content.iter().enumerate() {
            if let ContentBlock::Text { text } = block {
                let ContentBlock::OpenAiMessagePhase { phase } = self.content.get(i + 1)? else {
                    return None;
                };
                if *phase == OpenAiMessagePhase::FinalAnswer {
                    answer.push_str(text);
                }
            }
        }
        (!answer.trim().is_empty()).then_some(answer)
    }

    /// 提取纯文本视图。
    pub fn text_view(&self) -> String {
        let mut out = String::new();
        // The Responses stream already contains all visible separators.
        let phased = self
            .content
            .iter()
            .any(|b| matches!(b, ContentBlock::OpenAiMessagePhase { .. }));
        for block in &self.content {
            if let ContentBlock::Text { text } = block {
                if !out.is_empty() && !phased {
                    out.push('\n');
                }
                out.push_str(text);
            }
        }
        out
    }

    pub fn tool_uses(&self) -> Vec<(String, String, Value)> {
        self.content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::ToolUse {
                    id, name, input, ..
                } => Some((id.clone(), name.clone(), input.clone())),
                _ => None,
            })
            .collect()
    }
}

/// 提供给模型的工具定义。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

/// Provider-native controls supplied for a single run. Keeping this separate
/// from a saved provider entry prevents a temporary Electron slider change
/// from leaking into another conversation.
#[derive(Debug, Clone, Default)]
pub struct ChatOptions {
    /// The caller computed max_tokens from the assembled request and model
    /// capacity. Required output fields must not round it up. Optional fields
    /// remain omitted unless the endpoint specifically requires them.
    pub exact_output_budget: bool,
    /// A permission review is only valid against the complete original action.
    /// If privacy filtering would change that evidence, require a human decision.
    pub require_unmodified_input: bool,
    /// Stable conversation identity for provider routing; stays the same
    /// across turns, tool continuations and retries. Independent helper
    /// requests leave this unset so a relay can give each its own route.
    pub session_id: Option<String>,
    pub temperature: Option<f32>,
    /// Reasoning controls are opt-in. An effort value can remain selected in
    /// the UI while thinking is disabled, so providers must check this flag
    /// before adding any provider-specific reasoning parameter.
    pub enable_thinking: bool,
    pub reasoning_effort: Option<String>,
    pub persistent_reasoning: bool,
    /// System-prompt tail that may legitimately differ between runs (e.g.
    /// per-run memory recall). The `system` argument still carries the full
    /// text including this tail; providers that support prompt caching keep
    /// the tail outside the cached prefix so the stable head stays cacheable.
    pub dynamic_system_suffix: Option<String>,
    /// Number of leading request messages that stay stable across turns.
    /// Providers with explicit cache breakpoints can keep volatile evidence
    /// appended after this boundary without invalidating the cached prefix.
    pub cache_prefix_messages: Option<usize>,
}

/// token 用量（对齐供应商回传）。
#[derive(Debug, Clone, Copy, Default, serde::Serialize, serde::Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_creation_tokens: u64,
    /// Native OpenAI input includes cache reads. Anthropic and OpenCode's
    /// billing breakdown report cache reads and writes separately.
    #[serde(default)]
    pub input_includes_cache_read: bool,
}

impl TokenUsage {
    /// Full prompt size, including cached reads and writes exactly once.
    pub fn total_input_tokens(&self) -> u64 {
        let uncached = if self.input_includes_cache_read {
            self.input_tokens.saturating_sub(self.cache_read_tokens)
        } else {
            self.input_tokens
        };
        uncached
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_creation_tokens)
    }
}

/// Provider stop reasons for which neither text nor tool calls are a
/// completed submission. Unknown Responses interruption causes use "partial".
pub fn is_incomplete_stop_reason(reason: &str) -> bool {
    matches!(
        reason,
        "length"
            | "max_tokens"
            | "content_filter"
            | "reasoning_deadline_exceeded"
            | "budget_exceeded"
            | "max_duration"
            | "partial"
    )
}

/// 流式输出块。provider 内部累积，`Completed` 携带完整助手消息与用量。
#[derive(Debug, Clone)]
pub enum StreamChunk {
    TextDelta(String),
    ThinkingDelta(String),
    Completed {
        stop_reason: String,
        assistant: LlmMessage,
        #[allow(dead_code)]
        usage: TokenUsage,
    },
}

pub type ChunkStream = BoxStream<'static, Result<StreamChunk>>;

#[async_trait::async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    fn model(&self) -> &str;

    /// Opt in only for streams that have no side effects beyond submitting
    /// through RetryBudget and reading the response. Plugins default to drop.
    fn can_drain_usage(&self) -> bool {
        false
    }

    /// system 为系统提示词；messages 为 user/assistant 交替历史。
    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<LlmMessage>,
        tools: Vec<LlmTool>,
        max_tokens: u32,
        options: ChatOptions,
    ) -> Result<ChunkStream>;
}

/// 按 ProviderConfig 构建 provider 实例。
pub fn create_provider(cfg: &ProviderConfig) -> Result<std::sync::Arc<dyn Provider>> {
    match cfg.kind.as_str() {
        "anthropic" => Ok(std::sync::Arc::new(AnthropicProvider::new(
            cfg.api_key.clone(),
            cfg.model.clone(),
            cfg.base_url.clone(),
        )?)),
        "openai" | "openai-compatible" => Ok(std::sync::Arc::new(OpenAIProvider::new(
            cfg.api_key.clone(),
            cfg.model.clone(),
            cfg.base_url.clone(),
        ))),
        "mock" => Ok(std::sync::Arc::new(MockProvider::default_script(
            cfg.model.clone(),
        ))),
        other => anyhow::bail!("unknown provider kind: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_text_view() {
        let m = LlmMessage {
            role: LlmRole::Assistant,
            content: vec![
                ContentBlock::Text {
                    text: "hello".into(),
                },
                ContentBlock::ToolUse {
                    id: "t1".into(),
                    name: "read_file".into(),
                    input: serde_json::json!({}),
                    raw_input: None,
                    input_error: None,
                },
                ContentBlock::Text {
                    text: "world".into(),
                },
            ],
        };
        assert_eq!(m.text_view(), "hello\nworld");
        assert_eq!(m.tool_uses().len(), 1);
    }
}
