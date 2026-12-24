//! Revoke only the exact non-pinned, corroborated auto default requested.
use serde_json::json;
use std::path::Path;
use worldbase_memory::{filter_current_corrections, Store};
use worldbase_protocol::types::WorkspaceMemoryEntry;

fn ingest(store: &Store, id: &str, messages: &[&str]) -> Vec<WorkspaceMemoryEntry> {
    store
        .ingest_workspace_memories(&json!({
            "scopes":[{"scopeType":"user","scopeId":id}], "userMessages":messages
        }))
        .unwrap()
}

#[test]
fn opt_out_blocks_the_whole_turn_including_project_steps_and_later_steering() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for messages in [
        vec!["我喜欢喝茶。不要把这个保存到记忆里。"],
        vec!["我喜欢喝茶。不要把这件事记下来。"],
        vec![
            "我喜欢喝茶。",
            "请记住本项目使用 pnpm。",
            "别把这些信息写入记忆。",
        ],
        vec!["I prefer tea.", "Please don't permanently remember this."],
    ] {
        assert!(s
            .ingest_workspace_memories(&json!({
                "scopes":[{"scopeType":"user","scopeId":"u"},{"scopeType":"project","scopeId":"p"}],
                "userMessages":messages, "toolNames":["read_file","write_file"]
            }))
            .unwrap()
            .is_empty());
    }
    assert!(s.list_workspace_memories(10).unwrap().is_empty());
    assert!(s.list_embedding_documents().unwrap().is_empty());
}

#[test]
fn negative_defaults_are_filtered_immediately_then_removed_only_for_the_target_user() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for (positive, revoke) in [
        ("以后叫我小林。", "以后不要叫我小林了。"),
        ("以后用中文回复。", "以后不要再用中文回复了。"),
        ("以后回复简洁一点。", "以后别回复得这么简洁。"),
        ("Please call me Alex.", "Don't call me Alex anymore."),
    ] {
        let e = ingest(&s, "u", &[positive]).remove(0);
        let other = ingest(&s, "v", &[positive]).remove(0);
        let mut prompt = vec![e.clone()];
        filter_current_corrections(revoke, &mut prompt);
        assert!(prompt.is_empty(), "{revoke}");
        assert!(ingest(&s, "u", &[revoke]).is_empty());
        assert!(s.get_workspace_memory(&e.id).unwrap().is_none());
        assert!(s.get_embedding_document("memory", &e.id).unwrap().is_none());
        assert!(s.get_workspace_memory(&other.id).unwrap().is_some());
        assert!(ingest(&s, "u", &[positive, revoke]).is_empty());
        assert_eq!(ingest(&s, "u", &[revoke, positive]).len(), 1);
    }
}

#[test]
fn no_implicit_revocation_of_manual_pinned_ambiguous_or_unauthorized_defaults() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let observed = ingest(&s, "u", &["以后叫我小林。"]).remove(0);
    let revoke = "以后不要叫我小林了。";
    for text in [
        "同事说：“以后不要叫我小林了。”",
        "同事说，\n以后不要叫我小林了。",
        "以后不要再叫我小林了？",
        "这次别再叫我小林了。",
        "以后不要叫我小张了。",
        "如果以后不要叫我小林了。",
    ] {
        ingest(&s, "u", &[text]);
        assert!(
            s.get_workspace_memory(&observed.id).unwrap().is_some(),
            "{text}"
        );
    }
    for mut request in [
        json!({"agent":{"memoryWritePolicy":{"allowUserTraits":false}}}),
        json!({"sourceSessionId":"im_binding_user"}),
        json!({"scopes":[{"scopeType":"user","scopeId":"u"},{"scopeType":"group","scopeId":"g"}]}),
        json!({"scopes":[{"scopeType":"user","scopeId":"u"},{"scopeType":"user","scopeId":"v"}]}),
        json!({"scopes":[]}),
    ] {
        if request.get("scopes").is_none() {
            request["scopes"] = json!([{"scopeType":"user","scopeId":"u"}]);
        }
        request["userMessages"] = json!([revoke]);
        s.ingest_workspace_memories(&request).unwrap();
        assert!(s.get_workspace_memory(&observed.id).unwrap().is_some());
    }
    s.pin_workspace_memory(&observed.id, true).unwrap();
    ingest(&s, "u", &[revoke]);
    assert!(
        s.get_workspace_memory(&observed.id)
            .unwrap()
            .unwrap()
            .pinned
    );
    let manual = ingest(&s, "v", &["以后叫我小林。"]).remove(0);
    s.save_workspace_memory(&manual).unwrap();
    ingest(&s, "v", &[revoke]);
    assert_eq!(
        s.get_workspace_memory(&manual.id)
            .unwrap()
            .unwrap()
            .lifecycle
            .origin,
        "manual"
    );
}

#[tokio::test]
async fn revoked_auto_default_is_removed_from_fts_queue_and_vector_index() {
    use std::sync::Arc;
    use worldbase_memory::MemoryEmbeddingQueue;

    std::env::set_var("WORLDBASE_FAKE_EMBEDDING", "1");
    let home = std::env::temp_dir().join(format!("wb-memory-revoke-{}", uuid::Uuid::new_v4()));
    let s = Arc::new(Store::open(&home.join("app.sqlite")).unwrap());
    let queue = MemoryEmbeddingQueue::new(s.clone());
    queue
        .set_config(Some(
            serde_json::from_value(json!({
                "providerId":"offline","modelId":"fake","baseUrl":"https://invalid.example",
                "apiKey":"test","dimensions":32,"distance":"cosine"
            }))
            .unwrap(),
        ))
        .await;
    ingest(&s, "u", &["以后用中文回复。"]);
    assert_eq!(queue.drain_once().await, 1);
    let id = s.active_embedding_generation().unwrap().unwrap().id;
    let db = rusqlite::Connection::open(s.memory_database_file()).unwrap();
    let vectors = rusqlite::Connection::open(s.open_vector_index().unwrap().path()).unwrap();
    let counts = || {
        let count = |connection: &rusqlite::Connection, table: &str| {
            connection
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get::<_, usize>(0)
                })
                .unwrap()
        };
        [
            count(&db, "memory_entries_fts"),
            count(&db, "embedding_documents"),
            count(&db, "embedding_jobs"),
            count(&vectors, "vector_row_map"),
            count(&vectors, &format!("vec_documents_{id}")),
        ]
    };
    assert_eq!(counts(), [1; 5]);
    ingest(&s, "u", &["以后不要再用中文回复了。"]);
    assert_eq!(counts(), [0; 5]);
    drop((db, vectors, queue, s));
    std::fs::remove_dir_all(home).unwrap();
}
