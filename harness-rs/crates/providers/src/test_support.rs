//! HTTP-level regression checks shared by the three chat adapters.

use crate::{ChatOptions, LlmMessage, LlmRole, Provider, StreamChunk};
use futures::StreamExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub(crate) fn opencode_client(address: std::net::SocketAddr) -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .resolve("opencode.ai", address)
        .build()
        .unwrap()
}

async fn read_request(socket: &mut TcpStream) -> (String, String) {
    let mut buffer = Vec::new();
    loop {
        let mut chunk = [0u8; 4096];
        let count = socket.read(&mut chunk).await.unwrap();
        assert!(count > 0);
        buffer.extend_from_slice(&chunk[..count]);
        if let Some(end) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buffer[..end]).to_string();
            let length = header(&head, "content-length")
                .unwrap()
                .parse::<usize>()
                .unwrap();
            if buffer.len() >= end + 4 + length {
                return (
                    head,
                    String::from_utf8_lossy(&buffer[end + 4..]).to_string(),
                );
            }
        }
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// Exercise the actual adapter, including its retry loop and SSE parser.
/// The first request fails transiently; two turns share a conversation ID,
/// a fork uses another ID, and a standalone operation gets an independent ID.
pub(crate) async fn assert_opencode_sessions(
    provider: &dyn Provider,
    listener: TcpListener,
    path: &'static str,
    sse: &'static str,
) {
    let server = tokio::spawn(async move {
        let mut sessions = Vec::new();
        for index in 0..5 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, body) = read_request(&mut socket).await;
            assert!(head.starts_with(&format!("POST {path} HTTP/1.1")));
            assert_eq!(header(&head, "authorization"), Some("Bearer test-key"));
            assert_eq!(
                header(&head, "user-agent"),
                Some(concat!("WorldBase/", env!("CARGO_PKG_VERSION")))
            );
            if path.ends_with("/messages") {
                assert_eq!(header(&head, "x-api-key"), Some("test-key"));
                assert_eq!(header(&head, "anthropic-version"), Some("2023-06-01"));
            }
            let session = header(&head, "x-opencode-session").unwrap().to_string();
            assert!(!session.is_empty());
            sessions.push(session);
            let body: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert!(
                body.get("session_id").is_none(),
                "session identity belongs in headers"
            );
            let (status, content_type, payload) = if index == 0 {
                (
                    "503 Service Unavailable",
                    "application/json",
                    r#"{"error":{"message":"temporary"}}"#,
                )
            } else {
                ("200 OK", "text/event-stream", sse)
            };
            socket.write_all(format!(
                "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                payload.len()
            ).as_bytes()).await.unwrap();
        }
        sessions
    });
    for session in [
        Some("conversation-a"),
        Some("conversation-a"),
        Some("conversation-fork"),
        None,
    ] {
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, "hi")],
                Vec::new(),
                16,
                ChatOptions {
                    session_id: session.map(str::to_owned),
                    ..ChatOptions::default()
                },
            )
            .await
            .unwrap();
        let mut completed = false;
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::Completed { assistant, .. } = chunk.unwrap() {
                assert_eq!(assistant.text_view(), "ok");
                completed = true;
            }
        }
        assert!(completed);
    }
    let sessions = server.await.unwrap();
    assert_eq!(
        &sessions[..3],
        &["conversation-a", "conversation-a", "conversation-a"]
    );
    assert_eq!(sessions[3], "conversation-fork");
    assert!(uuid::Uuid::parse_str(&sessions[4]).is_ok());
}

fn relay_providers(base_url: String) -> [Box<dyn Provider>; 3] {
    [
        Box::new(crate::OpenAIProvider::new(
            "test-key".into(),
            "chat".into(),
            Some(base_url.clone()),
        )),
        Box::new(crate::OpenAIResponsesProvider::new(
            "test-key".into(),
            "chat".into(),
            Some(base_url.clone()),
        )),
        Box::new(
            crate::AnthropicProvider::new("test-key".into(), "chat".into(), Some(base_url))
                .unwrap(),
        ),
    ]
}

async fn relay_stream(provider: &dyn Provider, session: Option<&str>) -> crate::ChunkStream {
    provider
        .chat_stream(
            Some("shared system"),
            vec![LlmMessage::text(LlmRole::User, "same opening message")],
            Vec::new(),
            16,
            ChatOptions {
                session_id: session.map(str::to_owned),
                ..Default::default()
            },
        )
        .await
        .unwrap()
}

async fn reply(socket: &mut TcpStream, status: &str, data: &str) {
    socket.write_all(format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{data}", data.len()
    ).as_bytes()).await.unwrap();
}

#[tokio::test]
async fn relay_separates_identical_prompts_and_anonymous_calls_but_keeps_retries() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let providers = relay_providers(format!("http://{}/v1", listener.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        let mut sessions = Vec::new();
        for index in 0..18 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, body) = read_request(&mut socket).await;
            assert!(!head.contains("private-") && !body.contains("private-"));
            assert!(!head.contains("x-opencode-session"));
            sessions.push(header(&head, "x-session-id").unwrap_or_default().to_owned());
            if index % 6 == 0 {
                reply(&mut socket, "503 Service Unavailable", "").await;
                continue;
            }
            let data = match index / 6 {
                0 => "data: [DONE]\n\n",
                1 => "data: {\"type\":\"response.completed\",\"response\":{}}\n\n",
                _ => "data: {\"type\":\"message_stop\"}\n\n",
            };
            reply(&mut socket, "200 OK", data).await;
        }
        sessions
    });
    for provider in providers {
        for id in [
            Some("private-a"),
            Some("private-b"),
            Some("private-a"),
            None,
            None,
        ] {
            let mut stream = relay_stream(provider.as_ref(), id).await;
            assert!(matches!(
                stream.next().await.unwrap().unwrap(),
                StreamChunk::Completed { .. }
            ));
        }
    }
    let sessions = server.await.unwrap();
    for ids in sessions.chunks_exact(6) {
        assert!(ids.iter().all(|id| !id.is_empty()));
        assert_eq!(ids[0], ids[1]);
        assert_eq!(ids[0], ids[3]);
        let unique: std::collections::HashSet<_> = ids.iter().collect();
        assert_eq!(unique.len(), 4);
    }
}

#[tokio::test]
async fn relay_rejects_changed_response_id_before_emitting_unrelated_output() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let providers = relay_providers(format!("http://{}/v1", listener.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        for events in [
            [
                r#"{"id":"chat_a","choices":[{"delta":{}}]}"#,
                r#"{"id":"chat_b","choices":[{"delta":{"content":"wrong"}}]}"#,
                "[DONE]",
            ],
            [
                r#"{"type":"response.created","response":{"id":"resp_a"}}"#,
                r#"{"type":"response.completed","response":{"id":"resp_b","output":[{"type":"function_call","call_id":"wrong","name":"lookup","arguments":"{}"}]}}"#,
                "[DONE]",
            ],
            [
                r#"{"type":"message_start","message":{"id":"msg_a"}}"#,
                r#"{"type":"message_start","message":{"id":"msg_b"}}"#,
                r#"{"type":"message_stop"}"#,
            ],
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            let data = events.map(|event| format!("data: {event}\n\n")).concat();
            reply(&mut socket, "200 OK", &data).await;
        }
    });
    for provider in providers {
        let mut stream = relay_stream(provider.as_ref(), Some("private-a")).await;
        let error = stream.next().await.unwrap().unwrap_err();
        assert!(!error.to_string().contains("wrong"));
        assert!(stream.next().await.is_none());
    }
    server.await.unwrap();
}
