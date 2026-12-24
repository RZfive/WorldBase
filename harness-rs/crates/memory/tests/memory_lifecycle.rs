use serde_json::json;
use std::path::Path;
use worldbase_memory::Store;
use worldbase_protocol::types::{WorkspaceMemoryEntry as Entry, WorkspaceMemorySearchOptions};

fn store() -> Store {
    Store::open(Path::new(":memory:")).unwrap()
}

fn ingest(store: &Store, session: &str, messages: &[&str]) -> Vec<Entry> {
    store
        .ingest_workspace_memories(&json!({
            "scopes":[{"scopeType":"user","scopeId":"u"}],
            "sourceSessionId":session,
            "userMessages":messages
        }))
        .unwrap()
}

fn recall(store: &Store, query: &str) -> Vec<Entry> {
    let opts: WorkspaceMemorySearchOptions = serde_json::from_value(json!({
        "scopes":[{"scopeType":"user","scopeId":"u"}],"query":query,"limit":1000
    }))
    .unwrap();
    store.recall_workspace_memories(&opts).unwrap()
}

#[test]
fn corrections_replace_projection_without_reinforcing_stale_values() {
    let s = store();
    let a = ingest(&s, "1", &["我喜欢吃苹果。", "我喜欢吃苹果。"]).remove(0);
    let again = ingest(&s, "1", &["我喜欢吃苹果。"]).remove(0);
    assert_eq!(again.lifecycle.evidence_count, 1);
    let b = ingest(&s, "2", &["我喜欢吃苹果。"]).remove(0);
    assert_eq!(b.lifecycle.evidence_count, 2);
    assert_eq!(b.created_at, a.created_at);
    assert_eq!(b.lifecycle.origin, "automatic");
    assert!(b.lifecycle.last_confirmed_at.is_some());
    let c = ingest(&s, "3", &["我喜欢吃苹果。", "我不喜欢吃苹果。"]).remove(0);
    assert_eq!(c.id, a.id);
    assert_eq!(c.lifecycle.evidence_count, 1);
    assert_eq!(c.source_text.as_deref(), Some("我不喜欢吃苹果。"));
    assert_eq!(recall(&s, "苹果"), vec![c.clone()]);
    assert_eq!(s.list_embedding_documents().unwrap().len(), 1);
    assert!(s
        .get_embedding_document("memory", &a.id)
        .unwrap()
        .unwrap()
        .embedding_text
        .contains("不喜欢"));
    ingest(
        &s,
        "4",
        &["以后默认用中文回复。", "以后用英文回复。", "以后叫我小林。"],
    );
    assert!(recall(&s, "中文").is_empty());
    assert_eq!(recall(&s, "英文").len(), 1);
    assert_eq!(recall(&s, "小林").len(), 1);
}

#[test]
fn manual_correction_is_visible_and_old_edit_cannot_resurrect_deleted_entry() {
    let s = store();
    let mut e = ingest(&s, "1", &["我喜欢喝茶。"]).remove(0);
    let old = e.updated_at.clone();
    s.mark_memory_used(&[e.id.clone()]).unwrap();
    let read = s.get_workspace_memory(&e.id).unwrap().unwrap();
    assert!(read.last_used_at.is_some());
    assert_eq!(read.lifecycle.evidence_count, 1);
    assert_eq!(read.updated_at, old);
    e.title = "饮食偏好".into();
    e.summary = "用户不喜欢喝茶".into();
    let edited = s.edit_workspace_memory(&e, Some(&old)).unwrap();
    assert_ne!(old, edited.updated_at);
    assert!(edited.last_used_at.is_none() && edited.source_text.is_none());
    assert_eq!(edited.lifecycle.origin, "manual");
    assert_eq!(recall(&s, "喝茶")[0].summary, e.summary);
    ingest(&s, "2", &["我喜欢喝茶。"]);
    assert_eq!(recall(&s, "喝茶"), vec![edited.clone()]);
    assert!(s.edit_workspace_memory(&e, Some(&old)).is_err());
    s.delete_workspace_memory(&e.id).unwrap();
    assert!(s
        .edit_workspace_memory(&edited, Some(&edited.updated_at))
        .is_err());
    assert!(recall(&s, "喝茶").is_empty());
}

#[test]
fn pins_survive_automatic_learning_and_version_checks_include_pin_changes() {
    let s = store();
    let e = ingest(&s, "1", &["我喜欢咖啡。"]).remove(0);
    s.pin_workspace_memory(&e.id, true).unwrap();
    assert!(s.edit_workspace_memory(&e, Some(&e.updated_at)).is_err());
    ingest(&s, "2", &["我喜欢咖啡。"]);
    ingest(&s, "3", &["我不喜欢咖啡。"]);
    let revised = s.get_workspace_memory(&e.id).unwrap().unwrap();
    assert!(revised.pinned);
    assert_eq!(revised.lifecycle.evidence_count, 2);
    assert_eq!(revised.summary, e.summary);
}

#[test]
fn noisy_steps_are_bounded_without_removing_confirmed_facts_or_leaving_indexes() {
    let s = store();
    let step = |n| {
        s.ingest_workspace_memories(&json!({
            "scopes":[{"scopeType":"agent","scopeId":"a"}],
            "userMessages":["继续"], "toolNames":["read_file","read_file",format!("write_{n}")],
        }))
        .unwrap()
        .remove(0)
    };
    let pinned = step(1);
    s.pin_workspace_memory(&pinned.id, true).unwrap();
    let repeated = step(2);
    step(2);
    let evicted = step(3);
    for i in 4..160 {
        step(i);
    }
    assert!(s.get_workspace_memory(&pinned.id).unwrap().unwrap().pinned);
    assert!(s.get_workspace_memory(&repeated.id).unwrap().is_some());
    assert!(s.get_workspace_memory(&evicted.id).unwrap().is_none());
    assert!(s
        .get_embedding_document("memory", &evicted.id)
        .unwrap()
        .is_none());
    assert_eq!(s.list_embedding_documents().unwrap().len(), 49);
    assert_eq!(s.list_workspace_memories(1000).unwrap().len(), 49);
    assert!(s
        .ingest_workspace_memories(&json!({
            "scopes":[{"scopeType":"agent","scopeId":"a"}],
            "toolNames":["memory_search","memory_delete","read_file","read_file"]
        }))
        .unwrap()
        .is_empty());
}

#[test]
fn per_scope_budget_keeps_other_agents_and_strong_evidence() {
    let s = store();
    let first = ingest(&s, "first", &["我喜欢绿茶。", "以后用中文回复。"]);
    ingest(&s, "second", &["我喜欢绿茶。"]);
    for i in 0..275 {
        ingest(&s, &i.to_string(), &[&format!("我喜欢读第{i}本书。")]);
    }
    let rows = recall(&s, "");
    assert_eq!(rows.len(), 256);
    for e in first {
        assert!(rows.iter().any(|r| r.id == e.id));
    }
    let oversized: Entry = serde_json::from_value(json!({
        "scopeType":"user","scopeId":"u","summary":"书".repeat(6000)
    }))
    .unwrap();
    assert!(s.save_workspace_memory(&oversized).is_err());
    assert_eq!(s.list_embedding_documents().unwrap().len(), 256);
}

#[test]
fn explicit_project_conventions_require_the_project_and_policy() {
    let s = store();
    let mut req = json!({
        "scopes":[{"scopeType":"project","scopeId":"one"},{"scopeType":"user","scopeId":"u"}],
        "userMessages":["请记住这个项目必须使用 pnpm。","如果本项目使用 yarn。","请记住本项目使用密码是123456。"],
        "finalAssistantText":"项目使用 npm。"
    });
    let saved = s.ingest_workspace_memories(&req).unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].scope_id, "one");
    assert_eq!(
        saved[0].source_text.as_deref(),
        Some("请记住这个项目必须使用 pnpm。")
    );
    assert!(recall(&s, "pnpm").is_empty());
    req["agent"] = json!({"memoryWritePolicy":{"allowKnowledge":false}});
    assert!(s.ingest_workspace_memories(&req).unwrap().is_empty());
}

#[test]
fn tool_saves_are_deduplicated_scoped_and_cannot_write_secrets() {
    let s = store();
    let mut e: Entry = serde_json::from_value(json!({
        "scopeType":"project","scopeId":"a","title":"部署","summary":"使用 pnpm"
    }))
    .unwrap();
    let a = s.save_tool_memory(&e).unwrap();
    assert_eq!(s.save_tool_memory(&e).unwrap(), a);
    assert_eq!(a.lifecycle.origin, "tool");
    e.scope_id = "b".into();
    assert_ne!(a.id, s.save_tool_memory(&e).unwrap().id);
    e.summary = "api_key=sk-fakeprivate123".into();
    assert!(s.save_tool_memory(&e).is_err());
    assert_eq!(s.list_embedding_documents().unwrap().len(), 2);
}

#[test]
fn tool_echo_then_completed_turn_has_one_fact_and_no_fabricated_evidence() {
    let s = store();
    let e: Entry =
        serde_json::from_value(json!({"scopeId":"u","summary":"以后用中文回复。"})).unwrap();
    let saved = s.save_tool_memory(&e).unwrap();
    assert!(saved.source_text.is_none());
    let fact = ingest(&s, "1", &["以后用中文回复。"]).remove(0);
    assert_eq!(fact.id, saved.id);
    assert_eq!(fact.source_text.as_deref(), Some("以后用中文回复。"));
    assert_eq!(fact.lifecycle.evidence_count, 1);
    assert_eq!(s.list_embedding_documents().unwrap().len(), 1);
}

#[test]
fn clarification_links_are_scoped_and_never_fabricate_a_quote() {
    let s = store();
    for (scope, conversation, summary) in [
        ("u", "one", "Owen: What did you name the puppy?"),
        ("u", "one", "Elsa: Jasper!"),
        ("u", "two", "Owen: What did you name the puppy?"),
        ("v", "two", "Elsa: Private"),
        ("u", "two", "Owen: What did you name the puppy?"),
        ("u", "three", "Nico: A different conversation"),
    ] {
        let e: Entry = serde_json::from_value(json!({
            "scopeId":scope,"sourceConversationId":conversation,"summary":summary
        }))
        .unwrap();
        s.save_workspace_memory(&e).unwrap();
    }
    let hits = recall(&s, "What did Elsa name the puppy?");
    assert_eq!(hits[0].summary, "Elsa: Jasper!");
    assert!(hits[0].source_text.is_none());
    assert!(!hits
        .iter()
        .any(|e| e.scope_id != "u" || e.summary.contains("different")));
    assert!(recall(&s, "quantum").is_empty());
}

#[test]
fn search_understands_inflections_but_does_not_confuse_unrelated_prefixes() {
    let s = store();
    for summary in ["I baked a pie.", "The local bakery is open."] {
        let e: Entry = serde_json::from_value(json!({"scopeId":"u","summary":summary})).unwrap();
        s.save_workspace_memory(&e).unwrap();
    }
    let hits = recall(&s, "baking");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].summary, "I baked a pie.");
}

#[test]
fn editing_only_the_title_keeps_an_explicit_language_default() {
    let s = store();
    let mut entry = ingest(&s, "1", &["以后用中文回复。"]).remove(0);
    entry.title = "语言偏好".into();
    let saved = s.save_workspace_memory(&entry).unwrap();
    let rows = s
        .recall_communication_preferences(&[worldbase_protocol::types::MemorySearchScopeEntry {
            scope_type: "user".into(),
            scope_id: "u".into(),
        }])
        .unwrap();
    assert_eq!(rows, vec![saved]);
}
