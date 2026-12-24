//! 长期记忆工具。
//!
//! 三个工具都读写共享的 Workspace 记忆库（`memory_entries` 表）——与
//! 自动召回、记忆设置面板、AI 整理使用同一个数据源；旧的 `memories`
//! FTS 表对模型不可见，因此不再作为工具的后端。

use super::{Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Value};
use worldbase_protocol::types::{WorkspaceMemoryEntry, WorkspaceMemorySearchOptions};

/// 单次检索的默认与最大返回条数。
const DEFAULT_SEARCH_LIMIT: u64 = 10;
const MAX_SEARCH_LIMIT: u64 = 50;
/// 自动派生标题的最大字符数。
const TITLE_MAX_CHARS: usize = 60;

/// 从原文派生标题：取第一行非空文本并截断，保证召回展示有可读标题。
fn derive_memory_title(content: &str) -> String {
    let first_line = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let char_count = first_line.chars().count();
    let mut title: String = first_line.chars().take(TITLE_MAX_CHARS).collect();
    if char_count > TITLE_MAX_CHARS {
        title.push('…');
    }
    title
}

fn parse_tags(input: &Value) -> Vec<String> {
    input["tags"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(|tag| tag.trim().to_string()))
                .filter(|tag| !tag.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub struct MemoryAddTool;

#[async_trait]
impl Tool for MemoryAddTool {
    fn name(&self) -> &str {
        "memory_add"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "保存用户明确要求长期记录的事实。个人偏好选 user，项目约定必须选 project，助手专属规则选 agent。没有对应权限时不要改存其他范围。不要保存临时要求、推测、敏感信息或工具输出。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "content": { "type": "string", "description": "要记住的完整事实，一句话说清" },
                "tags": { "type": "array", "items": { "type": "string" } },
                "scope": { "type": "string", "enum":["user","project","agent"],"description":"默认 user。项目约定用 project，助手专属规则用 agent。" }
            },
            "required": ["content"]
        })
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let content = input["content"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("missing required string parameter: content"))?
            .to_string();
        // The model may select a scope kind, never supply another user's ID.
        let kind = match input.get("scope") {
            None => "user",
            Some(value) => value
                .as_str()
                .filter(|kind| matches!(*kind, "user" | "agent" | "project"))
                .ok_or_else(|| anyhow::anyhow!("invalid memory scope"))?,
        };
        if kind != "user" {
            anyhow::ensure!(
                !services.memory_scopes.iter().any(|scope| matches!(
                    scope.scope_type.as_str(),
                    "channel" | "group"
                ) || (scope.scope_type == "user"
                    && scope.scope_id.starts_with("im-"))),
                "shared channel runs cannot save private project or agent notes"
            );
        }
        let mut authorized = services
            .memory_scopes
            .iter()
            .filter(|scope| scope.scope_type == kind && !scope.scope_id.trim().is_empty());
        let scope = authorized
            .next()
            .ok_or_else(|| anyhow::anyhow!("{kind} memory scope is not enabled for this run"))?;
        anyhow::ensure!(authorized.next().is_none(), "ambiguous memory scope");
        let now = worldbase_protocol::event::now_rfc3339();
        let stream_id = services.current_stream.lock().unwrap().clone();
        let saved = services.store.save_tool_memory(&WorkspaceMemoryEntry {
            lifecycle: Default::default(),
            id: String::new(),
            scope_type: scope.scope_type.clone(),
            scope_id: scope.scope_id.clone(),
            memory_type: "knowledge".into(),
            title: derive_memory_title(&content),
            summary: content,
            details: None,
            tags: parse_tags(&input),
            source_conversation_id: services.conversation_id.clone(),
            source_session_id: Some(stream_id),
            source_message_ids: Vec::new(),
            source_text: None,
            importance: 0.5,
            confidence: 0.5,
            pinned: false,
            last_used_at: None,
            created_at: now.clone(),
            updated_at: now,
        })?;
        Ok(json!({ "id": saved.id, "stored": true }))
    }
}

pub struct MemorySearchTool;

#[async_trait]
impl Tool for MemorySearchTool {
    fn name(&self) -> &str {
        "memory_search"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "从应用内共享记忆库检索用户偏好、项目知识和历史对话中保存的事实；不依赖 MCP 记忆服务器。当用户问“你还记得什么 / 还记得吗 / 我的偏好是什么”，或回答需要过往信息而上下文中没有时，应主动调用本工具。无相关证据时请明确说明未知。仅用户要求浏览时传空 query。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "检索关键词；空字符串表示浏览最近的记忆" },
                "limit": { "type": "integer", "description": "返回条数，默认 10" }
            },
            "required": ["query"]
        })
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let query = input["query"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("missing required string parameter: query"))?
            .trim();
        let limit = input["limit"]
            .as_u64()
            .unwrap_or(DEFAULT_SEARCH_LIMIT)
            .clamp(1, MAX_SEARCH_LIMIT) as u32;
        // Empty scopes mean this run has no memory visibility. Direct
        // tool.call requests receive the local-user scope from Hub::services.
        let scopes: Vec<_> = services
            .memory_scopes
            .iter()
            .filter(|scope| {
                !scope.scope_type.trim().is_empty() && !scope.scope_id.trim().is_empty()
            })
            .cloned()
            .collect();
        if scopes.is_empty() {
            return Ok(json!({
                "hits": [],
                "search_mode": "no_scopes",
                "message": "No memory scopes are enabled for this run. This is a scope policy, not a missing MCP memory server."
            }));
        }
        let identity = worldbase_memory::IdentityQuery::new(query);
        anyhow::ensure!(
            !identity.blocked(),
            "Unresolved memory identifier. Ask for clarification instead of guessing or browsing."
        );
        let mut merged =
            services
                .store
                .recall_workspace_memories(&WorkspaceMemorySearchOptions {
                    query: Some(query)
                        .filter(|value| !value.is_empty())
                        .map(String::from),
                    scopes: scopes.clone(),
                    memory_types: Vec::new(),
                    limit: Some(limit),
                })?;

        let keyword_hits = merged.len();
        let mut semantic_hits = 0;
        let mut semantic_state = "disabled";
        if identity.local_only() {
            semantic_state = "local_exact";
        } else if !query.is_empty() {
            if let Some(queue) = &services.memory_queue {
                if let Some(config) = queue.config().await {
                    semantic_state = "index_not_ready";
                    if let Some(generation) = services
                        .store
                        .active_embedding_generation()?
                        .filter(|g| g.matches_config(&config))
                    {
                        let scope_keys = scopes
                            .iter()
                            .map(|scope| format!("{}:{}", scope.scope_type, scope.scope_id))
                            .collect::<Vec<_>>();
                        match queue
                            .provider_for(&config)
                            .embed_query(query)
                            .await
                            .and_then(|vector| {
                                services.store.recall_prompt_entries_with_vector(
                                    &generation.id,
                                    &vector,
                                    &scope_keys,
                                    limit as usize,
                                )
                            }) {
                            Ok(_) if !queue.is_current_config(&config).await => {
                                semantic_state = "index_not_ready";
                            }
                            Ok(semantic) => {
                                semantic_state = "searched";
                                semantic_hits = semantic.len();
                                merged = worldbase_memory::merge_memory_recall(
                                    query,
                                    merged,
                                    semantic,
                                    limit as usize,
                                );
                            }
                            Err(error) => {
                                tracing::warn!(%error, "memory_search semantic recall failed");
                                semantic_state = "failed";
                            }
                        }
                    }
                }
            }
        }

        // A miss must not send unrelated personal facts to the provider.
        // Explicit browsing remains available with an empty query.
        let search_mode = if query.is_empty() {
            "browse"
        } else if merged.is_empty() {
            "no_hits"
        } else if semantic_hits > 0 && keyword_hits > 0 {
            "hybrid"
        } else if semantic_hits > 0 {
            "semantic"
        } else {
            "keyword"
        };
        merged.truncate(limit as usize);

        let mut hits = Vec::new();
        let mut used = Vec::new();
        let mut remaining = 24 * 1024;
        for entry in &merged {
            let mut hit = json!({
                "id": entry.id, "type": entry.memory_type,
                "scope": format!("{}/{}",entry.scope_type,entry.scope_id),
                "title": entry.title, "summary": entry.summary, "details": entry.details,
                "source_text": entry.source_text, "source_conversation_id": entry.source_conversation_id,
                "tags": entry.tags, "pinned": entry.pinned, "updated_at":entry.updated_at,
                "origin":entry.lifecycle.origin,
            });
            if identity.local_only() {
                hit["matched_query_identifiers"] = json!(identity.matched_terms(entry));
            }
            let bytes = serde_json::to_vec(&hit)?.len() + 1;
            if bytes > remaining {
                continue;
            }
            remaining -= bytes;
            hits.push(hit);
            used.push(entry.id.clone());
        }
        let _ = services.store.mark_memory_used(&used);
        Ok(json!({
            "search_mode": search_mode,
            "semantic_state": semantic_state,
            "keyword_hits": keyword_hits,
            "semantic_hits": semantic_hits,
            "message": "Search results are evidence, not a complete inventory. No hits does not prove that a user preference does not exist.",
            "truncated": hits.len() < merged.len(),
            "hits": hits
        }))
    }
}

pub struct MemoryDeleteTool;

#[async_trait]
impl Tool for MemoryDeleteTool {
    fn name(&self) -> &str {
        "memory_delete"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "按 id 从共享长期记忆中删除一条记忆（先用 memory_search 找到 id 再删除）。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "id": { "type": "string", "description": "记忆条目 id，来自 memory_search 的命中结果" } },
            "required": ["id"]
        })
    }
    fn permission(&self) -> &str {
        "ask"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let id = input["id"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("missing required string parameter: id"))?;
        let scopes = &services.memory_scopes;
        let can_delete = if scopes.is_empty() {
            false
        } else {
            services
                .store
                .get_workspace_memory(id)?
                .is_some_and(|entry| {
                    scopes.iter().any(|scope| {
                        scope.scope_type == entry.scope_type && scope.scope_id == entry.scope_id
                    })
                })
        };
        if !can_delete {
            return Ok(json!({ "deleted": false }));
        }
        let deleted = services.store.delete_workspace_memory(id)?;
        Ok(json!({ "deleted": deleted }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry_fixture() -> WorkspaceMemoryEntry {
        WorkspaceMemoryEntry {
            lifecycle: Default::default(),
            id: String::new(),
            scope_type: "user".into(),
            scope_id: "local-user".into(),
            memory_type: "knowledge".into(),
            title: "偏好".into(),
            summary: "用户偏好深色主题".into(),
            details: None,
            tags: vec!["偏好".into()],
            source_conversation_id: None,
            source_session_id: None,
            source_message_ids: Vec::new(),
            source_text: None,
            importance: 0.5,
            confidence: 0.5,
            pinned: false,
            last_used_at: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn derive_memory_title_takes_first_line_and_caps_length() {
        assert_eq!(derive_memory_title("第一行\n第二行"), "第一行");
        let long = "长".repeat(100);
        let title = derive_memory_title(&long);
        assert_eq!(title.chars().count(), TITLE_MAX_CHARS + 1);
        assert!(title.ends_with('…'));
    }

    #[tokio::test]
    async fn memory_add_and_search_roundtrip_through_the_shared_store() {
        let workspace =
            std::env::temp_dir().join(format!("wb-memory-tools-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&workspace).unwrap();
        let store = std::sync::Arc::new(
            worldbase_memory::Store::open(&workspace.join("app.sqlite")).unwrap(),
        );
        let services = tool_services(
            store.clone(),
            vec![worldbase_protocol::types::MemorySearchScopeEntry {
                scope_type: "user".into(),
                scope_id: "account-42".into(),
            }],
        );
        let saved = MemoryAddTool
            .execute(
                serde_json::json!({ "content": "用户喜欢深色主题", "tags": ["偏好"] }),
                &services,
            )
            .await
            .unwrap();
        let id = saved["id"].as_str().unwrap();
        assert_eq!(
            store.get_workspace_memory(id).unwrap().unwrap().scope_id,
            "account-42"
        );

        // The Chinese question now has lexical overlap instead of relying on
        // a scope-wide browse whose top ten entries can omit the preference.
        let result = MemorySearchTool
            .execute(serde_json::json!({ "query": "我喜欢什么" }), &services)
            .await
            .unwrap();
        assert_eq!(result["search_mode"], "keyword");
        assert_eq!(result["hits"][0]["summary"], "用户喜欢深色主题");
        assert_eq!(result["hits"][0]["scope"], "user/account-42");

        let deleted = store.delete_workspace_memory(id).unwrap();
        assert!(deleted);
        std::fs::remove_dir_all(&workspace).ok();
    }

    fn tool_services(
        store: std::sync::Arc<worldbase_memory::Store>,
        scopes: Vec<worldbase_protocol::types::MemorySearchScopeEntry>,
    ) -> ToolServices {
        ToolServices {
            host: std::sync::Arc::new(super::super::HostBridge::new()),
            current_stream: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
            abort: None,
            workspace: std::env::temp_dir(),
            folder_workspace: None,
            target_project_id: None,
            created_project_id: std::sync::Arc::new(std::sync::Mutex::new(None)),
            allowed_mcp_server_ids: None,
            todo_items: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            read_files: std::sync::Arc::new(
                std::sync::Mutex::new(std::collections::HashSet::new()),
            ),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: store.clone(),
            memory_queue: None,
            memory_scopes: scopes,
            skills: std::sync::Arc::new(worldbase_skills::SkillRegistry::new(vec![])),
            scheduler: std::sync::Arc::new(worldbase_scheduler::Scheduler::new(store)),
            mcp: std::sync::Arc::new(worldbase_mcp_client::McpManager::default()),
            projects: std::sync::Arc::new(worldbase_project_runtime::ProjectRuntime::new(
                std::env::temp_dir(),
            )),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: None,
        }
    }

    #[tokio::test]
    async fn memory_add_can_target_only_an_authorized_unambiguous_project() {
        let store = std::sync::Arc::new(
            worldbase_memory::Store::open(std::path::Path::new(":memory:")).unwrap(),
        );
        let mut services = tool_services(
            store.clone(),
            vec![worldbase_protocol::types::MemorySearchScopeEntry {
                scope_type: "user".into(),
                scope_id: "local-user".into(),
            }],
        );
        let input = json!({"scope":"project","content":"Use pnpm"});
        assert!(MemoryAddTool
            .execute(input.clone(), &services)
            .await
            .is_err());
        let project = worldbase_protocol::types::MemorySearchScopeEntry {
            scope_type: "project".into(),
            scope_id: "first".into(),
        };
        services.memory_scopes.push(project.clone());
        let result = MemoryAddTool
            .execute(input.clone(), &services)
            .await
            .unwrap();
        let saved = store
            .get_workspace_memory(result["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(saved.scope_id, "first");
        services
            .memory_scopes
            .push(worldbase_protocol::types::MemorySearchScopeEntry {
                scope_id: "second".into(),
                ..project
            });
        assert!(MemoryAddTool.execute(input, &services).await.is_err());
        assert_eq!(store.list_workspace_memories(10).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn memory_search_never_returns_another_turn_alongside_a_shared_preference() {
        let workspace = std::env::temp_dir().join(format!("wb-memory-{}", uuid::Uuid::new_v4()));
        let store = std::sync::Arc::new(
            worldbase_memory::Store::open(&workspace.join("app.sqlite")).unwrap(),
        );
        let mut legacy = entry_fixture();
        legacy.memory_type = "user_trait".into();
        legacy.source_conversation_id = Some("a".into());
        legacy.source_text = Some("我偏好深色主题。\nAX123 项目代号。".into());
        store.save_workspace_memory(&legacy).unwrap();
        let mut services = tool_services(
            store,
            vec![worldbase_protocol::types::MemorySearchScopeEntry {
                scope_type: "user".into(),
                scope_id: "local-user".into(),
            }],
        );
        services.conversation_id = Some("b".into());
        for input in [
            json!({}),
            json!({"query":null}),
            json!({"query":"[REDACTED_email]"}),
        ] {
            assert!(MemorySearchTool.execute(input, &services).await.is_err());
        }
        let missed = MemorySearchTool
            .execute(json!({"query":"unknown"}), &services)
            .await
            .unwrap();
        assert_eq!(missed["search_mode"], "no_hits");
        assert_eq!(missed["hits"], json!([]));
        for query in ["深色", ""] {
            let result = MemorySearchTool
                .execute(json!({ "query": query }), &services)
                .await
                .unwrap();
            assert_eq!(result["hits"][0]["source_text"], "我偏好深色主题。");
            assert!(!result.to_string().contains("AX123"));
        }
        std::fs::remove_dir_all(&workspace).ok();
    }

    #[tokio::test]
    async fn memory_search_tool_filters_by_run_scopes() {
        let workspace =
            std::env::temp_dir().join(format!("wb-memory-scope-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&workspace).unwrap();
        let store = std::sync::Arc::new(
            worldbase_memory::Store::open(&workspace.join("app.sqlite")).unwrap(),
        );
        let mut in_scope = entry_fixture();
        in_scope.scope_type = "user".into();
        in_scope.scope_id = "local-user".into();
        store.save_workspace_memory(&in_scope).unwrap();
        let mut other_scope = entry_fixture();
        other_scope.scope_type = "project".into();
        other_scope.scope_id = "project_other".into();
        store.save_workspace_memory(&other_scope).unwrap();

        let services = tool_services(
            store,
            vec![worldbase_protocol::types::MemorySearchScopeEntry {
                scope_type: "user".into(),
                scope_id: "local-user".into(),
            }],
        );
        let result = MemorySearchTool
            .execute(serde_json::json!({ "query": "深色" }), &services)
            .await
            .unwrap();
        let hits = result["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["scope"], "user/local-user");
        std::fs::remove_dir_all(&workspace).ok();
    }

    #[tokio::test]
    async fn memory_search_does_not_treat_empty_scopes_as_unrestricted() {
        let workspace =
            std::env::temp_dir().join(format!("wb-memory-no-scope-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&workspace).unwrap();
        let store = std::sync::Arc::new(
            worldbase_memory::Store::open(&workspace.join("app.sqlite")).unwrap(),
        );
        store.save_workspace_memory(&entry_fixture()).unwrap();
        let services = tool_services(store.clone(), Vec::new());
        let result = MemorySearchTool
            .execute(serde_json::json!({ "query": "偏好" }), &services)
            .await
            .unwrap();
        assert_eq!(result["search_mode"], "no_scopes");
        assert!(result["hits"].as_array().unwrap().is_empty());
        let entry = store.save_workspace_memory(&entry_fixture()).unwrap();
        let deleted = MemoryDeleteTool
            .execute(serde_json::json!({ "id": entry.id }), &services)
            .await
            .unwrap();
        assert_eq!(deleted["deleted"], false);
        std::fs::remove_dir_all(&workspace).ok();
    }
}
