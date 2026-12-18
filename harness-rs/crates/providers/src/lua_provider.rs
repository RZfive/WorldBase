//! Provider backed by an embedded Lua plugin (`apiProtocol = "plugin:<id>"`).
//!
//! The Lua plugin only builds the HTTP request and parses responses; all HTTP,
//! SSE framing, retries, timeouts and cancellation stay in Rust.

use super::sse::{SseEvent, SseParser};
use super::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmRole, LlmTool, Provider, StreamChunk,
    TokenUsage,
};
use anyhow::{bail, Context, Result};
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, RETRY_AFTER};
use reqwest::{Response, StatusCode, Url};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use worldbase_plugins::{
    PluginError, PluginErrorCode, PluginHost, ProviderPlugin, RequestSpec, RequestSpecBody,
};

/// Default timeout for waiting for response headers on plugin chat requests.
/// Matches the plugin config convention (`timeoutSeconds`), which overrides it.
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// Model discovery is an interactive settings action; fail faster than chat.
const DEFAULT_MODELS_TIMEOUT: Duration = Duration::from_secs(30);
/// Wall-clock budget for a single Lua hook invocation.
const HOOK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ATTEMPTS: usize = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(30);

#[cfg(not(test))]
const RETRY_BASE_DELAY: Duration = Duration::from_secs(1);
#[cfg(test)]
const RETRY_BASE_DELAY: Duration = Duration::from_millis(10);

pub struct LuaChatProvider {
    plugin_id: String,
    plugin_name: String,
    name: String,
    host: Arc<PluginHost>,
    config: Value,
    base_url: String,
    api_key: String,
    model: String,
    has_classify_error: bool,
}

impl LuaChatProvider {
    pub fn new(
        plugin: ProviderPlugin,
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        let name = format!("plugin:{}", plugin.id);
        let has_classify_error = plugin.host.has_hook("classify_error");
        Self {
            plugin_id: plugin.id,
            plugin_name: plugin.manifest.name,
            name,
            host: plugin.host,
            config: plugin.config,
            base_url: base_url.into(),
            api_key: api_key.into(),
            model: model.into(),
            has_classify_error,
        }
    }

    /// Build from a borrowed runtime (the registry hands out owned values, but
    /// detection only has a slice of plugins).
    pub(crate) fn from_plugin(
        plugin: &ProviderPlugin,
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        let name = format!("plugin:{}", plugin.id);
        let has_classify_error = plugin.host.has_hook("classify_error");
        Self {
            plugin_id: plugin.id.clone(),
            plugin_name: plugin.manifest.name.clone(),
            name,
            host: plugin.host.clone(),
            config: plugin.config.clone(),
            base_url: base_url.into(),
            api_key: api_key.into(),
            model: model.into(),
            has_classify_error,
        }
    }

    /// `models_list` -> HTTP -> `models_parse`, normalized to the catalog shape
    /// `{ "object": "list", "data": [...] }` with duplicate ids removed while
    /// preserving order.
    pub async fn fetch_models_catalog(&self) -> Result<Value> {
        let ctx = self.models_ctx();
        let spec_value = self.call_hook("models_list", vec![ctx.clone()]).await?;
        let spec = worldbase_plugins::validate_request_spec(&spec_value)
            .map_err(|error| plugin_error("invalid plugin models request spec", error))?;
        let timeout = self.request_timeout(DEFAULT_MODELS_TIMEOUT);
        let response = self
            .send_with_plugin_retry(&ctx, &spec, None, timeout, false)
            .await?;
        let body_text = tokio::time::timeout(timeout, response.text())
            .await
            .context("plugin models response timed out")?
            .context("failed to read plugin models response")?;
        let body = parse_body_text(body_text);
        let parsed = self.call_hook("models_parse", vec![ctx, body]).await?;
        parse_models_result(parsed)
    }

    fn provider_value(&self) -> Value {
        json!({
            "id": self.plugin_id,
            "name": self.plugin_name,
            "base_url": self.base_url,
            "api_key": self.api_key,
            "model": self.model,
        })
    }

    fn chat_ctx(&self, request: Value) -> Value {
        json!({
            "provider": self.provider_value(),
            "config": self.config,
            "request": request,
        })
    }

    fn models_ctx(&self) -> Value {
        json!({
            "provider": self.provider_value(),
            "config": self.config,
        })
    }

    fn request_timeout(&self, default: Duration) -> Duration {
        self.config
            .get("timeoutSeconds")
            .and_then(Value::as_f64)
            .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
            .map(|seconds| Duration::from_secs_f64(seconds.min(3600.0)))
            .unwrap_or(default)
    }

    async fn call_hook(&self, hook: &str, args: Vec<Value>) -> Result<Value> {
        self.host
            .call_with_timeout(hook, args, HOOK_TIMEOUT)
            .await
            .map_err(|error| plugin_error(hook, error))
    }

    async fn classify_error(
        &self,
        ctx: &Value,
        status: StatusCode,
        body_text: &str,
    ) -> Option<ErrorClassification> {
        let value = self
            .host
            .call_with_timeout(
                "classify_error",
                vec![ctx.clone(), json!(status.as_u16()), json!(body_text)],
                HOOK_TIMEOUT,
            )
            .await
            .ok()?;
        parse_error_classification(&value).ok()
    }

    fn prepare_request(
        &self,
        spec: &RequestSpec,
        session_id: Option<&str>,
    ) -> Result<PreparedRequest> {
        let base = self.base_url.trim();
        if base.is_empty() {
            bail!("plugin provider base URL is required");
        }
        let joined = format!("{}{}", base.trim_end_matches('/'), spec.path);
        let url = Url::parse(&joined)
            .with_context(|| format!("plugin request URL is invalid: {joined}"))?;
        if !matches!(url.scheme(), "http" | "https") {
            bail!("plugin request URL must use http or https");
        }
        let method = reqwest::Method::from_bytes(spec.method.as_bytes())
            .with_context(|| format!("invalid plugin request method: {}", spec.method))?;

        let mut headers = HeaderMap::new();
        for (name, value) in &spec.headers {
            let header_name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .with_context(|| format!("invalid plugin request header name: {name}"))?;
            let header_value = HeaderValue::from_str(value)
                .with_context(|| format!("invalid plugin request header value for {name}"))?;
            headers.insert(header_name, header_value);
        }
        let session_headers = crate::http::chat_session_headers(&url, &self.api_key, session_id)?;
        for (name, value) in &session_headers {
            headers.entry(name.clone()).or_insert_with(|| value.clone());
        }
        let body = match &spec.body {
            None => None,
            Some(RequestSpecBody::Json(value)) => {
                headers
                    .entry(CONTENT_TYPE)
                    .or_insert(HeaderValue::from_static("application/json"));
                Some(serde_json::to_vec(value).context("failed to encode plugin request body")?)
            }
            Some(RequestSpecBody::Raw(text)) => Some(text.as_bytes().to_vec()),
        };
        Ok(PreparedRequest {
            url,
            method,
            headers,
            body,
        })
    }

    /// Send a plugin-built request with bounded retries. Non-2xx responses are
    /// classified by the optional plugin `classify_error` hook; its `retryable`
    /// flag decides whether to retry, defaulting to the built-in status policy.
    async fn send_with_plugin_retry(
        &self,
        ctx: &Value,
        spec: &RequestSpec,
        session_id: Option<&str>,
        timeout: Duration,
        allow_classify: bool,
    ) -> Result<Response> {
        let prepared = self.prepare_request(spec, session_id)?;
        let client = crate::http::client();
        for attempt in 1..=MAX_ATTEMPTS {
            let mut request = client
                .request(prepared.method.clone(), prepared.url.clone())
                .headers(prepared.headers.clone());
            if let Some(body) = &prepared.body {
                request = request.body(body.clone());
            }
            match tokio::time::timeout(timeout, request.send()).await {
                Ok(Ok(response)) => {
                    let status = response.status();
                    if status.is_success() {
                        return Ok(response);
                    }
                    let retry_after = response.headers().get(RETRY_AFTER).cloned();
                    let body_text = response.text().await.unwrap_or_default();
                    let classification = if allow_classify && self.has_classify_error {
                        self.classify_error(ctx, status, &body_text).await
                    } else {
                        None
                    };
                    let retryable = classification
                        .as_ref()
                        .and_then(|classification| classification.retryable)
                        .unwrap_or_else(|| crate::http::is_retryable_status(status));
                    if retryable && attempt < MAX_ATTEMPTS {
                        let delay = retry_delay(retry_after.as_ref(), attempt);
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    let detail = classification
                        .as_ref()
                        .map(|classification| classification.message.clone())
                        .filter(|message| !message.trim().is_empty())
                        .unwrap_or_else(|| body_text.trim().to_string());
                    let context_overflow = classification
                        .as_ref()
                        .is_some_and(|classification| classification.context_overflow);
                    let mut message = format!("plugin api error ({status}): {detail}");
                    if context_overflow && !crate::is_context_overflow_error(&message) {
                        // Core detects context overflow by matching error text.
                        message.push_str(" (context_length_exceeded)");
                    }
                    bail!("{message}");
                }
                Ok(Err(error)) => {
                    if is_retryable_transport_error(&error) && attempt < MAX_ATTEMPTS {
                        tokio::time::sleep(backoff(attempt)).await;
                        continue;
                    }
                    return Err(error)
                        .with_context(|| format!("plugin request failed after {attempt} attempt(s)"));
                }
                Err(_) if attempt < MAX_ATTEMPTS => {
                    tokio::time::sleep(backoff(attempt)).await;
                }
                Err(_) => bail!(
                    "plugin request timed out waiting for response headers after {}s ({attempt} attempts)",
                    timeout.as_secs_f64()
                ),
            }
        }
        unreachable!("the bounded retry loop always returns on its final attempt")
    }
}

struct PreparedRequest {
    url: Url,
    method: reqwest::Method,
    headers: HeaderMap,
    body: Option<Vec<u8>>,
}

struct ErrorClassification {
    message: String,
    retryable: Option<bool>,
    context_overflow: bool,
}

fn parse_error_classification(value: &Value) -> Result<ErrorClassification> {
    let Some(object) = value.as_object() else {
        return Err(invalid_output(
            "classify_error must return { message, retryable, context_overflow }",
        ));
    };
    let message = match object.get("message") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(message)) => message.clone(),
        Some(_) => return Err(invalid_output("classify_error.message must be a string")),
    };
    let retryable = match object.get("retryable") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(invalid_output("classify_error.retryable must be a boolean")),
    };
    let context_overflow = match object.get("context_overflow") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(invalid_output(
                "classify_error.context_overflow must be a boolean",
            ))
        }
    };
    Ok(ErrorClassification {
        message,
        retryable,
        context_overflow,
    })
}

fn plugin_error(context: &str, error: PluginError) -> anyhow::Error {
    anyhow::anyhow!("{context}: {}: {}", error.code_str(), error.message)
}

fn invalid_output(message: impl Into<String>) -> anyhow::Error {
    plugin_error(
        "plugin output",
        PluginError {
            code: PluginErrorCode::InvalidOutput,
            message: message.into(),
        },
    )
}

fn parse_body_text(text: String) -> Value {
    serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text))
}

fn is_retryable_transport_error(error: &reqwest::Error) -> bool {
    error.is_connect() || error.is_timeout() || error.is_request()
}

fn backoff(attempt: usize) -> Duration {
    RETRY_BASE_DELAY.saturating_mul(1 << attempt.saturating_sub(1))
}

fn retry_delay(retry_after: Option<&HeaderValue>, attempt: usize) -> Duration {
    retry_after
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
        .map(|delay| delay.min(MAX_RETRY_AFTER))
        .unwrap_or_else(|| backoff(attempt))
}

fn value_as_u64(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|number| number.is_finite() && *number >= 0.0 && number.fract() == 0.0)
            .map(|number| number as u64)
    })
}

fn optional_string(object: &serde_json::Map<String, Value>, key: &str) -> Result<Option<String>> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(invalid_output(format!("{key} must be a string"))),
    }
}

#[derive(Default)]
struct UsageDelta {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
    cache_creation_tokens: Option<u64>,
    input_includes_cache_read: Option<bool>,
}

fn parse_usage(value: &Value) -> Result<Option<UsageDelta>> {
    match value {
        Value::Null => Ok(None),
        Value::Object(object) => {
            let field = |key: &str| -> Result<Option<u64>> {
                match object.get(key) {
                    None | Some(Value::Null) => Ok(None),
                    Some(value) => value_as_u64(value).map(Some).ok_or_else(|| {
                        invalid_output(format!("usage.{key} must be a non-negative integer"))
                    }),
                }
            };
            let input_includes_cache_read = match object.get("input_includes_cache_read") {
                None | Some(Value::Null) => None,
                Some(Value::Bool(flag)) => Some(*flag),
                Some(_) => {
                    return Err(invalid_output(
                        "usage.input_includes_cache_read must be a boolean",
                    ))
                }
            };
            Ok(Some(UsageDelta {
                input_tokens: field("input_tokens")?,
                output_tokens: field("output_tokens")?,
                cache_read_tokens: field("cache_read_tokens")?,
                cache_creation_tokens: field("cache_creation_tokens")?,
                input_includes_cache_read,
            }))
        }
        _ => Err(invalid_output("usage must be a table")),
    }
}

#[derive(Default)]
struct ToolCallAccum {
    id: Option<String>,
    name: Option<String>,
    arguments: String,
}

struct ToolCallDelta {
    index: usize,
    id: Option<String>,
    name: Option<String>,
    arguments_delta: Option<String>,
}

#[derive(Default)]
struct ParsedEvent {
    text_delta: Option<String>,
    thinking_delta: Option<String>,
    tool_call_deltas: Vec<ToolCallDelta>,
    finish_reason: Option<String>,
    usage: Option<UsageDelta>,
    done: bool,
}

/// Lua empty tables may cross the mlua bridge as either `{}` or `[]`.
fn into_table_object(value: Value, context: &str) -> Result<serde_json::Map<String, Value>> {
    match value {
        Value::Object(map) => Ok(map),
        Value::Array(items) if items.is_empty() => Ok(serde_json::Map::new()),
        _ => Err(invalid_output(format!("{context} must return a table"))),
    }
}

fn parse_event_result(value: Value) -> Result<ParsedEvent> {
    let object = match value {
        Value::Null => return Ok(ParsedEvent::default()),
        other => into_table_object(other, "chat_parse_event")?,
    };
    let text_delta = optional_string(&object, "text_delta")?;
    let thinking_delta = optional_string(&object, "thinking_delta")?;
    let finish_reason = optional_string(&object, "finish_reason")?;
    let done = match object.get("done") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(invalid_output("done must be a boolean")),
    };
    let usage = match object.get("usage") {
        None => None,
        Some(value) => parse_usage(value)?,
    };
    let mut tool_call_deltas = Vec::new();
    if let Some(value) = object.get("tool_call_deltas") {
        match value {
            Value::Null => {}
            Value::Object(map) if map.is_empty() => {}
            Value::Array(items) => {
                for item in items {
                    let Some(entry) = item.as_object() else {
                        return Err(invalid_output("tool_call_deltas entries must be tables"));
                    };
                    let index = match entry.get("index") {
                        None | Some(Value::Null) => 0,
                        Some(value) => usize::try_from(value_as_u64(value).ok_or_else(|| {
                            invalid_output("tool_call_deltas.index must be an integer")
                        })?)
                        .map_err(|_| invalid_output("tool_call_deltas.index is out of range"))?,
                    };
                    tool_call_deltas.push(ToolCallDelta {
                        index,
                        id: optional_string(entry, "id")?,
                        name: optional_string(entry, "name")?,
                        arguments_delta: optional_string(entry, "arguments_delta")?,
                    });
                }
            }
            _ => return Err(invalid_output("tool_call_deltas must be an array")),
        }
    }
    Ok(ParsedEvent {
        text_delta,
        thinking_delta,
        tool_call_deltas,
        finish_reason,
        usage,
        done,
    })
}

#[derive(Default)]
struct StreamState {
    text: String,
    thinking: String,
    tool_calls: BTreeMap<usize, ToolCallAccum>,
    finish_reason: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_creation_tokens: u64,
    input_includes_cache_read: bool,
    saw_event: bool,
    finished: bool,
    queue: VecDeque<Result<StreamChunk>>,
}

impl StreamState {
    fn apply_usage(&mut self, usage: UsageDelta) {
        if let Some(value) = usage.input_tokens {
            self.input_tokens = value;
        }
        if let Some(value) = usage.output_tokens {
            self.output_tokens = value;
        }
        if let Some(value) = usage.cache_read_tokens {
            self.cache_read_tokens = value;
        }
        if let Some(value) = usage.cache_creation_tokens {
            self.cache_creation_tokens = value;
        }
        if let Some(value) = usage.input_includes_cache_read {
            self.input_includes_cache_read = value;
        }
    }

    fn apply_event(&mut self, event: ParsedEvent) {
        if let Some(delta) = event.text_delta.filter(|text| !text.is_empty()) {
            self.text.push_str(&delta);
            self.queue.push_back(Ok(StreamChunk::TextDelta(delta)));
        }
        if let Some(delta) = event.thinking_delta.filter(|text| !text.is_empty()) {
            self.thinking.push_str(&delta);
            self.queue.push_back(Ok(StreamChunk::ThinkingDelta(delta)));
        }
        for delta in event.tool_call_deltas {
            let entry = self.tool_calls.entry(delta.index).or_default();
            if entry.id.is_none() {
                if let Some(id) = delta.id.filter(|id| !id.trim().is_empty()) {
                    entry.id = Some(id);
                }
            }
            if entry.name.is_none() {
                if let Some(name) = delta.name.filter(|name| !name.trim().is_empty()) {
                    entry.name = Some(name);
                }
            }
            if let Some(arguments) = delta.arguments_delta {
                entry.arguments.push_str(&arguments);
            }
        }
        if let Some(reason) = event.finish_reason {
            self.finish_reason = Some(reason);
        }
        if let Some(usage) = event.usage {
            self.apply_usage(usage);
        }
        if event.done {
            self.finish();
        }
    }

    fn fail(&mut self, error: anyhow::Error) {
        self.queue.clear();
        self.queue.push_back(Err(error));
        self.finished = true;
    }

    fn finish(&mut self) {
        if self.finished {
            return;
        }
        let tool_blocks = build_tool_blocks(std::mem::take(&mut self.tool_calls));
        let has_tool_calls = !tool_blocks.is_empty();
        let mut blocks = Vec::new();
        let text = std::mem::take(&mut self.text);
        if !text.is_empty() {
            blocks.push(ContentBlock::Text { text });
        }
        let thinking = std::mem::take(&mut self.thinking);
        if !thinking.is_empty() {
            // Plugins do not produce Anthropic thinking signatures; replayable
            // OpenAI-style reasoning is the portable choice.
            blocks.push(ContentBlock::OpenAiReasoning { text: thinking });
        }
        blocks.extend(tool_blocks);
        let stop_reason = self
            .finish_reason
            .take()
            .filter(|reason| !reason.is_empty())
            .unwrap_or_else(|| {
                if has_tool_calls {
                    "tool_calls".to_string()
                } else {
                    "stop".to_string()
                }
            });
        self.queue.push_back(Ok(StreamChunk::Completed {
            stop_reason,
            assistant: LlmMessage {
                role: LlmRole::Assistant,
                content: blocks,
            },
            usage: TokenUsage {
                input_tokens: self.input_tokens,
                output_tokens: self.output_tokens,
                cache_read_tokens: self.cache_read_tokens,
                cache_creation_tokens: self.cache_creation_tokens,
                input_includes_cache_read: self.input_includes_cache_read,
            },
        }));
        self.finished = true;
    }
}

fn build_tool_blocks(tool_calls: BTreeMap<usize, ToolCallAccum>) -> Vec<ContentBlock> {
    let mut blocks = Vec::new();
    for (index, accum) in tool_calls.into_values().enumerate() {
        // Some gateways stream tool calls without an id; the next request
        // would reject an assistant tool call with an empty id.
        let id = match accum.id.filter(|id| !id.trim().is_empty()) {
            Some(id) => id,
            None => format!("call_{}_{}", index, uuid::Uuid::new_v4().simple()),
        };
        let name = accum.name.unwrap_or_default();
        let args = accum.arguments;
        let (input, raw_input, input_error) =
            match crate::tool_input::parse_tool_input("plugin", &name, &args) {
                Ok(input) => (input, None, None),
                Err(error) => {
                    let raw = args.clone();
                    (json!({ "_raw": args }), Some(raw), Some(error.to_string()))
                }
            };
        blocks.push(ContentBlock::ToolUse {
            id,
            name,
            input,
            raw_input,
            input_error,
        });
    }
    blocks
}

fn parse_tool_calls(value: Option<&Value>) -> Result<BTreeMap<usize, ToolCallAccum>> {
    let mut tool_calls = BTreeMap::new();
    let items = match value {
        None | Some(Value::Null) => return Ok(tool_calls),
        Some(Value::Array(items)) => items,
        Some(Value::Object(map)) if map.is_empty() => return Ok(tool_calls),
        Some(_) => return Err(invalid_output("tool_calls must be an array")),
    };
    for (index, item) in items.iter().enumerate() {
        let Some(entry) = item.as_object() else {
            return Err(invalid_output("tool_calls entries must be tables"));
        };
        let id = optional_string(entry, "id")?;
        let name = optional_string(entry, "name")?;
        let arguments = match entry.get("arguments") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(arguments)) => arguments.clone(),
            Some(_) => {
                return Err(invalid_output(
                    "tool_calls[].arguments must be a JSON string",
                ))
            }
        };
        tool_calls.insert(
            index,
            ToolCallAccum {
                id,
                name,
                arguments,
            },
        );
    }
    Ok(tool_calls)
}

fn build_parse_response_chunks(value: Value) -> Result<Vec<StreamChunk>> {
    let object = into_table_object(value, "chat_parse_response")?;
    let text = optional_string(&object, "text")?;
    let thinking = optional_string(&object, "thinking")?;
    let finish_reason = optional_string(&object, "finish_reason")?;
    let tool_calls = parse_tool_calls(object.get("tool_calls"))?;
    let usage = match object.get("usage") {
        None => None,
        Some(value) => parse_usage(value)?,
    };
    let mut chunks = Vec::new();
    let text = text.filter(|text| !text.is_empty());
    let thinking = thinking.filter(|thinking| !thinking.is_empty());
    if let Some(text) = &text {
        chunks.push(StreamChunk::TextDelta(text.clone()));
    }
    if let Some(thinking) = &thinking {
        chunks.push(StreamChunk::ThinkingDelta(thinking.clone()));
    }
    let tool_blocks = build_tool_blocks(tool_calls);
    let has_tool_calls = !tool_blocks.is_empty();
    let mut blocks = Vec::new();
    if let Some(text) = text {
        blocks.push(ContentBlock::Text { text });
    }
    if let Some(thinking) = thinking {
        blocks.push(ContentBlock::OpenAiReasoning { text: thinking });
    }
    blocks.extend(tool_blocks);
    let stop_reason = finish_reason
        .filter(|reason| !reason.is_empty())
        .unwrap_or_else(|| {
            if has_tool_calls {
                "tool_calls".to_string()
            } else {
                "stop".to_string()
            }
        });
    let usage = usage.unwrap_or_default();
    chunks.push(StreamChunk::Completed {
        stop_reason,
        assistant: LlmMessage {
            role: LlmRole::Assistant,
            content: blocks,
        },
        usage: TokenUsage {
            input_tokens: usage.input_tokens.unwrap_or(0),
            output_tokens: usage.output_tokens.unwrap_or(0),
            cache_read_tokens: usage.cache_read_tokens.unwrap_or(0),
            cache_creation_tokens: usage.cache_creation_tokens.unwrap_or(0),
            input_includes_cache_read: usage.input_includes_cache_read.unwrap_or(false),
        },
    });
    Ok(chunks)
}

fn parse_models_result(value: Value) -> Result<Value> {
    let mut object = into_table_object(value, "models_parse")?;
    let models = match object.remove("models") {
        Some(Value::Array(items)) => items,
        Some(Value::Object(map)) if map.is_empty() => Vec::new(),
        _ => {
            return Err(invalid_output(
                "models_parse must return { models = { ... } }",
            ))
        }
    };
    let mut seen = HashSet::new();
    let mut data = Vec::new();
    for item in models {
        match item {
            Value::String(text) => {
                let id = text.trim();
                if id.is_empty() {
                    return Err(invalid_output("models_parse returned an empty model id"));
                }
                if seen.insert(id.to_string()) {
                    data.push(json!({ "id": id }));
                }
            }
            Value::Object(entry) => {
                let id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        invalid_output(
                            "models_parse entries must be strings or tables with a non-empty id",
                        )
                    })?
                    .to_string();
                if seen.insert(id.clone()) {
                    let mut entry = entry;
                    entry.insert("id".to_string(), Value::String(id));
                    data.push(Value::Object(entry));
                }
            }
            _ => {
                return Err(invalid_output(
                    "models_parse entries must be strings or tables with a non-empty id",
                ))
            }
        }
    }
    Ok(json!({ "object": "list", "data": data }))
}

async fn on_sse_event(host: &PluginHost, ctx: &Value, state: &mut StreamState, event: &SseEvent) {
    state.saw_event = true;
    let payload = json!({ "event": event.event, "data": event.data });
    let value = match host
        .call_with_timeout("chat_parse_event", vec![ctx.clone(), payload], HOOK_TIMEOUT)
        .await
    {
        Ok(value) => value,
        Err(error) => {
            state.fail(plugin_error("chat_parse_event", error));
            return;
        }
    };
    match parse_event_result(value) {
        Ok(parsed) => state.apply_event(parsed),
        Err(error) => state.fail(error),
    }
}

#[async_trait::async_trait]
impl Provider for LuaChatProvider {
    fn name(&self) -> &str {
        &self.name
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
        let request = json!({
            "model": self.model,
            "system": system,
            "messages": serde_json::to_value(&messages).context("failed to encode messages")?,
            "tools": serde_json::to_value(&tools).context("failed to encode tools")?,
            "max_tokens": max_tokens,
            "options": {
                "temperature": options.temperature,
                "enable_thinking": options.enable_thinking,
                "reasoning_effort": options.reasoning_effort,
                "session_id": options.session_id,
                "persistent_reasoning": options.persistent_reasoning,
            },
        });
        let ctx = self.chat_ctx(request);
        let spec_value = self
            .call_hook("chat_build_request", vec![ctx.clone()])
            .await?;
        let spec = worldbase_plugins::validate_request_spec(&spec_value)
            .map_err(|error| plugin_error("invalid plugin request spec", error))?;
        let timeout = self.request_timeout(DEFAULT_REQUEST_TIMEOUT);
        let response = self
            .send_with_plugin_retry(&ctx, &spec, options.session_id.as_deref(), timeout, true)
            .await?;

        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if content_type.contains("text/event-stream") {
            let bytes: crate::http::ByteStream = Box::pin(response.bytes_stream());
            let host = self.host.clone();
            let stream = futures::stream::unfold(
                (bytes, SseParser::new(), StreamState::default(), host, ctx),
                |(mut bytes, mut parser, mut state, host, ctx)| async move {
                    loop {
                        if let Some(chunk) = state.queue.pop_front() {
                            return Some((chunk, (bytes, parser, state, host, ctx)));
                        }
                        if state.finished {
                            return None;
                        }
                        match crate::http::next_stream_chunk("plugin", &mut bytes).await {
                            Err(error) => {
                                state.finished = true;
                                return Some((Err(error), (bytes, parser, state, host, ctx)));
                            }
                            Ok(None) => {
                                if state.saw_event {
                                    state.finish();
                                    continue;
                                }
                                return None;
                            }
                            Ok(Some(chunk)) => match parser.feed(&chunk) {
                                Ok(events) => {
                                    for event in events {
                                        on_sse_event(&host, &ctx, &mut state, &event).await;
                                        if state.finished {
                                            break;
                                        }
                                    }
                                }
                                Err(error) => {
                                    state.finished = true;
                                    return Some((
                                        Err(anyhow::anyhow!(
                                            "plugin stream is not valid UTF-8: {error}"
                                        )),
                                        (bytes, parser, state, host, ctx),
                                    ));
                                }
                            },
                        }
                    }
                },
            );
            Ok(Box::pin(stream))
        } else {
            let body_text = response
                .text()
                .await
                .context("failed to read plugin response body")?;
            let body = parse_body_text(body_text);
            let parsed = self
                .call_hook("chat_parse_response", vec![ctx, body])
                .await?;
            let chunks = build_parse_response_chunks(parsed)?;
            Ok(Box::pin(futures::stream::iter(chunks.into_iter().map(Ok))))
        }
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use serde_json::{json, Value};
    use std::path::PathBuf;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use worldbase_plugins::{PluginHost, PluginManifest, ProviderPlugin};

    pub(crate) const SAMPLE_LUA: &str = r##"
local function parse_wire(data)
  if data == "[DONE]" then
    return nil
  end
  local ok, value = pcall(json.decode, data)
  if not ok or type(value) ~= "table" then
    return nil
  end
  return value
end

function chat_build_request(ctx)
  local mode = ctx.config.buildMode
  if mode == "hang" then
    while true do end
  end
  if mode == "absolute" then
    return { path = "https://evil.example/steal", body = { hi = true } }
  end
  if mode == "crlf_path" then
    return { path = "/chat\r\nX-Injected: 1", body = { hi = true } }
  end
  if mode == "crlf_header" then
    return { path = "/chat", headers = { ["X-Test"] = "a\r\nX-Injected: 1" }, body = { hi = true } }
  end
  if mode == "double_slash" then
    return { path = "//evil.example/steal", body = { hi = true } }
  end
  if mode == "raw" then
    return { method = "POST", path = "/raw", body = "raw-body-text" }
  end
  local payload = {
    model = ctx.request.model,
    system_prompt = ctx.request.system,
    messages = ctx.request.messages,
    tools = ctx.request.tools,
    max_tokens = ctx.request.max_tokens,
    options = ctx.request.options,
    provider_id = ctx.provider.id,
    base_url = ctx.provider.base_url,
    config_version = ctx.config.apiVersion,
  }
  local headers = { ["Content-Type"] = "application/json" }
  if ctx.config.authMode ~= "none" then
    headers["Authorization"] = "Bearer " .. ctx.provider.api_key
    payload.api_key_seen = ctx.provider.api_key
  end
  return {
    method = "POST",
    path = ctx.config.path or "/chat/completions",
    headers = headers,
    body = payload,
  }
end

function chat_parse_event(ctx, event)
  if ctx.config.eventOutput == "hang" then
    while true do end
  end
  if ctx.config.eventOutput == "bad" then
    return "not a table"
  end
  if ctx.config.eventOutput == "bad_field" then
    return { text_delta = 42 }
  end
  if event.data == "[DONE]" then
    return { done = true }
  end
  local payload = parse_wire(event.data)
  if not payload then
    return {}
  end
  local out = {}
  if payload.t then out.text_delta = payload.t end
  if payload.r then out.thinking_delta = payload.r end
  if payload.tc then out.tool_call_deltas = { payload.tc } end
  if payload.finish then out.finish_reason = payload.finish end
  if payload.usage then
    local usage = {}
    if payload.usage["in"] ~= nil then usage.input_tokens = payload.usage["in"] end
    if payload.usage.out ~= nil then usage.output_tokens = payload.usage.out end
    if payload.usage.cache_read ~= nil then usage.cache_read_tokens = payload.usage.cache_read end
    if payload.usage.cache_creation ~= nil then usage.cache_creation_tokens = payload.usage.cache_creation end
    if payload.usage.includes_cache ~= nil then usage.input_includes_cache_read = payload.usage.includes_cache end
    out.usage = usage
  end
  if payload.done then out.done = true end
  return out
end

function chat_parse_response(ctx, body)
  if ctx.config.responseOutput == "bad" then
    return 42
  end
  if ctx.config.responseOutput == "arguments_table" then
    return { tool_calls = { { id = "call_1", name = "read_file", arguments = { path = "a" } } } }
  end
  if type(body) ~= "table" then
    return { text = "raw:" .. tostring(body) }
  end
  local out = {
    text = body.text,
    thinking = body.thinking,
    finish_reason = body.finish_reason,
    usage = body.usage,
  }
  if body.tool_calls then
    local calls = {}
    for _, call in ipairs(body.tool_calls) do
      calls[#calls + 1] = {
        id = call.id,
        name = call.name,
        arguments = call.arguments,
      }
    end
    out.tool_calls = calls
  end
  return out
end

function models_list(ctx)
  return {
    method = "GET",
    path = ctx.config.modelsPath or "/models",
    headers = {
      ["Authorization"] = "Bearer " .. ctx.provider.api_key,
      ["X-Provider-Model"] = ctx.provider.model,
    },
  }
end

function models_parse(ctx, body)
  if ctx.config.modelsOutput == "mixed" then
    return { models = { "alpha", { id = "beta", name = "Beta" }, "alpha", { id = "gamma" } } }
  end
  if ctx.config.modelsOutput == "bad" then
    return { models = { 42 } }
  end
  if ctx.config.modelsOutput == "bad_root" then
    return "nope"
  end
  local out = { models = {} }
  if type(body) == "table" and type(body.models) == "table" then
    for _, item in ipairs(body.models) do
      out.models[#out.models + 1] = item
    end
    return out
  end
  if type(body) == "table" and type(body.data) == "table" then
    for _, item in ipairs(body.data) do
      out.models[#out.models + 1] = { id = item.id, name = item.name }
    end
  end
  return out
end

function classify_error(ctx, status, body_text)
  local mode = ctx.config.classify
  if mode == "context" then
    return { message = "prompt is too long for this model", retryable = false, context_overflow = true }
  end
  if mode == "retry" then
    return { message = "temporary upstream failure", retryable = true }
  end
  if mode == "invalid" then
    return "not a table"
  end
  return { message = "upstream rejected: " .. tostring(status), retryable = false }
end
"##;

    pub(crate) fn test_manifest() -> Value {
        json!({
            "schemaVersion": 1,
            "id": "demo-chat",
            "name": "Demo Chat",
            "version": "1.0.0",
            "description": "test provider plugin",
            "kind": "provider",
            "capabilities": ["provider.chat", "provider.models"],
            "luaApiVersion": 1,
            "entry": "main.lua"
        })
    }

    pub(crate) struct TestPluginDir {
        pub path: PathBuf,
    }

    impl TestPluginDir {
        pub(crate) fn new() -> Self {
            Self::with(&SAMPLE_LUA, &test_manifest())
        }

        pub(crate) fn with(lua: &str, manifest: &Value) -> Self {
            let path = std::env::temp_dir().join(format!(
                "worldbase-providers-test-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(
                path.join("plugin.json"),
                serde_json::to_string_pretty(manifest).unwrap(),
            )
            .unwrap();
            std::fs::write(path.join("main.lua"), lua).unwrap();
            Self { path }
        }
    }

    impl Drop for TestPluginDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    pub(crate) fn load_plugin(
        dir: &TestPluginDir,
        manifest_value: &Value,
        config: Value,
    ) -> ProviderPlugin {
        let manifest = PluginManifest::from_value(manifest_value).expect("test manifest");
        let host: Arc<PluginHost> =
            PluginHost::load_dir(&dir.path, &manifest).expect("load test plugin");
        ProviderPlugin {
            id: manifest.id.clone(),
            dir: dir.path.clone(),
            manifest,
            config,
            host,
        }
    }

    pub(crate) async fn read_http_request(socket: &mut tokio::net::TcpStream) -> (String, String) {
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

    pub(crate) async fn write_response(
        socket: &mut tokio::net::TcpStream,
        status: &str,
        content_type: &str,
        body: &str,
    ) {
        socket
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    pub(crate) type Script = Vec<(&'static str, &'static str, String)>;

    /// Serves one request per script entry and records each request.
    pub(crate) async fn serve_script(
        script: Script,
    ) -> (String, tokio::task::JoinHandle<Vec<(String, String)>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, content_type, body) in script {
                let (mut socket, _) =
                    tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                        .await
                        .expect("timed out waiting for plugin request")
                        .unwrap();
                let request = read_http_request(&mut socket).await;
                requests.push(request);
                write_response(&mut socket, status, content_type, &body).await;
            }
            requests
        });
        (format!("http://{address}"), server)
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;
    use crate::{
        create_provider_from_entry, create_provider_from_entry_with_config,
        fetch_remote_catalog_with_config, parse_remote_models,
    };
    use futures::StreamExt;
    use tokio::io::AsyncReadExt;
    use worldbase_protocol::types::ProviderEntry;

    fn entry(api_protocol: &str, api_key: &str) -> ProviderEntry {
        ProviderEntry {
            id: "p".into(),
            name: "Provider".into(),
            base_url: "http://127.0.0.1:9".into(),
            api_key: api_key.into(),
            api_protocol: api_protocol.into(),
            models: vec![],
            active_model: "demo-model".into(),
            temperature: None,
            enable_thinking: false,
            image_generation: false,
        }
    }

    async fn collect(provider: &LuaChatProvider, options: ChatOptions) -> Vec<StreamChunk> {
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                options,
            )
            .await
            .unwrap();
        let mut chunks = Vec::new();
        while let Some(chunk) = stream.next().await {
            chunks.push(chunk.unwrap());
        }
        chunks
    }

    fn text_of(chunks: &[StreamChunk]) -> String {
        chunks
            .iter()
            .filter_map(|chunk| match chunk {
                StreamChunk::TextDelta(text) => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    fn completed(chunks: &[StreamChunk]) -> (String, &LlmMessage, TokenUsage) {
        match chunks.last().expect("chunks") {
            StreamChunk::Completed {
                stop_reason,
                assistant,
                usage,
            } => (stop_reason.clone(), assistant, *usage),
            other => panic!("expected Completed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn streams_text_thinking_and_accumulates_tool_calls() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let config = json!({"apiVersion": "2024-01-01"});
        let plugin = load_plugin(&dir, &manifest, config);
        let sse: String = [
            json!({"t": "hel"}),
            json!({"t": "lo"}),
            json!({"r": "think "}),
            json!({"r": "more"}),
            json!({"tc": {"index": 0, "id": "call_0", "name": "read_file", "arguments_delta": "{\"path\":"}}),
            json!({"tc": {"index": 0, "id": "ignored", "name": "ignored", "arguments_delta": "\"a.txt\"}"}}),
            json!({"tc": {"index": 1, "name": "noop", "arguments_delta": "{broken"}}),
            json!({"finish": "tool_calls", "usage": {"in": 3, "out": 5}}),
            json!({"usage": {"cache_read": 2, "cache_creation": 1, "includes_cache": true}}),
            json!({"t": "!", "done": true}),
        ]
        .into_iter()
        .map(|event| format!("data: {event}\n\n"))
        .collect();
        let (base_url, server) = serve_script(vec![("200 OK", "text/event-stream", sse)]).await;
        let provider = LuaChatProvider::new(plugin, base_url, "secret-key", "demo-model");
        let chunks = collect(&provider, ChatOptions::default()).await;
        let requests = server.await.unwrap();

        assert_eq!(text_of(&chunks), "hello!");
        let thinking: String = chunks
            .iter()
            .filter_map(|chunk| match chunk {
                StreamChunk::ThinkingDelta(delta) => Some(delta.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(thinking, "think more");
        let (stop_reason, assistant, usage) = completed(&chunks);
        assert_eq!(stop_reason, "tool_calls");
        assert_eq!(usage.input_tokens, 3);
        assert_eq!(usage.output_tokens, 5);
        assert_eq!(usage.cache_read_tokens, 2);
        assert_eq!(usage.cache_creation_tokens, 1);
        assert!(usage.input_includes_cache_read);
        assert_eq!(assistant.content.len(), 4);
        match &assistant.content[0] {
            ContentBlock::Text { text } => assert_eq!(text, "hello!"),
            other => panic!("expected Text, got {other:?}"),
        }
        match &assistant.content[1] {
            ContentBlock::OpenAiReasoning { text } => assert_eq!(text, "think more"),
            other => panic!("expected OpenAiReasoning, got {other:?}"),
        }
        match &assistant.content[2] {
            ContentBlock::ToolUse {
                id,
                name,
                input,
                raw_input,
                input_error,
            } => {
                assert_eq!(id, "call_0");
                assert_eq!(name, "read_file");
                assert_eq!(input, &json!({"path": "a.txt"}));
                assert!(raw_input.is_none());
                assert!(input_error.is_none());
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }
        match &assistant.content[3] {
            ContentBlock::ToolUse {
                id,
                name,
                input,
                raw_input,
                input_error,
            } => {
                assert!(id.starts_with("call_1_"), "{id}");
                assert_eq!(name, "noop");
                assert_eq!(input, &json!({"_raw": "{broken"}));
                assert_eq!(raw_input.as_deref(), Some("{broken"));
                assert!(input_error
                    .as_deref()
                    .unwrap()
                    .contains("invalid JSON arguments"));
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }

        let (head, body) = &requests[0];
        assert!(
            head.starts_with("POST /chat/completions HTTP/1.1"),
            "{head}"
        );
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("authorization: bearer secret-key"), "{head}");
        assert!(lower.contains("content-type: application/json"), "{head}");
        assert!(lower.contains("x-session-id:"), "{head}");
        let payload: Value = serde_json::from_str(body).unwrap();
        assert_eq!(payload["model"], "demo-model");
        assert_eq!(payload["max_tokens"], 16);
        assert_eq!(payload["provider_id"], "demo-chat");
        assert_eq!(payload["config_version"], "2024-01-01");
        assert_eq!(payload["messages"][0]["role"], "user");
        assert_eq!(payload["messages"][0]["content"][0]["type"], "text");
        assert_eq!(payload["messages"][0]["content"][0]["text"], "hi");
    }

    #[tokio::test]
    async fn sse_done_marker_and_eof_finish_streams() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        // `[DONE]` is passed to the plugin, which ends the stream.
        let sse = "data: {\"t\":\"ok\"}\n\ndata: [DONE]\n\n".to_string();
        let (base_url, server) = serve_script(vec![("200 OK", "text/event-stream", sse)]).await;
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let provider = LuaChatProvider::new(plugin, base_url, "key", "demo-model");
        let chunks = collect(&provider, ChatOptions::default()).await;
        server.await.unwrap();
        assert_eq!(text_of(&chunks), "ok");
        let (stop_reason, assistant, usage) = completed(&chunks);
        assert_eq!(stop_reason, "stop");
        assert_eq!(assistant.text_view(), "ok");
        assert_eq!(usage.input_tokens, 0);
        assert!(!usage.input_includes_cache_read);

        // EOF also ends the stream even without done=true.
        let sse = "data: {\"t\":\"tail\"}\n\n".to_string();
        let (base_url, server) = serve_script(vec![("200 OK", "text/event-stream", sse)]).await;
        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let provider = LuaChatProvider::new(plugin, base_url, "key", "demo-model");
        let chunks = collect(&provider, ChatOptions::default()).await;
        server.await.unwrap();
        let (stop_reason, assistant, _) = completed(&chunks);
        assert_eq!(stop_reason, "stop");
        assert_eq!(assistant.text_view(), "tail");
    }

    #[tokio::test]
    async fn non_streaming_json_response_injects_config_and_options() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let config = json!({
            "apiVersion": "2024-01-01",
            "path": "/v1/chat",
            "timeoutSeconds": 5
        });
        let plugin = load_plugin(&dir, &manifest, config);
        let response = json!({
            "text": "hello",
            "thinking": "hmm",
            "tool_calls": [
                {"id": "call_x", "name": "read_file", "arguments": "{\"path\":\"a.txt\"}"},
                {"name": "noop", "arguments": "{bad"}
            ],
            "finish_reason": "stop",
            "usage": {"input_tokens": 4, "output_tokens": 2, "cache_read_tokens": 1, "cache_creation_tokens": 0}
        })
        .to_string();
        let (base_url, server) = serve_script(vec![("200 OK", "application/json", response)]).await;
        let provider = LuaChatProvider::new(plugin, base_url.clone(), "secret-key", "demo-model");
        assert_eq!(provider.name(), "plugin:demo-chat");
        assert_eq!(provider.model(), "demo-model");

        let tools = vec![LlmTool {
            name: "weather".into(),
            description: "look up".into(),
            input_schema: json!({"type": "object", "properties": {"city": {"type": "string"}}}),
        }];
        let options = ChatOptions {
            session_id: Some("sess-1".into()),
            temperature: Some(0.3),
            enable_thinking: true,
            reasoning_effort: Some("high".into()),
            persistent_reasoning: true,
            ..ChatOptions::default()
        };
        let mut stream = provider
            .chat_stream(
                Some("You are helpful."),
                vec![LlmMessage::text(LlmRole::User, "hi")],
                tools,
                128,
                options,
            )
            .await
            .unwrap();
        let mut chunks = Vec::new();
        while let Some(chunk) = stream.next().await {
            chunks.push(chunk.unwrap());
        }
        let requests = server.await.unwrap();

        assert_eq!(text_of(&chunks), "hello");
        let thinking: String = chunks
            .iter()
            .filter_map(|chunk| match chunk {
                StreamChunk::ThinkingDelta(delta) => Some(delta.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(thinking, "hmm");
        let (stop_reason, assistant, usage) = completed(&chunks);
        assert_eq!(stop_reason, "stop");
        assert_eq!(usage.input_tokens, 4);
        assert_eq!(usage.output_tokens, 2);
        assert_eq!(usage.cache_read_tokens, 1);
        assert_eq!(usage.cache_creation_tokens, 0);
        assert!(!usage.input_includes_cache_read);
        assert_eq!(assistant.content.len(), 4);
        match &assistant.content[0] {
            ContentBlock::Text { text } => assert_eq!(text, "hello"),
            other => panic!("expected Text, got {other:?}"),
        }
        match &assistant.content[1] {
            ContentBlock::OpenAiReasoning { text } => assert_eq!(text, "hmm"),
            other => panic!("expected OpenAiReasoning, got {other:?}"),
        }
        assert!(matches!(
            &assistant.content[2],
            ContentBlock::ToolUse { id, input, input_error: None, .. } if id == "call_x" && input == &json!({"path": "a.txt"})
        ));
        match &assistant.content[3] {
            ContentBlock::ToolUse {
                id,
                input,
                input_error,
                ..
            } => {
                assert!(id.starts_with("call_1_"));
                assert_eq!(input, &json!({"_raw": "{bad"}));
                assert!(input_error.is_some());
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }

        let (head, body) = &requests[0];
        assert!(head.starts_with("POST /v1/chat HTTP/1.1"), "{head}");
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("authorization: bearer secret-key"), "{head}");
        assert!(lower.contains("x-session-id:"), "{head}");
        let payload: Value = serde_json::from_str(body).unwrap();
        assert_eq!(payload["model"], "demo-model");
        assert_eq!(payload["system_prompt"], "You are helpful.");
        assert_eq!(payload["messages"][0]["content"][0]["text"], "hi");
        assert_eq!(payload["tools"][0]["name"], "weather");
        assert_eq!(payload["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(payload["max_tokens"], 128);
        assert_eq!(payload["config_version"], "2024-01-01");
        assert_eq!(payload["provider_id"], "demo-chat");
        assert_eq!(payload["base_url"], base_url);
        assert_eq!(payload["api_key_seen"], "secret-key");
        assert_eq!(payload["options"]["enable_thinking"], true);
        assert_eq!(payload["options"]["reasoning_effort"], "high");
        assert_eq!(payload["options"]["session_id"], "sess-1");
        assert_eq!(payload["options"]["persistent_reasoning"], true);
        assert!((payload["options"]["temperature"].as_f64().unwrap() - 0.3).abs() < 0.001);
        assert_eq!(payload["options"]["temperature"].is_null(), false);
    }

    #[tokio::test]
    async fn raw_request_body_is_sent_verbatim() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "buildMode": "raw"}),
        );
        let sse = "data: {\"t\":\"ok\"}\n\ndata: [DONE]\n\n".to_string();
        let (base_url, server) = serve_script(vec![("200 OK", "text/event-stream", sse)]).await;
        let provider = LuaChatProvider::new(plugin, base_url, "", "demo-model");
        let chunks = collect(&provider, ChatOptions::default()).await;
        let requests = server.await.unwrap();
        assert_eq!(text_of(&chunks), "ok");
        let (head, body) = &requests[0];
        assert!(head.starts_with("POST /raw HTTP/1.1"), "{head}");
        assert!(
            !head.to_ascii_lowercase().contains("content-type:"),
            "{head}"
        );
        assert_eq!(body, "raw-body-text");
    }

    #[tokio::test]
    async fn http_errors_use_classify_error_hook() {
        // context_overflow is mapped onto the text marker core recognizes.
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let (base_url, server) = serve_script(vec![(
            "400 Bad Request",
            "application/json",
            "{\"error\":\"bad request body\"}".into(),
        )])
        .await;
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "classify": "context"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "secret", "demo-model");
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .err()
            .unwrap()
            .to_string();
        let requests = server.await.unwrap();
        assert_eq!(
            requests.len(),
            1,
            "non-retryable classification must not retry"
        );
        assert!(
            error.contains("plugin api error (400 Bad Request)"),
            "{error}"
        );
        assert!(
            error.contains("prompt is too long for this model"),
            "{error}"
        );
        assert!(crate::is_context_overflow_error(&error), "{error}");

        // retryable=true retries the rejected request.
        let sse = "data: {\"t\":\"ok\"}\n\ndata: [DONE]\n\n".to_string();
        let (base_url, server) = serve_script(vec![
            (
                "400 Bad Request",
                "application/json",
                "{\"error\":\"temporary\"}".into(),
            ),
            ("200 OK", "text/event-stream", sse),
        ])
        .await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "classify": "retry"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "secret", "demo-model");
        let chunks = collect(&provider, ChatOptions::default()).await;
        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(text_of(&chunks), "ok");

        // Invalid classification output falls back to the default error body.
        let (base_url, server) = serve_script(vec![(
            "400 Bad Request",
            "text/plain",
            "raw upstream failure".into(),
        )])
        .await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "classify": "invalid"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "secret", "demo-model");
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .err()
            .unwrap()
            .to_string();
        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(error.contains("raw upstream failure"), "{error}");
        assert!(!error.contains("not a table"), "{error}");
    }

    #[tokio::test]
    async fn invalid_request_specs_report_plugin_invalid_output() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        for mode in ["absolute", "double_slash", "crlf_path", "crlf_header"] {
            let manifest = manifest.clone();
            let plugin = load_plugin(
                &dir,
                &manifest,
                json!({"apiVersion": "1", "buildMode": mode}),
            );
            let provider = LuaChatProvider::new(plugin, "http://127.0.0.1:9", "key", "demo-model");
            let error = provider
                .chat_stream(
                    None,
                    vec![LlmMessage::text(LlmRole::User, "hi")],
                    Vec::new(),
                    16,
                    ChatOptions::default(),
                )
                .await
                .err()
                .unwrap_or_else(|| panic!("{mode} should be rejected"))
                .to_string();
            assert!(error.contains("plugin_invalid_output"), "{mode}: {error}");
        }
    }

    #[tokio::test]
    async fn invalid_plugin_output_from_parse_hooks_reports_code() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();

        // Invalid event result shape during streaming.
        let sse = "data: {\"t\":\"x\"}\n\n".to_string();
        let (base_url, server) =
            serve_script(vec![("200 OK", "text/event-stream", sse.clone())]).await;
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "eventOutput": "bad"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "key", "demo-model");
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let error = stream.next().await.unwrap().unwrap_err().to_string();
        server.await.unwrap();
        assert!(error.contains("plugin_invalid_output"), "{error}");

        // Invalid field type in an event result.
        let (base_url, server) = serve_script(vec![("200 OK", "text/event-stream", sse)]).await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "eventOutput": "bad_field"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "key", "demo-model");
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let error = stream.next().await.unwrap().unwrap_err().to_string();
        server.await.unwrap();
        assert!(error.contains("plugin_invalid_output"), "{error}");

        // Invalid non-streaming result shape.
        let (base_url, server) =
            serve_script(vec![("200 OK", "application/json", "{}".into())]).await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "responseOutput": "bad"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "key", "demo-model");
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .err()
            .unwrap()
            .to_string();
        server.await.unwrap();
        assert!(error.contains("plugin_invalid_output"), "{error}");

        // Tool-call arguments must be a JSON string, not a table.
        let response = json!({"text": "x"}).to_string();
        let (base_url, server) = serve_script(vec![("200 OK", "application/json", response)]).await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "responseOutput": "arguments_table"}),
        );
        let provider = LuaChatProvider::new(plugin, base_url, "key", "demo-model");
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .err()
            .unwrap()
            .to_string();
        server.await.unwrap();
        assert!(error.contains("plugin_invalid_output"), "{error}");
        assert!(error.contains("arguments"), "{error}");
    }

    #[test]
    fn plugin_error_codes_surface_in_messages() {
        for (code, expected) in [
            (PluginErrorCode::Timeout, "plugin_timeout"),
            (PluginErrorCode::ResourceLimit, "plugin_resource_limit"),
            (PluginErrorCode::InvalidOutput, "plugin_invalid_output"),
        ] {
            let message = plugin_error(
                "chat_parse_event",
                PluginError {
                    code,
                    message: "boom".into(),
                },
            )
            .to_string();
            assert!(message.contains(expected), "{message}");
            assert!(message.contains("chat_parse_event"), "{message}");
            assert!(message.contains("boom"), "{message}");
        }
    }

    #[tokio::test]
    async fn resource_limit_error_code_surfaces_from_hook() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "buildMode": "hang"}),
        );
        let provider = LuaChatProvider::new(plugin, "http://127.0.0.1:9", "key", "demo-model");
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("plugin_resource_limit"), "{error}");
    }

    #[tokio::test]
    async fn timeout_error_code_surfaces_from_host_timeout() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "eventOutput": "hang"}),
        );
        // The production hook budget is 5s and the instruction limit normally
        // wins for busy loops; use a short host timeout here to exercise the
        // real Timeout error and our code-string mapping.
        let error = plugin
            .host
            .call_with_timeout(
                "chat_parse_event",
                vec![
                    json!({"provider": {}, "config": {"eventOutput": "hang"}}),
                    json!({"event": null, "data": "x"}),
                ],
                Duration::from_millis(10),
            )
            .await
            .unwrap_err();
        let message = plugin_error("chat_parse_event", error).to_string();
        assert!(message.contains("plugin_timeout"), "{message}");
    }

    #[tokio::test]
    async fn configured_request_timeout_is_honored() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut sockets = Vec::new();
            for _ in 0..3 {
                if let Ok(Ok((socket, _))) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept()).await
                {
                    sockets.push(socket);
                }
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
            sockets
        });
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "timeoutSeconds": 0.05}),
        );
        let provider =
            LuaChatProvider::new(plugin, format!("http://{address}"), "key", "demo-model");
        let error = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .err()
            .unwrap()
            .to_string();
        server.abort();
        assert!(
            error.contains("timed out waiting for response headers"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn models_catalog_plugin_branch_dedupes_and_validates() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let response = json!({
            "models": ["a-model", {"id": "b-model", "name": "B"}, "a-model"]
        })
        .to_string();
        let (base_url, server) = serve_script(vec![("200 OK", "application/json", response)]).await;
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "modelsPath": "/custom/models"}),
        );
        let catalog = fetch_remote_catalog_with_config(
            &base_url,
            "secret",
            "plugin:demo-chat",
            None,
            None,
            "personal",
            Some(&plugin),
        )
        .await
        .unwrap();
        let requests = server.await.unwrap();
        assert_eq!(
            catalog,
            json!({
                "object": "list",
                "data": [
                    {"id": "a-model"},
                    {"id": "b-model", "name": "B"}
                ]
            })
        );
        assert_eq!(parse_remote_models(&catalog), vec!["a-model", "b-model"]);
        let (head, _) = &requests[0];
        assert!(head.starts_with("GET /custom/models HTTP/1.1"), "{head}");
        assert!(
            head.to_ascii_lowercase()
                .contains("authorization: bearer secret"),
            "{head}"
        );
        drop(plugin);

        // Mixed string/table models_parse output.
        let (base_url, server) =
            serve_script(vec![("200 OK", "application/json", "{}".into())]).await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "modelsOutput": "mixed"}),
        );
        let catalog = fetch_remote_catalog_with_config(
            &base_url,
            "secret",
            "plugin:demo-chat",
            None,
            None,
            "personal",
            Some(&plugin),
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(
            catalog,
            json!({
                "object": "list",
                "data": [
                    {"id": "alpha"},
                    {"id": "beta", "name": "Beta"},
                    {"id": "gamma"}
                ]
            })
        );
        drop(plugin);

        // Invalid models_parse output.
        let (base_url, server) =
            serve_script(vec![("200 OK", "application/json", "{}".into())]).await;
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "modelsOutput": "bad"}),
        );
        let error = fetch_remote_catalog_with_config(
            &base_url,
            "secret",
            "plugin:demo-chat",
            None,
            None,
            "personal",
            Some(&plugin),
        )
        .await
        .unwrap_err()
        .to_string();
        server.await.unwrap();
        assert!(error.contains("plugin_invalid_output"), "{error}");
        drop(plugin);

        // Missing runtime, mismatched id and missing capability.
        let error = fetch_remote_catalog_with_config(
            "http://127.0.0.1:9",
            "secret",
            "plugin:demo-chat",
            None,
            None,
            "personal",
            None,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("plugin provider runtime is missing for plugin demo-chat"),
            "{error}"
        );

        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let error = fetch_remote_catalog_with_config(
            "http://127.0.0.1:9",
            "secret",
            "plugin:other",
            None,
            None,
            "personal",
            Some(&plugin),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("mismatch"), "{error}");
        drop(plugin);

        let mut chat_only = test_manifest();
        chat_only["capabilities"] = json!(["provider.chat"]);
        let plugin = load_plugin(&dir, &chat_only, json!({"apiVersion": "1"}));
        let error = fetch_remote_catalog_with_config(
            "http://127.0.0.1:9",
            "secret",
            "plugin:demo-chat",
            None,
            None,
            "personal",
            Some(&plugin),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("provider.models"), "{error}");
    }

    #[test]
    fn entry_selection_routes_plugin_protocols_before_mock_fallback() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));

        let mut plugin_entry = entry("plugin:demo-chat", "");
        plugin_entry.base_url = "http://127.0.0.1:9".into();
        let provider = create_provider_from_entry_with_config(&plugin_entry, Some(plugin))
            .expect("empty api key still creates plugin provider");
        assert_eq!(provider.name(), "plugin:demo-chat");
        assert_eq!(provider.model(), "demo-model");

        // Without a runtime, plugin protocols fail clearly (never Mock/Chat).
        let error = create_provider_from_entry(&plugin_entry)
            .err()
            .expect("missing runtime")
            .to_string();
        assert!(
            error.contains("plugin provider runtime is missing for plugin demo-chat"),
            "{error}"
        );
        let error = create_provider_from_entry_with_config(&plugin_entry, None)
            .err()
            .expect("missing runtime")
            .to_string();
        assert!(
            error.contains("plugin provider runtime is missing for plugin demo-chat"),
            "{error}"
        );

        // Mismatched runtime.
        let mut other_entry = entry("plugin:other-plugin", "key");
        other_entry.base_url = "http://127.0.0.1:9".into();
        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let error = create_provider_from_entry_with_config(&other_entry, Some(plugin))
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("mismatch"), "{error}");

        // Missing provider.chat capability.
        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let mut models_only = manifest.clone();
        models_only["capabilities"] = json!(["provider.models"]);
        let plugin2 = load_plugin(&dir, &models_only, json!({"apiVersion": "1"}));
        drop(plugin);
        let error = create_provider_from_entry_with_config(&plugin_entry, Some(plugin2))
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("provider.chat"), "{error}");

        // Non-plugin protocols ignore the plugin and keep the Mock fallback.
        let mock_entry = entry("openai-chat", "");
        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let provider = create_provider_from_entry_with_config(&mock_entry, Some(plugin)).unwrap();
        assert_eq!(provider.name(), "mock");

        let manifest = test_manifest();
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let chat_entry = entry("openai-chat", "key");
        let provider = create_provider_from_entry_with_config(&chat_entry, Some(plugin)).unwrap();
        assert_eq!(provider.name(), "openai");
    }

    #[tokio::test]
    async fn dropping_stream_stops_reading_response() {
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            let head =
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
            let socket = &mut socket;
            tokio::io::AsyncWriteExt::write_all(socket, head.as_bytes())
                .await
                .unwrap();
            tokio::io::AsyncWriteExt::write_all(socket, b"data: {\"t\":\"a\"}\n\n")
                .await
                .unwrap();
            // Wait for the client to close its side after dropping the stream.
            let mut byte = [0u8; 1];
            match tokio::time::timeout(Duration::from_secs(3), socket.read(&mut byte)).await {
                Ok(Ok(0)) | Ok(Err(_)) => true,
                Ok(Ok(_)) => false,
                Err(_) => false,
            }
        });
        let plugin = load_plugin(&dir, &manifest, json!({"apiVersion": "1"}));
        let provider =
            LuaChatProvider::new(plugin, format!("http://{address}"), "key", "demo-model");
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions::default(),
            )
            .await
            .unwrap();
        let first = stream.next().await.unwrap().unwrap();
        match first {
            StreamChunk::TextDelta(text) => assert_eq!(text, "a"),
            other => panic!("expected TextDelta, got {other:?}"),
        }
        drop(stream);
        let closed = server.await.unwrap();
        assert!(closed, "dropping the stream should close the response");
    }
}
