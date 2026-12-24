//! No HTTP or user data: deterministic fake vectors and isolated on-disk stores.
use rusqlite::Connection;
use serde_json::json;
use std::sync::Arc;
use worldbase_memory::{EmbeddingProvider, FakeEmbeddingProvider, MemoryEmbeddingQueue, Store};
use worldbase_protocol::types::MemoryEmbeddingRuntimeConfig;

struct Fixture {
    dir: std::path::PathBuf,
    store: Arc<Store>,
    queue: Arc<MemoryEmbeddingQueue>,
}

impl Fixture {
    fn new() -> Self {
        std::env::set_var("WORLDBASE_FAKE_EMBEDDING", "1");
        let dir =
            std::env::temp_dir().join(format!("wb-memory-retention-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Store::open(&dir.join("app.sqlite")).unwrap());
        let queue = MemoryEmbeddingQueue::new(store.clone());
        Self { dir, store, queue }
    }

    fn save(&self, id: &str, summary: &str) {
        self.store
            .save_workspace_memory(
                &serde_json::from_value(json!({
                    "id": id, "title": summary, "summary": summary,
                    "scopeType": "user", "scopeId": "local-user"
                }))
                .unwrap(),
            )
            .unwrap();
    }

    async fn model(&self, id: &str, distance: &str, normalized: bool) {
        self.queue
            .set_config(Some(MemoryEmbeddingRuntimeConfig {
                provider_id: "offline".into(),
                base_url: "https://invalid.example".into(),
                api_key: "test".into(),
                model_id: id.into(),
                dimensions: Some(64),
                distance: Some(distance.into()),
                normalized: Some(normalized),
                query_prefix: None,
                document_prefix: None,
            }))
            .await;
    }

    fn active(&self) -> String {
        self.store
            .active_embedding_generation()
            .unwrap()
            .unwrap()
            .id
    }

    fn jobs(&self) -> i64 {
        self.store
            .count_embedding_jobs_by_status()
            .unwrap()
            .values()
            .sum()
    }

    fn db(&self) -> Connection {
        Connection::open(self.store.memory_database_file()).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn edits_invalidate_old_results_including_an_edit_back_to_the_same_text() {
    let f = Fixture::new();
    f.save("u", "apple");
    f.model("one", "cosine", true).await;
    assert_eq!(f.queue.drain_once().await, 1);
    let generation = f.active();
    f.save("u", "tea");
    let old = f
        .store
        .claim_due_embedding_jobs(&generation, 1)
        .unwrap()
        .remove(0);
    let doc = f
        .store
        .get_embedding_document("memory", "u")
        .unwrap()
        .unwrap();
    for _ in 0..30 {
        f.save("u", "tea");
    }
    assert_eq!(f.jobs(), 1);
    assert_eq!(f.queue.drain_once().await, 0, "no duplicate HTTP work");
    for i in 0..50 {
        f.save("u", &format!("new-{i}"));
    }
    f.save("u", "tea");
    assert_eq!(f.jobs(), 1);
    assert_eq!(f.queue.drain_once().await, 1);
    assert!(!f.store.complete_embedding_job(&old, &doc).unwrap());
    f.store
        .fail_embedding_job(&old, "late error", true, None)
        .unwrap();
    assert_eq!(f.queue.index_status().await.unwrap()["state"], "ready");
    f.save("u", "coffee");
    let failed = f
        .store
        .claim_due_embedding_jobs(&generation, 1)
        .unwrap()
        .remove(0);
    f.store
        .fail_embedding_job(&failed, "provider down", true, None)
        .unwrap();
    f.save("u", "coffee");
    assert_eq!(f.jobs(), 1);
    assert_eq!(
        f.queue.drain_once().await,
        0,
        "do not bypass explicit retry"
    );
    f.queue.retry_failed().await.unwrap();
    assert_eq!(f.queue.drain_once().await, 1);
}

#[tokio::test]
async fn partial_and_complete_model_changes_keep_only_live_vector_tables() {
    let f = Fixture::new();
    for i in 0..19 {
        f.save(&i.to_string(), "tea");
    }
    for i in 0..6 {
        f.model(&format!("model-{i}"), "cosine", true).await;
        assert_eq!(f.queue.drain_once().await, 16);
        if i % 2 == 1 {
            assert_eq!(f.queue.drain_once().await, 3);
            assert_eq!(f.queue.index_status().await.unwrap()["state"], "ready");
        }
        assert_eq!(f.jobs(), 19);
        let gens = f.store.list_embedding_generations().unwrap();
        assert!(gens.iter().filter(|g| g.status == "retired").count() <= 2);
        let path = f
            .store
            .memory_database_file()
            .with_file_name("memory-vector.sqlite");
        let vectors = Connection::open(path).unwrap();
        let tables: usize = vectors.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name GLOB 'vec_documents_*' AND sql LIKE 'CREATE VIRTUAL TABLE%'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(
            tables,
            gens.iter().filter(|g| g.status != "retired").count()
        );
    }
}

#[tokio::test]
async fn weak_neighbors_are_browsable_but_not_injected() {
    let f = Fixture::new();
    f.save("u", "tea");
    let scope = vec!["user:local-user".to_string()];
    let doc = f
        .store
        .get_embedding_document("memory", "u")
        .unwrap()
        .unwrap();
    let exact = FakeEmbeddingProvider::new(64)
        .embed_query(&doc.embedding_text)
        .await
        .unwrap();
    let opposite: Vec<_> = exact.iter().map(|v| -v).collect();
    for (distance, normalized, expected) in
        [("cosine", false, 1), ("l2", true, 1), ("l2", false, 0)]
    {
        f.model("one", distance, normalized).await;
        assert_eq!(f.queue.drain_once().await, 1);
        let g = f.active();
        assert_eq!(
            f.store
                .recall_semantic_entries_with_vector(&g, &opposite, &scope, 5)
                .unwrap()
                .len(),
            1
        );
        assert!(f
            .store
            .recall_prompt_entries_with_vector(&g, &opposite, &scope, 5)
            .unwrap()
            .is_empty());
        assert_eq!(
            f.store
                .recall_prompt_entries_with_vector(&g, &exact, &scope, 5)
                .unwrap()
                .len(),
            expected
        );
    }
}

#[tokio::test]
async fn old_queue_history_is_compacted_and_audit_events_are_bounded() {
    let f = Fixture::new();
    f.save("u", "tea");
    f.model("one", "cosine", true).await;
    assert_eq!(f.queue.drain_once().await, 1);
    let db = f.db();
    db.execute_batch("INSERT INTO embedding_jobs(document_id,generation_id,status,attempts,created_at,updated_at)
            SELECT document_id,generation_id,status,attempts,created_at,updated_at FROM embedding_jobs;
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2200)
        INSERT INTO memory_events(id,event_type,created_at) SELECT i,'old','old' FROM n;").unwrap();
    let store = Store::open(&f.dir.join("app.sqlite")).unwrap();
    assert_eq!(f.jobs(), 1);
    store.record_memory_event("latest", Some("u"), "{}");
    let counts: (usize, usize) = db
        .query_row(
            "SELECT count(*),sum(event_type='latest') FROM memory_events",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(counts, (2048, 1));
}

#[tokio::test]
async fn upgrade_discards_abandoned_tables_without_touching_the_live_index() {
    let f = Fixture::new();
    f.save("u", "tea");
    f.model("one", "cosine", true).await;
    assert_eq!(f.queue.drain_once().await, 1);
    let active = f.active();
    let db = f.db();
    let mut index = f.store.open_vector_index().unwrap();
    for i in 0..5 {
        let id = format!("gen_abandoned_{i}");
        db.execute(
            "INSERT INTO embedding_generations (id,provider_id,model_id,dimensions,distance_metric,
             preprocess_version,index_path,status,created_at)
             SELECT ?1,provider_id,model_id,dimensions,distance_metric,preprocess_version,
             index_path,'retired',created_at FROM embedding_generations WHERE status='active'",
            [&id],
        )
        .unwrap();
        index.ensure_generation(&id, 64, "cosine").unwrap();
    }
    let store = Store::open(&f.dir.join("app.sqlite")).unwrap();
    assert_eq!(store.list_embedding_generations().unwrap().len(), 3);
    assert_eq!(
        store.active_embedding_generation().unwrap().unwrap().id,
        active
    );
    let vectors = Connection::open(index.path()).unwrap();
    assert_eq!(vectors.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'vec_documents_gen_abandoned_%'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    assert_eq!(
        store
            .recall_semantic_entries(
                &FakeEmbeddingProvider::new(64),
                &active,
                "tea",
                &["user:local-user".into()],
                1
            )
            .await
            .unwrap()[0]
            .id,
        "u"
    );
}

#[tokio::test]
async fn late_results_cannot_restore_deleted_facts_or_retired_models() {
    let f = Fixture::new();
    f.save("u", "tea");
    f.model("one", "cosine", true).await;
    assert_eq!(f.queue.drain_once().await, 1);
    let generation = f.active();
    f.save("u", "coffee");
    let doc = f
        .store
        .get_embedding_document("memory", "u")
        .unwrap()
        .unwrap();
    let old = f
        .store
        .claim_due_embedding_jobs(&generation, 1)
        .unwrap()
        .remove(0);
    f.model("two", "cosine", true).await;
    assert_eq!(f.queue.drain_once().await, 1);
    let active = f.active();
    assert_ne!(generation, active);
    assert!(!f.store.complete_embedding_job(&old, &doc).unwrap());
    f.store
        .fail_embedding_job(&old, "late error", true, None)
        .unwrap();
    assert_eq!(f.store.backfill_embedding_jobs(&generation).unwrap(), 0);
    assert_eq!(f.queue.index_status().await.unwrap()["state"], "ready");

    f.save("u", "tea");
    let doc = f
        .store
        .get_embedding_document("memory", "u")
        .unwrap()
        .unwrap();
    let old = f
        .store
        .claim_due_embedding_jobs(&active, 1)
        .unwrap()
        .remove(0);
    f.store.delete_workspace_memory("u").unwrap();
    assert!(!f.store.complete_embedding_job(&old, &doc).unwrap());
    assert_eq!(f.jobs(), 0);
    f.save("u", "tea");
    assert_eq!(f.queue.drain_once().await, 1);
    f.store.delete_document_vectors(&doc.id);
    assert_eq!(
        f.store
            .recall_semantic_entries(
                &FakeEmbeddingProvider::new(64),
                &active,
                "tea",
                &["user:local-user".into()],
                1
            )
            .await
            .unwrap()
            .len(),
        1
    );
}
