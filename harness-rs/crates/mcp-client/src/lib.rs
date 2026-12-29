//! MCP (Model Context Protocol) client used by the Rust harness.
//!
//! Electron owns configuration UI, but the selected Rust harness owns MCP
//! connections, discovery and execution. Configurations intentionally carry
//! Electron's server ID, working directory, headers and timeout unchanged so
//! a Rust-selected run does not silently fall back to the TypeScript client.

mod modern;
mod skills;

use modern::ModernProtocol;

use skills::SkillCatalog;
pub use skills::{parse_skill_id, McpSkillFileSummary, McpSkillSummary};

use anyhow::{bail, Context, Result};
use futures::StreamExt;
use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, watch, Mutex, Notify, OnceCell};
use worldbase_exec::sandbox::{self, Profile};

// Keep the default identical to Electron's settings normalization.  A server
// loaded through `mcp.reload` may omit timeoutMs entirely, so this value is
// part of the public compatibility contract rather than only a transport
// implementation detail.
const DEFAULT_TIMEOUT_MS: u64 = 15_000;

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    /// Electron's durable server ID. This is the value carried in tool calls.
    pub name: String,
    /// Human-facing server name, retained for model descriptions and results.
    #[serde(default)]
    pub display_name: String,
    /// "stdio", "http"/"streamable-http", or "sse".
    pub transport: String,
    /// stdio executable command or remote endpoint URL.
    pub target: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub enabled: bool,
}

impl McpServerConfig {
    fn timeout(&self) -> Duration {
        Duration::from_millis(
            self.timeout_ms
                .unwrap_or(DEFAULT_TIMEOUT_MS)
                .clamp(1_000, 300_000),
        )
    }

    fn display_name_or_id(&self) -> String {
        let display_name = self.display_name.trim();
        if display_name.is_empty() {
            self.name.clone()
        } else {
            display_name.to_string()
        }
    }
}

impl<'de> Deserialize<'de> for McpServerConfig {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        // Electron sends a compact bridge shape (`name` + `target`), while
        // Flutter persists the settings shape (`id` + `command`/`url`).
        // Parse both here so direct mobile `mcp.reload` calls cannot silently
        // discard every configured server before `mcp_call` runs.
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RawMcpServerConfig {
            #[serde(default)]
            id: Option<String>,
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            #[serde(alias = "display_name")]
            display_name: Option<String>,
            #[serde(default)]
            transport: String,
            #[serde(default)]
            target: Option<String>,
            #[serde(default)]
            command: Option<String>,
            #[serde(default)]
            url: Option<String>,
            #[serde(default)]
            args: Vec<String>,
            #[serde(default)]
            cwd: Option<String>,
            #[serde(default)]
            env: BTreeMap<String, String>,
            #[serde(default)]
            headers: BTreeMap<String, String>,
            #[serde(default)]
            #[serde(alias = "timeout_ms")]
            timeout_ms: Option<u64>,
            #[serde(default = "default_enabled")]
            enabled: bool,
        }

        let raw = RawMcpServerConfig::deserialize(deserializer)?;
        let name = raw
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                raw.name
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
            .ok_or_else(|| de::Error::custom("MCP server requires id or name"))?
            .to_string();

        let display_name = raw
            .display_name
            .filter(|value| !value.trim().is_empty())
            // Flutter's persisted shape uses `name` for the human-facing
            // label and `id` for the durable identifier.
            .or_else(|| {
                raw.id
                    .is_some()
                    .then(|| raw.name.clone().unwrap_or_default())
            })
            .unwrap_or_default();
        let transport = raw.transport.trim().to_string();
        if transport.is_empty() {
            return Err(de::Error::custom("MCP server requires transport"));
        }
        let explicit_target = raw
            .target
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let command = raw
            .command
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let url = raw
            .url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let transport_target = match transport.as_str() {
            "stdio" => command.or(url),
            "http" | "streamable-http" | "sse" => url.or(command),
            // Preserve the historical fallback for unknown values, which are
            // rejected later when a connection starts.
            _ => command.or(url),
        };
        let target = explicit_target
            .or(transport_target)
            .unwrap_or_default()
            .to_string();
        Ok(Self {
            name,
            display_name,
            transport,
            target,
            args: raw.args,
            cwd: raw.cwd,
            env: raw.env,
            headers: raw.headers,
            timeout_ms: raw.timeout_ms,
            enabled: raw.enabled,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    /// Durable MCP server ID.
    pub server: String,
    pub server_name: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub input_schema: Value,
    /// Optional application metadata advertised by the MCP server. All fields
    /// default to empty so older servers and persisted payloads stay valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, alias = "app_id", skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInfo {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: String,
    pub status: String,
}

/// MCP tool metadata in the same shape Electron Settings renders. The local
/// name is deliberately stable across Rust and TypeScript so saved agent tool
/// policies continue to apply after changing harnesses.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSummary {
    pub name: String,
    pub local_name: String,
    pub description: String,
    pub input_schema: Value,
    /// Application metadata surfaced by the MCP server. Omitted when absent so
    /// existing Settings consumers see the same payload they did before.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceSummary {
    pub uri: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptArgumentSummary {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptSummary {
    pub name: String,
    pub description: String,
    pub arguments: Vec<McpPromptArgumentSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCapabilities {
    pub tools: bool,
    pub resources: bool,
    pub prompts: bool,
    pub skills: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSnapshot {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub updated_at: Option<String>,
    pub tools: Vec<McpToolSummary>,
    pub resources: Vec<McpResourceSummary>,
    pub prompts: Vec<McpPromptSummary>,
    pub skills: Vec<McpSkillSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills_error: Option<String>,
    pub capabilities: McpCapabilities,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStateSnapshot {
    pub servers: Vec<McpServerSnapshot>,
    pub updated_at: String,
}

#[derive(Clone)]
struct McpServerMetadata {
    status: String,
    error: Option<String>,
    updated_at: Option<String>,
    tools: Vec<McpToolSummary>,
    resources: Vec<McpResourceSummary>,
    prompts: Vec<McpPromptSummary>,
    capabilities: McpCapabilities,
}

impl Default for McpServerMetadata {
    fn default() -> Self {
        Self {
            status: "disconnected".into(),
            error: None,
            updated_at: None,
            tools: Vec::new(),
            resources: Vec::new(),
            prompts: Vec::new(),
            capabilities: McpCapabilities {
                tools: false,
                resources: false,
                prompts: false,
                skills: false,
            },
        }
    }
}

/// Shared state for a legacy MCP SSE stream. The server publishes an
/// `endpoint` event asynchronously; JSON-RPC POSTs wait for it and receive
/// their responses back through the same long-lived event stream.
#[doc(hidden)]
pub struct LegacySseState {
    endpoint: Mutex<Option<String>>,
    endpoint_ready: Notify,
    pending: Mutex<BTreeMap<i64, oneshot::Sender<std::result::Result<Value, String>>>>,
}

impl LegacySseState {
    fn new() -> Self {
        Self {
            endpoint: Mutex::new(None),
            endpoint_ready: Notify::new(),
            pending: Mutex::new(BTreeMap::new()),
        }
    }
}

/// A connected MCP server. Stdio and streamable HTTP use request/response
/// JSON-RPC, while legacy SSE keeps a server event stream open and posts to
/// the endpoint the server advertises from that stream.
pub enum McpConnection {
    Stdio {
        name: String,
        display_name: String,
        #[allow(dead_code)]
        child: Mutex<Child>,
        sandbox: (sandbox::ProcessTree, sandbox::Guard),
        scratch: Option<tempfile::TempDir>,
        stdin: Mutex<tokio::process::ChildStdin>,
        reader: Mutex<BufReader<tokio::process::ChildStdout>>,
        modern: OnceLock<ModernProtocol>,
        next_id: AtomicI64,
        timeout: Duration,
    },
    Http {
        name: String,
        display_name: String,
        endpoint: String,
        client: reqwest::Client,
        next_id: AtomicI64,
        session_id: Mutex<Option<String>>,
        protocol_version: OnceLock<String>,
        modern: OnceLock<ModernProtocol>,
    },
    Sse {
        name: String,
        display_name: String,
        client: reqwest::Client,
        next_id: AtomicI64,
        timeout: Duration,
        state: Arc<LegacySseState>,
        cancel: watch::Sender<bool>,
    },
}

impl McpConnection {
    pub fn name(&self) -> &str {
        match self {
            McpConnection::Stdio { name, .. }
            | McpConnection::Http { name, .. }
            | McpConnection::Sse { name, .. } => name,
        }
    }

    pub fn display_name(&self) -> &str {
        match self {
            McpConnection::Stdio { display_name, .. }
            | McpConnection::Http { display_name, .. }
            | McpConnection::Sse { display_name, .. } => display_name,
        }
    }

    fn modern_slot(&self) -> Option<&OnceLock<ModernProtocol>> {
        match self {
            Self::Stdio { modern, .. } | Self::Http { modern, .. } => Some(modern),
            Self::Sse { .. } => None,
        }
    }

    fn modern_http(&self) -> Option<&ModernProtocol> {
        match self {
            Self::Http { modern, .. } => modern.get(),
            _ => None,
        }
    }

    async fn request(&self, method: &str, mut params: Value) -> Result<Value> {
        let modern = self.modern_slot().and_then(OnceLock::get);
        let stateless = modern.is_some() || method == modern::DISCOVER;
        if let Some(protocol) = modern {
            protocol.check_method(method)?;
        }
        if stateless {
            params["_meta"] = modern::metadata();
        }
        match self {
            McpConnection::Stdio {
                stdin,
                reader,
                next_id,
                timeout,
                ..
            } => {
                let mut stdin = stdin.lock().await;
                let id = next_id.fetch_add(1, Ordering::SeqCst);
                let req = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
                let mut line = serde_json::to_string(&req)?;
                line.push('\n');
                stdin.write_all(line.as_bytes()).await?;
                stdin.flush().await?;

                let mut reader = reader.lock().await;
                loop {
                    let raw = tokio::time::timeout(*timeout, reader.read_line_result())
                        .await
                        .map_err(|_| anyhow::anyhow!("mcp stdio timeout"))??;
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let value: Value = serde_json::from_str(trimmed).context("mcp stdio parse")?;
                    if value.get("id").and_then(Value::as_i64) == Some(id)
                        || (method == "initialize"
                            && value["id"].is_null()
                            && value.get("error").is_some())
                    {
                        return modern::response(method, stateless, id, value);
                    }
                }
            }
            McpConnection::Http {
                endpoint,
                client,
                next_id,
                session_id,
                protocol_version,
                ..
            } => {
                let id = next_id.fetch_add(1, Ordering::SeqCst);
                let req = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
                let mut request = client
                    .post(endpoint)
                    .header(
                        reqwest::header::ACCEPT,
                        "application/json, text/event-stream",
                    )
                    .json(&req);
                if stateless {
                    request = request
                        .header("mcp-protocol-version", modern::VERSION)
                        .header("mcp-method", method);
                    let field = match method {
                        "resources/read" => Some("uri"),
                        "tools/call" | "prompts/get" => Some("name"),
                        _ => None,
                    };
                    if let Some(field) = field {
                        let name = params[field].as_str().context("missing Mcp-Name source")?;
                        request = request.header("mcp-name", modern::header_value(name)?);
                        if method == "tools/call" {
                            request = request.headers(
                                modern
                                    .context("missing discovery")?
                                    .call_headers(name, &params["arguments"])?,
                            );
                        }
                    }
                } else {
                    if let Some(version) = protocol_version.get() {
                        request = request.header("mcp-protocol-version", version);
                    }
                    if let Some(session) = session_id.lock().await.clone() {
                        request = request.header("mcp-session-id", session);
                    }
                }
                let response = request
                    .send()
                    .await
                    .map_err(reqwest::Error::without_url)
                    .context("mcp http request")?;
                anyhow::ensure!(
                    !response.status().is_redirection(),
                    "MCP HTTP redirect denied"
                );
                let status = response.status().as_u16();
                if method == "initialize" && matches!(status, 400 | 404) {
                    // Some HTTP gateways reject missing protocol headers before
                    // they can parse JSON-RPC. Never retry auth, 5xx or network
                    // failures, or assume an ordinary 404 is a modern server.
                    let bytes = response.bytes().await.context("mcp initialize rejection")?;
                    let body = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
                    let error = &body["error"];
                    if (body["id"].is_null() || body["id"] == id)
                        && ((status == 400
                            && (error.is_null() || modern::rejects_initialize(error)))
                            || (status == 404 && error["code"] == -32601))
                    {
                        return Err(modern::HandshakeRejected.into());
                    }
                    bail!("mcp http response ({status}) while initializing");
                }
                let response = response
                    .error_for_status()
                    .map_err(reqwest::Error::without_url)
                    .context("mcp http response")?;
                if !stateless {
                    if let Some(session) = response
                        .headers()
                        .get("mcp-session-id")
                        .and_then(|value| value.to_str().ok())
                        .filter(|value| !value.trim().is_empty())
                    {
                        *session_id.lock().await = Some(session.to_string());
                    }
                }
                let is_sse = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .map(|value| value.to_ascii_lowercase().starts_with("text/event-stream"))
                    .unwrap_or(false);
                let value = if is_sse {
                    read_sse_response(response, id).await?
                } else {
                    response.json().await.context("mcp http parse")?
                };
                modern::response(method, stateless, id, value)
            }
            McpConnection::Sse {
                client,
                next_id,
                timeout,
                state,
                ..
            } => request_over_legacy_sse(client, next_id, *timeout, state, method, params).await,
        }
    }

    /// MCP requires the client to acknowledge a successful `initialize`
    /// response before it sends ordinary requests. Keep notifications separate
    /// from `request`: JSON-RPC notifications intentionally have no id and no
    /// response body to parse.
    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        match self {
            McpConnection::Stdio { stdin, .. } => {
                let mut stdin = stdin.lock().await;
                let notification = json!({
                    "jsonrpc": "2.0",
                    "method": method,
                    "params": params,
                });
                let mut line = serde_json::to_string(&notification)?;
                line.push('\n');
                stdin.write_all(line.as_bytes()).await?;
                stdin.flush().await?;
            }
            McpConnection::Http {
                endpoint,
                client,
                session_id,
                protocol_version,
                ..
            } => {
                let notification = json!({
                    "jsonrpc": "2.0",
                    "method": method,
                    "params": params,
                });
                let session = session_id.lock().await.clone();
                let mut request = client
                    .post(endpoint)
                    .header(
                        reqwest::header::ACCEPT,
                        "application/json, text/event-stream",
                    )
                    .json(&notification);
                if let Some(version) = protocol_version.get() {
                    request = request.header("mcp-protocol-version", version);
                }
                if let Some(session) = session {
                    request = request.header("mcp-session-id", session);
                }
                let response = request
                    .send()
                    .await
                    .map_err(reqwest::Error::without_url)
                    .context("mcp http notification")?
                    .error_for_status()
                    .map_err(reqwest::Error::without_url)
                    .context("mcp http notification response")?;
                anyhow::ensure!(
                    !response.status().is_redirection(),
                    "MCP HTTP redirect denied"
                );
                if let Some(session) = response
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|value| value.to_str().ok())
                    .filter(|value| !value.trim().is_empty())
                {
                    *session_id.lock().await = Some(session.to_string());
                }
            }
            McpConnection::Sse {
                client,
                timeout,
                state,
                ..
            } => notify_over_legacy_sse(client, *timeout, state, method, params).await?,
        }
        Ok(())
    }

    pub async fn initialize(&self) -> Result<Value> {
        let init = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": modern::capabilities(),
                    "clientInfo": modern::client_info(),
                }),
            )
            .await;
        let result = match init {
            Err(error) if error.is::<modern::HandshakeRejected>() => {
                let slot = self
                    .modern_slot()
                    .context("legacy SSE requires initialize")?;
                let discovered = self
                    .request(modern::DISCOVER, json!({}))
                    .await
                    .context("server/discover after rejected initialize")?;
                let protocol = ModernProtocol::from_discovery(&discovered)?;
                anyhow::ensure!(slot.set(protocol).is_ok(), "MCP protocol already selected");
                // No session, no notifications/initialized on this binding.
                return Ok(discovered);
            }
            other => other?,
        };
        if let Self::Http {
            protocol_version, ..
        } = self
        {
            if let Some(version) = result["protocolVersion"].as_str() {
                let _ = protocol_version.set(version.to_owned());
            }
        }
        self.notify("notifications/initialized", json!({})).await?;
        Ok(result)
    }

    pub async fn list_tools(&self) -> Result<Vec<McpTool>> {
        let result = self.request("tools/list", json!({})).await?;
        let mut out = Vec::new();
        if let Some(tools) = result.get("tools").and_then(Value::as_array) {
            for tool in tools {
                out.push(McpTool {
                    server: self.name().to_string(),
                    server_name: self.display_name().to_string(),
                    name: tool
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .into(),
                    description: tool
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .into(),
                    input_schema: tool
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object" })),
                    category: tool_metadata_string(tool, &["category"]),
                    tags: tool_metadata_tags(tool),
                    app_id: tool_metadata_string(tool, &["appId", "app_id"]),
                });
            }
        }
        if let Some(protocol) = self.modern_http() {
            protocol.filter_http_tools(&mut out);
        }
        Ok(out)
    }

    pub async fn call_tool(&self, tool: &str, args: Value) -> Result<Value> {
        if self
            .modern_http()
            .is_some_and(ModernProtocol::needs_tool_list)
        {
            self.list_tools().await?;
        }
        self.request("tools/call", json!({ "name": tool, "arguments": args }))
            .await
    }

    pub async fn list_resources(&self) -> Result<Vec<Value>> {
        let result = self.request("resources/list", json!({})).await?;
        Ok(result
            .get("resources")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default())
    }

    pub async fn read_resource(&self, uri: &str) -> Result<Value> {
        self.request("resources/read", json!({ "uri": uri })).await
    }

    pub async fn list_prompts(&self) -> Result<Vec<Value>> {
        let result = self.request("prompts/list", json!({})).await?;
        Ok(result
            .get("prompts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default())
    }

    pub async fn get_prompt(&self, name: &str, arguments: Value) -> Result<Value> {
        self.request(
            "prompts/get",
            json!({ "name": name, "arguments": arguments }),
        )
        .await
    }
}

impl Drop for McpConnection {
    fn drop(&mut self) {
        if let McpConnection::Sse { cancel, .. } = self {
            let _ = cancel.send(true);
        }
    }
}

async fn legacy_sse_endpoint(state: &LegacySseState, timeout: Duration) -> Result<String> {
    loop {
        // Register before inspecting state so an endpoint event cannot race
        // between the check and the wait.
        let notified = state.endpoint_ready.notified();
        if let Some(endpoint) = state.endpoint.lock().await.clone() {
            return Ok(endpoint);
        }
        tokio::time::timeout(timeout, notified)
            .await
            .map_err(|_| anyhow::anyhow!("mcp legacy SSE endpoint timeout"))?;
    }
}

async fn remove_legacy_pending(state: &LegacySseState, id: i64) {
    state.pending.lock().await.remove(&id);
}

fn rpc_result(value: Value) -> Result<Value> {
    if let Some(error) = value.get("error") {
        bail!("mcp error: {error}");
    }
    Ok(value.get("result").cloned().unwrap_or(Value::Null))
}

async fn request_over_legacy_sse(
    client: &reqwest::Client,
    next_id: &AtomicI64,
    timeout: Duration,
    state: &LegacySseState,
    method: &str,
    params: Value,
) -> Result<Value> {
    let id = next_id.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = oneshot::channel();
    state.pending.lock().await.insert(id, sender);

    let endpoint = match legacy_sse_endpoint(state, timeout).await {
        Ok(endpoint) => endpoint,
        Err(error) => {
            remove_legacy_pending(state, id).await;
            return Err(error);
        }
    };
    let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let response = match tokio::time::timeout(
        timeout,
        client
            .post(&endpoint)
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            )
            .json(&request)
            .send(),
    )
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            remove_legacy_pending(state, id).await;
            return Err(error.without_url()).context("mcp legacy SSE request");
        }
        Err(_) => {
            remove_legacy_pending(state, id).await;
            bail!("mcp legacy SSE request timeout");
        }
    };
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        remove_legacy_pending(state, id).await;
        bail!("mcp legacy SSE response ({status}): {body}");
    }

    // Some compatible servers reply directly to POST even when configured as
    // legacy SSE. Honor that response first; normative legacy servers return
    // 202/empty and deliver this JSON-RPC response through the GET stream.
    let direct_json = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_ascii_lowercase().starts_with("application/json"))
        .unwrap_or(false);
    if direct_json {
        let direct_body = tokio::time::timeout(timeout, response.bytes())
            .await
            .map_err(|_| anyhow::anyhow!("mcp legacy SSE direct response timeout"))?
            .context("read mcp SSE POST response")?;
        if let Ok(value) = serde_json::from_slice::<Value>(&direct_body) {
            if value.get("id").and_then(Value::as_i64) == Some(id) {
                remove_legacy_pending(state, id).await;
                return rpc_result(value);
            }
        }
    }

    match tokio::time::timeout(timeout, receiver).await {
        Ok(Ok(Ok(value))) => rpc_result(value),
        Ok(Ok(Err(error))) => bail!("mcp legacy SSE: {error}"),
        Ok(Err(_)) => bail!("mcp legacy SSE response channel closed"),
        Err(_) => {
            remove_legacy_pending(state, id).await;
            bail!("mcp legacy SSE response timeout");
        }
    }
}

async fn notify_over_legacy_sse(
    client: &reqwest::Client,
    timeout: Duration,
    state: &LegacySseState,
    method: &str,
    params: Value,
) -> Result<()> {
    let endpoint = legacy_sse_endpoint(state, timeout).await?;
    let notification = json!({ "jsonrpc": "2.0", "method": method, "params": params });
    let response = tokio::time::timeout(
        timeout,
        client
            .post(&endpoint)
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            )
            .json(&notification)
            .send(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("mcp legacy SSE notification timeout"))?
    .map_err(reqwest::Error::without_url)
    .context("mcp legacy SSE notification")?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        bail!("mcp legacy SSE notification response ({status}): {body}");
    }
    Ok(())
}

/// Keep at most a partial CRLF boundary to rescan. A resource event can
/// span thousands of chunks, so rescanning the entire buffer is quadratic.
fn sse_event_boundary(buffer: &[u8], cursor: &mut usize) -> Option<(usize, usize)> {
    for index in *cursor..buffer.len().saturating_sub(1) {
        if buffer[index..].starts_with(b"\n\n") {
            *cursor = 0;
            return Some((index, 2));
        }
        if buffer[index..].starts_with(b"\r\n\r\n") {
            *cursor = 0;
            return Some((index, 4));
        }
    }
    *cursor = buffer.len().saturating_sub(3);
    None
}

fn resolve_legacy_sse_endpoint(stream_url: &str, endpoint: &str) -> Result<String> {
    let endpoint = endpoint.trim();
    anyhow::ensure!(!endpoint.is_empty(), "mcp legacy SSE endpoint is empty");
    let stream = reqwest::Url::parse(stream_url).context("parse mcp legacy SSE stream URL")?;
    let target = stream
        .join(endpoint)
        .context("resolve mcp legacy SSE endpoint")?;
    // The POST carries the server's configured headers and tool arguments.
    // A dynamically advertised endpoint may only change the path/query.
    anyhow::ensure!(
        matches!(target.scheme(), "http" | "https")
            && target.origin() == stream.origin()
            && target.username().is_empty()
            && target.password().is_none()
            && target.fragment().is_none(),
        "MCP SSE endpoint outside the configured origin"
    );
    Ok(target.to_string())
}

async fn dispatch_legacy_sse_event(
    event: &[u8],
    stream_url: &str,
    state: &LegacySseState,
) -> Result<()> {
    let event = std::str::from_utf8(event).context("decode mcp legacy SSE event")?;
    let normalized = event.replace("\r\n", "\n");
    let mut event_name = "message";
    let mut data = Vec::new();
    for line in normalized.lines() {
        if line.starts_with(':') {
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            event_name = value.trim();
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start());
        }
    }
    let data = data.join("\n");
    if data.is_empty() || data == "[DONE]" {
        return Ok(());
    }
    if event_name == "endpoint" {
        let endpoint = resolve_legacy_sse_endpoint(stream_url, &data)?;
        *state.endpoint.lock().await = Some(endpoint);
        state.endpoint_ready.notify_waiters();
        return Ok(());
    }

    let value: Value = serde_json::from_str(&data).context("parse mcp legacy SSE JSON-RPC")?;
    let Some(id) = value.get("id").and_then(Value::as_i64) else {
        return Ok(());
    };
    if let Some(sender) = state.pending.lock().await.remove(&id) {
        let _ = sender.send(Ok(value));
    }
    Ok(())
}

async fn fail_legacy_sse_pending(state: &LegacySseState, message: String) {
    let pending = std::mem::take(&mut *state.pending.lock().await);
    for (_, sender) in pending {
        let _ = sender.send(Err(message.clone()));
    }
}

async fn read_legacy_sse_stream(
    response: reqwest::Response,
    stream_url: String,
    state: Arc<LegacySseState>,
    mut cancel: watch::Receiver<bool>,
) {
    let mut stream = response.bytes_stream();
    let mut buffer = Vec::new();
    let mut cursor = 0;
    let mut failure = "mcp legacy SSE stream closed".to_string();
    loop {
        tokio::select! {
            changed = cancel.changed() => {
                if changed.is_ok() && *cancel.borrow() {
                    return;
                }
                if changed.is_err() {
                    return;
                }
            }
            chunk = stream.next() => match chunk {
                Some(Ok(chunk)) => {
                    buffer.extend_from_slice(&chunk);
                    while let Some((index, boundary_length)) = sse_event_boundary(&buffer, &mut cursor) {
                        let event: Vec<u8> = buffer.drain(..index).collect();
                        buffer.drain(..boundary_length);
                        if let Err(error) = dispatch_legacy_sse_event(&event, &stream_url, &state).await {
                            tracing::warn!(error = %error, "mcp legacy SSE event ignored");
                        }
                    }
                }
                Some(Err(error)) => {
                    failure = format!("mcp legacy SSE stream error: {error}");
                    break;
                }
                None => break,
            }
        }
    }
    fail_legacy_sse_pending(&state, failure).await;
}

const LOGIN_SHELL_PATH_MARKER: &str = "__WORLDBASE_PATH__";
const LOGIN_SHELL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

fn is_bare_command(target: &str) -> bool {
    !target.chars().any(std::path::is_separator)
}

/// Extract the PATH echoed by the login-shell probe. Shell rc files may print
/// banners or warnings, so the value is delimited by markers instead of being
/// read from the whole stdout.
fn parse_login_shell_path(stdout: &str) -> Option<String> {
    let start = stdout.find(LOGIN_SHELL_PATH_MARKER)? + LOGIN_SHELL_PATH_MARKER.len();
    let end = stdout[start..].find(LOGIN_SHELL_PATH_MARKER)? + start;
    let path = stdout[start..end].trim();
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

/// Keep the current PATH order (an explicit `env.PATH` from the server config
/// or the Electron-bundled runtime dir must stay first) and append every
/// login-shell directory that is not already present.
fn merge_path_entries(current: Option<&str>, login_shell_path: &str) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for source in [current.unwrap_or_default(), login_shell_path] {
        for entry in std::env::split_paths(source) {
            let entry = entry.to_string_lossy().to_string();
            if entry.is_empty() || !seen.insert(entry.clone()) {
                continue;
            }
            entries.push(entry);
        }
    }
    let separator = if cfg!(windows) { ";" } else { ":" };
    entries.join(separator)
}

/// Resolve the PATH the user's interactive login shell exports. Desktop
/// launchers (Finder, Dock, `.desktop` files) start the harness with a
/// minimal PATH that omits Homebrew / nvm / volta / uv directories, so a bare
/// `npx` or `uvx` MCP command is not found even though it runs fine from a
/// terminal. Probed once per process and cached, including a failed probe.
#[cfg(unix)]
async fn login_shell_path() -> Option<String> {
    static CACHE: tokio::sync::OnceCell<Option<String>> = tokio::sync::OnceCell::const_new();
    CACHE
        .get_or_init(|| async {
            let shell = std::env::var("SHELL")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "/bin/sh".to_string());
            let is_fish = std::path::Path::new(&shell)
                .file_name()
                .map(|name| name == "fish")
                .unwrap_or(false);
            let script = if is_fish {
                format!(
                    "printf '{m}%s{m}' (string join ':' $PATH)",
                    m = LOGIN_SHELL_PATH_MARKER
                )
            } else {
                format!("printf '{m}%s{m}' \"$PATH\"", m = LOGIN_SHELL_PATH_MARKER)
            };
            let scratch = tempfile::tempdir().ok()?;
            let mut command = Command::new(&shell);
            command.current_dir(scratch.path()).args(["-ilc", &script]);
            let _sandbox = sandbox::confine(&mut command, scratch.path(), Profile::ReadOnly).ok()?;
            #[cfg(unix)]
            command.process_group(0);
            let child = command
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn().ok()?;
            let _tree = sandbox::ProcessTree::new(child.id());
            match tokio::time::timeout(LOGIN_SHELL_PROBE_TIMEOUT, child.wait_with_output()).await {
                Ok(Ok(output)) => {
                    let resolved =
                        parse_login_shell_path(&String::from_utf8_lossy(&output.stdout));
                    if resolved.is_none() {
                        tracing::warn!(shell = %shell, "mcp login shell PATH probe returned no PATH");
                    }
                    resolved
                }
                Ok(Err(error)) => {
                    tracing::warn!(shell = %shell, error = %error, "mcp login shell PATH probe failed");
                    None
                }
                Err(_) => {
                    tracing::warn!(shell = %shell, "mcp login shell PATH probe timed out");
                    None
                }
            }
        })
        .await
        .clone()
}

#[cfg(not(unix))]
async fn login_shell_path() -> Option<String> {
    None
}

/// MCP configurations are not tied to a chat workspace. Only an explicit
/// absolute directory grants the server a root; otherwise use a fresh, empty
/// directory for this connection, never the Electron/harness working directory.
fn stdio_workspace(config: &McpServerConfig) -> Result<(PathBuf, Option<tempfile::TempDir>)> {
    let Some(cwd) = config.cwd.as_deref().filter(|cwd| !cwd.trim().is_empty()) else {
        let scratch = tempfile::Builder::new()
            .prefix("worldbase-mcp-")
            .tempdir()?;
        return Ok((scratch.path().canonicalize()?, Some(scratch)));
    };
    let cwd = Path::new(cwd);
    anyhow::ensure!(cwd.is_absolute(), "MCP working directory must be absolute");
    let root = sandbox::validate_root(cwd).context("invalid MCP working directory")?;
    Ok((root, None))
}

fn stdio_program(target: &str, path: &str) -> Option<PathBuf> {
    for dir in std::env::split_paths(path).filter(|dir| dir.is_absolute()) {
        let candidate = dir.join(target);
        #[cfg(windows)]
        if candidate.extension().is_none() {
            for suffix in ["exe", "cmd", "bat"] {
                let executable = candidate.with_extension(suffix);
                if executable.is_file() {
                    return Some(executable);
                }
            }
        }
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Resolve a bare program before wrapping it. Once the sandbox launcher has
/// started, a missing program can no longer be detected as a spawn error.
async fn build_stdio_command(config: &McpServerConfig, root: &Path) -> Result<Command> {
    let mut path = config
        .env
        .get("PATH")
        .cloned()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    let program = if is_bare_command(&config.target) {
        let mut program = stdio_program(&config.target, &path);
        if program.is_none() {
            if let Some(login) = login_shell_path().await {
                path = merge_path_entries(Some(&path), &login);
                program = stdio_program(&config.target, &path);
            }
        }
        program.with_context(|| format!("spawn mcp server {}: command not found. Install it or use an absolute path; searched PATH={path}", config.target))?
    } else {
        root.join(&config.target)
    };
    let mut command = Command::new(program);
    // Explicitly configured credentials belong to just this server. Never
    // overlay them on the host environment (which may contain provider keys).
    command
        .current_dir(root)
        .args(&config.args)
        .env_clear()
        .envs(&config.env)
        .env("PATH", path);
    Ok(command)
}

async fn spawn_stdio_server(
    config: &McpServerConfig,
) -> Result<(
    Child,
    (sandbox::ProcessTree, sandbox::Guard),
    Option<tempfile::TempDir>,
)> {
    let (root, scratch) = stdio_workspace(config)?;
    let mut command = build_stdio_command(config, &root).await?;
    let sandbox = sandbox::confine(&mut command, &root, Profile::Mcp)?;
    #[cfg(unix)]
    command.process_group(0);
    let child = command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("spawn mcp server {}", config.target))?;
    let tree = sandbox::ProcessTree::new(child.id());
    Ok((child, (tree, sandbox), scratch))
}

fn remote_client(config: &McpServerConfig) -> Result<reqwest::ClientBuilder> {
    let target = reqwest::Url::parse(&config.target).context("parse MCP server URL")?;
    anyhow::ensure!(
        matches!(target.scheme(), "http" | "https")
            && target.host_str().is_some()
            && target.username().is_empty()
            && target.password().is_none()
            && target.fragment().is_none(),
        "invalid MCP server URL"
    );
    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in &config.headers {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .with_context(|| format!("invalid MCP header name: {name}"))?;
        anyhow::ensure!(
            name != reqwest::header::HOST,
            "MCP cannot override the configured host"
        );
        let mut value = reqwest::header::HeaderValue::from_str(value)
            .with_context(|| format!("invalid MCP header value for {name}"))?;
        value.set_sensitive(true);
        headers.insert(name, value);
    }
    Ok(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .default_headers(headers))
}

pub async fn connect(config: &McpServerConfig) -> Result<Arc<McpConnection>> {
    let display_name = config.display_name_or_id();
    match config.transport.as_str() {
        "stdio" => {
            let (mut child, sandbox, scratch) = spawn_stdio_server(config).await?;
            let stdin = child.stdin.take().context("mcp stdin")?;
            let stdout = child.stdout.take().context("mcp stdout")?;
            Ok(Arc::new(McpConnection::Stdio {
                name: config.name.clone(),
                display_name,
                child: Mutex::new(child),
                sandbox,
                scratch,
                stdin: Mutex::new(stdin),
                reader: Mutex::new(BufReader::new(stdout)),
                modern: OnceLock::new(),
                next_id: AtomicI64::new(1),
                timeout: config.timeout(),
            }))
        }
        // Streamable HTTP servers accept direct POST JSON-RPC and may return
        // either JSON or an SSE response body for an individual request.
        "http" | "streamable-http" => {
            let client = remote_client(config)?
                .timeout(config.timeout())
                .build()
                .context("build mcp http client")?;
            Ok(Arc::new(McpConnection::Http {
                name: config.name.clone(),
                display_name,
                endpoint: config.target.clone(),
                client,
                next_id: AtomicI64::new(1),
                session_id: Mutex::new(None),
                protocol_version: OnceLock::new(),
                modern: OnceLock::new(),
            }))
        }
        "sse" => {
            // Do not set a Client-wide timeout here: reqwest applies it until
            // the response body closes, while a legacy SSE body is expected
            // to stay open for the entire MCP connection. The initial GET
            // handshake and every POST are bounded separately below.
            let client = remote_client(config)?
                .connect_timeout(config.timeout())
                .build()
                .context("build mcp legacy SSE client")?;
            let response = tokio::time::timeout(
                config.timeout(),
                client
                    .get(&config.target)
                    .header(reqwest::header::ACCEPT, "text/event-stream")
                    .send(),
            )
            .await
            .map_err(|_| anyhow::anyhow!("open mcp legacy SSE stream timeout"))?
            .map_err(reqwest::Error::without_url)
            .context("open mcp legacy SSE stream")?
            .error_for_status()
            .map_err(reqwest::Error::without_url)
            .context("mcp legacy SSE stream response")?;
            anyhow::ensure!(response.status().is_success(), "MCP SSE redirect denied");
            let is_sse = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.to_ascii_lowercase().starts_with("text/event-stream"))
                .unwrap_or(false);
            anyhow::ensure!(
                is_sse,
                "mcp legacy SSE endpoint did not return text/event-stream"
            );

            let state = Arc::new(LegacySseState::new());
            let (cancel, receiver) = watch::channel(false);
            tokio::spawn(read_legacy_sse_stream(
                response,
                config.target.clone(),
                state.clone(),
                receiver,
            ));
            Ok(Arc::new(McpConnection::Sse {
                name: config.name.clone(),
                display_name,
                client,
                next_id: AtomicI64::new(1),
                timeout: config.timeout(),
                state,
                cancel,
            }))
        }
        other => bail!("unknown mcp transport: {other}"),
    }
}

/// Streamable HTTP may send a JSON-RPC response as one or more SSE events
/// instead of a standalone JSON response. Extract the matching response ID
/// while intentionally ignoring notifications and keep-alive comments.
async fn read_sse_response(response: reqwest::Response, request_id: i64) -> Result<Value> {
    let mut stream = response.bytes_stream();
    let mut pending = Vec::new();
    let mut cursor = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("mcp sse response")?;
        // A UTF-8 character can span packets. Lossy per-chunk conversion
        // corrupts resource text and breaks the skill manifest digest.
        pending.extend_from_slice(&chunk);
        while let Some((index, length)) = sse_event_boundary(&pending, &mut cursor) {
            let event = std::str::from_utf8(&pending[..index]).context("mcp SSE UTF-8")?;

            let data = event
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim_start)
                .collect::<Vec<_>>()
                .join("\n");
            pending.drain(..index + length);
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let value: Value = serde_json::from_str(&data).context("mcp sse JSON-RPC parse")?;
            if value.get("id").and_then(Value::as_i64) == Some(request_id) {
                return Ok(value);
            }
        }
    }
    bail!("mcp SSE stream ended before response {request_id}")
}

/// The connection, metadata and skills are owned by a single configuration.
/// Disconnect/reload swaps the entire slot so in-flight discovery can never
/// publish an old server's manifest under a new connection with the same ID.
struct Server {
    config: McpServerConfig,
    metadata: Mutex<McpServerMetadata>,
    session: OnceCell<Session>,
}

struct Session {
    connection: Arc<McpConnection>,
    skills: Option<SkillCatalog>,
}

impl Server {
    fn new(config: McpServerConfig, metadata: McpServerMetadata) -> Self {
        Self {
            config,
            metadata: Mutex::new(metadata),
            session: OnceCell::new(),
        }
    }

    async fn connect(&self) -> Result<&Session> {
        anyhow::ensure!(self.config.enabled, "mcp server is disabled");
        self.session
            .get_or_try_init(|| async {
                let open: Result<_> = async {
                    let connection = connect(&self.config).await?;
                    let init = connection.initialize().await?;
                    let skills = SkillCatalog::discover(&connection, &init).await;
                    Ok(Session { connection, skills })
                }
                .await;
                let mut metadata = self.metadata.lock().await;
                metadata.updated_at = Some(worldbase_protocol::event::now_rfc3339());
                match &open {
                    Ok(_) => {
                        metadata.status = "connected".into();
                        metadata.error = None;
                    }
                    Err(error) => {
                        metadata.status = "error".into();
                        metadata.error = Some(format!("{error:#}"));
                    }
                }
                open
            })
            .await
    }

    async fn refresh(&self) {
        let already_connected = self.session.initialized();
        let Ok(session) = self.connect().await else {
            return; // connect records the error for Settings.
        };
        if already_connected {
            if let Some(skills) = &session.skills {
                skills.refresh(&session.connection).await;
            }
        }
        let tools = session.connection.list_tools().await;
        let resources = session.connection.list_resources().await;
        let prompts = session.connection.list_prompts().await;
        let mut metadata = self.metadata.lock().await;
        metadata.updated_at = Some(worldbase_protocol::event::now_rfc3339());
        metadata.capabilities.tools = tools.is_ok();
        metadata.capabilities.resources = resources.is_ok();
        metadata.capabilities.prompts = prompts.is_ok();
        metadata.tools = tools.unwrap_or_default().iter().map(tool_summary).collect();
        metadata.resources = resources
            .unwrap_or_default()
            .iter()
            .filter_map(resource_summary)
            .collect();
        metadata.prompts = prompts
            .unwrap_or_default()
            .iter()
            .filter_map(prompt_summary)
            .collect();
    }

    fn skills(&self) -> Option<&SkillCatalog> {
        self.session.get()?.skills.as_ref()
    }

    async fn snapshot(&self) -> McpServerSnapshot {
        let mut metadata = self.metadata.lock().await.clone();
        let (skills, skills_error) = if let Some(catalog) = self.skills() {
            metadata.capabilities.resources = true;
            metadata.capabilities.skills = true;
            catalog.snapshot().await
        } else {
            (Vec::new(), None)
        };
        McpServerSnapshot {
            id: self.config.name.clone(),
            name: self.config.display_name_or_id(),
            enabled: self.config.enabled,
            transport: self.config.transport.clone(),
            status: metadata.status,
            error: metadata.error,
            updated_at: metadata.updated_at,
            tools: metadata.tools,
            resources: metadata.resources,
            prompts: metadata.prompts,
            skills,
            skills_error,
            capabilities: metadata.capabilities,
        }
    }
}

/// A direct RPC must approve the same endpoint that receives the call.
/// Pin the configured server before showing a prompt, without connecting.
pub struct PendingCall {
    server: Arc<Server>,
    tool: String,
    args: Value,
}

impl PendingCall {
    pub fn permission_args(&self) -> Value {
        let config = &self.server.config;
        json!({"server":config.name,"transport":config.transport,"tool":self.tool,"arguments":self.args})
    }
}

/// Lazily connects only the configured servers needed by discovery/execution.
/// A single OnceCell coalesces simultaneous Settings and chat handshakes.
#[derive(Default)]
pub struct McpManager {
    servers: Mutex<Vec<Arc<Server>>>,
}

impl McpManager {
    pub async fn configure(&self, configs: Vec<McpServerConfig>) {
        // As in Electron Settings, the first occurrence owns each origin ID.
        let mut seen = BTreeSet::new();
        *self.servers.lock().await = configs
            .into_iter()
            .filter(|config| seen.insert(config.name.clone()))
            .map(|config| Arc::new(Server::new(config, McpServerMetadata::default())))
            .collect();
    }

    async fn configured_server(&self, id: &str) -> Result<Arc<Server>> {
        self.servers
            .lock()
            .await
            .iter()
            .find(|server| server.config.name == id)
            .cloned()
            .context("mcp server not configured")
    }

    async fn ensure_current(&self, server: &Arc<Server>) -> Result<()> {
        let current = self.configured_server(&server.config.name).await?;
        anyhow::ensure!(
            Arc::ptr_eq(&current, server),
            "MCP server disconnected or changed"
        );
        Ok(())
    }

    async fn connection_for(&self, id: &str) -> Result<Arc<McpConnection>> {
        let server = self.configured_server(id).await?;
        let session = server.connect().await?;
        self.ensure_current(&server).await?;
        Ok(session.connection.clone())
    }

    async fn selected_servers(&self, allowed: Option<&BTreeSet<String>>) -> Vec<Arc<Server>> {
        self.servers
            .lock()
            .await
            .iter()
            .filter(|server| {
                server.config.enabled && allowed.is_none_or(|ids| ids.contains(&server.config.name))
            })
            .cloned()
            .collect()
    }

    /// Only previously discovered entries. No reads, connections or tool calls.
    pub async fn skills_for(
        &self,
        allowed: Option<&BTreeSet<String>>,
    ) -> Vec<(String, McpSkillSummary)> {
        let mut entries = Vec::new();
        for server in self.selected_servers(allowed).await {
            if let Some(skills) = server.skills() {
                let (summaries, _) = skills.snapshot().await;
                entries.extend(
                    summaries
                        .into_iter()
                        .map(|skill| (server.config.name.clone(), skill)),
                );
            }
        }
        entries
    }

    /// Explicit URIs may refer to skills that the server does not enumerate.
    pub async fn get_skill(&self, server: &str, uri: &str) -> Result<McpSkillSummary> {
        let server = self.configured_server(server).await?;
        let session = server.connect().await?;
        self.ensure_current(&server).await?;
        let catalog = session
            .skills
            .as_ref()
            .context("server does not advertise MCP skills")?;
        let summary = catalog.get(&session.connection, uri).await?;
        self.ensure_current(&server).await?;
        Ok(summary)
    }

    /// Preview a file from the currently connected server's latest manifest.
    pub async fn read_skill_file(
        &self,
        server: &str,
        uri: &str,
        relative_path: &str,
    ) -> Result<String> {
        self.read_skill(server, uri, relative_path, None).await
    }

    /// Refuse to read under a different manifest than the one selected for a run.
    pub async fn read_skill_file_at(
        &self,
        server: &str,
        uri: &str,
        relative_path: &str,
        revision: &str,
    ) -> Result<String> {
        self.read_skill(server, uri, relative_path, Some(revision))
            .await
    }

    async fn read_skill(
        &self,
        server: &str,
        uri: &str,
        path: &str,
        revision: Option<&str>,
    ) -> Result<String> {
        let server = self.configured_server(server).await?;
        let session = server
            .session
            .get()
            .context("MCP server is not connected")?;
        let catalog = session
            .skills
            .as_ref()
            .context("server does not advertise MCP skills")?;
        let text = catalog
            .read(&session.connection, uri, path, revision)
            .await?;
        self.ensure_current(&server).await?;
        Ok(text)
    }

    pub async fn list_server_info(&self, allowed: Option<&BTreeSet<String>>) -> Vec<McpServerInfo> {
        self.state_snapshot()
            .await
            .servers
            .into_iter()
            .filter(|server| {
                allowed
                    .map(|allowed| allowed.contains(&server.id))
                    .unwrap_or(true)
            })
            .map(|server| McpServerInfo {
                id: server.id,
                name: server.name,
                enabled: server.enabled,
                transport: server.transport,
                status: server.status,
            })
            .collect()
    }

    pub async fn list_tools(&self) -> Vec<McpTool> {
        self.list_tools_for(None).await
    }

    pub async fn list_tools_for(&self, allowed: Option<&BTreeSet<String>>) -> Vec<McpTool> {
        let mut tools = Vec::new();
        for server in self.selected_servers(allowed).await {
            let name = &server.config.name;
            let session = match server.connect().await {
                Ok(session) => session,
                Err(error) => {
                    tracing::warn!(server = %name, error = %error, "mcp connect failed");
                    continue;
                }
            };
            let discovered = session.connection.list_tools().await;
            if self.ensure_current(&server).await.is_err() {
                continue;
            }
            let mut metadata = server.metadata.lock().await;
            metadata.updated_at = Some(worldbase_protocol::event::now_rfc3339());
            metadata.capabilities.tools = discovered.is_ok();
            match discovered {
                Ok(discovered) => {
                    metadata.tools = discovered.iter().map(tool_summary).collect();
                    tools.extend(discovered);
                }
                Err(error) => {
                    // A resources-only server remains connected and may serve skills.
                    metadata.tools.clear();
                    tracing::debug!(server = %name, error = %error, "mcp tools/list unsupported or unavailable");
                }
            }
        }
        tools
    }

    pub async fn prepare_call(
        &self,
        id: &str,
        tool: &str,
        args: Value,
        desktop: bool,
    ) -> Result<PendingCall> {
        let server = self.configured_server(id).await?;
        anyhow::ensure!(server.config.enabled, "MCP server disabled");
        anyhow::ensure!(
            desktop
                || matches!(
                    server.config.transport.as_str(),
                    "http" | "streamable-http" | "sse"
                ),
            "local MCP unavailable on this device"
        );
        Ok(PendingCall {
            server,
            tool: tool.to_owned(),
            args,
        })
    }

    pub async fn run_approved_call(&self, pending: PendingCall) -> Result<Value> {
        self.ensure_current(&pending.server).await?;
        let session = pending.server.connect().await?;
        self.ensure_current(&pending.server).await?;
        session
            .connection
            .call_tool(&pending.tool, pending.args)
            .await
    }

    pub async fn call_tool(&self, server: &str, tool: &str, args: Value) -> Result<Value> {
        self.connection_for(server)
            .await?
            .call_tool(tool, args)
            .await
    }

    pub async fn list_resources(&self, server: &str) -> Result<Vec<Value>> {
        self.connection_for(server).await?.list_resources().await
    }

    pub async fn read_resource(&self, server: &str, uri: &str) -> Result<Value> {
        self.connection_for(server).await?.read_resource(uri).await
    }

    pub async fn list_prompts(&self, server: &str) -> Result<Vec<Value>> {
        self.connection_for(server).await?.list_prompts().await
    }

    pub async fn get_prompt(&self, server: &str, name: &str, arguments: Value) -> Result<Value> {
        self.connection_for(server)
            .await?
            .get_prompt(name, arguments)
            .await
    }

    /// Discovery errors stay local to one server and one optional capability.
    pub async fn refresh_server(&self, server: &str) -> Result<McpServerSnapshot> {
        let selected = self.configured_server(server).await?;
        if selected.config.enabled {
            selected.refresh().await;
        }
        Ok(self.configured_server(server).await?.snapshot().await)
    }

    pub async fn refresh_enabled(&self) -> McpStateSnapshot {
        let servers = self.selected_servers(None).await;
        futures::future::join_all(servers.iter().map(|server| server.refresh())).await;
        self.state_snapshot().await
    }

    /// Keep the prior tool/resource metadata for Settings, but forget all
    /// skill manifests and trust state as soon as the session ends.
    pub async fn disconnect_server(&self, server: &str) -> Result<McpServerSnapshot> {
        let mut servers = self.servers.lock().await;
        let slot = servers
            .iter_mut()
            .find(|slot| slot.config.name == server)
            .context("mcp server not configured")?;
        let mut metadata = slot.metadata.lock().await.clone();
        metadata.status = "disconnected".into();
        metadata.error = None;
        *slot = Arc::new(Server::new(slot.config.clone(), metadata));
        Ok(slot.snapshot().await)
    }

    pub async fn state_snapshot(&self) -> McpStateSnapshot {
        let configured = self.servers.lock().await.clone();
        let mut servers = Vec::with_capacity(configured.len());
        for server in configured {
            servers.push(server.snapshot().await);
        }
        servers.sort_by(|left, right| left.name.cmp(&right.name));
        McpStateSnapshot {
            servers,
            updated_at: worldbase_protocol::event::now_rfc3339(),
        }
    }

    pub async fn server_names(&self) -> Vec<String> {
        self.selected_servers(None)
            .await
            .iter()
            .map(|server| server.config.name.clone())
            .collect()
    }
}

/// Read an optional metadata string from the tool payload, accepting both the
/// top-level MCP extension and the standard `_meta` escape hatch.
fn tool_metadata_string(tool: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        tool.get(*key)
            .or_else(|| tool.get("_meta").and_then(|meta| meta.get(*key)))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
    })
}

/// Merge top-level and `_meta` tags while preserving order and de-duplicating.
fn tool_metadata_tags(tool: &Value) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    for source in [Some(tool), tool.get("_meta")].into_iter().flatten() {
        let Some(values) = source.get("tags").and_then(Value::as_array) else {
            continue;
        };
        for value in values {
            let Some(tag) = value.as_str().map(str::trim).filter(|tag| !tag.is_empty()) else {
                continue;
            };
            if !tags.iter().any(|existing| existing == tag) {
                tags.push(tag.to_string());
            }
        }
    }
    tags
}

fn tool_summary(tool: &McpTool) -> McpToolSummary {
    let schema = if tool.input_schema.is_object() {
        tool.input_schema.clone()
    } else {
        json!({ "type": "object", "properties": {}, "additionalProperties": true })
    };
    let description = if tool.description.trim().is_empty() {
        tool.name.clone()
    } else {
        tool.description.clone()
    };
    McpToolSummary {
        name: tool.name.clone(),
        local_name: build_local_tool_name(&tool.server, &tool.name),
        description: format!("[MCP:{}] {description}", tool.server_name),
        input_schema: schema,
        category: tool.category.clone(),
        tags: tool.tags.clone(),
        app_id: tool.app_id.clone(),
    }
}

fn resource_summary(value: &Value) -> Option<McpResourceSummary> {
    let uri = value.get("uri")?.as_str()?.trim();
    if uri.is_empty() {
        return None;
    }
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(uri)
        .to_string();
    Some(McpResourceSummary {
        uri: uri.to_string(),
        name,
        description: optional_nonempty_string(value, "description"),
        mime_type: optional_nonempty_string(value, "mimeType"),
    })
}

fn prompt_summary(value: &Value) -> Option<McpPromptSummary> {
    let name = value.get("name")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let arguments = value
        .get("arguments")
        .and_then(Value::as_array)
        .map(|arguments| {
            arguments
                .iter()
                .filter_map(|argument| {
                    let name = argument.get("name")?.as_str()?.trim();
                    if name.is_empty() {
                        return None;
                    }
                    Some(McpPromptArgumentSummary {
                        name: name.to_string(),
                        description: optional_nonempty_string(argument, "description"),
                        required: argument.get("required").and_then(Value::as_bool),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(McpPromptSummary {
        name: name.to_string(),
        description: optional_nonempty_string(value, "description").unwrap_or_default(),
        arguments,
    })
}

fn optional_nonempty_string(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// Match Electron's `mcp__...` dynamic tool name exactly. This is public so
/// the Rust tool registry and the Settings snapshot cannot drift apart.
pub fn build_local_tool_name(server: &str, remote_name: &str) -> String {
    let server_segment = sanitize_tool_segment(server, 14);
    let tool_segment = sanitize_tool_segment(remote_name, 28);
    let hash = simple_tool_hash(&format!("{server}:{remote_name}"));
    format!(
        "mcp__{server_segment}__{tool_segment}__{}",
        &hash[..hash.len().min(6)]
    )
    .chars()
    .take(64)
    .collect()
}

fn sanitize_tool_segment(value: &str, max_len: usize) -> String {
    let mut output = String::new();
    let mut in_invalid_run = false;
    for ch in value.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            output.push(ch);
            in_invalid_run = false;
        } else if !in_invalid_run {
            output.push('_');
            in_invalid_run = true;
        }
    }
    let output = output.trim_matches('_');
    let output: String = output.chars().take(max_len).collect();
    if output.is_empty() {
        "tool".into()
    } else {
        output
    }
}

fn simple_tool_hash(value: &str) -> String {
    let mut hash = 0i32;
    for code_unit in value.encode_utf16() {
        hash = hash
            .wrapping_shl(5)
            .wrapping_sub(hash)
            .wrapping_add(code_unit as i32);
    }
    let mut value = (hash as i64).abs();
    if value == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while value > 0 {
        let digit = (value % 36) as u8;
        out.push(if digit < 10 {
            (b'0' + digit) as char
        } else {
            (b'a' + digit - 10) as char
        });
        value /= 36;
    }
    out.iter().rev().collect()
}

trait ReadLineResult {
    async fn read_line_result(&mut self) -> Result<String>;
}

impl ReadLineResult for BufReader<tokio::process::ChildStdout> {
    async fn read_line_result(&mut self) -> Result<String> {
        let mut line = String::new();
        let count = self.read_line(&mut line).await?;
        if count == 0 {
            bail!("mcp stdio closed");
        }
        Ok(line)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    pub(super) async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut buffer = Vec::new();
        let mut body_length = None;
        loop {
            let mut chunk = [0u8; 4096];
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(
                count > 0,
                "HTTP client closed request before headers completed"
            );
            buffer.extend_from_slice(&chunk[..count]);
            if let Some(header_end) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                if body_length.is_none() {
                    let headers = String::from_utf8_lossy(&buffer[..header_end]);
                    body_length = headers
                        .lines()
                        .find_map(|line| {
                            line.strip_prefix("content-length:")
                                .or_else(|| line.strip_prefix("Content-Length:"))
                        })
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .or(Some(0));
                }
                let expected = header_end + 4 + body_length.unwrap_or(0);
                if buffer.len() >= expected {
                    return String::from_utf8(buffer).unwrap();
                }
            }
        }
    }

    #[test]
    fn login_shell_path_probe_output_is_delimited_by_markers() {
        let stdout = format!(
            "banner\n{m}/opt/homebrew/bin:/usr/bin{m}\ntrailing",
            m = LOGIN_SHELL_PATH_MARKER
        );
        assert_eq!(
            parse_login_shell_path(&stdout).as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(parse_login_shell_path(""), None);
        assert_eq!(
            parse_login_shell_path(&format!("{m}/usr/bin", m = LOGIN_SHELL_PATH_MARKER)),
            None
        );
        assert_eq!(
            parse_login_shell_path(&format!("{m}  {m}", m = LOGIN_SHELL_PATH_MARKER)),
            None
        );
    }

    #[test]
    fn merged_path_keeps_current_order_and_appends_login_entries_once() {
        let merged = merge_path_entries(
            Some("/tmp/runtime:/usr/bin"),
            "/opt/homebrew/bin:/usr/bin:/Users/me/n/bin:/opt/homebrew/bin",
        );
        assert_eq!(
            merged,
            "/tmp/runtime:/usr/bin:/opt/homebrew/bin:/Users/me/n/bin"
        );
        assert_eq!(
            merge_path_entries(None, ":/usr/local/bin::/usr/bin"),
            "/usr/local/bin:/usr/bin"
        );
    }

    #[test]
    fn bare_commands_are_distinguished_from_paths() {
        assert!(is_bare_command("npx"));
        assert!(!is_bare_command("./server"));
        assert!(!is_bare_command("/usr/local/bin/npx"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn missing_stdio_command_reports_not_found_with_searched_path() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "name": "missing",
            "transport": "stdio",
            "target": "worldbase-definitely-missing-mcp-command",
            "env": { "PATH": "/nonexistent-worldbase-dir" }
        }))
        .unwrap();
        let error = spawn_stdio_server(&config)
            .await
            .err()
            .expect("spawn must fail");
        let message = format!("{error:#}");
        assert!(
            message.contains("spawn mcp server worldbase-definitely-missing-mcp-command"),
            "{message}"
        );
        assert!(message.contains("command not found"), "{message}");
        assert!(message.contains("/nonexistent-worldbase-dir"), "{message}");
    }

    #[tokio::test]
    async fn stdio_uses_a_private_root_and_only_configured_environment() {
        let mut config: McpServerConfig = serde_json::from_value(json!({
            "name": "private",
            "transport": "stdio",
            "target": "./server",
            "env": {"SERVICE_CREDENTIAL": "explicit"}
        }))
        .unwrap();
        let (root, scratch) = stdio_workspace(&config).unwrap();
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
        let command = build_stdio_command(&config, &root).await.unwrap();
        let env: BTreeMap<_, _> = command.as_std().get_envs().collect();
        assert_eq!(env.len(), 2);
        assert!(env.contains_key(std::ffi::OsStr::new("PATH")));
        assert!(env.contains_key(std::ffi::OsStr::new("SERVICE_CREDENTIAL")));
        assert_eq!(command.as_std().get_current_dir(), Some(root.as_path()));
        drop(scratch);
        assert!(!root.exists());
        config.cwd = Some(".".into());
        assert!(stdio_workspace(&config).is_err());
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            config.cwd = Some(home.to_string_lossy().into_owned());
            assert!(stdio_workspace(&config).is_err());
        }
    }

    #[test]
    fn legacy_sse_accepts_only_same_origin_post_targets() {
        let stream = "https://mcp.example.test/events";
        assert_eq!(
            resolve_legacy_sse_endpoint(stream, "/rpc?session=42").unwrap(),
            "https://mcp.example.test/rpc?session=42"
        );
        assert!(resolve_legacy_sse_endpoint(stream, "https://mcp.example.test:443/rpc").is_ok());
        for target in [
            "//other.example.test/rpc",
            "http://mcp.example.test/rpc",
            "https://mcp.example.test:8443/rpc",
            "https://someone@mcp.example.test/rpc",
            "file:///local",
        ] {
            assert!(
                resolve_legacy_sse_endpoint(stream, target).is_err(),
                "{target}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_server_can_read_project_and_use_its_own_pipes_but_cannot_write_or_read_secrets()
    {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("document"), "allowed").unwrap();
        std::fs::write(root.join(".env"), "private").unwrap();
        std::fs::write(dir.path().join("sibling"), "private").unwrap();
        let config: McpServerConfig = serde_json::from_value(json!({
            "name": "sandbox",
            "transport": "stdio",
            "target": "/bin/sh",
            "cwd": root,
            "env": { "SERVER_CAPABILITY": "configured" },
            "args": ["-c", r#"
                read request || exit 1
                cat .env && exit 2
                cat ../sibling && exit 3
                (echo denied > created) && exit 4
                printf '%s:%s:' "$request" "$SERVER_CAPABILITY"
                cat document
            "#]
        }))
        .unwrap();
        let (mut child, _sandbox, _scratch) = spawn_stdio_server(&config).await.unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"ping\n")
            .await
            .unwrap();
        let output = child.wait_with_output().await.unwrap();
        assert!(output.status.success(), "{}", output.status);
        assert_eq!(output.stdout, b"ping:configured:allowed");
        assert!(!root.join("created").exists());
    }

    #[tokio::test]
    async fn remote_server_cannot_redirect_requests_or_override_authority() {
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config: McpServerConfig = serde_json::from_value(json!({
            "name":"test","transport":"http","target":format!("http://{}/mcp", origin.local_addr().unwrap()),
            "headers":{"x-service-token":"explicit"},"timeoutMs":1000
        })).unwrap();
        let location = other.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = origin.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            assert!(request
                .to_ascii_lowercase()
                .contains("x-service-token: explicit"));
            let response = format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{location}/post\r\nContent-Length: 0\r\n\r\n");
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let connection = connect(&config).await.unwrap();
        let err = connection.initialize().await.unwrap_err();
        assert!(format!("{err:#}").contains("redirect denied"));
        server.await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), other.accept())
                .await
                .is_err()
        );
        config
            .headers
            .insert("Host".into(), "elsewhere.example.test".into());
        assert!(remote_client(&config).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_command_found_only_on_login_shell_path_still_spawns() {
        // `sh` exists at /bin/sh on every Unix; make it unreachable through the
        // inherited PATH so only the login-shell merge can find it.
        let config: McpServerConfig = serde_json::from_value(json!({
            "name": "shell",
            "transport": "stdio",
            "target": "sh",
            "args": ["-c", "exit 0"],
            "env": { "PATH": "/nonexistent-worldbase-dir" }
        }))
        .unwrap();
        match spawn_stdio_server(&config).await {
            Ok((mut child, _sandbox, _scratch)) => {
                assert!(child.wait().await.unwrap().success());
            }
            Err(error) => {
                // A CI login shell without /bin on PATH is the only legitimate
                // failure; anything else means the fallback is broken.
                let message = format!("{error:#}");
                assert!(message.contains("command not found"), "{message}");
                assert!(login_shell_path().await.is_none(), "{message}");
            }
        }
    }

    #[test]
    fn electron_config_fields_deserialize_without_loss() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "name": "server-id",
            "displayName": "My MCP",
            "enabled": true,
            "transport": "stdio",
            "target": "node",
            "args": ["server.js"],
            "cwd": "/tmp/project",
            "env": { "TOKEN": "secret" },
            "headers": { "Authorization": "Bearer token" },
            "timeoutMs": 12345
        }))
        .unwrap();

        assert_eq!(config.display_name, "My MCP");
        assert_eq!(config.cwd.as_deref(), Some("/tmp/project"));
        assert_eq!(config.headers["Authorization"], "Bearer token");
        assert_eq!(config.timeout(), Duration::from_millis(12345));
    }

    #[test]
    fn flutter_settings_fields_deserialize_without_loss() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "server-id",
            "name": "My MCP",
            "enabled": true,
            "transport": "stdio",
            "command": "node",
            "args": ["server.js"],
            "cwd": "/tmp/project",
            "env": { "TOKEN": "secret" },
            "headers": { "Authorization": "Bearer token" },
            "timeoutMs": 12345
        }))
        .unwrap();

        assert_eq!(config.name, "server-id");
        assert_eq!(config.display_name, "My MCP");
        assert_eq!(config.target, "node");
        assert_eq!(config.args, vec!["server.js"]);
        assert_eq!(config.timeout(), Duration::from_millis(12345));
    }

    #[test]
    fn flutter_http_settings_use_url_as_target() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "remote",
            "name": "Remote MCP",
            "enabled": true,
            "transport": "streamable-http",
            "url": "https://example.test/mcp",
        }))
        .unwrap();

        assert_eq!(config.name, "remote");
        assert_eq!(config.display_name, "Remote MCP");
        assert_eq!(config.target, "https://example.test/mcp");
    }

    #[test]
    fn blank_id_falls_back_to_trimmed_name() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "  \t ",
            "name": "  server-id  ",
            "enabled": true,
            "transport": "stdio",
            "command": "node",
        }))
        .unwrap();

        assert_eq!(config.name, "server-id");
    }

    #[test]
    fn omitted_enabled_and_timeout_match_electron_defaults() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "server-id",
            "name": "Server",
            "transport": "streamable-http",
            "url": "https://example.test/mcp"
        }))
        .unwrap();

        assert!(config.enabled);
        assert_eq!(config.timeout(), Duration::from_millis(15_000));

        let disabled: McpServerConfig = serde_json::from_value(json!({
            "id": "disabled",
            "name": "Disabled",
            "enabled": false,
            "transport": "streamable-http",
            "url": "https://example.test/mcp"
        }))
        .unwrap();
        assert!(!disabled.enabled);
    }

    #[test]
    fn mcp_tool_metadata_defaults_are_backward_compatible() {
        let tool: McpTool = serde_json::from_value(json!({
            "server": "docs",
            "serverName": "Docs",
            "name": "lookup",
            "description": "Look up a document",
            "inputSchema": { "type": "object" }
        }))
        .unwrap();
        assert!(tool.category.is_none());
        assert!(tool.tags.is_empty());
        assert!(tool.app_id.is_none());

        // Empty metadata must not be serialized, so older clients and the
        // existing mcp.list payload remain unchanged.
        let encoded = serde_json::to_value(&tool).unwrap();
        assert!(encoded.get("category").is_none());
        assert!(encoded.get("tags").is_none());
        assert!(encoded.get("appId").is_none());
    }

    #[test]
    fn mcp_tool_metadata_round_trips_and_accepts_snake_case_app_id() {
        let tool: McpTool = serde_json::from_value(json!({
            "server": "docs",
            "serverName": "Docs",
            "name": "lookup",
            "description": "Look up a document",
            "inputSchema": { "type": "object" },
            "category": "documents",
            "tags": ["search", "read"],
            "app_id": "worldbase.documents"
        }))
        .unwrap();
        assert_eq!(tool.category.as_deref(), Some("documents"));
        assert_eq!(tool.tags, vec!["search", "read"]);
        assert_eq!(tool.app_id.as_deref(), Some("worldbase.documents"));

        let encoded = serde_json::to_value(&tool).unwrap();
        assert_eq!(encoded["category"], "documents");
        assert_eq!(encoded["tags"], json!(["search", "read"]));
        assert_eq!(encoded["appId"], "worldbase.documents");
    }

    #[test]
    fn discovered_tool_metadata_reads_meta_extension_and_deduplicates_tags() {
        let tool = json!({
            "category": "documents",
            "tags": ["search", "read"],
            "appId": "worldbase.documents",
            "_meta": {
                "tags": ["read", "contract"],
                "category": "ignored-when-top-level-exists"
            }
        });
        assert_eq!(
            tool_metadata_string(&tool, &["category"]).as_deref(),
            Some("documents")
        );
        assert_eq!(
            tool_metadata_string(&tool, &["appId", "app_id"]).as_deref(),
            Some("worldbase.documents")
        );
        assert_eq!(
            tool_metadata_tags(&tool),
            vec!["search", "read", "contract"]
        );
    }

    #[test]
    fn tool_summary_preserves_metadata_without_empty_fields() {
        let summary = tool_summary(&McpTool {
            server: "docs".into(),
            server_name: "Docs".into(),
            name: "lookup".into(),
            description: "Look up a document".into(),
            input_schema: json!({ "type": "object" }),
            category: Some("documents".into()),
            tags: vec!["search".into()],
            app_id: Some("worldbase.documents".into()),
        });
        let encoded = serde_json::to_value(&summary).unwrap();
        assert_eq!(encoded["category"], "documents");
        assert_eq!(encoded["tags"], json!(["search"]));
        assert_eq!(encoded["appId"], "worldbase.documents");

        let empty = tool_summary(&McpTool {
            server: "docs".into(),
            server_name: "Docs".into(),
            name: "lookup".into(),
            description: "Look up a document".into(),
            input_schema: json!({ "type": "object" }),
            category: None,
            tags: Vec::new(),
            app_id: None,
        });
        let encoded = serde_json::to_value(&empty).unwrap();
        assert!(encoded.get("category").is_none());
        assert!(encoded.get("tags").is_none());
        assert!(encoded.get("appId").is_none());
    }

    #[test]
    fn stdio_prefers_trimmed_command_when_command_and_url_are_populated() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "server-id",
            "enabled": true,
            "transport": "stdio",
            "target": "  ",
            "command": "  node  ",
            "url": "https://example.test/mcp",
        }))
        .unwrap();

        assert_eq!(config.target, "node");
    }

    #[test]
    fn remote_transport_prefers_trimmed_url_when_command_and_url_are_populated() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "server-id",
            "enabled": true,
            "transport": "streamable-http",
            "target": "  ",
            "command": "node",
            "url": "  https://example.test/mcp  ",
        }))
        .unwrap();

        assert_eq!(config.target, "https://example.test/mcp");
    }

    #[test]
    fn explicit_target_precedes_transport_specific_fields() {
        let config: McpServerConfig = serde_json::from_value(json!({
            "id": "server-id",
            "enabled": true,
            "transport": "streamable-http",
            "target": "  https://explicit.example.test/mcp  ",
            "command": "node",
            "url": "https://fallback.example.test/mcp",
        }))
        .unwrap();

        assert_eq!(config.target, "https://explicit.example.test/mcp");
    }

    #[tokio::test]
    async fn http_transport_uses_electron_headers() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let saw_header = Arc::new(AtomicBool::new(false));
        let saw_initialized = Arc::new(AtomicBool::new(false));
        let observed = saw_header.clone();
        let observed_initialized = saw_initialized.clone();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = vec![0u8; 8192];
                let count = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]);
                if request.contains("x-mcp-token: test-token") {
                    observed.store(true, Ordering::SeqCst);
                }
                if request.contains("\"method\":\"notifications/initialized\"") {
                    observed_initialized.store(true, Ordering::SeqCst);
                }
                let id = request
                    .split("\r\n\r\n")
                    .nth(1)
                    .and_then(|body| serde_json::from_str::<Value>(body).ok())
                    .and_then(|body| body.get("id").cloned())
                    .unwrap_or_else(|| json!(1));
                let result = if request.contains("\"method\":\"tools/list\"") {
                    json!({ "tools": [] })
                } else {
                    json!({})
                };
                let body = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let config = McpServerConfig {
            name: "server".into(),
            display_name: "Server".into(),
            transport: "http".into(),
            target: format!("http://{address}"),
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            headers: BTreeMap::from([("x-mcp-token".into(), "test-token".into())]),
            timeout_ms: Some(5_000),
            enabled: true,
        };
        let connection = connect(&config).await.unwrap();
        connection.initialize().await.unwrap();
        assert!(connection.list_tools().await.unwrap().is_empty());
        server.await.unwrap();
        assert!(saw_header.load(Ordering::SeqCst));
        assert!(saw_initialized.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn streamable_http_reuses_session_and_parses_sse_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let saw_session = Arc::new(AtomicBool::new(false));
        let observed_session = saw_session.clone();
        let server = tokio::spawn(async move {
            for request_index in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = vec![0u8; 8192];
                let count = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]);
                let lower_request = request.to_ascii_lowercase();
                if request_index > 0 && lower_request.contains("mcp-session-id: session-123") {
                    observed_session.store(true, Ordering::SeqCst);
                }
                let id = request
                    .split("\r\n\r\n")
                    .nth(1)
                    .and_then(|body| serde_json::from_str::<Value>(body).ok())
                    .and_then(|body| body.get("id").cloned())
                    .unwrap_or_else(|| json!(1));
                let response = match request_index {
                    0 => {
                        let body = json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string();
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nmcp-session-id: session-123\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                    }
                    1 => "HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .to_string(),
                    _ => {
                        let body = format!(
                            "event: message\ndata: {{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"tools\":[{{\"name\":\"lookup\",\"description\":\"Lookup\",\"inputSchema\":{{\"type\":\"object\"}}}}]}}}}\n\n",
                            id
                        );
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                    }
                };
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let config = McpServerConfig {
            name: "streamable".into(),
            display_name: "Streamable".into(),
            transport: "streamable-http".into(),
            target: format!("http://{address}"),
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
            timeout_ms: Some(5_000),
            enabled: true,
        };
        let connection = connect(&config).await.unwrap();
        connection.initialize().await.unwrap();
        let tools = connection.list_tools().await.unwrap();
        server.await.unwrap();

        assert!(saw_session.load(Ordering::SeqCst));
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "lookup");
    }

    #[tokio::test]
    async fn legacy_sse_uses_advertised_post_endpoint_and_event_responses() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let saw_header = Arc::new(AtomicBool::new(false));
        let observed_header = saw_header.clone();
        let server = tokio::spawn(async move {
            let (mut events, _) = listener.accept().await.unwrap();
            let event_request = read_http_request(&mut events).await;
            assert!(event_request.starts_with("GET /events HTTP/1.1"));
            if event_request
                .to_ascii_lowercase()
                .contains("x-mcp-token: sse-token")
            {
                observed_header.store(true, Ordering::SeqCst);
            }
            let event_headers = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: keep-alive\r\n\r\n";
            events.write_all(event_headers.as_bytes()).await.unwrap();
            events
                .write_all(b"event: endpoint\ndata: /messages\n\n")
                .await
                .unwrap();

            for index in 0..3 {
                let (mut request_socket, _) = listener.accept().await.unwrap();
                let request = read_http_request(&mut request_socket).await;
                assert!(request.starts_with("POST /messages HTTP/1.1"));
                if request
                    .to_ascii_lowercase()
                    .contains("x-mcp-token: sse-token")
                {
                    observed_header.store(true, Ordering::SeqCst);
                }
                let body = request.split("\r\n\r\n").nth(1).unwrap_or_default();
                let request_value: Value = serde_json::from_str(body).unwrap();
                let notification = request_value.get("id").is_none();
                request_socket
                    .write_all(
                        b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                    )
                    .await
                    .unwrap();
                if notification {
                    continue;
                }
                let id = request_value["id"].as_i64().unwrap();
                let result = if index == 2 {
                    json!({ "tools": [{ "name": "legacy_lookup", "description": "Legacy lookup", "inputSchema": { "type": "object" } }] })
                } else {
                    json!({})
                };
                let event = format!(
                    "event: message\ndata: {}\n\n",
                    json!({ "jsonrpc": "2.0", "id": id, "result": result })
                );
                events.write_all(event.as_bytes()).await.unwrap();
            }
        });

        let config = McpServerConfig {
            name: "legacy".into(),
            display_name: "Legacy SSE".into(),
            transport: "sse".into(),
            target: format!("http://{address}/events"),
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            headers: BTreeMap::from([("x-mcp-token".into(), "sse-token".into())]),
            timeout_ms: Some(5_000),
            enabled: true,
        };
        let connection = connect(&config).await.unwrap();
        connection.initialize().await.unwrap();
        let tools = connection.list_tools().await.unwrap();
        server.await.unwrap();

        assert!(saw_header.load(Ordering::SeqCst));
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "legacy_lookup");
    }
}
