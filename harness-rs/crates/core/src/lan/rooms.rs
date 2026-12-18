//! Read-only view of opt-in desktop Agent Workspace rooms. A request never
//! opens a room or loads a member's private conversation. The LAN channel
//! translates grant-scoped tickets into native room ids before calling here.
use super::{dispatcher, lock, Hub};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use worldbase_lan::channel::task_link::ROOM_PAGE_SIZE;
use worldbase_protocol::types::{AgentGroupDefinition, Role};

fn roster(group: &AgentGroupDefinition) -> impl Iterator<Item = &String> {
    let mut seen = HashSet::new();
    std::iter::once(&group.coordinator_agent_id)
        .chain(group.member_agent_ids.iter())
        .filter(move |id| !id.is_empty() && seen.insert(*id))
}

pub(super) fn catalog(hub: &Hub) -> Result<Value, String> {
    let groups = dispatcher::agent_group_definitions(hub).map_err(|e| e.message)?;
    let mut rows = Vec::with_capacity(groups.len());
    for group in groups.into_iter().rev() {
        let id = dispatcher::native_room_id(&group);
        let running = lock(&hub.runs).contains_key(&id);
        let count = roster(&group).count() + group.local_workers.len();
        rows.push(json!({"id":id, "title":group.name, "count":count, "running":running}));
    }
    rows.sort_by_key(|row| row["running"] != true);
    Ok(Value::Array(rows))
}

pub(super) fn history(hub: &Hub, payload: &Value) -> Result<Value, String> {
    let id = payload["id"].as_str().ok_or("missing room")?;
    let Some(group) = dispatcher::agent_group_definitions(hub)
        .map_err(|e| e.message)?
        .into_iter()
        .find(|g| dispatcher::native_room_id(g) == id)
    else {
        // A cleared/deleted context invalidates tickets on the next read.
        return Ok(Value::Null);
    };
    let conversation = dispatcher::group_conversation_id(id);
    let meta = hub
        .store
        .get_conversation(&conversation)
        .map_err(|e| e.to_string())?;
    if meta.as_ref().is_some_and(|c| c.agent_id.is_some()) {
        return Ok(Value::Null);
    }
    let agents = hub
        .store
        .list_agents()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|a| (a.id, a.name))
        .collect::<HashMap<_, _>>();
    let members = roster(&group)
        .map(|id| {
            agents
                .get(id)
                .cloned()
                .unwrap_or_else(|| "已移除的助手".to_owned())
        })
        .chain(group.local_workers.iter().map(|w| w.role.clone()))
        .collect::<Vec<_>>();
    let before = payload["before"].as_i64().unwrap_or(i64::MAX);
    let rows = hub
        .store
        .list_messages_before(&conversation, ROOM_PAGE_SIZE as u32 + 1, before)
        .map_err(|e| e.to_string())?;
    let more = rows.len() > ROOM_PAGE_SIZE;
    let rows = &rows[usize::from(more)..];
    let next = more.then(|| rows[0].id);
    let messages = rows
        .iter()
        .filter_map(|row| {
            let (mut member, body) = dispatcher::group_history_content(&row.role, &row.content);
            let text = match row.role {
                Role::User => body.to_owned(),
                Role::Assistant => {
                    member.get_or_insert_with(|| "助手".into());
                    worldbase_group::GroupEngine::sanitize_member_output(body)
                }
                _ => return None,
            };
            if text.trim().is_empty() {
                return None;
            }
            let mut chars = text.chars();
            let bounded = chars.by_ref().take(6000).collect::<String>();
            Some(
                json!({"member":member, "text":bounded, "time":row.created_at,
            "truncated":chars.next().is_some()}),
            )
        })
        .collect::<Vec<_>>();
    let running = lock(&hub.runs).contains_key(id);
    Ok(
        json!({"title":group.name, "members":members, "running":running,
        "messages":messages, "before":next}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use worldbase_memory::Store;
    use worldbase_protocol::types::ChatMessage;

    #[test]
    fn only_current_public_room_lines_sync_with_the_native_catalog() {
        let home = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&home.path().join("app.sqlite")).unwrap());
        let hub = Hub::new_with_plugins_root(
            home.path().into(),
            store.clone(),
            home.path().join("plugins"),
        )
        .unwrap();
        let mut group = json!({
            "id":"test", "name":"审稿", "coordinatorAgentId":"reviewer",
            "memberAgentIds":["reviewer","helper"], "workspaceRoot":"/private/path",
            "description":"private prompt"
        });
        store.set_agent_groups_setting(&[group.clone()]).unwrap();
        for (id, name) in [("reviewer", "主编"), ("helper", "校对")] {
            let agent = serde_json::from_value(
                json!({"id":id,"name":name,"systemPrompt":"private prompt"}),
            )
            .unwrap();
            store.upsert_agent(&agent).unwrap();
        }
        let rooms = catalog(&hub).unwrap();
        assert_eq!(rooms[0]["id"], "room-test");
        assert_eq!(rooms[0]["count"], 2);
        assert!(!rooms.to_string().contains("private"));
        let room = json!({"id":"room-test"});
        assert!(history(&hub, &room).unwrap()["messages"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(store.list_conversations(10).unwrap().is_empty());
        let parent = "group-room-test";
        store.ensure_conversation(parent, "审稿", None).unwrap();
        let add = |role, text: String| {
            store
                .append_message(
                    parent,
                    &ChatMessage {
                        id: 0,
                        role,
                        content: text,
                        created_at: None,
                        parts: vec![],
                        tool_calls: vec![],
                        tool_results: vec![],
                    },
                )
                .unwrap();
        };
        for i in 0..ROOM_PAGE_SIZE {
            add(Role::User, format!("消息{i}"));
        }
        add(
            Role::Assistant,
            "[[worldbase-group-member]]{\"name\":\"校对\"}\n**已检查**\n[board] tasks|add|private"
                .into(),
        );
        let first = history(&hub, &room).unwrap();
        assert_eq!(first["members"], json!(["主编", "校对"]));
        let last = first["messages"].as_array().unwrap().last().unwrap();
        assert_eq!(last["member"], "校对");
        assert_eq!(last["text"], "**已检查**");
        assert!(!first.to_string().contains("private"));
        let older = history(&hub, &json!({"id":"room-test","before":first["before"]})).unwrap();
        assert_eq!(older["messages"].as_array().unwrap().len(), 1);
        assert_eq!(older["messages"][0]["text"], "消息0");
        assert!(older["before"].is_null());

        // Even an overlapping old group name cannot expose a member session.
        store
            .ensure_conversation("group-room-test-helper", "private", Some("helper"))
            .unwrap();
        store
            .set_agent_groups_setting(&[json!({"id":"test-helper","name":"旧群"})])
            .unwrap();
        assert!(history(&hub, &json!({"id":"room-test-helper"}))
            .unwrap()
            .is_null());
        group["roomContextId"] = json!("replaced");
        store.set_agent_groups_setting(&[group]).unwrap();
        assert!(history(&hub, &room).unwrap().is_null());
    }
}
