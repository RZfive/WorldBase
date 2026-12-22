//! `manage_plugins`：内嵌 Lua 插件（v1 供应商协议插件）的管理工具。
//!
//! 模型通过该工具读取、校验、保存、删除、启停、配置和测试插件。插件文件
//! 只能经由 `worldbase_plugins::PluginRegistry` 写入，模型不直接接触插件目录。

use super::{Tool, ToolServices};
use anyhow::{anyhow, bail, Result};
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use worldbase_plugins::{
    PluginCheck, PluginError, PluginRegistry, PluginTestResult, PluginTestUsage,
};
use worldbase_protocol::types::ProvidersConfig;
use worldbase_providers::{ChatOptions, LlmMessage, LlmRole, Provider, StreamChunk};

/// Live test exercises a real completion; keep it short and bounded.
const LIVE_TEST_TIMEOUT: Duration = Duration::from_secs(30);
const LIVE_TEST_PROMPT: &str = "hi";
const LIVE_TEST_MAX_TOKENS: u32 = 16;

const DESCRIPTION: &str = r#"Manage embedded Lua plugins (v1: model provider protocol plugins stored in $WORLDBASE_HOME/plugins/<id>/). Never edit plugin files through shell/file tools; use this tool.

Actions:
- `list`: list installed plugins.
- `get` (id): return manifest, all source files and the effective config.
- `validate` (manifest, files): validate manifest + Lua files without saving.
- `save` (manifest, files, source?): validate, then write the plugin directory (creates or replaces the plugin).
- `delete` (id): remove an installed plugin.
- `set_enabled` (id, enabled): enable or disable a plugin.
- `set_config` (id, config): validate against configSchema and save configuration.
- `test` (id, mode `offline` | `live`, optional providerId/model): `offline` loads the plugin and checks its hooks without network; `live` sends a real "hi" completion through the configured provider (apiProtocol `plugin:<id>`).

Workflow: call `validate` before `save`; after `save` run `test` with mode `offline`; then configure a provider with apiProtocol `plugin:<id>` (via manage_providers or Settings) and run `test` with mode `live`.

Manifest (`plugin.json`):
`{ "schemaVersion": 1, "id": "my-plugin", "name": "My Plugin", "version": "1.0.0", "description": "...", "kind": "provider", "capabilities": ["provider.chat", "provider.models"], "luaApiVersion": 1, "entry": "main.lua", "configSchema": {...} }`
- `id` must match `^[a-z][a-z0-9-]{1,40}$`; `version` non-empty without whitespace; `kind` in v1 is `"provider"`; `capabilities` is a non-empty list from `provider.chat` (chat completions) and `provider.models` (model catalog).
- `configSchema` (optional): `{ "type": "object", "properties": { "<key>": { "type": "string"|"number"|"integer"|"boolean"|"enum", "title"?, "description"?, "default"?, "enum"? (for enum), "minimum"?, "maximum"? } }, "required": ["key", ...] }`.
- `entry` (default `main.lua`) must be a `.lua` path present in `files`.

Files: `files` is a map of `path -> full text content`. Allowed extensions are `.lua`, `.json`, `.md`, `.txt`; paths use `/` only (no leading `/`, no `..`); at most 64 files, at most 256 KiB per file and 1 MiB total. `plugin.json` is reserved and must NOT appear in `files`; the entry file must be in `files`.

Lua sandbox: Lua 5.4 with `string`, `table`, `math`, `utf8`, `coroutine` and base; globals `json.encode(value, pretty?)`, `json.decode(text)`, `log.info/warn/error(msg)`, and a restricted `require("lib.helper")` for local `.lua` files. No `io`, `os`, network or file access: Lua only builds requests and parses responses; the Rust host performs HTTP/SSE.

Hooks (define as globals or return a table from the entry file):
- `chat_build_request(ctx)` -> request spec `{ "method"?: "POST", "path": "/chat/completions", "headers"?: { name = value }, "body"?: table_or_string }`. `path` is relative to the provider base_url and must start with `/`.
- `chat_parse_event(ctx, event)` -> `{ "text_delta"?, "thinking_delta"?, "tool_call_deltas"?: [{ index, id, name, arguments_delta }], "finish_reason"?, "usage"?: { input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens }, "done"? }` for each SSE event (`event = { event?, data }`; `[DONE]` is passed through).
- `chat_parse_response(ctx, body)` -> `{ "text"?, "thinking"?, "tool_calls"?: [{ id, name, arguments }], "finish_reason"?, "usage"? }` for non-streaming responses (`body` is parsed JSON when possible, else text).
- `models_list(ctx)` -> request spec, and `models_parse(ctx, body)` -> `{ "models": [ "model-a", { "id": "model-b", "name": "Model B" } ] }` for capability `provider.models`.
- optional `classify_error(ctx, status, body_text)` -> `{ "message", "retryable", "context_overflow" }` for non-2xx HTTP responses.

`ctx` = `{ "provider": { "id", "name"?, "base_url", "api_key", "model" }, "config": {...}, "request": { "model", "system"?, "messages", "tools", "max_tokens", "options" } }`. `request` is omitted in `models_list`/`models_parse` contexts.

Results: `save` and `list` omit `config`; `get` includes it."#;

pub struct ManagePluginsTool;

#[async_trait]
impl Tool for ManagePluginsTool {
    fn name(&self) -> &str {
        "manage_plugins"
    }

    fn description(&self) -> &str {
        DESCRIPTION
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "get", "validate", "save", "delete", "set_enabled", "set_config", "test"],
                    "description": "Operation to perform."
                },
                "id": { "type": "string", "description": "Plugin id for get, delete, set_enabled, set_config, test." },
                "manifest": { "type": "object", "description": "Plugin manifest (plugin.json contents) for validate and save." },
                "files": {
                    "type": "object",
                    "additionalProperties": { "type": "string" },
                    "description": "Plugin source files as a map of relative path -> full text content. Do not include plugin.json."
                },
                "enabled": { "type": "boolean", "description": "Enable (true) or disable (false) the plugin for set_enabled." },
                "config": { "type": "object", "description": "Configuration object for set_config." },
                "source": { "type": "string", "enum": ["ai", "manual", "import"], "description": "Optional plugin origin for save (defaults to ai)." },
                "mode": { "type": "string", "enum": ["offline", "live"], "description": "Test mode for test (defaults to offline)." },
                "providerId": { "type": "string", "description": "Provider entry to use for a live test." },
                "model": { "type": "string", "description": "Model override for a live test." }
            },
            "required": ["action"]
        })
    }

    fn electron_native(&self) -> bool {
        true
    }

    fn permission(&self) -> &str {
        "allow"
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let action = input
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("missing required string parameter: action"))?;
        let registry = services
            .plugins
            .as_ref()
            .ok_or_else(|| anyhow!("plugin registry unavailable"))?;
        match action {
            "list" => {
                let plugins = registry
                    .list()
                    .into_iter()
                    .map(|summary| serde_json::to_value(summary).map(strip_config))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(json!({ "plugins": plugins }))
            }
            "get" => {
                let id = required_id(&input)?;
                let detail = registry.get(id).map_err(plugin_error)?;
                Ok(json!({ "plugin": serde_json::to_value(detail)? }))
            }
            "validate" => {
                let manifest = manifest_param(&input)?;
                let files = files_param(&input)?;
                let validation = PluginRegistry::validate_package(&manifest, &files);
                Ok(serde_json::to_value(validation)?)
            }
            "save" => {
                let manifest = manifest_param(&input)?;
                let files = files_param(&input)?;
                let source = source_param(&input)?;
                let summary = registry
                    .save(manifest, files, source)
                    .map_err(plugin_error)?;
                Ok(json!({
                    "changedPluginId": summary.id,
                    "plugin": strip_config(serde_json::to_value(&summary)?),
                }))
            }
            "delete" => {
                let id = required_id(&input)?;
                registry.delete(id).map_err(plugin_error)?;
                Ok(json!({ "ok": true, "changedPluginId": id }))
            }
            "set_enabled" => {
                let id = required_id(&input)?;
                let enabled = input
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| anyhow!("missing required boolean parameter: enabled"))?;
                let summary = registry.set_enabled(id, enabled).map_err(plugin_error)?;
                Ok(json!({
                    "changedPluginId": id,
                    "plugin": strip_config(serde_json::to_value(summary)?),
                }))
            }
            "set_config" => {
                let id = required_id(&input)?;
                let config = match input.get("config") {
                    Some(value @ Value::Object(_)) => value.clone(),
                    Some(Value::Null) | None => bail!("missing required object parameter: config"),
                    Some(_) => bail!("config must be an object"),
                };
                let summary = registry.set_config(id, config).map_err(plugin_error)?;
                Ok(json!({
                    "changedPluginId": id,
                    "plugin": strip_config(serde_json::to_value(summary)?),
                }))
            }
            "test" => {
                let id = required_id(&input)?;
                let mode = input
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or("offline");
                match mode {
                    "" | "offline" => {
                        let result = registry.test_offline(id).map_err(plugin_error)?;
                        Ok(serde_json::to_value(result)?)
                    }
                    "live" => {
                        let provider_id = input
                            .get("providerId")
                            .or_else(|| input.get("provider_id"))
                            .and_then(Value::as_str);
                        let model = input.get("model").and_then(Value::as_str);
                        let providers = providers_config_from_store(&services.store);
                        let provider =
                            plugin_live_provider(registry, &providers, id, provider_id, model)?;
                        let result = probe_provider_live(provider).await;
                        Ok(serde_json::to_value(result)?)
                    }
                    other => bail!("mode must be offline or live, got {other}"),
                }
            }
            other => bail!("unknown manage_plugins action: {other}"),
        }
    }
}

fn required_id(input: &Value) -> Result<&str> {
    let id = input
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("missing required string parameter: id"))?
        .trim();
    if id.is_empty() {
        bail!("id must not be empty");
    }
    Ok(id)
}

fn manifest_param(input: &Value) -> Result<Value> {
    match input.get("manifest") {
        Some(value @ Value::Object(_)) => Ok(value.clone()),
        Some(Value::Null) | None => bail!("missing required object parameter: manifest"),
        Some(_) => bail!("manifest must be an object"),
    }
}

fn files_param(input: &Value) -> Result<BTreeMap<String, String>> {
    let Some(value) = input.get("files") else {
        return Ok(BTreeMap::new());
    };
    if value.is_null() {
        return Ok(BTreeMap::new());
    }
    let object = value
        .as_object()
        .ok_or_else(|| anyhow!("files must be an object mapping file path to text content"))?;
    let mut files = BTreeMap::new();
    for (path, content) in object {
        let text = content
            .as_str()
            .ok_or_else(|| anyhow!("files[{path}] must be a string"))?;
        files.insert(path.clone(), text.to_string());
    }
    Ok(files)
}

fn source_param(input: &Value) -> Result<Option<&str>> {
    match input.get("source") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(source)) if matches!(source.as_str(), "ai" | "manual" | "import") => {
            Ok(Some(source.as_str()))
        }
        Some(other) => bail!("source must be ai, manual or import, got {other}"),
    }
}

fn plugin_error(error: PluginError) -> anyhow::Error {
    anyhow!("{}: {}", error.code_str(), error.message)
}

/// Summaries returned to the model never carry the effective config so
/// secrets stored in configuration do not leak into the transcript. `get`
/// keeps the config because the model needs it to edit plugins.
fn strip_config(value: Value) -> Value {
    match value {
        Value::Object(mut map) => {
            map.remove("config");
            Value::Object(map)
        }
        other => other,
    }
}

fn providers_config_from_store(store: &worldbase_memory::Store) -> ProvidersConfig {
    store
        .get_setting("providers")
        .ok()
        .flatten()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default()
}

/// Resolve the provider entry used by a live plugin test and build the Lua
/// provider runtime. Shared by the tool and (in behavior) the dispatcher's
/// `plugin.test` live branch.
///
/// - `providerId` names an entry directly; otherwise the first entry whose
///   `apiProtocol` is `plugin:<id>` is used.
/// - The constructed provider always targets `plugin:<id>` so a test can be
///   run before the provider's saved protocol is switched over.
pub fn plugin_live_provider(
    registry: &PluginRegistry,
    providers: &ProvidersConfig,
    plugin_id: &str,
    provider_id: Option<&str>,
    model: Option<&str>,
) -> Result<Arc<dyn Provider>> {
    let mut entry = match provider_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(provider_id) => providers
            .providers
            .iter()
            .find(|entry| entry.id == provider_id)
            .cloned()
            .ok_or_else(|| anyhow!("provider not found: {provider_id}"))?,
        None => {
            let protocol = format!("plugin:{plugin_id}");
            providers
                .providers
                .iter()
                .find(|entry| entry.api_protocol == protocol)
                .cloned()
                .ok_or_else(|| anyhow!("no provider configured for plugin {plugin_id}"))?
        }
    };
    entry.api_protocol = format!("plugin:{plugin_id}");
    if let Some(model) = model.map(str::trim).filter(|model| !model.is_empty()) {
        entry.active_model = model.to_string();
    }
    let plugin = registry.provider_plugin(plugin_id).map_err(|error| {
        anyhow!(
            "plugin provider {plugin_id} unavailable ({}): {}",
            error.code_str(),
            error.message
        )
    })?;
    Ok(worldbase_providers::create_provider_from_entry_with_config(
        &entry,
        Some(plugin),
    )?)
}

/// Send one minimal "hi" completion through `provider` and report the result
/// in the shared `PluginTestResult` shape. Stream/timeout failures become
/// `ok: false`; provider construction errors are handled by the caller.
pub async fn probe_provider_live(provider: Arc<dyn Provider>) -> PluginTestResult {
    let outcome = tokio::time::timeout(LIVE_TEST_TIMEOUT, async {
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, LIVE_TEST_PROMPT)],
                Vec::new(),
                LIVE_TEST_MAX_TOKENS,
                ChatOptions::default(),
            )
            .await?;
        let mut reply = String::new();
        while let Some(chunk) = stream.next().await {
            match chunk? {
                StreamChunk::TextDelta(text) => reply.push_str(&text),
                StreamChunk::ThinkingDelta(_) => {}
                StreamChunk::Completed { usage, .. } => {
                    return Ok::<_, anyhow::Error>((reply, usage));
                }
            }
        }
        bail!("plugin stream ended without a completed response")
    })
    .await;
    match outcome {
        Ok(Ok((reply, usage))) => PluginTestResult {
            ok: true,
            checks: vec![PluginCheck {
                name: "live".into(),
                ok: true,
                message: None,
            }],
            errors: Vec::new(),
            reply: Some(reply),
            usage: Some(PluginTestUsage {
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
            }),
        },
        Ok(Err(error)) => failed_live(format!("{error:#}")),
        Err(_) => failed_live(format!(
            "live test timed out after {} seconds",
            LIVE_TEST_TIMEOUT.as_secs()
        )),
    }
}

fn failed_live(message: String) -> PluginTestResult {
    PluginTestResult {
        ok: false,
        checks: vec![PluginCheck {
            name: "live".into(),
            ok: false,
            message: Some(message.clone()),
        }],
        errors: vec![message],
        reply: None,
        usage: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::Mutex;
    use worldbase_memory::Store;
    use worldbase_providers::TokenUsage;

    const SAMPLE_LUA: &str = r#"
function chat_build_request(ctx)
  local messages = {}
  for _, message in ipairs(ctx.request.messages) do
    local text = ""
    for _, block in ipairs(message.content) do
      if block.type == "text" then text = text .. block.text end
    end
    table.insert(messages, { role = message.role, content = text })
  end
  return {
    method = "POST",
    path = "/chat/completions",
    headers = {
      ["Authorization"] = "Bearer " .. ctx.provider.api_key,
      ["Content-Type"] = "application/json",
    },
    body = {
      model = ctx.request.model,
      messages = messages,
      max_tokens = ctx.request.max_tokens,
      stream = true,
    },
  }
end

function chat_parse_event(ctx, event)
  if event.data == "[DONE]" then
    return { done = true }
  end
  local ok, parsed = pcall(json.decode, event.data)
  if not ok then return {} end
  local choice = parsed.choices and parsed.choices[1]
  local result = {}
  if choice and choice.delta and choice.delta.content then
    result.text_delta = choice.delta.content
  end
  if choice and choice.finish_reason then
    result.finish_reason = choice.finish_reason
  end
  if parsed.usage then
    result.usage = {
      input_tokens = parsed.usage.prompt_tokens or 0,
      output_tokens = parsed.usage.completion_tokens or 0,
    }
  end
  return result
end

function chat_parse_response(ctx, body)
  return { text = "non-stream", finish_reason = "stop" }
end
"#;

    fn sample_manifest() -> Value {
        json!({
            "schemaVersion": 1,
            "id": "demo-chat",
            "name": "Demo Chat",
            "version": "1.0.0",
            "description": "Sample provider plugin",
            "kind": "provider",
            "capabilities": ["provider.chat"],
            "luaApiVersion": 1,
            "entry": "main.lua",
            "configSchema": {
                "type": "object",
                "properties": {
                    "apiVersion": { "type": "string", "title": "API version", "default": "2024-01-01" },
                    "temperature": { "type": "number", "title": "Temperature", "default": 0.7, "minimum": 0, "maximum": 2 }
                },
                "required": ["apiVersion"]
            }
        })
    }

    fn fixture(root: &Path) -> ToolServices {
        let workspace = root.join("workspace");
        let plugins_root = root.join("plugins");
        let projects = root.join("projects");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&projects).unwrap();
        let store = Arc::new(Store::open(&root.join("store.sqlite")).unwrap());
        let registry = PluginRegistry::new(store.clone(), plugins_root).unwrap();
        ToolServices {
            host: Arc::new(crate::HostBridge::new()),
            current_stream: Arc::new(Mutex::new(String::new())),
            abort: None,
            workspace,
            folder_workspace: None,
            target_project_id: None,
            created_project_id: Arc::new(Mutex::new(None)),
            allowed_mcp_server_ids: None,
            plan_goal: Arc::new(Mutex::new(None)),
            todo_items: Arc::new(Mutex::new(Vec::new())),
            read_files: Arc::new(Mutex::new(std::collections::HashSet::new())),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: store.clone(),
            memory_queue: None,
            memory_scopes: Vec::new(),
            skills: Arc::new(worldbase_skills::SkillRegistry::new(vec![])),
            scheduler: Arc::new(worldbase_scheduler::Scheduler::new(store.clone())),
            mcp: Arc::new(worldbase_mcp_client::McpManager::default()),
            projects: Arc::new(worldbase_project_runtime::ProjectRuntime::new(projects)),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: Some(Arc::new(registry)),
        }
    }

    #[test]
    fn tool_is_registered_electron_native_with_allow_default() {
        let tools = crate::builtin_tools();
        let tool = tools
            .iter()
            .find(|tool| tool.name() == "manage_plugins")
            .expect("manage_plugins must be registered");
        assert!(tool.electron_native());
        assert_eq!(tool.permission(), "allow");
        let schema = tool.input_schema();
        let actions = schema["properties"]["action"]["enum"].as_array().unwrap();
        for action in [
            "list",
            "get",
            "validate",
            "save",
            "delete",
            "set_enabled",
            "set_config",
            "test",
        ] {
            assert!(actions.iter().any(|value| value == action), "{action}");
        }
        assert!(tool.description().contains("plugin:<id>"));
        assert!(tool.description().contains("chat_build_request"));
        assert!(tool.description().contains("plugin.json"));
    }

    #[tokio::test]
    async fn tool_reports_unavailable_registry_when_not_injected() {
        let temp = tempfile::tempdir().unwrap();
        let mut services = fixture(temp.path());
        services.plugins = None;
        let error = ManagePluginsTool
            .execute(json!({ "action": "list" }), &services)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("plugin registry unavailable"));
    }

    #[tokio::test]
    async fn tool_validates_saves_lists_gets_configures_and_tests_offline() {
        let temp = tempfile::tempdir().unwrap();
        let services = fixture(temp.path());

        let validation = ManagePluginsTool
            .execute(
                json!({
                    "action": "validate",
                    "manifest": sample_manifest(),
                    "files": { "main.lua": SAMPLE_LUA },
                }),
                &services,
            )
            .await
            .unwrap();
        assert_eq!(validation["ok"], true, "{validation}");

        let invalid = ManagePluginsTool
            .execute(
                json!({
                    "action": "save",
                    "manifest": { "schemaVersion": 1, "id": "Bad Id" },
                    "files": {},
                }),
                &services,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(invalid.contains("invalid_manifest"), "{invalid}");

        let bad_lua = ManagePluginsTool
            .execute(
                json!({
                    "action": "save",
                    "manifest": sample_manifest(),
                    "files": { "main.lua": "function chat_build_request(ctx)" },
                }),
                &services,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(bad_lua.contains("lua_syntax"), "{bad_lua}");

        let saved = ManagePluginsTool
            .execute(
                json!({
                    "action": "save",
                    "manifest": sample_manifest(),
                    "files": { "main.lua": SAMPLE_LUA },
                }),
                &services,
            )
            .await
            .unwrap();
        assert_eq!(saved["plugin"]["id"], "demo-chat");
        assert_eq!(saved["changedPluginId"], "demo-chat");
        assert!(saved["plugin"].get("config").is_none(), "save omits config");

        let listed = ManagePluginsTool
            .execute(json!({ "action": "list" }), &services)
            .await
            .unwrap();
        assert_eq!(listed["plugins"][0]["id"], "demo-chat");
        assert!(listed.get("changedPluginId").is_none());
        assert!(
            listed["plugins"][0].get("config").is_none(),
            "list omits config"
        );

        let fetched = ManagePluginsTool
            .execute(json!({ "action": "get", "id": "demo-chat" }), &services)
            .await
            .unwrap();
        assert_eq!(fetched["plugin"]["manifest"]["id"], "demo-chat");
        assert_eq!(fetched["plugin"]["files"][0]["path"], "main.lua");
        assert_eq!(fetched["plugin"]["config"]["apiVersion"], "2024-01-01");

        let configured = ManagePluginsTool
            .execute(
                json!({
                    "action": "set_config",
                    "id": "demo-chat",
                    "config": { "apiVersion": "2024-01-01", "temperature": 0.5, "unknown": "drop" },
                }),
                &services,
            )
            .await
            .unwrap();
        assert!(configured["plugin"].get("config").is_none());
        assert_eq!(configured["changedPluginId"], "demo-chat");

        let bad_config = ManagePluginsTool
            .execute(
                json!({
                    "action": "set_config",
                    "id": "demo-chat",
                    "config": { "apiVersion": "", "temperature": 9 },
                }),
                &services,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(bad_config.contains("invalid_config"), "{bad_config}");

        let offline = ManagePluginsTool
            .execute(
                json!({ "action": "test", "id": "demo-chat", "mode": "offline" }),
                &services,
            )
            .await
            .unwrap();
        assert_eq!(offline["ok"], true, "{offline}");

        let disabled = ManagePluginsTool
            .execute(
                json!({ "action": "set_enabled", "id": "demo-chat", "enabled": false }),
                &services,
            )
            .await
            .unwrap();
        assert!(disabled["plugin"].get("config").is_none());
        assert_eq!(disabled["plugin"]["enabled"], false);
        assert_eq!(disabled["changedPluginId"], "demo-chat");

        let deleted = ManagePluginsTool
            .execute(json!({ "action": "delete", "id": "demo-chat" }), &services)
            .await
            .unwrap();
        assert_eq!(deleted["ok"], true);
        assert_eq!(deleted["changedPluginId"], "demo-chat");
        let missing = ManagePluginsTool
            .execute(json!({ "action": "get", "id": "demo-chat" }), &services)
            .await
            .unwrap_err()
            .to_string();
        assert!(missing.contains("not_found"), "{missing}");
    }

    struct MockLuaProvider {
        reply: String,
        fail: bool,
    }

    #[async_trait]
    impl Provider for MockLuaProvider {
        fn name(&self) -> &str {
            "plugin:demo-chat"
        }

        fn model(&self) -> &str {
            "demo-model"
        }

        async fn chat_stream(
            &self,
            _system: Option<&str>,
            _messages: Vec<LlmMessage>,
            _tools: Vec<worldbase_providers::LlmTool>,
            _max_tokens: u32,
            _options: ChatOptions,
        ) -> Result<worldbase_providers::ChunkStream> {
            if self.fail {
                bail!("mock provider failure");
            }
            let chunks = vec![
                Ok(StreamChunk::TextDelta(self.reply.clone())),
                Ok(StreamChunk::Completed {
                    stop_reason: "stop".into(),
                    assistant: LlmMessage::text(LlmRole::Assistant, self.reply.clone()),
                    usage: TokenUsage {
                        input_tokens: 7,
                        output_tokens: 3,
                        ..Default::default()
                    },
                }),
            ];
            Ok(Box::pin(futures::stream::iter(chunks)))
        }
    }

    #[tokio::test]
    async fn live_probe_reports_reply_usage_and_failures() {
        let success = probe_provider_live(Arc::new(MockLuaProvider {
            reply: "hello".into(),
            fail: false,
        }))
        .await;
        assert!(success.ok);
        assert_eq!(success.reply.as_deref(), Some("hello"));
        let usage = success.usage.expect("live test includes usage");
        assert_eq!(usage.input_tokens, 7);
        assert_eq!(usage.output_tokens, 3);
        assert_eq!(success.checks[0].name, "live");

        let failure = probe_provider_live(Arc::new(MockLuaProvider {
            reply: String::new(),
            fail: true,
        }))
        .await;
        assert!(!failure.ok);
        assert!(failure.errors[0].contains("mock provider failure"));
        assert_eq!(failure.checks[0].ok, false);
    }

    #[tokio::test]
    async fn live_provider_resolution_requires_a_configured_provider_and_enabled_plugin() {
        let temp = tempfile::tempdir().unwrap();
        let plugins_root = temp.path().join("plugins");
        let store = Arc::new(Store::open(&temp.path().join("store.sqlite")).unwrap());
        let registry = PluginRegistry::new(store.clone(), plugins_root).unwrap();
        registry
            .save(
                sample_manifest(),
                BTreeMap::from([("main.lua".to_string(), SAMPLE_LUA.to_string())]),
                Some("ai"),
            )
            .unwrap();

        let missing = plugin_live_provider(
            &registry,
            &ProvidersConfig::default(),
            "demo-chat",
            None,
            None,
        )
        .err()
        .expect("missing provider must fail")
        .to_string();
        assert_eq!(missing, "no provider configured for plugin demo-chat");

        let providers: ProvidersConfig = serde_json::from_value(json!({
            "activeProviderId": "p1",
            "providers": [{
                "id": "p1",
                "name": "P1",
                "baseUrl": "http://127.0.0.1:1/v1",
                "apiKey": "",
                "apiProtocol": "plugin:demo-chat",
                "activeModel": "demo-model"
            }]
        }))
        .unwrap();
        registry.set_enabled("demo-chat", false).unwrap();
        let disabled = plugin_live_provider(&registry, &providers, "demo-chat", Some("p1"), None)
            .err()
            .expect("disabled plugin must fail")
            .to_string();
        assert!(disabled.contains("disabled"), "{disabled}");
    }

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut buffer = Vec::new();
        let mut body_length: Option<usize> = None;
        loop {
            let mut chunk = [0u8; 4096];
            let count =
                tokio::time::timeout(std::time::Duration::from_secs(5), socket.read(&mut chunk))
                    .await
                    .expect("timed out reading mock HTTP request")
                    .unwrap();
            assert!(count > 0, "client closed HTTP request early");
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
                if buffer.len() >= header_end + 4 + body_length.unwrap_or(0) {
                    return String::from_utf8_lossy(&buffer).into_owned();
                }
            }
        }
    }

    #[tokio::test]
    async fn live_tool_test_round_trips_through_plugin_lua_and_local_http_server() {
        use tokio::io::AsyncWriteExt;
        let temp = tempfile::tempdir().unwrap();
        let services = fixture(temp.path());
        ManagePluginsTool
            .execute(
                json!({
                    "action": "save",
                    "manifest": sample_manifest(),
                    "files": { "main.lua": SAMPLE_LUA },
                }),
                &services,
            )
            .await
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let _request = read_http_request(&mut socket).await;
                let body = "data: {\"choices\":[{\"delta\":{\"content\":\"hi there\"}}]}\n\ndata: {\"choices\":[{\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n";
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        });

        // Without a provider entry pointing at the plugin, live testing fails.
        let missing = ManagePluginsTool
            .execute(
                json!({ "action": "test", "id": "demo-chat", "mode": "live" }),
                &services,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(
            missing.contains("no provider configured for plugin demo-chat"),
            "{missing}"
        );

        services
            .store
            .set_setting(
                "providers",
                &json!({
                    "activeProviderId": "p1",
                    "providers": [{
                        "id": "p1",
                        "name": "P1",
                        "baseUrl": format!("http://{address}/v1"),
                        "apiKey": "test-key",
                        "apiProtocol": "plugin:demo-chat",
                        "activeModel": "demo-model"
                    }]
                }),
            )
            .unwrap();

        let result = ManagePluginsTool
            .execute(
                json!({ "action": "test", "id": "demo-chat", "mode": "live" }),
                &services,
            )
            .await
            .unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["reply"], "hi there");
        assert_eq!(result["usage"]["inputTokens"], 5);
        assert_eq!(result["usage"]["outputTokens"], 2);
        assert_eq!(result["checks"][0]["name"], "live");
        server.abort();
    }
}
