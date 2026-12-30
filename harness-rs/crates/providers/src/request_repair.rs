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

/// Classic thinking shares the output limit with tool arguments and text.
/// Keep both budgets viable without ever raising the requested effort.
pub(crate) fn bounded_thinking_budget(thinking: u64, limit: u32) -> Option<u32> {
    let reserve = (limit / 4).clamp(1024, 4096);
    let budget = thinking.min(u64::from(limit.saturating_sub(reserve))) as u32;
    (budget >= 1024).then_some(budget)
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
                    if let Some(bounded) = bounded_thinking_budget(thinking, limit) {
                        body["thinking"]["budget_tokens"] = json!(bounded);
                    } else if options.exact_output_budget && body["thinking"]["type"] == "enabled" {
                        // Match the initial agent request when a newly learned
                        // ceiling leaves no room for classic thinking.
                        body.as_object_mut().unwrap().remove("thinking");
                    } else {
                        return false;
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
            if crate::is_incomplete_stop_reason(stop_reason)
                || !assistant.content.iter().any(|block| match block {
                    ContentBlock::Text { text } => !text.is_empty(),
                    ContentBlock::ToolUse { .. } | ContentBlock::OpenAiResponseId { .. } => true,
                    _ => false,
                })
            {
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

fn upper_number(value: &str) -> Option<u32> {
    let value =
        value.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '：' | '='));
    let end = value
        .find(|c: char| !c.is_ascii_digit() && c != ',')
        .unwrap_or(value.len());
    let raw = value[..end].trim_end_matches(',');
    // Accept grouped integers, never the leading digits of a decimal,
    // abbreviated limit (32k), or malformed thousands separator.
    let suffix = &value[raw.len()..];
    if (suffix.starts_with('.') && suffix.as_bytes().get(1).is_some_and(u8::is_ascii_digit))
        || suffix.starts_with(['千', '万', '亿', '^', '%'])
        || (suffix.starts_with(|c: char| c.is_ascii_alphabetic()) && !suffix.starts_with("token"))
    {
        return None;
    }
    if let Some((first, rest)) = raw.split_once(',') {
        if first.is_empty() || first.len() > 3 || rest.split(',').any(|group| group.len() != 3) {
            return None;
        }
    }
    raw.replace(',', "").parse::<u32>().ok().filter(|n| *n > 0)
}

fn ceiling(message: &str, field: &str) -> Option<u32> {
    // The field may be in a structured error's param/loc instead of its
    // message. Never learn a request-specific input or remaining-token limit.
    if contains(
        message,
        &[
            "context",
            "input length",
            "input tokens",
            "input_tokens",
            "prompt",
            "remaining",
            "tokens left",
            "输入",
            "剩余",
            "总长度",
            "配额",
            "套餐",
            "temperature",
            "top_p",
            "budget_tokens",
        ],
    ) {
        return None;
    }
    let message = message.split_once(field).map_or(message, |(_, tail)| tail);
    // A closed interval has an unambiguous inclusive upper endpoint.
    if let Some((label, tail)) = message.split_once('[') {
        let label = label.trim_end_matches([' ', ':', '：', '=', '\'', '"']);
        if !label.is_empty()
            && ![
                " in",
                " in the range",
                "range",
                "between",
                "范围",
                "范围为",
                "范围是",
                "应在",
                "必须在",
                "取值为",
            ]
            .iter()
            .any(|suffix| label.ends_with(suffix))
        {
            return None;
        }
        let (bounds, _) = tail.split_once(']')?;
        let (low, high) = bounds.split_once([',', '，'])?;
        let low = low.trim().parse::<u32>().ok()?;
        let high = high.trim();
        if !high.chars().all(|c| c.is_ascii_digit() || c == ',') || high.ends_with(',') {
            return None;
        }
        return upper_number(high).filter(|n| *n > low);
    }
    for marker in ["between ", "range ", "range:", "范围", "必须在", "应在"] {
        let Some((_, tail)) = message.split_once(marker) else {
            continue;
        };
        let bounds = tail.trim_start_matches([' ', ':', '：', '为', '是']);
        for separator in [" and ", " to ", "至", "到", "-", "~", "～"] {
            if let Some((low, high)) = bounds.split_once(separator) {
                let low = low.trim().parse::<u32>().ok()?;
                return upper_number(high).filter(|n| *n > low);
            }
        }
    }
    // Require an explicit upper bound. Request IDs and actual counts
    // elsewhere in the error are not model capabilities.
    [
        "less than or equal to ",
        "at most ",
        "cannot exceed ",
        "can't exceed ",
        "cannot be greater than ",
        "must not exceed ",
        "must not be greater than ",
        "maximum is ",
        "maximum of ",
        "maximum allowed is ",
        "maximum output tokens is ",
        "maximum value is ",
        "<=",
        "≤",
        "不能超过",
        "不得超过",
        "不超过",
        "不能大于",
        "不大于",
        "小于等于",
        "最大值为",
        "最大值是",
        "最大值",
        "最大为",
        "最大支持",
        "上限为",
        "上限是",
        "上限",
    ]
    .iter()
    .find_map(|prefix| upper_number(message.split_once(prefix)?.1))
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
        if let Some(cap) = ceiling(&message, field) {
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
    fn output_repairs_recognize_explicit_localized_and_grouped_ceilings() {
        for (text, expected) in [
            (
                "max_tokens cannot exceed 128,000 tokens, got 200000",
                128_000,
            ),
            ("max_tokens must be between 1 and 65,536", 65_536),
            ("max_tokens must be in [1,32768]", 32_768),
            ("max_tokens out of range: [0, 32,768], got 40000", 32_768),
            ("max_tokens 的取值范围为 [1，128000]", 128_000),
            ("max_tokens取值范围为1-128000", 128_000),
            ("max_tokens 必须在 1 到 128,000 之间", 128_000),
            ("max_tokens不能超过32,768，当前值 131072", 32_768),
            ("max_tokens <=65536", 65_536),
            (
                r#"{"error":{"param":"max_tokens","message":"最大值为：65536"}}"#,
                65_536,
            ),
            (
                r#"{"detail":[{"loc":["body","max_tokens"],"msg":"Input should be less than or equal to 32,768"}]}"#,
                32_768,
            ),
        ] {
            assert_eq!(
                correction(ApiProtocol::Anthropic, text, &json!({"max_tokens":200_000})),
                Some((Fix::Output("max_tokens", expected), true)),
                "{text}"
            );
        }
    }

    #[test]
    fn output_repairs_reject_ambiguous_or_request_specific_limits() {
        for text in [
            "max_tokens must be at least 1024, got 512",
            "max_tokens must be between 128 and 32",
            "max_tokens must be one of [1000, 2000]",
            "max_tokens must be in [1, 2, 4096]",
            "max_tokens cannot exceed 1,25",
            "max_tokens cannot exceed 9.5k",
            "max_tokens cannot exceed 32k",
            "max_tokens 不能超过 2万",
            "max_tokens invalid, temperature must not exceed 2",
            "max_tokens and input tokens cannot exceed 128,000",
            "max_tokens cannot exceed 1000 remaining tokens",
            "输入和 max_tokens 总和不能超过 131072",
            "上下文不足，max_tokens上限为 4000",
            "余额不足，max_tokens上限为 1000",
            "当前套餐配额限制 max_tokens 不能超过 100",
            r#"{"error":{"message":"max_tokens cannot exceed 1024","job_id":"123"}}"#,
            r#"{"error":{"message":"max_tokens cannot exceed 1024"},"usage":{"output_tokens":5}}"#,
        ] {
            assert_eq!(
                correction(ApiProtocol::Anthropic, text, &json!({})),
                None,
                "{text}"
            );
        }
    }

    #[test]
    fn learned_ceiling_keeps_classic_thinking_and_answer_space_on_later_turns() {
        let mut profile = Profile::default();
        let (fix, learn) = correction(
            ApiProtocol::Anthropic,
            "max_tokens 上限为 32,768",
            &json!({"max_tokens":128_000}),
        )
        .unwrap();
        assert!(learn);
        profile.remember(fix);
        for (requested, thinking, limit, bounded) in [
            (128_000, 32_000, 32_768, 28_672),
            (65_536, 2048, 32_768, 2048),
        ] {
            let mut body = json!({"max_tokens":requested,"thinking":{"type":"enabled","budget_tokens":thinking}});
            for fix in profile.corrections(ApiProtocol::Anthropic) {
                assert!(fix.apply(&mut body, requested, &ChatOptions::default()));
            }
            assert_eq!(body["max_tokens"], limit);
            assert_eq!(body["thinking"]["budget_tokens"], bounded);
        }
        assert_eq!(bounded_thinking_budget(16_384, 8192), Some(6144));
        assert_eq!(bounded_thinking_budget(4096, 3072), Some(2048));
        assert_eq!(bounded_thinking_budget(4096, 2048), Some(1024));
        assert_eq!(bounded_thinking_budget(1023, 16_384), None);
        assert_eq!(bounded_thinking_budget(4096, 2047), None);
        let mut small = json!({
            "max_tokens": 8192, "thinking": {"type": "enabled", "budget_tokens": 4096}
        });
        let options = ChatOptions {
            exact_output_budget: true,
            ..ChatOptions::default()
        };
        assert!(Fix::Output("max_tokens", 1536).apply(&mut small, 8192, &options));
        assert_eq!(small, json!({"max_tokens":1536}));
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
