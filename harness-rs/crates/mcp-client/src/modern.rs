//! 2026-07-28 uses per-request metadata instead of initialize/session state.
//! Only a rejected handshake may select this path. Never replay an actual
//! operation (notably tools/call) to probe another protocol version.

use super::{skills::EXTENSION, McpTool};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;

pub(super) const VERSION: &str = "2026-07-28";
pub(super) const DISCOVER: &str = "server/discover";

pub(super) fn client_info() -> Value {
    json!({"name":"worldbase-harness","version":env!("CARGO_PKG_VERSION")})
}

pub(super) fn capabilities() -> Value {
    json!({"extensions":{(EXTENSION):{}}})
}

pub(super) fn metadata() -> Value {
    json!({
        "io.modelcontextprotocol/protocolVersion": VERSION,
        "io.modelcontextprotocol/clientInfo": client_info(),
        "io.modelcontextprotocol/clientCapabilities": capabilities(),
    })
}

#[derive(Debug)]
pub(super) struct HandshakeRejected;

impl std::fmt::Display for HandshakeRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MCP initialize rejected")
    }
}

impl std::error::Error for HandshakeRejected {}

pub(super) fn rejects_initialize(error: &Value) -> bool {
    match error["code"].as_i64() {
        // Unknown method, missing _meta, missing HTTP headers, unsupported version.
        Some(-32601 | -32602 | -32020) => true,
        Some(-32022) => error["data"]["supported"]
            .as_array()
            .is_none_or(|versions| versions.iter().any(|v| v == VERSION)),
        _ => false,
    }
}

pub(super) fn response(method: &str, stateless: bool, id: i64, mut reply: Value) -> Result<Value> {
    if let Some(error) = reply.get("error") {
        if method == "initialize"
            && (reply["id"].is_null() || reply["id"] == id)
            && rejects_initialize(error)
        {
            return Err(HandshakeRejected.into());
        }
        bail!("mcp error: {error}");
    }
    if stateless {
        ensure!(
            reply["id"] == id && reply["jsonrpc"] == "2.0" && reply["result"].is_object(),
            "invalid JSON-RPC response to {method}"
        );
        ensure!(
            reply["result"]
                .get("resultType")
                .is_none_or(|kind| kind == "complete"),
            "unsupported MCP result type for {method}"
        );
    }
    Ok(reply.get_mut("result").map(Value::take).unwrap_or_default())
}

#[doc(hidden)]
pub struct ModernProtocol {
    capabilities: Value,
    tool_headers: Mutex<Option<BTreeMap<String, Vec<Parameter>>>>,
}

impl ModernProtocol {
    pub(super) fn from_discovery(result: &Value) -> Result<Self> {
        ensure!(
            result["supportedVersions"]
                .as_array()
                .is_some_and(|versions| versions.iter().any(|v| v == VERSION)),
            "MCP server does not support {VERSION}"
        );
        ensure!(
            result["capabilities"].is_object(),
            "server/discover missing capabilities"
        );
        Ok(Self {
            capabilities: result["capabilities"].clone(),
            tool_headers: Mutex::new(None),
        })
    }

    pub(super) fn check_method(&self, method: &str) -> Result<()> {
        if let Some((capability @ ("tools" | "prompts" | "resources"), _)) = method.split_once('/')
        {
            ensure!(
                self.capabilities[capability].is_object(),
                "MCP server does not advertise {capability}"
            );
        }
        Ok(())
    }

    pub(super) fn needs_tool_list(&self) -> bool {
        self.tool_headers.lock().unwrap().is_none()
    }

    pub(super) fn filter_http_tools(&self, tools: &mut Vec<McpTool>) {
        let mut headers = BTreeMap::new();
        tools.retain(|tool| {
            let mut parameters = Vec::new();
            if let Err(error) = collect_headers(&tool.input_schema, Some(&[]), &mut parameters) {
                tracing::warn!(tool = %tool.name, %error, "ignoring invalid MCP header annotation");
                return false;
            }
            headers.insert(tool.name.clone(), parameters);
            true
        });
        *self.tool_headers.lock().unwrap() = Some(headers);
    }

    pub(super) fn call_headers(&self, name: &str, arguments: &Value) -> Result<HeaderMap> {
        let mut headers = HeaderMap::new();
        let tools = self.tool_headers.lock().unwrap();
        let parameters = tools
            .as_ref()
            .and_then(|tools| tools.get(name))
            .context("MCP tool unavailable or has invalid parameter headers")?;
        for parameter in parameters {
            let Some(value) = parameter
                .path
                .iter()
                .try_fold(arguments, |v, field| v.get(field))
            else {
                continue;
            };
            if value.is_null() {
                continue;
            }
            let raw = match (parameter.kind.as_str(), value) {
                ("string", Value::String(s)) => s.clone(),
                ("integer", Value::Number(n)) => {
                    let n = n.as_f64().context("invalid MCP header integer")?;
                    ensure!(
                        n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0,
                        "invalid MCP header integer"
                    );
                    (n as i64).to_string()
                }
                ("boolean", Value::Bool(b)) => b.to_string(),
                _ => bail!("MCP header value has wrong type for {}", parameter.name),
            };
            headers.insert(parameter.name.clone(), header_value(&raw)?);
        }
        Ok(headers)
    }
}

// Only descend through literal properties for value extraction. An annotation
// on an array element or a composed/conditional schema is not a stable path.
struct Parameter {
    name: HeaderName,
    path: Vec<String>,
    kind: String,
}

fn collect_headers(
    schema: &Value,
    path: Option<&[String]>,
    out: &mut Vec<Parameter>,
) -> Result<()> {
    if let Some(items) = schema.as_array() {
        for item in items {
            collect_headers(item, None, out)?;
        }
    }
    let Some(object) = schema.as_object() else {
        return Ok(());
    };
    if let Some(header) = object.get("x-mcp-header") {
        let path = path
            .filter(|p| !p.is_empty())
            .context("invalid parameter path")?;
        let suffix = header
            .as_str()
            .filter(|s| !s.is_empty())
            .context("empty MCP header name")?;
        let name = HeaderName::from_bytes(format!("mcp-param-{suffix}").as_bytes())?;
        ensure!(!out.iter().any(|p| p.name == name), "duplicate MCP header");
        let kind = schema["type"].as_str().context("missing MCP header type")?;
        ensure!(
            matches!(kind, "integer" | "boolean" | "string"),
            "invalid MCP header type"
        );
        out.push(Parameter {
            name,
            path: path.to_vec(),
            kind: kind.into(),
        });
    }
    for (key, child) in object {
        match key.as_str() {
            "properties" => {
                if let Some(fields) = child.as_object() {
                    for (field, nested) in fields {
                        let next = path.map(|p| {
                            let mut next = p.to_vec();
                            next.push(field.clone());
                            next
                        });
                        collect_headers(nested, next.as_deref(), out)?;
                    }
                }
            }
            "default" | "examples" | "enum" | "const" => {}
            _ => collect_headers(child, None, out)?,
        }
    }
    Ok(())
}

pub(super) fn header_value(raw: &str) -> Result<HeaderValue> {
    let mut value = if raw.trim() == raw
        && raw.bytes().all(|b| b == b' ' || b.is_ascii_graphic())
        && !(raw.starts_with("=?base64?") && raw.ends_with("?="))
    {
        HeaderValue::from_str(raw)?
    } else {
        HeaderValue::from_str(&format!("=?base64?{}?=", STANDARD.encode(raw)))?
    };
    value.set_sensitive(true);
    Ok(value)
}
