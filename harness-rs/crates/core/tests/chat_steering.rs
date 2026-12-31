//! Exercise live steering through the same RPC and event path as both clients.
use futures::StreamExt;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use worldbase_core::{dispatcher::dispatch, ConnectionContext, Hub};
use worldbase_protocol::{event::EventKind, types::Capabilities};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmRole, LlmTool, MockProvider, MockTurn,
    Provider, StreamChunk,
};

#[derive(Default)]
struct ObserveRequests {
    requests: Mutex<Vec<Vec<LlmMessage>>>,
}

#[async_trait::async_trait]
impl Provider for ObserveRequests {
    fn name(&self) -> &str {
        "steering-test"
    }
    fn model(&self) -> &str {
        "test"
    }

    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<LlmMessage>,
        tools: Vec<LlmTool>,
        max_tokens: u32,
        options: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        let index = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(messages.clone());
            requests.len()
        };
        let turn = if index == 1 {
            if messages.last().unwrap().text_view() != "tools" {
                // No completion is forthcoming. The user must be able to
                // redirect the model without waiting for a turn boundary.
                return Ok(Box::pin(
                    futures::stream::iter([
                        Ok(StreamChunk::ThinkingDelta("private".into())),
                        Ok(StreamChunk::TextDelta("Draft".into())),
                    ])
                    .chain(futures::stream::pending()),
                ));
            }
            vec![
                ("first".into(), "host_step".into(), json!({"index":1})),
                ("second".into(), "host_step".into(), json!({"index":2})),
            ]
        } else {
            vec![(
                "end".into(),
                "finish_task".into(),
                json!({"task_summary":"Revised"}),
            )]
        };
        MockProvider::new(
            "test",
            vec![MockTurn {
                text: String::new(),
                tool_calls: turn,
                stream_in_chunks: true,
            }],
        )
        .chat_stream(system, messages, tools, max_tokens, options)
        .await
    }
}

async fn exercise(tools: bool) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&dir.path().join("test.sqlite")).unwrap());
    let id = store.create_conversation("steer", None).unwrap().id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .unwrap();
    let provider = Arc::new(ObserveRequests::default());
    hub.set_custom_provider(provider.clone());
    let ctx = ConnectionContext::new(if tools {
        Capabilities::desktop()
    } else {
        Capabilities::mobile("mobile-ios")
    });
    let mut events = hub.event_tx.subscribe();
    let mut params = json!({"conversationId": id, "text": if tools {"tools"} else {"draft"}});
    if tools {
        params["customTools"] = json!([{
            "name":"host_step", "description":"test", "inputSchema":{"type":"object"},
            "domain":"host", "permission":"allow"
        }]);
    }
    let run = dispatch(&hub, &ctx, "chat.send", params).await.unwrap();
    let stream_id = &run["streamId"];
    let steer = |id: Value, text: &str| {
        dispatch(
            &hub,
            &ctx,
            "chat.steer",
            json!({"streamId":id, "text":text}),
        )
    };
    let mut corrections = vec![];
    let mut host_calls = 0;
    let mut submitted = false;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(8), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame.stream_id, stream_id.as_str().unwrap());
        let request = match frame.kind {
            EventKind::Delta { text } if text == "Draft" => None,
            EventKind::HostRequest { request_id, .. } => {
                host_calls += 1;
                Some(request_id)
            }
            EventKind::Steered { content } => {
                corrections.push(content);
                continue;
            }
            EventKind::Error { message } => panic!("{message}"),
            EventKind::Done { stop_reason } => {
                assert_ne!(stop_reason, "aborted");
                break;
            }
            _ => continue,
        };
        assert!(!submitted, "a stale tool ran after the correction");
        submitted = true;
        assert!(steer(stream_id.clone(), " ").await.is_err());
        assert_eq!(
            steer(json!("wrong-stream"), "ignored").await.unwrap()["queued"],
            false
        );
        for text in [" 改成中文 ", "只写一段"] {
            assert_eq!(
                steer(stream_id.clone(), text).await.unwrap()["queued"],
                true
            );
        }
        if let Some(request) = request {
            assert!(hub.host_respond(&request, json!({"value":"original result"})));
        }
    }
    assert_eq!(host_calls, usize::from(tools));
    assert_eq!(corrections, ["改成中文", "只写一段"]);
    assert_eq!(
        steer(stream_id.clone(), "late").await.unwrap()["queued"],
        false
    );
    let replay = dispatch(
        &hub,
        &ctx,
        "chat.resume",
        json!({"streamId":stream_id, "afterSeq":-1}),
    )
    .await
    .unwrap();
    let replay = replay["events"].as_array().unwrap();
    assert_eq!(replay.iter().filter(|f| f["kind"] == "steered").count(), 2);
    assert_eq!(replay.iter().filter(|f| f["kind"] == "done").count(), 1);
    let requests = provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let next = &requests[1];
    let boundary = next.len() - 2;
    assert_eq!(next[boundary].role, LlmRole::User);
    assert_eq!(next[boundary].text_view(), "改成中文");
    assert_eq!(next[boundary + 1].text_view(), "只写一段");
    if tools {
        let results = &next[boundary - 1].content;
        assert_eq!(results.len(), 2);
        assert!(
            matches!(&results[0], ContentBlock::ToolResult {tool_use_id, is_error:false, ..} if tool_use_id == "first")
        );
        assert!(
            matches!(&results[1], ContentBlock::ToolResult {tool_use_id, is_error:true, ..} if tool_use_id == "second")
        );
    } else {
        assert_eq!(next[boundary - 1].role, LlmRole::Assistant);
        assert_eq!(next[boundary - 1].text_view(), "Draft");
    }
    let history = hub.store.list_messages(&id, 20).unwrap();
    let texts: Vec<_> = history.iter().map(|m| m.content.as_str()).collect();
    assert!(
        texts[..texts.len() - 1].ends_with(&["改成中文", "只写一段"])
            && texts.last().unwrap().ends_with("Revised"),
        "{texts:?}"
    );
    assert!(!texts.contains(&"private"));
}

#[tokio::test]
async fn steer_during_generation() {
    exercise(false).await;
}

#[tokio::test]
async fn steer_during_tool_waits_for_result_and_skips_stale_calls() {
    exercise(true).await;
}

/// The superseded request cannot finish until the replacement has started.
/// A synchronous drain would deadlock, and a detached writer could race Done.
struct DelayedUsage {
    before_headers: bool,
    hang: bool,
    calls: std::sync::atomic::AtomicUsize,
    started: tokio::sync::Notify,
    corrected: Arc<tokio::sync::Notify>,
}

#[async_trait::async_trait]
impl Provider for DelayedUsage {
    fn name(&self) -> &str {
        "usage-test"
    }
    fn model(&self) -> &str {
        "metered"
    }
    fn can_drain_usage(&self) -> bool {
        true
    }
    async fn chat_stream(
        &self,
        _: Option<&str>,
        _: Vec<LlmMessage>,
        _: Vec<LlmTool>,
        _: u32,
        _: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        use std::sync::atomic::Ordering;
        let first = self.calls.fetch_add(1, Ordering::SeqCst) == 0;
        let (text, input, output) = if first {
            ("obsolete", 1392, 281)
        } else {
            ("Revised", 1500, 11)
        };
        let completed = StreamChunk::Completed {
            assistant: LlmMessage {
                role: LlmRole::Assistant,
                content: vec![ContentBlock::ToolUse {
                    name: "finish_task".into(),
                    id: text.into(),
                    input: json!({"task_summary":text}),
                    raw_input: None,
                    input_error: None,
                }],
            },
            stop_reason: "tool_use".into(),
            usage: worldbase_providers::TokenUsage {
                input_tokens: input,
                output_tokens: output,
                cache_read_tokens: 100,
                input_includes_cache_read: true,
                ..Default::default()
            },
        };
        if !first {
            if self.hang {
                self.started.notify_one();
                return Ok(futures::stream::pending().boxed());
            }
            self.corrected.notify_one();
            return Ok(futures::stream::iter([Ok(completed)]).boxed());
        }
        self.started.notify_one();
        let gate = self.corrected.clone();
        let late = async move {
            gate.notified().await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok(StreamChunk::TextDelta("obsolete".into()))
        };
        let tail = futures::stream::iter([Ok(completed)]);
        if self.before_headers {
            Ok(futures::stream::iter([late.await]).chain(tail).boxed())
        } else {
            Ok(
                futures::stream::iter([Ok(StreamChunk::TextDelta("draft".into()))])
                    .chain(futures::stream::once(late))
                    .chain(tail)
                    .boxed(),
            )
        }
    }
}

async fn account_interruption(before_headers: bool, cancel: bool) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&dir.path().join("test.sqlite")).unwrap());
    let id = store.create_conversation("cost", None).unwrap().id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .unwrap();
    let provider = Arc::new(DelayedUsage {
        before_headers,
        hang: cancel,
        calls: Default::default(),
        started: Default::default(),
        corrected: Default::default(),
    });
    hub.set_custom_provider(provider.clone());
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));
    let mut events = hub.event_tx.subscribe();
    let run = dispatch(
        &hub,
        &ctx,
        "chat.send",
        json!({"conversationId":id, "text":"original"}),
    )
    .await
    .unwrap();
    let stream = &run["streamId"];
    provider.started.notified().await;
    if !before_headers {
        loop {
            if matches!(events.recv().await.unwrap().kind, EventKind::Delta {text} if text == "draft")
            {
                break;
            }
        }
    }
    let result = dispatch(
        &hub,
        &ctx,
        "chat.steer",
        json!({"streamId":stream,"text":"change"}),
    )
    .await
    .unwrap();
    assert_eq!(result["queued"], true);
    if cancel {
        provider.started.notified().await;
        dispatch(&hub, &ctx, "chat.abort", json!({"streamId":stream}))
            .await
            .unwrap();
    }
    let mut totals = (0, 0);
    let mut calls = 0;
    loop {
        match events.recv().await.unwrap().kind {
            EventKind::Usage {
                input_tokens,
                output_tokens,
                total_input_tokens,
                total_output_tokens,
                ..
            } => {
                totals.0 += input_tokens;
                totals.1 += output_tokens;
                calls += 1;
                assert_eq!(totals, (total_input_tokens, total_output_tokens));
            }
            EventKind::Done { stop_reason } => {
                assert_eq!(stop_reason == "aborted", cancel);
                break;
            }
            EventKind::Error { message } => panic!("{message}"),
            EventKind::Delta { text } => assert!(!text.contains("obsolete")),
            _ => {}
        }
    }
    assert_eq!(provider.calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(calls, if cancel { 0 } else { 2 });
    assert_eq!(totals, if cancel { (0, 0) } else { (2892, 292) });
    let summary = hub.store.usage_summary(1).unwrap();
    assert_eq!(
        (summary.total_input_tokens, summary.total_output_tokens),
        totals
    );
    assert_eq!(summary.cache.cache_read_tokens, 100 * calls);
    let history = hub.store.list_messages(&id, 20).unwrap();
    assert!(history.iter().all(|m| !m.content.contains("obsolete")));
    if !cancel {
        assert!(history.last().unwrap().content.contains("Revised"));
    }
}

#[tokio::test]
async fn corrections_account_for_superseded_requests_before_and_after_headers() {
    for before_headers in [true, false] {
        tokio::time::timeout(
            Duration::from_secs(5),
            account_interruption(before_headers, false),
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn explicit_abort_skips_the_final_accounting_grace_period() {
    tokio::time::timeout(
        Duration::from_millis(1500),
        account_interruption(true, true),
    )
    .await
    .unwrap();
}
