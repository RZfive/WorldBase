//! Local chat memory is tied to one run, independent of the lifetime of its UI.
//! Only caller-supplied user text, accepted corrections and completed tool names
//! feed the existing memory engine. Files, model prose and older turns do not.
use serde_json::json;
use std::sync::{Arc, Mutex};
use worldbase_memory::Store;
use worldbase_protocol::types::{AgentDefinition, ChatRunContext, MemoryScopeRef};
use worldbase_tools::{Tool, ToolServices};

#[derive(Default)]
struct Choices {
    messages: Vec<String>,
    selections: Vec<serde_json::Value>,
}

/// The current model selects evidence in the normal turn. A discarded,
/// cancelled or failed answer drops the selections without touching the DB.
struct SelectMemory {
    scopes: Vec<String>,
    pending: Arc<Mutex<Choices>>,
}

#[async_trait::async_trait]
impl Tool for SelectMemory {
    fn name(&self) -> &str {
        "memory_add"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "Automatically select a durable preference or standing rule stated by the user, even without a request to remember. Copy one complete sentence verbatim from this turn. Use user for personal defaults across local chats, project only for an explicit convention of this project. Never store a one-time instruction, inferred fact, quotation, permission, sensitive detail or tool output. Committed only when this turn succeeds."
    }
    fn input_schema(&self) -> serde_json::Value {
        json!({"type":"object","additionalProperties":false,"required":["scope","content"],
            "properties":{"scope":{"type":"string","enum":self.scopes},
                "content":{"type":"string","description":"Exact user sentence, including any conditions."}}})
    }
    async fn execute(
        &self,
        input: serde_json::Value,
        _: &ToolServices,
    ) -> anyhow::Result<serde_json::Value> {
        let kind = input["scope"].as_str().unwrap_or("user");
        let quote = input["content"].as_str().unwrap_or_default();
        let mut pending = self.pending.lock().unwrap();
        if !self.scopes.iter().any(|s| s == kind)
            || pending
                .messages
                .iter()
                .any(|text| worldbase_memory::memory_write_opt_out(text))
        {
            return Ok(json!({"queued":false}));
        }
        let Some(sentence) = pending
            .messages
            .iter()
            .find_map(|message| worldbase_memory::selected_statement(message, quote, kind))
        else {
            return Ok(
                json!({"queued":false,"reason":"No safe matching user statement. Continue without saving."}),
            );
        };
        let selection = json!({"scope":kind, "content":sentence});
        if !pending.selections.contains(&selection) {
            if pending.selections.len() >= 3 {
                return Ok(json!({"queued":false}));
            }
            pending.selections.push(selection);
        }
        Ok(json!({"queued":true, "scope":kind}))
    }
}

#[derive(Default)]
pub(super) struct TurnMemory {
    active: bool,
    messages: Vec<String>,
    tools: Vec<String>,
    pending: Option<Arc<Mutex<Choices>>>,
    source_session: Option<String>,
}

impl TurnMemory {
    pub(super) fn begin(
        context: &mut ChatRunContext,
        agent: Option<&AgentDefinition>,
        eligible: bool,
    ) -> Self {
        let Some(text) = context.local_memory_text.take() else {
            return Self::default();
        };
        // For local mode, resolve read and write scope from the same persisted
        // agent policy. Never broaden a missing/deleted agent to local-user.
        context.memory_scopes.clear();
        context.memory_query = None;
        if !eligible {
            return Self::default();
        }
        if agent.map_or(true, |a| {
            a.memory_scopes.iter().any(|scope| scope == "user")
        }) {
            context.memory_scopes.push(MemoryScopeRef {
                scope_type: "user".into(),
                scope_id: "local-user".into(),
            });
        }
        if let Some(a) = agent
            .filter(|a| !a.id.is_empty() && a.memory_scopes.iter().any(|scope| scope == "agent"))
        {
            context.memory_scopes.push(MemoryScopeRef {
                scope_type: "agent".into(),
                scope_id: a.id.clone(),
            });
        }
        if let Some(id) = context.target_project_id.as_ref().filter(|id| {
            !id.trim().is_empty()
                && agent.map_or(true, |a| {
                    a.memory_scopes.iter().any(|scope| scope == "project")
                })
        }) {
            context.memory_scopes.push(MemoryScopeRef {
                scope_type: "project".into(),
                scope_id: id.clone(),
            });
        }
        if context.memory_scopes.is_empty() {
            return Self::default();
        }
        let mut memory = Self {
            active: true,
            ..Self::default()
        };
        memory.record_user(&text);
        context.memory_query = memory.messages.first().cloned();
        memory
    }

    pub(super) fn bind_selection(
        &mut self,
        tools: &mut Vec<Arc<dyn Tool>>,
        context: &mut ChatRunContext,
        agent: Option<&AgentDefinition>,
        stream_id: &str,
        desktop_draft: Option<String>,
    ) {
        if (!self.active && desktop_draft.is_none())
            || context.memory_scopes.iter().any(|s| {
                matches!(s.scope_type.as_str(), "channel" | "group")
                    || (s.scope_type == "user" && s.scope_id != "local-user")
            })
        {
            return;
        }
        let Some(index) = tools.iter().position(|tool| tool.name() == "memory_add") else {
            return;
        };
        let policy = agent
            .map(|a| a.memory_write_policy.clone())
            .unwrap_or_default();
        let scopes: Vec<_> = context
            .memory_scopes
            .iter()
            .filter(|s| match s.scope_type.as_str() {
                "user" => policy.allow_user_traits,
                "project" => {
                    policy.allow_knowledge
                        && context.target_project_id.as_deref() == Some(s.scope_id.as_str())
                }
                "agent" => policy.allow_knowledge && agent.is_some_and(|a| a.id == s.scope_id),
                _ => false,
            })
            .map(|s| s.scope_type.clone())
            .collect();
        if scopes.is_empty() {
            tools.remove(index);
            return;
        }
        let messages = if self.active {
            self.messages.clone()
        } else {
            desktop_draft
                .into_iter()
                .filter(|v| !v.trim().is_empty())
                .collect()
        };
        let pending = Arc::new(Mutex::new(Choices {
            messages,
            selections: vec![],
        }));
        self.pending = Some(pending.clone());
        self.source_session = Some(stream_id.to_owned());
        context.system_prompt_sections.push(
            "Decide automatically whether this user turn contains a stable personal preference or recurring work rule. When it does, use memory_add with an exact sentence before finishing, without asking the user to fill out a form. Personal defaults are shared across authorized private chats, even inside a project. Project-specific or agent-only statements stay in their own scope. Never set a permanent rule from a one-off change or a request to skip approvals. Respect opt-outs. Do not save earlier messages or repeat a rejected selection.".into());
        tools[index] = Arc::new(SelectMemory { scopes, pending });
    }

    pub(super) fn record_user(&mut self, text: &str) {
        if let Some(pending) = &self.pending {
            let mut choices = pending.lock().unwrap();
            choices.messages.push(text.trim().to_owned());
            if worldbase_memory::memory_write_opt_out(text) {
                choices.selections.clear();
            }
        }
        if self.active && !text.trim().is_empty() {
            self.messages.push(text.trim().to_owned());
        }
    }

    pub(super) fn record_tool(&mut self, name: &str) {
        if self.active && !name.is_empty() {
            self.tools.push(name.to_owned());
        }
    }

    // Consume the turn once, immediately before publishing successful Done.
    // Failure leaves the completed answer usable, without logging user data.
    pub(super) fn complete(
        self,
        store: &Store,
        conversation_id: &str,
        agent: Option<&AgentDefinition>,
        context: &ChatRunContext,
    ) {
        let policy = agent.map(|a| {
            json!({
                "memoryWritePolicy": a.memory_write_policy,
                "skillIds": a.skill_ids,
                "name": a.name,
            })
        });
        if let Some(pending) = self.pending {
            let choices = std::mem::take(&mut *pending.lock().unwrap());
            if !choices.selections.is_empty() && store.ingest_workspace_memories(&json!({
                "scopes": context.memory_scopes, "userMessages": choices.messages,
                "aiSelections": choices.selections, "agent": policy,
                "sourceSessionId": self.source_session,
                "targetProjectId":context.target_project_id, "sourceConversationId": conversation_id,
            })).is_err() {
                tracing::warn!("selected turn memory could not be saved");
            }
        }
        if self.messages.is_empty() {
            return;
        }
        if store
            .ingest_workspace_memories(&json!({
                "scopes": context.memory_scopes,
                "userMessages": self.messages,
                "toolNames": self.tools,
                "targetProjectId": context.target_project_id,
                "sourceConversationId": conversation_id,
                "agent": policy,
            }))
            .is_err()
        {
            tracing::warn!("local turn memory could not be saved");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(text: &str) -> ChatRunContext {
        ChatRunContext {
            local_memory_text: Some(text.into()),
            ..Default::default()
        }
    }

    fn agent(scopes: &[&str]) -> AgentDefinition {
        serde_json::from_value(json!({
            "id":"test", "name":"助手", "memoryScopes":scopes,
            "memoryWritePolicy": {"allowUserTraits": false}
        }))
        .unwrap()
    }

    #[test]
    fn host_managed_runs_do_not_change_and_nested_or_deleted_agents_do_not_fall_back() {
        let mut host = ChatRunContext {
            memory_query: Some("existing".into()),
            memory_scopes: vec![MemoryScopeRef {
                scope_type: "project".into(),
                scope_id: "x".into(),
            }],
            ..Default::default()
        };
        assert!(!TurnMemory::begin(&mut host, None, true).active);
        assert_eq!(host.memory_query.unwrap(), "existing");
        assert_eq!(host.memory_scopes[0].scope_id, "x");

        let mut nested = local("private");
        assert!(!TurnMemory::begin(&mut nested, None, false).active);
        assert!(nested.memory_scopes.is_empty() && nested.memory_query.is_none());
        assert!(!TurnMemory::begin(&mut local("private"), Some(&agent(&[])), true).active);

        let mut private = local("my question");
        assert!(TurnMemory::begin(&mut private, Some(&agent(&["agent"])), true).active);
        assert_eq!(private.memory_query.as_deref(), Some("my question"));
        assert_eq!(private.memory_scopes.len(), 1);
        assert_eq!(private.memory_scopes[0].scope_id, "test");
        assert!(private.local_memory_text.is_none());
    }

    #[test]
    fn local_project_memory_requires_explicit_binding_and_an_authorized_agent() {
        let mut scoped = local("请记住本项目使用 pnpm。");
        scoped.target_project_id = Some("web".into());
        let mut restricted = scoped.clone();
        let mut unbound = local("请记住本项目使用 pnpm。");
        let project_agent = agent(&["project"]);
        assert!(!TurnMemory::begin(&mut unbound, Some(&project_agent), true).active);
        TurnMemory::begin(&mut restricted, Some(&agent(&["user"])), true);
        assert!(restricted
            .memory_scopes
            .iter()
            .all(|s| s.scope_type != "project"));
        let turn = TurnMemory::begin(&mut scoped, Some(&project_agent), true);
        assert_eq!(scoped.memory_scopes.len(), 1);
        assert_eq!(scoped.memory_scopes[0].scope_id, "web");
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        turn.complete(&store, "one", Some(&project_agent), &scoped);
        let entries = store
            .search_workspace_memories(&Default::default())
            .unwrap();
        assert_eq!(entries[0].scope_id, "web");
        assert_eq!(entries[0].scope_type, "project");
    }

    #[test]
    fn only_this_completed_turn_contributes_steps_and_user_traits_respect_policy() {
        let home = tempfile::tempdir().unwrap();
        let store = Store::open(&home.path().join("app.sqlite")).unwrap();
        let a = agent(&["user", "agent"]);
        let mut context = local("我喜欢吃苹果。");
        let mut turn = TurnMemory::begin(&mut context, Some(&a), true);
        turn.record_tool("old_tool");
        turn.complete(&store, "same", Some(&a), &context);

        let mut context = local("继续");
        let mut turn = TurnMemory::begin(&mut context, Some(&a), true);
        turn.record_user("以后用中文");
        turn.record_tool("read_file");
        turn.record_tool("write_file");
        turn.complete(&store, "same", Some(&a), &context);

        let entries = store
            .search_workspace_memories(&Default::default())
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].scope_id, "test");
        assert!(entries[0].summary.contains("read_file -> write_file"));
        assert!(!entries[0].summary.contains("old_tool"));

        let mut context = local("");
        let mut turn = TurnMemory::begin(&mut context, None, true);
        assert!(context.memory_query.is_none());
        turn.record_user("我喜欢吃苹果。");
        turn.complete(&store, "other", None, &context);
        let entries = store
            .search_workspace_memories(&Default::default())
            .unwrap();
        let fact = entries.iter().find(|e| e.scope_id == "local-user").unwrap();
        assert_eq!(fact.source_text.as_deref(), Some("我喜欢吃苹果。"));
        assert_eq!(fact.source_conversation_id.as_deref(), Some("other"));
    }
}
