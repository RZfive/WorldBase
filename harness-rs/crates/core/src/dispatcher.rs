//! JSON-RPC dispatcher：所有 transport（stdio/WS/in-process）共用。
//!
//! 方法访问受 capabilities 约束：desktop 域方法在 excludes 含
//! subprocess/port_binding 的连接上返回 method not found。

use crate::hub::{Hub, RunHandle};
use anyhow::Result;
use async_trait::async_trait;
use base64::Engine;
use futures::StreamExt;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use worldbase_protocol::event::EventKind;
use worldbase_protocol::method::*;
use worldbase_protocol::rpc::ErrorObject;
use worldbase_protocol::types::*;

pub struct ConnectionContext {
    pub capabilities: Capabilities,
    /// 宿主能否应答权限询问。
    pub interactive: bool,
    /// Capabilities supplied by the initialize handshake.  The transport has
    /// a bootstrap value so requests can be dispatched before initialize,
    /// but all post-handshake behavior must use the negotiated value.
    negotiated_capabilities: std::sync::Mutex<Option<Capabilities>>,
}

impl ConnectionContext {
    pub fn new(capabilities: Capabilities) -> Self {
        // 宿主声明 interactive 特性即可应答权限询问 / ask_user（移动端 UI / 桌面端均可）
        let interactive = capabilities.features.iter().any(|f| f == "interactive");
        Self {
            capabilities,
            interactive,
            negotiated_capabilities: std::sync::Mutex::new(None),
        }
    }

    fn effective_capabilities(&self) -> Capabilities {
        self.negotiated_capabilities
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| self.capabilities.clone())
    }

    fn effective_interactive(&self) -> bool {
        self.effective_capabilities().has("interactive")
    }

    fn set_negotiated_capabilities(&self, capabilities: Capabilities) {
        *self.negotiated_capabilities.lock().unwrap() = Some(capabilities);
    }

    fn constrain_capabilities(&self, requested: Capabilities) -> Capabilities {
        let bootstrap = &self.capabilities;
        let mut excludes = bootstrap.excludes.clone();
        for excluded in requested.excludes {
            if !excludes.contains(&excluded) {
                excludes.push(excluded);
            }
        }

        let mut features = Vec::new();
        for feature in requested.features {
            if bootstrap.has(&feature)
                && !excludes.contains(&feature)
                && !features.contains(&feature)
            {
                features.push(feature);
            }
        }

        // The in-process mobile transport is the trust boundary. A peer may
        // identify a more specific mobile OS, but initialize cannot turn that
        // connection into a desktop/electron runtime. Desktop bootstraps still
        // accept a mobile platform request so clients can narrow themselves.
        let platform = if bootstrap.platform.starts_with("mobile")
            && !requested.platform.starts_with("mobile")
        {
            bootstrap.platform.clone()
        } else {
            requested.platform
        };

        Capabilities {
            platform,
            features,
            excludes,
        }
    }

    fn desktop_allowed(&self) -> bool {
        let capabilities = self.effective_capabilities();
        !capabilities.platform.starts_with("mobile")
            && capabilities.has("subprocess")
            && !capabilities.excluded("subprocess")
            && !capabilities.excluded("port_binding")
    }
}

pub async fn dispatch(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    method: &str,
    params: Value,
) -> std::result::Result<Value, ErrorObject> {
    // 域过滤
    if method_domain(method) == "desktop" && !ctx.desktop_allowed() {
        return Err(ErrorObject::method_not_found(method));
    }
    // The companion's own host still needs to reconcile its history after
    // a restart. A known ID must not let ordinary RPC clients resume, copy,
    // or modify a private thread that is absent from conversation.list.
    let target = match method {
        CONVERSATION_ENSURE
        | CONVERSATION_SYNC
        | CONVERSATION_MESSAGES
        | CONVERSATION_DELETE
        | CONVERSATION_RENAME => params.get("id"),
        CHAT_SEND | CONVERSATION_FORK | MEMORY_CONVERSATION => params.get("conversationId"),
        _ => None,
    };
    if target
        .and_then(Value::as_str)
        .is_some_and(worldbase_memory::is_companion_conversation)
        && ctx.effective_capabilities().platform != "electron"
    {
        return Err(params_err("conversation not found"));
    }
    // The LAN services answer by prefix, before the match on names: the
    // online groups take one method for each call the window makes.
    if is_lan_service_method(method) {
        return hub.lan.dispatch(method, params).await;
    }

    match method {
        INITIALIZE => initialize(hub, ctx, params),
        PING => Ok(json!({ "pong": true, "ts": worldbase_protocol::event::now_rfc3339() })),
        SHUTDOWN => Ok(json!({ "ok": true })),

        CONVERSATION_CREATE => conv_create(hub, params),
        CONVERSATION_ENSURE => conv_ensure(hub, params),
        CONVERSATION_SYNC => conv_sync(hub, params),
        CONVERSATION_LIST => conv_list(hub, params),
        CONVERSATION_MESSAGES => conv_messages(hub, params),
        CONVERSATION_DELETE => conv_delete(hub, params),
        CONVERSATION_RENAME => conv_rename(hub, params),
        CONVERSATION_PRUNE_CATALOG => conv_prune_catalog(hub, params),

        CHAT_SEND => chat_send(hub, ctx, params).await,
        CHAT_STEER => chat_steer(hub, params),
        CHAT_RESUME => chat_resume(hub, params).await,
        CHAT_ABORT => chat_abort(hub, params),
        CHAT_RESPOND => chat_respond(hub, params),
        CHAT_SET_AUTH_MODE => chat_set_auth_mode(hub, ctx, params),
        CHAT_SET_WORKSPACE_ROOT => chat_set_workspace_root(hub, params),

        TOOL_LIST => Ok(json!({
            "tools": worldbase_tools::descriptors(&hub.tools_for(&ctx.effective_capabilities()))
        })),
        TOOL_CALL => tool_call(hub, ctx, params).await,

        APPLICATION_LIST => application_list(hub, ctx, params),
        APPLICATION_GET => application_get(hub, params),
        APPLICATION_SET_ENABLED => application_set_enabled(hub, params),
        APPLICATION_REFRESH => application_refresh(hub),
        APPLICATION_GRANTS_LIST => application_grants_list(hub, params),
        APPLICATION_GRANTS_SAVE => application_grants_save(hub, params),
        APPLICATION_GRANTS_REVOKE => application_grants_revoke(hub, params),
        APPLICATION_AUDIT_LIST => application_audit_list(hub, params),
        APPLICATION_SEARCH => application_search(hub, params).await,
        APPLICATION_ACTIVATE => application_activate(hub, params).await,
        APPLICATION_INVOKE => application_invoke(hub, ctx, params).await,
        APPLICATION_HOST_STATE_CHANGED => application_host_state_changed(hub, params),

        SETTINGS_GET => settings_get(hub, params),
        SETTINGS_SET => settings_set(hub, params),
        REDACTIONS_LIST => Ok(json!({ "items": hub.store.recent_redactions() })),
        REDACTIONS_REVEAL => {
            let id = required_string_param(&params, &["id"], "id")?;
            let value = hub
                .store
                .reveal_redaction(id)
                .ok_or_else(|| params_err("redaction no longer available"))?;
            Ok(json!({ "value": value }))
        }
        REDACTIONS_CLEAR => {
            hub.store.clear_redactions();
            Ok(json!({ "ok": true }))
        }
        PERMISSIONS_COMPUTER_USE => Ok(worldbase_tools::computer_use::permission_status()),

        MEMORY_SEARCH => memory_search(hub, params),
        MEMORY_ADD => memory_add(hub, params),
        MEMORY_DELETE => memory_delete(hub, params),
        MEMORY_INGEST => memory_ingest(hub, params),
        MEMORY_LIST => memory_list(hub, params),
        MEMORY_PREFERENCES => {
            let update = serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
            let settings = hub.store.memory_settings(update).map_err(internal)?;
            serde_json::to_value(settings).map_err(internal)
        }
        MEMORY_CONVERSATION => {
            let id = required_string_param(&params, &["conversationId"], "conversationId")?;
            let mode = params
                .get("mode")
                .map(|m| serde_json::from_value(m.clone()))
                .transpose()
                .map_err(|e| params_err(e.to_string()))?;
            let review = params
                .get("withReview")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if review && mode.is_some() {
                return Err(params_err("review must be read-only"));
            }
            let current = hub.store.conversation_memory(id, mode).map_err(internal)?;
            if review {
                let summary = hub.store.conversation_memory_review(id).map_err(internal)?;
                return Ok(json!({"mode":current,"review":summary}));
            }
            Ok(json!({"mode":current}))
        }
        MEMORY_SAVE => memory_save(hub, params),
        MEMORY_PIN => memory_pin(hub, params),
        MEMORY_COMPACT => memory_compact(hub, params),
        MEMORY_COMPACT_WITH_MODEL => {
            let provider_id = optional_string_value(&params, &["providerId"])?;
            let model = optional_string_value(&params, &["model"])?;
            let id = crate::memory_compaction::start(hub, provider_id, model).map_err(internal)?;
            Ok(json!({ "id": id }))
        }
        MEMORY_COMPACT_STATUS => memory_compact_status(hub),
        MEMORY_ORGANIZE_TRACES => hub.store.organize_traces(params).map_err(internal),
        MEMORY_PREPARE_EMBEDDING => memory_prepare_embedding(hub, params),
        MEMORY_CONFIGURE_EMBEDDING => memory_configure_embedding(hub, params).await,
        MEMORY_INDEX_STATUS => hub.memory_queue.index_status().await.map_err(internal),

        SKILL_LIST => skill_list(hub).await,
        SKILL_RUN => skill_run(hub, params).await,

        SCHEDULE_LIST => schedule_list(hub),
        SCHEDULE_CREATE => schedule_create(hub, params),
        SCHEDULE_UPDATE => schedule_update(hub, params),
        SCHEDULE_DELETE => schedule_delete(hub, params),
        SCHEDULE_RUN => schedule_run(hub, ctx, params).await,

        GROUP_OPEN_ROOM => open_agent_room(hub, ctx, params),
        GROUP_CREATE => group_create(hub, params),
        GROUP_GET => group_get(hub, params),
        GROUP_ADD_MEMBER => group_add_member(hub, params),
        GROUP_ADD_LOCAL_WORKER => group_save_local_worker(hub, params, None),
        GROUP_UPDATE_LOCAL_WORKER => {
            let worker_id = required_string_param(&params, &["workerId"], "workerId")?.to_owned();
            group_save_local_worker(hub, params, Some(&worker_id))
        }
        GROUP_REMOVE_LOCAL_WORKER => group_remove_local_worker(hub, params),
        GROUP_CLEAR_CONTEXT => group_clear_context(hub, params),
        GROUP_RECORD_HANDOFF => group_record_handoff(hub, params),
        GROUP_MESSAGE => group_message(hub, ctx, params),
        GROUP_BLACKBOARD_ADD => group_blackboard_add(hub, params),

        LAN_DISCOVERY_START => lan_discovery_start(hub, params),
        LAN_DISCOVERY_UPDATE => lan_discovery_update(hub, params),
        LAN_DISCOVERY_STOP => {
            hub.lan_discovery.stop();
            Ok(serde_json::to_value(hub.lan_discovery.status()).unwrap())
        }
        LAN_DISCOVERY_STATUS => Ok(serde_json::to_value(hub.lan_discovery.status()).unwrap()),
        LAN_DISCOVERY_REFRESH => Ok(serde_json::to_value(hub.lan_discovery.refresh()).unwrap()),

        MCP_LIST => Ok(
            json!({ "servers": hub.mcp.server_names().await, "tools": hub.mcp.list_tools().await }),
        ),
        MCP_CALL => mcp_call(hub, ctx, params).await,
        MCP_RELOAD => mcp_reload(hub, ctx, params).await,
        MCP_STATUS => Ok(serde_json::to_value(hub.mcp.state_snapshot().await).unwrap()),
        MCP_LOOKUP_SKILL => mcp_lookup_skill(hub, params).await,
        MCP_READ_SKILL_FILE => mcp_read_skill_file(hub, params).await,
        MCP_REFRESH => mcp_refresh(hub, params).await,
        MCP_DISCONNECT => mcp_disconnect(hub, params).await,

        DOC_PARSE => doc_parse(hub, params),
        DOC_WRITE => doc_write(hub, params),
        DOC_REWRITE => crate::document_rewrite::rewrite(hub, params).await,
        DOC_IMPORT => doc_import(hub, params),
        DOC_LIST => doc_list(hub, params),
        DOC_GET => doc_get(hub, params),
        DOC_PREVIEW_ENSURE => doc_preview_ensure(hub, params).await,
        DOC_PREVIEW_READ => doc_preview_read(hub, params),
        DOC_OPEN_ORIGINAL => doc_open_original(hub, params).await,
        DOC_REMOVE => doc_remove(hub, params),
        DOC_EDIT_SOURCE => doc_edit_source(hub, params),
        DOC_DRAFT_STAGE_EDITS => doc_draft_stage_edits(hub, params),
        DOC_DRAFT_APPLY => doc_draft_apply(hub, params),
        DOC_DRAFT_SAVE_AS => doc_draft_save_as(hub, params),
        DOC_DRAFT_DISCARD => doc_draft_discard(hub, params),
        DOC_DRAFT_GET => doc_draft_get(hub, params),
        DOC_SELECTION_LIST => doc_selection_list(hub, params),
        DOC_SELECTION_CREATE => doc_selection_create(hub, params),
        DOC_SELECTION_UPDATE => doc_selection_update(hub, params),
        DOC_SELECTION_REMOVE => doc_selection_remove(hub, params),
        DOC_SELECTION_PROMPT => doc_selection_prompt(hub, params),

        PROJECT_LIST => Ok(json!({ "projects": hub.projects.project_metas().map_err(internal)? })),
        PROJECT_CREATE => project_create(hub, params).await,
        PROJECT_DEV_START => project_dev_start(hub, params).await,
        PROJECT_DEV_STOP => project_dev_stop(hub, params).await,
        PROJECT_STATUS => project_status(hub, params).await,
        PROJECT_GET => project_get(hub, params),
        PROJECT_TREE => project_tree(hub, params),
        PROJECT_FILE_READ => project_file_read(hub, params),
        PROJECT_FILE_WRITE => project_file_write(hub, params),
        PROJECT_META_UPDATE => project_meta_update(hub, params),
        PROJECT_DELETE => project_delete(hub, params).await,
        PROJECT_BUILD_RUN => project_build_run(hub, params).await,
        PROJECT_BUILD_CLEANUP => project_build_cleanup(hub, params).await,
        PROJECT_BUILD_REBUILD => project_build_rebuild(hub, params).await,
        PROJECT_BUILD_NEEDS_REBUILD => project_build_needs_rebuild(hub, params),
        PROJECT_GATEWAY_SERVICE_MAP => project_gateway_service_map(hub).await,
        PROJECT_GATEWAY_START_ALL => project_gateway_start_all(hub).await,
        PROJECT_GATEWAY_STOP_ALL => project_gateway_stop_all(hub).await,
        PROJECT_GATEWAY_SET_RESTART_POLICY => project_gateway_set_restart_policy(hub, params),
        PROJECT_PROCESS_SNAPSHOT => project_process_snapshot(hub).await,
        PROJECT_PROCESS_RESTART => project_process_restart(hub, params).await,
        PROJECT_PROCESS_STOP => project_process_stop(hub, params).await,
        PROJECT_PROCESS_FORCE_KILL => project_process_force_kill(hub, params).await,
        PROJECT_PROCESS_KILL_ORPHAN => project_process_kill_orphan(hub, params).await,
        PROJECT_PROCESS_CLEANUP_ORPHANS => project_process_cleanup_orphans(hub).await,
        PROJECT_DATA_QUERY => project_data_query(hub, params),
        PROJECT_DATA_SUMMARY => project_data_summary(hub, params),
        PROJECT_DATA_LIST_ALL => project_data_list_all(hub),
        PROJECT_DATA_QUERY_TABLE => project_data_query_table(hub, params),
        PROJECT_DATA_SCHEMA => project_data_schema(hub, params),
        PROJECT_DATA_TABLES => project_data_tables(hub, params),
        PROJECT_DATA_RECORDS_QUERY => project_data_records_query(hub, params),
        PROJECT_DATA_RECORDS_SAVE => project_data_records_save(hub, params),
        PROJECT_LOGS => project_logs(hub, params).await,
        PROJECT_LOGS_APPEND => project_logs_append(hub, params).await,
        PROJECT_ANALYZE => project_analyze(hub, params),
        PROJECT_PACKAGE_EXPORT => project_package_export(hub, params),
        PROJECT_PACKAGE_IMPORT => project_package_import(hub, params),

        WORKSPACE_LIST => workspace_list(hub, params),
        WORKSPACE_READ => workspace_read(hub, params),

        EXEC_RUN => exec_run(hub, ctx, params).await,

        PROVIDER_LIST => Ok(json!({ "providers": hub.providers_config() })),
        PROVIDER_FETCH_MODELS => provider_fetch_models(hub, params).await,
        PROVIDER_DETECT_PROTOCOL => provider_detect_protocol(hub, params).await,
        PROVIDER_SAVE => provider_save(hub, params),
        PROVIDER_DELETE => provider_delete(hub, params),
        PROVIDER_SET_ACTIVE => provider_set_active(hub, params),

        PLUGIN_LIST => plugin_list(hub),
        PLUGIN_GET => plugin_get(hub, params),
        PLUGIN_SAVE => plugin_save(hub, params),
        PLUGIN_VALIDATE => plugin_validate(params),
        PLUGIN_DELETE => plugin_delete(hub, params),
        PLUGIN_SET_ENABLED => plugin_set_enabled(hub, params),
        PLUGIN_SET_CONFIG => plugin_set_config(hub, params),
        PLUGIN_TEST => plugin_test(hub, params).await,
        PLUGIN_LOGS => plugin_logs(hub, params),

        AGENT_LIST => Ok(json!({ "agents": hub.store.list_agents().map_err(internal)? })),
        AGENT_GET => agent_get(hub, params),
        AGENT_SAVE => agent_save(hub, params),
        AGENT_DELETE => agent_delete(hub, params),
        AGENT_GROUP_LIST => agent_group_list(hub),
        AGENT_GROUP_GET => agent_group_get(hub, params),
        AGENT_GROUP_SAVE => agent_group_save(hub, params),
        AGENT_GROUP_DELETE => agent_group_delete(hub, params),

        STUDIO_GENERATE => studio_generate(hub, params),
        STUDIO_PROMPT_OPTIMIZE => studio_prompt_optimize(hub, params).await,
        STUDIO_LIST => studio_list(hub, params),
        STUDIO_DELETE => studio_delete(hub, params),
        STUDIO_TAG => studio_tag(hub, params),
        STUDIO_FOLDER => studio_folder(hub, params),
        STUDIO_LIBRARY_QUERY => studio_library_query(hub, params),
        STUDIO_LIBRARY_READ => studio_library_read(hub, params),
        STUDIO_LIBRARY_DELETE_MANY => studio_library_delete_many(hub, params),
        STUDIO_LIBRARY_SET_FOLDER => studio_library_set_folder(hub, params),
        STUDIO_LIBRARY_SET_TAGS => studio_library_set_tags(hub, params),
        STUDIO_LIBRARY_LIST_FOLDERS => studio_library_list_folders(hub),
        STUDIO_LIBRARY_CREATE_FOLDER => studio_library_create_folder(hub, params),
        STUDIO_LIBRARY_RENAME_FOLDER => studio_library_rename_folder(hub, params),
        STUDIO_LIBRARY_DELETE_FOLDER => studio_library_delete_folder(hub, params),
        STUDIO_LIBRARY_LIST_TAGS => studio_library_list_tags(hub),
        STUDIO_LIBRARY_EXPORT => studio_library_export(hub, params),
        STUDIO_TASKS_LOAD => studio_tasks_load(hub),
        STUDIO_TASKS_SAVE => studio_tasks_save(hub, params),
        STUDIO_TASKS_DRAIN => studio_tasks_drain(hub),

        USAGE_SUMMARY => {
            let days = u32::try_from(optional_u64_param(&params, &["days"], 30, "days")?)
                .map_err(|_| params_err("days is too large"))?;
            let summary = hub.store.usage_summary(days).map_err(internal)?;
            Ok(serde_json::to_value(&summary).unwrap())
        }

        LIGHTAPP_LIST => {
            let apps = hub.store.list_lightapps().map_err(internal)?;
            Ok(json!({ "apps": apps }))
        }
        LIGHTAPP_GET => {
            let id = required_string_param(&params, &["id"], "id")?;
            let app = hub.store.get_lightapp(id).map_err(internal)?;
            Ok(json!({"app": app}))
        }
        LIGHTAPP_SAVE => {
            if ctx.effective_capabilities().platform.starts_with("mobile") {
                worldbase_tools::lightapp_tool::validate_mobile(&params).map_err(internal)?;
            }
            let app = worldbase_tools::lightapp_tool::save(&hub.store, params)
                .await
                .map_err(|e| params_err(format!("{e:#}")))?;
            hub.application_registry
                .sync_light_apps()
                .map_err(internal)?;
            Ok(json!({"app": app}))
        }
        LIGHTAPP_INVOKE => {
            let id = required_string_param(&params, &["id"], "id")?;
            let name = required_string_param(&params, &["name"], "name")?;
            let version = optional_string_value(&params, &["version"])?;
            let input = params.get("input").cloned().unwrap_or_else(|| json!({}));
            let result =
                worldbase_tools::lightapp_tool::invoke(&hub.store, id, name, input, version)
                    .await
                    .map_err(internal)?;
            Ok(json!({"result": result}))
        }
        LIGHTAPP_STATE | LIGHTAPP_PATCH => {
            let id = required_string_param(&params, &["id"], "id")?;
            let version = optional_string_value(&params, &["version"])?;
            let patch = if method == LIGHTAPP_PATCH {
                Some(
                    params
                        .get("patch")
                        .ok_or_else(|| params_err("missing patch"))?,
                )
            } else {
                None
            };
            let state = worldbase_tools::lightapp_tool::state(&hub.store, id, patch, version)
                .await
                .map_err(internal)?;
            Ok(json!({"state": state}))
        }
        LIGHTAPP_DELETE => {
            let id = required_string_param(&params, &["id"], "id")?;
            let deleted = hub.store.delete_lightapp(id).map_err(internal)?;
            hub.application_registry
                .sync_light_apps()
                .map_err(internal)?;
            Ok(json!({ "deleted": deleted }))
        }

        CONVERSATION_FORK => conversation_fork(hub, params),

        GROUP_INJECT => group_inject(hub, params),
        GROUP_BOARD_UPDATE => group_board_update(hub, params).await,

        SKILL_SAVE => skill_save(hub, params),
        SKILL_DELETE => skill_delete(hub, params),

        HOST_RESPOND => {
            // Electron sends camelCase, while Flutter and older generic
            // JSON-RPC callers may retain the protocol's snake_case field
            // spelling. Keep host responses symmetric with chat.respond and
            // the other compatibility-aware endpoints so a valid callback is
            // not reported as a misleading missing-parameter error.
            let request_id =
                required_string_param(&params, &["requestId", "request_id"], "requestId")?;
            let result = params.get("result").cloned().unwrap_or(Value::Null);
            Ok(json!({ "delivered": hub.host_respond(request_id, result) }))
        }

        _ => Err(ErrorObject::method_not_found(method)),
    }
}

fn internal(e: impl std::fmt::Display) -> ErrorObject {
    ErrorObject::internal(e.to_string())
}

fn params_err(msg: impl Into<String>) -> ErrorObject {
    ErrorObject::invalid_params(msg)
}

/// Read one required string from a set of wire-compatible aliases.
///
/// The dispatcher deliberately distinguishes a missing field from a field
/// with the wrong JSON type.  A number of the original handlers used
/// `and_then(Value::as_str)` and then fell through to a "missing" error (or,
/// worse, a default), which made malformed Electron/Flutter requests very
/// difficult to diagnose.  Canonical aliases are checked in order and a
/// present value always wins, even when it is invalid; callers must not fall
/// back to another spelling after a type error.
fn required_string_param<'a>(
    params: &'a Value,
    aliases: &[&str],
    label: &str,
) -> Result<&'a str, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Err(params_err(format!("missing {label}")));
    };
    let value = value
        .as_str()
        .ok_or_else(|| params_err(format!("{key} must be a string")))?;
    if value.trim().is_empty() {
        return Err(params_err(format!("{label} must not be empty")));
    }
    Ok(value)
}

/// Read an optional string while retaining the Node convention that explicit
/// `null` clears an optional value.  Invalid non-null values are rejected.
fn optional_string_value<'a>(
    params: &'a Value,
    aliases: &[&str],
) -> Result<Option<&'a str>, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_str()
        .map(Some)
        .ok_or_else(|| params_err(format!("{key} must be a string")))
}

fn optional_string_param_strict(
    params: &Value,
    aliases: &[&str],
    _label: &str,
) -> Result<Option<String>, ErrorObject> {
    Ok(optional_string_value(params, aliases)?.map(ToOwned::to_owned))
}

/// Read a string array without silently dropping malformed elements.
fn string_array_param(
    params: &Value,
    aliases: &[&str],
    label: &str,
) -> Result<Vec<String>, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let values = value
        .as_array()
        .ok_or_else(|| params_err(format!("{key} must be an array of strings")))?;
    let mut result = Vec::with_capacity(values.len());
    for (index, value) in values.iter().enumerate() {
        let item = value
            .as_str()
            .ok_or_else(|| params_err(format!("{label}[{index}] must be a string")))?;
        let item = item.trim();
        if !item.is_empty() && !result.iter().any(|known| known == item) {
            result.push(item.to_string());
        }
    }
    Ok(result)
}

fn optional_bool_param(
    params: &Value,
    aliases: &[&str],
    default: bool,
    _label: &str,
) -> Result<bool, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(default);
    };
    if value.is_null() {
        return Ok(default);
    }
    value
        .as_bool()
        .ok_or_else(|| params_err(format!("{key} must be a boolean")))
}

fn required_bool_param(params: &Value, aliases: &[&str], label: &str) -> Result<bool, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Err(params_err(format!("missing {label}")));
    };
    value
        .as_bool()
        .ok_or_else(|| params_err(format!("{key} must be a boolean")))
}

fn optional_u64_param(
    params: &Value,
    aliases: &[&str],
    default: u64,
    _label: &str,
) -> Result<u64, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(default);
    };
    if value.is_null() {
        return Ok(default);
    }
    value
        .as_u64()
        .ok_or_else(|| params_err(format!("{key} must be a non-negative integer")))
}

fn optional_u64_value(
    params: &Value,
    aliases: &[&str],
    label: &str,
) -> Result<Option<u64>, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_u64()
        .map(Some)
        .ok_or_else(|| params_err(format!("{key} must be a non-negative integer ({label})")))
}

fn required_u64_param(params: &Value, aliases: &[&str], label: &str) -> Result<u64, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Err(params_err(format!("missing {label}")));
    };
    value
        .as_u64()
        .ok_or_else(|| params_err(format!("{key} must be a non-negative integer")))
}

fn optional_object_value(
    params: &Value,
    key: &str,
    label: &str,
) -> Result<Option<Value>, ErrorObject> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(_)) => Ok(params.get(key).cloned()),
        Some(_) => Err(params_err(format!("{key} must be an object ({label})"))),
    }
}

fn optional_string_array_value(
    params: &Value,
    key: &str,
    label: &str,
) -> Result<Option<Value>, ErrorObject> {
    let Some(value) = params.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let values = value
        .as_array()
        .ok_or_else(|| params_err(format!("{key} must be an array of strings ({label})")))?;
    for (index, value) in values.iter().enumerate() {
        if !value.is_string() {
            return Err(params_err(format!(
                "{key}[{index}] must be a string ({label})"
            )));
        }
    }
    Ok(Some(value.clone()))
}

// ---------- initialize ----------

fn initialize(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let init: InitializeParams =
        serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    if !init.protocol_version.starts_with("1.") {
        return Err(ErrorObject::new(
            worldbase_protocol::rpc::SERVER_ERROR,
            format!("unsupported protocol version: {}", init.protocol_version),
        ));
    }
    // A handshake may narrow the transport bootstrap, but it cannot grant
    // capabilities the transport did not start with. This is particularly
    // important for the in-process mobile transport: untrusted initialize
    // params must not recover subprocess or desktop access.
    let capabilities = ctx.constrain_capabilities(init.capabilities);
    ctx.set_negotiated_capabilities(capabilities.clone());
    // `available_domains` is capability metadata, not a duplicate method
    // catalog. Individual callable methods remain in `ALL_METHODS` and are
    // enforced by dispatch; report the literal domain names promised by the
    // protocol so hosts can make capability-level UI decisions.
    let available_domains = ["core", "desktop"]
        .into_iter()
        .filter(|domain| *domain != "desktop" || ctx.desktop_allowed())
        .map(str::to_string)
        .collect();
    Ok(serde_json::to_value(InitializeResult {
        protocol_version: worldbase_protocol::PROTOCOL_VERSION.into(),
        server_version: worldbase_protocol::SERVER_VERSION.into(),
        local_execution_v2: capabilities.platform == "electron"
            && ctx.effective_interactive()
            && crate::approval_review::ApprovalSession::supports_full(&capabilities),
        available_tools: worldbase_tools::descriptors(&hub.tools_for(&capabilities)),
        available_domains,
    })
    .unwrap())
}

// ---------- conversations ----------

fn conv_create(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let title = optional_string_value(&params, &["title"])?.unwrap_or("新对话");
    let agent_id = optional_string_value(&params, &["agentId", "agent_id"])?;
    let mode = params
        .get("memoryMode")
        .map(|m| serde_json::from_value(m.clone()))
        .transpose()
        .map_err(|e| params_err(e.to_string()))?
        .unwrap_or_default();
    let meta = hub
        .store
        .create_conversation_with_memory(title, agent_id, mode)
        .map_err(internal)?;
    Ok(serde_json::to_value(meta).unwrap())
}

fn conv_ensure(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let title = optional_string_value(&params, &["title"])?.unwrap_or("新对话");
    let agent_id = optional_string_value(&params, &["agentId", "agent_id"])?;
    let meta = hub
        .store
        .ensure_conversation(id, title, agent_id)
        .map_err(internal)?;
    Ok(serde_json::to_value(meta).unwrap())
}

fn conversation_has_active_run(hub: &Hub, conversation_id: &str) -> bool {
    hub.runs
        .lock()
        .unwrap()
        .values()
        .any(|run| run.conversation_id == conversation_id)
}

fn conv_sync(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let sync: ConversationSyncParams =
        serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    if sync.id.trim().is_empty() {
        return Err(params_err("missing id"));
    }
    let title = sync.title.as_deref();
    let listed = sync.listed;
    let updated_at = sync
        .updated_at
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let conversation = hub
        .store
        .ensure_conversation(
            &sync.id,
            title.unwrap_or("新对话"),
            sync.agent_id.as_deref(),
        )
        .map_err(internal)?;
    hub.store
        .update_conversation_metadata(&sync.id, title, listed, updated_at)
        .map_err(internal)?;
    let active_run = conversation_has_active_run(hub, &sync.id);
    if sync.authoritative && sync.catalog_mirror {
        if active_run {
            return Ok(json!({
                "id": sync.id,
                "messageCount": conversation.message_count,
                "synced": false,
                "reason": "conversation_has_active_run"
            }));
        }
        let mirror_only = hub
            .store
            .is_catalog_mirror_only(&sync.id)
            .map_err(internal)?;
        if conversation.message_count == 0 || mirror_only {
            hub.store
                .replace_messages(&sync.id, &sync.messages)
                .map_err(internal)?;
            hub.store
                .set_catalog_mirror_only(&sync.id, true)
                .map_err(internal)?;
            return Ok(json!({
                "id": sync.id,
                "messageCount": sync.messages.len(),
                "synced": true,
                "catalogMirror": true
            }));
        }
        // Electron's catalog sync carries flattened display text without
        // provider thinking signatures or hidden tool carriers. Keep the
        // richer Rust provider history already stored for this conversation.
        return Ok(json!({
            "id": sync.id,
            "messageCount": conversation.message_count,
            "synced": false,
            "reason": "provider_history_preserved"
        }));
    }
    // A host save can arrive while Rust is still streaming (Electron debounce
    // and incremental saves send authoritative snapshots). Never replace live
    // Rust history out from under an active run; fall through to the
    // append-only/merge path instead.
    if sync.authoritative && !active_run {
        // Electron's public chat model intentionally stores only visible
        // reasoning text. Rust's provider history may additionally contain
        // opaque Anthropic thinking signatures/redacted payloads. Preserve
        // those blocks when a restart re-syncs an otherwise identical host
        // snapshot, or the next tool continuation will fail signature
        // validation with a 400.
        let messages = hub
            .store
            .with_message_history(&sync.id, |rows| merge_provider_parts(rows, sync.messages))
            .map_err(internal)?;
        hub.store
            .replace_messages(&sync.id, &messages)
            .map_err(internal)?;
        hub.store
            .set_catalog_mirror_only(&sync.id, false)
            .map_err(internal)?;
        return Ok(json!({
            "id": sync.id,
            "messageCount": messages.len(),
            "synced": true,
            "authoritative": true
        }));
    }
    // Rust is the source of truth after a stream has started.  A renderer can
    // retry this bridge call or switch settings repeatedly, so only append a
    // missing host suffix; never duplicate or erase Rust tool history. Rust
    // may have extra empty tool-result rows not represented in Electron JSON.
    let prefix =
        hub.store
            .with_message_history(&sync.id, |rows| {
                let mut host_index = 0;
                for row in rows {
                    let stored = row?;
                    if sync.messages.get(host_index).is_some_and(|host| {
                        stored.role == host.role && stored.content == host.content
                    }) {
                        host_index += 1;
                    } else if !stored.content.is_empty() || stored.tool_results.is_empty() {
                        return Ok(None);
                    }
                }
                Ok(Some(host_index))
            })
            .map_err(internal)?;
    let Some(host_index) = prefix else {
        return Ok(json!({
            "id": sync.id,
            "messageCount": conversation.message_count,
            "synced": false,
            "reason": "rust_history_is_newer_or_diverged"
        }));
    };
    if conversation.message_count == 0 {
        hub.store
            .replace_messages(&sync.id, &sync.messages)
            .map_err(internal)?;
    } else {
        for message in sync.messages.iter().skip(host_index) {
            hub.store
                .append_message(&sync.id, message)
                .map_err(internal)?;
        }
    }
    let message_count = hub
        .store
        .get_conversation(&sync.id)
        .map_err(internal)?
        .map(|meta| meta.message_count)
        .unwrap_or(0);
    Ok(json!({
        "id": sync.id,
        "messageCount": message_count,
        "synced": true
    }))
}

/// Reattach provider-private content blocks that are absent from the host's
/// visible message snapshot. Electron can only round-trip text/images today,
/// while Anthropic requires a prior thinking signature (or redacted payload)
/// to be sent unchanged with a subsequent tool result. Matching the complete
/// visible message shape avoids carrying a signature across edits or forks.
fn merge_provider_parts(
    mut existing: impl Iterator<Item = Result<ChatMessage>>,
    incoming: Vec<ChatMessage>,
) -> Result<Vec<ChatMessage>> {
    let mut merged = Vec::with_capacity(incoming.len());
    let mut incoming = incoming.into_iter();
    while let Some(mut message) = incoming.next() {
        // Only commit skipped tool carriers when the next visible message
        // matches. A branch edit must not inherit a trailing hidden run.
        let checkpoint = merged.len();
        let previous = loop {
            let Some(row) = existing.next() else {
                merged.truncate(checkpoint);
                merged.push(message);
                merged.extend(incoming);
                return Ok(merged);
            };
            let previous = row?;
            if same_message_shape(&previous, &message) {
                break previous;
            }
            if !previous.tool_calls.is_empty() || !previous.tool_results.is_empty() {
                merged.push(previous);
            }
        };

        if previous.parts.iter().any(is_provider_part) {
            if message.tool_calls.is_empty() && message.tool_results.is_empty() {
                message.tool_calls = previous.tool_calls;
                message.tool_results = previous.tool_results;
            }
            if !message.parts.iter().any(is_provider_part) {
                // Visible projections matched, including images. Move the
                // canonical provider order, restoring a legacy text-only slot.
                message.parts = previous.parts;
                if message.parts.iter().all(is_provider_part) && !previous.content.is_empty() {
                    message.parts.push(ChatContentPart::Text {
                        text: previous.content,
                    });
                }
            }
        }
        merged.push(message);
    }
    Ok(merged)
}

fn is_provider_part(part: &ChatContentPart) -> bool {
    matches!(
        part,
        ChatContentPart::Thinking { .. } | ChatContentPart::RedactedThinking { .. }
    )
}

/// Compare borrowed text and image URLs. Serializing the parts just to
/// compare them duplicated every base64 attachment several times per sync.
#[derive(PartialEq)]
enum VisiblePart<'a> {
    Text(&'a str),
    Image(&'a str),
}

fn visible_parts(message: &ChatMessage) -> impl Iterator<Item = VisiblePart<'_>> {
    let mut parts = message
        .parts
        .iter()
        .filter_map(|part| match part {
            ChatContentPart::Text { text } => Some(VisiblePart::Text(text)),
            ChatContentPart::ImageUrl { image_url } => Some(VisiblePart::Image(&image_url.url)),
            _ => None,
        })
        .peekable();
    // Legacy snapshots can store visible text solely in content.
    let fallback = (parts.peek().is_none() && !message.content.is_empty())
        .then_some(VisiblePart::Text(message.content.as_str()));
    parts.chain(fallback)
}

fn same_message_shape(left: &ChatMessage, right: &ChatMessage) -> bool {
    left.role == right.role
        && visible_parts(left).eq(visible_parts(right))
        && ((right.tool_calls.is_empty() && right.tool_results.is_empty())
            || (left.tool_calls == right.tool_calls && left.tool_results == right.tool_results))
}

fn conv_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let limit = u32::try_from(optional_u64_param(&params, &["limit"], 50, "limit")?)
        .map_err(|_| params_err("limit is too large"))?;
    let offset = u32::try_from(optional_u64_param(&params, &["offset"], 0, "offset")?)
        .map_err(|_| params_err("offset is too large"))?;
    let query = optional_string_value(&params, &["query"])?.unwrap_or("");
    let ids = if params.get("ids").is_some_and(|v| !v.is_null()) {
        Some(string_array_param(&params, &["ids"], "ids")?)
    } else {
        None
    };
    let list = hub
        .store
        .conversation_page(query, limit, offset, ids.as_deref())
        .map_err(internal)?;
    Ok(json!({ "conversations": list }))
}

fn conv_messages(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let limit = u32::try_from(optional_u64_param(&params, &["limit"], 200, "limit")?)
        .map_err(|_| params_err("limit is too large"))?;
    let messages = hub.store.list_messages(id, limit).map_err(internal)?;
    if id.starts_with("group-") && params.get("roomTranscript") == Some(&Value::Bool(true)) {
        // The UI needs the complete public message, not the truncated window
        // supplied to read_room_messages, or private storage headers.
        let rows: Vec<Value> = messages
            .into_iter()
            .map(|message| {
                let (author, body) = group_history_content(&message.role, &message.content);
                let mut row = json!(message);
                if message.role == Role::Assistant {
                    row["content"] =
                        json!(worldbase_group::GroupEngine::sanitize_member_output(body));
                    row["member"] = json!(author);
                }
                row
            })
            .collect();
        return Ok(json!({ "messages": rows }));
    }
    Ok(json!({ "messages": messages }))
}

fn conv_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    hub.store.delete_conversation(id).map_err(internal)?;
    Ok(json!({ "deleted": true }))
}

fn conv_rename(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let title = required_string_param(&params, &["title"], "title")?;
    hub.store.rename_conversation(id, title).map_err(internal)?;
    Ok(json!({ "renamed": true }))
}

fn conv_prune_catalog(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let ids = params
        .get("ids")
        .and_then(Value::as_array)
        .ok_or_else(|| params_err("ids must be an array of conversation ids"))?;
    let mut normalized = Vec::with_capacity(ids.len());
    for id in ids {
        let id = id
            .as_str()
            .ok_or_else(|| params_err("ids must contain strings"))?
            .trim();
        if !id.is_empty() {
            normalized.push(id.to_string());
        }
    }
    let unlisted = hub
        .store
        .unlist_conversations_except(&normalized)
        .map_err(internal)?;
    Ok(json!({ "listed": normalized.len(), "unlisted": unlisted }))
}

// ---------- chat ----------

async fn chat_send(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    // The desktop process marks direct, local conversations. Its other
    // transports share this connection but not the user's access grant.
    let mut caps = ctx.effective_capabilities();
    if params["localChat"] != true {
        caps.features.retain(|f| f != crate::agent::LOCAL_EXECUTION);
    }
    let p: ChatSendParams =
        serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    if p.context.auth_mode == Some(AuthMode::Full) {
        if !crate::approval_review::ApprovalSession::supports_full(&caps)
            || (caps.platform == "electron" && !ctx.effective_interactive())
            || p.context.read_only_workspace_roots.is_some()
        {
            return Err(params_err("full access requires a local chat"));
        }
    }
    if p.context.side_chat_history.is_none()
        && hub
            .store
            .get_conversation(&p.conversation_id)
            .map_err(internal)?
            .is_none()
    {
        return Err(params_err("conversation not found"));
    }
    if let Some(embedding) = p.context.memory_embedding.clone().filter(|_| {
        p.context.memory_mode.can_read()
            && hub
                .store
                .live_memory_mode(Some(&p.conversation_id))
                .can_read()
            && hub.store.configured_embeddings_allowed()
    }) {
        validate_embedding_config(&embedding)?;
        hub.memory_queue.set_config(Some(embedding)).await;
        hub.memory_queue.start().await;
    }
    let run = crate::agent::start_chat(
        hub.clone(),
        p.conversation_id.clone(),
        p.text.clone(),
        p.content_parts.clone(),
        caps,
        ctx.effective_interactive(),
        p.agent_id.clone(),
        p.provider_id.clone(),
        p.model.clone(),
        p.context,
    )
    .map_err(internal)?;
    let run_capability_token = Some(run.run_capability_token.clone());
    Ok(serde_json::to_value(ChatSendResult {
        stream_id: run.stream_id,
        user_message_seq: 0,
        run_capability_token,
    })
    .unwrap())
}

async fn chat_resume(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let p: ChatResumeParams =
        serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    let channel = hub.streams.lock().unwrap().get(&p.stream_id).cloned();
    let Some(channel) = channel else {
        return Err(ErrorObject::new(
            worldbase_protocol::rpc::SERVER_ERROR,
            "stream not found or expired",
        ));
    };
    let frames = channel.replay(p.after_seq).await;
    Ok(json!({ "events": frames }))
}

fn chat_steer(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let p: ChatSteerParams =
        serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    let text = p.text.trim();
    if p.stream_id.trim().is_empty() || text.is_empty() || text.len() > 64 * 1024 {
        return Err(params_err(
            "streamId and 1–65536 bytes of text are required",
        ));
    }
    let mut runs = hub.runs.lock().unwrap();
    let queued = runs.get_mut(&p.stream_id).is_some_and(|run| {
        if run.abort.is_cancelled() || !run.steering.enqueue(text.to_owned()) {
            return false;
        }
        if let Some(approval) = run.approval.as_mut() {
            approval.steer(text);
        }
        true
    });
    Ok(json!({ "queued": queued }))
}

fn chat_abort(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let p: ChatAbortParams =
        serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    let mut aborted = 0;
    if let Some(id) = &p.stream_id {
        if let Some(child) = hub.subagent_controls.lock().unwrap().get(id) {
            child.abort.cancel();
            return Ok(json!({ "aborted": 1 }));
        }
    }
    for (stream_id, run) in hub.runs.lock().unwrap().iter() {
        let matches = p.stream_id.as_deref() == Some(stream_id.as_str())
            || p.conversation_id.as_deref() == Some(run.conversation_id.as_str());
        if matches {
            run.abort.cancel();
            aborted += 1;
        }
    }
    Ok(json!({ "aborted": aborted }))
}

fn chat_respond(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let request_id = required_string_param(&params, &["requestId", "request_id"], "requestId")?;
    let allow = required_bool_param(&params, &["allow"], "allow")?;
    let delivered = crate::permissions::respond(hub, request_id, allow);
    Ok(json!({ "delivered": delivered }))
}

fn chat_set_auth_mode(
    hub: &Hub,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let stream_id = required_string_param(&params, &["streamId"], "streamId")?;
    let mode: AuthMode = serde_json::from_value(params["authMode"].clone())
        .map_err(|_| params_err("invalid authMode"))?;
    if mode == AuthMode::Full
        && !crate::approval_review::ApprovalSession::supports_full(&ctx.effective_capabilities())
    {
        return Err(params_err("full access requires a local host"));
    }
    let runs = hub.runs.lock().unwrap();
    let updated = runs
        .get(stream_id)
        .filter(|run| !run.abort.is_cancelled())
        .and_then(|run| run.approval.as_ref())
        .is_some_and(|approval| approval.set_mode(mode));
    Ok(json!({ "updated": updated }))
}

fn chat_set_workspace_root(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let stream_id = optional_string_param(&params, &["streamId", "stream_id"])?;
    let conversation_id = optional_string_param(&params, &["conversationId", "conversation_id"])?;
    if stream_id.is_none() && conversation_id.is_none() {
        return Err(params_err("streamId or conversationId is required"));
    }
    let raw_root = required_string_param(
        &params,
        &["workspaceRoot", "workspace_root"],
        "workspaceRoot",
    )?;
    let canonical = PathBuf::from(raw_root)
        .canonicalize()
        .map_err(|error| params_err(format!("invalid folder workspace: {error}")))?;
    if !canonical.is_dir() {
        return Err(params_err("folder workspace is not a directory"));
    }
    let canonical_str = canonical.to_string_lossy().into_owned();
    let mut updated = 0usize;
    let mut runs = hub.runs.lock().unwrap();
    for (run_stream_id, run) in runs.iter_mut() {
        let matches = stream_id.as_deref() == Some(run_stream_id.as_str())
            || (stream_id.is_none()
                && conversation_id.as_deref() == Some(run.conversation_id.as_str()));
        if matches {
            if let Some(approval) = &run.approval {
                approval.invalidate_pending();
            }
            // Focusing a selected repository keeps its peers available. A new
            // binding outside that selection must not inherit the old scope.
            if run.context.workspace_root.as_ref() != Some(&canonical_str) {
                let roots = &mut run.context.additional_workspace_roots;
                if let Some(index) = roots.iter().position(|root| root == &canonical_str) {
                    roots.remove(index);
                    if let Some(previous) = run.context.workspace_root.take() {
                        roots.insert(0, previous);
                    }
                } else {
                    roots.clear();
                }
                run.context.workspace_root = Some(canonical_str.clone());
            }
            updated += 1;
        }
    }
    Ok(json!({
        "ok": true,
        "updated": updated,
        "workspaceRoot": canonical_str,
    }))
}

// ---------- tools ----------

struct RunCallState {
    stream_id: String,
    capabilities: Capabilities,
    interactive: bool,
    auto_approve: bool,
    abort: CancellationToken,
    services: worldbase_tools::ToolServices,
}

struct AppCallIdentity {
    app_id: String,
    capability_id: String,
}

struct ResolvedTool {
    tool: Arc<dyn worldbase_tools::Tool>,
    app_call: Option<AppCallIdentity>,
}

fn application_error(code: &str, message: impl Into<String>) -> ErrorObject {
    ErrorObject::with_data(
        worldbase_protocol::rpc::SERVER_ERROR,
        message,
        json!({ "code": code }),
    )
}

fn run_stream_for_token(hub: &Hub, token: &str) -> Option<String> {
    let tokens = hub.run_tokens.lock().unwrap();
    if let Some(stream_id) = tokens.get(token) {
        return Some(stream_id.clone());
    }
    tokens
        .iter()
        .find(|(_, stream_id)| stream_id.as_str() == token)
        .map(|(stream_id, _)| stream_id.clone())
}

fn run_call_state_for_token(
    hub: &Arc<Hub>,
    token: &str,
    catalog: Arc<dyn worldbase_tools::ToolCatalogRuntime>,
) -> Result<RunCallState, ErrorObject> {
    let stream_id = run_stream_for_token(hub, token).ok_or_else(|| {
        application_error(
            worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_INVALID,
            "run capability token is not registered",
        )
    })?;
    let (conversation_id, capabilities, interactive, context, abort) = {
        let runs = hub.runs.lock().unwrap();
        let run = runs.get(&stream_id).ok_or_else(|| {
            application_error(
                worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_INVALID,
                "run capability token refers to an ended run",
            )
        })?;
        (
            run.conversation_id.clone(),
            run.capabilities.clone(),
            run.interactive,
            run.context.clone(),
            run.abort.clone(),
        )
    };
    let mut services = hub.services_for_run(
        worldbase_tools::FolderWorkspace::from_context(&context),
        context.target_project_id.clone(),
        context.allowed_mcp_server_ids.clone(),
    );
    services.bind_run_memory(&context);
    services.abort = Some(abort.clone());
    services.set_current_stream(&stream_id);
    services.catalog_runtime = Some(catalog);
    services.conversation_id = Some(conversation_id.clone());
    services.cross_conversation_recall = context.cross_conversation_recall
        && context.memory_mode.can_read()
        && hub.store.can_use_memory();
    services.allowed_project_ids = context.allowed_project_ids.clone();
    Ok(RunCallState {
        stream_id,
        capabilities,
        interactive,
        auto_approve: context.auto_approve_permissions,
        abort,
        services,
    })
}

async fn resolve_run_tool(
    hub: &Arc<Hub>,
    name: &str,
    state: &RunCallState,
    catalog: &Arc<dyn worldbase_tools::ToolCatalogRuntime>,
) -> Result<ResolvedTool, ErrorObject> {
    let active = catalog.active_tool_names();
    let is_active = active.iter().any(|active| active == name);
    if let Some(tool) = hub
        .tools_for(&state.capabilities)
        .into_iter()
        .find(|tool| tool.name() == name)
    {
        if tool.visibility() == ToolVisibility::Discoverable && !is_active {
            return Err(application_error(
                worldbase_protocol::types::error_code::CAPABILITY_NOT_ACTIVE,
                format!("capability is not active in this run: {name}"),
            ));
        }
        return Ok(ResolvedTool {
            tool,
            app_call: None,
        });
    }
    if name.starts_with("app__") {
        let (app, capability, provider) = hub
            .application_registry
            .find_capability(name)
            .ok_or_else(|| {
                application_error(
                    worldbase_protocol::types::error_code::CAPABILITY_NOT_FOUND,
                    format!("unknown application capability: {name}"),
                )
            })?;
        if !app.enabled {
            return Err(application_error(
                worldbase_protocol::types::error_code::APP_NOT_ENABLED,
                format!("application is disabled: {}", app.app_id),
            ));
        }
        if capability.availability != CapabilityAvailability::Available {
            return Err(application_error(
                worldbase_protocol::types::error_code::CAPABILITY_NOT_ACTIVE,
                format!("application capability is unavailable: {name}"),
            ));
        }
        if !is_active {
            return Err(application_error(
                worldbase_protocol::types::error_code::CAPABILITY_NOT_ACTIVE,
                format!("capability is not active in this run: {name}"),
            ));
        }
        let app_call = AppCallIdentity {
            app_id: app.app_id.clone(),
            capability_id: capability.capability_id.clone(),
        };
        let tool: Arc<dyn worldbase_tools::Tool> = Arc::new(worldbase_tools::CapabilityTool::new(
            provider, app, capability,
        ));
        return Ok(ResolvedTool {
            tool,
            app_call: Some(app_call),
        });
    }
    if name.starts_with("mcp__") && is_active {
        let allowed = state.services.allowed_mcp_server_ids();
        let dynamic =
            worldbase_tools::dynamic_mcp_tools(hub.mcp.list_tools_for(allowed.as_ref()).await);
        if let Some(tool) = dynamic.into_iter().find(|tool| tool.name() == name) {
            return Ok(ResolvedTool {
                tool,
                app_call: None,
            });
        }
    }
    Err(ErrorObject::invalid_params(format!("unknown tool: {name}")))
}

fn tool_policy_for(hub: &Hub, name: &str, tool: &dyn worldbase_tools::Tool) -> String {
    let configured = hub
        .store
        .get_setting("permissions")
        .ok()
        .flatten()
        .and_then(|p| p.get(name).and_then(|v| v.as_str()).map(String::from));
    configured.unwrap_or_else(|| tool.permission().to_string())
}

fn record_application_call(
    hub: &Hub,
    app_call: Option<&AppCallIdentity>,
    conversation_id: Option<String>,
    status: &str,
    duration_ms: u64,
) {
    let Some(app_call) = app_call else {
        return;
    };
    let _ = hub.application_registry.record_call(ApplicationCallAudit {
        call_id: uuid::Uuid::new_v4().to_string(),
        conversation_id,
        app_id: app_call.app_id.clone(),
        capability_id: app_call.capability_id.clone(),
        status: status.to_string(),
        duration_ms,
        approval_id: None,
        created_at: String::new(),
    });
}

fn should_refresh_application_catalog(name: &str, success: bool) -> bool {
    success && matches!(name, "create_project" | "upgrade_project")
}

/// `create_project` reports the generated project in its result payload, in
/// both the camelCase and snake_case spellings used by host bridges.
fn project_id_from_tool_result(result: &Value) -> Option<String> {
    result
        .get("projectId")
        .or_else(|| result.get("project_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|project_id| !project_id.is_empty())
        .map(ToOwned::to_owned)
}

/// `upgrade_project` only names its target in the tool input. Capture it
/// before `execute` consumes the arguments.
fn project_id_from_tool_input(input: &Value) -> Option<String> {
    input
        .get("project_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|project_id| !project_id.is_empty())
        .map(ToOwned::to_owned)
}

async fn tool_call(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    // Accept the field spellings used by the Electron bridge, Flutter's
    // older client, and generic JSON-RPC callers.  The public contract is
    // still `{ name, args }`; aliases only keep existing clients from
    // silently turning their arguments into `{}` and producing misleading
    // "missing parameter" tool errors.
    let name = non_empty_string_alias(&params, &["name", "tool", "toolName", "tool_name"])?
        .ok_or_else(|| params_err("missing name"))?;
    // Direct calls (including application.invoke) resolve native tools from
    // platform capabilities, outside the chat's opt-in checks.
    if worldbase_tools::computer_use::is_computer_tool(name) {
        return Err(application_error(
            error_code::CAPABILITY_NOT_ACTIVE,
            format!("{name} is only available inside a chat with Computer Use enabled"),
        ));
    }
    let raw_args = ["args", "arguments", "input", "parameters"]
        .into_iter()
        .find_map(|key| params.get(key).filter(|value| !value.is_null()))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let args = if let Some(serialized) = raw_args.as_str() {
        serde_json::from_str::<Value>(serialized)
            .map_err(|error| params_err(format!("tool arguments must be valid JSON: {error}")))?
    } else {
        raw_args
    };
    if !args.is_object() {
        return Err(params_err("tool arguments must be an object"));
    }
    let run_token =
        non_empty_string_alias(&params, &["runCapabilityToken", "run_capability_token"])?;
    // `upgrade_project` names its target only in the tool input and `execute`
    // consumes `args`; keep the project id for the post-refresh auto-enable.
    let upgrade_project_id = if name == "upgrade_project" {
        project_id_from_tool_input(&args)
    } else {
        None
    };

    let (resolved, policy, permission_stream, interactive, auto_approve, abort, services) =
        if let Some(token) = run_token {
            let catalog = hub.lookup_run_catalog(token).ok_or_else(|| {
                application_error(
                    worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_INVALID,
                    "run capability token is invalid or expired",
                )
            })?;
            let state = run_call_state_for_token(hub, token, catalog.clone())?;
            let resolved = resolve_run_tool(hub, name, &state, &catalog).await?;
            let policy = tool_policy_for(hub, name, resolved.tool.as_ref());
            (
                resolved,
                policy,
                state.stream_id,
                state.interactive,
                state.auto_approve,
                Some(state.abort),
                state.services,
            )
        } else {
            if name.starts_with("app__") {
                return Err(application_error(
                    worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_REQUIRED,
                    format!("runCapabilityToken is required for application capability: {name}"),
                ));
            }
            let tools = hub.tools_for(&ctx.effective_capabilities());
            let tool = tools
                .iter()
                .find(|t| t.name() == name)
                .cloned()
                .ok_or_else(|| ErrorObject::invalid_params(format!("unknown tool: {name}")))?;
            if tool.visibility() == ToolVisibility::Discoverable {
                return Err(application_error(
                    worldbase_protocol::types::error_code::CAPABILITY_NOT_ACTIVE,
                    format!("capability is not active without a run capability token: {name}"),
                ));
            }
            let resolved = ResolvedTool {
                tool,
                app_call: None,
            };
            let policy = tool_policy_for(hub, name, resolved.tool.as_ref());
            let mut services = hub.services();
            services.visible_tool_catalog = Some(Arc::new(worldbase_tools::descriptors(&tools)));
            services.set_current_stream("tool-call");
            (
                resolved,
                policy,
                "tool-call".to_string(),
                ctx.effective_interactive(),
                false,
                None,
                services,
            )
        };

    let approved_root = crate::permissions::approved_root_for_tool(&services, name, &args);
    let allowed = crate::permissions::check_with_risk(
        hub,
        &permission_stream,
        &policy,
        name,
        &args,
        approved_root.as_deref(),
        interactive,
        auto_approve,
        abort.as_ref(),
        resolved.tool.risk(),
    )
    .await;
    if !allowed {
        record_application_call(
            hub,
            resolved.app_call.as_ref(),
            services.conversation_id.clone(),
            "denied",
            0,
        );
        return Err(application_error(
            worldbase_protocol::types::error_code::PERMISSION_REQUIRED,
            format!("permission denied: {name}"),
        ));
    }

    let started = std::time::Instant::now();
    let result = match abort.as_ref() {
        Some(abort) => {
            tokio::select! {
                biased;
                _ = abort.cancelled() => Err(anyhow::anyhow!("tool execution aborted: {name}")),
                result = resolved.tool.execute(args, &services) => result,
            }
        }
        None => resolved.tool.execute(args, &services).await,
    };
    crate::permissions::windows_elevation::record_cancellation(
        hub,
        &permission_stream,
        name,
        &result,
    );
    let status = if result.is_ok() { "ok" } else { "error" };
    record_application_call(
        hub,
        resolved.app_call.as_ref(),
        services.conversation_id.clone(),
        status,
        started.elapsed().as_millis() as u64,
    );
    if name == "create_lightweight_app" && result.is_ok() {
        hub.application_registry
            .sync_light_apps()
            .map_err(internal)?;
    }
    if should_refresh_application_catalog(name, result.is_ok()) {
        hub.refresh_managed_applications();
        hub.application_registry.invalidate();
        // Scaffold-generated applications are discoverable as soon as their
        // manifest is on disk. Enable them here so `search_tools` can find the
        // capabilities without a manual toggle; the runtime stays stopped and
        // starts lazily through the existing `ensure_ready` path on first call.
        let project_id = match name {
            "create_project" => result.as_ref().ok().and_then(project_id_from_tool_result),
            "upgrade_project" => upgrade_project_id,
            _ => None,
        };
        let dry_run = result
            .as_ref()
            .ok()
            .and_then(|value| value.get("dryRun"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !dry_run {
            if let Some(project_id) = project_id {
                // The helper invalidates the catalog itself when it enables.
                let _ = hub.auto_enable_scaffold_application(&project_id);
            }
        }
    }
    result.map_err(internal)
}

// ---------- applications ----------

fn application_list(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let available_only = optional_bool_param(
        &params,
        &["availableOnly", "available_only"],
        false,
        "availableOnly",
    )?;
    let registry = &hub.application_registry;
    // Reading the action picker or preparing a Bot must not re-register
    // projects and invalidate capabilities already active in another run.
    if !available_only {
        registry.refresh_light_apps();
        hub.refresh_managed_applications();
    }
    let source = optional_string_param_strict(&params, &["source"], "source")?;
    let enabled_only = optional_bool_param(
        &params,
        &["enabledOnly", "enabled_only"],
        false,
        "enabledOnly",
    )?;
    let mut applications = registry.list();
    if let Some(source) = source.as_deref() {
        applications.retain(|app| app.source_id == source || app.app_id == source);
    }
    if available_only {
        let caps = ctx.effective_capabilities();
        let grants = registry.list_grants(None).map_err(internal)?;
        applications.retain_mut(|app| {
            if !app.enabled
                || !app.ai_ready
                || !registry.app_visible(&app.app_id, &caps)
                || registry.provider_for(&app.app_id).is_none()
            {
                return false;
            }
            // An ask is still discoverable. The run checks permissions again
            // with its actual arguments and approval mode on invocation.
            app.capabilities.retain(|cap| {
                cap.availability == CapabilityAvailability::Available
                    && crate::application::effective_policy(
                        cap.risk,
                        &app.app_id,
                        &cap.capability_id,
                        &grants,
                    ) != "deny"
            });
            !app.capabilities.is_empty()
        });
    } else if enabled_only {
        applications.retain(|app| app.enabled);
    }
    Ok(json!({
        "applications": applications,
        "catalogVersion": registry.version(),
    }))
}

fn application_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let app_id = required_string_param(&params, &["appId", "app_id", "id"], "appId")?;
    Ok(json!({
        "application": hub.application_registry.get(app_id),
        "catalogVersion": hub.application_registry.version(),
    }))
}

fn application_set_enabled(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let app_id = required_string_param(&params, &["appId", "app_id", "id"], "appId")?;
    let enabled = required_bool_param(&params, &["enabled"], "enabled")?;
    hub.application_registry
        .set_enabled(app_id, enabled)
        .map_err(|error| {
            application_error("app_not_found", format!("unknown application: {error}"))
        })?;
    Ok(json!({
        "application": hub.application_registry.get(app_id),
        "catalogVersion": hub.application_registry.version(),
    }))
}

fn application_refresh(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.application_registry.refresh_light_apps();
    hub.refresh_managed_applications();
    hub.application_registry.invalidate();
    Ok(json!({
        "applications": hub.application_registry.list(),
        "catalogVersion": hub.application_registry.version(),
    }))
}

fn application_grants_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let app_id = optional_string_param_strict(&params, &["appId", "app_id"], "appId")?;
    let grants = hub
        .application_registry
        .list_grants(app_id.as_deref())
        .map_err(internal)?;
    Ok(json!({ "grants": grants }))
}

fn application_grants_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let app_id = required_string_param(&params, &["appId", "app_id"], "appId")?;
    let capability_pattern = optional_string_param_strict(
        &params,
        &[
            "capabilityPattern",
            "capability_pattern",
            "capabilityId",
            "capability_id",
        ],
        "capabilityPattern",
    )?
    .unwrap_or_else(|| "*".to_string());
    let permissions = string_array_param(&params, &["permissions"], "permissions")?;
    let data_scope =
        string_array_param(&params, &["dataScope", "data_scope", "scopes"], "dataScope")?;
    let mode = optional_string_param_strict(&params, &["mode"], "mode")?
        .unwrap_or_else(|| "ask".to_string());
    if !matches!(mode.as_str(), "allow" | "ask" | "deny") {
        return Err(params_err("mode must be allow, ask or deny"));
    }
    let grant = ApplicationGrant {
        id: optional_string_param_strict(&params, &["id"], "id")?.unwrap_or_default(),
        app_id: app_id.to_string(),
        capability_pattern,
        permissions,
        data_scope,
        mode,
        expires_at: optional_string_param_strict(
            &params,
            &["expiresAt", "expires_at"],
            "expiresAt",
        )?,
        created_at: optional_string_param_strict(
            &params,
            &["createdAt", "created_at"],
            "createdAt",
        )?
        .unwrap_or_default(),
    };
    let grant = hub
        .application_registry
        .save_grant(grant)
        .map_err(internal)?;
    Ok(json!({ "grant": grant }))
}

fn application_grants_revoke(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let grant_id = required_string_param(&params, &["grantId", "grant_id", "id"], "grantId")?;
    let revoked = hub
        .application_registry
        .revoke_grant(grant_id)
        .map_err(internal)?;
    Ok(json!({ "revoked": revoked }))
}

fn application_audit_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let app_id = optional_string_param_strict(&params, &["appId", "app_id"], "appId")?;
    let limit = usize::try_from(optional_u64_param(&params, &["limit"], 50, "limit")?)
        .unwrap_or(50)
        .clamp(1, 500);
    let audits = hub
        .application_registry
        .list_audit(app_id.as_deref(), limit)
        .map_err(internal)?;
    Ok(json!({ "audits": audits }))
}

fn require_run_catalog(
    hub: &Arc<Hub>,
    params: &Value,
) -> Result<Arc<dyn worldbase_tools::ToolCatalogRuntime>, ErrorObject> {
    let token = non_empty_string_alias(params, &["runCapabilityToken", "run_capability_token"])?
        .ok_or_else(|| {
            application_error(
                worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_REQUIRED,
                "runCapabilityToken is required",
            )
        })?;
    hub.lookup_run_catalog(token).ok_or_else(|| {
        application_error(
            worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_INVALID,
            "run capability token is invalid or expired",
        )
    })
}

fn application_search_params(params: &Value) -> Result<ApplicationSearchParams, ErrorObject> {
    let max_results = optional_u64_value(params, &["maxResults", "max_results"], "maxResults")?
        .map(|value| usize::try_from(value).map_err(|_| params_err("maxResults is too large")))
        .transpose()?;
    Ok(ApplicationSearchParams {
        task: optional_string_param_strict(params, &["task"], "task")?,
        query: optional_string_param_strict(params, &["query"], "query")?.unwrap_or_default(),
        app_id: optional_string_param_strict(params, &["appId", "app_id"], "appId")?,
        source: optional_string_param_strict(params, &["source"], "source")?,
        max_results,
    })
}

async fn application_search(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let catalog = require_run_catalog(hub, &params)?;
    let search = application_search_params(&params)?;
    let result = catalog.search_and_activate(search).await.map_err(|error| {
        application_error(
            worldbase_protocol::types::error_code::PROVIDER_UNAVAILABLE,
            error.to_string(),
        )
    })?;
    Ok(serde_json::to_value(result).unwrap())
}

async fn application_activate(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let catalog = require_run_catalog(hub, &params)?;
    let tool_names =
        string_array_param(&params, &["toolNames", "tool_names", "names"], "toolNames")?;
    if tool_names.is_empty() {
        return Err(params_err("toolNames must not be empty"));
    }
    let mut activated = Vec::new();
    let mut rejected = Vec::new();
    for tool_name in tool_names {
        let search = ApplicationSearchParams {
            query: tool_name.clone(),
            max_results: Some(1),
            ..Default::default()
        };
        let result = catalog.search_and_activate(search).await.map_err(|error| {
            application_error(
                worldbase_protocol::types::error_code::PROVIDER_UNAVAILABLE,
                error.to_string(),
            )
        })?;
        if result.activated.iter().any(|name| name == &tool_name) {
            activated.push(tool_name);
        } else {
            rejected.push(ApplicationActivationRejection {
                tool_name,
                reason: worldbase_protocol::types::error_code::CAPABILITY_NOT_FOUND.to_string(),
            });
        }
    }
    let result = ApplicationActivateResult {
        catalog_version: catalog.catalog_version(),
        activated,
        rejected,
    };
    Ok(serde_json::to_value(result).unwrap())
}

async fn application_invoke(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let token = non_empty_string_alias(&params, &["runCapabilityToken", "run_capability_token"])?
        .ok_or_else(|| {
        application_error(
            worldbase_protocol::types::error_code::RUN_CAPABILITY_TOKEN_REQUIRED,
            "runCapabilityToken is required",
        )
    })?;
    let tool_name = match non_empty_string_alias(&params, &["toolName", "tool_name", "name"])? {
        Some(name) => name.to_string(),
        None => {
            let app_id = required_string_param(&params, &["appId", "app_id"], "appId")?;
            let capability_id =
                required_string_param(&params, &["capabilityId", "capability_id"], "capabilityId")?;
            let capability = hub
                .application_registry
                .capabilities_for(app_id)
                .into_iter()
                .find(|capability| capability.capability_id == capability_id)
                .ok_or_else(|| {
                    application_error(
                        worldbase_protocol::types::error_code::CAPABILITY_NOT_FOUND,
                        format!("unknown application capability: {app_id}/{capability_id}"),
                    )
                })?;
            capability.tool_name
        }
    };
    let raw_args = ["args", "arguments", "input", "parameters"]
        .into_iter()
        .find_map(|key| params.get(key).filter(|value| !value.is_null()))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let args = if let Some(serialized) = raw_args.as_str() {
        serde_json::from_str::<Value>(serialized)
            .map_err(|error| params_err(format!("tool arguments must be valid JSON: {error}")))?
    } else {
        raw_args
    };
    if !args.is_object() {
        return Err(params_err("tool arguments must be an object"));
    }
    tool_call(
        hub,
        ctx,
        json!({
            "name": tool_name,
            "args": args,
            "runCapabilityToken": token,
        }),
    )
    .await
}

fn application_host_state_changed(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let host_capability_id = required_string_param(
        &params,
        &[
            "hostCapabilityId",
            "host_capability_id",
            "capabilityId",
            "capability_id",
        ],
        "hostCapabilityId",
    )?;
    let availability: CapabilityAvailability = params
        .get("availability")
        .cloned()
        .ok_or_else(|| params_err("missing availability"))
        .and_then(|value| {
            serde_json::from_value(value).map_err(|error| params_err(error.to_string()))
        })?;
    let state_version = optional_u64_param(
        &params,
        &["stateVersion", "state_version"],
        0,
        "stateVersion",
    )?;
    let health_status = match availability {
        CapabilityAvailability::Available => "ready",
        CapabilityAvailability::Starting => "starting",
        CapabilityAvailability::Unavailable => "unavailable",
        CapabilityAvailability::Disabled => "disabled",
    };
    let mut updated = Vec::new();
    for mut app in hub.application_registry.list() {
        let mut matched = false;
        for capability in &mut app.capabilities {
            if capability.provider_ref == host_capability_id
                || capability.capability_id == host_capability_id
                || capability.tool_name == host_capability_id
            {
                capability.availability = availability;
                matched = true;
            }
        }
        if !matched {
            continue;
        }
        app.health = AppHealth {
            status: health_status.to_string(),
            detail: Some(format!("host state version {state_version}")),
            checked_at: Some(worldbase_protocol::event::now_rfc3339()),
        };
        if let Some(provider) = hub.application_registry.provider_for(&app.app_id) {
            hub.application_registry
                .register(app.clone(), provider)
                .map_err(internal)?;
            updated.push(app.app_id);
        }
    }
    hub.application_registry.invalidate();
    Ok(json!({
        "updated": updated,
        "catalogVersion": hub.application_registry.version(),
    }))
}

// ---------- settings ----------

fn settings_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let key = required_string_param(&params, &["key"], "key")?;
    if key == worldbase_privacy::SETTING {
        return Ok(json!({
            "key": key, "value": hub.store.redaction_enabled().map_err(internal)?,
            "fields": worldbase_privacy::FIELDS,
        }));
    }
    let value = hub.store.get_setting(key).map_err(internal)?;
    Ok(json!({ "key": key, "value": value }))
}

fn settings_set(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let key = required_string_param(&params, &["key"], "key")?;
    let value = params.get("value").cloned().unwrap_or(Value::Null);
    if key == worldbase_privacy::SETTING && !value.is_boolean() {
        return Err(params_err("privacy.redactionEnabled must be a boolean"));
    }
    hub.store.set_setting(key, &value).map_err(internal)?;
    Ok(json!({ "ok": true }))
}

// ---------- memory ----------

fn validate_embedding_config(config: &MemoryEmbeddingRuntimeConfig) -> Result<(), ErrorObject> {
    if config.provider_id.trim().is_empty()
        || config.model_id.trim().is_empty()
        || config.base_url.trim().is_empty()
    {
        return Err(params_err(
            "embedding provider, model and base URL are required",
        ));
    }
    if config.dimensions == Some(0) {
        return Err(params_err("embedding dimensions must be positive"));
    }
    if !matches!(
        config.distance.as_deref().unwrap_or("cosine"),
        "cosine" | "l2" | "dot"
    ) {
        return Err(params_err("invalid embedding distance metric"));
    }
    Ok(())
}

async fn memory_configure_embedding(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let raw = params
        .get("config")
        .ok_or_else(|| params_err("config is required (null disables embedding)"))?;
    let config: Option<MemoryEmbeddingRuntimeConfig> =
        serde_json::from_value(raw.clone()).map_err(|error| params_err(error.to_string()))?;
    if let Some(config) = &config {
        validate_embedding_config(config)?;
    }
    let enabled = config.is_some();
    hub.memory_queue.set_config(config).await;
    if enabled && params.get("retryFailed").and_then(Value::as_bool) == Some(true) {
        hub.memory_queue.retry_failed().await.map_err(internal)?;
    }
    if enabled {
        hub.memory_queue.start().await;
    }
    Ok(json!({"configured": enabled}))
}

fn memory_search(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let query = required_string_param(&params, &["query"], "query")?;
    let limit = u32::try_from(optional_u64_param(&params, &["limit"], 10, "limit")?)
        .map_err(|_| params_err("limit is too large"))?;
    let hits = hub.store.search_memories(query, limit).map_err(internal)?;
    Ok(json!({ "hits": hits }))
}

fn memory_add(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let content = required_string_param(&params, &["content"], "content")?;
    let tags = string_array_param(&params, &["tags"], "tags")?;
    let id = hub.store.add_memory(content, &tags).map_err(internal)?;
    Ok(json!({ "id": id }))
}

fn memory_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let value = params.get("id").ok_or_else(|| params_err("missing id"))?;
    match value {
        Value::String(id) => {
            if id.trim().is_empty() {
                return Err(params_err("id must not be empty"));
            }
            let deleted = hub
                .store
                .delete_workspace_memory(id.trim())
                .map_err(internal)?;
            Ok(json!({ "deleted": deleted }))
        }
        Value::Number(number) => {
            let id = number
                .as_i64()
                .ok_or_else(|| params_err("id must be a string or integer"))?;
            let deleted = hub.store.delete_memory(id).map_err(internal)?;
            Ok(json!({ "deleted": deleted }))
        }
        _ => Err(params_err("id must be a string or integer")),
    }
}

/// Trusted desktop host only. Never return the redaction map or known secrets.
fn memory_prepare_embedding(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let raw = params
        .get("texts")
        .and_then(Value::as_array)
        .ok_or_else(|| params_err("texts must be an array of strings"))?;
    // One local pass over the bounded Bot corpus and its query. Remote
    // providers still receive smaller batches after protection.
    if raw.len() > 257
        || raw
            .iter()
            .map(|v| v.as_str().map_or(0, str::len))
            .sum::<usize>()
            > 4 * 1024 * 1024
    {
        return Err(params_err("embedding batch too large"));
    }
    let mut texts = raw
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| params_err("invalid embedding input"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let inspect = params.get("inspectOnly") == Some(&Value::Bool(true));
    let protected = if inspect {
        hub.store.inspect_embedding_inputs(&mut texts)
    } else {
        hub.store.protect_embedding_inputs(&mut texts)
    }
    .map_err(internal)?;
    let mut result = json!({ "texts": texts, "protected": protected });
    if inspect && params.get("includeIdentities") == Some(&Value::Bool(true)) {
        result["identityGroups"] = json!(worldbase_memory::IdentityQuery::group_batch(
            raw.iter().filter_map(Value::as_str)
        ));
    }
    Ok(result)
}

fn memory_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    if !params.is_object() {
        return Err(params_err("memory.list params must be an object"));
    }
    let compact = params.get("forCompaction") == Some(&Value::Bool(true));
    let project = params.get("withInsights") == Some(&Value::Bool(true));
    let options: WorkspaceMemorySearchOptions =
        serde_json::from_value(params).map_err(|error| params_err(error.to_string()))?;
    let mut entries = hub
        .store
        .search_workspace_memories(&options)
        .map_err(internal)?;
    if compact {
        hub.store.retain_compaction_candidates(&mut entries);
        return Ok(json!({ "entries": entries, "forCompaction": true }));
    }
    let mut catalog = json!({ "entries": entries });
    if project {
        catalog["insights"] = json!(worldbase_memory::memory_insights(&entries));
        catalog["insightsPartial"] = json!(entries.len() > 1024);
    }
    for (index, entry) in entries.iter().enumerate() {
        if worldbase_memory::memory_needs_repair(entry) {
            catalog["entries"][index]["needsRepair"] = Value::Bool(true);
        }
    }
    Ok(catalog)
}

fn memory_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    if !params.is_object() {
        return Err(params_err("memory.save params must be an object"));
    }
    let raw = if let Some(raw) = params.get("entry") {
        if !raw.is_object() {
            return Err(params_err("entry must be an object"));
        }
        raw.clone()
    } else {
        params
    };
    let entry: WorkspaceMemoryEntry =
        serde_json::from_value(raw).map_err(|error| params_err(error.to_string()))?;
    if entry.title.trim().is_empty() {
        return Err(params_err("memory title is required"));
    }
    if entry.summary.trim().is_empty() {
        return Err(params_err("memory summary is required"));
    }
    let expected = (!entry.id.trim().is_empty() && !entry.updated_at.is_empty())
        .then_some(entry.updated_at.as_str());
    let saved = hub
        .store
        .edit_workspace_memory(&entry, expected)
        .map_err(internal)?;
    Ok(json!({ "entry": saved }))
}

fn memory_pin(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let pinned = required_bool_param(&params, &["pinned"], "pinned")?;
    let updated = hub
        .store
        .pin_workspace_memory(id, pinned)
        .map_err(internal)?;
    Ok(json!({ "updated": updated }))
}

fn memory_compact(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    if !params.is_object() {
        return Err(params_err("memory.compact params must be an object"));
    }
    let raw = if let Some(raw) = params.get("plan") {
        if !raw.is_object() {
            return Err(params_err("plan must be an object"));
        }
        raw.clone()
    } else {
        params
    };
    let plan: MemoryCompactionPlan =
        serde_json::from_value(raw).map_err(|error| params_err(error.to_string()))?;
    let result = hub
        .store
        .compact_workspace_memories(&plan)
        .map_err(internal)?;
    Ok(serde_json::to_value(result).unwrap_or_else(|_| json!({})))
}

fn memory_compact_status(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    Ok(serde_json::to_value(hub.store.memory_compaction_status()).unwrap_or_else(|_| json!({})))
}

fn memory_ingest(hub: &Arc<Hub>, mut params: Value) -> Result<Value, ErrorObject> {
    validate_memory_ingest_params(&params)?;
    // A historic client-supplied list cannot attest execution or its result.
    // Only the successful root turn can contribute a verified workflow.
    if let Some(object) = params.as_object_mut() {
        object.remove("toolNames");
    }
    let entries = hub
        .store
        .ingest_workspace_memories(&params)
        .map_err(internal)?;
    Ok(json!({ "entries": entries }))
}

fn validate_memory_ingest_params(params: &Value) -> Result<(), ErrorObject> {
    if !params.is_object() {
        return Err(params_err("memory.ingest params must be an object"));
    }
    let scopes = params
        .get("scopes")
        .ok_or_else(|| params_err("missing scopes"))?;
    let scope_values = scopes
        .as_array()
        .ok_or_else(|| params_err("scopes must be an array"))?;
    for (index, scope) in scope_values.iter().enumerate() {
        serde_json::from_value::<MemorySearchScopeEntry>(scope.clone())
            .map_err(|error| params_err(format!("scopes[{index}] is invalid: {error}")))?;
    }
    let messages = params
        .get("userMessages")
        .ok_or_else(|| params_err("missing userMessages"))?;
    let messages = messages
        .as_array()
        .ok_or_else(|| params_err("userMessages must be an array of strings"))?;
    for (index, message) in messages.iter().enumerate() {
        if !message.is_string() {
            return Err(params_err(format!(
                "userMessages[{index}] must be a string"
            )));
        }
    }
    let _ = optional_string_value(params, &["finalAssistantText"])?;
    let _ = optional_string_value(params, &["sourceConversationId"])?;
    let _ = optional_string_value(params, &["sourceSessionId"])?;
    let _ = string_array_param(params, &["toolNames"], "toolNames")?;
    if let Some(agent) = params.get("agent") {
        if !agent.is_null() && !agent.is_object() {
            return Err(params_err("agent must be an object"));
        }
        if let Some(agent) = agent.as_object() {
            if let Some(policy) = agent.get("memoryWritePolicy") {
                let policy = policy
                    .as_object()
                    .ok_or_else(|| params_err("agent.memoryWritePolicy must be an object"))?;
                for key in [
                    "allowUserTraits",
                    "allowAgentSkills",
                    "allowSteps",
                    "allowKnowledge",
                ] {
                    if let Some(value) = policy.get(key) {
                        if !value.is_null() && !value.is_boolean() {
                            return Err(params_err(format!(
                                "agent.memoryWritePolicy.{key} must be a boolean"
                            )));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

// ---------- skills ----------

async fn skill_list(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    use worldbase_tools::Tool;
    worldbase_tools::SkillListTool
        .execute(json!({}), &hub.services())
        .await
        .map_err(internal)
}

async fn skill_run(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let name = required_string_param(&params, &["name", "skill_name"], "name or skill_name")?;
    let arguments = match params.get("arguments") {
        None | Some(Value::Null) => std::collections::HashMap::new(),
        Some(value) => {
            let values = value
                .as_object()
                .ok_or_else(|| params_err("arguments must be an object"))?;
            values
                .iter()
                .map(|(key, value)| {
                    let value = value
                        .as_str()
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| value.to_string());
                    (key.clone(), value)
                })
                .collect::<std::collections::HashMap<_, _>>()
        }
    };
    if name.starts_with("mcp-skill:") {
        return worldbase_tools::remote_skills::run(&params, &hub.services(), name)
            .await
            .map_err(internal);
    }
    let skill = hub
        .skills
        .get(name)
        .map_err(internal)?
        .ok_or_else(|| ErrorObject::invalid_params(format!("skill not found: {name}")))?;
    if let Some(argument) = skill.arguments.iter().find(|argument| {
        argument.required
            && arguments
                .get(&argument.name)
                .is_none_or(|value| value.is_empty())
    }) {
        return Ok(json!({
            "error": format!(
                "Missing required argument '{}': {}",
                argument.name, argument.description
            )
        }));
    }
    let instructions = substitute_skill_arguments(&skill.instructions, &arguments);
    let mut result = json!({
        "skill": skill.name,
        "context": skill.context.as_str(),
        "instructions": instructions,
    });
    if let Some(dir) = hub.skills.files_dir(&skill) {
        result["files_path"] = json!(dir);
    }
    Ok(result)
}

fn substitute_skill_arguments(
    template: &str,
    arguments: &std::collections::HashMap<String, String>,
) -> String {
    let mut output = String::with_capacity(template.len());
    let mut cursor = 0;
    while let Some(relative_start) = template[cursor..].find("${") {
        let start = cursor + relative_start;
        output.push_str(&template[cursor..start]);
        let name_start = start + 2;
        let Some(relative_end) = template[name_start..].find('}') else {
            output.push_str(&template[start..]);
            return output;
        };
        let end = name_start + relative_end;
        let name = &template[name_start..end];
        if !name.is_empty()
            && name.chars().enumerate().all(|(index, character)| {
                character.is_ascii_alphanumeric()
                    || character == '_'
                    || (index > 0 && character == '-')
            })
            && arguments.get(name).is_some()
        {
            output.push_str(arguments.get(name).expect("checked above"));
        } else {
            output.push_str(&template[start..=end]);
        }
        cursor = end + 1;
    }
    output.push_str(&template[cursor..]);
    output
}

// ---------- schedules ----------

fn schedule_list(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    let schedules = hub.scheduler.list().map_err(internal)?;
    let tasks = schedules
        .iter()
        .map(worldbase_scheduler::electron_task_value)
        .collect::<Vec<_>>();
    Ok(json!({ "schedules": schedules, "tasks": tasks }))
}

fn schedule_create(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    // Keep the original name/cron/task contract, but accept Electron's
    // structured scheduler payload when callers need skills, MCP allowlists,
    // or retry policy. The scheduler remains the validation authority.
    // Callers may pin the durable id (JSON → Rust migration, Electron panel
    // edits). An existing id turns the call into an update so re-migration
    // and edits never spawn duplicate schedules.
    let requested_id = optional_string_value(&params, &["id"])?
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    if let Some(id) = &requested_id {
        let exists = hub
            .scheduler
            .list()
            .map_err(internal)?
            .iter()
            .any(|entry| &entry.id == id);
        if exists {
            return schedule_update(hub, params);
        }
    }
    let name = required_string_param(&params, &["name", "title"], "name or title")?;
    let task = required_string_param(&params, &["task", "prompt"], "task or prompt")?;
    let enabled = optional_bool_param(&params, &["enabled"], true, "enabled")?;
    let selected_skill_ids = string_array_alias(
        &params,
        &["selectedSkillIds", "selected_skill_ids"],
        "selectedSkillIds",
    )?;
    let selected_mcp_server_ids = string_array_alias(
        &params,
        &["selectedMcpServerIds", "selected_mcp_server_ids"],
        "selectedMcpServerIds",
    )?;
    // Validate the selection before creating a persistent schedule. Model-created
    // tasks use ScheduledTaskRequest directly and cannot add folder grants.
    let (workspace_root, read_only_workspace_roots) = schedule_folders(&params, None)?;
    let retry_policy = parse_retry_policy(&params)?;
    let created_by = optional_string_value(&params, &["createdBy", "created_by"])?
        .unwrap_or("manual")
        .trim()
        .to_string();
    let structured = schedule_value_from_params(&params)?;

    let mut entry = if let Some(schedule_value) = structured {
        validate_schedule_value(&schedule_value)?;
        let schedule_kind = required_string_param(&schedule_value, &["kind"], "schedule.kind")?;
        if schedule_kind == "cron" {
            let cron = if schedule_value.get("expression").is_some()
                || schedule_value.get("cron").is_some()
            {
                required_string_param(&schedule_value, &["expression", "cron"], "cron expression")?
            } else {
                required_string_param(&params, &["cron"], "cron expression")?
            };
            let mut entry = match &requested_id {
                Some(id) => hub
                    .scheduler
                    .create_with_id(id, name, cron, task)
                    .map_err(internal)?,
                None => hub.scheduler.create(name, cron, task).map_err(internal)?,
            };
            entry.enabled = enabled;
            entry.selected_skill_ids = selected_skill_ids;
            entry.selected_mcp_server_ids = selected_mcp_server_ids;
            entry.retry_policy = retry_policy;
            entry.created_by = created_by;
            entry
        } else {
            let schedule: ScheduledTaskSchedule = serde_json::from_value(schedule_value)
                .map_err(|error| params_err(format!("invalid schedule: {error}")))?;
            let request = worldbase_scheduler::ScheduledTaskRequest {
                title: name.to_string(),
                prompt: task.to_string(),
                enabled,
                schedule,
                selected_skill_ids: selected_skill_ids.clone(),
                selected_mcp_server_ids: selected_mcp_server_ids.clone(),
                tool_policy: parse_tool_policy(&params)?,
                retry_policy,
                created_by: created_by.clone(),
            };
            match &requested_id {
                Some(id) => hub
                    .scheduler
                    .create_task_with_id(id, request)
                    .map_err(|error| params_err(format!("invalid schedule: {error}")))?,
                None => hub
                    .scheduler
                    .create_task(request)
                    .map_err(|error| params_err(format!("invalid schedule: {error}")))?,
            }
        }
    } else {
        let cron = required_string_param(&params, &["cron"], "cron")?;
        let mut entry = match &requested_id {
            Some(id) => hub
                .scheduler
                .create_with_id(id, name, cron, task)
                .map_err(internal)?,
            None => hub.scheduler.create(name, cron, task).map_err(internal)?,
        };
        entry.enabled = enabled;
        entry.selected_skill_ids = selected_skill_ids;
        entry.selected_mcp_server_ids = selected_mcp_server_ids;
        entry.tool_policy = parse_tool_policy(&params)?;
        entry.retry_policy = retry_policy;
        entry.created_by = created_by;
        entry
    };
    entry.read_only_workspace_roots = read_only_workspace_roots;
    entry.workspace_root = workspace_root;
    apply_schedule_migration_fields(&mut entry, &params);
    let entry = hub.scheduler.update(entry).map_err(internal)?;
    let task_view = worldbase_scheduler::electron_task_value(&entry);
    Ok(json!({ "entry": entry, "task": task_view }))
}

fn schedule_folders(
    params: &Value,
    previous: Option<&worldbase_protocol::types::ScheduleEntry>,
) -> Result<(Option<String>, Vec<String>), ErrorObject> {
    let read_only = schedule_read_roots(params)?.unwrap_or_else(|| {
        previous
            .map(|entry| entry.read_only_workspace_roots.clone())
            .unwrap_or_default()
    });
    // Omission is a patch. Explicit null revokes the folder without requiring
    // the old disk to be mounted.
    let root = match params
        .get("workspaceRoot")
        .or_else(|| params.get("workspace_root"))
    {
        None => previous.and_then(|entry| entry.workspace_root.clone()),
        Some(Value::Null) => None,
        Some(Value::String(path)) => Some(path.clone()),
        _ => return Err(params_err("workspaceRoot must be an absolute path or null")),
    };
    if let Some(path) = &root {
        let unchanged = previous.is_some_and(|entry| {
            entry.workspace_root == root && entry.read_only_workspace_roots == read_only
        });
        if !unchanged {
            crate::agent::task_reads::validate_workspace_root(path, &read_only)
                .map_err(|error| params_err(format!("invalid workspaceRoot: {error}")))?;
        }
    }
    Ok((root, read_only))
}

fn schedule_read_roots(params: &Value) -> Result<Option<Vec<String>>, ErrorObject> {
    const KEYS: &[&str] = &["readOnlyWorkspaceRoots", "read_only_workspace_roots"];
    let Some(value) = KEYS.iter().find_map(|key| params.get(*key)) else {
        return Ok(None);
    };
    // Trimming selected paths can silently grant a different local directory.
    let mut roots = serde_json::from_value::<Vec<String>>(value.clone())
        .map_err(|_| params_err("readOnlyWorkspaceRoots must be an array of strings"))?;
    if roots.iter().any(|root| {
        let path = Path::new(root);
        !path.is_absolute()
            || root.contains('\0')
            || path
                .components()
                .any(|p| p == std::path::Component::ParentDir)
    }) {
        return Err(params_err(
            "readOnlyWorkspaceRoots must contain absolute paths without ..",
        ));
    }
    let mut seen = HashSet::new();
    roots.retain(|root| seen.insert(PathBuf::from(root)));
    Ok(Some(roots))
}

fn string_array_alias(
    params: &Value,
    aliases: &[&str],
    label: &str,
) -> Result<Vec<String>, ErrorObject> {
    string_array_param(params, aliases, label)
}

fn schedule_value_from_params(params: &Value) -> Result<Option<Value>, ErrorObject> {
    if let Some(schedule) = params.get("schedule") {
        return Ok(Some(schedule.clone()));
    }
    if params.get("scheduleKind").is_none() && params.get("schedule_kind").is_none() {
        return Ok(None);
    }
    let kind = required_string_param(params, &["scheduleKind", "schedule_kind"], "scheduleKind")?;
    let mut schedule = serde_json::Map::new();
    schedule.insert("kind".into(), Value::String(kind.to_string()));
    for (target, aliases) in [
        ("runAt", &["runAt", "run_at"][..]),
        ("everyMinutes", &["everyMinutes", "every_minutes"][..]),
        ("startAt", &["startAt", "start_at"][..]),
        ("timeOfDay", &["timeOfDay", "time_of_day"][..]),
        ("weekdays", &["weekdays"][..]),
        ("dates", &["dates"][..]),
        ("expression", &["expression"][..]),
        ("cron", &["cron"][..]),
    ] {
        if let Some(value) = aliases.iter().find_map(|key| params.get(*key)) {
            schedule.insert(target.to_string(), value.clone());
        }
    }
    Ok(Some(Value::Object(schedule)))
}

fn validate_schedule_value(value: &Value) -> Result<(), ErrorObject> {
    if !value.is_object() {
        return Err(params_err("schedule must be an object"));
    }
    let _ = required_string_param(value, &["kind"], "schedule.kind")?;
    let _ = optional_string_value(value, &["runAt", "run_at"])?;
    let _ = optional_string_value(value, &["startAt", "start_at"])?;
    let _ = optional_string_value(value, &["timeOfDay", "time_of_day"])?;
    let _ = optional_string_value(value, &["expression", "cron"])?;
    if value.get("everyMinutes").is_some() || value.get("every_minutes").is_some() {
        let _ = optional_u64_param(value, &["everyMinutes", "every_minutes"], 0, "everyMinutes")?;
    }
    if let Some(days) = value.get("weekdays") {
        if days.is_null() {
            return Err(params_err("weekdays must be an array of integers"));
        }
        let days = days
            .as_array()
            .ok_or_else(|| params_err("weekdays must be an array of integers"))?;
        for (index, day) in days.iter().enumerate() {
            if day.as_u64().is_none() {
                return Err(params_err(format!("weekdays[{index}] must be an integer")));
            }
        }
    }
    if let Some(dates) = value.get("dates") {
        if dates.is_null() {
            return Err(params_err("dates must be an array of strings"));
        }
        let dates = dates
            .as_array()
            .ok_or_else(|| params_err("dates must be an array of strings"))?;
        for (index, date) in dates.iter().enumerate() {
            if !date.is_string() {
                return Err(params_err(format!("dates[{index}] must be a string")));
            }
        }
    }
    Ok(())
}

fn schedule_update(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?.trim();
    let mut entry = hub
        .scheduler
        .list()
        .map_err(internal)?
        .into_iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| ErrorObject::invalid_params(format!("schedule not found: {id}")))?;

    if let Some(name) = optional_string_value(&params, &["name", "title"])? {
        if name.trim().is_empty() {
            return Err(params_err("schedule name must not be empty"));
        }
        entry.name = name.trim().to_string();
    }
    if let Some(task) = optional_string_value(&params, &["task", "prompt"])? {
        if task.trim().is_empty() {
            return Err(params_err("schedule task must not be empty"));
        }
        entry.task = task.trim().to_string();
    }
    if params.get("enabled").is_some() {
        let enabled = optional_bool_param(&params, &["enabled"], entry.enabled, "enabled")?;
        entry.enabled = enabled;
        // Re-enabling a task with no deadline asks the scheduler to calculate
        // a fresh next run. Disabling retains the existing deadline so a
        // later enable does not lose the original occurrence metadata.
        if enabled && entry.next_run_at.is_none() {
            entry.retry_scheduled_at = None;
            entry.retry_attempt = 0;
        }
    }

    let has_schedule = params.get("schedule").is_some()
        || params.get("scheduleKind").is_some()
        || params.get("schedule_kind").is_some()
        || params.get("cron").is_some();
    if has_schedule {
        let structured = params.get("schedule").cloned().or_else(|| {
            params
                .get("scheduleKind")
                .or_else(|| params.get("schedule_kind"))
                .map(|kind| {
                    json!({
                        "kind": kind,
                        "runAt": params.get("runAt").or_else(|| params.get("run_at")),
                        "everyMinutes": params.get("everyMinutes").or_else(|| params.get("every_minutes")),
                        "startAt": params.get("startAt").or_else(|| params.get("start_at")),
                        "timeOfDay": params.get("timeOfDay").or_else(|| params.get("time_of_day")),
                        "weekdays": params.get("weekdays"),
                        "dates": params.get("dates"),
                        "expression": params.get("expression")
                    })
                })
        });
        if let Some(schedule_value) = structured {
            validate_schedule_value(&schedule_value)?;
            let kind = required_string_param(&schedule_value, &["kind"], "schedule.kind")?;
            if kind == "cron" {
                let cron = if schedule_value.get("expression").is_some()
                    || schedule_value.get("cron").is_some()
                {
                    required_string_param(
                        &schedule_value,
                        &["expression", "cron"],
                        "cron expression",
                    )?
                } else {
                    required_string_param(&params, &["cron"], "cron expression")?
                };
                entry.cron = cron.trim().to_string();
                entry.schedule = None;
            } else {
                entry.schedule = Some(
                    serde_json::from_value(schedule_value)
                        .map_err(|error| params_err(format!("invalid schedule: {error}")))?,
                );
                entry.cron = String::new();
            }
            entry.next_run_at = None;
            entry.retry_scheduled_at = None;
            entry.retry_attempt = 0;
        } else if params.get("cron").is_some() {
            let cron = required_string_param(&params, &["cron"], "cron expression")?;
            entry.cron = cron.trim().to_string();
            entry.schedule = None;
            entry.next_run_at = None;
            entry.retry_scheduled_at = None;
            entry.retry_attempt = 0;
        }
    }

    if params.get("selectedSkillIds").is_some() || params.get("selected_skill_ids").is_some() {
        entry.selected_skill_ids = string_array_alias(
            &params,
            &["selectedSkillIds", "selected_skill_ids"],
            "selectedSkillIds",
        )?;
    }
    if params.get("selectedMcpServerIds").is_some()
        || params.get("selected_mcp_server_ids").is_some()
    {
        entry.selected_mcp_server_ids = string_array_alias(
            &params,
            &["selectedMcpServerIds", "selected_mcp_server_ids"],
            "selectedMcpServerIds",
        )?;
    }
    (entry.workspace_root, entry.read_only_workspace_roots) =
        schedule_folders(&params, Some(&entry))?;
    if params.get("retryPolicy").is_some() || params.get("retry_policy").is_some() {
        entry.retry_policy = parse_retry_policy(&params)?;
    }
    if params.get("toolPolicy").is_some() || params.get("tool_policy").is_some() {
        entry.tool_policy = parse_tool_policy(&params)?;
    }
    if let Some(created_by) = optional_string_value(&params, &["createdBy", "created_by"])? {
        entry.created_by = created_by.trim().to_string();
    }
    apply_schedule_migration_fields(&mut entry, &params);

    let entry = hub.scheduler.update(entry).map_err(internal)?;
    let task = worldbase_scheduler::electron_task_value(&entry);
    Ok(json!({ "entry": entry, "task": task }))
}

/// Accept Electron panel fields that exist on `ScheduleEntry` but have no
/// dedicated scheduler semantics (hidden backing tasks, provider/model pinning,
/// report linkage, and migrated next-run deadlines).
fn apply_schedule_migration_fields(
    entry: &mut worldbase_protocol::types::ScheduleEntry,
    params: &Value,
) {
    if let Some(hidden) = params.get("hidden").and_then(Value::as_bool) {
        entry.hidden = hidden;
    }
    // 显式 null = 清除钉扎（回归跟随默认供应商/模型）；缺省 = 不修改。
    match params
        .get("providerId")
        .or_else(|| params.get("provider_id"))
    {
        Some(Value::Null) => entry.provider_id = None,
        _ => {
            if let Ok(Some(provider_id)) =
                optional_string_value(params, &["providerId", "provider_id"])
            {
                entry.provider_id = Some(provider_id.to_string());
            }
        }
    }
    match params.get("modelId").or_else(|| params.get("model_id")) {
        Some(Value::Null) => entry.model_id = None,
        _ => {
            if let Ok(Some(model_id)) = optional_string_value(params, &["modelId", "model_id"]) {
                entry.model_id = Some(model_id.to_string());
            }
        }
    }
    if let Ok(Some(last_report_id)) =
        optional_string_value(params, &["lastReportId", "last_report_id"])
    {
        entry.last_report_id = Some(last_report_id.to_string());
    }
    // A migrated deadline is authoritative: the caller already computed it
    // against the original store's clock.
    for key in ["nextRunAt", "next_run_at"] {
        if let Some(value) = params.get(key) {
            entry.next_run_at = if value.is_null() {
                None
            } else {
                value.as_str().map(str::to_string)
            };
            break;
        }
    }
}

/// 解析 Electron 面板/AI 请求里的工具权限模式；缺省或无法识别时保持标准。
fn parse_tool_policy(params: &Value) -> Result<ScheduleToolPolicy, ErrorObject> {
    let Some(value) = params
        .get("toolPolicy")
        .or_else(|| params.get("tool_policy"))
        .filter(|value| !value.is_null())
    else {
        return Ok(ScheduleToolPolicy::default());
    };
    let text = value
        .as_str()
        .ok_or_else(|| params_err("toolPolicy must be a string"))?;
    match text.trim() {
        "" | "standard" => Ok(ScheduleToolPolicy::Standard),
        "autoApprove" | "auto_approve" => Ok(ScheduleToolPolicy::AutoApprove),
        other => Err(params_err(format!(
            "invalid toolPolicy: {other} (expected standard or autoApprove)"
        ))),
    }
}

fn parse_retry_policy(params: &Value) -> Result<ScheduledTaskRetryPolicy, ErrorObject> {
    let Some((key, value)) = ["retryPolicy", "retry_policy"]
        .into_iter()
        .find_map(|key| params.get(key).map(|value| (key, value)))
    else {
        return Ok(ScheduledTaskRetryPolicy::default());
    };
    if value.is_null() {
        return Ok(ScheduledTaskRetryPolicy::default());
    }
    let object = value
        .as_object()
        .ok_or_else(|| params_err(format!("{key} must be an object")))?;
    let object_value = Value::Object(object.clone());
    let max_retries = optional_u64_param(
        &object_value,
        &["maxRetries", "max_retries"],
        0,
        "maxRetries",
    )?;
    let max_retries = u32::try_from(max_retries)
        .map_err(|_| params_err("maxRetries must be no greater than 4294967295"))?;
    let retry_delay_minutes = optional_u64_param(
        &object_value,
        &["retryDelayMinutes", "retry_delay_minutes"],
        5,
        "retryDelayMinutes",
    )?;
    Ok(ScheduledTaskRetryPolicy {
        max_retries,
        retry_delay_minutes,
    })
}

fn schedule_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let deleted = hub.scheduler.delete(id).map_err(internal)?;
    Ok(json!({ "deleted": deleted }))
}

async fn schedule_run(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let (task, schedule_id, scheduled_entry) =
        if let Some(task) = optional_string_value(&params, &["task"])? {
            (task.to_string(), None, None)
        } else {
            let id = required_string_param(&params, &["id"], "task or id")?;
            let entry = hub
                .scheduler
                .list()
                .map_err(internal)?
                .into_iter()
                .find(|entry| entry.id == id)
                .ok_or_else(|| ErrorObject::invalid_params(format!("schedule not found: {id}")))?;
            if worldbase_scheduler::is_bot_task(&entry) {
                return Err(ErrorObject::invalid_params(
                    "Use the desktop Bot to run this task",
                ));
            }
            let task = entry.task.clone();
            (task, Some(entry.id.clone()), Some(entry))
        };
    if let Some(entry) = &scheduled_entry {
        // Running a stored schedule goes through the scheduled-task bridge so
        // tool progress and the final report reach the desktop 执行日志. The
        // stored entry supplies the run context (Skill/MCP selection and tool
        // policy), matching a scheduler-triggered run.
        let (stream_id, conversation_id) = crate::agent::start_scheduled_task(hub.clone(), entry)
            .await
            .map_err(internal)?;
        return Ok(
            json!({ "streamId": stream_id, "conversationId": conversation_id, "scheduleId": entry.id }),
        );
    }
    let conv = hub
        .store
        .create_conversation("[手动任务]", None)
        .map_err(internal)?;
    let run = crate::agent::start_chat(
        hub.clone(),
        conv.id.clone(),
        task,
        vec![],
        ctx.effective_capabilities(),
        ctx.effective_interactive(),
        None,
        None,
        None,
        ChatRunContext::default(),
    )
    .map_err(internal)?;
    Ok(json!({ "streamId": run.stream_id, "conversationId": conv.id, "scheduleId": schedule_id }))
}

// ---------- group ----------

const GROUP_MEMBER_HISTORY_PREFIX: &str = "[[worldbase-group-member]]";

pub(crate) fn group_conversation_id(group_id: &str) -> String {
    format!("group-{group_id}")
}

fn persist_group_user_message(hub: &Arc<Hub>, group_id: &str, content: String) -> Result<()> {
    hub.store.append_message(
        &group_conversation_id(group_id),
        &ChatMessage {
            id: 0,
            role: Role::User,
            content,
            parts: vec![],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        },
    )?;
    Ok(())
}

fn persist_group_member_message(
    hub: &Arc<Hub>,
    group_id: &str,
    member: &str,
    content: &str,
) -> Result<()> {
    let header = serde_json::to_string(&json!({ "name": member }))?;
    hub.store.append_message(
        &group_conversation_id(group_id),
        &ChatMessage {
            id: 0,
            role: Role::Assistant,
            content: format!("{GROUP_MEMBER_HISTORY_PREFIX}{header}\n{content}"),
            parts: vec![],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        },
    )?;
    Ok(())
}

/// A user can paste any text, including a valid-looking storage header.
/// Only the harness writes the assistant's author field.
pub(crate) fn group_history_content<'a>(role: &Role, text: &'a str) -> (Option<String>, &'a str) {
    if *role == Role::Assistant {
        if let Some((header, body)) = text
            .strip_prefix(GROUP_MEMBER_HISTORY_PREFIX)
            .and_then(|rest| rest.split_once('\n'))
        {
            if let Ok(meta) = serde_json::from_str::<Value>(header) {
                let name = meta
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned);
                return (name, body);
            }
        }
    }
    (None, text)
}

fn read_native_group_messages(
    hub: &Hub,
    group_id: &str,
    before_id: i64,
    limit: u32,
) -> Result<Value> {
    let messages =
        hub.store
            .list_messages_before(&group_conversation_id(group_id), limit + 1, before_id)?;
    let has_more = messages.len() > limit as usize;
    let messages = &messages[usize::from(has_more)..];
    let before_id = has_more.then(|| messages[0].id);
    let rows = messages.iter().map(|message| {
        let (author, content) = group_history_content(&message.role, &message.content);
        let author = author.as_deref().unwrap_or(if message.role == Role::User { "User" } else { "Room" });
        json!({ "id": message.id, "author": author, "content": content.chars().take(6000).collect::<String>() })
    }).collect::<Vec<_>>();
    Ok(json!({ "messages": rows, "beforeId": before_id }))
}

fn room_member(agent: AgentDefinition) -> GroupMember {
    let persona = [agent.description.trim(), agent.system_prompt.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    GroupMember {
        name: agent.name,
        persona,
        agent_id: Some(agent.id),
        allowed_tool_names: agent.allowed_tools,
        denied_tool_names: agent.denied_tools,
        provider: None,
        local_runtime: agent.provider_id.as_deref() == Some("local-cli"),
    }
}

/// The host picks a saved group. Rust owns the durable room ID, the current
/// roster, per-member policy, and the conversation that holds the transcript.
fn open_agent_room(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let (_, _, group) = room_group_for_update(hub, id)?;
    let mut members = Vec::new();
    let mut seen = HashSet::new();
    for id in std::iter::once(&group.coordinator_agent_id).chain(&group.member_agent_ids) {
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        let agent = hub
            .store
            .get_agent(id)
            .map_err(internal)?
            .ok_or_else(|| params_err("群成员已变更，请先更新群聊成员。"))?;
        let member = room_member(agent);
        if member.local_runtime && !ctx.desktop_allowed() {
            return Err(params_err("本机无法运行桌面命令行助手，请使用在线群聊。"));
        }
        members.push(member);
    }
    if members.is_empty() {
        return Err(params_err("请先为群聊添加助手。"));
    }
    let mode = if members.len() == 1 {
        "coordinator_only"
    } else {
        "targeted"
    };
    let room = native_room_id(&group);
    let mut result = group_create(
        hub,
        json!({
            "topic": group.name, "room": true, "mode": mode,
            "sessionId": room, "logicalGroupId": group.id, "members": members,
            "coordinator": members[0].name, "maxParallelWorkers": group.max_parallel_workers,
        }),
    )?;
    result["conversationId"] = json!(group_conversation_id(&room));
    result["logicalGroupId"] = json!(group.id);
    Ok(result)
}

fn room_address(session: &GroupSessionMeta, text: &str) -> worldbase_online_groups::RoomAddress {
    let members = session
        .members
        .iter()
        .filter_map(|member| Some((group_member_id(member)?, member.name.as_str())));
    let coordinator = session
        .members
        .iter()
        .find(|member| Some(&member.name) == session.coordinator.as_ref())
        .and_then(group_member_id)
        .unwrap_or_default();
    worldbase_online_groups::address_room(text, members, coordinator)
}

fn group_create(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let topic = required_string_param(&params, &["topic"], "topic")?;
    let mode: GroupMode = match params.get("mode") {
        None => GroupMode::Discussion,
        Some(value) => serde_json::from_value(value.clone())
            .map_err(|error| params_err(format!("invalid mode: {error}")))?,
    };
    let members: Vec<GroupMember> =
        serde_json::from_value(params.get("members").cloned().unwrap_or_else(|| {
            json!([
                { "name": "协调者", "persona": "统筹规划，收敛结论" },
                { "name": "工程师", "persona": "务实落地，关注实现细节" },
                { "name": "评审", "persona": "挑刺找风险，严苛审查" }
            ])
        }))
        .map_err(|e| params_err(e.to_string()))?;
    let coordinator = optional_string_param_strict(
        &params,
        &["coordinator", "coordinatorId", "coordinator_id"],
        "coordinator",
    )?
    .map(|value| value.trim().to_string())
    .filter(|value| !value.is_empty());
    let max_parallel_workers = optional_u64_param(
        &params,
        &["maxParallelWorkers", "max_parallel_workers"],
        worldbase_group::GroupEngine::DEFAULT_MAX_PARALLEL_WORKERS as u64,
        "maxParallelWorkers",
    )?;
    let max_parallel_workers = usize::try_from(max_parallel_workers)
        .map_err(|_| params_err("maxParallelWorkers is outside the supported range"))?;
    let mut session = worldbase_group::GroupEngine::create_with_max_parallel_workers(
        topic,
        mode,
        members,
        coordinator,
        max_parallel_workers,
    )
    .map_err(|error| params_err(error.to_string()))?;
    session.room = optional_bool_param(&params, &["room"], false, "room")?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    if let Some(session_id) =
        optional_string_param_strict(&params, &["sessionId", "session_id"], "sessionId")?
            .map(|value| value.trim().to_string())
            .filter(|id| !id.is_empty())
    {
        session.id = session_id.to_string();
    }
    if let Some(logical_id) = optional_string_value(&params, &["logicalGroupId"])? {
        let (_, _, group) = room_group_for_update(hub, logical_id)?;
        if !session.room || session.id != native_room_id(&group) {
            return Err(params_err("room context has changed"));
        }
    }
    if sessions
        .get(&session.id)
        .is_some_and(|s| s.status == "running")
    {
        return Err(params_err("group session is already running"));
    }
    let conversation_id = group_conversation_id(&session.id);
    hub.store
        .ensure_conversation(&conversation_id, topic, None)
        .map_err(internal)?;
    hub.store
        .rename_conversation(&conversation_id, topic)
        .map_err(internal)?;
    // Only transfer the old state after the fallible store operations.
    if let Some(existing) = sessions.remove(&session.id) {
        session.created_at = existing.created_at;
        session.board = existing.board;
        session.board_updates = existing.board_updates;
        session.rounds = existing.rounds;
        session.earlier_round_records = existing.earlier_round_records;
        session.pending_injections = existing.pending_injections;
    }
    let response = serde_json::to_value(&session).unwrap();
    sessions.insert(session.id.clone(), session);
    Ok(response)
}

fn group_inject(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let content = required_string_param(&params, &["content"], "content")?;
    let mut target_agent_ids = string_array_param(
        &params,
        &["targetAgentIds", "target_agent_ids"],
        "targetAgentIds",
    )?;
    let round = optional_u64_param(&params, &["round"], 0, "round")?;
    let round =
        u32::try_from(round).map_err(|_| params_err("round must be no greater than 4294967295"))?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    let session = sessions
        .get_mut(id)
        .ok_or_else(|| ErrorObject::invalid_params("group session not found"))?;
    if session.room
        && target_agent_ids.is_empty()
        && params.get("routeMentions") == Some(&Value::Bool(true))
    {
        let address = room_address(session, content);
        if address.explicit {
            target_agent_ids = address.agent_ids;
        }
    }
    target_agent_ids.sort();
    target_agent_ids.dedup();
    let unknown_target = target_agent_ids.iter().find(|target| {
        !session
            .members
            .iter()
            .any(|member| group_member_id(member) == Some(target.as_str()))
    });
    if let Some(target) = unknown_target {
        return Err(ErrorObject::invalid_params(format!(
            "group injection target is not a member: {target}"
        )));
    }
    if session.status == "running" && !session.room {
        if session.active_member_ids.is_empty() {
            return Err(ErrorObject::invalid_params(
                "group injection: no group member has a pending turn that can receive this clarification",
            ));
        }
        if let Some(target) = target_agent_ids
            .iter()
            .find(|target| !session.active_member_ids.contains(target))
        {
            return Err(ErrorObject::invalid_params(format!(
                "group injection: target agent has no pending turn in this session: {target}"
            )));
        }
        // Electron's empty target list means every active participant, not a
        // global broadcast that might accidentally leak into a later round.
        if target_agent_ids.is_empty() {
            target_agent_ids = session.active_member_ids.clone();
        }
    }
    if session.room && target_agent_ids.is_empty() {
        target_agent_ids = session.active_member_ids.clone();
    }
    persist_group_user_message(hub, id, format!("[补充说明] {content}")).map_err(internal)?;
    worldbase_group::GroupEngine::inject(session, content, target_agent_ids);
    if let Some(injection) = session.pending_injections.last_mut() {
        injection.round = round;
    }
    Ok(json!({ "queued": session.pending_injections.len() }))
}

async fn group_board_update(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let field = required_string_param(&params, &["field"], "field")?;
    let op = required_string_param(&params, &["op"], "op")?;
    let payload = if let Some(payload) = params.get("payload") {
        payload.clone()
    } else if params.get("value").is_some() {
        let value = params
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| params_err("value must be a string"))?;
        legacy_group_board_payload(field, op, value)
    } else {
        return Err(params_err("missing payload or value"));
    };
    let reason = optional_string_param_strict(&params, &["reason"], "reason")?;
    let agent_id = optional_string_param_strict(&params, &["agentId", "agent_id"], "agentId")?
        .unwrap_or_else(|| "user".to_string());
    let agent_name =
        optional_string_param_strict(&params, &["agentName", "agent_name"], "agentName")?
            .unwrap_or_else(|| "User".to_string());
    let (board, update) =
        apply_group_board_update(hub, id, &agent_id, &agent_name, field, op, payload, reason)
            .map_err(|error| params_err(error.to_string()))?;
    hub.emit(
        id,
        EventKind::BoardUpdate {
            board: board.clone(),
            update: Some(update.clone()),
        },
    )
    .await;
    Ok(json!({ "board": board, "update": update }))
}

/// Keep Electron's older `value: string` board RPC compatible with the
/// structured tool payload accepted by Rust-native group members.
fn legacy_group_board_payload(field: &str, op: &str, value: &str) -> Value {
    if field == "tasks" && op == "add" {
        json!({ "id": uuid::Uuid::new_v4().to_string(), "title": value, "status": "todo" })
    } else if field == "tasks" && op == "set" {
        json!([{
            "id": uuid::Uuid::new_v4().to_string(),
            "title": value,
            "status": "todo"
        }])
    } else if op == "set" && field != "goal" {
        json!([value])
    } else {
        json!(value)
    }
}

fn group_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let sessions = hub.group_sessions.lock().unwrap();
    let session = sessions
        .get(id)
        .ok_or_else(|| ErrorObject::invalid_params("group session not found"))?;
    Ok(serde_json::to_value(session).unwrap())
}

fn group_add_member(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = optional_string_param_strict(&params, &["id"], "id")?;
    let agent_id = required_string_param(&params, &["agentId", "agent_id"], "agentId")?;
    let logical_group_id = required_string_param(
        &params,
        &["logicalGroupId", "logical_group_id"],
        "logicalGroupId",
    )?;
    let agent = hub
        .store
        .get_agent(&sanitize_agent_id(agent_id))
        .map_err(internal)?
        .ok_or_else(|| ErrorObject::invalid_params("group member agent not found"))?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    let session = id
        .as_deref()
        .map(|id| {
            sessions
                .get_mut(id)
                .ok_or_else(|| ErrorObject::invalid_params("group session not found"))
        })
        .transpose()?;
    let mut groups = hub.store.get_agent_groups_setting().map_err(internal)?;
    let group_id = sanitize_group_id(logical_group_id);
    let index = groups
        .iter()
        .position(|group| stored_group_id(group).as_deref() == Some(group_id.as_str()))
        .ok_or_else(|| params_err("group not found"))?;
    let mut group: AgentGroupDefinition = serde_json::from_value(normalize_agent_group(
        &groups[index],
        Some(&groups[index]),
        "Untitled group",
    ))
    .map_err(internal)?;
    let added =
        group.coordinator_agent_id != agent.id && !group.member_agent_ids.contains(&agent.id);
    if added {
        group.member_agent_ids.push(agent.id.clone());
        group.updated_at = worldbase_protocol::event::now_rfc3339();
        groups[index] = serde_json::to_value(&group).map_err(internal)?;
        hub.store
            .set_agent_groups_setting(&groups)
            .map_err(internal)?;
    }
    let mut joined_live = false;
    if let Some(session) = session {
        if !session
            .members
            .iter()
            .any(|member| group_member_id(member) == Some(agent.id.as_str()))
        {
            session.members.push(room_member(agent));
            joined_live = true;
        }
    }
    Ok(json!({ "group": group, "added": added, "joinedLive": joined_live }))
}

fn group_save_local_worker(
    hub: &Arc<Hub>,
    params: Value,
    worker_id: Option<&str>,
) -> Result<Value, ErrorObject> {
    let logical_id = required_string_param(&params, &["logicalGroupId"], "logicalGroupId")?;
    let kind = required_string_param(&params, &["kind"], "kind")?;
    if !matches!(kind, "codex" | "claude" | "opencode") {
        return Err(params_err("unsupported local worker platform"));
    }
    let role = required_string_param(&params, &["role"], "role")?.trim();
    let instructions = optional_string_param_strict(&params, &["instructions"], "instructions")?
        .unwrap_or_default();
    let instructions = instructions.trim();
    if role.is_empty()
        || role.chars().count() > 48
        || role
            .chars()
            .any(|character| character.is_control() || matches!(character, '@' | '＠'))
        || instructions.chars().count() > 2000
    {
        return Err(params_err("invalid local worker role or instructions"));
    }
    let worker = RoomLocalWorker {
        id: worker_id
            .map(str::to_owned)
            .unwrap_or_else(|| format!("local_worker_{kind}_{}", uuid::Uuid::new_v4().simple())),
        kind: kind.to_owned(),
        role: role.to_owned(),
        instructions: instructions.to_owned(),
        model_id: optional_string_param_strict(&params, &["modelId"], "modelId")?,
        reasoning_effort: optional_string_param_strict(
            &params,
            &["reasoningEffort"],
            "reasoningEffort",
        )?,
        exit_after_task: optional_bool_param(&params, &["exitAfterTask"], false, "exitAfterTask")?,
    };
    let live_id = optional_string_param_strict(&params, &["id"], "id")?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    let (groups, index, mut group) = room_group_for_update(hub, logical_id)?;
    let native_id = native_room_id(&group);
    if let Some(worker_id) = worker_id {
        let live = sessions.get_mut(&native_id).filter(|session| session.room);
        if live
            .as_ref()
            .is_some_and(|session| session.status == "running")
        {
            return Err(params_err(
                "wait for the current room round to finish before editing a worker",
            ));
        }
        let existing = group
            .local_workers
            .iter_mut()
            .find(|entry| entry.id == worker_id && entry.kind == kind)
            .ok_or_else(|| params_err("local worker not found"))?;
        *existing = worker.clone();
        save_room_group_update(hub, groups, index, &mut group)?;
        if let Some(member) = live.and_then(|live| {
            live.members
                .iter_mut()
                .find(|member| group_member_id(member) == Some(worker_id))
        }) {
            member.name = local_room_worker_name(&worker);
            member.persona = worker.instructions.clone();
        }
        return Ok(json!({ "group": group, "worker": worker }));
    }
    if live_id.as_deref().is_some_and(|id| id != native_id) {
        return Err(params_err("worker invitation does not match this room"));
    }
    let live = match live_id {
        Some(_) => Some(
            sessions
                .get_mut(&native_id)
                .filter(|session| session.room)
                .ok_or_else(|| params_err("room not found"))?,
        ),
        None => None,
    };
    if group.local_workers.len() >= 24 {
        return Err(params_err("this room already has 24 local workers"));
    }
    group.local_workers.push(worker.clone());
    save_room_group_update(hub, groups, index, &mut group)?;
    if let Some(live) = live {
        live.members.push(GroupMember {
            name: local_room_worker_name(&worker),
            persona: worker.instructions.clone(),
            agent_id: Some(worker.id.clone()),
            allowed_tool_names: vec![],
            denied_tool_names: vec![],
            provider: None,
            local_runtime: true,
        });
    }
    Ok(json!({ "group": group, "worker": worker }))
}

fn group_remove_local_worker(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let logical_id = required_string_param(&params, &["logicalGroupId"], "logicalGroupId")?;
    let worker_id = required_string_param(&params, &["workerId"], "workerId")?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    let (groups, index, mut group) = room_group_for_update(hub, logical_id)?;
    let native_id = native_room_id(&group);
    let live = sessions.get_mut(&native_id).filter(|session| session.room);
    if live
        .as_ref()
        .is_some_and(|session| session.status == "running")
    {
        return Err(params_err(
            "wait for the current room round to finish before removing a worker",
        ));
    }
    let previous = group.local_workers.len();
    group.local_workers.retain(|worker| worker.id != worker_id);
    let removed = group.local_workers.len() != previous;
    if removed {
        save_room_group_update(hub, groups, index, &mut group)?;
        if let Some(live) = live {
            live.members
                .retain(|member| group_member_id(member) != Some(worker_id));
            live.pending_injections.retain_mut(|injection| {
                if injection.target_agent_ids.is_empty() {
                    return true;
                }
                injection.target_agent_ids.retain(|id| id != worker_id);
                !injection.target_agent_ids.is_empty()
            });
        }
    }
    Ok(json!({ "group": group, "removed": removed }))
}

fn group_clear_context(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let logical_id = required_string_param(&params, &["logicalGroupId"], "logicalGroupId")?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    let (groups, index, mut group) = room_group_for_update(hub, logical_id)?;
    purge_room_context(hub, &group, &mut sessions, &params)?;
    let previous_context_id = group
        .room_context_id
        .replace(uuid::Uuid::new_v4().simple().to_string());
    save_room_group_update(hub, groups, index, &mut group)?;
    Ok(json!({ "group": group, "previousContextId": previous_context_id }))
}

fn purge_room_context(
    hub: &Hub,
    group: &AgentGroupDefinition,
    sessions: &mut HashMap<String, GroupSessionMeta>,
    params: &Value,
) -> Result<(), ErrorObject> {
    let native_id = native_room_id(group);
    let native_ids = HashSet::from([native_id.clone(), format!("room-{}", group.id)]);
    let mut group_scope_ids = HashSet::from([group.id.as_str()]);
    if group.room_context_id.is_some() {
        group_scope_ids.insert(native_id.as_str());
    }
    let mut conversation_ids: HashSet<_> =
        string_array_param(params, &["conversationIds"], "conversationIds")?
            .into_iter()
            .collect();
    for id in &native_ids {
        conversation_ids.extend(hub.store.room_conversation_ids(id).map_err(internal)?);
    }
    let owns_stream = |id: &str| {
        let parent_id = id.split_once(":member:").map_or(id, |(parent, _)| parent);
        native_ids.contains(parent_id)
    };
    let group_running = native_ids.iter().any(|id| {
        sessions
            .get(id)
            .is_some_and(|session| session.status == "running")
    });
    if group_running
        || hub
            .runs
            .lock()
            .unwrap()
            .iter()
            .any(|(id, run)| owns_stream(id) || conversation_ids.contains(&run.conversation_id))
    {
        return Err(params_err(
            "stop the current room run before clearing or deleting its context",
        ));
    }

    hub.store
        .delete_room_memories(&conversation_ids, &native_ids, &group_scope_ids)
        .map_err(internal)?;
    for id in &conversation_ids {
        hub.store.delete_conversation(id).map_err(internal)?;
    }
    sessions.retain(|id, _| !native_ids.contains(id));
    hub.streams.lock().unwrap().retain(|id, _| !owns_stream(id));
    Ok(())
}

pub(crate) fn native_room_id(group: &AgentGroupDefinition) -> String {
    match &group.room_context_id {
        Some(context_id) => format!("room:{context_id}"),
        None => format!("room-{}", group.id),
    }
}

fn room_group_for_update(
    hub: &Arc<Hub>,
    logical_id: &str,
) -> Result<(Vec<Value>, usize, AgentGroupDefinition), ErrorObject> {
    let groups = hub.store.get_agent_groups_setting().map_err(internal)?;
    let group_id = sanitize_group_id(logical_id);
    let index = groups
        .iter()
        .position(|group| stored_group_id(group).as_deref() == Some(group_id.as_str()))
        .ok_or_else(|| params_err("group not found"))?;
    let group = serde_json::from_value(normalize_agent_group(
        &groups[index],
        Some(&groups[index]),
        "Untitled group",
    ))
    .map_err(internal)?;
    Ok((groups, index, group))
}

fn save_room_group_update(
    hub: &Arc<Hub>,
    mut groups: Vec<Value>,
    index: usize,
    group: &mut AgentGroupDefinition,
) -> Result<(), ErrorObject> {
    group.updated_at = worldbase_protocol::event::now_rfc3339();
    groups[index] = serde_json::to_value(group).map_err(internal)?;
    hub.store
        .set_agent_groups_setting(&groups)
        .map_err(internal)
}

fn local_room_worker_name(worker: &RoomLocalWorker) -> String {
    let suffix: String = worker
        .id
        .rsplit('_')
        .next()
        .unwrap_or(&worker.id)
        .chars()
        .take(8)
        .collect();
    format!("{}-{suffix}", worker.role)
}

fn group_record_handoff(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let from = required_string_param(&params, &["fromAgentId"], "fromAgentId")?;
    let to = required_string_param(&params, &["toAgentId"], "toAgentId")?;
    let task = required_string_param(&params, &["task"], "task")?;
    let sessions = hub.group_sessions.lock().unwrap();
    let room = sessions
        .get(id)
        .filter(|session| session.room)
        .ok_or_else(|| params_err("room not found"))?;
    let member = |key| {
        room.members
            .iter()
            .find(|member| group_member_id(member) == Some(key))
    };
    let source = member(from).ok_or_else(|| params_err("handoff sender is not a room member"))?;
    let target = member(to).ok_or_else(|| params_err("handoff recipient is not a room member"))?;
    persist_group_member_message(hub, id, &source.name, &format!("@{}\n{task}", target.name))
        .map_err(internal)?;
    Ok(json!({ "recorded": true }))
}

fn apply_group_board_update(
    hub: &Arc<Hub>,
    group_id: &str,
    agent_id: &str,
    agent_name: &str,
    field: &str,
    op: &str,
    payload: Value,
    reason: Option<String>,
) -> anyhow::Result<(GroupBoard, GroupBoardUpdate)> {
    let mut sessions = hub.group_sessions.lock().unwrap();
    let session = sessions
        .get_mut(group_id)
        .ok_or_else(|| anyhow::anyhow!("group session not found"))?;
    worldbase_group::GroupEngine::board_update_value(session, field, op, payload.clone())?;
    let update = GroupBoardUpdate {
        id: uuid::Uuid::new_v4().to_string(),
        group_id: group_id.to_string(),
        agent_id: agent_id.to_string(),
        agent_name: agent_name.to_string(),
        field: field.to_string(),
        op: op.to_string(),
        payload,
        reason,
        at: worldbase_protocol::event::now_rfc3339(),
    };
    session.board_updates.push(update.clone());
    if session.board_updates.len() > 256 {
        let excess = session.board_updates.len() - 256;
        session.board_updates.drain(..excess);
    }
    Ok((session.board.clone(), update))
}

fn group_member_id(member: &GroupMember) -> Option<&str> {
    member
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|agent_id| !agent_id.is_empty())
        .or_else(|| {
            let name = member.name.trim();
            (!name.is_empty()).then_some(name)
        })
}

fn mark_native_group_member_finished(hub: &Arc<Hub>, group_id: &str, member: &GroupMember) {
    let Some(agent_id) = group_member_id(member) else {
        return;
    };
    if let Some(session) = hub.group_sessions.lock().unwrap().get_mut(group_id) {
        session.active_member_ids.retain(|id| id != agent_id);
    }
}

fn finalize_native_group_session(
    hub: &Arc<Hub>,
    group_id: &str,
    mut local: GroupSessionMeta,
) -> GroupBoard {
    let mut sessions = hub.group_sessions.lock().unwrap();
    if let Some(live) = sessions.get_mut(group_id) {
        // The live session owns mutations made by collaboration tools and
        // injections that raced a member's provider call. Never replace it
        // with the stale local executor snapshot.
        local
            .pending_injections
            .append(&mut live.pending_injections);
        live.pending_injections = local.pending_injections;
        live.rounds = local.rounds;
        live.earlier_round_records = local.earlier_round_records;
        live.status = "open".into();
        live.active_member_ids.clear();
        return live.board.clone();
    }
    // A room removed during execution must not be resurrected by a late task.
    local.board
}

#[derive(Clone)]
struct NativeGroupCollaborationRuntime {
    hub: Arc<Hub>,
    group_id: String,
    member: GroupMember,
    round: u32,
    context: ChatRunContext,
    capabilities: Capabilities,
    interactive: bool,
    group_abort: CancellationToken,
    depth: usize,
    ancestry: Vec<String>,
}

impl NativeGroupCollaborationRuntime {
    const MAX_RECURSION_DEPTH: usize = 2;
    const PEER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

    fn member_id(&self) -> anyhow::Result<&str> {
        group_member_id(&self.member)
            .ok_or_else(|| anyhow::anyhow!("native group member has no identifier"))
    }

    fn next_for_member(&self, member: GroupMember) -> anyhow::Result<Self> {
        let agent_id = group_member_id(&member)
            .ok_or_else(|| anyhow::anyhow!("target member has no identifier"))?
            .to_string();
        let mut ancestry = self.ancestry.clone();
        ancestry.push(agent_id);
        Ok(Self {
            hub: self.hub.clone(),
            group_id: self.group_id.clone(),
            member,
            round: self.round,
            context: self.context.clone(),
            capabilities: self.capabilities.clone(),
            interactive: self.interactive,
            group_abort: self.group_abort.clone(),
            depth: self.depth + 1,
            ancestry,
        })
    }
}

#[async_trait]
impl worldbase_tools::GroupCollaborationRuntime for NativeGroupCollaborationRuntime {
    async fn message_agent(&self, target_agent_id: &str, request: &str) -> anyhow::Result<String> {
        if self.group_abort.is_cancelled() {
            anyhow::bail!("Group deliberation aborted.");
        }
        let from_agent_id = self.member_id()?.to_string();
        let target_agent_id = target_agent_id.trim();
        if target_agent_id == from_agent_id {
            anyhow::bail!("message_agent: an agent cannot send a peer message to itself.");
        }
        if self.depth >= Self::MAX_RECURSION_DEPTH {
            anyhow::bail!(
                "message_agent: recursion depth limit ({}) reached.",
                Self::MAX_RECURSION_DEPTH
            );
        }
        if self
            .ancestry
            .iter()
            .any(|agent_id| agent_id == target_agent_id)
        {
            anyhow::bail!("message_agent: deadlock detected in the peer consultation chain.");
        }

        let (target, group_name, is_room) = {
            let sessions = self.hub.group_sessions.lock().unwrap();
            let session = sessions
                .get(&self.group_id)
                .ok_or_else(|| anyhow::anyhow!("group session not found"))?;
            let target = session
                .members
                .iter()
                .find(|member| group_member_id(member) == Some(target_agent_id))
                .cloned()
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "message_agent: target agent \"{target_agent_id}\" is not a participant in this group."
                    )
                })?;
            (target, session.topic.clone(), session.room)
        };
        anyhow::ensure!(
            !target.local_runtime,
            "Use handoff_room_task to queue work for a local CLI agent."
        );

        let now = worldbase_protocol::event::now_rfc3339();
        if is_room {
            persist_group_member_message(
                &self.hub,
                &self.group_id,
                &self.member.name,
                &format!("@{} {request}", target.name),
            )?;
        }
        let mut message = GroupPeerMessage {
            id: uuid::Uuid::new_v4().to_string(),
            group_id: self.group_id.clone(),
            from_agent_id: from_agent_id.clone(),
            from_agent_name: self.member.name.clone(),
            to_agent_id: target_agent_id.to_string(),
            to_agent_name: target.name.clone(),
            request: request.to_string(),
            response: String::new(),
            status: "pending".into(),
            round: self.round,
            created_at: now,
            resolved_at: None,
            error: None,
        };
        self.hub
            .emit(
                &self.group_id,
                EventKind::GroupPeerMessage {
                    message: message.clone(),
                },
            )
            .await;

        let peer_abort = self.group_abort.child_token();
        let peer_runtime = Arc::new(self.next_for_member(target.clone())?);
        let peer_prompt = format!(
            "## Peer consultation\nYou are {target_name}, a member of the Rust-native group \"{group_name}\".\n{from_name} asks:\n{request}\n\nReturn a concise, self-contained answer for the requesting member. Do not address the end user directly.",
            target_name = target.name,
            from_name = self.member.name,
            request = request,
        );
        let result = tokio::time::timeout(
            Self::PEER_TIMEOUT,
            run_native_group_member(
                self.hub.clone(),
                &self.group_id,
                target,
                peer_prompt,
                self.context.clone(),
                self.capabilities.clone(),
                self.interactive,
                peer_abort.clone(),
                Some(peer_runtime),
            ),
        )
        .await;

        match result {
            Ok(Ok(reply)) => {
                if is_room {
                    persist_group_member_message(
                        &self.hub,
                        &self.group_id,
                        &message.to_agent_name,
                        &reply,
                    )?;
                }
                message.response = reply.clone();
                message.status = "completed".into();
                message.resolved_at = Some(worldbase_protocol::event::now_rfc3339());
                self.hub
                    .emit(
                        &self.group_id,
                        EventKind::GroupPeerMessage {
                            message: message.clone(),
                        },
                    )
                    .await;
                Ok(reply)
            }
            Ok(Err(error)) => {
                message.status = "failed".into();
                message.error = Some(error.to_string());
                message.resolved_at = Some(worldbase_protocol::event::now_rfc3339());
                self.hub
                    .emit(
                        &self.group_id,
                        EventKind::GroupPeerMessage {
                            message: message.clone(),
                        },
                    )
                    .await;
                Err(error)
            }
            Err(_) => {
                peer_abort.cancel();
                let error = anyhow::anyhow!(
                    "message_agent: timed out after {}ms waiting for \"{}\".",
                    Self::PEER_TIMEOUT.as_millis(),
                    message.to_agent_name
                );
                message.status = "timeout".into();
                message.error = Some(error.to_string());
                message.resolved_at = Some(worldbase_protocol::event::now_rfc3339());
                self.hub
                    .emit(
                        &self.group_id,
                        EventKind::GroupPeerMessage {
                            message: message.clone(),
                        },
                    )
                    .await;
                Err(error)
            }
        }
    }

    async fn read_board(&self) -> anyhow::Result<Value> {
        let board = self
            .hub
            .group_sessions
            .lock()
            .unwrap()
            .get(&self.group_id)
            .map(|session| session.board.clone())
            .ok_or_else(|| anyhow::anyhow!("group session not found"))?;
        Ok(serde_json::to_value(board)?)
    }

    async fn read_room_messages(&self, before_id: i64, limit: u32) -> anyhow::Result<Value> {
        read_native_group_messages(&self.hub, &self.group_id, before_id, limit)
    }

    async fn update_board(
        &self,
        field: &str,
        op: &str,
        payload: Value,
        reason: Option<&str>,
    ) -> anyhow::Result<Value> {
        let agent_id = self.member_id()?.to_string();
        let (board, update) = apply_group_board_update(
            &self.hub,
            &self.group_id,
            &agent_id,
            &self.member.name,
            field,
            op,
            payload,
            reason.map(ToOwned::to_owned),
        )?;
        self.hub
            .emit(
                &self.group_id,
                EventKind::BoardUpdate {
                    board,
                    update: Some(update.clone()),
                },
            )
            .await;
        Ok(serde_json::to_value(update)?)
    }

    async fn reply_to_user(&self, content: &str) -> anyhow::Result<Value> {
        let agent_id = self.member_id()?.to_string();
        let content = worldbase_group::GroupEngine::sanitize_member_output(content);
        anyhow::ensure!(!content.is_empty(), "reply_to_user content is empty");
        let group_name = self
            .hub
            .group_sessions
            .lock()
            .unwrap()
            .get(&self.group_id)
            .map(|session| session.topic.clone())
            .ok_or_else(|| anyhow::anyhow!("group session not found"))?;
        let reply = GroupDirectReply {
            id: uuid::Uuid::new_v4().to_string(),
            group_id: self.group_id.clone(),
            group_name,
            agent_id,
            agent_name: self.member.name.clone(),
            content: content.clone(),
            round: self.round,
            endorsed: false,
            at: worldbase_protocol::event::now_rfc3339(),
        };
        persist_group_member_message(&self.hub, &self.group_id, &self.member.name, &content)?;
        self.hub
            .emit(
                &self.group_id,
                EventKind::GroupDirectReply {
                    reply: reply.clone(),
                },
            )
            .await;
        Ok(serde_json::to_value(reply)?)
    }
}

/// Run one native group member through the same Rust agent loop used by an
/// ordinary Electron chat. Each member has an isolated child stream so its
/// run handle and terminal cleanup cannot overwrite the parent group run. The
/// Electron client recognizes the child-stream prefix and attaches those
/// events to the owning group session.
struct CancelRunOnDrop {
    hub: Arc<Hub>,
    stream_id: String,
}

impl Drop for CancelRunOnDrop {
    fn drop(&mut self) {
        if let Some(run) = self.hub.runs.lock().unwrap().get(&self.stream_id) {
            run.abort.cancel();
        } else {
            // Local CLI members and failed starts have no agent loop to
            // remove their private stream.
            self.hub.remove_stream(&self.stream_id);
        }
    }
}

async fn run_native_group_member(
    hub: Arc<Hub>,
    group_id: &str,
    member: GroupMember,
    prompt: String,
    mut context: ChatRunContext,
    capabilities: Capabilities,
    interactive: bool,
    group_abort: CancellationToken,
    group_collaboration: Option<Arc<dyn worldbase_tools::GroupCollaborationRuntime>>,
) -> anyhow::Result<String> {
    let persisted_agent_id = member
        .agent_id
        .as_deref()
        .filter(|id| !id.trim().is_empty());
    let member_key = persisted_agent_id.unwrap_or(&member.name);
    let child_stream_id = format!(
        "{group_id}:member:{member_key}:{}",
        uuid::Uuid::new_v4().simple()
    );
    // Also cover timeouts that drop a local CLI request or a spawned agent.
    let _cancel_on_drop = CancelRunOnDrop {
        hub: hub.clone(),
        stream_id: child_stream_id.clone(),
    };
    if member.local_runtime {
        return run_local_cli_group_member(&hub, &child_stream_id, prompt, &group_abort).await;
    }
    let conversation_agent_id = persisted_agent_id
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("__group_adhoc__{group_id}:{member_key}"));
    let conversation_id = format!("group-{group_id}-{member_key}");
    hub.store.ensure_conversation(
        &conversation_id,
        &format!("Native group: {}", member.name),
        Some(&conversation_agent_id),
    )?;
    if context.allowed_tool_names.is_empty() {
        context.allowed_tool_names = member.allowed_tool_names.clone();
    }
    if context.denied_tool_names.is_empty() {
        context.denied_tool_names = member.denied_tool_names.clone();
    }
    let public_room = hub
        .group_sessions
        .lock()
        .unwrap()
        .get(group_id)
        .is_some_and(|session| session.room);
    if public_room && !capabilities.platform.starts_with("desktop") {
        context
            .denied_tool_names
            .extend(["read_board".into(), "update_board".into()]);
    }
    let audience = if public_room {
        "Report your result and evidence directly to the room."
    } else {
        "Return an internal working note for the coordinator."
    };
    context.system_prompt_sections.push(format!(
        "## Group member assignment\n- Group member: {}\n- Persona: {}\n- {audience}",
        member.name, member.persona
    ));

    // Subscribe before creating the child so an instant mock/provider result
    // cannot be emitted before the waiter is installed.
    let channel = hub.register_stream(&child_stream_id);
    let mut receiver = channel.tx.subscribe();
    let mut after_seq = channel.latest_seq().await;

    let run = crate::agent::start_chat_with_stream_id_and_group_runtime(
        hub.clone(),
        conversation_id,
        prompt,
        vec![],
        capabilities,
        interactive,
        None,
        None,
        None,
        context,
        Some(child_stream_id.clone()),
        group_collaboration,
    )?;
    anyhow::ensure!(
        run.stream_id == child_stream_id,
        "native group member was assigned an unexpected stream"
    );
    let mut last_assistant_message = String::new();
    // The subscription predates the run. Rescan history only if the live
    // receiver lags, rather than filtering the replay buffer on every token.
    let mut replay = Vec::new().into_iter();
    loop {
        let frame = if let Some(frame) = replay.next() {
            frame
        } else {
            let received = tokio::select! {
                _ = group_abort.cancelled() => anyhow::bail!("native group aborted"),
                received = receiver.recv() => received,
            };
            match received {
                Ok(frame) => frame,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    replay = channel.replay(after_seq).await.into_iter();
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    anyhow::bail!("native group member stream closed unexpectedly")
                }
            }
        };
        if frame.seq as i64 <= after_seq {
            continue;
        }
        after_seq = frame.seq as i64;
        match frame.kind {
            EventKind::AssistantMessage { content, .. } => last_assistant_message = content,
            EventKind::Done { .. } => return Ok(last_assistant_message),
            EventKind::Error { message } => anyhow::bail!(message),
            _ => {}
        }
    }
}

async fn run_local_cli_group_member(
    hub: &Arc<Hub>,
    stream_id: &str,
    prompt: String,
    abort: &CancellationToken,
) -> anyhow::Result<String> {
    let request = hub.host_request(
        stream_id,
        "tool.execute",
        json!({ "name": "run_local_cli", "args": { "task": prompt } }),
        std::time::Duration::from_secs(21 * 60),
    );
    let result = tokio::select! {
        biased;
        _ = abort.cancelled() => anyhow::bail!("native group aborted"),
        result = request => result?,
    };
    if let Some(error) = result.get("error").and_then(Value::as_str) {
        anyhow::bail!("{error}");
    }
    result
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| anyhow::anyhow!("Local CLI returned no assistant text."))
}

fn lan_discovery_identity(params: &Value) -> Result<worldbase_lan::DiscoveryIdentity, ErrorObject> {
    let value = params
        .get("identity")
        .cloned()
        .unwrap_or_else(|| params.clone());
    serde_json::from_value(value)
        .map_err(|error| params_err(format!("invalid LAN discovery identity: {error}")))
}

fn lan_discovery_start(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let identity = lan_discovery_identity(&params)?;
    let status = hub.lan_discovery.start(identity).map_err(internal)?;
    serde_json::to_value(status).map_err(internal)
}

fn lan_discovery_update(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let identity = lan_discovery_identity(&params)?;
    let status = hub.lan_discovery.update(identity).map_err(internal)?;
    serde_json::to_value(status).map_err(internal)
}

fn group_message(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?.to_string();
    let text = required_string_param(&params, &["text"], "text")?.to_string();
    let mut sessions = hub.group_sessions.lock().unwrap();
    let live = sessions
        .get_mut(&id)
        .ok_or_else(|| ErrorObject::invalid_params("group session not found"))?;
    let reply_count = live
        .earlier_round_records
        .saturating_add(live.rounds.len() as u64);
    let default_round = (reply_count / live.members.len().max(1) as u64).saturating_add(1);
    let round = optional_u64_param(&params, &["round"], default_round, "round")?;
    let round =
        u32::try_from(round).map_err(|_| params_err("round must be no greater than 4294967295"))?;
    let max_parallel_workers = live.max_parallel_workers;
    let is_room = live.room;
    let selected_members = string_array_param(&params, &["memberIds", "member_ids"], "memberIds")?;
    // The desktop host may already have resolved a turn and planned handoffs.
    // Thin clients send the original text and let the shared resolver do it.
    let selected_members = if is_room
        && selected_members.is_empty()
        && params.get("routeMentions") == Some(&Value::Bool(true))
    {
        room_address(live, &text).agent_ids
    } else {
        selected_members
    };
    let member_requests: std::collections::HashMap<String, String> = params
        .get("memberRequests")
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()
        .map_err(|error| params_err(error.to_string()))?
        .unwrap_or_default();
    let record_message = optional_bool_param(&params, &["recordMessage"], true, "recordMessage")?;
    let mut run_context: ChatRunContext = params
        .get("context")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| params_err(error.to_string()))?
        .unwrap_or_default();
    let room_delivery = if ctx.desktop_allowed() {
        worldbase_group::RoomDelivery::HostHandoff
    } else {
        worldbase_group::RoomDelivery::NativePeer
    };
    if !is_room {
        run_context.system_prompt_sections.push("## Native Rust group deliberation\n- You are producing an internal group note. Do not address the end user directly.\n- Use the shared board and the assigned group prompt. Keep the conclusion concise and concrete.".into());
    }
    let capabilities = ctx.effective_capabilities();
    let interactive = ctx.effective_interactive();

    // Keep a parent cancellation handle under the public group stream ID.
    // Member agent loops use child streams, so `chat.abort(group_id)` cancels
    // the entire round without being overwritten by a member RunHandle.
    let group_abort = CancellationToken::new();
    {
        let mut runs = hub.runs.lock().unwrap();
        if runs.contains_key(&id) {
            return Err(ErrorObject::invalid_params(
                "group session is already running",
            ));
        }
        runs.insert(
            id.clone(),
            RunHandle {
                conversation_id: format!("group-{id}"),
                abort: group_abort.clone(),
                steering: Default::default(),
                capabilities: capabilities.clone(),
                interactive,
                agent_id: None,
                provider_id: None,
                model: None,
                context: run_context.clone(),
                group_collaboration: None,
                subagent_nesting_depth: 0,
                windows_elevation_declined: false,
                approval: None,
            },
        );
    }
    if record_message {
        if let Err(error) = persist_group_user_message(hub, &id, text.clone()) {
            hub.runs.lock().unwrap().remove(&id);
            return Err(internal(error));
        }
    }
    // The Hub copy is authoritative for live board writes and incoming HITL
    // injections. Give the local state machine its initial queue, then move
    // later arrivals in just before each member starts.
    let active_members = worldbase_group::GroupEngine::resolve_speakers(
        live,
        &text,
        (!selected_members.is_empty()).then_some(selected_members.as_slice()),
    );
    live.status = "running".into();
    live.active_member_ids = active_members
        .iter()
        .filter_map(group_member_id)
        .map(ToOwned::to_owned)
        .collect();
    let pending = std::mem::take(&mut live.pending_injections);
    let updates = std::mem::take(&mut live.board_updates);
    let mut session = live.clone();
    live.board_updates = updates;
    session.pending_injections = pending;
    drop(sessions);

    // 事件流：stream_id = group 会话 id
    let hub2 = hub.clone();
    let id_for_task = id.clone();
    tokio::spawn(async move {
        let id = id_for_task;
        hub2.emit(
            &id,
            EventKind::Notice {
                text: format!("群组讨论：{text}"),
            },
        )
        .await;

        // Collect member notes in execution order. Board writes are emitted
        // immediately by the Rust collaboration runtime, not via this local
        // state-machine snapshot.
        let collected = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = collected.clone();
        let mut on_board = |_board: &worldbase_protocol::types::GroupBoard| {};
        let mut on_message_cb = |member: &GroupMember, content: String, round: u32| {
            sink.lock().unwrap().push((
                member.name.clone(),
                member.agent_id.clone(),
                content,
                round,
            ));
        };
        let selected_members_for_task = selected_members;
        let context_for_task = run_context;
        let group_abort_for_task = group_abort.clone();
        let result = worldbase_group::GroupEngine::run_round_with_executor_batched_and_hook(
            &mut session,
            &text,
            round,
            (!selected_members_for_task.is_empty()).then_some(selected_members_for_task.as_slice()),
            max_parallel_workers,
            room_delivery,
            |member, prompt| {
                let hub = hub2.clone();
                let hub_for_finish = hub2.clone();
                let group_id = id.clone();
                let context = context_for_task.clone();
                let capabilities = capabilities.clone();
                let group_abort = group_abort_for_task.clone();
                let assignment = group_member_id(&member)
                    .and_then(|id| member_requests.get(id))
                    .cloned();
                async move {
                    if group_abort.is_cancelled() {
                        anyhow::bail!("native group aborted");
                    }
                    let member_runtime = Arc::new(NativeGroupCollaborationRuntime {
                        hub: hub.clone(),
                        group_id: group_id.clone(),
                        ancestry: vec![member
                            .agent_id
                            .clone()
                            .filter(|agent_id| !agent_id.trim().is_empty())
                            .unwrap_or_else(|| member.name.clone())],
                        member: member.clone(),
                        round,
                        context: context.clone(),
                        capabilities: capabilities.clone(),
                        interactive,
                        group_abort: group_abort.clone(),
                        depth: 0,
                    })
                        as Arc<dyn worldbase_tools::GroupCollaborationRuntime>;
                    let mut prompt = prompt;
                    if is_room || member.local_runtime {
                        let history = read_native_group_messages(&hub, &group_id, i64::MAX, 8)?;
                        prompt.push_str(&format!("\n\n## Shared room messages\n{history}"));
                    }
                    if let Some(assignment) = assignment {
                        prompt.push_str(&format!(
                            "\n\n## Your current handoff assignment\n{assignment}"
                        ));
                    }
                    let result = run_native_group_member(
                        hub,
                        &group_id,
                        member.clone(),
                        prompt,
                        context,
                        capabilities,
                        interactive,
                        group_abort,
                        Some(member_runtime),
                    )
                    .await;
                    mark_native_group_member_finished(&hub_for_finish, &group_id, &member);
                    if let Err(error) = &result {
                        hub_for_finish
                            .emit(
                                &group_id,
                                EventKind::GroupMemberFailed {
                                    agent_id: group_member_id(&member)
                                        .unwrap_or(&member.name)
                                        .to_string(),
                                    message: error.to_string(),
                                },
                            )
                            .await;
                    }
                    result
                }
            },
            |local, _member| {
                if let Some(live) = hub2.group_sessions.lock().unwrap().get_mut(&id) {
                    local.board = live.board.clone();
                    local
                        .pending_injections
                        .append(&mut live.pending_injections);
                }
            },
            false,
            &mut on_message_cb,
            &mut on_board,
        )
        .await;
        match result {
            Ok(_count) => {
                let final_board = finalize_native_group_session(&hub2, &id, session);
                let drained: Vec<_> = collected.lock().unwrap().drain(..).collect();
                for (member, agent_id, content, round) in drained {
                    if let Err(error) = persist_group_member_message(&hub2, &id, &member, &content)
                    {
                        hub2.emit(
                            &id,
                            EventKind::Notice {
                                text: format!("Persist group message failed: {error}"),
                            },
                        )
                        .await;
                    }
                    hub2.emit(
                        &id,
                        EventKind::GroupMessage {
                            member,
                            agent_id,
                            round,
                            content,
                        },
                    )
                    .await;
                }
                hub2.emit(
                    &id,
                    EventKind::BoardUpdate {
                        board: final_board,
                        update: None,
                    },
                )
                .await;
                hub2.runs.lock().unwrap().remove(&id);
                hub2.emit(
                    &id,
                    EventKind::Done {
                        stop_reason: "group_complete".into(),
                    },
                )
                .await;
            }
            Err(e) => {
                finalize_native_group_session(&hub2, &id, session);
                hub2.emit(
                    &id,
                    EventKind::Notice {
                        text: format!("Native group failed: {e}"),
                    },
                )
                .await;
                hub2.emit(
                    &id,
                    EventKind::Error {
                        message: format!("Native group failed: {e}"),
                    },
                )
                .await;
                hub2.runs.lock().unwrap().remove(&id);
                hub2.emit(
                    &id,
                    EventKind::Done {
                        stop_reason: "group_error".into(),
                    },
                )
                .await;
            }
        }
    });
    Ok(json!({ "streamId": id, "round": round }))
}

fn group_blackboard_add(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let note = required_string_param(&params, &["note"], "note")?;
    let mut sessions = hub.group_sessions.lock().unwrap();
    let session = sessions
        .get_mut(id)
        .ok_or_else(|| ErrorObject::invalid_params("group session not found"))?;
    session.board.evidence_refs.push(note.to_string());
    Ok(json!({ "board": session.board }))
}

// ---------- mcp ----------

fn non_empty_string_alias<'a>(
    params: &'a Value,
    aliases: &[&str],
) -> Result<Option<&'a str>, ErrorObject> {
    for key in aliases {
        let Some(value) = params.get(*key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        let value = value
            .as_str()
            .ok_or_else(|| params_err(format!("{key} must be a string")))?
            .trim();
        if !value.is_empty() {
            return Ok(Some(value));
        }
    }
    Ok(None)
}

async fn mcp_call(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    // Keep the protocol tolerant of the same camelCase/snake_case spellings
    // accepted by direct `tool.call` requests. Electron's generic MCP tool
    // uses `server`/`tool`/`arguments`, while older mobile callers used the
    // durable `server_id` and `args` names.
    let server = non_empty_string_alias(&params, &["server", "serverId", "server_id"])?
        .ok_or_else(|| params_err("missing server"))?;
    let tool = non_empty_string_alias(&params, &["tool", "toolName", "tool_name", "name"])?
        .ok_or_else(|| params_err("missing tool"))?;
    let args = ["args", "arguments", "input", "parameters"]
        .into_iter()
        .find_map(|key| params.get(key).filter(|value| !value.is_null()))
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !args.is_object() {
        return Err(params_err("MCP arguments must be an object"));
    }
    let pending = hub
        .mcp
        .prepare_call(server, tool, args, ctx.desktop_allowed())
        .await
        .map_err(internal)?;
    if !crate::permissions::check_with_risk(
        hub,
        "mcp-call",
        "ask",
        "mcp_call",
        &pending.permission_args(),
        None,
        ctx.effective_interactive(),
        false,
        None,
        Some(worldbase_protocol::types::CapabilityRisk::ExternalEffect),
    )
    .await
    {
        return Err(ErrorObject::new(
            worldbase_protocol::rpc::SERVER_ERROR,
            "permission denied: mcp_call",
        ));
    }
    hub.mcp.run_approved_call(pending).await.map_err(internal)
}

async fn mcp_reload(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    params: Value,
) -> Result<Value, ErrorObject> {
    let raw_servers = match params.get("servers") {
        None => json!([]),
        Some(value) if value.is_null() => {
            return Err(params_err("servers must be an array"));
        }
        Some(value) if !value.is_array() => {
            return Err(params_err("servers must be an array"));
        }
        Some(value) => value.clone(),
    };
    let mut configs: Vec<worldbase_mcp_client::McpServerConfig> =
        serde_json::from_value(raw_servers).map_err(|e| params_err(e.to_string()))?;
    let is_mobile = !ctx.desktop_allowed();
    let mut ignored_unsupported = Vec::new();
    if is_mobile {
        configs.retain(|config| {
            let supported = matches!(
                config.transport.as_str(),
                "http" | "streamable-http" | "sse"
            );
            if !supported {
                ignored_unsupported.push(config.name.clone());
            }
            supported
        });
    }
    // Persist the authoritative catalog into the KV store so native tools
    // (install_mcp_server's dedup base list) see the same servers the
    // Electron settings page configured — mcp.reload is the single feed.
    if !is_mobile {
        let _ = hub.store.set_setting("mcpServers", &json!(configs));
    }
    hub.mcp.configure(configs).await;
    let servers = hub.mcp.server_names().await;
    if is_mobile {
        Ok(json!({
            "servers": servers,
            "ignoredUnsupportedServers": ignored_unsupported
        }))
    } else {
        Ok(json!({ "servers": servers }))
    }
}

async fn mcp_lookup_skill(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let server = required_string_param(&params, &["serverId"], "serverId")?;
    let uri = required_string_param(&params, &["uri"], "uri")?;
    hub.mcp.get_skill(server, uri).await.map_err(internal)?;
    let snapshot = hub
        .mcp
        .state_snapshot()
        .await
        .servers
        .into_iter()
        .find(|s| s.id == server)
        .ok_or_else(|| params_err("MCP server is no longer configured"))?;
    serde_json::to_value(snapshot).map_err(internal)
}

async fn mcp_read_skill_file(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let (server, uri) = worldbase_mcp_client::parse_skill_id(id)
        .ok_or_else(|| params_err("invalid MCP skill ID"))?;
    let path = required_string_param(&params, &["relativePath"], "relativePath")?;
    let text = hub
        .mcp
        .read_skill_file(&server, &uri, path)
        .await
        .map_err(internal)?;
    if text.len() > 1024 * 1024 || text.contains('\0') {
        return Err(params_err("Preview supports text up to 1 MiB"));
    }
    Ok(json!({ "text": text }))
}

async fn mcp_refresh(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let server_id = non_empty_string_alias(&params, &["serverId", "server_id"])?;

    if let Some(server_id) = server_id {
        let snapshot = hub.mcp.refresh_server(server_id).await.map_err(internal)?;
        return serde_json::to_value(snapshot).map_err(internal);
    }

    Ok(serde_json::to_value(hub.mcp.refresh_enabled().await).unwrap())
}

async fn mcp_disconnect(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let server_id = non_empty_string_alias(&params, &["serverId", "server_id"])?
        .ok_or_else(|| params_err("missing serverId"))?;
    let snapshot = hub
        .mcp
        .disconnect_server(server_id)
        .await
        .map_err(internal)?;
    serde_json::to_value(snapshot).map_err(internal)
}

// ---------- docs ----------

fn resolve_document_import_path(hub: &Arc<Hub>, raw_path: &str) -> Result<PathBuf, ErrorObject> {
    let raw_path = raw_path.trim();
    if raw_path.is_empty() {
        return Err(params_err("path must not be empty"));
    }
    let candidate = Path::new(raw_path);
    let is_relative = !candidate.is_absolute();
    let path = if is_relative {
        hub.workspace.join(candidate)
    } else {
        // Electron's native file picker can select a document outside the
        // current workspace. Preserve that behavior for explicit absolute
        // paths; only relative imports are workspace-scoped.
        candidate.to_path_buf()
    };
    let resolved = path
        .canonicalize()
        .map_err(|error| params_err(format!("document path is not readable: {error}")))?;
    if is_relative {
        let root = hub
            .workspace
            .canonicalize()
            .unwrap_or_else(|_| hub.workspace.clone());
        if !resolved.starts_with(&root) {
            return Err(params_err("document path escapes workspace"));
        }
    }
    let metadata = std::fs::metadata(&resolved)
        .map_err(|error| params_err(format!("document path is not readable: {error}")))?;
    if !metadata.is_file() {
        return Err(params_err(format!(
            "document path is not a file: {}",
            resolved.display()
        )));
    }
    if metadata.len() > worldbase_tools::document_artifacts::MAX_DOCUMENT_BYTES {
        return Err(params_err(format!(
            "document is too large (maximum {} bytes)",
            worldbase_tools::document_artifacts::MAX_DOCUMENT_BYTES
        )));
    }
    Ok(resolved)
}

fn resolve_document_write_path(hub: &Arc<Hub>, raw_path: &str) -> Result<PathBuf, ErrorObject> {
    let raw_path = raw_path.trim();
    if raw_path.is_empty() {
        return Err(params_err("path must not be empty"));
    }
    let candidate = Path::new(raw_path);
    let path = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        hub.workspace.join(candidate)
    };
    let root = hub
        .workspace
        .canonicalize()
        .unwrap_or_else(|_| hub.workspace.clone());
    // Resolve the nearest existing ancestor so lexical `..` and symlinked
    // parents cannot escape the managed workspace before a write creates the
    // final file.
    let mut existing = path.clone();
    let mut missing = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|name| name.to_os_string()) else {
            return Err(params_err("invalid document path"));
        };
        missing.push(name);
        let Some(parent) = existing.parent() else {
            return Err(params_err("invalid document path"));
        };
        existing = parent.to_path_buf();
    }
    let mut resolved = existing
        .canonicalize()
        .map_err(|error| params_err(format!("invalid document path: {error}")))?;
    for component in missing.iter().rev() {
        resolved.push(component);
    }
    if !resolved.starts_with(&root) {
        return Err(params_err("document path escapes workspace"));
    }
    Ok(resolved)
}

fn document_id_param(params: &Value) -> Result<&str, ErrorObject> {
    let id = required_string_param(params, &["artifactId", "artifact_id", "id"], "artifactId")?;
    if !worldbase_tools::document_artifacts::valid_artifact_id(id) {
        return Err(params_err("artifactId has invalid format"));
    }
    Ok(id)
}

fn doc_parse(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let path = required_string_param(&params, &["path", "filePath", "file_path"], "path")?;
    let full = resolve_document_import_path(hub, path)?;
    if !worldbase_docs::is_supported_path(&full) {
        return Err(params_err(format!(
            "unsupported document extension: {}",
            full.extension()
                .and_then(|value| value.to_str())
                .unwrap_or("unknown")
        )));
    }
    let mut parsed = worldbase_docs::parse_file(&full).map_err(internal)?;
    let artifact =
        worldbase_tools::document_artifacts::import_parsed_document(&hub.workspace, &full, &parsed)
            .map_err(internal)?;
    if let Some(result) = parsed.as_object_mut() {
        result.insert("artifactId".into(), json!(artifact.id));
        result.insert("artifact_id".into(), json!(artifact.id));
    }
    Ok(parsed)
}

fn doc_import(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let path = required_string_param(&params, &["path", "filePath", "file_path"], "path")?;
    let full = resolve_document_import_path(hub, path)?;
    if !worldbase_docs::is_supported_path(&full) {
        return Err(params_err(format!(
            "unsupported document extension: {}",
            full.extension()
                .and_then(|value| value.to_str())
                .unwrap_or("unknown")
        )));
    }
    let parsed = worldbase_docs::parse_file(&full).map_err(internal)?;
    let artifact =
        worldbase_tools::document_artifacts::import_parsed_document(&hub.workspace, &full, &parsed)
            .map_err(internal)?;
    Ok(json!({
        "artifact": worldbase_tools::document_artifacts::artifact_public_value(
            &hub.workspace,
            &artifact,
        )
    }))
}

fn doc_list(hub: &Arc<Hub>, _params: Value) -> Result<Value, ErrorObject> {
    worldbase_tools::document_artifacts::list_documents_result(&hub.workspace).map_err(internal)
}

fn doc_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    let artifact =
        worldbase_tools::document_artifacts::get_document(&hub.workspace, id).map_err(internal)?;
    Ok(artifact
        .as_ref()
        .map(|artifact| {
            worldbase_tools::document_artifacts::artifact_public_value(&hub.workspace, artifact)
        })
        .unwrap_or(Value::Null))
}

async fn doc_preview_ensure(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    let Some(current) =
        worldbase_tools::document_artifacts::get_document(&hub.workspace, id).map_err(internal)?
    else {
        return Ok(Value::Null);
    };

    // Match Electron's document preview service: once a non-structured render
    // is ready (DOCX/Excel/PPT HTML or the original PDF), return the persisted
    // artifact directly instead of asking the host to regenerate a preview on
    // every workbench refresh. Legacy `structured` records never short-circuit
    // so they get upgraded to a host HTML preview on the next ensure.
    let host_previewable = matches!(
        current.file_type.to_ascii_lowercase().as_str(),
        "docx" | "doc" | "xlsx" | "xls" | "pptx" | "ppt"
    );
    let render_kind = current
        .render
        .as_ref()
        .and_then(|render| render.get("kind"))
        .and_then(Value::as_str);
    let render_ready = current
        .render
        .as_ref()
        .and_then(|render| render.get("status"))
        .and_then(Value::as_str)
        == Some("ready");
    if host_previewable && render_ready && render_kind != Some("structured") {
        // A legacy artifact can say `ready` while its cache file has been
        // removed (manual cleanup, workspace copy, or an interrupted write).
        // Only short-circuit when the durable bytes are actually readable;
        // otherwise fall through and ask the host to regenerate them.
        if worldbase_tools::document_artifacts::read_render_asset(&hub.workspace, id)
            .map_err(internal)?
            .is_some()
        {
            return Ok(worldbase_tools::document_artifacts::artifact_public_value(
                &hub.workspace,
                &current,
            ));
        }
    }

    let artifact = if host_previewable {
        let requested_stream_id = params
            .get("streamId")
            .or_else(|| params.get("stream_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        let ephemeral_stream = requested_stream_id.is_none();
        let stream_id = requested_stream_id
            .unwrap_or_else(|| format!("document.preview.ensure:{}", uuid::Uuid::new_v4()));
        let host_result = hub
            .host_request(
                &stream_id,
                "document.preview.ensure",
                json!({
                    "artifactId": current.id,
                    "filePath": current.file_path,
                    "fileType": current.file_type,
                }),
                std::time::Duration::from_secs(30),
            )
            .await;
        if ephemeral_stream {
            hub.remove_stream(&stream_id);
        }

        match host_result {
            Ok(value) => {
                let render = value.get("render").cloned().unwrap_or(Value::Null);
                let bytes = value
                    .get("bytes")
                    .or_else(|| value.get("data"))
                    .and_then(host_preview_bytes);
                if let (Some(render), Some(bytes)) = (render.as_object(), bytes) {
                    worldbase_tools::document_artifacts::persist_host_render_preview(
                        &hub.workspace,
                        id,
                        Value::Object(render.clone()),
                        &bytes,
                    )
                    .map_err(internal)?
                } else {
                    worldbase_tools::document_artifacts::ensure_render_preview(&hub.workspace, id)
                        .map_err(internal)?
                }
            }
            Err(_) => {
                worldbase_tools::document_artifacts::ensure_render_preview(&hub.workspace, id)
                    .map_err(internal)?
            }
        }
    } else {
        worldbase_tools::document_artifacts::ensure_render_preview(&hub.workspace, id)
            .map_err(internal)?
    };
    Ok(artifact
        .as_ref()
        .map(|artifact| {
            worldbase_tools::document_artifacts::artifact_public_value(&hub.workspace, artifact)
        })
        .unwrap_or(Value::Null))
}

fn host_preview_bytes(value: &Value) -> Option<Vec<u8>> {
    if let Some(bytes) = value.as_array() {
        return bytes
            .iter()
            .map(|byte| byte.as_u64().and_then(|value| u8::try_from(value).ok()))
            .collect();
    }
    value.as_str().and_then(|encoded| {
        base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .ok()
    })
}

fn doc_preview_read(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    let asset = worldbase_tools::document_artifacts::read_render_asset(&hub.workspace, id)
        .map_err(internal)?;
    Ok(asset.unwrap_or(Value::Null))
}

async fn doc_open_original(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    let Some(artifact) =
        worldbase_tools::document_artifacts::get_document(&hub.workspace, id).map_err(internal)?
    else {
        return Ok(json!({
            "success": false,
            "supported": false,
            "error": format!("文档不存在: {id}"),
        }));
    };

    // This is a direct RPC rather than a chat tool call, so there is no
    // already-mapped session stream on the Electron client. Use a unique
    // stream by default; the client handles this host request globally while
    // Flutter receives it through the normal event bridge. Callers that do
    // have a stream may provide it for observability and event correlation.
    let requested_stream_id = params
        .get("streamId")
        .or_else(|| params.get("stream_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let ephemeral_stream = requested_stream_id.is_none();
    let stream_id = requested_stream_id
        .unwrap_or_else(|| format!("document.openOriginal:{}", uuid::Uuid::new_v4()));
    let payload = json!({
        "artifactId": artifact.id,
        "filePath": artifact.file_path,
    });

    let result = hub
        .host_request(
            &stream_id,
            "document.openOriginal",
            payload,
            std::time::Duration::from_secs(5),
        )
        .await;
    if ephemeral_stream {
        hub.remove_stream(&stream_id);
    }

    match result {
        Ok(value) if value.is_object() => Ok(value),
        Ok(value) => Ok(json!({
            "success": value.as_bool().unwrap_or(false),
            "supported": true,
        })),
        Err(error) => Ok(json!({
            "success": false,
            // A Rust-only/CLI transport has no shell host to open the file.
            // Keep this distinct from Electron's supported-but-failed
            // `shell.openPath` response so Flutter and other non-desktop
            // clients can disable the action instead of retrying it.
            "supported": false,
            "error": error.to_string(),
        })),
    }
}

fn doc_remove(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    worldbase_tools::document_artifacts::remove_document(&hub.workspace, id)
        .map(Value::Bool)
        .map_err(internal)
}

fn doc_edit_source(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    worldbase_tools::document_artifacts::edit_source_state(&hub.workspace, id).map_err(internal)
}

fn doc_draft_stage_edits(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let file_path = required_string_param(&params, &["filePath"], "filePath")?;
    let source = resolve_document_import_path(hub, file_path)?;
    let sha = required_string_param(&params, &["sourceSha256"], "sourceSha256")?;
    let ops = worldbase_tools::document::office_ops_from_input(&params).map_err(internal)?;
    worldbase_tools::document_artifacts::stage_office_edits_checked(
        &hub.workspace,
        &source.to_string_lossy(),
        sha,
        ops,
        optional_string_value(&params, &["previousDraftPath"])?,
    )
    .map_err(internal)
}

fn doc_draft_apply(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    let expected_sha =
        optional_string_param_strict(&params, &["sourceSha256", "source_sha256"], "sourceSha256")?;
    worldbase_tools::document_artifacts::apply_document_draft_checked(
        &hub.workspace,
        id,
        expected_sha.as_deref(),
        params.get("draftPath").and_then(Value::as_str),
    )
    .map_err(internal)
}

fn doc_draft_save_as(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    let target = required_string_param(&params, &["targetPath", "target_path"], "targetPath")?;
    let target_path = Path::new(target);
    let resolved = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        hub.workspace.join(target_path)
    };
    worldbase_tools::document_artifacts::save_document_draft_as_checked(
        &hub.workspace,
        id,
        &resolved,
        params.get("draftPath").and_then(Value::as_str),
        params
            .get("noClobber")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    )
    .map_err(internal)
}

fn doc_draft_discard(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = document_id_param(&params)?;
    worldbase_tools::document_artifacts::discard_document_draft_checked(
        &hub.workspace,
        id,
        params.get("draftPath").and_then(Value::as_str),
    )
    .map_err(internal)
}

fn doc_draft_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let file_path = required_string_param(&params, &["filePath", "file_path"], "filePath")?;
    // Desktop-host-only helper: returns absolute paths so Electron can import
    // the draft file for preview. Mobile clients have no use for drafts.
    worldbase_tools::document_artifacts::get_document_draft(&hub.workspace, file_path)
        .map_err(internal)
}

fn doc_selection_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let artifact_id =
        optional_string_param_strict(&params, &["artifactId", "artifact_id"], "artifactId")?
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
    let selections = match artifact_id {
        Some(artifact_id) => worldbase_tools::document_artifacts::get_selections_for_artifact(
            &hub.workspace,
            &artifact_id,
        ),
        None => worldbase_tools::document_artifacts::list_selections(&hub.workspace),
    }
    .map_err(internal)?;
    serde_json::to_value(selections).map_err(internal)
}

fn doc_selection_create(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let artifact_id = required_string_param(&params, &["artifactId", "artifact_id"], "artifactId")?;
    let node_ids = string_array_param(&params, &["nodeIds", "node_ids"], "nodeIds")?;
    let label = optional_string_param_strict(&params, &["label"], "label")?;
    let color = optional_string_param_strict(&params, &["color"], "color")?;
    let excerpt = optional_string_param_strict(&params, &["excerpt"], "excerpt")?;
    let selection = worldbase_tools::document_artifacts::create_selection(
        &hub.workspace,
        artifact_id,
        &node_ids,
        label.as_deref(),
        color.as_deref(),
        excerpt.as_deref(),
    )
    .map_err(|error| params_err(error.to_string()))?;
    serde_json::to_value(selection).map_err(internal)
}

fn doc_selection_update(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id", "regionId", "region_id"], "id")?;
    let label = required_string_param(&params, &["label"], "label")?;
    let selection =
        worldbase_tools::document_artifacts::update_selection_label(&hub.workspace, id, label)
            .map_err(internal)?;
    serde_json::to_value(selection).map_err(internal)
}

fn doc_selection_remove(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id", "regionId", "region_id"], "id")?;
    let removed = worldbase_tools::document_artifacts::remove_selection(&hub.workspace, id)
        .map_err(internal)?;
    Ok(json!(removed))
}

fn doc_selection_prompt(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let region_ids = match ["regionIds", "region_ids"]
        .into_iter()
        .find_map(|key| params.get(key).map(|value| (key, value)))
    {
        None => None,
        Some((_, value)) if value.is_null() => None,
        Some(_) => Some(string_array_param(
            &params,
            &["regionIds", "region_ids"],
            "regionIds",
        )?),
    };
    worldbase_tools::document_artifacts::build_selections_prompt(
        &hub.workspace,
        region_ids.as_deref(),
    )
    .map(Value::String)
    .map_err(internal)
}

fn doc_write(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let path = required_string_param(&params, &["path"], "path")?;
    let kind = required_string_param(&params, &["kind"], "kind")?;
    let full = resolve_document_write_path(hub, path)?;
    worldbase_tools::document_artifacts::ensure_document_write_allowed(&hub.workspace, &full)
        .map_err(|error| params_err(error.to_string()))?;
    worldbase_tools::document::check_document_extension(&full, kind)
        .map_err(|error| params_err(error.to_string()))?;
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent).map_err(internal)?;
    }
    match kind {
        "markdown" | "text" | "json" => {
            let content = required_string_param(&params, &["content"], "content")?;
            worldbase_docs::edit::write_text(&full, content).map_err(internal)?;
        }
        "csv" => {
            let header = doc_string_array(&params, "header")?;
            let rows = doc_rows(&params, "rows")?;
            worldbase_docs::edit::write_csv(&full, &header, &rows).map_err(internal)?;
        }
        "docx" | "xlsx" | "pptx" => {
            worldbase_tools::document::create_office_document(&full, kind, &params).map_err(
                |error| {
                    if error.downcast_ref::<std::io::Error>().is_some() {
                        internal(error)
                    } else {
                        params_err(error.to_string())
                    }
                },
            )?;
            return Ok(
                json!({ "path": path, "kind": kind, "written": true, "readback_checked": true }),
            );
        }
        other => return Err(params_err(format!("unsupported kind: {other}"))),
    }
    Ok(json!({ "path": path, "kind": kind, "written": true }))
}

fn cell(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn doc_string_array(params: &Value, key: &str) -> Result<Vec<String>, ErrorObject> {
    let Some(value) = params.get(key) else {
        return Ok(Vec::new());
    };
    let values = value
        .as_array()
        .ok_or_else(|| params_err(format!("{key} must be an array of strings")))?;
    values
        .iter()
        .enumerate()
        .map(|(index, value)| {
            value
                .as_str()
                .map(ToOwned::to_owned)
                .ok_or_else(|| params_err(format!("{key}[{index}] must be a string")))
        })
        .collect()
}

fn doc_rows(params: &Value, key: &str) -> Result<Vec<Vec<String>>, ErrorObject> {
    let Some(value) = params.get(key) else {
        return Ok(Vec::new());
    };
    let rows = value
        .as_array()
        .ok_or_else(|| params_err(format!("{key} must be a two-dimensional array")))?;
    rows.iter()
        .enumerate()
        .map(|(row_index, row)| {
            let cells = row
                .as_array()
                .ok_or_else(|| params_err(format!("{key}[{row_index}] must be an array")))?;
            Ok(cells.iter().map(cell).collect())
        })
        .collect()
}

// ---------- providers（供应商管理，对齐桌面 settings:providers）----------

async fn provider_fetch_models(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let base_url = required_string_param(&params, &["baseUrl", "base_url"], "baseUrl")?;
    let api_key = optional_string_value(&params, &["apiKey", "api_key"])?.unwrap_or_default();
    let api_protocol =
        optional_string_value(&params, &["apiProtocol", "api_protocol"])?.unwrap_or_default();
    let catalog_access_key_id =
        optional_string_value(&params, &["catalogAccessKeyId", "catalog_access_key_id"])?;
    let catalog_secret_access_key = optional_string_value(
        &params,
        &["catalogSecretAccessKey", "catalog_secret_access_key"],
    )?;
    let catalog_edition = optional_string_value(&params, &["catalogEdition", "catalog_edition"])?
        .unwrap_or("personal");
    // `plugin:<id>` protocols resolve the catalog through the plugin's
    // `models_list` / `models_parse` hooks; built-in protocols ignore it.
    let plugin = match worldbase_plugins::plugin_id_from_protocol(api_protocol) {
        Some(plugin_id) => Some(hub.plugins.models_plugin(plugin_id).map_err(plugin_err)?),
        None => None,
    };
    let catalog = worldbase_providers::fetch_remote_catalog_with_config(
        base_url,
        api_key,
        api_protocol,
        catalog_access_key_id,
        catalog_secret_access_key,
        catalog_edition,
        plugin.as_ref(),
    )
    .await
    .map_err(internal)?;
    let models = worldbase_providers::parse_remote_models(&catalog);
    Ok(json!({ "models": models, "catalog": catalog }))
}

/// 自动探测：以最简消息 "hi" 逐个尝试 Responses → Chat → Anthropic，首个
/// 成功协议作为结果；之后按 id 顺序探测已启用的供应商插件协议
/// （`plugin:<id>`）。全部失败时返回逐项错误供设置页展示。
async fn provider_detect_protocol(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let base_url = required_string_param(&params, &["baseUrl", "base_url"], "baseUrl")?;
    let api_key = required_string_param(&params, &["apiKey", "api_key"], "apiKey")?;
    let model = required_string_param(&params, &["model", "modelId", "model_id"], "model")?;
    let plugins = hub.plugins.provider_plugins_for_detection();
    let result =
        worldbase_providers::detect_protocol_with_plugins(base_url, api_key, model, &plugins).await;
    let protocol = result
        .detected
        .map(|protocol| protocol.as_str().to_string())
        .or_else(|| result.detected_plugin.map(|id| format!("plugin:{id}")));
    Ok(json!({
        "protocol": protocol,
        "probes": result
            .probes
            .iter()
            .map(|probe| {
                json!({
                    "protocol": probe.protocol,
                    "ok": probe.error.is_none(),
                    "error": probe.error,
                })
            })
            .collect::<Vec<_>>(),
    }))
}

fn provider_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let entry: ProviderEntry =
        serde_json::from_value(params.get("provider").cloned().unwrap_or(Value::Null))
            .map_err(|e| params_err(e.to_string()))?;
    let mut cfg = hub.providers_config();
    if let Some(existing) = cfg.providers.iter_mut().find(|p| p.id == entry.id) {
        *existing = entry.clone();
    } else {
        cfg.providers.push(entry.clone());
    }
    // 首个供应商自动激活
    if cfg.active_provider_id.is_none() {
        cfg.active_provider_id = Some(entry.id.clone());
    }
    hub.store
        .set_setting("providers", &serde_json::to_value(&cfg).unwrap())
        .map_err(internal)?;
    Ok(json!({ "providers": cfg }))
}

fn provider_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let mut cfg = hub.providers_config();
    cfg.providers.retain(|p| p.id != id);
    if cfg.active_provider_id.as_deref() == Some(id) {
        cfg.active_provider_id = cfg.providers.first().map(|p| p.id.clone());
    }
    hub.store
        .set_setting("providers", &serde_json::to_value(&cfg).unwrap())
        .map_err(internal)?;
    Ok(json!({ "providers": cfg }))
}

fn provider_set_active(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let mut cfg = hub.providers_config();
    if !cfg.providers.iter().any(|p| p.id == id) {
        return Err(ErrorObject::invalid_params(format!(
            "provider not found: {id}"
        )));
    }
    cfg.active_provider_id = Some(id.to_string());
    hub.store
        .set_setting("providers", &serde_json::to_value(&cfg).unwrap())
        .map_err(internal)?;
    Ok(json!({ "providers": cfg }))
}

// ---------- plugins（内嵌 Lua 插件）----------

fn plugin_err(error: worldbase_plugins::PluginError) -> ErrorObject {
    // Keep the stable machine-readable code string in the message so hosts and
    // tests can match e.g. `invalid_manifest`, `lua_syntax`, `plugin_timeout`.
    params_err(format!("{}: {}", error.code_str(), error.message))
}

fn plugin_manifest_param(params: &Value) -> Result<Value, ErrorObject> {
    match params.get("manifest") {
        Some(value @ Value::Object(_)) => Ok(value.clone()),
        Some(Value::Null) | None => Err(params_err("missing manifest")),
        Some(_) => Err(params_err("manifest must be an object")),
    }
}

fn plugin_files_param(params: &Value) -> Result<BTreeMap<String, String>, ErrorObject> {
    let Some(value) = params.get("files") else {
        return Ok(BTreeMap::new());
    };
    if value.is_null() {
        return Ok(BTreeMap::new());
    }
    let object = value
        .as_object()
        .ok_or_else(|| params_err("files must be an object mapping path to text"))?;
    let mut files = BTreeMap::new();
    for (path, content) in object {
        let text = content
            .as_str()
            .ok_or_else(|| params_err(format!("files[{path}] must be a string")))?;
        files.insert(path.clone(), text.to_string());
    }
    Ok(files)
}

fn plugin_list(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    Ok(json!({ "plugins": hub.plugins.list() }))
}

fn plugin_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let plugin = hub.plugins.get(id).map_err(plugin_err)?;
    Ok(json!({ "plugin": plugin }))
}

fn plugin_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let manifest = plugin_manifest_param(&params)?;
    let files = plugin_files_param(&params)?;
    let source = optional_string_value(&params, &["source"])?;
    if let Some(source) = source {
        if !matches!(source, "ai" | "manual" | "import") {
            return Err(params_err("source must be ai, manual or import"));
        }
    }
    let plugin = hub
        .plugins
        .save(manifest, files, source)
        .map_err(plugin_err)?;
    Ok(json!({ "plugin": plugin }))
}

fn plugin_validate(params: Value) -> Result<Value, ErrorObject> {
    let manifest = plugin_manifest_param(&params)?;
    let files = plugin_files_param(&params)?;
    let validation = worldbase_plugins::PluginRegistry::validate_package(&manifest, &files);
    serde_json::to_value(validation).map_err(internal)
}

fn plugin_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    hub.plugins.delete(id).map_err(plugin_err)?;
    Ok(json!({ "ok": true }))
}

fn plugin_set_enabled(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let enabled = required_bool_param(&params, &["enabled"], "enabled")?;
    let plugin = hub.plugins.set_enabled(id, enabled).map_err(plugin_err)?;
    Ok(json!({ "plugin": plugin }))
}

fn plugin_set_config(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let config = match params.get("config") {
        Some(value @ Value::Object(_)) => value.clone(),
        Some(Value::Null) | None => return Err(params_err("missing config")),
        Some(_) => return Err(params_err("config must be an object")),
    };
    let plugin = hub.plugins.set_config(id, config).map_err(plugin_err)?;
    Ok(json!({ "plugin": plugin }))
}

fn plugin_logs(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let entries = hub.plugins.logs(id).map_err(plugin_err)?;
    Ok(json!({ "entries": entries }))
}

async fn plugin_test(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let mode = optional_string_value(&params, &["mode"])?.unwrap_or("offline");
    match mode {
        "" | "offline" => {
            let result = hub.plugins.test_offline(id).map_err(plugin_err)?;
            serde_json::to_value(result).map_err(internal)
        }
        "live" => {
            let provider_id = optional_string_value(&params, &["providerId", "provider_id"])?;
            let model = optional_string_value(&params, &["model"])?;
            let provider = plugin_live_provider(hub, id, provider_id, model).map_err(params_err)?;
            let result = worldbase_tools::plugin_tools::probe_provider_live(provider).await;
            serde_json::to_value(result).map_err(internal)
        }
        other => Err(params_err(format!(
            "mode must be offline or live, got {other}"
        ))),
    }
}

/// Build the provider used by `plugin.test` in live mode. A caller-specified
/// `providerId` picks the entry; otherwise the first entry saved with
/// `apiProtocol: "plugin:<id>"` is used. The test always runs through the
/// plugin (`plugin:<id>`) even if the entry is still on another protocol.
fn plugin_live_provider(
    hub: &Arc<Hub>,
    plugin_id: &str,
    provider_id: Option<&str>,
    model: Option<&str>,
) -> Result<Arc<dyn worldbase_providers::Provider>, String> {
    let config = hub.providers_config();
    let mut entry = match provider_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(provider_id) => config
            .providers
            .into_iter()
            .find(|entry| entry.id == provider_id)
            .ok_or_else(|| format!("provider not found: {provider_id}"))?,
        None => {
            let protocol = format!("plugin:{plugin_id}");
            config
                .providers
                .into_iter()
                .find(|entry| entry.api_protocol == protocol)
                .ok_or_else(|| format!("no provider configured for plugin {plugin_id}"))?
        }
    };
    entry.api_protocol = format!("plugin:{plugin_id}");
    if let Some(model) = model.map(str::trim).filter(|model| !model.is_empty()) {
        entry.active_model = model.to_string();
    }
    hub.provider_from_entry(&entry)
        .map_err(|error| error.to_string())
}

// ---------- agents ----------

fn agent_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let agent = hub
        .store
        .get_agent(&sanitize_agent_id(id))
        .map_err(internal)?;
    Ok(json!({ "agent": agent }))
}

fn agent_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let value = params
        .get("agent")
        .ok_or_else(|| params_err("missing agent"))?
        .as_object()
        .ok_or_else(|| params_err("agent must be an object"))?;
    let value = Value::Object(value.clone());
    let requested_id = agent_string(&value, "id")?;
    let existing = requested_id
        .as_deref()
        .map(sanitize_agent_id)
        .filter(|id| !id.is_empty())
        .map(|id| hub.store.get_agent(&id).map_err(internal))
        .transpose()?
        .flatten();
    let requested_name = agent_string(&value, "name")?;
    let now = worldbase_protocol::event::now_rfc3339();
    let id = requested_id
        .as_deref()
        .map(sanitize_agent_id)
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| create_agent_id(requested_name.as_deref().unwrap_or("custom")));
    let fallback_name = optional_string_value(&params, &["fallbackName"])?;
    let name = requested_name
        .or_else(|| existing.as_ref().map(|agent| agent.name.clone()))
        .or_else(|| fallback_name.map(ToOwned::to_owned))
        .unwrap_or_else(|| "Untitled agent".into());
    let icon =
        agent_string(&value, "icon")?.or_else(|| existing.as_ref().map(|agent| agent.icon.clone()));
    let description = optional_string_value(&value, &["description"])?
        .map(|description| description.trim().to_string())
        .or_else(|| existing.as_ref().map(|agent| agent.description.clone()))
        .unwrap_or_default();
    let system_prompt = optional_string_value(&value, &["systemPrompt", "system_prompt"])?
        .map(ToOwned::to_owned)
        .or_else(|| existing.as_ref().map(|agent| agent.system_prompt.clone()))
        .unwrap_or_default();
    let provider_id = agent_string_alias(&value, "providerId", "provider_id")?.or_else(|| {
        existing
            .as_ref()
            .and_then(|agent| agent.provider_id.clone())
    });
    let model_id = agent_string_alias(&value, "modelId", "model_id")?
        .or_else(|| existing.as_ref().and_then(|agent| agent.model_id.clone()));
    let temperature = match value.get("temperature") {
        None => existing.as_ref().and_then(|agent| agent.temperature),
        Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_f64()
                .filter(|value| (0.0..=2.0).contains(value))
                .ok_or_else(|| params_err("Agent temperature must be between 0 and 2"))?,
        ),
    };
    let reasoning_strength = agent_string_alias(&value, "reasoningStrength", "reasoning_strength")?
        .filter(|strength| matches!(strength.as_str(), "low" | "medium" | "high" | "max"))
        .or_else(|| {
            existing
                .as_ref()
                .map(|agent| agent.reasoning_strength.clone())
        })
        .unwrap_or_else(|| "medium".into());
    let skill_ids = agent_string_array_alias(&value, "skillIds", "skill_ids")?
        .or_else(|| existing.as_ref().map(|agent| agent.skill_ids.clone()))
        .unwrap_or_default();
    let allowed_tools = agent_string_array_alias(&value, "allowedTools", "allowed_tools")?
        .or_else(|| existing.as_ref().map(|agent| agent.allowed_tools.clone()))
        .unwrap_or_default();
    let denied_tools = agent_string_array_alias(&value, "deniedTools", "denied_tools")?
        .or_else(|| existing.as_ref().map(|agent| agent.denied_tools.clone()))
        .unwrap_or_default();
    let memory_scopes = agent_string_array_alias(&value, "memoryScopes", "memory_scopes")?
        .map(|scopes| {
            scopes
                .into_iter()
                .filter(|scope| {
                    matches!(
                        scope.as_str(),
                        "user" | "agent" | "project" | "group" | "channel"
                    )
                })
                .collect()
        })
        .or_else(|| existing.as_ref().map(|agent| agent.memory_scopes.clone()))
        .unwrap_or_else(|| vec!["user".into(), "agent".into(), "project".into()]);
    let memory_write_policy = merge_agent_memory_write_policy(&value, existing.as_ref())?;
    let auto_reply_policy = merge_agent_auto_reply_policy(&value, existing.as_ref())?;
    let requested_created_at = agent_string_alias(&value, "createdAt", "created_at")?;
    // `updatedAt` is generated by this store, but an explicitly supplied
    // value still belongs to the input contract and must have a valid type.
    let _requested_updated_at = agent_string_alias(&value, "updatedAt", "updated_at")?;
    let created_at = existing
        .as_ref()
        .map(|agent| agent.created_at.clone())
        .or(requested_created_at)
        .unwrap_or_else(|| now.clone());
    let agent = AgentDefinition {
        id,
        name,
        icon: icon.unwrap_or_default(),
        description,
        system_prompt,
        provider_id,
        model_id,
        temperature,
        skill_ids,
        reasoning_strength,
        allowed_tools,
        denied_tools,
        memory_scopes,
        memory_write_policy,
        auto_reply_policy,
        created_at,
        updated_at: now,
    };
    hub.store.upsert_agent(&agent).map_err(internal)?;
    Ok(json!({ "agent": agent }))
}

fn agent_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let id = required_string_param(&params, &["id"], "id")?;
    let sanitized_id = sanitize_agent_id(id);
    if sanitized_id == "agent_default" {
        return Ok(json!({ "deleted": false }));
    }
    let deleted = hub.store.delete_agent(&sanitized_id).map_err(internal)?;
    Ok(json!({ "deleted": deleted }))
}

fn sanitize_agent_id(value: &str) -> String {
    value
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || *character == '_' || *character == '-'
        })
        .collect()
}

fn create_agent_id(name: &str) -> String {
    new_workspace_id("agent", name, "custom")
}

fn agent_string(value: &Value, key: &str) -> Result<Option<String>, ErrorObject> {
    let Some(candidate) = value.get(key) else {
        return Ok(None);
    };
    if candidate.is_null() {
        return Ok(None);
    }
    let text = candidate
        .as_str()
        .ok_or_else(|| params_err(format!("agent.{key} must be a string")))?
        .trim();
    Ok((!text.is_empty()).then(|| text.to_string()))
}

fn agent_string_alias(
    value: &Value,
    camel: &str,
    snake: &str,
) -> Result<Option<String>, ErrorObject> {
    // A non-null canonical spelling wins even when its type is invalid. This
    // prevents a malformed camelCase field from being silently replaced by a
    // legacy snake_case alias.
    if value.get(camel).is_some() {
        return agent_string(value, camel);
    }
    agent_string(value, snake)
}

fn agent_string_array_alias(
    value: &Value,
    camel: &str,
    snake: &str,
) -> Result<Option<Vec<String>>, ErrorObject> {
    let source = if let Some(candidate) = value.get(camel) {
        if candidate.is_null() {
            value.get(snake).filter(|candidate| !candidate.is_null())
        } else {
            Some(candidate)
        }
    } else {
        value.get(snake).filter(|candidate| !candidate.is_null())
    };
    let Some(source) = source else {
        return Ok(None);
    };
    let items = source
        .as_array()
        .ok_or_else(|| params_err(format!("agent.{camel} must be an array of strings")))?;
    let mut seen = std::collections::HashSet::new();
    let mut result = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let item = item
            .as_str()
            .ok_or_else(|| params_err(format!("agent.{camel}[{index}] must be a string")))?;
        let item = item.trim();
        if !item.is_empty() && seen.insert(item.to_string()) {
            result.push(item.to_string());
        }
    }
    Ok(Some(result))
}

fn merge_agent_memory_write_policy(
    value: &Value,
    existing: Option<&AgentDefinition>,
) -> Result<AgentMemoryWritePolicy, ErrorObject> {
    let defaults = AgentMemoryWritePolicy::default();
    let prior = existing
        .map(|agent| agent.memory_write_policy.clone())
        .unwrap_or(defaults.clone());
    let source = agent_policy_object(
        value,
        "memoryWritePolicy",
        "memory_write_policy",
        "memoryWritePolicy",
    )?;
    let bool_field = |key: &str, fallback: bool| -> Result<bool, ErrorObject> {
        match source.and_then(|policy| policy.get(key)) {
            None | Some(Value::Null) => Ok(fallback),
            Some(value) => value.as_bool().ok_or_else(|| {
                params_err(format!("agent.memoryWritePolicy.{key} must be a boolean"))
            }),
        }
    };
    Ok(AgentMemoryWritePolicy {
        allow_user_traits: bool_field("allowUserTraits", prior.allow_user_traits)?,
        allow_agent_skills: bool_field("allowAgentSkills", prior.allow_agent_skills)?,
        allow_steps: bool_field("allowSteps", prior.allow_steps)?,
        allow_knowledge: bool_field("allowKnowledge", prior.allow_knowledge)?,
    })
}

fn merge_agent_auto_reply_policy(
    value: &Value,
    existing: Option<&AgentDefinition>,
) -> Result<AgentAutoReplyPolicy, ErrorObject> {
    let prior = existing
        .map(|agent| agent.auto_reply_policy.clone())
        .unwrap_or_default();
    let source = agent_policy_object(
        value,
        "autoReplyPolicy",
        "auto_reply_policy",
        "autoReplyPolicy",
    )?;
    let bool_field = |key: &str, fallback: bool| -> Result<bool, ErrorObject> {
        match source.and_then(|policy| policy.get(key)) {
            None | Some(Value::Null) => Ok(fallback),
            Some(value) => value.as_bool().ok_or_else(|| {
                params_err(format!("agent.autoReplyPolicy.{key} must be a boolean"))
            }),
        }
    };
    Ok(AgentAutoReplyPolicy {
        enabled: bool_field("enabled", prior.enabled)?,
        require_mention: bool_field("requireMention", prior.require_mention)?,
    })
}

fn agent_policy_object<'a>(
    value: &'a Value,
    camel: &str,
    snake: &str,
    label: &str,
) -> Result<Option<&'a serde_json::Map<String, Value>>, ErrorObject> {
    let source = if let Some(candidate) = value.get(camel) {
        if candidate.is_null() {
            value.get(snake).filter(|candidate| !candidate.is_null())
        } else {
            Some(candidate)
        }
    } else {
        value.get(snake).filter(|candidate| !candidate.is_null())
    };
    let Some(source) = source else {
        return Ok(None);
    };
    source
        .as_object()
        .ok_or_else(|| params_err(format!("agent.{label} must be an object")))
        .map(Some)
}

// ---------- durable Agent Workspace group catalog ----------

fn group_string(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToOwned::to_owned)
}

fn sanitize_group_id(value: &str) -> String {
    // Keep this byte-for-byte compatible with AgentGroupStore.filePath():
    // IDs are deliberately restricted to the portable ASCII filename subset.
    value
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || *character == '_' || *character == '-'
        })
        .collect()
}

fn stored_group_id(group: &Value) -> Option<String> {
    // Early mobile versions persisted the CJK slug before applying the
    // filename rules that the catalog applies on the next read.
    group_string(group, "id").map(|id| sanitize_group_id(&id))
}

// A slug alone can be empty for non-ASCII names. Two rapid saves can
// share the same millisecond and must never upsert each other's records.
fn new_workspace_id(prefix: &str, name: &str, fallback: &str) -> String {
    let mut slug = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.is_empty() && !slug.ends_with('_') {
            slug.push('_');
        }
        if slug.len() == 36 {
            break;
        }
    }
    let label = if slug.is_empty() {
        fallback
    } else {
        slug.trim_end_matches('_')
    };
    format!("{prefix}_{label}_{}", uuid::Uuid::new_v4().simple())
}

fn create_group_id(name: &str) -> String {
    new_workspace_id("group", name, "team")
}

fn group_number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(|value| {
        value.as_f64().or_else(|| {
            value
                .as_str()
                .and_then(|text| text.trim().parse::<f64>().ok())
        })
    })
}

fn group_source_value<'a>(
    value: &'a Value,
    existing: Option<&'a Value>,
    key: &str,
) -> Option<&'a Value> {
    value
        .get(key)
        .filter(|candidate| !candidate.is_null())
        .or_else(|| existing.and_then(|group| group.get(key)))
}

fn normalize_agent_group(value: &Value, existing: Option<&Value>, fallback_name: &str) -> Value {
    let now = worldbase_protocol::event::now_rfc3339();
    let requested_id = group_string(value, "id");
    let existing_id = existing.and_then(|group| group_string(group, "id"));
    let id = sanitize_group_id(
        requested_id
            .as_deref()
            .or(existing_id.as_deref())
            .unwrap_or_else(|| ""),
    );
    let id = if id.is_empty() {
        create_group_id(
            group_string(value, "name")
                .as_deref()
                .or(existing
                    .and_then(|group| group_string(group, "name"))
                    .as_deref())
                .unwrap_or("group"),
        )
    } else {
        id
    };

    let name = group_string(value, "name")
        .or_else(|| existing.and_then(|group| group_string(group, "name")))
        .unwrap_or_else(|| fallback_name.trim().to_string())
        .trim()
        .to_string();
    let icon = group_string(value, "icon")
        .or_else(|| existing.and_then(|group| group_string(group, "icon")));
    let description = if value.get("description").and_then(Value::as_str).is_some() {
        value["description"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_string()
    } else {
        existing
            .and_then(|group| group.get("description").and_then(Value::as_str))
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let coordinator = if value
        .get("coordinatorAgentId")
        .and_then(Value::as_str)
        .is_some()
        || value
            .get("coordinator_agent_id")
            .and_then(Value::as_str)
            .is_some()
    {
        group_string(value, "coordinatorAgentId")
            .or_else(|| group_string(value, "coordinator_agent_id"))
            .unwrap_or_default()
    } else {
        group_string(value, "coordinatorAgentId")
            .or_else(|| existing.and_then(|group| group_string(group, "coordinatorAgentId")))
            .unwrap_or_default()
    };

    let member_value = group_source_value(value, existing, "memberAgentIds")
        .or_else(|| group_source_value(value, existing, "member_agent_ids"));
    let mut member_seen = std::collections::HashSet::new();
    let member_ids: Vec<String> = member_value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .filter(|text| member_seen.insert((*text).to_string()))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let max_rounds = group_number(value, "maxRounds")
        .or_else(|| group_number(value, "max_rounds"))
        .or_else(|| {
            existing.and_then(|group| {
                group_number(group, "maxRounds").or_else(|| group_number(group, "max_rounds"))
            })
        })
        .filter(|number| number.is_finite() && *number != 0.0)
        .unwrap_or(2.0)
        .clamp(1.0, 5.0)
        .floor() as u32;
    let max_parallel_workers = group_number(value, "maxParallelWorkers")
        .or_else(|| group_number(value, "max_parallel_workers"))
        .or_else(|| {
            existing.and_then(|group| {
                group_number(group, "maxParallelWorkers")
                    .or_else(|| group_number(group, "max_parallel_workers"))
            })
        })
        .filter(|number| number.is_finite() && *number != 0.0)
        .unwrap_or(2.0)
        .clamp(1.0, 5.0)
        .floor() as u32;

    let scope_value = group_source_value(value, existing, "sharedMemoryScopes")
        .or_else(|| group_source_value(value, existing, "shared_memory_scopes"));
    let mut scope_seen = std::collections::HashSet::new();
    let mut scopes: Vec<String> = scope_value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|scope| matches!(*scope, "group" | "project" | "channel"))
                .filter(|scope| scope_seen.insert((*scope).to_string()))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if scope_value.is_none() {
        scopes.push("group".into());
    }

    let visibility =
        if group_string(value, "visibility").as_deref() == Some("expandable_internal_transcript") {
            "expandable_internal_transcript".to_string()
        } else {
            existing
                .and_then(|group| group_string(group, "visibility"))
                .unwrap_or_else(|| "summary_only".into())
        };
    let created_at = group_string(value, "createdAt")
        .or_else(|| group_string(value, "created_at"))
        .or_else(|| {
            existing
                .and_then(|group| group_string(group, "createdAt"))
                .or_else(|| existing.and_then(|group| group_string(group, "created_at")))
        })
        .unwrap_or_else(|| now.clone());

    json!({
        "id": id,
        "name": name,
        "icon": icon,
        "description": description,
        "coordinatorAgentId": coordinator,
        "memberAgentIds": member_ids,
        "localWorkers": group_source_value(value, existing, "localWorkers")
            .cloned()
            .unwrap_or_else(|| json!([])),
        "roomContextId": existing.and_then(|group| group_string(group, "roomContextId")),
        "workspaceRoot": group_source_value(value, existing, "workspaceRoot")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty()),
        "workspaceRootName": group_source_value(value, existing, "workspaceRootName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty()),
        "maxRounds": max_rounds,
        "maxParallelWorkers": max_parallel_workers,
        "sharedMemoryScopes": scopes,
        "visibility": visibility,
        "createdAt": created_at,
        "updatedAt": now
    })
}

pub(crate) fn agent_group_definitions(hub: &Hub) -> Result<Vec<AgentGroupDefinition>, ErrorObject> {
    let mut groups = hub
        .store
        .get_agent_groups_setting()
        .map_err(internal)?
        .into_iter()
        .map(|group| normalize_agent_group(&group, Some(&group), "Untitled group"))
        .filter_map(|group| serde_json::from_value::<AgentGroupDefinition>(group).ok())
        .collect::<Vec<_>>();
    groups.sort_by(|left, right| left.created_at.cmp(&right.created_at));
    Ok(groups)
}

fn agent_group_list(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    let groups = agent_group_definitions(hub)?;
    let rows = groups
        .iter()
        .map(|group| {
            let mut row = json!(group);
            row["nativeRoomId"] = json!(native_room_id(group));
            row
        })
        .collect::<Vec<_>>();
    Ok(json!({ "groups": rows }))
}

fn agent_group_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let requested = required_string_param(&params, &["id"], "id")?;
    let id = sanitize_group_id(requested);
    let group = hub
        .store
        .get_agent_groups_setting()
        .map_err(internal)?
        .into_iter()
        .find(|group| stored_group_id(group).as_deref() == Some(id.as_str()))
        .map(|group| normalize_agent_group(&group, Some(&group), "Untitled group"))
        .and_then(|group| serde_json::from_value::<AgentGroupDefinition>(group).ok());
    Ok(json!({ "group": group }))
}

fn agent_group_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let value = params
        .get("group")
        .filter(|group| group.is_object())
        .ok_or_else(|| params_err("missing group"))?;
    let _group_sessions = hub.group_sessions.lock().unwrap();
    let mut groups = hub.store.get_agent_groups_setting().map_err(internal)?;
    let requested_id = group_string(value, "id").map(|id| sanitize_group_id(&id));
    let existing_index = requested_id.as_deref().and_then(|id| {
        groups
            .iter()
            .position(|group| stored_group_id(group).as_deref() == Some(id))
    });
    let existing = existing_index.and_then(|index| groups.get(index));
    let fallback_name =
        optional_string_value(&params, &["fallbackName"])?.unwrap_or("Untitled group");
    let mut normalized = normalize_agent_group(value, existing, fallback_name);
    normalized["localWorkers"] = existing
        .and_then(|group| group.get("localWorkers"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    if let Some(index) = existing_index {
        groups[index] = normalized.clone();
    } else {
        groups.push(normalized.clone());
    }
    hub.store
        .set_agent_groups_setting(&groups)
        .map_err(internal)?;
    let group = serde_json::from_value::<AgentGroupDefinition>(normalized)
        .map_err(|error| internal(error.to_string()))?;
    Ok(json!({ "group": group }))
}

fn agent_group_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let requested = required_string_param(&params, &["id"], "id")?;
    let id = sanitize_group_id(requested);
    let mut sessions = hub.group_sessions.lock().unwrap();
    let mut groups = hub.store.get_agent_groups_setting().map_err(internal)?;
    let Some(index) = groups
        .iter()
        .position(|group| stored_group_id(group).as_deref() == Some(id.as_str()))
    else {
        return Ok(json!({ "deleted": false }));
    };
    let group = serde_json::from_value(normalize_agent_group(
        &groups[index],
        Some(&groups[index]),
        "Untitled group",
    ))
    .map_err(internal)?;
    purge_room_context(hub, &group, &mut sessions, &params)?;
    groups.remove(index);
    hub.store
        .set_agent_groups_setting(&groups)
        .map_err(internal)?;
    Ok(json!({ "deleted": true }))
}

// ---------- studio（图像生成）----------

fn studio_generate(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    // A TS-selected session can have changed gallery metadata just before the
    // user switches engines. Reconcile before the asynchronous generator
    // writes its own folder mirror, otherwise an older Rust index could
    // overwrite those TS-side edits.
    studio_sync_legacy_mirror(hub)?;
    let mut p: ImageGenerateParams =
        serde_json::from_value(params.clone()).map_err(|e| params_err(e.to_string()))?;
    // A queued edit of an existing library asset only needs its stable ID.
    // Resolve it with the same library lookup as studio.library.read. The
    // original bytes never have to travel to Flutter, disk queue and back.
    if let Some(id) = optional_string_value(&params, &["inputImageId"])? {
        if p.mode != "edit" || p.input_image_b64.is_some() || !p.input_images.is_empty() {
            return Err(params_err(
                "inputImageId requires an edit without other inputs",
            ));
        }
        let image = hub
            .store
            .get_image(id)
            .map_err(internal)?
            .ok_or_else(|| params_err("reference image not found"))?;
        let data = studio_data_url(&image.file)?
            .ok_or_else(|| params_err("reference image file not found"))?;
        p.input_image_b64 = data.split_once(',').map(|(_, encoded)| encoded.to_owned());
    }
    // 显式模型：与供应商解析一致（model 覆盖 active_model）
    if let Some(model) = optional_string_value(&params, &["model"])? {
        p.model = Some(model.to_string());
    }
    let stream_id = crate::studio::StudioService::generate(hub.clone(), p).map_err(internal)?;
    Ok(json!({ "streamId": stream_id }))
}

fn prompt_optimization_text_model(
    entry: &worldbase_protocol::types::ProviderEntry,
    requested_model: Option<&str>,
) -> Option<String> {
    let supports_text = |model: &str| {
        entry
            .models
            .iter()
            .find(|candidate| candidate.id == model)
            .map(|candidate| !candidate.image_generation && !candidate.image_editing)
            .unwrap_or(true)
    };
    if let Some(model) = requested_model
        .map(str::trim)
        .filter(|model| !model.is_empty())
    {
        if supports_text(model) {
            return Some(model.to_string());
        }
    }
    let active = entry.active_model.trim();
    if !active.is_empty() && supports_text(active) {
        return Some(active.to_string());
    }
    entry
        .models
        .iter()
        .find(|model| !model.image_generation && !model.image_editing)
        .map(|model| model.id.clone())
}

fn prompt_optimization_provider(
    hub: &Hub,
    requested_provider: Option<&str>,
    requested_model: Option<&str>,
) -> Result<worldbase_protocol::types::ProviderEntry> {
    let config = hub.runtime_providers_config();
    let candidates: Vec<_> = if let Some(provider_id) = requested_provider
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        vec![config
            .providers
            .iter()
            .find(|provider| provider.id == provider_id)
            .ok_or_else(|| anyhow::anyhow!("provider not found: {provider_id}"))?
            .clone()]
    } else {
        let mut ordered = Vec::new();
        let active_id = config.active_provider_id.as_deref();
        if let Some(active) = config
            .providers
            .iter()
            .find(|provider| Some(provider.id.as_str()) == active_id)
        {
            ordered.push(active.clone());
        }
        ordered.extend(
            config
                .providers
                .iter()
                .filter(|provider| Some(provider.id.as_str()) != active_id)
                .cloned(),
        );
        ordered
    };

    for mut provider in candidates {
        if let Some(model) = prompt_optimization_text_model(&provider, requested_model) {
            provider.active_model = model;
            return Ok(provider);
        }
    }
    anyhow::bail!("no text model available for prompt optimization")
}

async fn studio_prompt_optimize(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let prompt = required_string_param(&params, &["prompt"], "prompt")?.trim();
    if prompt.is_empty() {
        return Err(params_err("prompt must not be empty"));
    }
    let is_negative =
        optional_bool_param(&params, &["isNegative", "is_negative"], false, "isNegative")?;
    let provider_id = optional_string_value(&params, &["providerId", "provider_id"])?;
    let requested_model = optional_string_value(&params, &["model"])?;
    let entry = prompt_optimization_provider(hub, provider_id, requested_model)
        .map_err(|error| params_err(error.to_string()))?;
    let provider = hub.provider_from_entry(&entry).map_err(internal)?;
    let system = if is_negative {
        "你是一个专业的AI绘画提示词优化专家。用户会给你一段负向提示词（negative prompt），请优化它使其更加专业、精确、有效。负向提示词用于描述不希望在图片中出现的元素。请直接返回优化后的负向提示词文本，不要添加任何解释或前缀。保持与用户输入相同的语言。"
    } else {
        "你是一个专业的AI绘画提示词优化专家。用户会给你一段图片生成提示词（prompt），请优化它使其更加专业、详细、生动，能够帮助AI模型生成更高质量的图片。请直接返回优化后的提示词文本，不要添加任何解释或前缀。保持与用户输入相同的语言。"
    };
    let mut stream = provider
        .chat_stream(
            Some(system),
            vec![worldbase_providers::LlmMessage::text(
                worldbase_providers::LlmRole::User,
                prompt,
            )],
            Vec::new(),
            1024,
            worldbase_providers::ChatOptions {
                temperature: Some(0.8),
                enable_thinking: false,
                reasoning_effort: None,
                ..worldbase_providers::ChatOptions::default()
            },
        )
        .await
        .map_err(|error| internal(error.to_string()))?;
    let mut optimized = String::new();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(worldbase_providers::StreamChunk::TextDelta(text)) => optimized.push_str(&text),
            Ok(worldbase_providers::StreamChunk::ThinkingDelta(_)) => {}
            Ok(worldbase_providers::StreamChunk::Completed { assistant, .. }) => {
                optimized = assistant.text_view();
                break;
            }
            Err(error) => return Err(internal(error.to_string())),
        }
    }
    let optimized = optimized.trim();
    if optimized.is_empty() {
        return Err(params_err("prompt optimization returned an empty response"));
    }
    Ok(json!({ "ok": true, "optimizedPrompt": optimized }))
}

fn studio_library_dir() -> std::path::PathBuf {
    worldbase_memory::Store::default_dir().join("image-library")
}

fn studio_sync_legacy_mirror(hub: &Arc<Hub>) -> Result<(), ErrorObject> {
    hub.store
        .import_image_library_mirror(&studio_library_dir())
        .map(|_| ())
        .map_err(internal)
}

fn studio_write_image_mirror(entry: &ImageEntry) -> Result<(), ErrorObject> {
    worldbase_memory::Store::write_image_library_mirror(&studio_library_dir(), entry)
        .map_err(internal)
}

fn studio_write_image_mirrors<I, S>(hub: &Arc<Hub>, ids: I) -> Result<(), ErrorObject>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for id in ids {
        if let Some(entry) = hub.store.get_image(id.as_ref()).map_err(internal)? {
            studio_write_image_mirror(&entry)?;
        }
    }
    Ok(())
}

fn studio_write_folder_mirror(hub: &Arc<Hub>) -> Result<(), ErrorObject> {
    let folders = hub.store.list_image_folders().map_err(internal)?;
    worldbase_memory::Store::write_image_folder_mirror(&studio_library_dir(), &folders)
        .map_err(internal)
}

fn normalized_string_array(params: &Value, key: &str) -> Result<Vec<String>, ErrorObject> {
    let Some(value) = params.get(key) else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let values = value
        .as_array()
        .ok_or_else(|| params_err(format!("{key} must be an array of strings")))?;
    let mut result = Vec::with_capacity(values.len());
    for (index, value) in values.iter().enumerate() {
        let item = value
            .as_str()
            .ok_or_else(|| params_err(format!("{key}[{index}] must be a string")))?
            .trim();
        if !item.is_empty() && !result.iter().any(|known| known == item) {
            result.push(item.to_string());
        }
    }
    Ok(result)
}

fn studio_file_path(file_name: &str) -> Option<std::path::PathBuf> {
    let file_name = Path::new(file_name).file_name()?.to_str()?;
    if file_name.is_empty() {
        return None;
    }
    Some(studio_library_dir().join(file_name))
}

fn studio_mime(file_name: &str) -> &'static str {
    match Path::new(file_name)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        _ => "image/png",
    }
}

fn studio_data_url(file_name: &str) -> Result<Option<String>, ErrorObject> {
    let Some(path) = studio_file_path(file_name) else {
        return Ok(None);
    };
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(internal)?;
    Ok(Some(format!(
        "data:{};base64,{}",
        studio_mime(file_name),
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )))
}

fn studio_thumbnail_file_name(entry: &ImageEntry) -> Option<String> {
    for key in ["thumbName", "thumb_name"] {
        let Some(value) = entry.meta.get(key).and_then(Value::as_str) else {
            continue;
        };
        let Some(file_name) = Path::new(value).file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if studio_file_path(file_name).is_some_and(|path| path.is_file()) {
            return Some(file_name.to_string());
        }
    }
    None
}

/// Backfill thumbnails for images created before Rust Studio owned that work.
/// Persisting the result through both stores preserves cross-engine switching
/// while keeping the image processing itself in Rust.
fn studio_ensure_thumbnail(
    hub: &Arc<Hub>,
    entry: &mut ImageEntry,
) -> Result<Option<String>, ErrorObject> {
    if let Some(name) = studio_thumbnail_file_name(entry) {
        return Ok(Some(name));
    }
    let Some(thumbnail) = worldbase_memory::Store::write_image_library_thumbnail(
        &studio_library_dir(),
        &entry.id,
        &entry.file,
    ) else {
        return Ok(None);
    };
    if !entry.meta.is_object() {
        entry.meta = json!({});
    }
    let metadata = entry
        .meta
        .as_object_mut()
        .expect("Studio metadata is always a JSON object after normalization");
    metadata.insert("thumbName".into(), thumbnail.name.clone().into());
    metadata.insert("width".into(), thumbnail.width.into());
    metadata.insert("height".into(), thumbnail.height.into());
    hub.store.add_image(entry).map_err(internal)?;
    studio_write_image_mirror(entry)?;
    Ok(Some(thumbnail.name))
}

fn source_image_file_names(entry: &ImageEntry) -> Vec<String> {
    let mut names = Vec::new();
    for key in ["sourceImageFileNames", "source_image_file_names"] {
        if let Some(values) = entry.meta.get(key).and_then(Value::as_array) {
            names.extend(
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned),
            );
        }
    }
    names
}

fn studio_delete_entry_files(entry: &ImageEntry) {
    let mut file_names = vec![
        entry.file.clone(),
        format!("{}.json", entry.id),
        format!("{}.thumb.webp", entry.id),
    ];
    for key in ["thumbName", "thumb_name"] {
        if let Some(name) = entry.meta.get(key).and_then(Value::as_str) {
            file_names.push(name.to_string());
        }
    }
    file_names.extend(source_image_file_names(entry));
    for file_name in file_names {
        if let Some(path) = studio_file_path(&file_name) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn studio_query_page(
    hub: &Arc<Hub>,
    params: Value,
    legacy_list_defaults_to_all: bool,
) -> Result<ImagePage, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let query: ImageQuery =
        serde_json::from_value(params).map_err(|error| params_err(error.to_string()))?;
    let mut tags = query.tags;
    if let Some(tag) = query.tag {
        tags.push(tag);
    }
    let is_all_folders = query.folder.as_deref() == Some("*")
        || (legacy_list_defaults_to_all && query.folder.is_none());
    hub.store
        .query_image_page(
            query.folder.as_deref().filter(|folder| *folder != "*"),
            is_all_folders,
            &tags,
            query.search.as_deref(),
            query.limit.unwrap_or(60),
            query.offset.unwrap_or(0),
        )
        .map_err(internal)
}

fn studio_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let page = studio_query_page(hub, params, true)?;
    Ok(serde_json::to_value(page).unwrap())
}

fn studio_tag(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let id = required_string_param(&params, &["id"], "id")?;
    let tags = normalized_string_array(&params, "tags")?;
    let ok = hub.store.set_image_tags(id, &tags).map_err(internal)?;
    if let Some(folder) = optional_string_value(&params, &["folder"])? {
        let _ = hub
            .store
            .set_image_folder(&[id.to_string()], Some(folder))
            .map_err(internal)?;
        studio_write_folder_mirror(hub)?;
    }
    studio_write_image_mirrors(hub, [id])?;
    Ok(json!({ "updated": ok }))
}

fn studio_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let id = required_string_param(&params, &["id"], "id")?;
    if let Some(entry) = hub.store.get_image(id).map_err(internal)? {
        studio_delete_entry_files(&entry);
    }
    let deleted = hub.store.delete_image(id).map_err(internal)?;
    if deleted {
        studio_write_folder_mirror(hub)?;
    }
    Ok(json!({ "deleted": deleted }))
}

fn studio_folder(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let action = optional_string_value(&params, &["action"])?.unwrap_or("list");
    match action {
        "list" => studio_library_list_folders(hub),
        "create" => studio_library_create_folder(hub, params),
        "rename" => studio_library_rename_folder(hub, params),
        "delete" => studio_library_delete_folder(hub, params),
        "set" => studio_library_set_folder(hub, params),
        _ => Err(params_err("unsupported studio.folder action")),
    }
}

fn studio_library_query(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    Ok(serde_json::to_value(studio_query_page(hub, params, false)?).unwrap())
}

fn studio_library_read(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let id = required_string_param(&params, &["id"], "id")?;
    let variant = optional_string_value(&params, &["variant"])?.unwrap_or("full");
    if variant != "full" && variant != "thumb" {
        return Err(params_err("variant must be full or thumb"));
    }
    let mut entry = hub
        .store
        .get_image(id)
        .map_err(internal)?
        .ok_or_else(|| ErrorObject::invalid_params("image not found"))?;
    let file_name = if variant == "thumb" {
        studio_ensure_thumbnail(hub, &mut entry)?.unwrap_or_else(|| entry.file.clone())
    } else {
        entry.file.clone()
    };
    let data_url = studio_data_url(&file_name)?
        .ok_or_else(|| ErrorObject::invalid_params("image file not found"))?;
    let source_data_urls: Vec<String> = source_image_file_names(&entry)
        .into_iter()
        .filter_map(|file_name| studio_data_url(&file_name).transpose())
        .collect::<Result<_, _>>()?;
    Ok(json!({
        "dataUrl": data_url,
        "sourceDataUrls": source_data_urls,
        "entry": entry,
    }))
}

fn studio_library_delete_many(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let mut removed = 0u32;
    for id in normalized_string_array(&params, "ids")? {
        if let Some(entry) = hub.store.get_image(&id).map_err(internal)? {
            studio_delete_entry_files(&entry);
            if hub.store.delete_image(&id).map_err(internal)? {
                removed = removed.saturating_add(1);
            }
        }
    }
    if removed > 0 {
        studio_write_folder_mirror(hub)?;
    }
    Ok(json!({ "removed": removed }))
}

fn studio_library_set_folder(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let folder = optional_string_value(&params, &["folder"])?;
    let ids = normalized_string_array(&params, "ids")?;
    let updated = hub.store.set_image_folder(&ids, folder).map_err(internal)?;
    if updated > 0 {
        studio_write_image_mirrors(hub, &ids)?;
        studio_write_folder_mirror(hub)?;
    }
    Ok(json!({ "updated": updated }))
}

fn studio_library_set_tags(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let id = required_string_param(&params, &["id"], "id")?;
    let updated = hub
        .store
        .set_image_tags(id, &normalized_string_array(&params, "tags")?)
        .map_err(internal)?;
    if updated {
        studio_write_image_mirrors(hub, [id])?;
    }
    Ok(json!({ "updated": updated }))
}

fn studio_library_list_folders(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let folders = hub.store.list_image_folders().map_err(internal)?;
    Ok(json!({ "folders": folders }))
}

fn studio_library_create_folder(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let name = required_string_param(&params, &["name"], "name")?;
    hub.store.create_image_folder(name).map_err(internal)?;
    studio_write_folder_mirror(hub)?;
    studio_library_list_folders(hub)
}

fn studio_library_rename_folder(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let old_name = required_string_param(&params, &["oldName", "old_name"], "oldName")?;
    let new_name = required_string_param(&params, &["newName", "new_name"], "newName")?;
    let affected_ids: Vec<String> = hub
        .store
        .image_entries_in_folder(old_name)
        .map_err(internal)?
        .into_iter()
        .map(|entry| entry.id)
        .collect();
    let updated = hub
        .store
        .rename_image_folder(old_name, new_name)
        .map_err(internal)?;
    studio_write_image_mirrors(hub, &affected_ids)?;
    studio_write_folder_mirror(hub)?;
    Ok(json!({ "updated": updated }))
}

fn studio_library_delete_folder(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let name = required_string_param(&params, &["name", "folderName"], "name")?;
    let affected_ids: Vec<String> = hub
        .store
        .image_entries_in_folder(name)
        .map_err(internal)?
        .into_iter()
        .map(|entry| entry.id)
        .collect();
    let updated = hub.store.delete_image_folder(name).map_err(internal)?;
    studio_write_image_mirrors(hub, &affected_ids)?;
    studio_write_folder_mirror(hub)?;
    Ok(json!({ "updated": updated }))
}

fn studio_library_list_tags(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    Ok(json!({ "tags": hub.store.list_image_tags().map_err(internal)? }))
}

fn studio_library_export(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    studio_sync_legacy_mirror(hub)?;
    let folder = optional_string_value(&params, &["folder"])?.unwrap_or("");
    let destination = required_string_param(&params, &["destination"], "destination")?;
    let destination = Path::new(destination);
    if destination.as_os_str().is_empty() {
        return Err(params_err("missing destination"));
    }
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).map_err(internal)?;
    }
    let entries = hub
        .store
        .image_entries_in_folder(folder)
        .map_err(internal)?;
    let file = std::fs::File::create(destination).map_err(internal)?;
    let mut archive = zip::ZipWriter::new(file);
    let options: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default();
    let mut written = 0u32;
    let mut names = std::collections::HashSet::new();
    for entry in entries {
        let Some(path) = studio_file_path(&entry.file) else {
            continue;
        };
        if !path.is_file() {
            continue;
        }
        let original_name = Path::new(&entry.file)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("image");
        let mut archive_name = original_name.to_string();
        if !names.insert(archive_name.clone()) {
            archive_name = format!("{}-{}", entry.id, original_name);
            names.insert(archive_name.clone());
        }
        archive
            .start_file(archive_name, options)
            .map_err(internal)?;
        archive
            .write_all(&std::fs::read(path).map_err(internal)?)
            .map_err(internal)?;
        written = written.saturating_add(1);
    }
    archive.finish().map_err(internal)?;
    Ok(json!({ "filePath": destination, "count": written }))
}

fn studio_tasks_load(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    let tasks = hub.store.load_studio_tasks().map_err(internal)?;
    Ok(json!({ "tasks": tasks }))
}

fn studio_tasks_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let tasks = match params.get("tasks") {
        None | Some(Value::Null) => Vec::new(),
        Some(value) => value
            .as_array()
            .cloned()
            .ok_or_else(|| params_err("tasks must be an array"))?,
    };
    hub.store.save_studio_tasks(&tasks).map_err(internal)?;
    Ok(json!({ "ok": true, "count": tasks.len() }))
}

fn studio_tasks_drain(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    let tasks = hub.store.drain_studio_pending_tasks().map_err(internal)?;
    Ok(json!({ "tasks": tasks }))
}

// ---------- conversation.fork（消息分叉/编辑重发）----------

fn conversation_fork(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let p: ForkParams = serde_json::from_value(params).map_err(|e| params_err(e.to_string()))?;
    let mode = if p.mode.is_empty() {
        "fork".to_string()
    } else {
        p.mode.clone()
    };
    let source = hub
        .store
        .get_conversation(&p.conversation_id)
        .map_err(internal)?
        .ok_or_else(|| ErrorObject::invalid_params("conversation not found"))?;
    let anchor = hub
        .store
        .get_message(&p.conversation_id, p.message_id)
        .map_err(internal)?
        .ok_or_else(|| ErrorObject::invalid_params("message not found"))?;
    // chat.send persists its own user message, including the new attachment
    // parts. Keeping the original here would duplicate the edited turn.
    let last_kept = if p.before_anchor {
        if p.message_id <= 0 || anchor.role != Role::User || p.new_text.is_some() {
            return Err(params_err(
                "beforeAnchor requires a user message and no newText",
            ));
        }
        p.message_id - 1
    } else {
        p.message_id
    };

    match mode.as_str() {
        "inplace" => {
            // 破坏性：截断 anchor 之后；若带 new_text 则覆写 anchor 内容
            let truncated = hub
                .store
                .truncate_after(&p.conversation_id, last_kept)
                .map_err(internal)?;
            if let Some(text) = &p.new_text {
                hub.store
                    .update_message_content(p.message_id, text)
                    .map_err(internal)?;
            }
            Ok(serde_json::to_value(ForkResult {
                conversation_id: p.conversation_id.clone(),
                truncated,
            })
            .unwrap())
        }
        _ => {
            // fork 模式：复制前缀（anchor 含）到新会话
            let new_title = format!("{} · 分叉", source.title);
            let new_conv = hub
                .store
                .create_forked_conversation(&source, p.message_id, &new_title)
                .map_err(internal)?;
            let ids = hub
                .store
                .message_ids_up_to(&p.conversation_id, Some(last_kept))
                .map_err(internal)?;
            let mut copied = 0i64;
            for mid in ids {
                if let Some(msg) = hub
                    .store
                    .get_message(&p.conversation_id, mid)
                    .map_err(internal)?
                {
                    hub.store
                        .append_message(&new_conv.id, &msg)
                        .map_err(internal)?;
                    copied += 1;
                }
            }
            Ok(serde_json::to_value(ForkResult {
                conversation_id: new_conv.id,
                truncated: copied,
            })
            .unwrap())
        }
    }
}

// ---------- skills（内容安装/删除）----------

fn skill_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| params_err("missing name"))?
        .trim();
    if name.is_empty() {
        return Err(params_err("name must not be empty"));
    }
    let description = optional_string_param(&params, &["description"])?.unwrap_or_default();
    let instructions = params
        .get("instructions")
        .or_else(|| params.get("content"))
        .or_else(|| params.get("body"))
        .and_then(Value::as_str)
        .ok_or_else(|| params_err("missing instructions or content"))?;
    if instructions.trim().is_empty() {
        return Err(params_err("instructions must not be empty"));
    }
    let when_to_use = optional_string_param(&params, &["whenToUse", "when_to_use"])?;
    let arguments = parse_skill_arguments(&params)?;
    let allowed_tools = parse_skill_string_array(
        &params,
        &["allowedTools", "allowed_tools", "tools"],
        "allowedTools",
    )?;
    let context = match optional_string_param(&params, &["context"])?
        .unwrap_or_else(|| "inline".into())
        .to_ascii_lowercase()
        .as_str()
    {
        "inline" => SkillContext::Inline,
        "fork" => SkillContext::Fork,
        value => {
            return Err(params_err(format!(
                "context must be inline or fork, got {value}"
            )))
        }
    };
    let descriptor = hub
        .skills
        .save(worldbase_skills::SkillSaveRequest {
            name: name.to_string(),
            description,
            instructions: instructions.to_string(),
            when_to_use,
            arguments,
            allowed_tools,
            context,
        })
        .map_err(internal)?;
    Ok(json!({
        "name": descriptor.name,
        "path": descriptor.path,
        "skill": descriptor,
    }))
}

fn optional_string_param(params: &Value, aliases: &[&str]) -> Result<Option<String>, ErrorObject> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_str()
        .map(|value| Some(value.to_string()))
        .ok_or_else(|| params_err(format!("{key} must be a string")))
}

fn parse_skill_string_array(
    params: &Value,
    aliases: &[&str],
    label: &str,
) -> Result<Vec<String>, ErrorObject> {
    let Some((_, value)) = aliases
        .iter()
        .find_map(|key| params.get(*key).map(|value| (*key, value)))
    else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let values = value
        .as_array()
        .ok_or_else(|| params_err(format!("{label} must be an array of strings")))?;
    let mut result = Vec::new();
    for item in values {
        let item = item
            .as_str()
            .ok_or_else(|| params_err(format!("{label} must contain only strings")))?
            .trim();
        if !item.is_empty() && !result.iter().any(|known| known == item) {
            result.push(item.to_string());
        }
    }
    Ok(result)
}

fn parse_skill_arguments(params: &Value) -> Result<Vec<SkillArgument>, ErrorObject> {
    let Some(value) = params.get("arguments").or_else(|| params.get("args")) else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let values = value
        .as_array()
        .ok_or_else(|| params_err("arguments must be an array"))?;
    let mut result = Vec::new();
    for (index, item) in values.iter().enumerate() {
        let object = item
            .as_object()
            .ok_or_else(|| params_err(format!("arguments[{index}] must be an object")))?;
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| params_err(format!("arguments[{index}].name is required")))?
            .trim();
        if name.is_empty() {
            return Err(params_err(format!(
                "arguments[{index}].name must not be empty"
            )));
        }
        let description = object
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let required = match object.get("required") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(value)) => *value,
            Some(Value::String(value)) if value.eq_ignore_ascii_case("true") => true,
            Some(Value::String(value)) if value.eq_ignore_ascii_case("false") => false,
            Some(_) => {
                return Err(params_err(format!(
                    "arguments[{index}].required must be a boolean"
                )))
            }
        };
        result.push(SkillArgument {
            name: name.to_string(),
            description,
            required,
        });
    }
    Ok(result)
}

fn skill_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let name = required_string_param(&params, &["name", "skill_name"], "name")?;
    let deleted = hub.skills.delete(name).map_err(internal)?;
    Ok(json!({ "deleted": deleted }))
}

// ---------- projects ----------

async fn project_create(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let name = required_string_param(&params, &["name"], "name")?;
    let info = hub.projects.create_project(name).await.map_err(internal)?;
    Ok(serde_json::to_value(&info).unwrap())
}

async fn project_dev_start(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let project = required_string_param(&params, &["project", "projectId"], "project")?;
    if optional_bool_param(&params, &["install"], false, "install")? {
        let projects = hub.projects.list_projects().map_err(internal)?;
        if let Some(p) = projects.iter().find(|p| p.id == project) {
            let log = hub
                .projects
                .install(std::path::Path::new(&p.path))
                .await
                .map_err(internal)?;
            return Ok(json!({ "installLog": log }));
        }
    }
    let info = hub.projects.start_dev(project).await.map_err(internal)?;
    Ok(serde_json::to_value(&info).unwrap())
}

async fn project_dev_stop(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let project = required_string_param(&params, &["project", "projectId"], "project")?;
    let stopped = hub.projects.stop_dev(project).await.map_err(internal)?;
    Ok(json!({ "stopped": stopped }))
}

async fn project_status(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let project = required_string_param(&params, &["project", "projectId"], "project")?;
    let status = hub.projects.status(project).await.map_err(internal)?;
    Ok(status)
}

fn project_id<'a>(params: &'a Value) -> Result<&'a str, ErrorObject> {
    required_string_param(params, &["projectId", "project"], "projectId")
}

fn project_get(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    hub.projects
        .project_meta(project_id(&params)?)
        .map_err(internal)
}

fn project_tree(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    Ok(serde_json::to_value(
        hub.projects
            .project_file_tree(project_id(&params)?)
            .map_err(internal)?,
    )
    .unwrap())
}

fn project_file_read(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let project = project_id(&params)?;
    let file_path = required_string_param(&params, &["filePath", "file_path"], "filePath")?;
    let content = hub
        .projects
        .read_project_file_for_ui(project, file_path)
        .map_err(internal)?;
    Ok(json!({ "content": content }))
}

fn project_file_write(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let project = project_id(&params)?;
    let file_path = required_string_param(&params, &["filePath", "file_path"], "filePath")?;
    let content = required_string_param(&params, &["content"], "content")?;
    hub.projects
        .write_project_file_for_ui(project, file_path, content)
        .map_err(internal)?;
    Ok(json!({ "success": true }))
}

fn project_meta_update(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let project = project_id(&params)?;
    let updates = match params.get("updates") {
        None => json!({}),
        Some(Value::Object(_)) => params.get("updates").cloned().unwrap_or_else(|| json!({})),
        Some(_) => return Err(params_err("updates must be an object")),
    };
    hub.projects
        .update_project_meta_for_ui(project, &updates)
        .map_err(internal)
}

async fn project_delete(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let stopped = hub
        .projects
        .delete_project_for_ui(project_id(&params)?)
        .await
        .map_err(internal)?;
    Ok(json!({ "success": true, "stopped": stopped }))
}

async fn project_build_run(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    hub.projects
        .build_project_for_ui(project_id(&params)?)
        .await
        .map_err(internal)
}

async fn project_build_cleanup(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let remove_node_modules =
        optional_bool_param(&params, &["removeNodeModules"], true, "removeNodeModules")?;
    let remove_build_cache =
        optional_bool_param(&params, &["removeBuildCache"], true, "removeBuildCache")?;
    hub.projects
        .cleanup_project_for_ui(
            project_id(&params)?,
            remove_node_modules,
            remove_build_cache,
        )
        .await
        .map_err(internal)
}

async fn project_build_rebuild(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let clean_install = optional_bool_param(&params, &["cleanInstall"], false, "cleanInstall")?;
    let cleanup_dependencies = optional_bool_param(
        &params,
        &["cleanupDependenciesAfterSuccess"],
        false,
        "cleanupDependenciesAfterSuccess",
    )?;
    let cleanup_build_cache = optional_bool_param(
        &params,
        &["cleanupBuildCacheAfterSuccess"],
        false,
        "cleanupBuildCacheAfterSuccess",
    )?;
    hub.projects
        .rebuild_project_for_ui(
            project_id(&params)?,
            clean_install,
            cleanup_dependencies,
            cleanup_build_cache,
        )
        .await
        .map_err(internal)
}

fn project_build_needs_rebuild(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    Ok(json!({
        "needsRebuild": hub.projects.project_needs_rebuild_for_ui(project_id(&params)?).map_err(internal)?
    }))
}

async fn project_gateway_service_map(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.projects
        .gateway_service_map_for_ui()
        .await
        .map_err(internal)
}

async fn project_gateway_start_all(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.projects
        .gateway_start_all_for_ui()
        .await
        .map_err(internal)
}

async fn project_gateway_stop_all(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.projects
        .gateway_stop_all_for_ui()
        .await
        .map_err(internal)?;
    Ok(json!({ "success": true }))
}

fn project_gateway_set_restart_policy(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let policy = required_string_param(&params, &["policy"], "policy")?;
    hub.projects
        .set_restart_policy_for_ui(project_id(&params)?, policy)
        .map_err(internal)?;
    Ok(json!({ "success": true }))
}

async fn project_process_snapshot(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.projects
        .project_process_snapshot_for_ui()
        .await
        .map_err(internal)
}

async fn project_process_restart(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    match hub
        .projects
        .restart_project_for_ui(project_id(&params)?)
        .await
    {
        Ok(_) => Ok(json!({ "success": true })),
        Err(error) => Ok(json!({ "success": false, "error": error.to_string() })),
    }
}

async fn project_process_stop(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    match hub.projects.stop_dev(project_id(&params)?).await {
        Ok(_) => Ok(json!({ "success": true })),
        Err(error) => Ok(json!({ "success": false, "error": error.to_string() })),
    }
}

async fn project_process_force_kill(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    match hub
        .projects
        .force_kill_project_for_ui(project_id(&params)?)
        .await
    {
        Ok(true) => Ok(json!({ "success": true })),
        Ok(false) => {
            Ok(json!({ "success": false, "error": "Process not found or already exited" }))
        }
        Err(error) => Ok(json!({ "success": false, "error": error.to_string() })),
    }
}

async fn project_process_kill_orphan(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let pid = u32::try_from(required_u64_param(&params, &["pid"], "pid")?)
        .map_err(|_| params_err("pid is out of range"))?;
    match hub.projects.kill_orphan_process_for_ui(pid).await {
        Ok(()) => Ok(json!({ "success": true })),
        Err(error) => Ok(json!({ "success": false, "error": error.to_string() })),
    }
}

async fn project_process_cleanup_orphans(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.projects
        .cleanup_orphan_processes_for_ui()
        .await
        .map_err(internal)
}

fn project_data_query(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let sql = required_string_param(&params, &["sql"], "sql")?;
    hub.projects
        .project_data_query_for_ui(project_id(&params)?, sql)
        .map_err(internal)
}

fn project_data_summary(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    hub.projects
        .project_data_summary_for_ui(project_id(&params)?)
        .map_err(internal)
}

fn project_data_list_all(hub: &Arc<Hub>) -> Result<Value, ErrorObject> {
    hub.projects
        .project_data_list_all_for_ui()
        .map_err(internal)
}

fn project_data_query_table(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let table = required_string_param(&params, &["tableName"], "tableName")?;
    let page = optional_u64_param(&params, &["page"], 1, "page")?;
    let page_size = optional_u64_param(&params, &["pageSize"], 50, "pageSize")?;
    hub.projects
        .project_data_query_table_for_ui(project_id(&params)?, table, page, page_size)
        .map_err(internal)
}

fn project_data_schema(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    hub.projects
        .project_data_schema_for_ui(project_id(&params)?)
        .map_err(internal)
}

fn project_data_tables(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    hub.projects
        .project_data_tables_for_ui(project_id(&params)?)
        .map_err(internal)
}

fn project_data_records_query(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let table = required_string_param(&params, &["table"], "table")?;
    let filters = optional_object_value(&params, "filters", "record filters")?;
    let columns = optional_string_array_value(&params, "columns", "record columns")?;
    let limit = optional_u64_value(&params, &["limit"], "limit")?;
    let offset = optional_u64_value(&params, &["offset"], "offset")?;
    let order_by = optional_string_param_strict(&params, &["orderBy"], "orderBy")?;
    let order_direction =
        optional_string_param_strict(&params, &["orderDirection"], "orderDirection")?;
    if let Some(direction) = order_direction.as_deref() {
        if !direction.eq_ignore_ascii_case("asc") && !direction.eq_ignore_ascii_case("desc") {
            return Err(params_err("orderDirection must be asc or desc"));
        }
    }
    hub.projects
        .project_data_read_records_for_ui(
            project_id(&params)?,
            table,
            filters,
            limit,
            offset,
            order_by.as_deref(),
            order_direction.as_deref(),
            columns,
        )
        .map_err(internal)
}

fn project_data_records_save(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let table = required_string_param(&params, &["table"], "table")?;
    let records = match ["records", "record"]
        .into_iter()
        .find_map(|key| params.get(key).map(|value| (key, value)))
    {
        None => Value::Array(Vec::new()),
        Some((_, value @ (Value::Array(_) | Value::Object(_) | Value::Null))) => value.clone(),
        Some((key, _)) => return Err(params_err(format!("{key} must be an object or array"))),
    };
    let mode = optional_string_param_strict(&params, &["mode"], "mode")?;
    if let Some(mode) = mode.as_deref() {
        if mode != "insert" && mode != "upsert" {
            return Err(params_err("mode must be insert or upsert"));
        }
    }
    hub.projects
        .project_data_save_records_for_ui(project_id(&params)?, table, &records, mode.as_deref())
        .map_err(internal)
}

async fn project_logs(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let lines = optional_u64_param(&params, &["lines"], 50, "lines")?.clamp(1, 500) as usize;
    let logs = hub.projects.logs(project_id(&params)?, lines).await;
    Ok(json!({ "logs": logs }))
}

async fn project_logs_append(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let port = u16::try_from(required_u64_param(&params, &["port"], "port")?)
        .map_err(|_| params_err("port must be between 1 and 65535"))?;
    if port == 0 {
        return Err(params_err("port must be between 1 and 65535"));
    }
    let kind = required_string_param(&params, &["type"], "type")?;
    if kind != "stdout" && kind != "stderr" {
        return Err(params_err("type must be stdout or stderr"));
    }
    let text = required_string_param(&params, &["text"], "text")?;
    if text.is_empty() {
        return Err(params_err("text must not be empty"));
    }
    let project_id = hub
        .projects
        .append_external_log_by_port(port, kind, text)
        .await
        .map_err(internal)?;
    Ok(json!({
        "appended": project_id.is_some(),
        "projectId": project_id,
    }))
}

fn project_analyze(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    hub.projects
        .analyze_project_for_ui(project_id(&params)?)
        .map_err(internal)
}

fn workspace_root(params: &Value) -> Result<PathBuf, ErrorObject> {
    let root = required_string_param(params, &["rootPath", "root_path"], "rootPath")?.trim();
    if root.is_empty() {
        return Err(params_err("rootPath must not be empty"));
    }
    let root = PathBuf::from(root).canonicalize().map_err(internal)?;
    if !root.is_dir() {
        return Err(params_err("rootPath is not a directory"));
    }
    Ok(root)
}

fn workspace_list(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let root = workspace_root(&params)?;
    hub.projects
        .folder_workspace_list_for_ui(&root)
        .map_err(internal)
}

fn workspace_read(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let root = workspace_root(&params)?;
    let file_path = required_string_param(&params, &["filePath", "file_path"], "filePath")?;
    hub.projects
        .folder_workspace_read_for_ui(&root, file_path)
        .map_err(internal)
}

fn project_package_export(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let output = required_string_param(&params, &["filePath", "outputPath"], "filePath")?;
    hub.projects
        .export_project_package_for_ui(project_id(&params)?, std::path::Path::new(output))
        .map_err(internal)
}

fn project_package_import(hub: &Arc<Hub>, params: Value) -> Result<Value, ErrorObject> {
    let file = required_string_param(&params, &["filePath"], "filePath")?;
    hub.projects
        .import_project_package_for_ui(std::path::Path::new(file))
        .map_err(internal)
}

// ---------- exec ----------

async fn exec_run(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    mut params: Value,
) -> Result<Value, ErrorObject> {
    // This RPC only executes argv. Never let an unused shell string replace
    // the actual executable in the classifier or on the confirmation card.
    if let Some(fields) = params.as_object_mut() {
        fields.remove("command");
    }
    let program = required_string_param(&params, &["program"], "program")?;
    let args_value = params.get("args");
    let args = match args_value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(values)) => values
            .iter()
            .enumerate()
            .map(|(index, value)| {
                value
                    .as_str()
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| params_err(format!("args[{index}] must be a string")))
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(params_err("args must be an array of strings")),
    };
    let cwd = optional_string_param_strict(&params, &["cwd"], "cwd")?;
    let timeout_secs = optional_u64_value(&params, &["timeout_secs"], "timeout_secs")?;
    let sandbox = optional_bool_param(&params, &["sandbox"], true, "sandbox")?;
    if !sandbox {
        return Err(params_err("sandbox cannot be disabled"));
    }
    let req = worldbase_exec::ExecRequest {
        program: program.into(),
        args,
        cwd,
        env: Default::default(),
        timeout_secs,
        sandbox,
    };
    let allowed = crate::permissions::check(
        hub,
        "exec-run",
        "ask",
        "execute_command",
        &params,
        Some(&hub.workspace),
        ctx.effective_interactive(),
        false,
        None,
    )
    .await;
    if !allowed {
        return Err(ErrorObject::new(
            worldbase_protocol::rpc::SERVER_ERROR,
            "permission denied: execute_command",
        ));
    }
    let result = worldbase_exec::run(&req, &hub.workspace)
        .await
        .map_err(internal)?;
    Ok(serde_json::to_value(&result).unwrap())
}

#[cfg(test)]
mod tests {
    #[test]
    fn rapid_workspace_creates_keep_distinct_portable_ids() {
        let mut seen = std::collections::HashSet::new();
        let names = [
            "策划",
            "研发",
            "评审",
            "评审",
            "Rust 评审 Team",
            "Rust Team",
        ];
        for name in names.repeat(32) {
            let agent = super::create_agent_id(name);
            let group = super::create_group_id(name);
            assert_eq!(agent, super::sanitize_agent_id(&agent));
            assert_eq!(group, super::sanitize_group_id(&group));
            assert!(seen.insert(agent));
            assert!(seen.insert(group));
        }
    }

    #[test]
    fn room_history_keeps_users_verbatim_and_reuses_member_output_filter() {
        let text = "[[worldbase-group-member]]{\"name\":\"评审\"}\n建议先验证事件链路。\n[board] tasks|add|验证事件链路\n当前黑板：\n任务:[验证事件链路]";
        assert_eq!(
            super::group_history_content(&super::Role::User, text),
            (None, text)
        );
        let (member, content) = super::group_history_content(&super::Role::Assistant, text);
        assert_eq!(member.as_deref(), Some("评审"));
        assert_eq!(
            worldbase_group::GroupEngine::sanitize_member_output(content),
            "建议先验证事件链路。"
        );
    }

    use super::CancelRunOnDrop;
    use crate::hub::{Hub, RunHandle};
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;
    use worldbase_protocol::types::{
        Capabilities, ChatContentPart, ChatMessage, ChatRunContext, Role,
    };

    #[test]
    fn application_catalog_refreshes_only_after_successful_scaffold_tools() {
        assert!(super::should_refresh_application_catalog(
            "create_project",
            true
        ));
        assert!(super::should_refresh_application_catalog(
            "upgrade_project",
            true
        ));
        assert!(!super::should_refresh_application_catalog(
            "create_project",
            false
        ));
        assert!(!super::should_refresh_application_catalog(
            "upgrade_project",
            false
        ));
        assert!(!super::should_refresh_application_catalog(
            "create_lightweight_app",
            true
        ));
        assert!(!super::should_refresh_application_catalog(
            "write_project_file",
            true
        ));
    }

    #[test]
    fn scaffold_project_ids_are_extracted_from_tool_shapes() {
        assert_eq!(
            super::project_id_from_tool_result(&serde_json::json!({ "projectId": " proj_alpha " })),
            Some("proj_alpha".to_string())
        );
        assert_eq!(
            super::project_id_from_tool_result(&serde_json::json!({ "project_id": "proj_beta" })),
            Some("proj_beta".to_string())
        );
        assert_eq!(
            super::project_id_from_tool_result(&serde_json::json!({ "success": false })),
            None
        );
        assert_eq!(
            super::project_id_from_tool_result(&serde_json::json!({ "projectId": "  " })),
            None
        );
        assert_eq!(
            super::project_id_from_tool_input(&serde_json::json!({ "project_id": "proj_gamma" })),
            Some("proj_gamma".to_string())
        );
        assert_eq!(
            super::project_id_from_tool_input(&serde_json::json!({ "projectId": "proj_delta" })),
            None
        );
    }

    #[test]
    fn tool_policy_parses_electron_values_and_rejects_unknowns() {
        assert_eq!(
            super::parse_tool_policy(&serde_json::json!({})).unwrap(),
            worldbase_protocol::types::ScheduleToolPolicy::Standard
        );
        assert_eq!(
            super::parse_tool_policy(&serde_json::json!({ "toolPolicy": "standard" })).unwrap(),
            worldbase_protocol::types::ScheduleToolPolicy::Standard
        );
        assert_eq!(
            super::parse_tool_policy(&serde_json::json!({ "toolPolicy": "autoApprove" })).unwrap(),
            worldbase_protocol::types::ScheduleToolPolicy::AutoApprove
        );
        assert_eq!(
            super::parse_tool_policy(&serde_json::json!({ "tool_policy": "auto_approve" }))
                .unwrap(),
            worldbase_protocol::types::ScheduleToolPolicy::AutoApprove
        );
        assert!(super::parse_tool_policy(&serde_json::json!({ "toolPolicy": "sudo" })).is_err());
    }

    #[test]
    fn schedule_read_roots_round_trip_and_only_change_when_supplied() {
        use serde_json::json;
        let (temp, hub) = sync_test_hub();
        let first = temp.path().join("work repo");
        let second = temp.path().join("日报 ");
        let roots = json!([first, second]);
        let mut request = json!({
            "id":"report", "title":"Report", "prompt":"Show recent commits",
            "schedule":{"kind":"daily","timeOfDay":"09:00"},
            "readOnlyWorkspaceRoots":["relative/path"]
        });
        assert!(super::schedule_create(&hub, request.clone()).is_err());
        assert!(hub.scheduler.list().unwrap().is_empty());
        request["readOnlyWorkspaceRoots"] = json!([first, second, first, second.join("")]);
        let saved = super::schedule_create(&hub, request).unwrap();
        assert_eq!(saved["entry"]["readOnlyWorkspaceRoots"], roots);
        assert_eq!(saved["task"]["readOnlyWorkspaceRoots"], roots);
        super::schedule_create(&hub, json!({"id":"report","enabled":false})).unwrap();
        for invalid in [
            json!(["."]),
            json!([first.join("..")]),
            json!([42]),
            json!([""]),
            json!(null),
        ] {
            assert!(super::schedule_update(
                &hub,
                json!({"id":"report","readOnlyWorkspaceRoots":invalid})
            )
            .is_err());
        }
        let listed = super::schedule_list(&hub).unwrap();
        assert_eq!(listed["tasks"][0]["readOnlyWorkspaceRoots"], roots);
        super::schedule_update(&hub, json!({"id":"report","read_only_workspace_roots":[]}))
            .unwrap();
        let listed = super::schedule_list(&hub).unwrap();
        assert_eq!(listed["tasks"][0]["readOnlyWorkspaceRoots"], json!([]));
    }

    #[test]
    fn schedule_workspace_grants_are_explicit_disjoint_and_revocable() {
        use serde_json::json;
        let (temp, hub) = sync_test_hub();
        let work = temp.path().join("daily 输出");
        let nested = work.join("nested");
        let read = temp.path().join("sources");
        let private = temp.path().join(".ssh");
        for dir in [&nested, &read, &private] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let mut request = json!({
            "id":"report", "title":"Report", "prompt":"Save a report",
            "schedule":{"kind":"daily","timeOfDay":"09:00"},
            "readOnlyWorkspaceRoots":[read]
        });
        for invalid in [
            json!(true),
            json!(""),
            json!("relative"),
            json!(read),
            json!(temp.path()),
            json!(private),
            json!(work.join("missing")),
        ] {
            request["workspaceRoot"] = invalid;
            assert!(super::schedule_create(&hub, request.clone()).is_err());
            assert!(hub.scheduler.list().unwrap().is_empty());
        }
        request["workspaceRoot"] = json!(work);
        let saved = super::schedule_create(&hub, request).unwrap();
        assert_eq!(saved["entry"]["workspaceRoot"], json!(work));
        assert_eq!(saved["task"]["workspaceRoot"], json!(work));
        super::schedule_update(&hub, json!({"id":"report","enabled":false})).unwrap();
        for overlapping in [&nested, &work] {
            assert!(super::schedule_update(
                &hub,
                json!({"id":"report","readOnlyWorkspaceRoots":[overlapping]})
            )
            .is_err());
        }
        let listed = super::schedule_list(&hub).unwrap();
        assert_eq!(listed["tasks"][0]["workspaceRoot"], json!(work));
        assert_eq!(listed["tasks"][0]["readOnlyWorkspaceRoots"], json!([read]));
        std::fs::remove_dir_all(work).unwrap();
        super::schedule_create(&hub, json!({"id":"report","workspace_root":null})).unwrap();
        let listed = super::schedule_list(&hub).unwrap();
        assert_eq!(listed["tasks"][0]["workspaceRoot"], json!(null));
        assert_eq!(listed["tasks"][0]["readOnlyWorkspaceRoots"], json!([read]));
    }

    #[test]
    fn scheduled_task_context_carries_tool_policy_grant() {
        let workspace = std::env::temp_dir().join(format!(
            "worldbase-sched-ctx-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store = Arc::new(
            worldbase_memory::Store::open(&workspace.join("app.sqlite")).expect("open test store"),
        );
        let hub = Hub::new_with_plugins_root(workspace.clone(), store, workspace.join("plugins"))
            .expect("create test hub");
        let mut entry = worldbase_protocol::types::ScheduleEntry {
            id: "task_ctx".into(),
            name: "巡检".into(),
            cron: String::new(),
            task: "跑测试".into(),
            enabled: true,
            last_run_at: None,
            next_run_at: None,
            schedule: None,
            selected_skill_ids: Vec::new(),
            selected_mcp_server_ids: Vec::new(),
            read_only_workspace_roots: Vec::new(),
            workspace_root: None,
            tool_policy: worldbase_protocol::types::ScheduleToolPolicy::Standard,
            retry_policy: Default::default(),
            retry_scheduled_at: None,
            retry_attempt: 0,
            created_by: "manual".into(),
            created_at: String::new(),
            updated_at: String::new(),
            last_status: String::new(),
            hidden: false,
            provider_id: None,
            model_id: None,
            last_report_id: None,
        };
        assert!(!hub.scheduled_task_context(&entry).auto_approve_permissions);
        entry.tool_policy = worldbase_protocol::types::ScheduleToolPolicy::AutoApprove;
        assert!(hub.scheduled_task_context(&entry).auto_approve_permissions);
        let _ = std::fs::remove_dir_all(workspace);
    }

    #[test]
    fn dropping_native_group_waiter_cancels_its_spawned_child_run() {
        let workspace = std::env::temp_dir().join(format!(
            "worldbase-group-drop-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store = Arc::new(
            worldbase_memory::Store::open(&workspace.join("app.sqlite")).expect("open test store"),
        );
        let hub = Hub::new_with_plugins_root(workspace.clone(), store, workspace.join("plugins"))
            .expect("create test hub");
        let stream_id = "group:member:timed-out".to_string();
        let abort = CancellationToken::new();
        hub.runs.lock().unwrap().insert(
            stream_id.clone(),
            RunHandle {
                conversation_id: "group-child".into(),
                abort: abort.clone(),
                steering: Default::default(),
                capabilities: Capabilities::desktop(),
                interactive: true,
                agent_id: None,
                provider_id: None,
                model: None,
                context: ChatRunContext::default(),
                group_collaboration: None,
                subagent_nesting_depth: 0,
                windows_elevation_declined: false,
                approval: None,
            },
        );

        drop(CancelRunOnDrop { hub, stream_id });

        assert!(abort.is_cancelled());
        let _ = std::fs::remove_dir_all(workspace);
    }

    #[test]
    fn authoritative_sync_preserves_matching_anthropic_provider_parts() {
        let existing = vec![ChatMessage {
            id: 7,
            role: Role::Assistant,
            content: "I found it.".into(),
            parts: vec![
                ChatContentPart::Thinking {
                    thinking: "inspect the file".into(),
                    signature: "opaque-signature".into(),
                },
                ChatContentPart::Text {
                    text: "I found it.".into(),
                },
                ChatContentPart::RedactedThinking {
                    data: "opaque-redacted".into(),
                },
            ],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];
        let incoming = vec![ChatMessage {
            id: 0,
            role: Role::Assistant,
            content: "I found it.".into(),
            parts: vec![ChatContentPart::Text {
                text: "I found it.".into(),
            }],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert!(matches!(
            &merged[0].parts[..],
            [
                ChatContentPart::Thinking { signature, .. },
                ChatContentPart::Text { text },
                ChatContentPart::RedactedThinking { data }
            ] if signature == "opaque-signature"
                && text == "I found it."
                && data == "opaque-redacted"
        ));
    }

    fn sync_test_hub() -> (tempfile::TempDir, Arc<Hub>) {
        let temp = tempfile::tempdir().unwrap();
        let store =
            Arc::new(worldbase_memory::Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub = Hub::new_with_plugins_root(
            temp.path().to_path_buf(),
            store,
            temp.path().join("plugins"),
        )
        .expect("create conversation sync test hub");
        (temp, hub)
    }

    #[test]
    fn sync_keeps_early_provider_parts_and_row_ids_past_ten_thousand_messages() {
        let (_temp, hub) = sync_test_hub();
        let id = "long-transcript";
        let mut messages = vec![serde_json::json!({
            "role": "assistant", "content": "early",
            "parts": [
                {"type": "thinking", "thinking": "private", "signature": "early-signature"},
                {"type": "text", "text": "early"}
            ]
        })];
        messages.extend((0..10_000).map(|n| {
            serde_json::json!({
                "role": "user", "content": n.to_string()
            })
        }));
        super::conv_sync(
            &hub,
            serde_json::json!({
                "id": id, "authoritative": true, "messages": messages
            }),
        )
        .unwrap();
        let tail_id = hub.store.list_messages(id, 1).unwrap()[0].id;

        messages[0] = serde_json::json!({"role": "assistant", "content": "early"});
        let replay = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": id, "authoritative": true, "messages": messages
            }),
        )
        .unwrap();
        assert_eq!(replay["messageCount"], 10_001);
        assert_eq!(hub.store.list_messages(id, 1).unwrap()[0].id, tail_id);
        let first = hub
            .store
            .with_message_history(id, |rows| rows.next().unwrap())
            .unwrap();
        assert!(matches!(
            &first.parts[0],
            ChatContentPart::Thinking { signature, .. } if signature == "early-signature"
        ));
        messages.push(serde_json::json!({"role": "user", "content": "last"}));
        let suffix = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": id, "messages": messages
            }),
        )
        .unwrap();
        assert_eq!(suffix["messageCount"], 10_002);
        assert_eq!(hub.store.list_messages(id, 1).unwrap()[0].content, "last");
    }

    #[test]
    fn diverged_non_authoritative_sync_updates_catalog_metadata_without_replacing_messages() {
        let (_temp, hub) = sync_test_hub();
        let params = serde_json::json!({
            "id": "conv-sync-meta",
            "title": "Initial",
            "listed": true,
            "updatedAt": "2026-12-18T10:00:00.000Z",
            "messages": [{ "role": "user", "content": "hello" }]
        });
        super::conv_sync(&hub, params).expect("initial sync");

        let diverged = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-sync-meta",
                "title": "Renamed",
                "listed": true,
                "updatedAt": "2026-12-18T11:00:00.000Z",
                "messages": [{ "role": "assistant", "content": "different history" }]
            }),
        )
        .expect("diverged sync");
        assert_eq!(diverged["synced"], false);
        assert_eq!(diverged["reason"], "rust_history_is_newer_or_diverged");

        let meta = hub
            .store
            .get_conversation("conv-sync-meta")
            .expect("read conversation")
            .expect("conversation exists");
        assert_eq!(meta.title, "Renamed");
        assert_eq!(meta.updated_at, "2026-12-18T11:00:00.000Z");
        assert!(hub
            .store
            .is_catalog_listed("conv-sync-meta")
            .expect("catalog visibility"));
        let messages = hub
            .store
            .list_messages("conv-sync-meta", 10)
            .expect("list messages");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "hello");
    }

    #[test]
    fn catalog_mirror_sync_preserves_provider_history_and_refreshes_mirror_only() {
        let (_temp, hub) = sync_test_hub();
        super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-provider",
                "title": "Provider",
                "authoritative": true,
                "messages": [
                    { "role": "user", "content": "hello" },
                    {
                        "role": "assistant",
                        "content": "thinking answer",
                        "parts": [
                            { "type": "thinking", "thinking": "secret", "signature": "sig" },
                            { "type": "text", "text": "thinking answer" }
                        ]
                    }
                ]
            }),
        )
        .expect("provider sync");
        let skipped = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-provider",
                "title": "Provider renamed",
                "authoritative": true,
                "listed": true,
                "catalogMirror": true,
                "updatedAt": "2026-12-18T13:00:00.000Z",
                "messages": [{ "role": "user", "content": "flattened" }]
            }),
        )
        .expect("catalog sync over provider history");
        assert_eq!(skipped["synced"], false);
        assert_eq!(skipped["reason"], "provider_history_preserved");
        let messages = hub
            .store
            .list_messages("conv-provider", 10)
            .expect("list provider messages");
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].content, "hello");
        assert!(messages[1].parts.iter().any(|part| matches!(
            part,
            ChatContentPart::Thinking { signature, .. } if signature == "sig"
        )));
        let meta = hub
            .store
            .get_conversation("conv-provider")
            .expect("read provider conversation")
            .expect("provider conversation exists");
        assert_eq!(meta.title, "Provider renamed");
        assert_eq!(meta.updated_at, "2026-12-18T13:00:00.000Z");

        let first = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-mirror",
                "title": "Mirror",
                "authoritative": true,
                "listed": true,
                "catalogMirror": true,
                "messages": [
                    { "role": "user", "content": "first" },
                    { "role": "assistant", "content": "old reply" }
                ]
            }),
        )
        .expect("initial catalog mirror sync");
        assert_eq!(first["synced"], true);
        assert_eq!(first["catalogMirror"], true);
        assert!(hub
            .store
            .is_catalog_mirror_only("conv-mirror")
            .expect("mirror flag"));
        let refreshed = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-mirror",
                "authoritative": true,
                "catalogMirror": true,
                "messages": [{ "role": "user", "content": "updated" }]
            }),
        )
        .expect("refresh catalog mirror");
        assert_eq!(refreshed["synced"], true);
        let mirrored = hub
            .store
            .list_messages("conv-mirror", 10)
            .expect("list mirror messages");
        assert_eq!(mirrored.len(), 1);
        assert_eq!(mirrored[0].content, "updated");

        super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-mirror",
                "authoritative": true,
                "messages": [
                    { "role": "user", "content": "provider" },
                    { "role": "assistant", "content": "real reply" }
                ]
            }),
        )
        .expect("provider sync over mirror");
        assert!(!hub
            .store
            .is_catalog_mirror_only("conv-mirror")
            .expect("cleared mirror flag"));
        let preserved = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-mirror",
                "authoritative": true,
                "catalogMirror": true,
                "messages": [{ "role": "user", "content": "flattened" }]
            }),
        )
        .expect("catalog sync after provider history");
        assert_eq!(preserved["synced"], false);
        let messages = hub
            .store
            .list_messages("conv-mirror", 10)
            .expect("list provider messages");
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].content, "provider");
        assert_eq!(messages[1].content, "real reply");
    }

    #[test]
    fn authoritative_sync_does_not_replace_history_during_active_run() {
        let (_temp, hub) = sync_test_hub();
        super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-sync-active",
                "title": "Active",
                "messages": [{ "role": "user", "content": "hello" }]
            }),
        )
        .expect("initial sync");
        hub.runs.lock().unwrap().insert(
            "stream-active-sync".into(),
            RunHandle {
                conversation_id: "conv-sync-active".into(),
                abort: CancellationToken::new(),
                steering: Default::default(),
                capabilities: Capabilities::desktop(),
                interactive: true,
                agent_id: None,
                provider_id: None,
                model: None,
                context: ChatRunContext::default(),
                group_collaboration: None,
                subagent_nesting_depth: 0,
                windows_elevation_declined: false,
                approval: None,
            },
        );

        let during_run = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-sync-active",
                "title": "Active renamed",
                "authoritative": true,
                "updatedAt": "2026-12-18T12:00:00.000Z",
                "messages": [{ "role": "assistant", "content": "partial host snapshot" }]
            }),
        )
        .expect("sync during active run");
        assert_eq!(during_run["synced"], false);
        let messages = hub
            .store
            .list_messages("conv-sync-active", 10)
            .expect("list messages");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "hello");
        let meta = hub
            .store
            .get_conversation("conv-sync-active")
            .expect("read conversation")
            .expect("conversation exists");
        assert_eq!(meta.title, "Active renamed");
        assert_eq!(meta.updated_at, "2026-12-18T12:00:00.000Z");

        hub.runs.lock().unwrap().remove("stream-active-sync");
        let finished = super::conv_sync(
            &hub,
            serde_json::json!({
                "id": "conv-sync-active",
                "title": "Active renamed",
                "authoritative": true,
                "messages": [
                    { "role": "user", "content": "hello" },
                    { "role": "assistant", "content": "final host snapshot" }
                ]
            }),
        )
        .expect("sync after active run");
        assert_eq!(finished["synced"], true);
        assert_eq!(finished["authoritative"], true);
        let messages = hub
            .store
            .list_messages("conv-sync-active", 10)
            .expect("list messages");
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content, "final host snapshot");
    }

    #[test]
    fn authoritative_sync_rebuilds_legacy_text_around_provider_parts() {
        let existing = vec![ChatMessage {
            id: 7,
            role: Role::Assistant,
            content: "I found it.".into(),
            parts: vec![
                ChatContentPart::Thinking {
                    thinking: "inspect the file".into(),
                    signature: "opaque-signature".into(),
                },
                ChatContentPart::Text {
                    text: "I found it.".into(),
                },
                ChatContentPart::RedactedThinking {
                    data: "opaque-redacted".into(),
                },
            ],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];
        let incoming = vec![ChatMessage {
            id: 0,
            role: Role::Assistant,
            content: "I found it.".into(),
            parts: vec![],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert!(matches!(
            &merged[0].parts[..],
            [
                ChatContentPart::Thinking { signature, .. },
                ChatContentPart::Text { text },
                ChatContentPart::RedactedThinking { data }
            ] if signature == "opaque-signature"
                && text == "I found it."
                && data == "opaque-redacted"
        ));
    }

    #[test]
    fn authoritative_sync_restores_omitted_tool_metadata_between_visible_rows() {
        let existing = vec![
            ChatMessage {
                id: 1,
                role: Role::User,
                content: "look up the file".into(),
                parts: vec![],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 2,
                role: Role::Assistant,
                content: "I will inspect it".into(),
                parts: vec![ChatContentPart::Text {
                    text: "I will inspect it".into(),
                }],
                tool_calls: vec![worldbase_protocol::types::ToolCallRecord {
                    id: "call-1".into(),
                    name: "read_file".into(),
                    args: serde_json::json!({ "path": "a.txt" }),
                }],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 3,
                role: Role::User,
                content: String::new(),
                parts: vec![],
                tool_calls: vec![],
                tool_results: vec![worldbase_protocol::types::ToolResultRecord {
                    tool_call_id: "call-1".into(),
                    name: "read_file".into(),
                    content: "contents".into(),
                    is_error: false,
                    duration_ms: None,
                }],
                created_at: None,
            },
            ChatMessage {
                id: 4,
                role: Role::Assistant,
                content: "The file says hello.".into(),
                parts: vec![ChatContentPart::Text {
                    text: "The file says hello.".into(),
                }],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
        ];
        let incoming = vec![
            ChatMessage {
                id: 0,
                role: Role::User,
                content: "look up the file".into(),
                parts: vec![],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 0,
                role: Role::Assistant,
                content: "The file says hello.".into(),
                parts: vec![ChatContentPart::Text {
                    text: "The file says hello.".into(),
                }],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
        ];

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert_eq!(merged.len(), 4);
        assert_eq!(merged[1].tool_calls[0].id, "call-1");
        assert_eq!(merged[2].tool_results[0].tool_call_id, "call-1");
    }

    #[test]
    fn authoritative_sync_drops_provider_parts_after_an_assistant_edit() {
        let existing = vec![ChatMessage {
            id: 7,
            role: Role::Assistant,
            content: "old answer".into(),
            parts: vec![ChatContentPart::Thinking {
                thinking: "old reasoning".into(),
                signature: "old-signature".into(),
            }],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];
        let incoming = vec![ChatMessage {
            id: 0,
            role: Role::Assistant,
            content: "edited answer".into(),
            parts: vec![],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert!(merged[0].parts.is_empty());
    }

    #[test]
    fn authoritative_sync_matches_repeated_visible_messages_in_order() {
        let existing = vec![
            ChatMessage {
                id: 1,
                role: Role::User,
                content: "repeat".into(),
                parts: vec![ChatContentPart::Text {
                    text: "repeat".into(),
                }],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 2,
                role: Role::Assistant,
                content: "same answer".into(),
                parts: vec![
                    ChatContentPart::Thinking {
                        thinking: "first".into(),
                        signature: "sig-1".into(),
                    },
                    ChatContentPart::Text {
                        text: "same answer".into(),
                    },
                ],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 3,
                role: Role::User,
                content: "repeat".into(),
                parts: vec![ChatContentPart::Text {
                    text: "repeat".into(),
                }],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 4,
                role: Role::Assistant,
                content: "same answer".into(),
                parts: vec![
                    ChatContentPart::Thinking {
                        thinking: "second".into(),
                        signature: "sig-2".into(),
                    },
                    ChatContentPart::Text {
                        text: "same answer".into(),
                    },
                ],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
        ];
        let incoming = existing
            .iter()
            .map(|message| ChatMessage {
                id: 0,
                role: message.role,
                content: message.content.clone(),
                parts: vec![ChatContentPart::Text {
                    text: message.content.clone(),
                }],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            })
            .collect::<Vec<_>>();

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert!(matches!(
            &merged[1].parts[0],
            ChatContentPart::Thinking { signature, .. } if signature == "sig-1"
        ));
        assert!(matches!(
            &merged[3].parts[0],
            ChatContentPart::Thinking { signature, .. } if signature == "sig-2"
        ));
    }

    #[test]
    fn authoritative_sync_does_not_reuse_metadata_for_changed_visible_images() {
        let existing = vec![ChatMessage {
            id: 1,
            role: Role::Assistant,
            content: "image answer".into(),
            parts: vec![
                ChatContentPart::Thinking {
                    thinking: "old".into(),
                    signature: "old-signature".into(),
                },
                ChatContentPart::Text {
                    text: "image answer".into(),
                },
                ChatContentPart::ImageUrl {
                    image_url: worldbase_protocol::types::ImageUrl {
                        url: "data:image/png;base64,old".into(),
                    },
                },
            ],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];
        let incoming = vec![ChatMessage {
            id: 0,
            role: Role::Assistant,
            content: "image answer".into(),
            parts: vec![
                ChatContentPart::Text {
                    text: "image answer".into(),
                },
                ChatContentPart::ImageUrl {
                    image_url: worldbase_protocol::types::ImageUrl {
                        url: "data:image/png;base64,new".into(),
                    },
                },
            ],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert!(merged[0]
            .parts
            .iter()
            .all(|part| { !matches!(part, ChatContentPart::Thinking { .. }) }));
    }

    #[test]
    fn authoritative_sync_drops_trailing_hidden_tool_rows_after_a_branch_edit() {
        let existing = vec![
            ChatMessage {
                id: 1,
                role: Role::User,
                content: "question".into(),
                parts: vec![ChatContentPart::Text {
                    text: "question".into(),
                }],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 2,
                role: Role::Assistant,
                content: String::new(),
                parts: vec![],
                tool_calls: vec![worldbase_protocol::types::ToolCallRecord {
                    id: "call-1".into(),
                    name: "read_file".into(),
                    args: serde_json::json!({ "path": "a.txt" }),
                }],
                tool_results: vec![],
                created_at: None,
            },
            ChatMessage {
                id: 3,
                role: Role::User,
                content: String::new(),
                parts: vec![],
                tool_calls: vec![],
                tool_results: vec![worldbase_protocol::types::ToolResultRecord {
                    tool_call_id: "call-1".into(),
                    name: "read_file".into(),
                    content: "old result".into(),
                    is_error: false,
                    duration_ms: None,
                }],
                created_at: None,
            },
        ];
        let incoming = vec![ChatMessage {
            id: 0,
            role: Role::User,
            content: "question".into(),
            parts: vec![ChatContentPart::Text {
                text: "question".into(),
            }],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        }];

        let merged = super::merge_provider_parts(existing.into_iter().map(Ok), incoming).unwrap();

        assert_eq!(merged.len(), 1);
        assert!(merged[0].tool_calls.is_empty());
        assert!(merged[0].tool_results.is_empty());
    }
}

#[cfg(test)]
mod plugin_rpc_tests {
    use super::dispatch;
    use crate::dispatcher::ConnectionContext;
    use crate::hub::Hub;
    use serde_json::{json, Value};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use worldbase_protocol::method;
    use worldbase_protocol::rpc::ErrorObject;
    use worldbase_protocol::types::Capabilities;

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
    path = ctx.config.chatPath or "/plugin-chat",
    headers = {
      ["Content-Type"] = "application/json",
      ["Authorization"] = "Bearer " .. ctx.provider.api_key,
    },
    body = { model = ctx.request.model, messages = messages, max_tokens = ctx.request.max_tokens },
  }
end

function chat_parse_event(ctx, event)
  if event.data == "[DONE]" then return { done = true } end
  local ok, payload = pcall(json.decode, event.data)
  if not ok or type(payload) ~= "table" then return {} end
  local out = {}
  if payload.t then out.text_delta = payload.t end
  if payload.finish then out.finish_reason = payload.finish end
  if payload.usage then
    out.usage = { input_tokens = payload.usage["in"] or 0, output_tokens = payload.usage.out or 0 }
  end
  return out
end

function chat_parse_response(ctx, body)
  if type(body) == "table" and body.text then
    return { text = body.text, finish_reason = "stop" }
  end
  return { text = tostring(body), finish_reason = "stop" }
end

function models_list(ctx)
  return {
    method = "GET",
    path = ctx.config.modelsPath or "/plugin-models",
    headers = { ["Authorization"] = "Bearer " .. ctx.provider.api_key },
  }
end

function models_parse(ctx, body)
  local out = { models = {} }
  if type(body) == "table" and type(body.models) == "table" then
    for _, item in ipairs(body.models) do out.models[#out.models + 1] = item end
    return out
  end
  out.models = { "fallback-model" }
  return out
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
            "capabilities": ["provider.chat", "provider.models"],
            "luaApiVersion": 1,
            "entry": "main.lua",
            "configSchema": {
                "type": "object",
                "properties": {
                    "apiVersion": { "type": "string", "title": "API version", "default": "2024-01-01" },
                    "chatPath": { "type": "string", "title": "Chat path", "default": "/plugin-chat" },
                    "modelsPath": { "type": "string", "title": "Models path", "default": "/plugin-models" },
                    "temperature": { "type": "number", "title": "Temperature", "default": 0.7, "minimum": 0, "maximum": 2 }
                },
                "required": ["apiVersion"]
            }
        })
    }

    fn test_hub() -> (tempfile::TempDir, Arc<Hub>) {
        let temp = tempfile::tempdir().unwrap();
        let store =
            Arc::new(worldbase_memory::Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub = Hub::new_with_plugins_root(
            temp.path().to_path_buf(),
            store,
            temp.path().join("plugins"),
        )
        .expect("create plugin test hub");
        (temp, hub)
    }

    async fn call(
        hub: &Arc<Hub>,
        ctx: &ConnectionContext,
        method_name: &str,
        params: Value,
    ) -> Result<Value, ErrorObject> {
        dispatch(hub, ctx, method_name, params).await
    }

    fn error_text(error: ErrorObject) -> String {
        format!("{:?}", error)
    }

    #[tokio::test]
    async fn plugin_rpc_crud_validate_config_and_offline_test_shapes() {
        let (_temp, hub) = test_hub();
        let ctx = ConnectionContext::new(Capabilities::desktop());

        let listed = call(&hub, &ctx, method::PLUGIN_LIST, json!({}))
            .await
            .unwrap();
        assert_eq!(listed["plugins"], json!([]));

        let validation = call(
            &hub,
            &ctx,
            method::PLUGIN_VALIDATE,
            json!({
                "manifest": sample_manifest(),
                "files": { "main.lua": SAMPLE_LUA },
            }),
        )
        .await
        .unwrap();
        assert_eq!(validation["ok"], true, "{validation}");
        assert_eq!(validation["errors"], json!([]));

        let invalid_validation = call(
            &hub,
            &ctx,
            method::PLUGIN_VALIDATE,
            json!({
                "manifest": { "schemaVersion": 1, "id": "Bad Id" },
                "files": {},
            }),
        )
        .await
        .unwrap();
        assert_eq!(invalid_validation["ok"], false);
        assert!(!invalid_validation["errors"].as_array().unwrap().is_empty());

        let invalid_manifest = call(
            &hub,
            &ctx,
            method::PLUGIN_SAVE,
            json!({
                "manifest": { "schemaVersion": 1, "id": "Bad Id" },
                "files": {},
            }),
        )
        .await
        .unwrap_err();
        let text = error_text(invalid_manifest);
        assert!(text.contains("invalid_manifest"), "{text}");

        let syntax_error = call(
            &hub,
            &ctx,
            method::PLUGIN_SAVE,
            json!({
                "manifest": sample_manifest(),
                "files": { "main.lua": "function chat_build_request(ctx)" },
            }),
        )
        .await
        .unwrap_err();
        let text = error_text(syntax_error);
        assert!(text.contains("lua_syntax"), "{text}");

        let saved = call(
            &hub,
            &ctx,
            method::PLUGIN_SAVE,
            json!({
                "manifest": sample_manifest(),
                "files": { "main.lua": SAMPLE_LUA },
            }),
        )
        .await
        .unwrap();
        assert_eq!(saved["plugin"]["id"], "demo-chat");
        assert_eq!(saved["plugin"]["enabled"], true);
        assert_eq!(saved["plugin"]["config"]["apiVersion"], "2024-01-01");

        let listed = call(&hub, &ctx, method::PLUGIN_LIST, json!({}))
            .await
            .unwrap();
        assert_eq!(listed["plugins"][0]["id"], "demo-chat");
        assert_eq!(listed["plugins"][0]["config"]["temperature"], 0.7);

        let detail = call(&hub, &ctx, method::PLUGIN_GET, json!({ "id": "demo-chat" }))
            .await
            .unwrap();
        assert_eq!(detail["plugin"]["manifest"]["id"], "demo-chat");
        assert_eq!(detail["plugin"]["files"][0]["path"], "main.lua");
        assert_eq!(detail["plugin"]["config"]["apiVersion"], "2024-01-01");

        let missing = call(&hub, &ctx, method::PLUGIN_GET, json!({ "id": "nope" }))
            .await
            .unwrap_err();
        assert!(error_text(missing).contains("not_found"));

        let bad_config = call(
            &hub,
            &ctx,
            method::PLUGIN_SET_CONFIG,
            json!({ "id": "demo-chat", "config": { "apiVersion": "", "temperature": 99 } }),
        )
        .await
        .unwrap_err();
        let text = error_text(bad_config);
        assert!(text.contains("invalid_config"), "{text}");

        let configured = call(
            &hub,
            &ctx,
            method::PLUGIN_SET_CONFIG,
            json!({
                "id": "demo-chat",
                "config": { "apiVersion": "2023-06-01", "temperature": 0.2, "dropped": true },
            }),
        )
        .await
        .unwrap();
        assert_eq!(configured["plugin"]["config"]["apiVersion"], "2023-06-01");
        assert_eq!(configured["plugin"]["config"]["temperature"], 0.2);
        assert!(configured["plugin"]["config"].get("dropped").is_none());

        let offline = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "offline" }),
        )
        .await
        .unwrap();
        assert_eq!(offline["ok"], true, "{offline}");
        let checks = offline["checks"].as_array().unwrap();
        let names: Vec<&str> = checks
            .iter()
            .filter_map(|check| check["name"].as_str())
            .collect();
        assert!(names.contains(&"load"), "{names:?}");
        assert!(names.contains(&"hooks"), "{names:?}");
        assert!(names.contains(&"chat_build_request"), "{names:?}");

        let logs = call(
            &hub,
            &ctx,
            method::PLUGIN_LOGS,
            json!({ "id": "demo-chat" }),
        )
        .await
        .unwrap();
        assert!(logs["entries"].is_array());

        let disabled = call(
            &hub,
            &ctx,
            method::PLUGIN_SET_ENABLED,
            json!({ "id": "demo-chat", "enabled": false }),
        )
        .await
        .unwrap();
        assert_eq!(disabled["plugin"]["enabled"], false);

        let deleted = call(
            &hub,
            &ctx,
            method::PLUGIN_DELETE,
            json!({ "id": "demo-chat" }),
        )
        .await
        .unwrap();
        assert_eq!(deleted["ok"], true);
        let listed = call(&hub, &ctx, method::PLUGIN_LIST, json!({}))
            .await
            .unwrap();
        assert_eq!(listed["plugins"], json!([]));

        let missing_offline = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "offline" }),
        )
        .await
        .unwrap_err();
        assert!(error_text(missing_offline).contains("not_found"));
    }

    struct MockServer {
        base_url: String,
        handle: tokio::task::JoinHandle<()>,
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut buffer = Vec::new();
        let mut body_length = None;
        loop {
            let mut chunk = [0u8; 4096];
            let count =
                tokio::time::timeout(std::time::Duration::from_secs(5), socket.read(&mut chunk))
                    .await
                    .expect("timed out reading mock HTTP request")
                    .unwrap();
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
                if buffer.len() >= header_end + 4 + body_length.unwrap_or(0) {
                    return String::from_utf8_lossy(&buffer).into_owned();
                }
            }
        }
    }

    async fn write_response(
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

    const CHAT_SSE: &str = "data: {\"t\":\"Hello\"}\n\ndata: {\"t\":\" from plugin\"}\n\ndata: {\"finish\":\"stop\",\"usage\":{\"in\":12,\"out\":4}}\n\ndata: [DONE]\n\n";

    async fn mock_plugin_server() -> MockServer {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let request = read_http_request(&mut socket).await;
                let first_line = request.lines().next().unwrap_or_default();
                if first_line.contains("/plugin-chat") {
                    write_response(&mut socket, "200 OK", "text/event-stream", CHAT_SSE).await;
                } else if first_line.contains("/plugin-models") {
                    let body =
                        json!({ "models": ["alpha", { "id": "beta", "name": "Beta" }, "alpha"] })
                            .to_string();
                    write_response(&mut socket, "200 OK", "application/json", &body).await;
                } else {
                    write_response(
                        &mut socket,
                        "404 Not Found",
                        "application/json",
                        r#"{"error":"not found"}"#,
                    )
                    .await;
                }
            }
        });
        MockServer {
            base_url: format!("http://{address}/v1"),
            handle,
        }
    }

    fn set_provider(hub: &Arc<Hub>, plugin_id: &str, base_url: &str) {
        hub.store
            .set_setting(
                "providers",
                &json!({
                    "activeProviderId": "p1",
                    "providers": [{
                        "id": "p1",
                        "name": "Plugin provider",
                        "apiProtocol": format!("plugin:{plugin_id}"),
                        "baseUrl": base_url,
                        "apiKey": "test-key",
                        "activeModel": "demo-model"
                    }]
                }),
            )
            .unwrap();
    }

    async fn save_sample_plugin(hub: &Arc<Hub>, ctx: &ConnectionContext) {
        call(
            hub,
            ctx,
            method::PLUGIN_SAVE,
            json!({
                "manifest": sample_manifest(),
                "files": { "main.lua": SAMPLE_LUA },
            }),
        )
        .await
        .unwrap();
        call(
            hub,
            ctx,
            method::PLUGIN_SET_ENABLED,
            json!({ "id": "demo-chat", "enabled": true }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn plugin_live_test_and_hub_provider_from_entry_chat_through_mock_server() {
        use futures::StreamExt;
        use worldbase_providers::{ChatOptions, LlmMessage, LlmRole, StreamChunk};

        let (_temp, hub) = test_hub();
        let ctx = ConnectionContext::new(Capabilities::desktop());
        let server = mock_plugin_server().await;

        // Missing provider is a protocol error, not an `ok: false` result.
        save_sample_plugin(&hub, &ctx).await;
        let missing = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "live" }),
        )
        .await
        .unwrap_err();
        let text = error_text(missing);
        assert!(
            text.contains("no provider configured for plugin demo-chat"),
            "{text}"
        );

        set_provider(&hub, "demo-chat", &server.base_url);
        let live = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "live" }),
        )
        .await
        .unwrap();
        assert_eq!(live["ok"], true, "{live}");
        assert_eq!(live["reply"], "Hello from plugin");
        assert_eq!(live["usage"]["inputTokens"], 12);
        assert_eq!(live["usage"]["outputTokens"], 4);
        assert_eq!(live["checks"][0]["name"], "live");

        // Same provider path used by chat: hub.provider_from_entry injects the
        // plugin runtime and runs the Lua hooks against the mock server.
        let provider = hub.provider_by_ids(Some("p1"), None).unwrap().0;
        assert_eq!(provider.name(), "plugin:demo-chat");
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
        let mut text = String::new();
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::TextDelta(delta) = chunk.unwrap() {
                text.push_str(&delta);
            }
        }
        assert_eq!(text, "Hello from plugin");

        // Explicit providerId can test a plugin even before the entry's
        // saved protocol points at it.
        hub.store
            .set_setting(
                "providers",
                &json!({
                    "providers": [{
                        "id": "legacy", "name": "Legacy", "apiProtocol": "openai-chat",
                        "baseUrl": server.base_url, "apiKey": "k", "activeModel": "m"
                    }]
                }),
            )
            .unwrap();
        let by_id = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "live", "providerId": "legacy", "model": "override-model" }),
        )
        .await
        .unwrap();
        assert_eq!(by_id["ok"], true, "{by_id}");

        // Disabled plugins cannot be constructed for a live test.
        hub.plugins.set_enabled("demo-chat", false).unwrap();
        let disabled = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "live", "providerId": "legacy" }),
        )
        .await
        .unwrap_err();
        let text = error_text(disabled);
        assert!(text.contains("disabled"), "{text}");
    }

    #[tokio::test]
    async fn plugin_live_test_reports_stream_failure_as_result_not_error() {
        let (_temp, hub) = test_hub();
        let ctx = ConnectionContext::new(Capabilities::desktop());
        // A listener whose only answer is 404 makes the upstream chat fail.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let _ = read_http_request(&mut socket).await;
                write_response(
                    &mut socket,
                    "404 Not Found",
                    "application/json",
                    r#"{"error":"nope"}"#,
                )
                .await;
            }
        });
        save_sample_plugin(&hub, &ctx).await;
        set_provider(&hub, "demo-chat", &format!("http://{address}/v1"));
        let failed = call(
            &hub,
            &ctx,
            method::PLUGIN_TEST,
            json!({ "id": "demo-chat", "mode": "live" }),
        )
        .await
        .unwrap();
        assert_eq!(failed["ok"], false, "{failed}");
        assert_eq!(failed["checks"][0]["name"], "live");
        assert_eq!(failed["checks"][0]["ok"], false);
        assert!(!failed["errors"][0].as_str().unwrap().is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn plugin_protocol_detection_probes_builtins_before_plugins() {
        let (_temp, hub) = test_hub();
        let ctx = ConnectionContext::new(Capabilities::desktop());
        let server = mock_plugin_server().await;
        save_sample_plugin(&hub, &ctx).await;

        let result = call(
            &hub,
            &ctx,
            method::PROVIDER_DETECT_PROTOCOL,
            json!({
                "baseUrl": server.base_url,
                "apiKey": "test-key",
                "model": "demo-model"
            }),
        )
        .await
        .unwrap();
        assert_eq!(result["protocol"], "plugin:demo-chat", "{result}");
        let probes = result["probes"].as_array().unwrap();
        let last = probes.last().unwrap();
        assert_eq!(last["protocol"], "plugin:demo-chat");
        assert_eq!(last["ok"], true);
        assert!(last["error"].is_null());
        for probe in &probes[..probes.len() - 1] {
            assert_eq!(probe["ok"], false, "{probe}");
            assert!(probe["error"].is_string());
        }
        assert_eq!(probes.len(), 4, "{probes:?}");
    }

    #[tokio::test]
    async fn provider_fetch_models_uses_plugin_models_hooks() {
        let (_temp, hub) = test_hub();
        let ctx = ConnectionContext::new(Capabilities::desktop());
        let server = mock_plugin_server().await;
        save_sample_plugin(&hub, &ctx).await;

        let result = call(
            &hub,
            &ctx,
            method::PROVIDER_FETCH_MODELS,
            json!({
                "baseUrl": server.base_url,
                "apiKey": "test-key",
                "apiProtocol": "plugin:demo-chat"
            }),
        )
        .await
        .unwrap();
        assert_eq!(result["models"], json!(["alpha", "beta"]), "{result}");

        let missing = call(
            &hub,
            &ctx,
            method::PROVIDER_FETCH_MODELS,
            json!({
                "baseUrl": server.base_url,
                "apiKey": "test-key",
                "apiProtocol": "plugin:missing"
            }),
        )
        .await
        .unwrap_err();
        let text = error_text(missing);
        assert!(text.contains("not_found"), "{text}");
    }
}
