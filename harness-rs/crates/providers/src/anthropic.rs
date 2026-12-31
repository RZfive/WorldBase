//! Anthropic Messages API 流式 provider。

use super::sse::SseParser;
use super::usage::UsageAccumulator;
use super::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmRole, LlmTool, Provider, StreamChunk,
};
use anyhow::{bail, Result};
#[cfg(test)]
use futures::stream::StreamExt;
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};

pub const DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
pub const API_VERSION: &str = "2023-06-01";
const DEFAULT_MAX_TOKENS: u32 = 8192;
const CODING_TEMPERATURE: f32 = 0.3;

fn thinking_budget(effort: Option<&str>) -> Option<u32> {
    match effort.unwrap_or("medium") {
        // `none` means "do not request thinking" — the caller omits the block.
        "none" => None,
        "low" => Some(2048),
        "high" => Some(16_384),
        "xhigh" => Some(24_000),
        "max" => Some(32_000),
        "ultra" => Some(40_000),
        _ => Some(4096),
    }
}

fn adaptive_effort(effort: Option<&str>) -> Option<&'static str> {
    match effort.unwrap_or("medium") {
        "none" => None,
        "low" => Some("low"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" | "ultra" => Some("max"),
        _ => Some("medium"),
    }
}

/// The two thinking wire shapes an Anthropic-compatible endpoint may accept.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ThinkingMode {
    /// `thinking: {type: "enabled", budget_tokens}` — classic extended thinking.
    Classic,
    /// `thinking: {type: "adaptive"}` + `output_config.effort` — required by
    /// Claude 5.5+ upstreams, which reject the classic budget form.
    Adaptive,
}

fn default_thinking_mode(model: &str) -> ThinkingMode {
    let id = model.trim().to_ascii_lowercase();
    let id = id.split('[').next().unwrap_or_default();
    let mut parts = id.strip_prefix("claude-").unwrap_or_default().split('-');
    let family = parts.next().unwrap_or_default();
    let major = parts.next().and_then(|v| v.parse::<u32>().ok());
    let minor = parts.next().and_then(|v| v.parse::<u32>().ok());
    match (family, major, minor) {
        ("opus", Some(5), Some(minor)) if minor >= 5 => ThinkingMode::Adaptive,
        _ => ThinkingMode::Classic,
    }
}

/// Change only the rejected thinking representation. Rebuilding with
/// classic defaults could raise an 8192-token budget to 44096 for "ultra".
pub(super) fn switch_thinking(body: &mut Value, adaptive: bool, options: &ChatOptions) -> bool {
    let effort = options.reasoning_effort.as_deref();
    match (body["thinking"]["type"].as_str(), adaptive) {
        (Some("enabled"), true) => {
            let Some(effort) = adaptive_effort(effort) else {
                return false;
            };
            body["thinking"] = json!({"type": "adaptive"});
            body["output_config"] = json!({"effort": effort});
        }
        (Some("adaptive"), false) => {
            let Some(budget) = thinking_budget(effort) else {
                return false;
            };
            let limit = body["max_tokens"].as_u64().unwrap_or_default() as u32;
            let budget = budget.min(limit - (limit / 2).min(4096));
            if budget < 1024 {
                return false;
            }
            body["thinking"] = json!({"type": "enabled", "budget_tokens": budget});
            body.as_object_mut().unwrap().remove("output_config");
        }
        _ => return false,
    }
    true
}

pub struct AnthropicProvider {
    client: Client,
    api_key: String,
    model: String,
    base_url: String,
}

impl AnthropicProvider {
    pub fn new(api_key: String, model: String, base_url: Option<String>) -> Result<Self> {
        if api_key.is_empty() {
            bail!("anthropic provider requires an api key");
        }
        Ok(Self {
            client: crate::http::client(),
            api_key,
            model,
            base_url: base_url.unwrap_or_else(|| DEFAULT_BASE_URL.into()),
        })
    }

    fn to_wire_content(msg: &LlmMessage) -> Vec<Value> {
        msg.content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } if !text.is_empty() => {
                    Some(json!({ "type": "text", "text": text }))
                }
                ContentBlock::Text { .. }
                | ContentBlock::OpenAiReasoning { .. }
                | ContentBlock::OpenAiMessagePhase { .. }
                | ContentBlock::OpenAiResponseId { .. } => None,
                ContentBlock::ImageUrl { url } => {
                    if let Some((media_type, data)) = url
                        .strip_prefix("data:")
                        .and_then(|value| value.split_once(";base64,"))
                    {
                        Some(json!({
                            "type": "image",
                            "source": { "type": "base64", "media_type": media_type, "data": data }
                        }))
                    } else if !url.is_empty() {
                        // The Messages API's URL image source is distinct from
                        // OpenAI's image_url content part.
                        Some(json!({
                            "type": "image",
                            "source": { "type": "url", "url": url }
                        }))
                    } else {
                        None
                    }
                }
                ContentBlock::Thinking {
                    thinking,
                    signature,
                } => Some(json!({
                    "type": "thinking",
                    "thinking": thinking,
                    "signature": signature,
                })),
                ContentBlock::RedactedThinking { data } => Some(json!({
                    "type": "redacted_thinking",
                    "data": data,
                })),
                ContentBlock::ToolUse {
                    id,
                    name,
                    input,
                    raw_input,
                    ..
                } => {
                    let input = raw_input
                        .as_ref()
                        .map(|raw| json!({ "raw_arguments": raw }))
                        .unwrap_or_else(|| input.clone());
                    Some(json!({ "type": "tool_use", "id": id, "name": name, "input": input }))
                }
                ContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
                    let content = if content.is_empty() {
                        "(empty result)"
                    } else {
                        content
                    };
                    Some(json!({
                        "type": "tool_result",
                        "tool_use_id": tool_use_id,
                        "content": content,
                        "is_error": is_error,
                    }))
                }
            })
            .collect()
    }

    /// Build the Messages API wire shape.
    ///
    /// `cache_prefix_messages` marks the stable prefix boundary when volatile
    /// evidence (for example the per-turn run-state ledger) is appended after
    /// the conversation. Some Anthropic-compatible gateways only honor the
    /// last `cache_control` block, so a breakpoint on the volatile tail would
    /// invalidate the whole cached prefix. We instead mark the newest stable
    /// assistant message before that boundary.
    fn to_wire_messages(
        messages: &[LlmMessage],
        cache_prefix_messages: Option<usize>,
    ) -> Vec<Value> {
        let mut turns: Vec<(LlmRole, Vec<Value>, usize)> = Vec::new();
        for (index, message) in messages.iter().enumerate() {
            let blocks = Self::to_wire_content(message);
            if blocks.is_empty() {
                continue;
            }
            if let Some((last_role, last_blocks, last_index)) = turns.last_mut() {
                if *last_role == message.role {
                    last_blocks.extend(blocks);
                    *last_index = index;
                    continue;
                }
            }
            turns.push((message.role, blocks, index));
        }

        let mark_turn = match cache_prefix_messages {
            None => turns.len().checked_sub(1),
            Some(limit) if limit >= messages.len() => turns.len().checked_sub(1),
            Some(limit) => {
                let breakpoint_source = messages
                    .iter()
                    .enumerate()
                    .take(limit)
                    .rev()
                    .find(|(_, message)| {
                        message.role == LlmRole::Assistant
                            && message.content.iter().any(|block| match block {
                                ContentBlock::Text { text } => !text.is_empty(),
                                ContentBlock::ImageUrl { url } => !url.is_empty(),
                                _ => true,
                            })
                    })
                    .map(|(index, _)| index);
                breakpoint_source.and_then(|source| {
                    turns
                        .iter()
                        .position(|(_, _, last_index)| *last_index == source)
                })
            }
        };

        if let Some((_, content, _)) = mark_turn.and_then(|index| turns.get_mut(index)) {
            if let Some(last_block) = content.last_mut() {
                if last_block.get("cache_control").is_none() {
                    last_block["cache_control"] = json!({ "type": "ephemeral" });
                }
            }
        }

        if turns
            .first()
            .is_none_or(|(role, _, _)| *role != LlmRole::User)
        {
            turns.insert(
                0,
                (
                    LlmRole::User,
                    vec![json!({
                        "type": "text",
                        "text": "Continue the current task from the existing context. Do not repeat completed steps."
                    })],
                    usize::MAX,
                ),
            );
        }

        turns
            .into_iter()
            .map(|(role, content, _)| {
                json!({
                    "role": match role {
                        LlmRole::User => "user",
                        LlmRole::Assistant => "assistant",
                    },
                    "content": content,
                })
            })
            .collect()
    }

    fn request_body(
        &self,
        system: Option<&str>,
        messages: &[LlmMessage],
        tools: &[LlmTool],
        max_tokens: u32,
        options: &ChatOptions,
    ) -> Value {
        let thinking_mode = default_thinking_mode(&self.model);
        // (thinking block, optional output_config, classic budget for max_tokens)
        let reasoning = options
            .enable_thinking
            .then(|| match thinking_mode {
                ThinkingMode::Classic => thinking_budget(options.reasoning_effort.as_deref())
                    .and_then(|budget| {
                        if options.exact_output_budget {
                            crate::request_repair::bounded_thinking_budget(
                                budget.into(),
                                max_tokens,
                            )
                        } else {
                            Some(budget)
                        }
                    })
                    .map(|budget| {
                        (
                            json!({ "type": "enabled", "budget_tokens": budget }),
                            None,
                            Some(budget),
                        )
                    }),
                ThinkingMode::Adaptive => {
                    adaptive_effort(options.reasoning_effort.as_deref()).map(|effort| {
                        (
                            json!({ "type": "adaptive" }),
                            Some(json!({ "effort": effort })),
                            None,
                        )
                    })
                }
            })
            .flatten();
        // Messages requires a positive limit for generation. Do not replace
        // the agent's remaining capacity with a fixed reasoning allowance.
        let max_tokens = if options.exact_output_budget {
            max_tokens.max(1)
        } else if let Some(budget) = reasoning.as_ref().and_then(|(.., budget)| *budget) {
            let classic_limit = budget.saturating_add(4096);
            if max_tokens > DEFAULT_MAX_TOKENS {
                classic_limit.max(max_tokens)
            } else {
                classic_limit
            }
        } else {
            max_tokens.max(DEFAULT_MAX_TOKENS)
        };
        let mut body = json!({
            "model": self.model,
            "max_tokens": max_tokens,
            "stream": true,
            "messages": Self::to_wire_messages(messages, options.cache_prefix_messages),
        });
        if let Some(system) = system.filter(|value| !value.is_empty()) {
            // The cache breakpoint ends at the stable head. The per-run tail
            // (memory recall) rides in `options.dynamic_system_suffix` and only
            // splits into a second, unmarked block when `system` still ends
            // with it verbatim; a rewritten system (context summary) falls
            // back to the single-block form.
            let split = options
                .dynamic_system_suffix
                .as_deref()
                .filter(|tail| !tail.trim().is_empty())
                .and_then(|tail| system.strip_suffix(tail).map(|head| (head, tail)));
            let (head, tail) = match split {
                Some((head, tail)) => (head.trim_end(), Some(tail)),
                None => (system, None),
            };
            let mut blocks = vec![json!({
                "type": "text",
                "text": head,
                "cache_control": { "type": "ephemeral" },
            })];
            if let Some(tail) = tail {
                blocks.push(json!({ "type": "text", "text": tail }));
            }
            body["system"] = Value::Array(blocks);
        }
        match reasoning {
            Some((thinking, output_config, ..)) => {
                body["thinking"] = thinking;
                if let Some(output_config) = output_config {
                    body["output_config"] = output_config;
                }
            }
            None => {
                let temperature = options
                    .temperature
                    .filter(|value| value.is_finite())
                    .unwrap_or(CODING_TEMPERATURE)
                    .clamp(0.0, 1.0);
                body["temperature"] = json!(temperature);
            }
        }
        if !tools.is_empty() {
            body["tools"] = json!(tools
                .iter()
                .map(|tool| json!({
                    "name": tool.name,
                    "description": tool.description,
                    "input_schema": tool.input_schema,
                }))
                .collect::<Vec<_>>());
            body["tool_choice"] = json!({ "type": "auto" });
        }
        body
    }
}
enum BlockAcc {
    Text {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        initial_input: Option<Value>,
        json_acc: String,
    },
    Thinking {
        thinking: String,
        signature: String,
    },
    RedactedThinking {
        data: String,
    },
}

struct StreamState {
    identity: super::sse::ResponseIdentity,
    bytes: crate::http::ByteStream,
    parser: SseParser,
    blocks: BTreeMap<usize, BlockAcc>,
    queue: VecDeque<Result<StreamChunk>>,
    stop_reason: Option<String>,
    usage: UsageAccumulator,
    finished: bool,
}

impl StreamState {
    fn has_partial_response(&self) -> bool {
        self.blocks.values().any(|block| match block {
            BlockAcc::Text { text } => !text.is_empty(),
            BlockAcc::ToolUse {
                id,
                name,
                initial_input,
                json_acc,
            } => {
                !id.is_empty()
                    || !name.is_empty()
                    || initial_input.as_ref().is_some_and(|input| !input.is_null())
                    || !json_acc.trim().is_empty()
            }
            BlockAcc::Thinking {
                thinking,
                signature,
            } => !thinking.is_empty() || !signature.is_empty(),
            BlockAcc::RedactedThinking { data } => !data.is_empty(),
        })
    }

    fn finish(&mut self) {
        let mut content = Vec::new();
        for block in std::mem::take(&mut self.blocks).into_values() {
            let block = match block {
                BlockAcc::Text { text } => ContentBlock::Text { text },
                BlockAcc::ToolUse {
                    id,
                    name,
                    initial_input,
                    json_acc,
                } => {
                    let raw_input_text = if json_acc.trim().is_empty() {
                        initial_input
                            .as_ref()
                            .map(Value::to_string)
                            .unwrap_or_default()
                    } else {
                        json_acc.clone()
                    };
                    let parsed = if json_acc.trim().is_empty() {
                        match initial_input {
                            Some(input) if input.is_object() => Ok(input),
                            Some(Value::Null) | None => {
                                crate::tool_input::parse_tool_input("anthropic", &name, "")
                            }
                            Some(input) => crate::tool_input::parse_tool_input(
                                "anthropic",
                                &name,
                                &input.to_string(),
                            ),
                        }
                    } else {
                        crate::tool_input::parse_tool_input("anthropic", &name, &json_acc)
                    };
                    let (input, raw_input, input_error) = match parsed {
                        Ok(input) => (input, None, None),
                        Err(error) => (
                            json!({ "_raw": raw_input_text }),
                            Some(raw_input_text),
                            Some(error.to_string()),
                        ),
                    };
                    ContentBlock::ToolUse {
                        id,
                        name,
                        input,
                        raw_input,
                        input_error,
                    }
                }
                BlockAcc::Thinking {
                    thinking,
                    signature,
                } => ContentBlock::Thinking {
                    thinking,
                    signature,
                },
                BlockAcc::RedactedThinking { data } => ContentBlock::RedactedThinking { data },
            };
            content.push(block);
        }
        self.queue.push_back(Ok(StreamChunk::Completed {
            stop_reason: self.stop_reason.take().unwrap_or_else(|| "end_turn".into()),
            assistant: LlmMessage {
                role: LlmRole::Assistant,
                content,
            },
            usage: self.usage.finish(),
        }));
        self.finished = true;
    }

    fn on_event(&mut self, ev: &super::sse::SseEvent) {
        let payload = match serde_json::from_str::<Value>(&ev.data) {
            Ok(payload) => payload,
            Err(error) => {
                self.queue.push_back(Err(anyhow::anyhow!(
                    "anthropic stream event contains invalid JSON: {error}"
                )));
                self.finished = true;
                return;
            }
        };
        for id in [&payload["message"]["id"], &payload["message_id"]] {
            if let Err(error) = self.identity.observe(id.as_str()) {
                self.queue.clear();
                self.queue.push_back(Err(error.into()));
                self.finished = true;
                return;
            }
        }
        match payload["type"].as_str().unwrap_or("") {
            "content_block_start" => {
                let Some(index) = payload["index"]
                    .as_u64()
                    .and_then(|index| usize::try_from(index).ok())
                else {
                    return;
                };
                let block = &payload["content_block"];
                let block = match block["type"].as_str().unwrap_or("") {
                    "tool_use" => Some(BlockAcc::ToolUse {
                        id: block["id"].as_str().unwrap_or_default().into(),
                        name: block["name"].as_str().unwrap_or_default().into(),
                        initial_input: block.get("input").cloned(),
                        json_acc: String::new(),
                    }),
                    "thinking" => Some(BlockAcc::Thinking {
                        thinking: block["thinking"].as_str().unwrap_or_default().into(),
                        signature: block["signature"].as_str().unwrap_or_default().into(),
                    }),
                    "redacted_thinking" => Some(BlockAcc::RedactedThinking {
                        data: block["data"].as_str().unwrap_or_default().into(),
                    }),
                    "text" => Some(BlockAcc::Text {
                        text: block["text"].as_str().unwrap_or_default().into(),
                    }),
                    _ => None,
                };
                if let Some(block) = block {
                    self.blocks.insert(index, block);
                }
            }
            "content_block_delta" => {
                let Some(index) = payload["index"]
                    .as_u64()
                    .and_then(|index| usize::try_from(index).ok())
                else {
                    return;
                };
                let delta = &payload["delta"];
                match delta["type"].as_str().unwrap_or("") {
                    "text_delta" => {
                        let t = delta["text"].as_str().unwrap_or_default().to_string();
                        if let Some(BlockAcc::Text { text }) = self.blocks.get_mut(&index) {
                            text.push_str(&t);
                        }
                        if !t.is_empty() {
                            self.queue.push_back(Ok(StreamChunk::TextDelta(t)));
                        }
                    }
                    "input_json_delta" => {
                        if let Some(BlockAcc::ToolUse { json_acc, .. }) =
                            self.blocks.get_mut(&index)
                        {
                            json_acc.push_str(delta["partial_json"].as_str().unwrap_or_default());
                        }
                    }
                    "thinking_delta" => {
                        let thinking = delta["thinking"].as_str().unwrap_or_default().to_string();
                        if let Some(BlockAcc::Thinking { thinking: full, .. }) =
                            self.blocks.get_mut(&index)
                        {
                            full.push_str(&thinking);
                        }
                        if !thinking.is_empty() {
                            self.queue
                                .push_back(Ok(StreamChunk::ThinkingDelta(thinking)));
                        }
                    }
                    "signature_delta" => {
                        if let Some(BlockAcc::Thinking { signature, .. }) =
                            self.blocks.get_mut(&index)
                        {
                            signature.push_str(delta["signature"].as_str().unwrap_or_default());
                        }
                    }
                    _ => {}
                }
            }
            "message_start" => {
                self.usage.observe_anthropic(&payload["message"]["usage"]);
            }
            "message_delta" => {
                if let Some(reason) = payload["delta"]["stop_reason"]
                    .as_str()
                    .filter(|reason| !reason.trim().is_empty())
                {
                    self.stop_reason = Some(reason.to_string());
                }
                self.usage.observe_anthropic(&payload["usage"]);
            }
            "message_stop" => {
                self.finish();
            }
            "error" => {
                let msg = payload["error"]["message"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_string();
                self.queue
                    .push_back(Err(anyhow::anyhow!("anthropic stream error: {msg}")));
                self.finished = true;
            }
            _ => {}
        }
    }
}

#[async_trait::async_trait]
impl Provider for AnthropicProvider {
    fn can_drain_usage(&self) -> bool {
        true
    }

    fn name(&self) -> &str {
        "anthropic"
    }

    fn model(&self) -> &str {
        &self.model
    }

    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<LlmMessage>,
        tools: Vec<LlmTool>,
        max_tokens: u32,
        options: ChatOptions,
    ) -> Result<ChunkStream> {
        let body = self.request_body(system, &messages, &tools, max_tokens, &options);
        let url = crate::urls::anthropic_messages_url(&self.base_url, DEFAULT_BASE_URL)?;
        let headers =
            crate::http::chat_session_headers(&url, &self.api_key, options.session_id.as_deref())?;
        let (resp, learning) = crate::request_repair::send(
            crate::ApiProtocol::Anthropic,
            &url,
            &self.api_key,
            body,
            max_tokens,
            &options,
            || {
                self.client
                    .post(url.clone())
                    .header("x-api-key", &self.api_key)
                    .bearer_auth(&self.api_key)
                    .header("anthropic-version", API_VERSION)
                    .headers(headers.clone())
            },
        )
        .await?;
        let state = StreamState {
            identity: Default::default(),
            bytes: Box::pin(resp.bytes_stream()),
            parser: SseParser::new(),
            blocks: BTreeMap::new(),
            queue: VecDeque::new(),
            stop_reason: None,
            usage: UsageAccumulator::default(),
            finished: false,
        };

        let stream = futures::stream::unfold(state, |mut st| async move {
            loop {
                if st.finished {
                    if let Some(ev) = st.queue.pop_front() {
                        return Some((ev, st));
                    }
                    return None;
                }
                if let Some(ev) = st.queue.pop_front() {
                    return Some((ev, st));
                }
                match crate::http::next_stream_chunk("anthropic", &mut st.bytes).await {
                    Err(error) => {
                        st.finished = true;
                        return Some((Err(error), st));
                    }
                    Ok(None) => {
                        if st.has_partial_response() {
                            // Without either terminal signal, even valid JSON
                            // can be only the first call of a cut-off batch.
                            if st.stop_reason.is_none()
                                && st
                                    .blocks
                                    .values()
                                    .any(|b| matches!(b, BlockAcc::ToolUse { .. }))
                            {
                                st.stop_reason = Some("partial".into());
                            }
                            st.finish();
                            continue;
                        }
                        st.finished = true;
                        return Some((
                            Err(anyhow::anyhow!(
                                "anthropic stream ended without response content"
                            )),
                            st,
                        ));
                    }
                    Ok(Some(chunk)) => match st.parser.feed(&chunk) {
                        Ok(events) => {
                            for event in events {
                                st.on_event(&event);
                                if st.finished {
                                    break;
                                }
                            }
                        }
                        Err(error) => {
                            st.finished = true;
                            return Some((
                                Err(anyhow::anyhow!(
                                    "anthropic stream is not valid UTF-8: {error}"
                                )),
                                st,
                            ));
                        }
                    },
                }
            }
        });

        Ok(learning.observe(Box::pin(stream)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn opencode_anthropic_sessions_survive_retries_and_turns() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut provider = AnthropicProvider::new(
            "test-key".into(),
            "test-model".into(),
            Some(format!("http://opencode.ai:{}/zen/go/v1", address.port())),
        )
        .unwrap();
        provider.client = crate::test_support::opencode_client(address);
        crate::test_support::assert_opencode_sessions(&provider, listener, "/zen/go/v1/messages", "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n").await;
    }
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
        let mut request = Vec::new();
        let mut buffer = [0_u8; 4096];
        loop {
            let read = socket.read(&mut buffer).await.unwrap();
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            let Some(headers_end) = request.windows(4).position(|part| part == b"\r\n\r\n") else {
                continue;
            };
            let headers = String::from_utf8_lossy(&request[..headers_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())?
                })
                .unwrap_or(0);
            if request.len() >= headers_end + 4 + content_length {
                break;
            }
        }
        request
    }

    async fn write_sse_response(socket: &mut tokio::net::TcpStream, payload: &str) {
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
            payload.len()
        );
        socket.write_all(response.as_bytes()).await.unwrap();
    }

    #[test]
    fn thinking_budget_controls_tokens_and_temperature() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "claude-sonnet-4-5".into(),
            Some("https://api.anthropic.com/v1".into()),
        )
        .unwrap();
        let body = provider.request_body(
            Some("system"),
            &[LlmMessage::text(LlmRole::User, "hello")],
            &[],
            1024,
            &ChatOptions {
                temperature: Some(0.2),
                enable_thinking: true,
                reasoning_effort: Some("high".into()),
                ..ChatOptions::default()
            },
        );
        assert_eq!(body["thinking"]["budget_tokens"], 16_384);
        assert_eq!(body["max_tokens"], 20_480);
        assert!(body.get("temperature").is_none());
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");

        let normal = provider.request_body(
            None,
            &[LlmMessage::text(LlmRole::User, "hello")],
            &[],
            1024,
            &ChatOptions::default(),
        );
        assert_eq!(normal["max_tokens"], DEFAULT_MAX_TOKENS);
        assert_eq!(normal["temperature"], json!(CODING_TEMPERATURE));
        assert!(normal.get("thinking").is_none());
    }

    #[test]
    fn agent_capacity_is_respected_with_or_without_classic_thinking() {
        let provider = AnthropicProvider::new("test-key".into(), "glm-5.4".into(), None).unwrap();
        for (effort, requested, thinking) in [
            ("medium", 128_000, Some(4096)),
            ("max", 128_000, Some(32_000)),
            ("high", 6000, Some(4500)),
            ("high", 1500, None),
            ("off", 3000, None),
        ] {
            let body = provider.request_body(
                None,
                &[],
                &[],
                requested,
                &ChatOptions {
                    enable_thinking: effort != "off",
                    reasoning_effort: Some(effort.into()),
                    exact_output_budget: true,
                    ..ChatOptions::default()
                },
            );
            assert_eq!(body["max_tokens"], requested);
            assert_eq!(body["thinking"]["budget_tokens"], json!(thinking));
        }
    }

    #[test]
    fn classic_thinking_honors_larger_output_reservations_without_changing_defaults() {
        let provider = AnthropicProvider::new("test-key".into(), "glm-5.4".into(), None).unwrap();
        for (effort, requested, thinking, expected) in [
            ("low", 8192, 2048, 6144),
            ("medium", 8192, 4096, 8192),
            ("low", 8193, 2048, 8193),
            ("medium", 16_384, 4096, 16_384),
            ("max", 16_384, 32_000, 36_096),
            ("max", 40_960, 32_000, 40_960),
        ] {
            let body = provider.request_body(
                None,
                &[],
                &[],
                requested,
                &ChatOptions {
                    enable_thinking: true,
                    reasoning_effort: Some(effort.into()),
                    ..ChatOptions::default()
                },
            );
            assert_eq!(body["thinking"]["budget_tokens"], thinking);
            assert_eq!(body["max_tokens"], expected, "{effort} {requested}");
        }
    }

    #[test]
    fn adaptive_models_use_the_adaptive_thinking_shape() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "claude-opus-5-5".into(),
            Some("https://api.anthropic.com/v1".into()),
        )
        .unwrap();
        let body = provider.request_body(
            Some("system"),
            &[LlmMessage::text(LlmRole::User, "hello")],
            &[],
            1024,
            &ChatOptions {
                enable_thinking: true,
                reasoning_effort: Some("ultra".into()),
                ..ChatOptions::default()
            },
        );
        assert_eq!(body["thinking"], json!({ "type": "adaptive" }));
        assert_eq!(body["output_config"], json!({ "effort": "max" }));
        assert_eq!(body["max_tokens"], DEFAULT_MAX_TOKENS);
        assert!(body.get("temperature").is_none());
    }

    #[test]
    fn thinking_mode_detection_covers_context_suffixes_and_families() {
        assert!(matches!(
            default_thinking_mode("claude-opus-5-5"),
            ThinkingMode::Adaptive
        ));
        assert!(matches!(
            default_thinking_mode("claude-opus-5-6"),
            ThinkingMode::Adaptive
        ));
        assert!(matches!(
            default_thinking_mode("claude-opus-5-5[1M]"),
            ThinkingMode::Adaptive
        ));
        assert!(matches!(
            default_thinking_mode("claude-opus-5"),
            ThinkingMode::Classic
        ));
        assert!(matches!(
            default_thinking_mode("claude-opus-4-6"),
            ThinkingMode::Classic
        ));
        assert!(matches!(
            default_thinking_mode("claude-sonnet-5"),
            ThinkingMode::Classic
        ));
        assert!(matches!(
            default_thinking_mode("glm-5.3"),
            ThinkingMode::Classic
        ));
    }

    #[test]
    fn adaptive_effort_maps_reasoning_levels() {
        let effort = |value: &str| adaptive_effort(Some(value.to_string()).as_deref());
        assert_eq!(effort("low"), Some("low"));
        assert_eq!(effort("medium"), Some("medium"));
        assert_eq!(effort("high"), Some("high"));
        assert_eq!(effort("xhigh"), Some("xhigh"));
        assert_eq!(effort("max"), Some("max"));
        assert_eq!(effort("ultra"), Some("max"));
        assert_eq!(effort("unknown"), Some("medium"));
        assert_eq!(effort("none"), None);
        assert_eq!(adaptive_effort(None), Some("medium"));
    }

    #[tokio::test]
    async fn classic_thinking_400_retries_with_the_adaptive_shape() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            let body: Value = serde_json::from_str(
                String::from_utf8_lossy(&request)
                    .split_once("\r\n\r\n")
                    .unwrap()
                    .1,
            )
            .unwrap();
            assert_eq!(body["thinking"]["type"], "enabled");

            let error = json!({
                "type": "error",
                "error": {
                    "type": "invalid_request_error",
                    "message": "claude-sonnet-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort"
                }
            })
            .to_string();
            let response = format!(
                "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{error}",
                error.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();

            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            let body: Value = serde_json::from_str(
                String::from_utf8_lossy(&request)
                    .split_once("\r\n\r\n")
                    .unwrap()
                    .1,
            )
            .unwrap();
            assert_eq!(body["thinking"], json!({ "type": "adaptive" }));
            assert_eq!(body["output_config"], json!({ "effort": "medium" }));
            write_sse_response(
                &mut socket,
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n",
            )
            .await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hello")],
                vec![],
                1024,
                ChatOptions {
                    enable_thinking: true,
                    ..ChatOptions::default()
                },
            )
            .await
            .unwrap();
        let mut answer = String::new();
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::TextDelta(delta) = chunk.unwrap() {
                answer.push_str(&delta);
            }
        }
        server.await.unwrap();
        assert_eq!(answer, "ok");
    }

    #[tokio::test]
    async fn adaptive_thinking_400_retries_with_the_classic_shape() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            let body: Value = serde_json::from_str(
                String::from_utf8_lossy(&request)
                    .split_once("\r\n\r\n")
                    .unwrap()
                    .1,
            )
            .unwrap();
            assert_eq!(body["thinking"], json!({ "type": "adaptive" }));

            let error = json!({
                "type": "error",
                "error": {
                    "type": "invalid_request_error",
                    "message": "thinking.type: unrecognized value; expected enabled with budget_tokens"
                }
            })
            .to_string();
            let response = format!(
                "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{error}",
                error.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();

            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            let body: Value = serde_json::from_str(
                String::from_utf8_lossy(&request)
                    .split_once("\r\n\r\n")
                    .unwrap()
                    .1,
            )
            .unwrap();
            assert_eq!(body["thinking"]["type"], "enabled");
            assert_eq!(body["max_tokens"], DEFAULT_MAX_TOKENS);
            assert_eq!(body["thinking"]["budget_tokens"], 4096);
            assert!(body.get("output_config").is_none());
            write_sse_response(
                &mut socket,
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n",
            )
            .await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-opus-5-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hello")],
                vec![],
                1024,
                ChatOptions {
                    enable_thinking: true,
                    reasoning_effort: Some("ultra".into()),
                    ..ChatOptions::default()
                },
            )
            .await
            .unwrap();
        let mut answer = String::new();
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::TextDelta(delta) = chunk.unwrap() {
                answer.push_str(&delta);
            }
        }
        server.await.unwrap();
        assert_eq!(answer, "ok");
    }

    #[test]
    fn dynamic_system_suffix_splits_outside_the_cache_breakpoint() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "claude-sonnet-4-5".into(),
            Some("https://api.anthropic.com/v1".into()),
        )
        .unwrap();
        let system = "stable rules\n\nrecalled memory";
        let body = provider.request_body(
            Some(system),
            &[LlmMessage::text(LlmRole::User, "hello")],
            &[],
            8192,
            &ChatOptions {
                dynamic_system_suffix: Some("recalled memory".into()),
                ..ChatOptions::default()
            },
        );
        let blocks = body["system"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["text"], "stable rules");
        assert_eq!(blocks[0]["cache_control"]["type"], "ephemeral");
        assert_eq!(blocks[1]["text"], "recalled memory");
        assert!(blocks[1].get("cache_control").is_none());

        // A rewritten system that no longer ends with the tail (e.g. after a
        // context summary was appended) must not split.
        let rewritten = provider.request_body(
            Some("stable rules\n\nrecalled memory\n\ncontext summary"),
            &[LlmMessage::text(LlmRole::User, "hello")],
            &[],
            8192,
            &ChatOptions {
                dynamic_system_suffix: Some("recalled memory".into()),
                ..ChatOptions::default()
            },
        );
        let rewritten_blocks = rewritten["system"].as_array().unwrap();
        assert_eq!(rewritten_blocks.len(), 1);
        assert_eq!(
            rewritten_blocks[0]["text"],
            "stable rules\n\nrecalled memory\n\ncontext summary"
        );
        assert_eq!(rewritten_blocks[0]["cache_control"]["type"], "ephemeral");

        // No tail at all keeps the single-block form.
        let plain = provider.request_body(
            Some("stable rules"),
            &[LlmMessage::text(LlmRole::User, "hello")],
            &[],
            8192,
            &ChatOptions::default(),
        );
        let plain_blocks = plain["system"].as_array().unwrap();
        assert_eq!(plain_blocks.len(), 1);
        assert_eq!(plain_blocks[0]["text"], "stable rules");
    }

    #[test]
    fn latest_history_checkpoint_reuses_cached_system_prefix() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "claude-sonnet-4-5".into(),
            Some("https://api.anthropic.com/v1".into()),
        )
        .unwrap();
        let body = provider.request_body(
            Some("stable rules"),
            &[
                LlmMessage::text(LlmRole::User, "first"),
                LlmMessage::text(LlmRole::Assistant, "answer"),
                LlmMessage::text(LlmRole::User, "next"),
            ],
            &[],
            8192,
            &ChatOptions::default(),
        );
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert!(body["messages"][0]["content"][0]
            .get("cache_control")
            .is_none());
        assert!(body["messages"][1]["content"][0]
            .get("cache_control")
            .is_none());
        assert_eq!(
            body["messages"][2]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn request_messages_merge_roles_and_always_start_with_user() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "claude-sonnet-4-5".into(),
            Some("https://api.anthropic.com/v1".into()),
        )
        .unwrap();
        let body = provider.request_body(
            None,
            &[
                LlmMessage::text(LlmRole::Assistant, "restored answer"),
                LlmMessage::text(LlmRole::Assistant, "continued answer"),
                LlmMessage::text(LlmRole::User, "new question"),
                LlmMessage::text(LlmRole::User, "more context"),
            ],
            &[],
            8192,
            &ChatOptions::default(),
        );

        assert_eq!(body["messages"].as_array().unwrap().len(), 3);
        assert_eq!(body["messages"][0]["role"], "user");
        assert_eq!(body["messages"][1]["role"], "assistant");
        assert_eq!(body["messages"][1]["content"].as_array().unwrap().len(), 2);
        assert_eq!(body["messages"][2]["role"], "user");
        assert_eq!(body["messages"][2]["content"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn request_messages_normalize_repairable_tool_calls_and_empty_results() {
        let wire = AnthropicProvider::to_wire_messages(
            &[
                LlmMessage {
                    role: LlmRole::Assistant,
                    content: vec![ContentBlock::ToolUse {
                        id: "toolu_1".into(),
                        name: "write_file".into(),
                        input: json!({ "_raw": "{broken" }),
                        raw_input: Some("{broken".into()),
                        input_error: Some("invalid JSON".into()),
                    }],
                },
                LlmMessage {
                    role: LlmRole::User,
                    content: vec![ContentBlock::ToolResult {
                        tool_use_id: "toolu_1".into(),
                        content: String::new(),
                        is_error: true,
                    }],
                },
            ],
            None,
        );

        assert_eq!(
            wire[1]["content"][0]["input"],
            json!({ "raw_arguments": "{broken" })
        );
        assert_eq!(wire[2]["content"][0]["content"], "(empty result)");
        assert_eq!(wire[2]["content"][0]["is_error"], true);
    }

    #[test]
    fn cache_breakpoint_stays_on_stable_assistant_before_dynamic_tail() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "glm-5.4".into(),
            Some("https://open.bigmodel.cn/api/anthropic".into()),
        )
        .unwrap();
        let messages = vec![
            LlmMessage::text(LlmRole::User, "build a voxel game"),
            LlmMessage {
                role: LlmRole::Assistant,
                content: vec![ContentBlock::ToolUse {
                    id: "call_1".into(),
                    name: "list_files".into(),
                    input: json!({ "path": "." }),
                    raw_input: None,
                    input_error: None,
                }],
            },
            LlmMessage {
                role: LlmRole::User,
                content: vec![ContentBlock::ToolResult {
                    tool_use_id: "call_1".into(),
                    content: "files: a.js b.js".into(),
                    is_error: false,
                }],
            },
            LlmMessage::text(LlmRole::User, "# Run State Ledger\nestimatedTokens: 1234"),
        ];
        let body = provider.request_body(
            Some("stable instructions"),
            &messages,
            &[],
            8192,
            &ChatOptions {
                cache_prefix_messages: Some(3),
                ..ChatOptions::default()
            },
        );

        let wire = body["messages"].as_array().unwrap();
        assert_eq!(wire.len(), 3);
        assert_eq!(wire[1]["role"], "assistant");
        assert_eq!(wire[1]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(wire[2]["role"], "user");
        assert_eq!(wire[2]["content"].as_array().unwrap().len(), 2);
        assert!(wire[2]["content"][0].get("cache_control").is_none());
        assert!(wire[2]["content"][1].get("cache_control").is_none());
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn cache_prefix_without_stable_assistant_leaves_system_breakpoint_only() {
        let provider = AnthropicProvider::new(
            "key".into(),
            "glm-5.4".into(),
            Some("https://open.bigmodel.cn/api/anthropic".into()),
        )
        .unwrap();
        let body = provider.request_body(
            Some("stable instructions"),
            &[
                LlmMessage::text(LlmRole::User, "build a voxel game"),
                LlmMessage::text(LlmRole::User, "# Run State Ledger"),
            ],
            &[],
            8192,
            &ChatOptions {
                cache_prefix_messages: Some(1),
                ..ChatOptions::default()
            },
        );

        let wire = body["messages"].as_array().unwrap();
        assert_eq!(wire.len(), 1);
        assert_eq!(wire[0]["role"], "user");
        assert!(wire[0]["content"][0].get("cache_control").is_none());
        assert!(wire[0]["content"][1].get("cache_control").is_none());
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn image_urls_use_anthropic_base64_and_remote_url_sources() {
        let blocks = AnthropicProvider::to_wire_content(&LlmMessage {
            role: LlmRole::User,
            content: vec![
                ContentBlock::ImageUrl {
                    url: "data:image/png;base64,aGVsbG8=".into(),
                },
                ContentBlock::ImageUrl {
                    url: "https://cdn.example.test/reference.webp".into(),
                },
            ],
        });

        assert_eq!(
            blocks[0],
            json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/png",
                    "data": "aGVsbG8=",
                },
            })
        );
        assert_eq!(
            blocks[1],
            json!({
                "type": "image",
                "source": {
                    "type": "url",
                    "url": "https://cdn.example.test/reference.webp",
                },
            })
        );
    }

    #[tokio::test]
    async fn malformed_streamed_tool_input_becomes_a_repairable_tool_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse_response(
                &mut socket,
                concat!(
                    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"write_file\",\"input\":{}}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{broken\"}}\n\n",
                    "data: {\"type\":\"message_stop\"}\n\n"
                ),
            )
            .await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "write")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();

        let completed = stream.next().await.unwrap().unwrap();
        let StreamChunk::Completed { assistant, .. } = completed else {
            panic!("expected completed tool call");
        };
        let ContentBlock::ToolUse {
            input,
            raw_input,
            input_error,
            ..
        } = &assistant.content[0]
        else {
            panic!("expected malformed tool call metadata");
        };
        assert_eq!(input, &json!({ "_raw": "{broken" }));
        assert_eq!(raw_input.as_deref(), Some("{broken"));
        assert!(input_error
            .as_deref()
            .unwrap()
            .contains("invalid JSON arguments for tool `write_file`"));
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn tool_batch_at_eof_requires_a_terminal_signal() {
        for (trailer, expected) in [
            ("", "partial"),
            ("data: {\"type\":\"message_stop\"}\n\n", "end_turn"),
            (
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"}}\n\n",
                "max_tokens",
            ),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut socket).await;
                let call = concat!(
                    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"write_file\",\"input\":{\"path\":\"a\"}}}\n\n",
                    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
                );
                write_sse_response(&mut socket, &format!("{call}{trailer}")).await;
            });
            let provider = AnthropicProvider::new(
                "test-key".into(),
                "glm-5.4".into(),
                Some(format!("http://{address}/v1/messages")),
            )
            .unwrap();
            let mut stream = provider
                .chat_stream(
                    None,
                    vec![LlmMessage::text(LlmRole::User, "write")],
                    vec![],
                    8192,
                    ChatOptions::default(),
                )
                .await
                .unwrap();
            let StreamChunk::Completed {
                stop_reason,
                assistant,
                ..
            } = stream.next().await.unwrap().unwrap()
            else {
                panic!("expected completed tool call");
            };
            assert_eq!(stop_reason, expected);
            assert!(matches!(
                &assistant.content[0],
                ContentBlock::ToolUse {
                    input_error: None,
                    ..
                }
            ));
            assert!(stream.next().await.is_none());
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn eof_without_message_stop_completes_accumulated_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse_response(
                &mut socket,
                concat!(
                    "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n",
                    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"working\"}}\n\n",
                    "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"read_file\",\"input\":{}}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\"}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"README.md\\\"}\"}}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":7}}\n\n"
                ),
            )
            .await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "continue")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();

        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::TextDelta(ref text) if text == "working"
        ));
        let completed = stream.next().await.unwrap().unwrap();
        let StreamChunk::Completed {
            stop_reason,
            assistant,
            usage,
        } = completed
        else {
            panic!("expected completion assembled at EOF");
        };
        assert_eq!(stop_reason, "tool_use");
        assert_eq!(usage.input_tokens, 3);
        assert_eq!(usage.output_tokens, 7);
        assert!(matches!(
            &assistant.content[0],
            ContentBlock::Text { text } if text == "working"
        ));
        assert!(matches!(
            &assistant.content[1],
            ContentBlock::ToolUse {
                id,
                name,
                input,
                raw_input: None,
                input_error: None,
            } if id == "toolu_1"
                && name == "read_file"
                && input == &json!({ "path": "README.md" })
        ));
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn message_delta_usage_overrides_zero_message_start_tokens() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse_response(
                &mut socket,
                concat!(
                    "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}}\n\n",
                    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"working\"}}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":13,\"output_tokens\":7,\"cache_read_input_tokens\":5,\"cache_creation_input_tokens\":2}}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{},\"usage\":{\"input_tokens\":0,\"output_tokens\":9}}\n\n",
                    "data: {\"type\":\"message_stop\"}\n\n"
                ),
            )
            .await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "continue")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();

        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::TextDelta(ref text) if text == "working"
        ));
        let completed = stream.next().await.unwrap().unwrap();
        let StreamChunk::Completed { usage, .. } = completed else {
            panic!("expected completed response");
        };
        assert_eq!(usage.input_tokens, 13);
        assert_eq!(usage.output_tokens, 9);
        assert_eq!(usage.cache_read_tokens, 5);
        assert_eq!(usage.cache_creation_tokens, 2);
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn empty_successful_stream_returns_an_explicit_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse_response(&mut socket, "").await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "continue")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();

        let error = stream.next().await.unwrap().unwrap_err();
        assert_eq!(
            error.to_string(),
            "anthropic stream ended without response content"
        );
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn usage_only_truncated_stream_returns_an_explicit_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse_response(
                &mut socket,
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n",
            )
            .await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "continue")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();

        let error = stream.next().await.unwrap().unwrap_err();
        assert_eq!(
            error.to_string(),
            "anthropic stream ended without response content"
        );
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn full_endpoint_dual_auth_and_thinking_stream_work_end_to_end() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            let request = String::from_utf8_lossy(&request);
            assert!(request.starts_with("POST /v1/messages HTTP/1.1"));
            let lower = request.to_ascii_lowercase();
            assert!(lower.contains("x-api-key: test-key"));
            assert!(lower.contains("authorization: bearer test-key"));
            assert!(lower.contains("anthropic-version: 2023-06-01"));
            let body: Value =
                serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(body["thinking"]["budget_tokens"], 2048);
            assert_eq!(body["max_tokens"], 6144);
            assert!(body.get("temperature").is_none());

            let payload = concat!(
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":2}}}\n\n",
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"consider\"}}\n\n",
                "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"done\"}}\n\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            );
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                payload.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hello")],
                vec![],
                1024,
                ChatOptions {
                    temperature: Some(0.9),
                    enable_thinking: true,
                    reasoning_effort: Some("low".into()),
                    ..ChatOptions::default()
                },
            )
            .await
            .unwrap();
        let mut thinking = String::new();
        let mut answer = String::new();
        while let Some(chunk) = stream.next().await {
            match chunk.unwrap() {
                StreamChunk::ThinkingDelta(delta) => thinking.push_str(&delta),
                StreamChunk::TextDelta(delta) => answer.push_str(&delta),
                StreamChunk::Completed { .. } => {}
            }
        }
        server.await.unwrap();
        assert_eq!(thinking, "consider");
        assert_eq!(answer, "done");
    }

    #[tokio::test]
    async fn signed_thinking_is_replayed_unchanged_with_tool_results() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut first_socket, _) = listener.accept().await.unwrap();
            let first_request = read_http_request(&mut first_socket).await;
            let first_request = String::from_utf8_lossy(&first_request);
            let first_body: Value =
                serde_json::from_str(first_request.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(
                first_body["messages"][0]["content"][0]["text"],
                "find weather"
            );

            let first_payload = concat!(
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":2}}}\n\n",
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\",\"signature\":\"\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Use lookup\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig-\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"value\"}}\n\n",
                "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"opaque-data\"}}\n\n",
                "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
                "data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"lookup\",\"input\":{}}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"city\\\":\\\"Shanghai\\\"}\"}}\n\n",
                "data: {\"type\":\"content_block_stop\",\"index\":2}\n\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":12}}\n\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            );
            write_sse_response(&mut first_socket, first_payload).await;

            let (mut second_socket, _) = listener.accept().await.unwrap();
            let second_request = read_http_request(&mut second_socket).await;
            let second_request = String::from_utf8_lossy(&second_request);
            let second_body: Value =
                serde_json::from_str(second_request.split_once("\r\n\r\n").unwrap().1).unwrap();
            let assistant_blocks = second_body["messages"][1]["content"].as_array().unwrap();
            assert_eq!(
                assistant_blocks[0],
                json!({
                    "type": "thinking",
                    "thinking": "Use lookup",
                    "signature": "sig-value",
                })
            );
            assert_eq!(
                assistant_blocks[1],
                json!({ "type": "redacted_thinking", "data": "opaque-data" })
            );
            assert_eq!(
                assistant_blocks[2],
                json!({
                    "type": "tool_use",
                    "id": "toolu_1",
                    "name": "lookup",
                    "input": { "city": "Shanghai" },
                })
            );
            assert_eq!(
                second_body["messages"][2]["content"][0],
                json!({
                    "type": "tool_result",
                    "tool_use_id": "toolu_1",
                    "content": "sunny",
                    "is_error": false,
                    "cache_control": { "type": "ephemeral" },
                })
            );

            let second_payload = concat!(
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"sunny\"}}\n\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":1}}\n\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            );
            write_sse_response(&mut second_socket, second_payload).await;
        });

        let provider = AnthropicProvider::new(
            "test-key".into(),
            "claude-sonnet-4-5".into(),
            Some(format!("http://{address}/v1/messages")),
        )
        .unwrap();
        let tools = vec![LlmTool {
            name: "lookup".into(),
            description: "Lookup weather".into(),
            input_schema: json!({
                "type": "object",
                "properties": { "city": { "type": "string" } },
                "required": ["city"],
            }),
        }];
        let options = ChatOptions {
            enable_thinking: true,
            reasoning_effort: Some("low".into()),
            ..ChatOptions::default()
        };
        let mut messages = vec![LlmMessage::text(LlmRole::User, "find weather")];
        let mut first_stream = provider
            .chat_stream(None, messages.clone(), tools.clone(), 8192, options.clone())
            .await
            .unwrap();
        let mut assistant = None;
        while let Some(chunk) = first_stream.next().await {
            if let StreamChunk::Completed {
                assistant: message, ..
            } = chunk.unwrap()
            {
                assistant = Some(message);
            }
        }

        let assistant = assistant.expect("first response must complete");
        assert!(matches!(
            &assistant.content[0],
            ContentBlock::Thinking {
                thinking,
                signature,
            } if thinking == "Use lookup" && signature == "sig-value"
        ));
        assert!(matches!(
            &assistant.content[1],
            ContentBlock::RedactedThinking { data } if data == "opaque-data"
        ));
        messages.push(assistant);
        messages.push(LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "toolu_1".into(),
                content: "sunny".into(),
                is_error: false,
            }],
        });

        let mut second_stream = provider
            .chat_stream(None, messages, tools, 8192, options)
            .await
            .unwrap();
        while let Some(chunk) = second_stream.next().await {
            chunk.unwrap();
        }
        server.await.unwrap();
    }
}
