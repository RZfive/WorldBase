//! Compatibility for ordinary streaming requests. Only negotiate parameters
//! after an explicit HTTP rejection. Never replay an opened stream.

use crate::{ApiProtocol, ChatOptions, ChunkStream, ContentBlock, StreamChunk};
use anyhow::Result;
use futures::StreamExt;
use reqwest::{RequestBuilder, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{LazyLock, Mutex};

const MAX_CORRECTIONS: usize = 4;
const MAX_PROFILES: usize = 128;
const FILE: &str = "language-compatibility.json";
const CHAT_LIMITS: &[&str] = &["max_tokens", "max_completion_tokens"];
const EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fix {
    Omit(&'static str),
    // A provider ceiling is distinct from the budget of the current turn.
    Output(&'static str, u32),
    Effort(&'static str, &'static str),
    Adaptive(bool),
}

impl Fix {
    fn apply(self, body: &mut Value, budget: u32, options: &ChatOptions) -> bool {
        match self {
            Self::Omit(name) => body.as_object_mut().and_then(|o| o.remove(name)).is_some(),
            Self::Adaptive(adaptive) => crate::anthropic::switch_thinking(body, adaptive, options),
            Self::Effort(from, to) => {
                let path = if body.get("reasoning_effort").is_some() {
                    "/reasoning_effort"
                } else {
                    "/reasoning/effort"
                };
                let Some(effort) = body.pointer_mut(path).filter(|v| **v == from) else {
                    return false;
                };
                *effort = json!(to);
                true
            }
            Self::Output(name, cap) => {
                let limit = budget.min(cap);
                if limit == 0 || body[name] == limit {
                    return false;
                }
                if let Some(thinking) = body["thinking"]["budget_tokens"].as_u64() {
                    if thinking >= u64::from(limit) {
                        // Keep room for the answer and respect the minimum
                        // classic thinking budget. Never enable thinking here.
                        let Some(smaller) = limit.checked_sub(1024).filter(|n| *n >= 1024) else {
                            return false;
                        };
                        body["thinking"]["budget_tokens"] = json!(smaller);
                    }
                }
                for key in CHAT_LIMITS {
                    body.as_object_mut().unwrap().remove(*key);
                }
                body[name] = json!(limit);
                true
            }
        }
    }
}

fn optional_fields(protocol: ApiProtocol) -> &'static [&'static str] {
    match protocol {
        ApiProtocol::OpenAiChat => &[
            "stream_options",
            "reasoning_effort",
            "temperature",
            "tool_choice",
        ],
        ApiProtocol::OpenAiResponses => &["temperature", "reasoning", "tool_choice"],
        ApiProtocol::Anthropic => &["temperature", "tool_choice"],
    }
}

fn output_fields(protocol: ApiProtocol) -> &'static [&'static str] {
    match protocol {
        ApiProtocol::OpenAiChat => CHAT_LIMITS,
        ApiProtocol::OpenAiResponses => &["max_output_tokens"],
        ApiProtocol::Anthropic => &["max_tokens"],
    }
}

// A profile is keyed by a digest of the protocol, endpoint, model and
// account. No request data, credential or error text is retained.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Profile {
    omitted: BTreeSet<String>,
    output: Option<(String, u32)>,
    efforts: BTreeMap<String, String>,
    adaptive: Option<bool>,
    omit_persistent_extras: bool,
}

impl Profile {
    // Treat saved files as untrusted. Only literal wire fields from the
    // adapter's allowlist may be read or changed, even on a modified profile.
    fn corrections(&self, protocol: ApiProtocol) -> Vec<Fix> {
        let mut fixes = Vec::new();
        for &name in optional_fields(protocol) {
            if self.omitted.contains(name) {
                fixes.push(Fix::Omit(name));
            }
        }
        if let Some((field, cap)) = &self.output {
            if let Some(&name) = output_fields(protocol).iter().find(|name| **name == field) {
                fixes.push(Fix::Output(name, *cap));
            }
        }
        if protocol == ApiProtocol::Anthropic {
            if let Some(adaptive) = self.adaptive {
                fixes.push(Fix::Adaptive(adaptive));
            }
        } else {
            for (index, &from) in EFFORTS.iter().enumerate().rev() {
                if let Some(to) = self.efforts.get(from) {
                    if let Some(&to) = EFFORTS[..index].iter().find(|name| **name == to) {
                        fixes.push(Fix::Effort(from, to));
                    }
                }
            }
        }
        fixes
    }

    fn remember(&mut self, fix: Fix) {
        match fix {
            Fix::Omit(name) => {
                self.omitted.insert(name.into());
            }
            Fix::Output(name, cap) => {
                let cap = self.output.as_ref().map_or(cap, |(_, old)| cap.min(*old));
                self.output = Some((name.into(), cap));
            }
            Fix::Adaptive(adaptive) => self.adaptive = Some(adaptive),
            Fix::Effort(from, to) => {
                self.efforts.insert(from.into(), to.into());
            }
        }
    }
}

static LEARNED: LazyLock<Mutex<HashMap<String, Profile>>> = LazyLock::new(|| {
    let mut loaded: HashMap<String, Profile> = crate::compat_store::load(FILE);
    if loaded.len() > MAX_PROFILES {
        loaded.clear();
    }
    Mutex::new(loaded)
});

pub(super) struct Learning {
    key: String,
    fixes: Vec<Fix>,
    pub(super) omit_persistent_extras: bool,
}

impl Learning {
    pub(super) fn new(protocol: ApiProtocol, url: &Url, api_key: &str, model: &str) -> Self {
        Self {
            key: crate::compat_store::fingerprint(&[
                protocol.as_str(),
                url.as_str(),
                api_key,
                model,
            ]),
            fixes: Vec::new(),
            omit_persistent_extras: false,
        }
    }

    pub(super) fn learned_persistent_omission(&self) -> bool {
        LEARNED
            .lock()
            .unwrap()
            .get(&self.key)
            .is_some_and(|p| p.omit_persistent_extras)
    }

    pub(super) fn observe(mut self, stream: ChunkStream) -> ChunkStream {
        if self.fixes.is_empty() && !self.omit_persistent_extras {
            return stream;
        }
        Box::pin(stream.inspect(move |chunk| {
            let Ok(StreamChunk::Completed {
                assistant,
                stop_reason,
                ..
            }) = chunk
            else {
                return;
            };
            if matches!(
                stop_reason.as_str(),
                "length" | "max_tokens" | "content_filter" | "reasoning_deadline_exceeded"
            ) || !assistant.content.iter().any(|block| match block {
                ContentBlock::Text { text } => !text.is_empty(),
                ContentBlock::ToolUse { .. } | ContentBlock::OpenAiResponseId { .. } => true,
                _ => false,
            }) {
                return;
            }
            let mut cache = LEARNED.lock().unwrap();
            if cache.len() >= MAX_PROFILES && !cache.contains_key(&self.key) {
                let evict = cache.keys().next().unwrap().clone();
                cache.remove(&evict);
            }
            let known = cache.entry(self.key.clone()).or_default();
            for fix in self.fixes.drain(..) {
                known.remember(fix);
            }
            known.omit_persistent_extras |= self.omit_persistent_extras;
            crate::compat_store::save(FILE, &*cache);
        }))
    }
}

fn contains(text: &str, phrases: &[&str]) -> bool {
    phrases.iter().any(|phrase| text.contains(phrase))
}

fn mentions(text: &str, key: &str) -> bool {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '.')))
        .any(|word| word.trim_end_matches('.') == key)
}

fn ceiling(message: &str) -> Option<u32> {
    // Only read a number immediately following a known upper-bound phrase.
    // Request IDs, actual counts and minimums are not limits.
    [
        "less than or equal to ",
        "at most ",
        "cannot exceed ",
        "must not exceed ",
        "maximum is ",
        "maximum allowed is ",
        "maximum output tokens is ",
        "<= ",
    ]
    .iter()
    .find_map(|prefix| {
        let tail = message.split_once(prefix)?.1;
        let end = tail
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(tail.len());
        let suffix = &tail[end..];
        if suffix.starts_with([',', '.'])
            && suffix.as_bytes().get(1).is_some_and(u8::is_ascii_digit)
        {
            return None;
        }
        tail[..end].parse::<u32>().ok().filter(|n| *n > 0)
    })
}

pub(super) fn may_have_output(response: &Value) -> bool {
    [
        "usage",
        "choices",
        "output",
        "content",
        "tool_calls",
        "response",
        "task_id",
        "job_id",
        "operation_id",
        "charge",
        "cost",
        "billing",
    ]
    .iter()
    .any(|&key| !response[key].is_null())
}

fn correction(protocol: ApiProtocol, text: &str, body: &Value) -> Option<(Fix, bool)> {
    if crate::is_context_overflow_error(text)
        || text.trim_start().starts_with("data:")
        || text.trim_start().starts_with("event:")
    {
        return None;
    }
    let response = serde_json::from_str::<Value>(text).ok();
    let root = response.as_ref().unwrap_or(&Value::Null);
    if may_have_output(root) || may_have_output(&root["error"]) {
        return None;
    }
    let error = root.get("error").unwrap_or(root);
    // FastAPI-compatible 422 errors identify the field in detail[0].loc.
    // Ignore nested locations, including tool schemas and message content.
    let (param, message, code) = if let Some(details) = error["detail"].as_array() {
        let [issue] = details.as_slice() else {
            return None;
        };
        let [scope, field] = issue["loc"].as_array()?.as_slice() else {
            return None;
        };
        if scope != "body" {
            return None;
        }
        (
            field.as_str()?,
            issue["msg"].as_str()?,
            issue["type"].as_str().unwrap_or_default(),
        )
    } else {
        let message = error["message"]
            .as_str()
            .or_else(|| error["detail"].as_str())
            .or_else(|| error.as_str())
            .unwrap_or(if response.is_none() { text } else { "" });
        (
            error["param"].as_str().unwrap_or_default(),
            message,
            error["code"].as_str().unwrap_or_default(),
        )
    };
    let message = message.to_ascii_lowercase();
    let code = code.to_ascii_lowercase();
    let param = param.trim().to_ascii_lowercase();
    if contains(
        &format!("{message} {code}"),
        &[
            "context length",
            "context window",
            "context limit",
            "上下文",
            "quota",
            "billing",
            "payment",
            "price",
            "charge",
            "credit",
            "accepted",
            "queued",
            "审核",
            "余额",
            "额度",
            "计费",
            "扣费",
            "受理",
            "balance",
            "rate limit",
            "api key",
            "authentication",
            "permission",
            "content policy",
            "tool schema",
            "tool argument",
            "tools[",
            "messages[",
            "input[",
        ],
    ) {
        return None;
    }
    let named = |key: &str| {
        if !param.is_empty() {
            return param == key;
        }
        mentions(&message, key)
    };
    let optional = optional_fields(protocol);
    // Preserve the narrow legacy gateway fallback without teaching a vague
    // rejection to subsequent conversations.
    if protocol != ApiProtocol::Anthropic
        && code == "invalidparameter"
        && param.is_empty()
        && message.starts_with("a parameter specified in the request is not valid")
    {
        return optional
            .iter()
            .find(|name| body.get(**name).is_some())
            .map(|name| (Fix::Omit(name), false));
    }
    let rejected = contains(
        &message,
        &[
            "unsupported",
            "not supported",
            "does not support",
            "unrecognized",
            "not allowed",
            "unknown parameter",
            "unexpected",
            "invalid",
            "not permitted",
            "only the default",
            "must be one of",
            "仅支持",
            "不支持",
            "无效",
            "不允许",
        ],
    ) || matches!(
        code.as_str(),
        "unsupported_parameter" | "unsupported_value" | "invalid_parameter" | "extra_forbidden"
    );

    let limits = output_fields(protocol);
    if let Some(&field) = limits.iter().find(|key| named(key)) {
        if protocol == ApiProtocol::OpenAiChat && rejected {
            // Require a concrete replacement instruction, including when the
            // gateway itself injected the legacy field on our behalf.
            if let Some((before, after)) = message.split_once("use ") {
                let target = after
                    .trim_start_matches(['\'', '"', '\x60'])
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                    .next()?;
                if let Some(&other) = CHAT_LIMITS.iter().find(|&&name| name == target) {
                    if CHAT_LIMITS
                        .iter()
                        .any(|&name| name != other && (param == name || mentions(before, name)))
                    {
                        return Some((Fix::Output(other, u32::MAX), true));
                    }
                }
            }
        }
        if let Some(cap) = ceiling(&message) {
            return Some((Fix::Output(field, cap), true));
        }
        if contains(
            &message,
            &[
                "is required",
                "field required",
                "missing required",
                "must be provided",
                "必填",
            ],
        ) || matches!(code.as_str(), "missing" | "missing_required_parameter")
        {
            return Some((Fix::Output(field, u32::MAX), true));
        }
        return None;
    }
    if protocol == ApiProtocol::Anthropic
        && (param.is_empty() || matches!(param.as_str(), "thinking" | "thinking.type"))
    {
        if contains(
            &message,
            &["requires adaptive thinking", "use thinking.type=adaptive"],
        ) {
            return Some((Fix::Adaptive(true), true));
        }
        if rejected && named("thinking.type") && contains(&message, &["enabled", "budget_tokens"]) {
            return Some((Fix::Adaptive(false), true));
        }
    }
    if !rejected {
        return None;
    }
    let &key = optional.iter().find(|&&key| {
        named(key)
            || (key == "reasoning" && named("reasoning.effort"))
            || (key == "stream_options" && named("stream_options.include_usage"))
    })?;
    if matches!(key, "reasoning_effort" | "reasoning") {
        // A rejected effort value does not mean the entire control is
        // unsupported. Respect the user's other levels and never round up.
        if let Some(choices) = [
            " supported values",
            "allowed values",
            "must be one of",
            "仅支持",
        ]
        .iter()
        .find_map(|prefix| message.split_once(prefix).map(|(_, tail)| tail))
        {
            let current = body["reasoning_effort"]
                .as_str()
                .or_else(|| body["reasoning"]["effort"].as_str())?;
            let index = EFFORTS.iter().position(|&level| level == current)?;
            let &lower = EFFORTS[..index]
                .iter()
                .rev()
                .find(|level| mentions(choices, level))?;
            return Some((Fix::Effort(EFFORTS[index], lower), true));
        }
        if code == "unsupported_value" || message.contains("unsupported value") {
            return None;
        }
    }
    Some((Fix::Omit(key), true))
}

/// Only the initial HTTP negotiation is retryable. Request builders keep
/// their original URL, authentication, session routing and protocol.
pub(super) async fn send(
    protocol: ApiProtocol,
    url: &Url,
    api_key: &str,
    mut body: Value,
    max_tokens: u32,
    options: &ChatOptions,
    request: impl Fn() -> RequestBuilder,
) -> Result<(Response, Learning)> {
    let name = match protocol {
        ApiProtocol::OpenAiChat => "openai",
        ApiProtocol::OpenAiResponses => "openai responses",
        ApiProtocol::Anthropic => "anthropic",
    };
    let mut learning = Learning::new(
        protocol,
        url,
        api_key,
        body["model"].as_str().unwrap_or_default(),
    );
    let cached = LEARNED
        .lock()
        .unwrap()
        .get(&learning.key)
        .map(|entry| entry.corrections(protocol))
        .unwrap_or_default();
    let mut budget = body["max_tokens"].as_u64().map_or(max_tokens, |n| n as u32);
    let mut tried = Vec::new();
    let mut apply = |fix: Fix, body: &mut Value| {
        if tried.contains(&fix) || !fix.apply(body, budget, options) {
            return false;
        }
        if let Fix::Output(_, cap) = fix {
            budget = budget.min(cap);
        }
        tried.push(fix);
        true
    };
    for fix in cached {
        apply(fix, &mut body);
    }
    let mut retries = crate::http::RetryBudget::chat();
    for attempt in 0..=MAX_CORRECTIONS {
        let response = retries.send(name, || request().json(&body)).await?;
        let status = response.status();
        if status.is_success() {
            return Ok((response, learning));
        }
        let uncertain = crate::http::possible_submission(response.headers());
        let text = response.text().await.unwrap_or_default();
        if !uncertain
            && attempt < MAX_CORRECTIONS
            && matches!(
                status,
                StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
            )
        {
            if let Some((fix, learn)) = correction(protocol, &text, &body) {
                if apply(fix, &mut body) {
                    if learn {
                        learning.fixes.push(fix);
                    }
                    continue;
                }
            }
        }
        let lower = text.to_ascii_lowercase();
        let mut message = format!("{name} api error ({status}): {text}");
        if protocol == ApiProtocol::OpenAiResponses
            && (status == StatusCode::NOT_FOUND
                || (lower.contains("not found") && lower.contains("responses")))
        {
            message.push_str(
                "\nthis endpoint does not support the Responses protocol; \
                switch the provider protocol to OpenAI Chat Completions in settings",
            );
        }
        return Err(crate::http::RetryExhausted(message).into());
    }
    unreachable!("the last rejected request always returns its original error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ApiProtocol::{OpenAiChat, OpenAiResponses};

    #[test]
    fn remembers_only_a_rejected_effort_and_never_increases_it() {
        for (protocol, path, field, mut body) in [
            (
                OpenAiChat,
                "/reasoning_effort",
                "reasoning_effort",
                json!({"reasoning_effort":"xhigh"}),
            ),
            (
                OpenAiResponses,
                "/reasoning/effort",
                "reasoning.effort",
                json!({"reasoning":{"effort":"xhigh"}}),
            ),
        ] {
            let error = format!("Unsupported value for {field}: 'xhigh'. Supported values are 'medium', 'low' or 'max'.");
            let (fix, learn) = correction(protocol, &error, &body).unwrap();
            assert!(learn);
            assert!(fix.apply(&mut body, 100, &ChatOptions::default()));
            assert_eq!(body.pointer(path).unwrap(), "medium");
            *body.pointer_mut(path).unwrap() = json!("low");
            assert!(!fix.apply(&mut body, 100, &ChatOptions::default()));
            assert_eq!(correction(protocol, &error, &body), None);
        }
    }

    #[test]
    fn saved_profile_roundtrip_filters_unknown_fields_and_honors_new_turn_limits() {
        let mut profile = Profile::default();
        profile.remember(Fix::Output("max_completion_tokens", 2048));
        profile.remember(Fix::Omit("temperature"));
        profile.remember(Fix::Effort("high", "medium"));
        let mut saved = serde_json::to_value(profile).unwrap();
        saved["omitted"] = json!([
            "temperature",
            "messages",
            "tools",
            "model",
            "max_completion_tokens"
        ]);
        saved["efforts"]["medium"] = json!("max");
        let loaded: Profile = serde_json::from_value(saved).unwrap();
        let mut body = json!({"temperature":0.3,"reasoning_effort":"high","messages":[1],"tools":[2],"model":"test"});
        for fix in loaded.corrections(OpenAiChat) {
            fix.apply(&mut body, 512, &ChatOptions::default());
        }
        assert_eq!(
            body,
            json!({"reasoning_effort":"medium","max_completion_tokens":512,"messages":[1],"tools":[2],"model":"test"})
        );
        assert_eq!(
            loaded.corrections(ApiProtocol::Anthropic),
            vec![Fix::Omit("temperature")]
        );
    }

    #[test]
    fn corrections_require_top_level_parameter_evidence() {
        let body = json!({"temperature":0.8, "max_tokens":512});
        for text in [
            "Invalid parameter",
            r#"{"error":{"message":"invalid temperature","job_id":"in-progress"}}"#,
            r#"{"error":{"message":"invalid temperature"},"cost":1}"#,
            "Unknown parameter: temperature_scale",
            "Invalid tool schema for temperature",
            "Invalid temperature: quota exhausted",
            "max_tokens must be at least 1024",
            r#"{"detail":[{"loc":["body","tools",0,"temperature"],"msg":"invalid"}]}"#,
            r#"{"error":{"param":"input","message":"invalid temperature"}}"#,
            r#"{"error":{"message":"invalid temperature"},"choices":[{"text":"partial"}]}"#,
            "data: {\"error\":{\"message\":\"invalid temperature\"}}",
        ] {
            assert_eq!(correction(OpenAiChat, text, &body), None, "{text}");
        }
        assert_eq!(
            correction(
                OpenAiChat,
                "Unsupported max_completion_tokens. Use max_tokens instead",
                &body
            ),
            Some((Fix::Output("max_tokens", u32::MAX), true))
        );
    }
}
