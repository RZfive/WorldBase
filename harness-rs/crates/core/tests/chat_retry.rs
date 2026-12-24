//! Count actual POSTs across both the agent stream loop and HTTP retry layer.
//! Only the loopback listener receives synthetic prompts.
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};
use worldbase_core::{dispatcher::dispatch, ConnectionContext, Hub};
use worldbase_memory::Store;
use worldbase_protocol::{event::EventKind, types::Capabilities};
use worldbase_providers::OpenAIProvider;

enum Reply {
    Busy,
    JobAccepted,
    Success,
}

async fn respond(socket: TcpStream, reply: &Reply) {
    let mut socket = BufReader::new(socket);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(socket.read_line(&mut head).await.unwrap(), 0);
    }
    assert!(head.starts_with("POST /v1/chat/completions HTTP/"));
    let length = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
        .unwrap()
        .1
        .trim()
        .parse()
        .unwrap();
    socket.read_exact(&mut vec![0; length]).await.unwrap();
    let (status, body) = match reply {
        Reply::Busy => ("503 Service Unavailable\r\nRetry-After: 0", "test-busy"),
        Reply::JobAccepted => ("503 Service Unavailable\r\nRetry-After: 0\r\nx-job-id: my-job", "test-job"),
        Reply::Success => ("200 OK\r\nContent-Type: text/event-stream",
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"),
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket
        .get_mut()
        .write_all(response.as_bytes())
        .await
        .unwrap();
}

async fn exercise(script: &[Reply], expected_failure: Option<&str>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(&dir.path().join("test.sqlite")).unwrap());
    let id = store.create_conversation("retry", None).unwrap().id;
    let hub = Hub::new_with_plugins_root(dir.path().to_owned(), store, dir.path().join("plugins"))
        .unwrap();
    hub.set_custom_provider(Arc::new(OpenAIProvider::new(
        "test-key".into(),
        "test-model".into(),
        Some(format!("http://{}/v1", listener.local_addr().unwrap())),
    )));
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let run = dispatch(
        &hub,
        &ctx,
        "chat.send",
        json!({
            "conversationId": id, "text":"reply ok", "allowedToolNames":["read_file"],
            "subagents":{"mode":"off"}
        }),
    )
    .await
    .unwrap();
    let mut attempts = 0;
    let mut resets = 0;
    let mut answer = String::new();
    let error = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            tokio::select! {
                next = listener.accept() => {
                    // Keep returning the final status on unexpected replays so
                    // a regression reports the full observed amplification.
                    let reply = script.get(attempts).unwrap_or_else(|| script.last().unwrap());
                    attempts += 1;
                    respond(next.unwrap().0, reply).await;
                }
                frame = events.recv() => {
                    let frame = frame.unwrap();
                    if frame.stream_id != run["streamId"].as_str().unwrap() {
                        continue;
                    }
                    match frame.kind {
                        EventKind::Delta {text} => answer.push_str(&text),
                        EventKind::Done { .. } => break None,
                        EventKind::Error {message} => break Some(message),
                        EventKind::Reset => resets += 1,
                        _ => {}
                    }
                }
            }
        }
    })
    .await
    .expect("chat did not terminate");
    assert_eq!(attempts, script.len(), "actual HTTP POST count");
    assert_eq!(resets, 0, "agent restarted the HTTP request");
    match expected_failure {
        Some(reason) => {
            assert!(error.unwrap().contains(reason));
            assert!(answer.is_empty());
        }
        None => {
            assert!(error.is_none(), "{error:?}");
            assert_eq!(answer, "ok");
        }
    }
}

#[tokio::test]
async fn agent_does_not_multiply_exhausted_transport_attempts() {
    exercise(&[Reply::Busy, Reply::Busy, Reply::Busy], Some("test-busy")).await;
}

#[tokio::test]
async fn accepted_job_is_not_replayed_even_after_a_server_error() {
    exercise(&[Reply::JobAccepted], Some("test-job")).await;
}

#[tokio::test]
async fn transient_rejection_still_recovers_in_the_same_turn() {
    exercise(&[Reply::Busy, Reply::Success], None).await;
}
