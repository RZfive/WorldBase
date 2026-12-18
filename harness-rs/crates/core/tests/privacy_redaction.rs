//! Check the actual wire payload after each adapter has serialized the chat.

use futures::TryStreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use worldbase_core::Hub;
use worldbase_memory::Store;
use worldbase_providers::{ChatOptions, ContentBlock, LlmMessage, LlmRole};

const KEY: &str = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";
const CALL_ID: &str = "call-13912345678";

async fn capture(listener: &TcpListener, path: &str, reply: &str) -> Value {
    let (socket, _) = listener.accept().await.unwrap();
    let mut reader = BufReader::new(socket);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut head).await.unwrap(), 0);
    }
    assert!(head.starts_with(&format!("POST /v1/{path} HTTP/")));
    let header = |name: &str| {
        head.lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .unwrap()
            .1
            .trim()
    };
    assert_eq!(header("authorization"), format!("Bearer {KEY}"));
    if path == "messages" {
        assert_eq!(header("x-api-key"), KEY);
    }
    let mut body = vec![0; header("content-length").parse().unwrap()];
    reader.read_exact(&mut body).await.unwrap();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{reply}"
    );
    reader
        .get_mut()
        .write_all(response.as_bytes())
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

async fn check_protocol(protocol: &str, path: &str, reply: &str) {
    let temp = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(&temp.path().join("app.sqlite")).unwrap());
    let hub =
        Hub::new_with_plugins_root(temp.path().to_owned(), store, temp.path().join("plugins"))
            .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    hub.store
        .set_setting(
            "providers",
            &json!({"providers": [{
                "id": "relay", "name": "Relay", "apiProtocol": protocol,
                "baseUrl": format!("http://{}/v1", listener.local_addr().unwrap()),
                "apiKey": KEY, "activeModel": "test-model"
            }]}),
        )
        .unwrap();

    let mut assistant = LlmMessage::text(LlmRole::Assistant, "history agent@example.com");
    assistant.content.push(ContentBlock::ToolUse {
        id: CALL_ID.into(),
        name: "lookup".into(),
        input: json!({"account": {"password": "NestedPassword42", "tag": "input-marker"}}),
        raw_input: None,
        input_error: None,
    });
    let mut current = LlmMessage::text(LlmRole::User, "current user@example.com");
    current.content.push(ContentBlock::ImageUrl {
        url: "https://example.org/image?token=ImageSecret42".into(),
    });
    let messages = vec![
        LlmMessage::text(LlmRole::User, "previous 13800138000 NestedPassword42"),
        assistant,
        LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: CALL_ID.into(),
                content: "result password=OutputSecret42".into(),
                is_error: false,
            }],
        },
        LlmMessage::text(LlmRole::User, r#"{"lookup@example.com":"directory"}"#),
        current,
    ];

    let (provider, _, _) = hub.provider_by_ids(Some("relay"), None).unwrap();
    for setting in [None, Some(true), Some(false)] {
        if let Some(enabled) = setting {
            hub.store
                .set_setting("privacy.redactionEnabled", &json!(enabled))
                .unwrap();
        }
        let send = async {
            provider
                .chat_stream(
                    Some("instructions admin@example.com"),
                    messages.clone(),
                    vec![],
                    64,
                    ChatOptions::default(),
                )
                .await
                .unwrap()
                .try_collect::<Vec<_>>()
                .await
                .unwrap();
        };
        let (body, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(capture(&listener, path, reply), send)
        })
        .await
        .unwrap();
        assert_eq!(body["model"], "test-model");
        let wire = body.to_string();
        assert_eq!(wire.matches(CALL_ID).count(), 2, "{protocol}: {wire}");
        let recent = hub.store.recent_redactions();
        if setting == Some(true) {
            assert_eq!(recent.as_array().unwrap().len(), 8);
            for item in recent.as_array().unwrap() {
                let alias = item["replacement"].as_str().unwrap();
                assert!(wire.contains(alias));
                let original = hub
                    .store
                    .reveal_redaction(item["id"].as_str().unwrap())
                    .unwrap();
                assert!(!wire.contains(&original));
                assert!(!recent.to_string().contains(&original));
                if original == "NestedPassword42" {
                    assert_eq!(wire.matches(alias).count(), 2);
                }
                assert_eq!(item["source"], "chat");
                assert_eq!(item["count"], 1);
            }
        } else {
            assert_eq!(recent, json!([]));
        }
        for (tag, private) in [
            ("instructions", "admin@example.com"),
            ("previous", "13800138000"),
            ("history", "agent@example.com"),
            ("input-marker", "NestedPassword42"),
            ("result", "OutputSecret42"),
            ("directory", "lookup@example.com"),
            ("example.org/image", "ImageSecret42"),
            ("current", "user@example.com"),
        ] {
            assert!(wire.contains(tag), "{protocol} dropped {tag}: {wire}");
            assert_eq!(
                wire.contains(private),
                setting != Some(true),
                "{protocol} {setting:?} {tag}: {wire}"
            );
        }
    }
}

#[tokio::test]
async fn openai_chat_redacts_only_when_enabled() {
    check_protocol(
        "openai-chat",
        "chat/completions",
        "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n",
    )
    .await;
}

#[tokio::test]
async fn openai_responses_redacts_only_when_enabled() {
    check_protocol(
        "openai-responses",
        "responses",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n\
         data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
    )
    .await;
}

#[tokio::test]
async fn anthropic_redacts_only_when_enabled() {
    check_protocol(
        "anthropic",
        "messages",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"ok\"}}\n\n\
         data: {\"type\":\"message_stop\"}\n\n",
    )
    .await;
}
