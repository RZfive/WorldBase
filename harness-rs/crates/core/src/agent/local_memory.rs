//! Local chat memory is tied to one run, independent of the lifetime of its UI.
//! Only caller-supplied user text, accepted corrections and completed tool names
//! feed the existing memory engine. Files, model prose and older turns do not.
use serde_json::json;
use worldbase_memory::Store;
use worldbase_protocol::types::{AgentDefinition, ChatRunContext, MemoryScopeRef};

#[derive(Default)]
pub(super) struct TurnMemory {
    active: bool,
    messages: Vec<String>,
    tools: Vec<String>,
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

    pub(super) fn record_user(&mut self, text: &str) {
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
        if self.messages.is_empty() {
            return;
        }
        let policy = agent.map(|a| {
            json!({
                "memoryWritePolicy": a.memory_write_policy,
                "skillIds": a.skill_ids,
                "name": a.name,
            })
        });
        if store
            .ingest_workspace_memories(&json!({
                "scopes": context.memory_scopes,
                "userMessages": self.messages,
                "toolNames": self.tools,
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
