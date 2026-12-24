//! Exercise the real HTTP embedding adapter, not FakeEmbeddingProvider. All
//! requests use a loopback fixture; no credentials or real memories are sent.

use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use worldbase_memory::{EmbeddingProvider, MemoryEmbeddingQueue, OpenAIEmbeddingProvider, Store};
use worldbase_protocol::types::MemoryEmbeddingRuntimeConfig;

struct Server {
    url: String,
    requests: Arc<Mutex<Vec<Value>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Server {
    async fn start(handler: impl Fn(&Value) -> (u16, Value) + Send + 'static) -> Self {
        Self::start_async(move |payload| std::future::ready(handler(&payload))).await
    }

    async fn start_async<F>(handler: impl Fn(Value) -> F + Send + 'static) -> Self
    where
        F: std::future::Future<Output = (u16, Value)> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = requests.clone();
        let task = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let (body_start, content_length) = loop {
                    let mut buffer = [0; 4096];
                    let count = socket.read(&mut buffer).await.unwrap();
                    assert!(count > 0, "embedding client closed before sending headers");
                    bytes.extend_from_slice(&buffer[..count]);
                    if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]);
                        assert!(headers.starts_with("POST /v1/embeddings "));
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .expect("content-length");
                        break (end + 4, length);
                    }
                };
                while bytes.len() < body_start + content_length {
                    let mut buffer = [0; 4096];
                    let count = socket.read(&mut buffer).await.unwrap();
                    assert!(count > 0, "embedding client closed before sending JSON");
                    bytes.extend_from_slice(&buffer[..count]);
                }
                let payload: Value =
                    serde_json::from_slice(&bytes[body_start..body_start + content_length])
                        .unwrap();
                captured.lock().unwrap().push(payload.clone());
                let (status, response) = handler(payload).await;
                let response = response.to_string();
                socket.write_all(format!("HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
            }
        });
        Self {
            url,
            requests,
            task,
        }
    }

    fn provider(&self) -> OpenAIEmbeddingProvider {
        OpenAIEmbeddingProvider::new(
            "test",
            &self.url,
            "test-key",
            "test-embedding",
            Some(2),
            Some("cosine"),
            false,
            None,
            None,
        )
    }

    fn sizes(&self) -> Vec<usize> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .map(|value| value["input"].as_array().unwrap().len())
            .collect()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn success(payload: &Value) -> (u16, Value) {
    // Return reverse order with request-local indices. Each HTTP response
    // restarts at index 0; the final output must still match the caller's order.
    let data = payload["input"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .rev()
        .map(|(index, value)| {
            let text = value.as_str().unwrap();
            let marker = text.parse::<f32>().unwrap_or(text.len() as f32);
            json!({ "index": index, "embedding": [marker, 1.0] })
        })
        .collect::<Vec<_>>();
    (200, json!({ "data": data }))
}

fn count_limited(payload: &Value, max: usize) -> (u16, Value) {
    let count = payload["input"].as_array().unwrap().len();
    if count <= max {
        return success(payload);
    }
    (
        400,
        json!({ "error": {
            "code": "InvalidParameter", "param": "input", "type": "BadRequest",
            "message": format!("The parameter `input` specified in the request are not valid: Embeddings API input limit exceeded: max {max}, got {count}. Request id: test-request")
        }}),
    )
}

fn inputs(count: usize) -> Vec<String> {
    (0..count).map(|index| index.to_string()).collect()
}
fn expected(count: usize) -> Vec<Vec<f32>> {
    (0..count).map(|index| vec![index as f32, 1.0]).collect()
}

#[tokio::test]
async fn twelve_inputs_split_into_ten_and_two_with_correct_vector_order() {
    let server = Server::start(|payload| count_limited(payload, 10)).await;
    let vectors = server
        .provider()
        .embed_documents(&inputs(12))
        .await
        .unwrap();
    assert_eq!(server.sizes(), vec![10, 2]);
    assert_eq!(vectors, expected(12));
}

#[tokio::test]
async fn larger_input_lists_are_bounded_and_empty_lists_do_not_call_the_api() {
    let server = Server::start(|payload| count_limited(payload, 10)).await;
    let provider = server.provider();
    assert!(provider.embed_documents(&[]).await.unwrap().is_empty());
    assert!(server.sizes().is_empty());
    assert_eq!(
        provider.embed_documents(&inputs(31)).await.unwrap(),
        expected(31)
    );
    assert_eq!(server.sizes(), vec![10, 10, 10, 1]);
}

#[tokio::test]
async fn smaller_reported_batch_limits_are_used_for_the_remaining_inputs() {
    let server = Server::start(|payload| count_limited(payload, 3)).await;
    assert_eq!(
        server
            .provider()
            .embed_documents(&inputs(12))
            .await
            .unwrap(),
        expected(12)
    );
    assert_eq!(server.sizes(), vec![10, 3, 3, 3, 3]);
}

#[tokio::test]
async fn payload_too_large_halves_batches_without_losing_order() {
    let server = Server::start(|payload| {
        if payload["input"].as_array().unwrap().len() > 2 {
            (413, json!({"error": {"message": "request body too large"}}))
        } else {
            success(payload)
        }
    })
    .await;
    assert_eq!(
        server
            .provider()
            .embed_documents(&inputs(12))
            .await
            .unwrap(),
        expected(12)
    );
    assert_eq!(server.sizes(), vec![10, 5, 2, 2, 2, 2, 2, 2]);
}

#[tokio::test]
async fn authentication_rate_limits_and_non_batch_errors_are_not_split_retried() {
    for (status, message) in [
        (401, "invalid API key"),
        (429, "rate limit exceeded"),
        (400, "invalid model"),
        (400, "input token limit exceeded: max 10, got 200"),
        (500, "internal server error"),
    ] {
        let server = Server::start(move |_| (status, json!({"error": {"message": message}}))).await;
        let error = server
            .provider()
            .embed_documents(&inputs(12))
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains(message.split(':').next().unwrap()),
            "keep useful diagnostics: {error}"
        );
        assert_eq!(
            server.sizes().len(),
            1,
            "do not amplify {status} into many requests"
        );
    }
}

#[tokio::test]
async fn singleton_and_invalid_batch_limits_terminate_without_looping() {
    for message in [
        "Embeddings API input limit exceeded: max 0, got 1",
        "Embeddings API input limit exceeded: max 10, got 12",
    ] {
        let server = Server::start(move |_| (400, json!({"error": {"message": message}}))).await;
        assert!(server.provider().embed_documents(&inputs(1)).await.is_err());
        assert_eq!(server.sizes(), vec![1]);
    }
}

#[tokio::test]
async fn malformed_response_indices_cannot_silently_attach_vectors_to_wrong_memories() {
    for indices in [[0, 0], [0, 2]] {
        let server = Server::start(move |_| (200, json!({"data": indices.iter().map(|index| json!({"index": index, "embedding": [1.0, 2.0]})).collect::<Vec<_>>()}))).await;
        assert!(server.provider().embed_documents(&inputs(2)).await.is_err());
        assert_eq!(server.sizes(), vec![2]);
    }
}

#[tokio::test]
async fn twelve_memories_reach_an_active_index_through_the_real_http_adapter() {
    let server = Server::start(|payload| count_limited(payload, 10)).await;
    let dir =
        std::env::temp_dir().join(format!("worldbase-http-embedding-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(Store::open(&dir.join("app.sqlite")).unwrap());
    for index in 0..12 {
        store
            .save_workspace_memory(
                &serde_json::from_value(json!({
                    "id": format!("fact-{index}"), "scopeType": "user", "scopeId": "local-user",
                    "title": format!("事实 {index}"), "summary": format!("用户保存的事实 {index}")
                }))
                .unwrap(),
            )
            .unwrap();
    }
    // A pre-upgrade projection can still be queued with raw source content.
    let mut legacy = store
        .get_embedding_document("memory", "fact-1")
        .unwrap()
        .unwrap();
    legacy.embedding_text.push_str(" Private AX123");
    legacy.content_hash = "stale".into();
    store.upsert_embedding_document(&legacy).unwrap();
    let queue = MemoryEmbeddingQueue::new(store.clone());
    queue
        .set_config(Some(MemoryEmbeddingRuntimeConfig {
            provider_id: "test".into(),
            base_url: server.url.clone(),
            api_key: "test-key".into(),
            model_id: "test-embedding".into(),
            dimensions: Some(2),
            distance: Some("cosine".into()),
            normalized: None,
            query_prefix: None,
            document_prefix: None,
        }))
        .await;
    assert_eq!(queue.drain_once().await, 12);
    assert!(!server
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| r.to_string().contains("AX123")));
    let status = queue.index_status().await.unwrap();
    assert_eq!(status["state"], "ready", "{status}");
    assert_eq!(status["documents"]["indexed"], 12);
    assert_eq!(status["documents"]["failed"], 0);
    assert_eq!(
        store
            .count_embedding_jobs_by_status()
            .unwrap()
            .get("succeeded"),
        Some(&12)
    );
    assert_eq!(server.sizes(), vec![10, 2]);
    drop(queue);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn privacy_masks_query_documents_and_prefixes_even_on_batch_retry() {
    let server = Server::start(|payload| count_limited(payload, 1)).await;
    let dir = std::env::temp_dir().join(format!("worldbase-privacy-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(Store::open(&dir.join("app.sqlite")).unwrap());
    let queue = MemoryEmbeddingQueue::new(store.clone());
    let config = MemoryEmbeddingRuntimeConfig {
        provider_id: "test".into(),
        base_url: server.url.clone(),
        api_key: "test-key".into(),
        model_id: "embed".into(),
        dimensions: Some(2),
        distance: None,
        normalized: None,
        query_prefix: Some("query prefix@example.com ".into()),
        document_prefix: Some("document prefix@example.com ".into()),
    };
    queue.set_config(Some(config.clone())).await;
    let provider = queue.provider_for(&config);
    store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    provider.embed_query("me@example.com").await.unwrap();
    provider
        .embed_documents(&["phone 13800138000".into(), "password=hidden123".into()])
        .await
        .unwrap();
    // A later query can repeat a credential without the original label.
    provider.embed_query("lookup hidden123").await.unwrap();
    store
        .set_setting(worldbase_privacy::SETTING, &json!(false))
        .unwrap();
    provider.embed_query("me@example.com").await.unwrap();
    assert_eq!(server.sizes(), vec![1, 2, 1, 1, 1, 1]);
    let requests = server.requests.lock().unwrap();
    for body in requests.iter() {
        let body = body.to_string();
        assert!(!body.contains("@example.com"));
        assert!(!body.contains("13800138000"));
        assert!(!body.contains("hidden123"));
    }
    assert_eq!(
        requests[4]["input"][0],
        "query [REDACTED_email] lookup [REDACTED_password]"
    );
    assert_eq!(
        requests[5]["input"][0],
        "query [REDACTED_email] [REDACTED_email]"
    );
    drop(provider);
    drop(queue);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

struct QueueFixture {
    dir: std::path::PathBuf,
    store: Arc<Store>,
    queue: Arc<MemoryEmbeddingQueue>,
}

impl QueueFixture {
    fn new(count: usize) -> Self {
        let dir =
            std::env::temp_dir().join(format!("worldbase-embedding-test-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Store::open(&dir.join("app.sqlite")).unwrap());
        for index in 0..count {
            store.save_workspace_memory(&serde_json::from_value(json!({
                "id": format!("fact-{index}"), "scopeType": "user", "scopeId": "local-user",
                "title": format!("contact-{index}"), "summary": format!("Email test{index}@example.com")
            })).unwrap()).unwrap();
        }
        let queue = MemoryEmbeddingQueue::new(store.clone());
        Self { dir, store, queue }
    }

    async fn register(&self, server: &Server) -> MemoryEmbeddingRuntimeConfig {
        let config = MemoryEmbeddingRuntimeConfig {
            provider_id: "test".into(),
            base_url: server.url.clone(),
            api_key: "test-key".into(),
            model_id: "test-embedding".into(),
            dimensions: Some(2),
            distance: None,
            normalized: None,
            query_prefix: None,
            document_prefix: None,
        };
        self.queue.set_config(Some(config.clone())).await;
        config
    }
}

impl Drop for QueueFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn disabled_chat_redaction_still_masks_cross_batch_secrets_and_chat_aliases() {
    let fixture = QueueFixture::new(0);
    let server = Server::start(|payload| count_limited(payload, 3)).await;
    let config = fixture.register(&server).await;
    let mut texts = inputs(12);
    texts[0] = "lookup hidden123".into();
    texts[1] = "reference [WB_email_1234567890abcdef_1]".into();
    texts[10] = json!({"api_key":"another-secret"}).to_string();
    texts[11] = "password=hidden123".into();
    for provider in [
        fixture.queue.provider_for(&config),
        Arc::new(server.provider()) as Arc<dyn EmbeddingProvider>,
    ] {
        provider.embed_documents(&texts).await.unwrap();
        provider.embed_query("test@example.com").await.unwrap();
    }
    let requests = server.requests.lock().unwrap();
    let sent = serde_json::to_string(&*requests).unwrap();
    for secret in ["hidden123", "WB_email", "another-secret", "@example.com"] {
        assert!(!sent.contains(secret));
    }
    assert_eq!(requests[0]["input"][0], "lookup [REDACTED_password]");
    assert!(sent.contains("[REDACTED_email]"));
    assert!(sent.contains("[REDACTED_apiKey]"));
    assert_eq!(texts[0], "lookup hidden123");
}

#[tokio::test]
async fn legacy_index_rebuilds_protected_and_chat_toggles_do_not_resend() {
    let fixture = QueueFixture::new(1);
    let server = Server::start(success).await;
    let config = fixture.register(&server).await;
    fixture
        .store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    assert_eq!(fixture.queue.drain_once().await, 1);
    let previous = fixture
        .store
        .active_embedding_generation()
        .unwrap()
        .unwrap();
    let db = rusqlite::Connection::open(fixture.store.memory_database_file()).unwrap();
    let previous_hits = || {
        fixture
            .store
            .recall_semantic_entries_with_vector(
                &previous.id,
                &[1.0, 1.0],
                &["user:local-user".into()],
                5,
            )
            .unwrap()
    };
    assert_eq!(previous_hits().len(), 1);
    db.execute(
        "UPDATE embedding_generations SET preprocess_version='pp-v1'",
        [],
    )
    .unwrap();
    assert!(previous_hits().is_empty());
    assert_eq!(
        fixture.queue.index_status().await.unwrap()["state"],
        "waiting"
    );
    fixture
        .store
        .set_setting(worldbase_privacy::SETTING, &json!(false))
        .unwrap();
    assert_eq!(fixture.queue.drain_once().await, 1);
    let rebuilt = fixture
        .store
        .active_embedding_generation()
        .unwrap()
        .unwrap();
    assert_ne!(previous.id, rebuilt.id);
    assert!(rebuilt.matches_config(&config));
    fixture
        .store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    assert_eq!(fixture.queue.drain_once().await, 0);
    fixture
        .store
        .set_setting(worldbase_privacy::SETTING, &json!(false))
        .unwrap();
    assert_eq!(fixture.queue.drain_once().await, 0);
    assert_eq!(server.sizes(), vec![1, 1]);
    let requests = server.requests.lock().unwrap();
    assert_eq!(requests[0], requests[1]);
    assert!(requests[1].to_string().contains("[REDACTED_email]"));
    assert!(!requests[1].to_string().contains("@example.com"));
}

#[tokio::test]
async fn a_config_change_invalidates_inflight_batches_and_old_query_handles() {
    let fixture = QueueFixture::new(12);
    let queue = fixture.queue.clone();
    let server = Server::start_async(move |payload| {
        let queue = queue.clone();
        async move {
            let old = queue.config().await;
            queue.set_config(None).await;
            queue.set_config(old).await;
            count_limited(&payload, 2)
        }
    })
    .await;
    let config = fixture.register(&server).await;
    let provider = fixture.queue.provider_for(&config);
    assert_eq!(fixture.queue.drain_once().await, 0);
    assert!(fixture.queue.is_current_config(&config).await);
    assert!(provider.embed_query("later query").await.is_err());
    assert_eq!(server.sizes(), vec![10]);
    assert_eq!(
        fixture
            .store
            .count_embedding_jobs_by_status()
            .unwrap()
            .get("queued"),
        Some(&12)
    );
    let next = Server::start(success).await;
    fixture.register(&next).await;
    assert!(!fixture.queue.is_current_config(&config).await);
    assert!(fixture
        .queue
        .provider_for(&config)
        .embed_query("stale")
        .await
        .is_err());
    assert_eq!(fixture.queue.drain_once().await, 12);
    assert_eq!(next.sizes(), vec![10, 2]);
    assert_eq!(server.sizes(), vec![10]);
}

#[tokio::test]
async fn forgotten_and_inactive_documents_do_not_leave_the_machine_on_retry() {
    let fixture = QueueFixture::new(12);
    let store = fixture.store.clone();
    let server = Server::start(move |payload| {
        store.delete_workspace_memory("fact-11").unwrap();
        success(payload)
    })
    .await;
    fixture.register(&server).await;
    assert_eq!(fixture.queue.drain_once().await, 0);
    assert_eq!(server.sizes(), vec![10]);
    let db = rusqlite::Connection::open(fixture.store.memory_database_file()).unwrap();
    db.execute(
        "UPDATE memory_entries SET status='superseded' WHERE id='fact-0'",
        [],
    )
    .unwrap();
    db.execute(
        "UPDATE memory_entries SET expires_at='2000-01-01' WHERE id='fact-1'",
        [],
    )
    .unwrap();
    db.execute("DELETE FROM memory_entries WHERE id='fact-2'", [])
        .unwrap();
    let next = Server::start(success).await;
    fixture.register(&next).await;
    assert_eq!(fixture.queue.drain_once().await, 8);
    assert_eq!(fixture.queue.drain_once().await, 0);
    assert_eq!(
        fixture.queue.index_status().await.unwrap()["state"],
        "ready"
    );
    assert_eq!(next.sizes(), vec![8]);
    let sent = next.requests.lock().unwrap()[0].to_string();
    for id in [0, 1, 2, 11] {
        assert!(!sent.contains(&format!("contact-{id}。")));
        assert!(fixture
            .store
            .get_embedding_document("memory", &format!("fact-{id}"))
            .unwrap()
            .is_none());
    }
    assert!(fixture
        .store
        .get_workspace_memory("fact-0")
        .unwrap()
        .is_some());
    assert!(fixture
        .store
        .get_workspace_memory("fact-1")
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn echoed_provider_input_is_never_in_diagnostics_or_durable_job_errors() {
    let fixture = QueueFixture::new(1);
    let server = Server::start(|payload| {
        (
            403,
            json!({"error":{
                "code":"InvalidSubscription", "message":"do-not-persist", "echoed":payload
            }}),
        )
    })
    .await;
    fixture.register(&server).await;
    assert_eq!(fixture.queue.drain_once().await, 1);
    let status = fixture.queue.index_status().await.unwrap();
    let db = rusqlite::Connection::open(fixture.store.memory_database_file()).unwrap();
    let (job, document): (String,String) = db.query_row(
        "SELECT j.error_message, d.last_error FROM embedding_jobs j JOIN embedding_documents d ON d.id=j.document_id",
        [], |row| Ok((row.get(0)?,row.get(1)?))).unwrap();
    for diagnostic in [&job, &document, status["lastError"].as_str().unwrap()] {
        assert!(diagnostic.contains("InvalidSubscription"));
        assert!(diagnostic.contains("403"));
        assert!(!diagnostic.contains("do-not-persist"));
        assert!(!diagnostic.contains("contact-0"));
    }
}
