//! OpenAI Responses API 流式 provider（/responses，官方原生协议）。
//!
//! 与 chat/completions 的关键差异：
//! - system 走 `instructions`，历史走 `input` items（easy message 或
//!   `function_call` / `function_call_output` 类型化条目）
//! - tools 为扁平结构（`{type, name, description, parameters}`）
//! - SSE 事件驱动：`response.output_text.delta`、
//!   `response.function_call_arguments.delta`、`response.completed` 等

use super::sse::SseParser;
use super::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmRole, LlmTool, OpenAiMessagePhase,
    Provider, StreamChunk, TokenUsage,
};
use anyhow::{bail, Context, Result};
#[cfg(test)]
use futures::stream::StreamExt;
use reqwest::{Client, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::VecDeque;

mod background;
#[cfg(test)]
mod live_tests;

use background::BackgroundResponse;

pub const PERSISTENT_REASONING_DEADLINE: std::time::Duration =
    std::time::Duration::from_secs(24 * 60 * 60);

pub fn supports_persistent_reasoning(model: &str) -> bool {
    model.trim().eq_ignore_ascii_case("gpt-6.3-astra")
}

/// Only returned for a rejected *initial* gateway request. The agent owns the
/// run deadline and history, so only it can switch modes and tell the user.
#[derive(Debug)]
pub struct PersistentReasoningRejected(String);

impl std::fmt::Display for PersistentReasoningRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PersistentReasoningRejected {}

pub struct OpenAIResponsesProvider {
    client: Client,
    api_key: String,
    model: String,
    base_url: String,
}

/// Responses `input` items：普通轮次用 easy message（user 消息支持
/// input_text/input_image 多模态 parts），工具轮次用类型化条目。迭代顺序
/// 天然保证 `function_call_output` 紧随其 `function_call`。
fn to_wire_input(messages: &[LlmMessage], standalone: bool) -> Vec<Value> {
    let mut input = Vec::new();
    for message in messages {
        match message.role {
            LlmRole::User => {
                for block in &message.content {
                    if let ContentBlock::ToolResult {
                        tool_use_id,
                        content,
                        ..
                    } = block
                    {
                        input.push(json!({
                            "type": "function_call_output",
                            "call_id": tool_use_id,
                            "output": if content.is_empty() { "(empty result)" } else { content },
                        }));
                    }
                }
                let parts: Vec<Value> = message
                    .content
                    .iter()
                    .filter_map(|block| match block {
                        ContentBlock::Text { text } if !text.is_empty() => {
                            Some(json!({ "type": "input_text", "text": text }))
                        }
                        ContentBlock::ImageUrl { url } if !url.is_empty() => {
                            Some(json!({ "type": "input_image", "image_url": url }))
                        }
                        _ => None,
                    })
                    .collect();
                if !parts.is_empty() {
                    input.push(json!({ "role": "user", "content": parts }));
                }
            }
            LlmRole::Assistant => {
                if message
                    .content
                    .iter()
                    .any(|block| matches!(block, ContentBlock::OpenAiMessagePhase { .. }))
                {
                    for (i, block) in message.content.iter().enumerate() {
                        let ContentBlock::Text { text } = block else {
                            continue;
                        };
                        if text.is_empty() {
                            continue;
                        }
                        let mut item = json!({ "role": "assistant", "content": text });
                        if let Some(ContentBlock::OpenAiMessagePhase { phase }) =
                            message.content.get(i + 1)
                        {
                            item["phase"] = json!(phase);
                        }
                        input.push(item);
                    }
                } else {
                    let text = message.text_view();
                    if !text.is_empty() {
                        input.push(json!({ "role": "assistant", "content": text }));
                    }
                }
                for block in &message.content {
                    if let ContentBlock::ToolUse {
                        id,
                        name,
                        input: tool_input,
                        raw_input,
                        ..
                    } = block
                    {
                        let arguments = raw_input.clone().unwrap_or_else(|| tool_input.to_string());
                        input.push(json!({
                            "type": "function_call",
                            "call_id": id,
                            "name": name,
                            "arguments": arguments,
                        }));
                    }
                }
            }
        }
    }
    if standalone && !input.iter().any(|item| item["role"] == "user") {
        input.push(json!({
            "role": "user",
            "content": "Continue the current task from the existing context. Do not repeat completed steps.",
        }));
    }
    input
}

// Responses can compile function schemas in strict mode even when `strict` is
// omitted. Drop the unsupported array keyword only on the wire. Walk schema
// positions so a parameter named `uniqueItems` or a literal example survives.
fn strip_unique_items(schema: &mut Value) {
    match schema {
        Value::Object(fields) => {
            fields.remove("uniqueItems");
            for (key, child) in fields {
                match key.as_str() {
                    "properties" | "patternProperties" | "$defs" | "definitions"
                    | "dependentSchemas" | "dependencies" => {
                        if let Some(children) = child.as_object_mut() {
                            children.values_mut().for_each(strip_unique_items);
                        }
                    }
                    "items"
                    | "prefixItems"
                    | "additionalItems"
                    | "contains"
                    | "additionalProperties"
                    | "propertyNames"
                    | "unevaluatedItems"
                    | "unevaluatedProperties"
                    | "anyOf"
                    | "oneOf"
                    | "allOf"
                    | "not"
                    | "if"
                    | "then"
                    | "else" => strip_unique_items(child),
                    _ => {}
                }
            }
        }
        Value::Array(schemas) => schemas.iter_mut().for_each(strip_unique_items),
        _ => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PersistentRejection {
    OptionalParameter,
    UnsupportedMode,
    UnspecifiedParameter,
}

fn persistent_rejection(status: StatusCode, text: &str) -> Option<PersistentRejection> {
    if !matches!(
        status,
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
    ) || crate::is_context_overflow_error(text)
    {
        return None;
    }
    let response: Value = serde_json::from_str(text).ok()?;
    if crate::request_repair::may_have_output(&response) {
        return None;
    }
    let error = response.get("error").unwrap_or(&response);
    let param = error["param"].as_str().unwrap_or_default().trim();
    let message = error["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    // Some relays mask the upstream field. Do not treat every invalid_request
    // (invalid tools, oversized input, etc.) as a missing beta feature.
    if param.is_empty()
        && error["code"] == "invalid_request"
        && message
            .contains("the request could not be processed. please check the request parameters")
    {
        return Some(PersistentRejection::UnspecifiedParameter);
    }
    if param.starts_with("context_management")
        || param == "tool_choice"
        || (param.is_empty()
            && (message.contains("context_management") || message.contains("tool_choice")))
    {
        return Some(PersistentRejection::OptionalParameter);
    }
    let unsupported = [
        "unsupported",
        "not supported",
        "does not support",
        "unknown parameter",
        "unrecognized",
    ]
    .iter()
    .any(|phrase| message.contains(phrase));
    let mentions_persistent = param.starts_with("reasoning.experimental")
        || matches!(param, "background" | "store")
        || message.contains("reasoning.experimental")
        || message.contains("persistent reasoning")
        || message.contains("background mode")
        || message.contains("'background'")
        || message.contains("\"background\"")
        || message.contains("'clock'")
        || message.contains("\"clock\"");
    if unsupported && mentions_persistent {
        return Some(PersistentRejection::UnsupportedMode);
    }
    None
}

impl OpenAIResponsesProvider {
    pub fn new(api_key: String, model: String, base_url: Option<String>) -> Self {
        Self {
            client: crate::http::client(),
            api_key,
            model,
            base_url: base_url.unwrap_or_else(|| crate::openai::DEFAULT_BASE_URL.into()),
        }
    }

    fn request_body(
        &self,
        system: Option<&str>,
        messages: &[LlmMessage],
        tools: &[LlmTool],
        options: &ChatOptions,
    ) -> Value {
        let persistent = options.enable_thinking
            && options.persistent_reasoning
            && supports_persistent_reasoning(&self.model);
        let continuation = if persistent {
            messages
                .iter()
                .enumerate()
                .rev()
                .find_map(|(index, message)| {
                    message.content.iter().find_map(|block| match block {
                        ContentBlock::OpenAiResponseId { id } => Some((index, id)),
                        _ => None,
                    })
                })
        } else {
            None
        };
        let input_messages = continuation.map_or(messages, |(index, _)| &messages[index + 1..]);
        let mut body = json!({
            "model": self.model,
            "input": to_wire_input(input_messages, continuation.is_none()),
            "stream": true,
        });
        if let Some((_, id)) = continuation {
            body["previous_response_id"] = json!(id);
        }
        if let Some(system) = system.filter(|text| !text.is_empty()) {
            let split = if persistent {
                None
            } else {
                options
                    .dynamic_system_suffix
                    .as_deref()
                    .filter(|tail| !tail.trim().is_empty())
                    .and_then(|tail| system.strip_suffix(tail).map(|head| (head, tail)))
            };
            let (head, tail) = match split {
                Some((head, tail)) => (head.trim_end(), Some(tail)),
                None => (system, None),
            };
            body["instructions"] = json!(head);
            if let Some(tail) = tail {
                body["input"].as_array_mut().unwrap().push(json!({
                    "role": "developer",
                    "content": tail,
                }));
            }
        }
        if !persistent
            && !crate::openai::model_rejects_custom_temperature(&self.base_url, &self.model)
        {
            let temperature = options
                .temperature
                .filter(|value| value.is_finite())
                .unwrap_or(crate::openai::CODING_TEMPERATURE)
                .clamp(0.0, 2.0);
            body["temperature"] = json!(temperature);
        }
        if persistent {
            body["background"] = json!(true);
            body["store"] = json!(true);
            body["reasoning"] = json!({ "experimental": { "persistent": { "deadline": "24h" } } });
            body["context_management"] =
                json!([{ "type": "compaction", "compact_threshold": 200_000 }]);
        } else if let Some(effort) =
            crate::openai::resolve_reasoning_effort(&self.base_url, &self.model, options)
        {
            body["reasoning"] = json!({ "effort": effort });
        }
        let mut wire_tools: Vec<_> = tools
            .iter()
            .map(|tool| {
                let mut function = json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.input_schema,
                });
                strip_unique_items(&mut function["parameters"]);
                function
            })
            .collect();
        if persistent {
            wire_tools.push(json!({ "type": "clock" }));
        }
        if !wire_tools.is_empty() {
            body["tools"] = Value::Array(wire_tools);
            body["tool_choice"] = json!("auto");
        }
        body
    }

    async fn create_persistent_response(
        &self,
        url: reqwest::Url,
        mut body: Value,
        session_id: Option<&str>,
    ) -> Result<(
        Response,
        BackgroundResponse,
        crate::request_repair::Learning,
    )> {
        let headers = crate::http::chat_session_headers(&url, &self.api_key, session_id)?;
        let initial_gateway_request =
            url.host_str() != Some("api.openai.com") && body.get("previous_response_id").is_none();
        // A background job must never inherit normal Responses omissions
        // such as reasoning. Preserve the clock, state and continuation ID.
        let mut learning = crate::request_repair::Learning::new(
            crate::ApiProtocol::OpenAiResponses,
            &url,
            &self.api_key,
            &self.model,
        );
        let mut omit_extras = learning.learned_persistent_omission();
        let mut first_rejection = None;
        loop {
            if omit_extras {
                if let Some(fields) = body.as_object_mut() {
                    fields.remove("context_management");
                    fields.remove("tool_choice");
                }
            }
            // A lost response may already have created a billable background
            // job. Only retry after an explicit HTTP parameter rejection.
            let response = self
                .client
                .post(url.clone())
                .bearer_auth(&self.api_key)
                .headers(headers.clone())
                .json(&body)
                .send()
                .await
                .context("持续推理连接失败，未自动重发。请先确认供应商是否已启动后台任务。")?;
            let status = response.status();
            if status.is_success() {
                let background = BackgroundResponse::new(
                    self.client.clone(),
                    self.api_key.clone(),
                    headers,
                    url,
                );
                return Ok((response, background, learning));
            }
            let uncertain = crate::http::possible_submission(response.headers());
            let text = response.text().await.unwrap_or_default();
            let mut failure =
                format!("OpenAI persistent reasoning request failed ({status}): {text}");
            if let Some(first) = first_rejection.take() {
                failure = format!("{first}\n精简参数后仍失败：{failure}");
            }
            if initial_gateway_request && !uncertain {
                match persistent_rejection(status, &text) {
                    Some(
                        reason @ (PersistentRejection::OptionalParameter
                        | PersistentRejection::UnspecifiedParameter),
                    ) if !omit_extras => {
                        first_rejection = Some(failure);
                        learning.omit_persistent_extras =
                            reason == PersistentRejection::OptionalParameter;
                        omit_extras = true;
                        continue;
                    }
                    Some(
                        PersistentRejection::UnsupportedMode
                        | PersistentRejection::UnspecifiedParameter,
                    ) => {
                        return Err(PersistentReasoningRejected(failure).into());
                    }
                    _ => {}
                }
            }
            if status.is_server_error() {
                bail!("{failure}\n供应商未确认后台任务状态，已停止自动重试。确认任务未运行后，可在供应商设置中关闭此模型的「持续推理」再发送。");
            }
            bail!("{failure}");
        }
    }
}

/// Keep per-message phase boundaries even when a single response contains
/// both an update and an answer. The phase never comes from visible prose.
#[derive(Default)]
struct MessageAcc {
    id: String,
    index: Option<u64>,
    text: String,
    phase: Option<OpenAiMessagePhase>,
    closed: bool,
}

impl MessageAcc {
    fn matches(&self, id: &str, index: Option<u64>) -> bool {
        if !id.is_empty() && !self.id.is_empty() {
            self.id == id
        } else {
            index.is_some() && self.index == index
        }
    }

    fn apply(&mut self, item: &Value, complete: bool) {
        if item["role"].is_null() || item["role"] == "assistant" {
            match item["phase"].as_str() {
                Some("commentary") => self.phase = Some(OpenAiMessagePhase::Commentary),
                Some("final_answer") => self.phase = Some(OpenAiMessagePhase::FinalAnswer),
                _ => {}
            }
        }
        // An added item can contain a preview which the deltas repeat.
        if !complete {
            return;
        }
        self.closed = true;
        let Some(parts) = item["content"].as_array() else {
            return;
        };
        let text: String = parts
            .iter()
            .filter(|part| matches!(part["type"].as_str(), Some("output_text" | "text")))
            .filter_map(|part| part["text"].as_str())
            .collect();
        if text.len() > self.text.len() && text.starts_with(&self.text) {
            self.text = text;
        }
    }
}

#[derive(Default)]
struct ResponseMessages {
    items: Vec<MessageAcc>,
}

impl ResponseMessages {
    fn entry(&mut self, id: &str, index: Option<u64>, added: bool) -> &mut MessageAcc {
        let position = self
            .items
            .iter()
            .position(|msg| msg.matches(id, index))
            .or_else(|| {
                // A relay may omit identifiers on deltas or item.done.
                let last = self.items.last()?;
                (!added
                    && !last.closed
                    && (id.is_empty() || last.id.is_empty())
                    && (index.is_none() || last.index.is_none()))
                .then(|| self.items.len() - 1)
            })
            .unwrap_or_else(|| {
                self.items.push(MessageAcc {
                    id: id.to_owned(),
                    index,
                    ..Default::default()
                });
                self.items.len() - 1
            });
        let entry = &mut self.items[position];
        if entry.id.is_empty() {
            entry.id = id.to_owned();
        }
        entry.index = entry.index.or(index);
        entry
    }

    fn complete(&mut self, output: &[Value]) {
        let mut messages = Vec::new();
        for (index, item) in output.iter().enumerate() {
            if item["type"] != "message" {
                continue;
            }
            let mut message = MessageAcc {
                id: item["id"].as_str().unwrap_or_default().to_owned(),
                index: Some(index as u64),
                ..Default::default()
            };
            message.apply(item, true);
            messages.push(message);
        }
        if messages.is_empty() {
            return;
        }
        // Terminal items may supply either the phase or the text. For
        // anonymous items require matching boundaries before reusing a phase.
        let messages_len = messages.len();
        for (i, message) in messages.iter_mut().enumerate() {
            let position = self
                .items
                .iter()
                .position(|m| m.matches(&message.id, message.index))
                .or_else(|| {
                    let prior = self.items.get(i)?;
                    ((prior.id.is_empty() || message.id.is_empty())
                        && prior.index.is_none()
                        && self.items.len() == messages_len
                        && (messages_len == 1
                            || !message.text.is_empty() && prior.text == message.text))
                        .then_some(i)
                });
            if let Some(pos) = position {
                let prior = &mut self.items[pos];
                message.phase = message.phase.or(prior.phase);
                prior.phase = message.phase;
            }
        }
        let streamed_bytes = self.items.iter().map(|msg| msg.text.len()).sum::<usize>();
        if messages.iter().any(|msg| !msg.text.is_empty())
            && messages
                .iter()
                .flat_map(|msg| msg.text.bytes())
                .take(streamed_bytes)
                .eq(self.items.iter().flat_map(|msg| msg.text.bytes()))
        {
            self.items = messages;
        }
    }

    fn take_blocks(&mut self) -> Vec<ContentBlock> {
        let mut messages = std::mem::take(&mut self.items);
        messages.sort_by_key(|msg| msg.index.unwrap_or(u64::MAX));
        let mut blocks = Vec::new();
        if messages.iter().all(|msg| msg.phase.is_none()) {
            let text: String = messages.into_iter().map(|msg| msg.text).collect();
            if !text.is_empty() {
                blocks.push(ContentBlock::Text { text });
            }
            return blocks;
        }
        for message in messages {
            if message.text.is_empty() {
                continue;
            }
            blocks.push(ContentBlock::Text { text: message.text });
            if let Some(phase) = message.phase {
                blocks.push(ContentBlock::OpenAiMessagePhase { phase });
            }
        }
        blocks
    }
}

#[derive(Default)]
struct CallAcc {
    item_id: String,
    output_index: Option<u64>,
    call_id: String,
    name: String,
    args: String,
    /// Set once a terminal event supplied a complete, valid argument payload.
    /// Late deltas from a misbehaving endpoint must not be appended to it.
    args_complete: bool,
}

/// Some compatible endpoints send `arguments` as a JSON object instead of a
/// string. Accept both shapes rather than silently dropping the payload.
fn function_arguments_string(value: &Value) -> Option<String> {
    match value {
        Value::String(args) => Some(args.clone()),
        Value::Object(_) | Value::Array(_) => Some(value.to_string()),
        _ => None,
    }
}

fn arguments_parse_as_object(tool_name: &str, args: &str) -> bool {
    let args = args.trim();
    !args.is_empty()
        && crate::tool_input::parse_tool_input("openai-responses", tool_name, args).is_ok()
}

/// Terminal events (`function_call_arguments.done`, `output_item.done`,
/// `response.completed`) carry the authoritative argument string. Providers
/// vary in which of them they emit; a partial `delta` must never win over a
/// complete payload, otherwise tool calls such as `finish_task` arrive with
/// empty arguments and their result is silently lost.
fn apply_complete_arguments(entry: &mut CallAcc, complete: &str) {
    let complete = complete.trim();
    if complete.is_empty() {
        return;
    }
    let accumulated_is_valid = arguments_parse_as_object(&entry.name, &entry.args);
    let complete_is_valid = arguments_parse_as_object(&entry.name, complete);
    if entry.args.trim().is_empty()
        || (complete_is_valid && (!accumulated_is_valid || entry.args.trim() != complete))
        || (!accumulated_is_valid && !complete_is_valid && entry.args.len() < complete.len())
    {
        entry.args = complete.to_string();
        entry.args_complete = complete_is_valid;
    }
}

/// A call can be identified by different fields on different events. Never
/// fold a second call into the first just because the relay omitted item IDs.
fn tool_call_entry<'a>(
    calls: &'a mut Vec<CallAcc>,
    item_id: &str,
    call_id: &str,
    output_index: Option<u64>,
) -> &'a mut CallAcc {
    let item_id = item_id.trim();
    let call_id = call_id.trim();
    let position = calls.iter().position(|acc| {
        if !call_id.is_empty() && !acc.call_id.is_empty() {
            return acc.call_id == call_id;
        }
        if !item_id.is_empty() && !acc.item_id.is_empty() {
            return acc.item_id == item_id;
        }
        if let (Some(index), Some(previous)) = (output_index, acc.output_index) {
            return index == previous;
        }
        // Some relays omit every identifier from argument fragments.
        calls.len() == 1 && item_id.is_empty() && call_id.is_empty() && output_index.is_none()
    });
    let index = position.unwrap_or_else(|| {
        calls.push(CallAcc::default());
        calls.len() - 1
    });
    let entry = &mut calls[index];
    if entry.item_id.is_empty() {
        entry.item_id = item_id.to_owned();
    }
    if entry.call_id.is_empty() {
        entry.call_id = call_id.to_owned();
    }
    entry.output_index = entry.output_index.or(output_index);
    entry
}

fn apply_function_item(calls: &mut Vec<CallAcc>, item: &Value, output_index: Option<u64>) {
    if item["type"] != "function_call" {
        return;
    }
    let entry = tool_call_entry(
        calls,
        item["id"].as_str().unwrap_or_default(),
        item["call_id"].as_str().unwrap_or_default(),
        output_index,
    );
    if entry.name.is_empty() {
        entry
            .name
            .push_str(item["name"].as_str().unwrap_or_default());
    }
    if let Some(args) = function_arguments_string(&item["arguments"]) {
        apply_complete_arguments(entry, &args);
    }
}

#[async_trait::async_trait]
impl Provider for OpenAIResponsesProvider {
    fn name(&self) -> &str {
        "openai-responses"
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
        let body = self.request_body(system, &messages, &tools, &options);
        let url = crate::urls::responses_url(&self.base_url)?;
        let (resp, background, learning) = if body["background"] == true {
            let (response, background, learning) = self
                .create_persistent_response(url, body, options.session_id.as_deref())
                .await?;
            (response, Some(background), learning)
        } else {
            let headers = crate::http::chat_session_headers(
                &url,
                &self.api_key,
                options.session_id.as_deref(),
            )?;
            let (response, learning) = crate::request_repair::send(
                crate::ApiProtocol::OpenAiResponses,
                &url,
                &self.api_key,
                body,
                max_tokens,
                &options,
                || {
                    self.client
                        .post(url.clone())
                        .bearer_auth(&self.api_key)
                        .headers(headers.clone())
                },
            )
            .await?;
            (response, None, learning)
        };
        // 累积状态：output_text 增量 + 按 item_id 的 function_call 参数分片。
        struct StreamState {
            identity: super::sse::ResponseIdentity,
            bytes: crate::http::ByteStream,
            parser: SseParser,
            messages: ResponseMessages,
            tool_calls: Vec<CallAcc>,
            input_tokens: u64,
            output_tokens: u64,
            cache_read_tokens: u64,
            stop_reason: String,
            finished: bool,
            queue: VecDeque<Result<StreamChunk>>,
            background: Option<BackgroundResponse>,
        }

        impl StreamState {
            fn finish(&mut self, response_id: Option<String>) {
                let mut blocks = self.messages.take_blocks();
                // IDs are opaque. Stable sorting preserves first-seen order
                // when a compatible endpoint omits all output positions.
                let mut calls = std::mem::take(&mut self.tool_calls);
                calls.sort_by_key(|call| call.output_index.unwrap_or(u64::MAX));
                for (index, acc) in calls.into_iter().enumerate() {
                    // Streaming function calls always carry call_id, but a
                    // non-streaming-shaped replay without one still needs a
                    // stable id for the matching function_call_output.
                    let id = if acc.call_id.trim().is_empty() {
                        format!("call_{}_{}", index, uuid::Uuid::new_v4().simple())
                    } else {
                        acc.call_id
                    };
                    let (input, raw_input, input_error) = match crate::tool_input::parse_tool_input(
                        "openai-responses",
                        &acc.name,
                        &acc.args,
                    ) {
                        Ok(input) => (input, None, None),
                        Err(error) => (
                            json!({ "_raw": acc.args }),
                            Some(acc.args),
                            Some(error.to_string()),
                        ),
                    };
                    blocks.push(ContentBlock::ToolUse {
                        id,
                        name: acc.name,
                        input,
                        raw_input,
                        input_error,
                    });
                }
                if let Some(id) = response_id {
                    blocks.push(ContentBlock::OpenAiResponseId { id });
                }
                self.queue.push_back(Ok(StreamChunk::Completed {
                    stop_reason: if self.stop_reason.is_empty() {
                        "stop".into()
                    } else {
                        std::mem::take(&mut self.stop_reason)
                    },
                    assistant: LlmMessage {
                        role: LlmRole::Assistant,
                        content: blocks,
                    },
                    usage: TokenUsage {
                        input_tokens: self.input_tokens,
                        output_tokens: self.output_tokens,
                        cache_read_tokens: self.cache_read_tokens,
                        cache_creation_tokens: 0,
                        input_includes_cache_read: true,
                    },
                }));
                self.finished = true;
            }

            fn fail(&mut self, error: String) {
                self.queue.push_back(Err(anyhow::anyhow!("{error}")));
                self.finished = true;
            }

            /// Some compatible endpoints only provide the final text/tool
            /// payload inside `response.completed.output` and never emit the
            /// incremental events. Recover it so a completed turn can never
            /// become empty (notably a `finish_task` call whose summary would
            /// otherwise disappear and end the run silently).
            fn apply_completed_output(&mut self, response: &Value) {
                let Some(output) = response["output"].as_array() else {
                    return;
                };
                self.messages.complete(output);
                for (index, item) in output.iter().enumerate() {
                    apply_function_item(&mut self.tool_calls, item, Some(index as u64));
                }
            }

            fn on_event(&mut self, ev: &super::sse::SseEvent) {
                let event = ev.event.as_deref().unwrap_or_default();
                // 部分兼容实现不带 event: 行，用 data.type 兜底。
                let payload = match serde_json::from_str::<Value>(&ev.data) {
                    Ok(payload) => payload,
                    Err(error) => {
                        self.fail(format!(
                            "openai responses stream event contains invalid JSON: {error}"
                        ));
                        return;
                    }
                };
                let event = payload["type"].as_str().unwrap_or(event);
                // Check before advancing the resume cursor, consuming final
                // tool calls, or retaining an ID for persistent reasoning.
                for id in [&payload["response"]["id"], &payload["response_id"]] {
                    if let Err(error) = self.identity.observe(id.as_str()) {
                        self.queue.clear();
                        self.queue.push_back(Err(error.into()));
                        self.finished = true;
                        return;
                    }
                }
                if let Some(background) = &mut self.background {
                    if !background.observe(event, &payload) {
                        return;
                    }
                }
                match event {
                    "response.output_text.delta" => {
                        if let Some(delta) = payload["delta"].as_str().filter(|d| !d.is_empty()) {
                            self.messages
                                .entry(
                                    payload["item_id"].as_str().unwrap_or_default(),
                                    payload["output_index"].as_u64(),
                                    false,
                                )
                                .text
                                .push_str(delta);
                            self.queue
                                .push_back(Ok(StreamChunk::TextDelta(delta.to_string())));
                        }
                    }
                    "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
                        if let Some(delta) = payload["delta"].as_str().filter(|d| !d.is_empty()) {
                            self.queue
                                .push_back(Ok(StreamChunk::ThinkingDelta(delta.to_string())));
                        }
                    }
                    "response.output_item.added" | "response.output_item.done" => {
                        let item = &payload["item"];
                        let index = payload["output_index"].as_u64();
                        if item["type"] == "message" {
                            let message = self.messages.entry(
                                item["id"].as_str().unwrap_or_default(),
                                index,
                                event == "response.output_item.added",
                            );
                            message.apply(item, event == "response.output_item.done");
                        } else {
                            apply_function_item(&mut self.tool_calls, item, index);
                        }
                    }
                    "response.function_call_arguments.delta"
                    | "response.function_call_arguments.done" => {
                        let complete = function_arguments_string(&payload["arguments"]);
                        let args = complete.as_deref().or_else(|| payload["delta"].as_str());
                        if let Some(args) = args.filter(|args| !args.is_empty()) {
                            let entry = tool_call_entry(
                                &mut self.tool_calls,
                                payload["item_id"].as_str().unwrap_or_default(),
                                payload["call_id"].as_str().unwrap_or_default(),
                                payload["output_index"].as_u64(),
                            );
                            if complete.is_some() {
                                apply_complete_arguments(entry, args);
                            } else if !entry.args_complete {
                                entry.args.push_str(args);
                            }
                        }
                    }
                    "response.completed" | "response.incomplete" => {
                        let response = &payload["response"];
                        let response_id = if let Some(background) = &mut self.background {
                            let id = background.complete();
                            if id.is_none() {
                                self.fail(
                                    "OpenAI persistent response completed without a response ID"
                                        .into(),
                                );
                                return;
                            }
                            id
                        } else {
                            None
                        };
                        if let Some(usage) = response["usage"].as_object() {
                            self.input_tokens = usage
                                .get("input_tokens")
                                .and_then(Value::as_u64)
                                .unwrap_or(self.input_tokens);
                            self.output_tokens = usage
                                .get("output_tokens")
                                .and_then(Value::as_u64)
                                .unwrap_or(self.output_tokens);
                            self.cache_read_tokens = usage
                                .get("input_tokens_details")
                                .and_then(|details| details.get("cached_tokens"))
                                .and_then(Value::as_u64)
                                .unwrap_or(self.cache_read_tokens);
                        }
                        if event == "response.incomplete" {
                            self.stop_reason =
                                match response["incomplete_details"]["reason"].as_str() {
                                    Some("reasoning_deadline_exceeded") => {
                                        "reasoning_deadline_exceeded"
                                    }
                                    Some("content_filter") => "content_filter",
                                    _ => "length",
                                }
                                .into();
                        }
                        self.apply_completed_output(response);
                        if self.background.is_some() && event == "response.incomplete" {
                            self.tool_calls.clear();
                        }
                        self.finish(response_id);
                    }
                    "response.failed" | "response.cancelled" | "response.canceled" => {
                        if let Some(background) = &mut self.background {
                            background.complete();
                        }
                        let message = payload["response"]["error"]["message"]
                            .as_str()
                            .unwrap_or("response failed");
                        self.fail(format!("openai responses stream failed: {message}"));
                    }
                    "error" => {
                        let message = payload["message"]
                            .as_str()
                            .or_else(|| payload["error"]["message"].as_str())
                            .unwrap_or("unknown stream error");
                        self.fail(format!("openai responses stream error: {message}"));
                    }
                    _ => {}
                }
            }
        }

        let state = StreamState {
            identity: Default::default(),
            bytes: Box::pin(resp.bytes_stream()),
            parser: SseParser::new(),
            messages: ResponseMessages::default(),
            tool_calls: Vec::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            stop_reason: String::new(),
            finished: false,
            queue: VecDeque::new(),
            background,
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
                let next = crate::http::next_stream_chunk("openai responses", &mut st.bytes).await;
                if !matches!(next, Ok(Some(_))) {
                    if let Some(background) = &mut st.background {
                        match background.resume().await {
                            Ok(response) => {
                                st.bytes = Box::pin(response.bytes_stream());
                                st.parser = SseParser::new();
                            }
                            Err(error) => st.fail(error.to_string()),
                        }
                        continue;
                    }
                }
                match next {
                    Err(error) => {
                        st.finished = true;
                        return Some((Err(error), st));
                    }
                    Ok(None) => {
                        // 兼容端点可能不发 terminal 事件直接关流。
                        if !st.finished
                            && (st.messages.items.iter().any(|msg| !msg.text.is_empty())
                                || !st.tool_calls.is_empty())
                        {
                            st.finish(None);
                            continue;
                        }
                        return None;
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
                            st.fail(format!(
                                "openai responses stream is not valid UTF-8: {error}"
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
    async fn opencode_responses_sessions_survive_retries_and_turns() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "test-model".into(),
            Some(format!("http://opencode.ai:{}/zen/go/v1", address.port())),
        );
        provider.client = crate::test_support::opencode_client(address);
        crate::test_support::assert_opencode_sessions(&provider, listener, "/zen/go/v1/responses", "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n").await;
    }

    #[test]
    fn dynamic_system_suffix_follows_history_outside_the_stable_instructions() {
        let provider = OpenAIResponsesProvider::new("key".into(), "gpt-5.1".into(), None);
        let history = vec![LlmMessage::text(LlmRole::User, "hi")];
        let body = provider.request_body(
            Some("stable rules\n\nrecalled memory"),
            &history,
            &[],
            &ChatOptions {
                dynamic_system_suffix: Some("recalled memory".into()),
                ..ChatOptions::default()
            },
        );
        assert_eq!(body["instructions"], "stable rules");
        assert_eq!(body["input"][0]["role"], "user");
        assert_eq!(
            body["input"][1],
            json!({ "role": "developer", "content": "recalled memory" })
        );

        let rewritten = provider.request_body(
            Some("stable rules\n\nrecalled memory\n\ncontext summary"),
            &history,
            &[],
            &ChatOptions {
                dynamic_system_suffix: Some("recalled memory".into()),
                ..ChatOptions::default()
            },
        );
        assert_eq!(
            rewritten["instructions"],
            "stable rules\n\nrecalled memory\n\ncontext summary"
        );
        assert_eq!(rewritten["input"].as_array().unwrap().len(), 1);
    }
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> (String, String) {
        let mut buffer = Vec::new();
        let mut body_length = None;
        loop {
            let mut chunk = [0u8; 4096];
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(count > 0, "client closed HTTP request before completing it");
            buffer.extend_from_slice(&chunk[..count]);
            if let Some(header_end) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                if body_length.is_none() {
                    let headers = String::from_utf8_lossy(&buffer[..header_end]);
                    body_length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .or(Some(0));
                }
                let expected = header_end + 4 + body_length.unwrap_or(0);
                if buffer.len() >= expected {
                    let text = String::from_utf8_lossy(&buffer).into_owned();
                    let (head, body) = text.split_once("\r\n\r\n").unwrap();
                    return (head.to_string(), body.to_string());
                }
            }
        }
    }

    async fn write_sse(
        socket: &mut tokio::net::TcpStream,
        events: &[(&'static str, &'static str)],
    ) {
        let mut payload = String::new();
        for (event, data) in events {
            payload.push_str(&format!("event: {event}\ndata: {data}\n\n"));
        }
        socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                    payload.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    #[test]
    fn responses_omits_unique_items_only_in_schema_positions() {
        let provider = OpenAIResponsesProvider::new("key".into(), "gpt-6.3-astra".into(), None);
        let ids = json!({
            "type": "array", "minItems": 1, "maxItems": 9,
            "items": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,128}$" }
        });
        let expected = json!({
            "type": "object",
            "properties": {
                "referenceImageIds": ids,
                "uniqueItems": { "type": "boolean" },
                "groups": { "type": "array", "items": { "anyOf": [ids, {"type": "null"}] } }
            },
            "$defs": { "ids": ids },
            "examples": [{ "uniqueItems": true }]
        });
        let mut schema = expected.clone();
        schema["properties"]["referenceImageIds"]["uniqueItems"] = json!(true);
        schema["properties"]["groups"]["items"]["anyOf"][0]["uniqueItems"] = json!(true);
        schema["$defs"]["ids"]["uniqueItems"] = json!(false);
        let tools = [LlmTool {
            name: "generate_video".into(),
            description: "Generate a video".into(),
            input_schema: schema.clone(),
        }];
        for options in [ChatOptions::default(), persistent_options()] {
            let body = provider.request_body(None, &[], &tools, &options);
            assert_eq!(body["tools"][0]["parameters"], expected);
        }
        assert_eq!(tools[0].input_schema, schema);
    }

    #[test]
    fn builds_flat_function_tools_and_typed_input_items() {
        let provider = OpenAIResponsesProvider::new(
            "key".into(),
            "gpt-5.1".into(),
            Some("https://api.openai.com/v1".into()),
        );
        let history = vec![
            LlmMessage::text(LlmRole::User, "list the file"),
            LlmMessage {
                role: LlmRole::Assistant,
                content: vec![ContentBlock::ToolUse {
                    id: "call_1".into(),
                    name: "read_file".into(),
                    input: json!({ "path": "a.txt" }),
                    raw_input: None,
                    input_error: None,
                }],
            },
            LlmMessage {
                role: LlmRole::User,
                content: vec![ContentBlock::ToolResult {
                    tool_use_id: "call_1".into(),
                    content: "hello".into(),
                    is_error: false,
                }],
            },
        ];
        let tools = vec![LlmTool {
            name: "read_file".into(),
            description: "read".into(),
            input_schema: json!({ "type": "object" }),
        }];
        let body =
            provider.request_body(Some("be terse"), &history, &tools, &ChatOptions::default());

        assert_eq!(body["model"], "gpt-5.1");
        assert_eq!(body["instructions"], "be terse");
        assert_eq!(body["stream"], true);
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(
            body["tools"][0],
            json!({
                "type": "function",
                "name": "read_file",
                "description": "read",
                "parameters": { "type": "object" },
            })
        );
        let input = body["input"].as_array().unwrap();
        assert_eq!(
            input[0],
            json!({ "role": "user", "content": [{ "type": "input_text", "text": "list the file" }] })
        );
        assert_eq!(
            input[1],
            json!({
                "type": "function_call",
                "call_id": "call_1",
                "name": "read_file",
                "arguments": "{\"path\":\"a.txt\"}",
            })
        );
        assert_eq!(
            input[2],
            json!({
                "type": "function_call_output",
                "call_id": "call_1",
                "output": "hello",
            })
        );
        // gpt-5 rejects custom temperature.
        assert!(body.get("temperature").is_none());
    }

    #[test]
    fn gpt5_responses_keep_selected_effort_only_when_thinking_is_enabled() {
        let provider = OpenAIResponsesProvider::new("key".into(), "gpt-5.3-codex".into(), None);
        for effort in ["xhigh", "high", "medium", "low"] {
            let mut options = ChatOptions {
                enable_thinking: true,
                reasoning_effort: Some(effort.into()),
                ..ChatOptions::default()
            };
            let body = provider.request_body(None, &[], &[], &options);
            assert_eq!(body["reasoning"], json!({"effort":effort}));
            options.enable_thinking = false;
            let disabled = provider.request_body(None, &[], &[], &options);
            assert!(disabled.get("reasoning").is_none());
        }
    }

    #[test]
    fn gpt_models_without_thinking_omit_reasoning() {
        let provider = OpenAIResponsesProvider::new("key".into(), "gpt-4.1".into(), None);
        let body = provider.request_body(
            None,
            &[LlmMessage::text(LlmRole::User, "hi")],
            &[],
            &ChatOptions::default(),
        );
        assert!((body["temperature"].as_f64().unwrap() - 0.3).abs() < 1e-6);
        assert!(body.get("reasoning").is_none());
        assert!(body.get("instructions").is_none());
    }

    fn persistent_options() -> ChatOptions {
        ChatOptions {
            enable_thinking: true,
            persistent_reasoning: true,
            reasoning_effort: Some("high".into()),
            temperature: Some(0.7),
            ..ChatOptions::default()
        }
    }

    #[test]
    fn persistent_reasoning_is_opt_in_and_replaces_fixed_effort() {
        let astra = OpenAIResponsesProvider::new("key".into(), "gpt-6.3-astra".into(), None);
        let older = OpenAIResponsesProvider::new("key".into(), "gpt-6.2-astra".into(), None);
        let input = [LlmMessage::text(LlmRole::User, "plan a league")];
        let mut options = persistent_options();
        let persistent = astra.request_body(None, &input, &[], &options);
        assert_eq!(persistent["background"], true);
        assert_eq!(persistent["stream"], true);
        assert_eq!(persistent["store"], true);
        assert_eq!(
            persistent["reasoning"],
            json!({"experimental":{"persistent":{"deadline":"24h"}}})
        );
        assert_eq!(persistent["tools"], json!([{"type":"clock"}]));
        assert!(persistent.get("temperature").is_none());
        assert!(persistent.get("previous_response_id").is_none());

        let unsupported = older.request_body(None, &input, &[], &options);
        options.persistent_reasoning = false;
        let off = astra.request_body(None, &input, &[], &options);
        for ordinary in [unsupported, off] {
            assert_eq!(ordinary["reasoning"], json!({"effort":"high"}));
            assert!(ordinary.get("background").is_none());
            assert!(ordinary.get("tools").is_none());
        }

        options.persistent_reasoning = true;
        options.enable_thinking = false;
        let thinking_off = astra.request_body(None, &input, &[], &options);
        assert!(thinking_off.get("reasoning").is_none());
        assert!(thinking_off.get("background").is_none());
    }

    #[test]
    fn fixed_astra_uses_supported_efforts_without_temperature() {
        let provider = OpenAIResponsesProvider::new("key".into(), "gpt-6.3-astra".into(), None);
        for (selected, expected) in [
            ("minimal", "low"),
            ("medium", "medium"),
            ("xhigh", "xhigh"),
            ("max", "max"),
            ("ultra", "max"),
        ] {
            let options = ChatOptions {
                persistent_reasoning: false,
                reasoning_effort: Some(selected.into()),
                ..persistent_options()
            };
            let body = provider.request_body(None, &[], &[], &options);
            assert_eq!(body["reasoning"], json!({"effort": expected}));
            assert!(body.get("temperature").is_none());
        }
    }

    #[test]
    fn persistent_parameter_detection_does_not_mask_other_failures() {
        let generic = r#"{"error":{"code":"invalid_request","message":"The request could not be processed. Please check the request parameters."}}"#;
        for status in [401, 403, 404, 408, 429, 500, 503] {
            assert_eq!(
                persistent_rejection(StatusCode::from_u16(status).unwrap(), generic),
                None
            );
        }
        for error in [
            r#"{"error":{"code":"invalid_request","message":"Invalid function parameters"}}"#,
            r#"{"error":{"message":"Unsupported input type","param":"input[0].type"}}"#,
            r#"{"error":{"message":"The persistent reasoning deadline has expired"}}"#,
            r#"{"error":{"message":"Unknown parameter: tool_choice"},"output":[{"text":"partial"}]}"#,
            r#"{"error":{"message":"Maximum context length is 8192 tokens","param":"context_management"}}"#,
            r#"{"error":{"code":"invalid_request","param":"tools","message":"The request could not be processed. Please check the request parameters."}}"#,
            "not JSON",
        ] {
            assert_eq!(persistent_rejection(StatusCode::BAD_REQUEST, error), None);
        }
        assert_eq!(
            persistent_rejection(
                StatusCode::UNPROCESSABLE_ENTITY,
                r#"{"error":{"message":"Unsupported tool 'clock'"}}"#
            ),
            Some(PersistentRejection::UnsupportedMode),
        );
    }

    #[tokio::test]
    async fn persistent_retry_keeps_clock_and_does_not_replay_a_rejected_continuation() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for attempt in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (_, raw) = read_http_request(&mut socket).await;
                let request: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(request.get("context_management").is_some(), attempt == 0);
                assert_eq!(request.get("tool_choice").is_some(), attempt == 0);
                assert_eq!(request["tools"], json!([{"type":"clock"}]));
                assert_eq!(request["background"], true);
                assert_eq!(
                    request["reasoning"]["experimental"]["persistent"]["deadline"],
                    "24h"
                );
                let error = match attempt {
                    0 => {
                        r#"{"error":{"param":"context_management","message":"unknown parameter"}}"#
                    }
                    1 => {
                        write_sse(&mut socket, &[("response.completed", r#"{"type":"response.completed","response":{"id":"resp_test","output":[]}}"#)]).await;
                        continue;
                    }
                    _ => {
                        assert_eq!(request["previous_response_id"], "resp_test");
                        r#"{"error":{"code":"invalid_request","message":"The request could not be processed. Please check the request parameters. (request id: continuation)"}}"#
                    }
                };
                socket.write_all(format!("HTTP/1.1 400 Bad Request\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{error}", error.len()).as_bytes()).await.unwrap();
            }
        });
        let provider = OpenAIResponsesProvider::new(
            "key".into(),
            "gpt-6.3-astra".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut history = vec![LlmMessage::text(LlmRole::User, "work")];
        let mut stream = provider
            .chat_stream(None, history.clone(), vec![], 8192, persistent_options())
            .await
            .unwrap();
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected a stored response");
        };
        history.push(assistant);
        history.push(LlmMessage::text(LlmRole::User, "continue"));
        // A reconstructed adapter should remember the explicit successful
        // negotiation without sending another round of rejected requests.
        let provider = OpenAIResponsesProvider::new(
            "key".into(),
            "gpt-6.3-astra".into(),
            Some(format!("http://{address}/v1")),
        );
        let error = provider
            .chat_stream(None, history, vec![], 8192, persistent_options())
            .await
            .err()
            .unwrap();
        assert!(!error.is::<PersistentReasoningRejected>());
        assert!(error.to_string().contains("request id: continuation"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn persistent_stream_resumes_and_tool_results_keep_the_previous_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, body) = read_http_request(&mut socket).await;
            assert!(head.starts_with("POST /v1/responses HTTP/1.1"));
            let payload: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(payload["tools"][0]["name"], "lookup");
            assert_eq!(payload["tools"][1]["type"], "clock");
            write_sse(&mut socket, &[
                ("response.created", r#"{"type":"response.created","sequence_number":0,"response":{"id":"resp_first"}}"#),
                ("response.output_text.delta", r#"{"type":"response.output_text.delta","sequence_number":1,"delta":"Checking."}"#),
                ("keepalive", r#"{"type":"keepalive","sequence_number":99}"#),
            ]).await;
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, _) = read_http_request(&mut socket).await;
            assert!(head
                .starts_with("GET /v1/responses/resp_first?stream=true&starting_after=1 HTTP/1.1"));
            write_sse(&mut socket, &[
                ("response.output_text.delta", r#"{"type":"response.output_text.delta","sequence_number":1,"delta":"Checking."}"#),
                ("response.completed", r#"{"type":"response.completed","sequence_number":2,"response":{"id":"resp_first","output":[{"type":"reasoning_deadline","deadline":"2026-12-13T09:00:00Z"},{"type":"clock_call","call_id":"clock_1"},{"type":"function_call","id":"fc_1","call_id":"call_lookup","name":"lookup","arguments":"{}"}]}}"#),
            ]).await;

            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, body) = read_http_request(&mut socket).await;
            assert!(head.starts_with("POST /v1/responses HTTP/1.1"));
            let payload: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(payload["previous_response_id"], "resp_first");
            assert_eq!(payload["instructions"], "system\nactive skill");
            assert_eq!(
                payload["input"],
                json!([{"type":"function_call_output","call_id":"call_lookup","output":"found"}])
            );
            assert_eq!(
                payload["reasoning"]["experimental"]["persistent"]["deadline"],
                "24h"
            );
            assert_eq!(payload["tools"][1]["type"], "clock");
            write_sse(&mut socket, &[
                ("response.incomplete", r#"{"type":"response.incomplete","sequence_number":2,"response":{"id":"resp_second","incomplete_details":{"reason":"reasoning_deadline_exceeded"},"output":[{"type":"function_call","call_id":"call_late","name":"lookup","arguments":"{}"}]}}"#),
            ]).await;
        });
        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-6.3-astra".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut history = vec![LlmMessage::text(LlmRole::User, "look up a fact")];
        let tools = vec![LlmTool {
            name: "lookup".into(),
            description: "Find a fact".into(),
            input_schema: json!({"type":"object"}),
        }];
        let mut options = persistent_options();
        options.dynamic_system_suffix = Some("active skill".into());
        let mut stream = provider
            .chat_stream(None, history.clone(), tools.clone(), 8192, options.clone())
            .await
            .unwrap();
        assert!(
            matches!(stream.next().await.unwrap().unwrap(), StreamChunk::TextDelta(text) if text == "Checking.")
        );
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected resumed completion");
        };
        assert_eq!(
            assistant.tool_uses(),
            vec![("call_lookup".into(), "lookup".into(), json!({}))]
        );
        assert!(stream.next().await.is_none());
        history.push(assistant);
        history.push(LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "call_lookup".into(),
                content: "found".into(),
                is_error: false,
            }],
        });

        let mut stream = provider
            .chat_stream(Some("system\nactive skill"), history, tools, 8192, options)
            .await
            .unwrap();
        let StreamChunk::Completed {
            stop_reason,
            assistant,
            ..
        } = stream.next().await.unwrap().unwrap()
        else {
            panic!("expected incomplete response at the deadline");
        };
        assert_eq!(stop_reason, "reasoning_deadline_exceeded");
        assert!(assistant.tool_uses().is_empty());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn dropping_a_persistent_stream_cancels_the_remote_job() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(&mut socket, &[
                ("response.created", r#"{"type":"response.created","sequence_number":0,"response":{"id":"resp_cancel_me"}}"#),
                ("response.output_text.delta", r#"{"type":"response.output_text.delta","sequence_number":1,"delta":"Working."}"#),
            ]).await;
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, _) = read_http_request(&mut socket).await;
            assert!(head.starts_with("POST /v1/responses/resp_cancel_me/cancel HTTP/1.1"));
            assert!(head
                .to_lowercase()
                .contains("authorization: bearer test-key"));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await
                .unwrap();
        });
        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-6.3-astra".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "work")],
                vec![],
                8192,
                persistent_options(),
            )
            .await
            .unwrap();
        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::TextDelta(_)
        ));
        drop(stream);
        tokio::time::timeout(std::time::Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn a_rejected_persistent_request_is_not_silently_retried_in_fixed_mode() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            let error = r#"{"error":{"message":"Unsupported reasoning.experimental"}}"#;
            socket.write_all(format!("HTTP/1.1 400 Bad Request\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{error}", error.len()).as_bytes()).await.unwrap();
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(100), listener.accept())
                    .await
                    .is_err()
            );
        });
        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-6.3-astra".into(),
            Some(format!("http://{address}/v1")),
        );
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "work")],
                vec![],
                8192,
                persistent_options(),
            )
            .await
            .err()
            .expect("unsupported persistent reasoning must fail");
        assert!(error.is::<PersistentReasoningRejected>());
        assert!(error
            .to_string()
            .contains("Unsupported reasoning.experimental"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn streams_text_reasoning_tool_calls_and_usage() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, body) = read_http_request(&mut socket).await;
            assert!(head.starts_with("POST /v1/responses HTTP/1.1"));
            assert!(head
                .to_lowercase()
                .contains("authorization: bearer test-key"));
            let payload: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(payload["stream"], true);

            write_sse(
                &mut socket,
                &[
                    ("response.created", r#"{"type":"response.created"}"#),
                    ("response.output_item.added", r#"{"type":"response.output_item.added","item":{"id":"msg_1","type":"message"}}"#),
                    ("response.reasoning_summary_text.delta", r#"{"type":"response.reasoning_summary_text.delta","delta":"thinking "}"#),
                    ("response.output_text.delta", r#"{"type":"response.output_text.delta","delta":"He"}"#),
                    ("response.output_text.delta", r#"{"type":"response.output_text.delta","delta":"llo"}"#),
                    ("response.output_item.added", r#"{"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_9","name":"read_file"}}"#),
                    ("response.function_call_arguments.delta", r#"{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"path\":"}"#),
                    ("response.function_call_arguments.delta", r#"{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"\"a.txt\"}"}"#),
                    (
                        "response.completed",
                        r#"{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":11,"output_tokens":7,"input_tokens_details":{"cached_tokens":3}}}}"#,
                    ),
                ],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-5.1".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                Some("be terse"),
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();

        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::ThinkingDelta(text) if text == "thinking "
        ));
        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::TextDelta(text) if text == "He"
        ));
        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::TextDelta(text) if text == "llo"
        ));
        let StreamChunk::Completed {
            assistant, usage, ..
        } = stream.next().await.unwrap().unwrap()
        else {
            panic!("expected completion");
        };
        assert!(matches!(
            &assistant.content[0],
            ContentBlock::Text { text } if text == "Hello"
        ));
        let ContentBlock::ToolUse {
            id,
            name,
            input,
            input_error,
            ..
        } = &assistant.content[1]
        else {
            panic!("expected tool use block");
        };
        assert_eq!(id, "call_9");
        assert_eq!(name, "read_file");
        assert_eq!(input, &json!({ "path": "a.txt" }));
        assert!(input_error.is_none());
        assert_eq!(usage.input_tokens, 11);
        assert_eq!(usage.output_tokens, 7);
        assert_eq!(usage.cache_read_tokens, 3);
        assert!(stream.next().await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn responses_phase_round_trips_each_message_in_a_tool_turn() {
        let (assistant, _) = completion_from_events(&[(
            "response.completed",
            r#"{"response":{"output":[{"type":"message","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]},{"type":"message","phase":"final_answer","content":[{"type":"output_text","text":"Ready."}]},{"type":"function_call","call_id":"a","name":"read_file","arguments":"{}"}]}}"#,
        )]).await;
        let history = [
            LlmMessage::text(LlmRole::User, "work"),
            assistant,
            LlmMessage {
                role: LlmRole::User,
                content: vec![ContentBlock::ToolResult {
                    tool_use_id: "a".into(),
                    content: "result".into(),
                    is_error: false,
                }],
            },
        ];
        assert!(!history[1].is_openai_commentary());
        assert_eq!(history[1].text_view(), "Checking.Ready.");
        let input = to_wire_input(&history, true);
        assert_eq!(
            input[1],
            json!({"role":"assistant","content":"Checking.","phase":"commentary"})
        );
        assert_eq!(
            input[2],
            json!({"role":"assistant","content":"Ready.","phase":"final_answer"})
        );
        assert_eq!(input[3]["call_id"], "a");
        assert_eq!(input[4]["output"], "result");
        for index in [0, 3, 4] {
            assert!(input[index].get("phase").is_none());
        }
        assert!(!serde_json::to_string(&history).unwrap().contains("phase"));
    }

    #[tokio::test]
    async fn responses_phase_survives_streamed_message_and_empty_completed_output() {
        let (assistant, _) = completion_from_events(&[
            ("response.output_item.added", r#"{"output_index":0,"item":{"type":"message","id":"msg_a","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]}}"#),
            ("response.output_text.delta", r#"{"output_index":0,"item_id":"msg_a","delta":"Checking."}"#),
            ("response.output_item.done", r#"{"output_index":0,"item":{"type":"message","id":"msg_a","content":[{"type":"output_text","text":"Checking."}]}}"#),
            ("response.completed", r#"{"response":{}}"#),
        ]).await;
        assert!(assistant.is_openai_commentary());
        assert_eq!(assistant.text_view(), "Checking.");
        let input = to_wire_input(&[assistant], false);
        assert_eq!(
            input,
            [json!({"role":"assistant","content":"Checking.","phase":"commentary"})]
        );
    }

    #[tokio::test]
    async fn responses_phase_keeps_anonymous_message_boundaries() {
        let (assistant, _) = completion_from_events(&[
            ("response.output_item.done", r#"{"item":{"type":"message","phase":"commentary","content":[{"type":"output_text","text":"A"}]}}"#),
            ("response.output_item.done", r#"{"item":{"type":"message","phase":"final_answer","content":[{"type":"output_text","text":"B"}]}}"#),
            ("response.completed", r#"{"response":{"output":[{"type":"message","content":[{"type":"output_text","text":"A"}]},{"type":"message","content":[{"type":"output_text","text":"B"}]}]}}"#),
        ]).await;
        let input = to_wire_input(&[assistant], false);
        assert_eq!(
            input,
            [
                json!({"role":"assistant","content":"A","phase":"commentary"}),
                json!({"role":"assistant","content":"B","phase":"final_answer"}),
            ]
        );
    }

    #[tokio::test]
    async fn responses_phase_is_never_inferred_or_copied_to_another_message() {
        let (assistant, _) = completion_from_events(&[(
            "response.completed",
            r#"{"response":{"output":[{"type":"message","phase":"commentary","content":[{"type":"output_text","text":"A"}]},{"type":"message","phase":"bogus","content":[{"type":"output_text","text":"B"}]},{"type":"message","content":[{"type":"output_text","text":"C"}]}]}}"#,
        )]).await;
        assert!(!assistant.is_openai_commentary());
        let input = to_wire_input(&[assistant], false);
        assert_eq!(input[0]["phase"], "commentary");
        for index in [1, 2] {
            assert!(input[index].get("phase").is_none());
        }
    }

    #[tokio::test]
    async fn completed_calls_without_item_ids_keep_distinct_names_and_arguments() {
        let (message, _) = completion_from_events(&[(
            "response.completed",
            r#"{"response":{"output":[{"type":"function_call","call_id":"z","name":"write_file","arguments":{"path":"a"}},{"type":"function_call","call_id":"a","name":"read_file","arguments":{"path":"b"}}]}}"#,
        )]).await;
        assert_eq!(
            message.tool_uses(),
            vec![
                ("z".into(), "write_file".into(), json!({"path":"a"})),
                ("a".into(), "read_file".into(), json!({"path":"b"})),
            ]
        );
    }

    #[tokio::test]
    async fn responses_use_output_indices_not_item_ids_or_arrival_order() {
        let (message, _) = completion_from_events(&[
            ("response.output_item.added", r#"{"output_index":2,"item":{"type":"function_call","id":"fc_a","call_id":"second","name":"read_file"}}"#),
            ("response.output_item.added", r#"{"output_index":1,"item":{"type":"function_call","id":"fc_z","call_id":"first","name":"write_file"}}"#),
            ("response.function_call_arguments.done", r#"{"output_index":1,"arguments":{"path":"a"}}"#),
            ("response.function_call_arguments.done", r#"{"output_index":2,"arguments":{"path":"b"}}"#),
            ("response.completed", r#"{"response":{}}"#),
        ]).await;
        assert_eq!(
            message.tool_uses(),
            vec![
                ("first".into(), "write_file".into(), json!({"path":"a"})),
                ("second".into(), "read_file".into(), json!({"path":"b"})),
            ]
        );
    }

    #[tokio::test]
    async fn responses_keep_final_output_order_without_repeating_streamed_calls() {
        let (message, _) = completion_from_events(&[
            ("response.output_item.added", r#"{"item":{"type":"function_call","id":"fc_a","call_id":"second","name":"read_file"}}"#),
            ("response.completed", r#"{"response":{"output":[{"type":"function_call","id":"fc_z","call_id":"first","name":"write_file","arguments":{"path":"a"}},{"type":"function_call","id":"fc_changed","call_id":"second","name":"read_file","arguments":{"path":"b"}}]}}"#),
        ]).await;
        assert_eq!(
            message.tool_uses(),
            vec![
                ("first".into(), "write_file".into(), json!({"path":"a"})),
                ("second".into(), "read_file".into(), json!({"path":"b"})),
            ]
        );
    }

    #[tokio::test]
    async fn incomplete_responses_preserve_content_filter_reason() {
        let (_, reason) = completion_from_events(&[(
            "response.incomplete",
            r#"{"response":{"incomplete_details":{"reason":"content_filter"}}}"#,
        )])
        .await;
        assert_eq!(reason, "content_filter");
    }

    async fn completion_from_events(
        events: &'static [(&'static str, &'static str)],
    ) -> (LlmMessage, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(&mut socket, events).await;
        });
        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "compatible-model".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(None, vec![], vec![], 8192, ChatOptions::default())
            .await
            .unwrap();
        let result = loop {
            if let StreamChunk::Completed {
                assistant,
                stop_reason,
                ..
            } = stream.next().await.unwrap().unwrap()
            {
                break (assistant, stop_reason);
            }
        };
        server.await.unwrap();
        result
    }

    #[tokio::test]
    async fn function_call_arguments_done_recovers_after_partial_deltas() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(
                &mut socket,
                &[
                    ("response.output_item.added", r#"{"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_9","name":"read_file"}}"#),
                    ("response.function_call_arguments.delta", r#"{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"path\":"}"#),
                    ("response.function_call_arguments.done", r#"{"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\"path\":\"a.txt\"}"}"#),
                    ("response.completed", r#"{"type":"response.completed","response":{"status":"completed","usage":{}}}"#),
                ],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "compatible-model".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected completion");
        };
        let ContentBlock::ToolUse {
            input, input_error, ..
        } = &assistant.content[0]
        else {
            panic!("expected tool use block");
        };
        assert_eq!(input, &json!({ "path": "a.txt" }));
        assert!(input_error.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn terminal_arguments_match_call_id_when_item_id_is_missing() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(
                &mut socket,
                &[
                    ("response.output_item.added", r#"{"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_9","name":"read_file"}}"#),
                    ("response.function_call_arguments.delta", r#"{"type":"response.function_call_arguments.delta","call_id":"call_9","delta":"{\"path\":"}"#),
                    ("response.function_call_arguments.done", r#"{"type":"response.function_call_arguments.done","call_id":"call_9","arguments":"{\"path\":\"a.txt\"}"}"#),
                    ("response.completed", r#"{"type":"response.completed","response":{"status":"completed","usage":{}}}"#),
                ],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "compatible-model".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected completion");
        };
        assert_eq!(
            assistant.content.len(),
            1,
            "must not duplicate the tool call"
        );
        let ContentBlock::ToolUse {
            input, input_error, ..
        } = &assistant.content[0]
        else {
            panic!("expected tool use block");
        };
        assert_eq!(input, &json!({ "path": "a.txt" }));
        assert!(input_error.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn output_item_done_full_arguments_override_partial_deltas() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(
                &mut socket,
                &[
                    ("response.output_item.added", r#"{"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_9","name":"read_file"}}"#),
                    ("response.function_call_arguments.delta", r#"{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"path\":"}"#),
                    ("response.output_item.done", r#"{"type":"response.output_item.done","item":{"id":"fc_1","type":"function_call","call_id":"call_9","name":"read_file","arguments":"{\"path\":\"a.txt\"}"}}"#),
                    ("response.completed", r#"{"type":"response.completed","response":{"status":"completed","usage":{}}}"#),
                ],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "compatible-model".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected completion");
        };
        let ContentBlock::ToolUse {
            input, input_error, ..
        } = &assistant.content[0]
        else {
            panic!("expected tool use block");
        };
        assert_eq!(input, &json!({ "path": "a.txt" }));
        assert!(input_error.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn response_completed_output_recovers_text_and_tool_calls() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(
                &mut socket,
                &[(
                    "response.completed",
                    r#"{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":6},"output":[{"type":"message","id":"msg_1","content":[{"type":"output_text","text":"Hello"}]},{"type":"function_call","id":"fc_1","call_id":"call_9","name":"read_file","arguments":"{\"path\":\"a.txt\"}"}]}}"#,
                )],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "compatible-model".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let StreamChunk::Completed {
            assistant, usage, ..
        } = stream.next().await.unwrap().unwrap()
        else {
            panic!("expected completion");
        };
        assert!(matches!(
            &assistant.content[0],
            ContentBlock::Text { text } if text == "Hello"
        ));
        let ContentBlock::ToolUse {
            id,
            name,
            input,
            input_error,
            ..
        } = &assistant.content[1]
        else {
            panic!("expected tool use block");
        };
        assert_eq!(id, "call_9");
        assert_eq!(name, "read_file");
        assert_eq!(input, &json!({ "path": "a.txt" }));
        assert!(input_error.is_none());
        assert_eq!(usage.output_tokens, 6);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn eof_without_terminal_event_finishes_partial_content() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(
                &mut socket,
                &[(
                    "response.output_text.delta",
                    r#"{"type":"response.output_text.delta","delta":"partial"}"#,
                )],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-4.1".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        assert!(matches!(
            stream.next().await.unwrap().unwrap(),
            StreamChunk::TextDelta(text) if text == "partial"
        ));
        let StreamChunk::Completed { assistant, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected completion");
        };
        assert!(matches!(
            &assistant.content[0],
            ContentBlock::Text { text } if text == "partial"
        ));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn generic_invalid_parameter_downgrades_optional_responses_fields() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for attempt in 0..4 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (_, body) = read_http_request(&mut socket).await;
                let payload: Value = serde_json::from_str(&body).unwrap();
                match attempt {
                    0 => assert!(payload.get("temperature").is_some()),
                    1 => {
                        assert!(payload.get("temperature").is_none());
                        assert!(payload.get("reasoning").is_some());
                    }
                    2 => {
                        assert!(payload.get("temperature").is_none());
                        assert!(payload.get("reasoning").is_none());
                        assert!(payload.get("tool_choice").is_some());
                    }
                    3 => {
                        assert!(payload.get("temperature").is_none());
                        assert!(payload.get("reasoning").is_none());
                        assert!(payload.get("tool_choice").is_none());
                    }
                    _ => unreachable!(),
                }
                if attempt < 3 {
                    let error = r#"{"error":{"code":"InvalidParameter","message":"A parameter specified in the request is not valid","param":"","type":"BadRequest"}}"#;
                    socket
                        .write_all(
                            format!(
                                "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{error}",
                                error.len()
                            )
                            .as_bytes(),
                        )
                        .await
                        .unwrap();
                } else {
                    write_sse(
                        &mut socket,
                        &[
                            (
                                "response.output_text.delta",
                                r#"{"type":"response.output_text.delta","delta":"ok"}"#,
                            ),
                            (
                                "response.completed",
                                r#"{"type":"response.completed","response":{"usage":{}}}"#,
                            ),
                        ],
                    )
                    .await;
                }
            }
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "compatible-model".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut options = ChatOptions::default();
        options.enable_thinking = true;
        options.reasoning_effort = Some("medium".into());
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![LlmTool {
                    name: "tool".into(),
                    description: "test".into(),
                    input_schema: json!({"type":"object"}),
                }],
                8192,
                options,
            )
            .await
            .unwrap();
        let mut text = String::new();
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::TextDelta(delta) = chunk.unwrap() {
                text.push_str(&delta);
            }
        }
        assert_eq!(text, "ok");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn unsupported_endpoint_returns_actionable_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            let body = r#"{"error":{"message":"Not found: no route for /v1/responses"}}"#;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-4.1".into(),
            Some(format!("http://{address}/v1")),
        );
        let error = match provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
        {
            Err(error) => error.to_string(),
            Ok(_) => panic!("expected the unsupported endpoint to fail the request"),
        };
        server.await.unwrap();
        assert!(error.contains("404"));
        assert!(error.contains("Chat Completions"));
    }

    #[tokio::test]
    async fn stream_error_event_fails_the_stream() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            write_sse(
                &mut socket,
                &[(
                    "error",
                    r#"{"type":"error","code":"server_error","message":"boom"}"#,
                )],
            )
            .await;
        });

        let provider = OpenAIResponsesProvider::new(
            "test-key".into(),
            "gpt-4.1".into(),
            Some(format!("http://{address}/v1")),
        );
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                vec![],
                8192,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let error = stream.next().await.unwrap().unwrap_err().to_string();
        assert!(error.contains("boom"));
        server.await.unwrap();
    }
}
