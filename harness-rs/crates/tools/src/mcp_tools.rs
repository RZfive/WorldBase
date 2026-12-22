//! Rust-native MCP discovery and execution tools.
//!
//! Mobile uses this complete surface. In an Electron-selected run, dynamic
//! `mcp__*` tools remain native, while the canonical generic `mcp_call` is
//! replaced by an Electron host override so a server installed during the
//! current turn is immediately available through Electron's live MCPService.

use super::{require_str, Tool, ToolServices};
use anyhow::{bail, Result};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use worldbase_mcp_client::{build_local_tool_name, McpTool};

pub struct McpCallTool;

#[async_trait]
impl Tool for McpCallTool {
    fn name(&self) -> &str {
        "mcp_call"
    }

    fn description(&self) -> &str {
        "Call a tool exposed by a configured MCP server. Prefer a discovered mcp__... tool when one is available because it has the exact server schema."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "server": { "type": "string", "description": "Electron MCP server ID." },
                "tool": { "type": "string", "description": "Remote MCP tool name." },
                "arguments": { "type": "object", "description": "Arguments accepted by the remote MCP tool.", "additionalProperties": true }
            },
            "required": ["server", "tool"],
            "additionalProperties": false
        })
    }

    fn permission(&self) -> &str {
        "ask"
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let server = required_string_alias(&input, &["server", "serverId", "server_id"])?;
        ensure_server_allowed(services, server)?;
        let tool = required_string_alias(&input, &["tool", "toolName", "tool_name"])?;
        // `arguments` is Electron's canonical field.  Direct mobile callers
        // historically used `args` (and a few generic JSON-RPC clients use
        // `input`/`parameters`), so preserve those aliases here as well as in
        // the app-server dispatcher.  Without this, `tool.call` would pass an
        // empty object to the remote MCP tool while appearing successful.
        let arguments =
            object_argument_aliases(&input, &["arguments", "args", "input", "parameters"]);
        let result = services.mcp.call_tool(server, tool, arguments).await?;
        Ok(normalize_tool_result(server, tool, None, result))
    }
    fn electron_native(&self) -> bool {
        true
    }
}

pub struct McpListServersTool;

#[async_trait]
impl Tool for McpListServersTool {
    fn name(&self) -> &str {
        "mcp_list_servers"
    }

    fn description(&self) -> &str {
        "列出当前配置的 MCP 服务器及其连接状态、能力和已发现的工具数量。"
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    async fn execute(&self, _input: Value, services: &ToolServices) -> Result<Value> {
        let allowed = services.allowed_mcp_server_ids();
        let mut state = services.mcp.state_snapshot().await;
        if let Some(allowed) = allowed.as_ref() {
            state.servers.retain(|server| allowed.contains(&server.id));
        }
        // Electron's builtin returns the complete MCPStateSnapshot (including
        // capabilities and updatedAt), not only a compact server list.
        Ok(serde_json::to_value(state)?)
    }
    fn electron_native(&self) -> bool {
        true
    }
}

pub struct McpListResourcesTool;

#[async_trait]
impl Tool for McpListResourcesTool {
    fn name(&self) -> &str {
        "mcp_list_resources"
    }

    fn description(&self) -> &str {
        "列出一个或全部 MCP 服务器提供的资源。"
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "server_id": { "type": "string", "description": "Optional MCP server ID." } },
            "additionalProperties": false
        })
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        if let Some(server) = optional_server_id(&input) {
            ensure_server_allowed(services, server)?;
            let resources = services.mcp.list_resources(server).await?;
            let server_name = services
                .mcp
                .state_snapshot()
                .await
                .servers
                .into_iter()
                .find(|entry| entry.id == server)
                .map(|entry| entry.name)
                .unwrap_or_else(|| server.to_string());
            return Ok(
                json!({ "server": server_name, "server_id": server, "resources": resources }),
            );
        }

        let allowed = services.allowed_mcp_server_ids();
        let mut servers = Vec::new();
        for server in services.mcp.list_server_info(allowed.as_ref()).await {
            if !server.enabled {
                continue;
            }
            let resources = services.mcp.list_resources(&server.id).await?;
            servers.push(json!({
                "server_id": server.id,
                "server": server.name,
                "resources": resources,
            }));
        }
        Ok(json!({ "servers": servers }))
    }
    fn electron_native(&self) -> bool {
        true
    }
}

pub struct McpReadResourceTool;

#[async_trait]
impl Tool for McpReadResourceTool {
    fn name(&self) -> &str {
        "mcp_read_resource"
    }

    fn description(&self) -> &str {
        "读取 MCP 服务器上的资源内容。"
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "server_id": { "type": "string", "description": "MCP server ID." },
                "uri": { "type": "string", "description": "Resource URI." }
            },
            "required": ["server_id", "uri"],
            "additionalProperties": false
        })
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let server = server_id(&input)?;
        ensure_server_allowed(services, server)?;
        let uri = require_str(&input, "uri")?;
        if let Some(skills) = services
            .catalog_runtime
            .as_ref()
            .and_then(|rt| rt.mcp_skills())
        {
            if let Some(result) = skills.scoped_read(&services.mcp, server, uri).await? {
                return Ok(result);
            }
        }
        let result = services.mcp.read_resource(server, uri).await?;
        Ok(json!({
            "server_id": server,
            "uri": uri,
            "contents": result.get("contents").cloned().unwrap_or(result),
        }))
    }
    fn electron_native(&self) -> bool {
        true
    }
}

pub struct McpListPromptsTool;

#[async_trait]
impl Tool for McpListPromptsTool {
    fn name(&self) -> &str {
        "mcp_list_prompts"
    }

    fn description(&self) -> &str {
        "列出一个或全部 MCP 服务器提供的提示模板。"
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "server_id": { "type": "string", "description": "Optional MCP server ID." } },
            "additionalProperties": false
        })
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        if let Some(server) = optional_server_id(&input) {
            ensure_server_allowed(services, server)?;
            let prompts = services.mcp.list_prompts(server).await?;
            let server_name = services
                .mcp
                .state_snapshot()
                .await
                .servers
                .into_iter()
                .find(|entry| entry.id == server)
                .map(|entry| entry.name)
                .unwrap_or_else(|| server.to_string());
            return Ok(json!({ "server": server_name, "server_id": server, "prompts": prompts }));
        }

        let allowed = services.allowed_mcp_server_ids();
        let mut servers = Vec::new();
        for server in services.mcp.list_server_info(allowed.as_ref()).await {
            if !server.enabled {
                continue;
            }
            let prompts = services.mcp.list_prompts(&server.id).await?;
            servers.push(json!({
                "server_id": server.id,
                "server": server.name,
                "prompts": prompts,
            }));
        }
        Ok(json!({ "servers": servers }))
    }
    fn electron_native(&self) -> bool {
        true
    }
}

pub struct McpGetPromptTool;

#[async_trait]
impl Tool for McpGetPromptTool {
    fn name(&self) -> &str {
        "mcp_get_prompt"
    }

    fn description(&self) -> &str {
        "获取 MCP 服务器上的提示模板展开结果。"
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "server_id": { "type": "string", "description": "MCP server ID." },
                "name": { "type": "string", "description": "Remote prompt name." },
                "arguments": { "type": "object", "description": "Prompt arguments.", "additionalProperties": true }
            },
            "required": ["server_id", "name"],
            "additionalProperties": false
        })
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let server = server_id(&input)?;
        ensure_server_allowed(services, server)?;
        let name = require_str(&input, "name")?;
        let result = services
            .mcp
            .get_prompt(
                server,
                name,
                object_argument_aliases(&input, &["arguments", "args", "input", "parameters"]),
            )
            .await?;
        Ok(json!({
            "server_id": server,
            "name": name,
            "description": result.get("description").cloned(),
            "messages": result.get("messages").cloned().unwrap_or_else(|| json!([])),
        }))
    }
    fn electron_native(&self) -> bool {
        true
    }
}

/// Convert MCP tools discovered at the start of a run into regular Rust tools.
/// Their local names deliberately match Electron's historical `mcp__...`
/// format so existing allow lists and saved policies continue to work.
pub fn dynamic_mcp_tools(discovered: Vec<McpTool>) -> Vec<Arc<dyn Tool>> {
    let mut names = HashSet::new();
    discovered
        .into_iter()
        .filter_map(|tool| {
            let name = build_local_tool_name(&tool.server, &tool.name);
            if !names.insert(name.clone()) {
                return None;
            }
            let source = format!("mcp:{}", tool.server);
            let tags =
                mcp_catalog_tags(tool.category.as_deref(), &tool.tags, tool.app_id.as_deref());
            Some(Arc::new(McpDynamicTool {
                name,
                server: tool.server,
                remote_name: tool.name,
                description: if tool.description.trim().is_empty() {
                    format!("[MCP:{}] MCP tool", tool.server_name)
                } else {
                    format!("[MCP:{}] {}", tool.server_name, tool.description)
                },
                input_schema: normalize_schema(tool.input_schema),
                source,
                tags,
            }) as Arc<dyn Tool>)
        })
        .collect()
}

/// Build searchable tags from MCP application metadata. Category and app ID
/// are folded in so `search_tools` can match a task to the owning application
/// even when the remote tool description does not mention it.
fn mcp_catalog_tags(category: Option<&str>, tags: &[String], app_id: Option<&str>) -> Vec<String> {
    let mut merged: Vec<String> = Vec::new();
    for value in category
        .into_iter()
        .chain(tags.iter().map(String::as_str))
        .chain(app_id)
    {
        let value = value.trim();
        if !value.is_empty() && !merged.iter().any(|existing| existing == value) {
            merged.push(value.to_string());
        }
    }
    merged
}

struct McpDynamicTool {
    name: String,
    server: String,
    remote_name: String,
    description: String,
    input_schema: Value,
    source: String,
    tags: Vec<String>,
}

#[async_trait]
impl Tool for McpDynamicTool {
    fn name(&self) -> &str {
        &self.name
    }

    fn description(&self) -> &str {
        &self.description
    }

    fn input_schema(&self) -> Value {
        self.input_schema.clone()
    }

    fn permission(&self) -> &str {
        "ask"
    }

    fn source(&self) -> Option<&str> {
        Some(&self.source)
    }

    fn tags(&self) -> &[String] {
        &self.tags
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        ensure_server_allowed(services, &self.server)?;
        let result = services
            .mcp
            .call_tool(&self.server, &self.remote_name, input)
            .await?;
        Ok(normalize_tool_result(
            &self.server,
            &self.remote_name,
            Some(&self.name),
            result,
        ))
    }
}

fn server_id(input: &Value) -> Result<&str> {
    input
        .get("server_id")
        .or_else(|| input.get("server"))
        .and_then(Value::as_str)
        .filter(|server| !server.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("server_id is required"))
}

fn optional_server_id(input: &Value) -> Option<&str> {
    input
        .get("server_id")
        .or_else(|| input.get("server"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|server| !server.is_empty())
}

fn ensure_server_allowed(services: &ToolServices, server: &str) -> Result<()> {
    if services.is_mcp_server_allowed(server) {
        return Ok(());
    }
    bail!("MCP server {server} is not authorized for this run")
}

fn required_string_alias<'a>(input: &'a Value, keys: &[&str]) -> Result<&'a str> {
    keys.iter()
        .find_map(|key| {
            input
                .get(*key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .ok_or_else(|| anyhow::anyhow!("missing required string parameter: {}", keys[0]))
}

fn object_argument_aliases(input: &Value, keys: &[&str]) -> Value {
    keys.iter()
        .find_map(|key| input.get(*key).filter(|value| value.is_object()))
        .cloned()
        .unwrap_or_else(|| json!({}))
}

fn normalize_tool_result(
    server: &str,
    tool: &str,
    local_name: Option<&str>,
    result: Value,
) -> Value {
    json!({
        "server_id": server,
        "tool": tool,
        "local_name": local_name,
        "is_error": result.get("isError").and_then(Value::as_bool).unwrap_or(false),
        "structured_content": result.get("structuredContent").cloned(),
        "content": result.get("content").filter(|value| value.is_array()).cloned().unwrap_or_else(|| json!([])),
    })
}

fn normalize_schema(value: Value) -> Value {
    if value.is_object() {
        value
    } else {
        json!({ "type": "object" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dynamic_name_matches_electron_format_for_ascii_values() {
        assert_eq!(
            build_local_tool_name("local-server", "Search Files"),
            "mcp__local_server__search_files__p1lbp0"
        );
    }

    #[test]
    fn dynamic_name_preserves_electron_underscore_and_unicode_rules() {
        assert_eq!(
            build_local_tool_name("local__server", "__Search---Files__"),
            "mcp__local__server__search_files__je3jj6"
        );
        assert_eq!(
            build_local_tool_name(
                "  MCP \u{1f980} Server  ",
                "\u{591a}\u{8bed}\u{8a00}__\u{67e5}\u{627e}---\u{5de5}\u{5177}"
            ),
            "mcp__mcp_server__tool__3ovnyw"
        );
    }

    #[test]
    fn dynamic_tools_keep_schema_and_use_unique_names() {
        let tools = dynamic_mcp_tools(vec![McpTool {
            server: "server".into(),
            server_name: "Server".into(),
            name: "lookup".into(),
            description: "Lookup a record".into(),
            input_schema: json!({ "type": "object", "properties": { "id": { "type": "string" } } }),
            category: None,
            tags: Vec::new(),
            app_id: None,
        }]);
        assert_eq!(tools.len(), 1);
        assert!(tools[0].name().starts_with("mcp__server__lookup__"));
        assert_eq!(tools[0].permission(), "ask");
        assert_eq!(tools[0].source(), Some("mcp:server"));
        assert!(tools[0].tags().is_empty());
    }

    #[test]
    fn dynamic_tools_expose_mcp_application_metadata_for_catalog_search() {
        let tools = dynamic_mcp_tools(vec![McpTool {
            server: "docs-server".into(),
            server_name: "Docs".into(),
            name: "search".into(),
            description: "Search documents".into(),
            input_schema: json!({ "type": "object" }),
            category: Some("documents".into()),
            tags: vec!["search".into(), "documents".into()],
            app_id: Some("worldbase.documents".into()),
        }]);
        assert_eq!(tools.len(), 1);
        assert!(tools[0].name().starts_with("mcp__docs_server__search__"));
        assert_eq!(tools[0].source(), Some("mcp:docs-server"));
        assert_eq!(
            tools[0].tags(),
            ["documents", "search", "worldbase.documents"]
        );
        let descriptor = tools[0].descriptor();
        assert_eq!(descriptor.source.as_deref(), Some("mcp:docs-server"));
        assert_eq!(
            descriptor.tags,
            vec!["documents", "search", "worldbase.documents"]
        );
    }

    #[test]
    fn mcp_catalog_tags_merge_without_duplicates_or_blank_values() {
        assert_eq!(
            mcp_catalog_tags(
                Some(" documents "),
                &[
                    "search".into(),
                    "documents".into(),
                    " ".into(),
                    "search".into()
                ],
                Some("worldbase.documents"),
            ),
            ["documents", "search", "worldbase.documents"]
        );
        assert!(mcp_catalog_tags(None, &[], None).is_empty());
    }

    #[test]
    fn mcp_argument_aliases_prefer_canonical_and_ignore_non_objects() {
        let canonical = object_argument_aliases(
            &json!({
                "arguments": { "query": "canonical" },
                "args": { "query": "legacy" }
            }),
            &["arguments", "args", "input", "parameters"],
        );
        assert_eq!(canonical["query"], "canonical");

        let legacy = object_argument_aliases(
            &json!({ "arguments": ["invalid"], "args": { "query": "legacy" } }),
            &["arguments", "args", "input", "parameters"],
        );
        assert_eq!(legacy["query"], "legacy");

        assert_eq!(
            object_argument_aliases(&json!({ "args": "invalid" }), &["arguments", "args"]),
            json!({})
        );
    }

    #[test]
    fn mcp_call_string_aliases_trim_and_require_values() {
        let value = json!({
            "server": "  canonical ",
            "server_id": "legacy",
            "tool_name": " remote_tool "
        });
        assert_eq!(
            required_string_alias(&value, &["server", "serverId", "server_id"]).unwrap(),
            "canonical"
        );
        assert_eq!(
            required_string_alias(&value, &["tool", "toolName", "tool_name"]).unwrap(),
            "remote_tool"
        );
        assert!(required_string_alias(&json!({}), &["server", "server_id"]).is_err());
    }
}
