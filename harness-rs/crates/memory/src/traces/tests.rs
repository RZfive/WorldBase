use super::*;
use std::path::Path;

fn trace(id: &str, seq: &str) -> Entry {
    serde_json::from_value(json!({
        "id":id,"scopeType":"project","scopeId":"alpha","memoryType":"step","title":TITLE,
        "summary":format!("已完成的工具顺序: {seq}"), "details":DETAILS,
        "tags":["workflow","tools"],"importance":0.72,"confidence":0.7,"status":"active",
        "evidenceCount":1,"revision":1,"origin":"automatic","sourceSessionId":format!("session-{id}"),
        "createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"
    })).unwrap()
}

fn seed(s: &Store, entries: &[Entry]) {
    let mut conn = s.memory_conn.lock().unwrap();
    let tx = conn.transaction().unwrap();
    for e in entries {
        Store::write_workspace_memory(&tx, e, None).unwrap();
        super::super::consolidation::remember_run(&tx, e).unwrap();
    }
    tx.commit().unwrap();
}

fn plan(s: &Store) -> Value {
    s.organize_traces(json!({"action":"preview"})).unwrap()
}
fn commit(s: &Store, p: &Value) -> Value {
    s.organize_traces(json!({"action":"apply","token":p["token"]}))
        .unwrap()
}
fn archived(s: &Store, b: &Value) -> Value {
    s.organize_traces(json!({"action":"inspect","batchId":b}))
        .unwrap()
}
fn count(s: &Store, table: &str) -> usize {
    s.memory_conn
        .lock()
        .unwrap()
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

#[test]
fn exact_shapes_keep_sources_separate_from_nearby_orders_and_scopes() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut a = trace("a", "read_file -> edit -> verify");
    a.lifecycle.evidence_count = 5;
    let mut agent = trace("agent", "read_file -> edit -> verify");
    agent.scope_type = "agent".into();
    let mut beta = trace("beta", "read_file -> edit -> verify");
    beta.scope_id = "beta".into();
    seed(
        &s,
        &[
            a,
            trace("b", "read_file -> edit -> verify"),
            trace("c", "search_files -> read_file -> edit -> verify"),
            trace("d", "read_file -> verify -> edit"),
            trace("e", "read_file -> edit -> verify -> edit"),
            agent,
            beta,
        ],
    );
    let writes = s.memory_conn.lock().unwrap().total_changes();
    let p = plan(&s);
    assert_eq!(p["archived"], 7);
    assert_eq!(p["duplicates"], 1);
    let groups = p["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 6);
    let pair = groups.iter().find(|g| g["count"] == 2).unwrap();
    assert_eq!(
        (
            pair["sources"].clone(),
            pair["observations"].clone(),
            pair["similar"].clone()
        ),
        (json!(2), json!(6), json!(1))
    );
    assert_eq!(p, plan(&s));
    assert_eq!(writes, s.memory_conn.lock().unwrap().total_changes());
    assert!(!p.to_string().contains("session-"));
    for req in [
        json!({"action":"preview","scopeId":"alpha"}),
        json!({"action":"preview","scopeType":"user"}),
        json!({"action":"preview","scopeType":"agent","scopeId":null}),
        json!({"action":"preview","project":"beta"}),
        json!({"action":"apply","token":p["token"],"scopeType":"agent"}),
        json!({"action":"apply"}),
    ] {
        assert!(s.organize_traces(req).is_err());
    }
    let req = json!({"action":"preview","scopeType":"project","scopeId":"alpha"});
    let only = s.organize_traces(req).unwrap();
    assert_eq!(only["archived"], 5);
    let result = s
        .organize_traces(
            json!({"action":"apply","scopeType":"project","scopeId":"alpha","token":only["token"]}),
        )
        .unwrap();
    assert_eq!(
        archived(&s, &result["history"][0]["batchId"])["groups"],
        only["groups"]
    );
    assert_eq!(plan(&s)["archived"], 2);
}

#[test]
fn two_legacy_ids_protection_and_no_false_success() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut old = trace("mem_57ne6o", "read_file -> edit");
    old.summary = "近期高频执行顺序: read_file -> edit".into();
    old.lifecycle.origin = "legacy".into();
    let mut rust = old.clone();
    rust.id =
        super::super::stable_memory_id(&format!("project|alpha|step|{TITLE}|{}", old.summary));
    let mut fake = old.clone();
    fake.id = "mem_bad".into();
    let mut manual = trace("manual", "read_file -> edit");
    manual.lifecycle.origin = "manual".into();
    let mut pin = trace("pin", "read_file -> edit");
    pin.pinned = true;
    let mut change = trace("edit", "read_file -> edit");
    change.details = Some("仅适用 Linux".into());
    let mut revision = trace("revision", "read_file -> edit");
    revision.lifecycle.revision = 2;
    let mut secret = trace("secret", "read_file -> verify");
    secret.source_session_id = Some("user@example.org".into());
    let mut message = trace("message", "read_file -> verify");
    message.source_message_ids = vec!["private".into()];
    let mut relation = trace("quote", "read_file -> verify");
    relation.source_text = Some("用户声明".into());
    assert!(Store::protected_from_model_compaction(&rust));
    assert!(crate::ingest::for_recall(old.clone()).is_none());
    seed(
        &s,
        &[
            old,
            rust,
            trace("recent", "read_file -> edit"),
            fake,
            manual,
            pin,
            change,
            revision,
            secret,
            message,
            relation,
            trace("malformed", "read_file -> rm /"),
            trace("restricted", "read_file -> edit"),
        ],
    );
    s.memory_conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE memory_entries SET sensitivity='restricted' WHERE id='restricted'",
            [],
        )
        .unwrap();
    let p = plan(&s);
    assert_eq!(p["protected"], 10, "{p}");
    assert_eq!(p["duplicates"], 1);
    assert_eq!(p["groups"].as_array().unwrap().len(), 2);
    commit(&s, &p);
    assert_eq!(s.list_workspace_memories(100).unwrap().len(), 10);
    assert_eq!(plan(&s)["archived"], 0);
}

#[test]
fn reversible_after_restart_with_fts_receipts_and_embedding_outbox() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("app.sqlite");
    let s = Store::open(&path).unwrap();
    let a = trace("a", "read_file -> edit");
    seed(&s, &[a.clone(), trace("b", "read_file -> edit")]);
    let p = plan(&s);
    let batch = commit(&s, &p)["history"][0]["batchId"].clone();
    drop(s);
    let s = Store::open(&path).unwrap();
    assert!(s.list_workspace_memories(10).unwrap().is_empty());
    assert!(s.get_workspace_memory("a").unwrap().is_none());
    assert_eq!(count(&s, "memory_entries_fts"), 0);
    assert_eq!(count(&s, "memory_receipts"), 2);
    assert_eq!(count(&s, "embedding_documents"), 0);
    assert_eq!(count(&s, "embedding_jobs"), 0);
    assert_eq!(
        commit(&s, &plan(&s))["history"].as_array().unwrap().len(),
        1
    );
    assert!(s.edit_workspace_memory(&a, Some(&a.updated_at)).is_err());
    assert!(!s.pin_workspace_memory("a", true).unwrap());
    s.mark_memory_used(&["a".to_owned()]).unwrap();
    let undo = json!({"action":"undo","batchId":batch});
    assert_eq!(s.organize_traces(undo.clone()).unwrap()["archived"], 2);
    assert!(s.organize_traces(undo).is_err());
    assert_eq!(s.get_workspace_memory("a").unwrap().unwrap(), a);
    assert_eq!(count(&s, "memory_entries_fts"), 2);
    assert_eq!(count(&s, "embedding_documents"), 2);
    assert_eq!(count(&s, "memory_receipts"), 2);
    assert_eq!(count(&s, "memory_trace_members"), 0);
    assert!(s
        .organize_traces(json!({"action":"apply","token":p["token"]}))
        .is_err());
}

#[test]
fn stale_previews_and_undo_conflicts_are_atomic_and_forgetting_wins() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    seed(
        &s,
        &[
            trace("a", "read_file -> edit"),
            trace("b", "read_file -> edit"),
        ],
    );
    let p = plan(&s);
    s.pin_workspace_memory("b", true).unwrap();
    assert!(s
        .organize_traces(json!({"action":"apply","token":p["token"]}))
        .is_err());
    assert_eq!(count(&s, "memory_entries_fts"), 2);
    s.pin_workspace_memory("b", false).unwrap();
    let batch = commit(&s, &plan(&s))["history"][0]["batchId"].clone();
    // Simulate a writer from an older build.
    s.memory_conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE memory_entries SET summary='later user edit' WHERE id='b'",
            [],
        )
        .unwrap();
    let undo = json!({"action":"undo","batchId":batch});
    assert_eq!(
        s.organize_traces(undo.clone()).unwrap_err().to_string(),
        "trace_undo_conflict"
    );
    assert_eq!(count(&s, "memory_entries_fts"), 0);
    assert_eq!(count(&s, "memory_trace_members"), 2);
    s.delete_workspace_memory("b").unwrap();
    assert_eq!(s.organize_traces(undo).unwrap()["archived"], 1);
    assert!(s.get_workspace_memory("a").unwrap().is_some());
    assert!(s.get_workspace_memory("b").unwrap().is_none());
    assert_eq!(count(&s, "memory_receipts"), 1);
    assert_eq!(count(&s, "memory_trace_batches"), 0);
}

#[test]
fn large_import_never_evicts_an_old_trace_or_a_verified_procedure() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let entries: Vec<_> = (0..64)
        .map(|i| trace(&format!("seed-{i}"), "read_file -> edit -> verify"))
        .collect();
    seed(&s, &entries);
    let ctx = serde_json::from_value(json!({"targetProjectId":"alpha",
        "memoryScopes":[{"scopeType":"project","scopeId":"alpha"}]}))
    .unwrap();
    use crate::{WorkCheck, WorkStep::*};
    for i in 0..80 {
        let mut work = vec![Read, Edit, Check(WorkCheck::CargoTest)];
        if i % 2 == 0 {
            work.insert(0, Locate)
        }
        for _ in 0..2 {
            let e = s
                .record_verified_workflow(
                    &ctx,
                    &["修复 Rust 菜单".into()],
                    "test",
                    &format!("verified-{i}"),
                    &work,
                )
                .unwrap()
                .unwrap();
            assert_eq!(e.lifecycle.evidence_count, i + 1);
        }
    }
    let p = plan(&s);
    assert_eq!(p["archived"], 64);
    assert_eq!(p["duplicates"], 63);
    assert_eq!(s.list_workspace_memories(200).unwrap().len(), 65);
    let batch = commit(&s, &p)["history"][0]["batchId"].clone();
    let active = s.list_workspace_memories(200).unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].summary, "阅读源码 → 修改文件 → cargo test");
    assert_eq!(active[0].lifecycle.evidence_count, 80);
    assert_eq!(count(&s, "memory_receipts"), 64 + 16);
    assert!(s.delete_workspace_memory(&active[0].id).unwrap());
    s.organize_traces(json!({"action":"undo","batchId":batch}))
        .unwrap();
    assert!(s.get_workspace_memory(&active[0].id).unwrap().is_none());
    assert_eq!(s.list_workspace_memories(200).unwrap().len(), 64);
    assert!(s
        .recall_workspace_memories(&Default::default())
        .unwrap()
        .is_empty());
}

#[test]
fn read_an_unmigrated_electron_catalog_without_writing_and_apply_after_open() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("memory.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE memory_entries(id TEXT PRIMARY KEY, scope_type TEXT,scope_id TEXT,
        memory_type TEXT,title TEXT,summary TEXT,details TEXT,tags_json TEXT,source_conversation_id TEXT,
        source_session_id TEXT,source_message_ids_json TEXT,importance REAL,confidence REAL,pinned INTEGER,
        last_used_at TEXT,created_at TEXT,updated_at TEXT);").unwrap();
    db.execute("INSERT INTO memory_entries VALUES ('mem_57ne6o','project','alpha','step',?1,
       '近期高频执行顺序: read_file -> edit',?2,'[\"workflow\",\"tools\"]',NULL,NULL,'[]',0.72,0.7,0,NULL,'2026-01-01','2026-01-01')",params![TITLE,DETAILS]).unwrap();
    drop(db);
    let bytes = std::fs::read(&path).unwrap();
    let mut db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let p = preview(
        &mut db,
        &Request::parse(json!({"action":"preview"})).unwrap(),
        None,
    )
    .unwrap();
    assert_eq!(p["archived"], 1);
    drop(db);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    let s = Store::open(&path).unwrap();
    assert_eq!(p, plan(&s));
    assert_eq!(commit(&s, &p)["archived"], 1);
}

#[test]
fn undo_log_never_silently_drops_older_batches() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut first = Value::Null;
    for i in 0..MAX_BATCHES {
        seed(&s, &[trace(&format!("row{i}"), "read_file -> edit")]);
        let r = commit(&s, &plan(&s));
        if i == 0 {
            first = r["history"][0]["batchId"].clone();
        }
    }
    seed(&s, &[trace("more", "read_file -> edit")]);
    let p = plan(&s);
    assert_eq!(
        s.organize_traces(json!({"action":"apply","token":p["token"]}))
            .unwrap_err()
            .to_string(),
        "trace_history_full"
    );
    assert_eq!(count(&s, "memory_trace_batches"), MAX_BATCHES);
    s.organize_traces(json!({"action":"undo","batchId":first}))
        .unwrap();
    assert_eq!(plan(&s)["archived"], 2);
    assert!(s.delete_workspace_memory("row1").unwrap());
    assert_eq!(count(&s, "memory_trace_batches"), MAX_BATCHES - 2);
}
