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
    let mut entries: Vec<_> = (0..50).map(|i| memory(&format!("m{i}"), "agent")).collect();
    let mut pinned = memory("pinned", "agent");
    pinned.pinned = true;
    let mut other = memory("other", "agent");
    other.scope_id = "two".into();
    let mut step = memory("step", "agent");
    step.memory_type = "step".into();
    entries.extend([pinned, other, step, memory("personal", "user")]);
    let batches = batches(&entries);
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
    let a = memory("m1", "agent");
    let b = memory("m2", "agent");
    let batch = [&a, &b];
    let raw = r#"<think>{"deleteIds":["m2"]}</think>
        JSON
        {"deleteIds":["m1","m1","other"," "],
        "mergeGroups":[{"ids":["m1","m2","unknown"],"targetId":"m1","title":"  合并  标题  "},{"ids":["m1"]}],
        "updates":[{"id":"m1","importance":4,"confidence":-1,"tags":[" a ","a"]},{"id":"ghost"}]}
        done"#;
    let plan = parse(raw, &batch).unwrap();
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
        assert!(parse(invalid, &batch).is_err());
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
