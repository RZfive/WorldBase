//! Privacy-safe exact recall is independent of the remote vector index and of
//! the lifetime of a particular conversation's substitution map.
use serde_json::json;
use std::path::Path;
use worldbase_memory::{merge_memory_recall, Store};
use worldbase_protocol::types::{WorkspaceMemoryEntry as Entry, WorkspaceMemorySearchOptions};

fn record(id: &str, scope: &str, text: &str) -> Entry {
    serde_json::from_value(json!({
        "id": id, "scopeType": "user", "scopeId":scope, "memoryType":"knowledge",
        "title":"交接负责人", "summary":text
    }))
    .unwrap()
}

fn lookup(store: &Store, text: &str) -> Vec<String> {
    let options: WorkspaceMemorySearchOptions = serde_json::from_value(json!({
        "scopes":[{"scopeType":"user","scopeId":"fixture"}],"query":text,"limit":10
    }))
    .unwrap();
    store
        .recall_workspace_memories(&options)
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect()
}

#[test]
fn same_redacted_vector_different_people_across_restart_and_switches() {
    let root = std::env::temp_dir().join(format!("identity-{}", uuid::Uuid::new_v4()));
    let path = root.join("app.sqlite");
    let a = record("a", "fixture", "联系 a+ops@example.com 处理账单");
    let b = record("b", "fixture", "联系 b+ops@example.com 处理账单");
    for enabled in [true, false, true] {
        let store = Store::open(&path).unwrap();
        store
            .set_setting(worldbase_privacy::SETTING, &json!(enabled))
            .unwrap();
        if store.get_workspace_memory("a").unwrap().is_none() {
            for e in [&a, &b, &record("private", "other", &a.summary)] {
                store.save_workspace_memory(e).unwrap();
            }
        }
        let mut docs = vec![a.summary.clone(), b.summary.clone()];
        assert_eq!(
            store.protect_embedding_inputs(&mut docs).unwrap(),
            [true, true]
        );
        assert_eq!(docs[0], docs[1]);
        assert!(!docs[0].contains('@'));
        if !enabled {
            assert_eq!(store.recent_redactions(), json!([]));
        }
        store.clear_redactions();
        assert_eq!(lookup(&store, "谁来处理 b+ops@EXAMPLE.com 的账单？"), ["b"]);
        assert_eq!(lookup(&store, "a+ops@example.com"), ["a"]);
        assert!(lookup(&store, "ops@example.com 处理账单").is_empty());
        assert!(lookup(&store, "[REDACTED_email] 处理账单").is_empty());
        assert_eq!(
            store.get_workspace_memory("a").unwrap().unwrap().summary,
            a.summary
        );
        assert_eq!(
            merge_memory_recall("b+ops@example.com", vec![b.clone()], vec![a.clone()], 5),
            vec![b.clone()]
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn identity_matching_precedes_top_k_and_does_not_depend_on_formatting() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for i in 0..140 {
        let mut e = record(
            &format!("other{i}"),
            "fixture",
            &format!("电话 1390000{i:04}"),
        );
        e.pinned = true;
        s.save_workspace_memory(&e).unwrap();
    }
    for (id, raw, query) in [
        ("mobile", "电话 +86 138-0013-8000", "13800138000"),
        ("card", "账号 4111 1111 1111 1111", "4111111111111111"),
        ("person", "证件 11010519491231002X", "11010519491231002x"),
    ] {
        s.save_workspace_memory(&record(id, "fixture", raw))
            .unwrap();
        assert_eq!(
            lookup(&s, &format!("{} {query}", "查一下交接负责人".repeat(128))),
            [id]
        );
        assert_eq!(lookup(&s, query), [id]);
    }
    assert_eq!(lookup(&s, "+86 13800138000"), ["mobile"]);
    assert!(lookup(&s, "电话 13800138001").is_empty());
    s.delete_workspace_memory("mobile").unwrap();
    assert!(lookup(&s, "13800138000").is_empty());
}

#[test]
fn masks_cannot_become_new_facts_or_escape_in_the_next_request() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for marker in [
        "[WB_email_ba00ba00ba00ba00_8]",
        "[REDACTED_phone]",
        "[redacted]",
        "[WB_phone_broken]",
        "[WB_email]",
    ] {
        let row = record("old", "fixture", &format!("联系人 {marker}"));
        assert!(s.save_tool_memory(&row).is_err());
        let mut tagged = record("tagged", "fixture", "联系人");
        tagged.tags.push(marker.into());
        assert!(s.save_tool_memory(&tagged).is_err());
        // Imported bad rows are visible in the local catalog for correction.
        s.save_workspace_memory(&row).unwrap();
        assert!(s.get_workspace_memory("old").unwrap().is_some());
        assert!(lookup(&s, "联系人").is_empty());
        let mut docs = vec![row.summary];
        assert_eq!(s.protect_embedding_inputs(&mut docs).unwrap(), [true]);
        assert_eq!(docs, ["[REDACTED]"]);
    }
}

#[test]
fn batch_masks_credential_echo_and_never_returns_it_as_an_identifier() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut docs = vec![
        "plain request".into(),
        "lookup xyzsecret".into(),
        "password=xyzsecret".into(),
        r#"{"token":"opaque_raw","contact":"a@example.com"}"#.into(),
    ];
    assert_eq!(
        s.protect_embedding_inputs(&mut docs).unwrap(),
        [false, true, true, true]
    );
    assert!(!docs.join(" ").contains("xyzsecret"));
    assert!(!docs[3].contains("opaque_raw"));
    assert!(!docs[3].contains('@'));
    assert!(worldbase_privacy::memory_identifiers("password=xyzsecret").is_empty());
    assert_eq!(
        worldbase_privacy::memory_identifiers("password=secret@example.com 收件人 a@example.com"),
        ["a@example.com"]
    );
}

#[test]
fn embedding_does_not_send_a_partial_credential_pass() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut docs = vec![
        "earliest-secret".to_string(),
        "password=earliest-secret".to_string(),
    ];
    docs.extend((1..50).map(|i| format!("password=credential-{i}")));
    let mut over = docs.clone();
    over.push("password=overflow".to_string());
    assert!(s.protect_embedding_inputs(&mut over).is_err());
    assert!(s
        .inspect_embedding_inputs(&mut [format!("password={}", "a".repeat(16 * 1024 + 1))])
        .is_err());
    assert!(s
        .protect_embedding_inputs(&mut docs)
        .unwrap()
        .iter()
        .all(|v| *v));
    assert!(!docs.join(" ").contains("earliest-secret"));
}

#[test]
fn generated_title_cannot_leak_part_of_the_original_contact() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut e = record("f", "fixture", "交接 newcontact@example.org 由一组负责");
    e.title = "交接 newcontact@exam".into();
    s.save_workspace_memory(&e).unwrap();
    let query = serde_json::from_value(json!({"scopes":[{"scopeType":"user","scopeId":"fixture"}],
        "query":"newcontact@example.org"}))
    .unwrap();
    let hits = s.recall_workspace_memories(&query).unwrap();
    assert_eq!(hits[0].title, "交接 …");
    assert_eq!(s.get_workspace_memory("f").unwrap().unwrap().title, e.title);
    let mut docs = vec![Store::build_embedding_text(
        &e.title,
        &e.summary,
        None,
        &[],
        None,
    )];
    s.protect_embedding_inputs(&mut docs).unwrap();
    assert!(!docs[0].contains("newcontact"));
    assert!(docs[0].contains("[REDACTED_email]"));
}
