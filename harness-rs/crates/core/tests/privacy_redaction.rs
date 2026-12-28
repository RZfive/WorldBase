//! Check the actual wire payload after each adapter has serialized the chat.

use futures::TryStreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use worldbase_core::Hub;
use worldbase_memory::Store;
use worldbase_providers::{ChatOptions, ContentBlock, LlmMessage, LlmRole, Provider, StreamChunk};

const KEY: &str = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";
const CALL_ID: &str = "call-13912345678";
const CHAT_OK: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n";

async fn capture(
    listener: &TcpListener,
    path: &str,
    reply: impl FnOnce(&Value) -> String,
) -> Value {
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
    let body = serde_json::from_slice(&body).unwrap();
    let reply = reply(&body);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{reply}"
    );
    reader
        .get_mut()
        .write_all(response.as_bytes())
        .await
        .unwrap();
    body
}

async fn relay(protocol: &str) -> (tempfile::TempDir, Arc<Hub>, TcpListener) {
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
    (temp, hub, listener)
}

async fn exchange(
    provider: &dyn Provider,
    listener: &TcpListener,
    path: &str,
    system: &str,
    messages: Vec<LlmMessage>,
    reply: impl FnOnce(&Value) -> String,
) -> (Value, LlmMessage) {
    exchange_with_options(
        provider,
        listener,
        path,
        system,
        messages,
        reply,
        ChatOptions::default(),
    )
    .await
}

async fn exchange_with_options(
    provider: &dyn Provider,
    listener: &TcpListener,
    path: &str,
    system: &str,
    messages: Vec<LlmMessage>,
    reply: impl FnOnce(&Value) -> String,
    options: ChatOptions,
) -> (Value, LlmMessage) {
    let send = async {
        let chunks = provider
            .chat_stream(Some(system), messages, vec![], 64, options)
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        let Some(StreamChunk::Completed { assistant, .. }) = chunks.into_iter().last() else {
            panic!("missing completed message")
        };
        assistant
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(capture(listener, path, reply), send)
    })
    .await
    .unwrap()
}

async fn check_protocol(protocol: &str, path: &str, reply: &str) {
    let (_temp, hub, listener) = relay(protocol).await;
    const CODE: &str = "type State = { token: string }; if (typeof body.token === 'string') return JSON.stringify({ token: randomUUID(), previous: saved.token })";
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
                content: format!("{CODE}\nresult password=OutputSecret42"),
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
        let (body, _) = exchange(
            provider.as_ref(),
            &listener,
            path,
            "instructions admin@example.com",
            messages.clone(),
            |_| reply.to_owned(),
        )
        .await;
        assert_eq!(body["model"], "test-model");
        let system = match path {
            "chat/completions" => &body["messages"][0]["content"],
            "responses" => &body["instructions"],
            "messages" => &body["system"][0]["text"],
            _ => unreachable!(),
        }
        .as_str()
        .unwrap();
        assert_eq!(
            system.contains("verbatim"),
            setting == Some(true),
            "{protocol}"
        );
        let wire = body.to_string();
        assert_eq!(wire.matches(CALL_ID).count(), 2, "{protocol}: {wire}");
        assert!(
            wire.contains(CODE),
            "{protocol} changed the code in a tool result"
        );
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
async fn workspace_path_is_restored_locally_then_masked_again_on_replay() {
    const ROOT: &str = "/Users/13800138000/work";
    let (_temp, hub, listener) = relay("openai-chat").await;
    hub.store
        .set_setting("privacy.redactionEnabled", &json!(true))
        .unwrap();
    let (provider, _, _) = hub.provider_by_ids(Some("relay"), None).unwrap();
    let chat = |messages, reply: fn(&Value) -> String| {
        exchange(
            provider.as_ref(),
            &listener,
            "chat/completions",
            "open the folder",
            messages,
            reply,
        )
    };
    let mut messages = vec![LlmMessage::text(LlmRole::User, ROOT)];
    let echo_folder = |body: &Value| {
        let root = &body["messages"][1]["content"];
        let arguments = json!({"kind": "folder", "root_path": root}).to_string();
        let call = json!({
            "index": 0, "id": "call_1",
            "function": {"name": "open_workspace_tab", "arguments": arguments}
        });
        let event = json!({"choices": [{"delta": {"tool_calls": [call]}}]});
        format!("data: {event}\n\ndata: [DONE]\n\n")
    };
    let (first, assistant) = chat(messages.clone(), echo_folder).await;
    let masked = first["messages"][1]["content"].as_str().unwrap();
    assert!(masked.starts_with("/Users/[WB_phone_") && masked.ends_with("]/work"));
    assert!(!first.to_string().contains("13800138000"));
    assert_eq!(assistant.tool_uses()[0].2["root_path"], ROOT);
    assert!(matches!(
        &assistant.content[0],
        ContentBlock::ToolUse {
            input_error: None,
            ..
        }
    ));
    let instructions = first["messages"][0]["content"].as_str().unwrap();
    assert!(instructions.contains("[WB_") && instructions.contains("verbatim"));

    messages.push(assistant);
    messages.push(LlmMessage {
        role: LlmRole::User,
        content: vec![ContentBlock::ToolResult {
            tool_use_id: "call_1".into(),
            content: json!({"rootPath": ROOT}).to_string(),
            is_error: false,
        }],
    });
    let (second, _) = chat(messages, |_| CHAT_OK.to_owned()).await;
    let fresh = second["messages"][1]["content"].as_str().unwrap();
    let wire = second.to_string();
    assert!(!wire.contains("13800138000") && !wire.contains(masked));
    assert_eq!(
        wire.matches(fresh).count(),
        3,
        "user, tool request and result"
    );

    let clean = vec![LlmMessage::text(LlmRole::User, "/Users/us/work")];
    let (plain, _) = chat(clean, |_| CHAT_OK.to_owned()).await;
    assert_eq!(plain["messages"][0]["content"], "open the folder");

    // Switching off on an existing provider must bypass the previous mapping,
    // even when the path still contains the exact same sensitive substring.
    hub.store
        .set_setting("privacy.redactionEnabled", &json!(false))
        .unwrap();
    let (plain, assistant) = chat(vec![LlmMessage::text(LlmRole::User, ROOT)], echo_folder).await;
    assert_eq!(plain["messages"][1]["content"], ROOT);
    assert_eq!(assistant.tool_uses()[0].2["root_path"], ROOT);
    assert!(!plain.to_string().contains("[WB_"));
    assert_eq!(hub.store.recent_redactions(), json!([]));
}

#[tokio::test]
async fn disabled_redaction_sends_plain_root_but_rejects_masked_terminal_reply() {
    const ROOT: &str = "/Users/test/13800138000";
    let (_temp, hub, listener) = relay("openai-chat").await;
    hub.store
        .set_setting(worldbase_privacy::SETTING, &json!(false))
        .unwrap();
    let (provider, _, _) = hub.provider_by_ids(Some("relay"), None).unwrap();
    let (request, assistant) = exchange(
        provider.as_ref(),
        &listener,
        "chat/completions",
        ROOT,
        vec![LlmMessage::text(LlmRole::User, "inspect the terminal")],
        |_| {
            let args = json!({"text":"cd /Users/test/[redacted] && pwd","execute":true});
            let call = json!({
                "index": 0, "id": "call_terminal",
                "function": {"name": "write_active_terminal", "arguments": args.to_string()}
            });
            let event = json!({"choices": [{"delta": {"tool_calls": [call]}}]});
            format!("data: {event}\n\ndata: [DONE]\n\n")
        },
    )
    .await;
    assert_eq!(request["messages"][0]["content"], ROOT);
    assert!(!request.to_string().contains("[redacted]"));
    assert_eq!(hub.store.recent_redactions(), json!([]));
    assert!(matches!(
        &assistant.content[0],
        ContentBlock::ToolUse { input, input_error: Some(reason), .. }
            if input == &json!({}) && reason.contains("placeholder")
    ));
}

#[tokio::test]
async fn openai_chat_redacts_only_when_enabled() {
    check_protocol("openai-chat", "chat/completions", CHAT_OK).await;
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

#[tokio::test]
async fn conversation_preserves_the_redacted_wire_prefix_but_never_reuses_restore_permissions() {
    let (_temp, hub, listener) = relay("openai-chat").await;
    hub.store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    let (provider, _, _) = hub.provider_by_ids(Some("relay"), None).unwrap();
    for id in ["a", "b"] {
        hub.store.ensure_conversation(id, "fixture", None).unwrap();
    }
    let options = |id: &str| ChatOptions {
        session_id: Some(id.into()),
        ..Default::default()
    };
    let mut history = vec![LlmMessage::text(LlmRole::User, "/tmp/13800138000/work")];
    let system = format!(
        "Account demo@example.com\n{}",
        "stable instructions ".repeat(2000)
    );
    let (first, reply) = exchange_with_options(
        provider.as_ref(),
        &listener,
        "chat/completions",
        &system,
        history.clone(),
        |_| CHAT_OK.into(),
        options("a"),
    )
    .await;
    let alias = first["messages"][1]["content"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(alias.contains("[WB_phone_"));
    history.push(reply);
    history.push(LlmMessage::text(
        LlmRole::User,
        "continue with another@example.com",
    ));
    let (continued, _) = exchange_with_options(
        provider.as_ref(),
        &listener,
        "chat/completions",
        &system,
        history.clone(),
        |_| CHAT_OK.into(),
        options("a"),
    )
    .await;
    assert_eq!(
        first["messages"].as_array().unwrap(),
        &continued["messages"].as_array().unwrap()[..2]
    );
    for secret in ["demo@example.com", "13800138000", "another@example.com"] {
        assert!(!continued.to_string().contains(secret));
    }
    // The exact same path slot now contains another value. Echoing the old
    // tag cannot yield the new path or carry a previous path grant forward.
    for current in ["/tmp/13912345678/work", "Call 13800138000"] {
        let (_, reply) = exchange_with_options(provider.as_ref(), &listener, "chat/completions",
            &system, vec![LlmMessage::text(LlmRole::User, current)], |_| {
                let call = json!({"index":0, "id":"call_2", "function":{"name":"read_workspace_file",
                    "arguments":json!({"file_path":alias}).to_string()}});
                let event = json!({"choices":[{"delta":{"tool_calls":[call]}}]});
                format!("data: {event}\n\ndata: [DONE]\n\n")
            }, options("a")).await;
        assert!(matches!(
            &reply.content[0],
            ContentBlock::ToolUse {
                input_error: Some(_),
                ..
            }
        ));
    }
    let (new_run, _, _) = hub.provider_by_ids(Some("relay"), None).unwrap();
    hub.store.clear_redactions();
    for id in ["a", "b"] {
        let (next, _) = exchange_with_options(
            new_run.as_ref(),
            &listener,
            "chat/completions",
            &system,
            history.clone(),
            |_| CHAT_OK.into(),
            options(id),
        )
        .await;
        assert_eq!(next["messages"][1]["content"] == alias, id == "a");
    }
}

#[tokio::test]
async fn memory_search_restores_only_current_contact_and_redacts_the_result_again() {
    use worldbase_tools::{MemorySearchTool, Tool};
    let (_tmp, hub, listener) = relay("openai-chat").await;
    hub.store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    for (id, contact) in [("A", "alice@example.org"), ("B", "bob@example.org")] {
        hub.store
            .save_workspace_memory(
                &serde_json::from_value(json!({
                    "id": id,"scopeType":"user","scopeId":"local-user","title":"handoff",
                    "summary":format!("send to {contact}")
                }))
                .unwrap(),
            )
            .unwrap();
    }
    let (provider, _, _) = hub.provider_by_ids(Some("relay"), None).unwrap();
    let call = |tag: &str| {
        let item = json!({"index":0,"id":"lookup","function":{"name":"memory_search",
            "arguments":json!({"query":tag}).to_string()}});
        let event = json!({"choices":[{"delta":{"tool_calls":[item]}}]});
        format!("data: {event}\n\ndata: [DONE]\n\n")
    };
    let mut messages = vec![LlmMessage::text(LlmRole::User, "bob@example.org")];
    let (wire, assistant) = exchange(
        provider.as_ref(),
        &listener,
        "chat/completions",
        "search",
        messages.clone(),
        |body| call(body["messages"][1]["content"].as_str().unwrap()),
    )
    .await;
    let alias = wire["messages"][1]["content"].as_str().unwrap();
    assert!(alias.starts_with("[WB_email_"));
    assert!(!wire.to_string().contains("bob@example.org"));
    let input = assistant.tool_uses()[0].2.clone();
    assert_eq!(input["query"], "bob@example.org");
    let result = MemorySearchTool
        .execute(input, &hub.services())
        .await
        .unwrap();
    assert_eq!(result["semantic_state"], "local_exact");
    assert_eq!(result["hits"].as_array().unwrap().len(), 1);
    assert_eq!(result["hits"][0]["id"], "B");
    assert_eq!(
        result["hits"][0]["matched_query_identifiers"],
        json!(["bob@example.org"])
    );
    messages.push(assistant);
    messages.push(LlmMessage {
        role: LlmRole::User,
        content: vec![ContentBlock::ToolResult {
            tool_use_id: "lookup".into(),
            content: result.to_string(),
            is_error: false,
        }],
    });
    let (second, answer) = exchange(
        provider.as_ref(),
        &listener,
        "chat/completions",
        "search",
        messages,
        |body| {
            let tag = body["messages"][1]["content"].as_str().unwrap();
            let event = json!({"choices":[{"delta":{"content":tag}}]});
            format!("data: {event}\n\ndata: [DONE]\n\n")
        },
    )
    .await;
    assert!(!second.to_string().contains("@example.org"));
    assert_eq!(answer.text_view(), "bob@example.org");
    // The old request cannot grant access to an unrelated new lookup.
    for invalid in [alias, "[REDACTED_email]", "[WB_email_broken]"] {
        let (_, assistant) = exchange(
            provider.as_ref(),
            &listener,
            "chat/completions",
            "search",
            vec![LlmMessage::text(LlmRole::User, "alice@example.org")],
            |_| call(invalid),
        )
        .await;
        assert!(matches!(&assistant.content[0], ContentBlock::ToolUse {
            input_error:Some(_), input, ..
        } if input==&json!({})));
    }
}
