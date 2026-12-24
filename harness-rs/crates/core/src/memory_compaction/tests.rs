use super::*;
use std::sync::Mutex;
use worldbase_providers::{ChunkStream, LlmTool, TokenUsage};

fn memory(id: &str, scope: &str) -> Entry {
    serde_json::from_value(json!({
        "id":id, "scopeType":scope, "scopeId":"one", "memoryType":"knowledge",
        "title":format!("标题{id}"), "summary":"测试", "sourceText":"private evidence"
    }))
    .unwrap()
}

#[test]
fn projections_filter_protected_entries_and_keep_batches_scoped_and_bounded() {
    let (_home, hub) = fixture();
    let mut entries: Vec<_> = (0..50).map(|i| memory(&format!("m{i}"), "agent")).collect();
    let mut pinned = memory("pinned", "agent");
    pinned.pinned = true;
    let mut other = memory("other", "agent");
    other.scope_id = "two".into();
    let mut step = memory("step", "agent");
    step.memory_type = "step".into();
    entries.extend([pinned, other, step, memory("personal", "user")]);
    let batches = batches(&hub.store, &mut entries);
    assert_eq!(
        batches.iter().map(Vec::len).collect::<Vec<_>>(),
        [40, 10, 1, 1]
    );
    let mut item = memory("1", "agent");
    item.title = "😀".repeat(100);
    let value = projection(&item);
    assert_eq!(value["scope"], "agent/one");
    assert_eq!(value["title"].as_str().unwrap().chars().count(), 90);
    assert!(value.get("details").is_none());
    assert!(!value.to_string().contains("private evidence"));
    item.tags = vec!["knowledge".into(), "insight".into()];
    item.details = Some("legacy transcript".into());
    assert!(projection(&item).get("details").is_none());
}

#[test]
fn planning_only_accepts_ids_in_this_batch_and_ignores_reasoning() {
    let (_home, hub) = fixture();
    let a = memory("m1", "agent");
    let b = memory("m2", "agent");
    let batch = [&a, &b];
    let raw = r#"<think>{"deleteIds":["m2"]}</think>
        JSON
        {"deleteIds":["m1","m1","other"," "],
        "mergeGroups":[{"ids":["m1","m2","unknown"],"targetId":"m1","title":"  合并  标题  "},{"ids":["m1"]}],
        "updates":[{"id":"m1","importance":4,"confidence":-1,"tags":[" a ","a"]},{"id":"ghost"}]}
        done"#;
    let plan = parse(&hub.store, raw, &batch).unwrap();
    assert_eq!(plan.delete_ids, ["m1"]);
    assert_eq!(plan.merge_groups.len(), 1);
    assert_eq!(plan.merge_groups[0].ids, ["m1", "m2"]);
    assert_eq!(plan.merge_groups[0].title.as_deref(), Some("合并 标题"));
    assert_eq!(plan.updates.len(), 1);
    assert_eq!(plan.updates[0].importance, Some(1.0));
    assert_eq!(plan.updates[0].confidence, Some(0.0));
    assert_eq!(plan.updates[0].tags.as_ref().unwrap(), &["a"]);
    for invalid in [
        "",
        "{}",
        "[1,2,3]",
        "no JSON",
        "}{",
        "<think>{\"deleteIds\":[\"m1\"]}",
    ] {
        assert!(parse(&hub.store, invalid, &batch).is_err());
    }
}

fn fixture() -> (tempfile::TempDir, Arc<Hub>) {
    let home = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub =
        Hub::new_with_plugins_root(home.path().into(), store, home.path().join("plugins")).unwrap();
    (home, hub)
}

#[test]
fn reservation_rejects_races_and_cannot_apply_over_manual_edits() {
    let (_home, hub) = fixture();
    let store = &hub.store;
    let mut original = store.save_workspace_memory(&memory("a", "agent")).unwrap();
    let snapshot = store.list_workspace_memories(100).unwrap();
    let job = store.begin_memory_compaction().unwrap();
    assert!(store.begin_memory_compaction().is_err());
    assert!(store
        .compact_workspace_memories(&Default::default())
        .is_err());
    original.summary = "手动修改".into();
    store.save_workspace_memory(&original).unwrap();
    let plan = MemoryCompactionPlan {
        delete_ids: vec!["a".into()],
        ..Default::default()
    };
    assert!(job.apply(&plan, &snapshot).is_err());
    assert_eq!(store.memory_compaction_status().status, "failed");
    assert_eq!(
        store.get_workspace_memory("a").unwrap().unwrap().summary,
        "手动修改"
    );
    drop(store.begin_memory_compaction().unwrap());
    assert_eq!(store.memory_compaction_status().status, "failed");
}

#[derive(Default)]
struct Planner {
    inputs: Mutex<Vec<String>>,
    responses: Mutex<std::collections::VecDeque<&'static str>>,
}
#[async_trait::async_trait]
impl Provider for Planner {
    fn name(&self) -> &str {
        "memory-fixture"
    }
    fn model(&self) -> &str {
        "planner"
    }
    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<LlmMessage>,
        tools: Vec<LlmTool>,
        _max: u32,
        options: ChatOptions,
    ) -> Result<ChunkStream> {
        assert_eq!(system, Some(SYSTEM));
        assert_eq!(messages.len(), 1);
        assert!(tools.is_empty());
        assert!(!options.enable_thinking);
        assert!(options.require_unmodified_input);
        self.inputs.lock().unwrap().push(messages[0].text_view());
        let reply = self.responses.lock().unwrap().pop_front().unwrap();
        let completed = StreamChunk::Completed {
            assistant: LlmMessage::text(LlmRole::Assistant, reply),
            stop_reason: "end_turn".into(),
            usage: TokenUsage {
                input_tokens: 8,
                ..Default::default()
            },
        };
        Ok(Box::pin(futures::stream::iter([Ok(completed)])))
    }
}

#[tokio::test]
async fn multiple_batches_retry_before_applying_and_never_create_a_conversation() {
    let (_home, hub) = fixture();
    let store = &hub.store;
    let model = Arc::new(Planner::default());
    hub.set_custom_provider(model.clone());
    for (id, scope) in [
        ("a", "agent"),
        ("pinned", "agent"),
        ("personal", "user"),
        ("b", "project"),
    ] {
        let mut entry = memory(id, scope);
        entry.pinned = id == "pinned";
        store.save_workspace_memory(&entry).unwrap();
    }
    model.responses.lock().unwrap().extend([
        "invalid response",
        r#"{"deleteIds":["a","b","pinned","personal"]}"#,
        r#"{"updates":[{"id":"b","summary":"已整理"}]}"#,
    ]);
    let id = start(&hub, None, None).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while store.memory_compaction_status().status == "running" {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let state = store.memory_compaction_status();
    assert_eq!(state.id, Some(id));
    assert_eq!(state.status, "completed");
    assert_eq!(state.completed_chunks, 2);
    assert_eq!(state.total_chunks, 2);
    assert_eq!(state.result.unwrap().retained, 3);
    assert!(store.get_workspace_memory("a").unwrap().is_none());
    assert_eq!(
        store.get_workspace_memory("b").unwrap().unwrap().summary,
        "已整理"
    );
    assert!(store.get_workspace_memory("pinned").unwrap().is_some());
    assert!(store.get_workspace_memory("personal").unwrap().is_some());
    let inputs = model.inputs.lock().unwrap();
    assert_eq!(inputs.len(), 3);
    for s in inputs.iter() {
        assert!(
            !s.contains("pinned") && !s.contains("personal") && !s.contains("private evidence")
        );
    }
    assert!(store.list_conversations(10).unwrap().is_empty());
    assert_eq!(store.usage_summary(7).unwrap().total_input_tokens, 24);
}

#[tokio::test]
async fn a_failed_later_batch_keeps_the_earlier_batch_unchanged() {
    let (_home, hub) = fixture();
    let model = Planner::default();
    let store = &hub.store;
    store.save_workspace_memory(&memory("a", "agent")).unwrap();
    store
        .save_workspace_memory(&memory("b", "project"))
        .unwrap();
    model
        .responses
        .lock()
        .unwrap()
        .extend([r#"{"deleteIds":["a"]}"#, "invalid", "invalid"]);
    let job = store.begin_memory_compaction().unwrap();
    assert!(run(&hub, job, &model, None).await.is_err());
    assert_eq!(store.memory_compaction_status().status, "failed");
    assert_eq!(store.list_workspace_memories(10).unwrap().len(), 2);
}

fn remember_secret(store: &Store) {
    store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    let mut labeled = "password=fixture-passphrase".to_owned();
    store
        .redact_chat(&uuid::Uuid::new_v4(), None, |mask| {
            mask.mask(&mut labeled);
            Ok(())
        })
        .unwrap();
    assert!(labeled.contains("[WB_password_"));
}

#[tokio::test]
async fn only_clean_records_reach_the_model_and_counts_include_protected_rows() {
    let (_home, hub) = fixture();
    let store = &hub.store;
    remember_secret(store);
    let mut entries: Vec<_> = [
        "public", "contact", "history", "source", "tag", "old-mask", "late",
    ]
    .into_iter()
    .map(|id| memory(id, "agent"))
    .collect();
    entries[1].title = "contact@example.org".into();
    entries[2].details = Some("note: fixture-passphrase".into());
    entries[3].source_text = Some("password=private".into());
    entries[4].tags = vec!["[WB_email_0123456789abcdef_15]".into()];
    entries[5].summary = "old [REDACTED_email]".into();
    entries[6].summary = format!("{} phone 13612341234", "ok ".repeat(120));
    for entry in &entries {
        store.save_workspace_memory(entry).unwrap();
    }
    let planner = Arc::new(Planner::default());
    planner.responses.lock().unwrap().push_back(
        r#"{"updates":[{"id":"public","summary":"edited"}],"deleteIds":["history","source","contact"]}"#,
    );
    hub.set_custom_provider(planner.clone());
    let provider = hub.provider().unwrap();
    let job = store.begin_memory_compaction().unwrap();
    run(&hub, job, &*provider, None).await.unwrap();

    let status = store.memory_compaction_status();
    assert_eq!(status.scanned, entries.len() as u32);
    assert_eq!(status.result.unwrap().retained, entries.len() as u32);
    let requests = planner.inputs.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let projected: Vec<Value> = serde_json::from_str(&requests[0]).unwrap();
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["id"], "public");
    assert_eq!(
        store
            .get_workspace_memory("public")
            .unwrap()
            .unwrap()
            .summary,
        "edited"
    );
}

#[test]
fn host_plans_cannot_delete_merge_or_update_sensitive_or_masked_entries() {
    let (_home, hub) = fixture();
    let store = &hub.store;
    let mut contact = memory("contact", "agent");
    contact.details = Some("contact@example.org".into());
    let mut masked = memory("masked", "agent");
    masked.tags = vec!["[redacted]".into()];
    for row in [contact, masked, memory("other", "agent")] {
        store.save_workspace_memory(&row).unwrap();
    }
    let before = store.list_workspace_memories(10).unwrap();
    let plan = serde_json::from_value(json!({
        "deleteIds":["contact"],
        "mergeGroups":[{"ids":["other","contact"],"summary":"replacement"}],
        "updates":[{"id":"masked","summary":"replacement"}]
    }))
    .unwrap();
    let result = store.compact_workspace_memories(&plan).unwrap();
    assert_eq!((result.deleted, result.merged, result.updated), (0, 0, 0));
    assert_eq!(store.list_workspace_memories(10).unwrap(), before);
    assert!(store.delete_workspace_memory("masked").unwrap());
}

#[test]
fn invalid_output_is_rejected_before_truncation_and_before_any_host_delete() {
    let (_home, hub) = fixture();
    let store = &hub.store;
    remember_secret(store);
    let clean = memory("clean", "agent");
    let other = memory("other", "agent");
    let mut known = memory("known", "agent");
    known.summary = "fixture-passphrase".into();
    for entry in [&clean, &other, &known] {
        store.save_workspace_memory(entry).unwrap();
    }
    let before = store.list_workspace_memories(10).unwrap();
    for fields in [
        json!({"title":format!("{}[WB_email_0123456789abcdef_15]", "a".repeat(120))}),
        json!({"summary":"https://example.org/[redacted]"}),
        json!({"details":"[WB_password_damaged"}),
        json!({"details":"mail@example.org"}),
        json!({"tags":["ok", "[REDACTED_password]"]}),
        json!({"summary":"fixture-passphrase"}),
    ] {
        for group in [false, true] {
            let mut mutation = fields.clone();
            let mut raw = json!({"deleteIds":["clean"]});
            if group {
                mutation["ids"] = json!(["other", "clean"]);
                raw["mergeGroups"] = json!([mutation]);
            } else {
                mutation["id"] = json!("other");
                raw["updates"] = json!([mutation]);
            }
            assert!(parse(store, &raw.to_string(), &[&clean, &other]).is_err());
            let plan = serde_json::from_value(raw).unwrap();
            assert!(store.compact_workspace_memories(&plan).is_err());
            let status = store.memory_compaction_status();
            assert_eq!(status.status, "failed");
            assert_eq!(
                status.error.as_deref(),
                Some("unsafe memory compaction output")
            );
            assert_eq!(store.list_workspace_memories(10).unwrap(), before);
        }
    }
    let plan = MemoryCompactionPlan {
        delete_ids: vec!["clean".into(), "known".into()],
        ..Default::default()
    };
    assert!(store.compact_workspace_memories(&plan).is_err());
    assert_eq!(store.list_workspace_memories(10).unwrap(), before);
}

#[tokio::test]
async fn late_redaction_blocks_a_planner_request_instead_of_restoring_into_json() {
    let (_home, hub) = fixture();
    let mut entries = vec![memory("one", "agent")];
    entries[0].summary = "fixture-passphrase".into();
    let projected = batches(&hub.store, &mut entries);
    // A chat may identify a new bare secret while earlier batches are running.
    remember_secret(&hub.store);
    let planner = Arc::new(Planner::default());
    hub.set_custom_provider(planner.clone());
    let provider = hub.provider().unwrap();
    assert!(request(&hub, &*provider, None, &projected[0])
        .await
        .is_err());
    assert!(planner.inputs.lock().unwrap().is_empty());
}
