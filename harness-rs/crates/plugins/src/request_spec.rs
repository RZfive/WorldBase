use crate::{PluginError, PluginErrorCode, PluginResult};
use serde_json::{json, Value};

/// Serialized JSON return value cap for Lua hooks (2 MiB).
pub const MAX_RETURN_BYTES: usize = 2 * 1024 * 1024;

/// Validated HTTP request description produced by `chat_build_request` and
/// `models_list` Lua hooks.
#[derive(Debug, Clone, PartialEq)]
pub struct RequestSpec {
    /// Uppercase HTTP method (default `"POST"`).
    pub method: String,
    /// Path starting with `/`, resolved relative to the provider `base_url`.
    pub path: String,
    /// Headers in the order returned by the map (sorted by name).
    pub headers: Vec<(String, String)>,
    pub body: Option<RequestSpecBody>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RequestSpecBody {
    /// Lua table body, serialized as JSON by the host.
    Json(Value),
    /// Lua string body, sent as-is by the host.
    Raw(String),
}

fn invalid(message: impl Into<String>) -> PluginError {
    PluginError::new(
        PluginErrorCode::InvalidOutput,
        format!("invalid request spec: {}", message.into()),
    )
}

fn is_valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

/// Validate the table returned by a request-building hook and convert it into
/// a [`RequestSpec`]. Failures use `PluginErrorCode::InvalidOutput`.
pub fn validate_request_spec(value: &Value) -> PluginResult<RequestSpec> {
    let obj = value
        .as_object()
        .ok_or_else(|| invalid("expected a table/object"))?;

    let method = match obj.get("method") {
        None | Some(Value::Null) => "POST".to_string(),
        Some(Value::String(m)) => {
            let upper = m.trim().to_ascii_uppercase();
            if !matches!(upper.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
                return Err(invalid(format!(
                    "unsupported method \"{m}\" (expected GET, POST, PUT, PATCH or DELETE)"
                )));
            }
            upper
        }
        Some(_) => return Err(invalid("method must be a string")),
    };

    let path = match obj.get("path") {
        Some(Value::String(p)) => p.as_str(),
        Some(_) => return Err(invalid("path must be a string")),
        None => return Err(invalid("path is required")),
    };
    if path.is_empty() {
        return Err(invalid("path must not be empty"));
    }
    if path.len() > 4096 {
        return Err(invalid("path is too long"));
    }
    if !path.starts_with('/') {
        return Err(invalid(format!(
            "path \"{path}\" must start with \"/\" (absolute URLs are not allowed)"
        )));
    }
    if path.starts_with("//") {
        return Err(invalid(format!(
            "path \"{path}\" must not start with \"//\""
        )));
    }
    if path.contains("://") {
        return Err(invalid(format!(
            "path \"{path}\" must not contain an absolute URL"
        )));
    }
    if path
        .chars()
        .any(|c| c.is_ascii_control() || c == '\\' || c.is_whitespace())
    {
        return Err(invalid(
            "path must not contain CR/LF, control characters, backslashes or whitespace",
        ));
    }

    let mut headers = Vec::new();
    match obj.get("headers") {
        None | Some(Value::Null) => {}
        Some(Value::Object(map)) => {
            for (name, val) in map {
                if !is_valid_header_name(name) {
                    return Err(invalid(format!("invalid header name \"{name}\"")));
                }
                let s = val.as_str().ok_or_else(|| {
                    invalid(format!("header \"{name}\" must have a string value"))
                })?;
                if s.chars().any(|c| c == '\r' || c == '\n' || c == '\0') {
                    return Err(invalid(format!(
                        "header \"{name}\" must not contain CR/LF or NUL"
                    )));
                }
                headers.push((name.clone(), s.to_string()));
            }
        }
        Some(_) => return Err(invalid("headers must be a table/object of strings")),
    }

    let body = match obj.get("body") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(RequestSpecBody::Raw(s.clone())),
        Some(v @ (Value::Object(_) | Value::Array(_))) => Some(RequestSpecBody::Json(v.clone())),
        Some(_) => {
            return Err(invalid(
                "body must be a table (JSON), a string (raw), or nil",
            ));
        }
    };

    Ok(RequestSpec {
        method,
        path: path.to_string(),
        headers,
        body,
    })
}

/// Provider info used by the offline test context (see spec §5.7).
pub fn sample_provider() -> Value {
    json!({
        "id": "sample",
        "name": "Sample",
        "base_url": "https://api.example.com/v1",
        "api_key": "demo-secret-123",
        "model": "demo-model"
    })
}

/// Offline test `ctx` for `chat_build_request` (spec §5.7).
pub fn sample_chat_ctx(provider: &Value, config: &Value) -> Value {
    json!({
        "provider": provider,
        "config": config,
        "request": {
            "model": "demo-model",
            "system": "You are a helpful assistant.",
            "messages": [
                { "role": "user", "content": [{ "type": "text", "text": "hello" }] }
            ],
            "tools": [],
            "max_tokens": 64,
            "options": {
                "temperature": 0.7,
                "enable_thinking": false,
                "reasoning_effort": null,
                "session_id": null,
                "persistent_reasoning": false
            }
        }
    })
}

/// Offline test `ctx` for `models_list` (spec §5.7).
pub fn sample_models_ctx(provider: &Value, config: &Value) -> Value {
    json!({
        "provider": provider,
        "config": config
    })
}
