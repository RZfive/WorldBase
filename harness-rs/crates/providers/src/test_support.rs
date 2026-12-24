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
async fn opencode_billing_is_counted_once_in_each_protocols_final_usage_event() {
    use serde_json::json;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let providers = relay_providers(format!("http://{}/v1", listener.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        let billing = json!({
            "billing_source": "go",
            "tokens": {
                "input": 128, "output": 20, "reasoning": 12,
                "cache_read": 8192, "cache_write_5m": 512, "cache_write_1h": 256
            }
        });
        for events in [
            vec![
                json!({"choices":[{"delta":{}, "finish_reason":"stop"}],"usage":null}),
                json!({"choices":[],"usage":{"prompt_tokens":128,"completion_tokens":20,"opencode":billing}}),
            ],
            vec![
                json!({"type":"response.completed","response":{"status":"completed","usage":{
                    "input_tokens":9088,"input_tokens_details":{"cached_tokens":8192},
                    "output_tokens":20,"opencode":billing
                }}}),
            ],
            vec![
                json!({"type":"message_start","message":{"usage":{"input_tokens":128,"cache_read_input_tokens":8192}}}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20,"opencode":billing}}),
                json!({"type":"message_stop"}),
            ],
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (headers, body) = read_request(&mut socket).await;
            let mut data: String = events
                .iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect();
            if headers.starts_with("POST /v1/chat/completions ") {
                let body: serde_json::Value = serde_json::from_str(&body).unwrap();
                assert_eq!(body["stream_options"]["include_usage"], true);
                data.push_str("data: [DONE]\n\n");
            }
            reply(&mut socket, "200 OK", &data).await;
        }
    });
    for provider in providers {
        let mut stream = relay_stream(provider.as_ref(), Some("conversation-a")).await;
        let StreamChunk::Completed { usage, .. } = stream.next().await.unwrap().unwrap() else {
            panic!("expected completed request");
        };
        assert_eq!(usage.input_tokens, 128);
        assert_eq!(usage.output_tokens, 20);
        assert_eq!(usage.cache_read_tokens, 8192);
        assert_eq!(usage.cache_creation_tokens, 768);
        assert!(!usage.input_includes_cache_read);
        assert_eq!(usage.total_input_tokens(), 9088);
    }
    server.await.unwrap();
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

mod request_repair {
    use super::*;
    use crate::{LlmTool, OpenAIProvider};
    use serde_json::{json, Value};
    use tokio::task::JoinHandle;

    const OK: &str = "200 OK";
    const BAD: &str = "400 Bad Request";
    const INVALID: &str = "422 Unprocessable Entity";
    const CHAT: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n";
    const RESPONSES: &str = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n";
    const ANTHROPIC: &str = "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"ok\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n";

    async fn scripted(
        script: Vec<(&'static str, &'static str)>,
    ) -> (String, JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, data) in script {
                let (mut socket, _) =
                    tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                        .await
                        .unwrap()
                        .unwrap();
                let (_, body) = read_request(&mut socket).await;
                requests.push(serde_json::from_str(&body).unwrap());
                reply(&mut socket, status, data).await;
            }
            requests
        });
        (url, server)
    }

    async fn turn(provider: &dyn Provider, budget: u32, thinking: bool) -> anyhow::Result<()> {
        let weather = LlmTool {
            name: "weather".into(),
            description: "look up".into(),
            input_schema: json!({"type":"object","properties":{"temperature":{"type":"number"}}}),
        };
        let mut stream = provider
            .chat_stream(
                Some("system"),
                vec![LlmMessage::text(LlmRole::User, "hello")],
                vec![weather],
                budget,
                ChatOptions {
                    enable_thinking: thinking,
                    ..Default::default()
                },
            )
            .await?;
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::Completed { assistant, .. } = chunk? {
                assert_eq!(assistant.text_view(), "ok");
                return Ok(());
            }
        }
        anyhow::bail!("missing completion")
    }

    #[tokio::test]
    async fn parameter_repairs_do_not_restart_chat_transport_retries() {
        const BUSY: (&str, &str) = ("503 Service Unavailable", "temporarily overloaded");
        let (url, server) = scripted(vec![
            BUSY,
            (BAD, "max_tokens is required"),
            BUSY,
            BUSY,
            (OK, CHAT),
        ])
        .await;
        let provider = OpenAIProvider::new("key".into(), "retry-test".into(), Some(url));
        let error = turn(&provider, 8192, true).await.unwrap_err();
        assert!(crate::retry_exhausted(&error));
        assert!(error.to_string().contains("temporarily overloaded"));
        // The next independent request starts fresh and failed negotiation
        // must not have committed a learned correction.
        turn(&provider, 8192, true).await.unwrap();
        let sent = server.await.unwrap();
        assert_eq!(sent.len(), 5);
        assert_eq!(sent[0], sent[1]);
        assert_eq!(sent[2]["max_tokens"], 8192);
        assert_eq!(sent[2], sent[3]);
        assert!(sent[4].get("max_tokens").is_none());
    }

    #[tokio::test]
    async fn chat_retries_a_rate_limit_but_stops_if_a_job_was_already_accepted() {
        let (url, server) = scripted(vec![
            ("429 Too Many Requests\r\nretry-after: 0", "try again"),
            (
                "503 Service Unavailable\r\nx-job-id: accepted",
                "job unavailable",
            ),
            (OK, CHAT),
        ])
        .await;
        let provider = OpenAIProvider::new("key".into(), "job-test".into(), Some(url));
        let error = turn(&provider, 8192, false).await.unwrap_err();
        assert!(crate::retry_exhausted(&error));
        assert!(error.to_string().contains("job unavailable"));
        turn(&provider, 8192, false).await.unwrap();
        assert_eq!(server.await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn chat_header_timeout_stops_without_reposting_or_sleeping_again() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = OpenAIProvider::new(
            "key".into(),
            "slow".into(),
            Some(format!("http://{}/v1", listener.local_addr().unwrap())),
        );
        let mut task = tokio::spawn(async move { turn(&provider, 8192, false).await });
        let (mut first, _) = listener.accept().await.unwrap();
        let _ = read_request(&mut first).await;
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(91)).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
        tokio::select! {
            result = &mut task => assert!(crate::retry_exhausted(&result.unwrap().unwrap_err())),
            _ = listener.accept() => panic!("retried the timed-out chat"),
            _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => panic!("retry did not terminate"),
        }
    }

    #[tokio::test]
    async fn changing_rejections_stop_at_the_retry_limit_without_poisoning_later_requests() {
        let (url, server) = scripted(vec![
            (BAD, "max_tokens is required"),
            (BAD, "max_tokens must not exceed 4096"),
            (BAD, "max_tokens must not exceed 2048"),
            (BAD, "max_tokens must not exceed 1024"),
            (BAD, "max_tokens must not exceed 512"),
            (OK, CHAT),
        ])
        .await;
        let provider = OpenAIProvider::new("key".into(), "test".into(), Some(url));
        let error = turn(&provider, 8192, true).await.unwrap_err();
        assert!(error.to_string().contains("must not exceed 512"));
        turn(&provider, 8192, true).await.unwrap();
        let sent = server.await.unwrap();
        assert_eq!(sent[4]["max_tokens"], 1024);
        assert!(sent[5].get("max_tokens").is_none());
    }

    #[tokio::test]
    async fn chat_learns_the_correct_field_and_ceiling_without_reusing_a_turn_budget() {
        let (url, server) = scripted(vec![
            (INVALID, r#"{"detail":[{"loc":["body","max_tokens"],"msg":"Field required","type":"missing"}]}"#),
            (BAD, r#"{"error":{"param":"max_tokens","message":"Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead."}}"#),
            (BAD, "max_completion_tokens must be less than or equal to 2048"),
            (INVALID, r#"{"error":{"param":"temperature","code":"unsupported_value"}}"#),
            (OK, CHAT), (OK, CHAT), (OK, CHAT), (OK, CHAT), (OK, CHAT),
        ]).await;
        let chat = |key: &str, model: &str| {
            OpenAIProvider::new(key.into(), model.into(), Some(url.clone()))
        };
        for budget in [8192, 256, 4096] {
            turn(&chat("key", "test"), budget, true).await.unwrap();
        }
        turn(&chat("other", "test"), 8192, true).await.unwrap();
        turn(&chat("key", "other"), 8192, true).await.unwrap();
        let sent = server.await.unwrap();
        assert_eq!(sent[1]["max_tokens"], 8192);
        assert_eq!(sent[2]["max_completion_tokens"], 8192);
        for (body, expected) in sent[4..7].iter().zip([2048, 256, 2048]) {
            assert_eq!(body["max_completion_tokens"], expected);
            assert!(body.get("max_tokens").is_none() && body.get("temperature").is_none());
        }
        for body in &sent[7..] {
            assert!(
                body.get("temperature").is_some() && body.get("max_completion_tokens").is_none()
            );
        }
        for body in &sent {
            for key in [
                "messages",
                "tools",
                "tool_choice",
                "reasoning_effort",
                "stream",
            ] {
                assert_eq!(body[key], sent[0][key]);
            }
        }
    }

    #[tokio::test]
    async fn responses_and_anthropic_reuse_only_their_own_confirmed_repairs() {
        let (url, server) = scripted(vec![
            (
                BAD,
                r#"{"error":{"param":"reasoning.effort","code":"unsupported_parameter"}}"#,
            ),
            (INVALID, "max_output_tokens is required"),
            (OK, RESPONSES),
            (OK, RESPONSES),
            (BAD, "max_tokens must not exceed 3072"),
            (OK, ANTHROPIC),
            (OK, ANTHROPIC),
        ])
        .await;
        let [_, responses, anthropic] = relay_providers(url);
        for budget in [4096, 1000] {
            turn(responses.as_ref(), budget, true).await.unwrap();
        }
        for thinking in [true, false] {
            turn(anthropic.as_ref(), 8192, thinking).await.unwrap();
        }
        let sent = server.await.unwrap();
        assert_eq!(sent[0]["reasoning"]["effort"], "medium");
        assert_eq!(sent[2]["max_output_tokens"], 4096);
        assert_eq!(sent[3]["max_output_tokens"], 1000);
        for body in &sent[1..4] {
            assert!(body.get("reasoning").is_none());
            for key in ["tools", "input", "instructions", "temperature"] {
                assert_eq!(body[key], sent[0][key]);
            }
        }
        assert_eq!(sent[4]["max_tokens"], 8192);
        assert_eq!(sent[5]["max_tokens"], 3072);
        assert_eq!(sent[5]["thinking"]["budget_tokens"], 2048);
        assert_eq!(sent[6]["max_tokens"], 3072);
        assert!(sent[6].get("thinking").is_none());
        assert_eq!(sent[4]["tools"], sent[5]["tools"]);
        assert_eq!(sent[4]["messages"], sent[5]["messages"]);
    }

    #[tokio::test]
    async fn no_learning_after_partial_output_or_failed_repairs_and_preserve_context_errors() {
        let temperature = "Unsupported parameter: temperature";
        let (url, server) = scripted(vec![
            (BAD, temperature),
            (OK, "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\ndata: {\"error\":{\"message\":\"invalid temperature\"}}\n\n"),
            (BAD, temperature),
            (BAD, "maximum context length is 4096 tokens; max_tokens must not exceed 100"),
            (BAD, r#"{"error":{"param":"tools[0].parameters","message":"invalid temperature"}}"#),
            ("401 Unauthorized", temperature),
            (OK, CHAT),
        ]).await;
        let provider = OpenAIProvider::new("key".into(), "test".into(), Some(url));
        for expected in [
            "stream error",
            "maximum context length is 4096 tokens",
            "tools[0]",
            "401",
        ] {
            let error = turn(&provider, 8192, false).await.unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
        }
        turn(&provider, 8192, false).await.unwrap();
        for (index, body) in server.await.unwrap().iter().enumerate() {
            assert_eq!(body.get("temperature").is_none(), matches!(index, 1 | 3));
        }
    }
}

// Some relays hold response headers until they have generated a reply. Advance
// the virtual clock only after the server has actually accepted the POST.
#[tokio::test]
async fn buffered_chat_keeps_the_original_request_through_a_slow_first_response() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider = crate::OpenAIProvider::new(
        "test-key".into(),
        "chat".into(),
        Some(format!("http://{}/v1", listener.local_addr().unwrap())),
    );
    let mut task = tokio::spawn(async move {
        let mut stream = relay_stream(&provider, None).await;
        stream.next().await.unwrap().unwrap()
    });
    let (mut first, _) = listener.accept().await.unwrap();
    let _ = read_request(&mut first).await;
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(65)).await;
    tokio::task::yield_now().await;
    tokio::time::resume();
    reply(&mut first, "200 OK", "data: [DONE]\n\n").await;
    tokio::select! {
        result = &mut task => assert!(matches!(result.unwrap(), StreamChunk::Completed { .. })),
        _ = listener.accept() => panic!("duplicated a chat POST already accepted by the server"),
        _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => panic!("did not consume the original response"),
    }
}
