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
