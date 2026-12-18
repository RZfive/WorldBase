//! 协议自动探测：用最简消息 `hi` 逐个尝试所有 chat 协议，第一个成功者
//! 即为检测结果。顺序 Responses → Chat Completions → Anthropic，使 OpenAI
//! 官方端点优先命中更新的 Responses 协议。内置协议全部失败后再按传入顺序
//! 探测插件协议（`plugin:<id>`）。

use crate::api_protocol::ApiProtocol;
use crate::{ChatOptions, LlmMessage, LlmRole, LuaChatProvider, Provider, StreamChunk};
use anyhow::{bail, Context, Result};
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

/// The entire probe message: nothing else is sent to the model.
const PROBE_MESSAGE: &str = "hi";
/// Anthropic Messages requires max_tokens; keep the probe reply minimal.
const PROBE_MAX_TOKENS: u32 = 16;
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// 单个协议的探测结果（error 为 None 表示成功）。
pub struct ProtocolProbe {
    /// Stored protocol id: `openai-responses` / `openai-chat` / `anthropic`
    /// or `plugin:<id>`.
    pub protocol: String,
    pub error: Option<String>,
}

/// 探测总结果：detected 为 None 表示没有内置协议命中（插件命中见
/// `detected_plugin`，保留逐项错误供 UI 展示）。
pub struct DetectProtocolResult {
    pub detected: Option<ApiProtocol>,
    pub detected_plugin: Option<String>,
    pub probes: Vec<ProtocolProbe>,
}

pub async fn detect_protocol(base_url: &str, api_key: &str, model: &str) -> DetectProtocolResult {
    detect_protocol_with_plugins(base_url, api_key, model, &[]).await
}

/// Probe built-in protocols first (current order), then each plugin in the
/// given order. A plugin probe sends `"hi"` with a 16-token budget and a 20s
/// budget, and succeeds once the stream yields `Completed`.
pub async fn detect_protocol_with_plugins(
    base_url: &str,
    api_key: &str,
    model: &str,
    plugins: &[worldbase_plugins::ProviderPlugin],
) -> DetectProtocolResult {
    detect_protocol_with_client_and_plugins(
        &crate::http::client(),
        base_url,
        api_key,
        model,
        plugins,
    )
    .await
}

#[cfg(test)]
async fn detect_protocol_with_client(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> DetectProtocolResult {
    detect_protocol_with_client_and_plugins(client, base_url, api_key, model, &[]).await
}

async fn detect_protocol_with_client_and_plugins(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    plugins: &[worldbase_plugins::ProviderPlugin],
) -> DetectProtocolResult {
    let session_id = uuid::Uuid::new_v4().to_string();
    let order = [
        ApiProtocol::OpenAiResponses,
        ApiProtocol::OpenAiChat,
        ApiProtocol::Anthropic,
    ];
    let mut probes = Vec::new();
    for protocol in order {
        match probe_protocol(client, protocol, base_url, api_key, model, &session_id).await {
            Ok(()) => {
                probes.push(ProtocolProbe {
                    protocol: protocol.as_str().to_string(),
                    error: None,
                });
                return DetectProtocolResult {
                    detected: Some(protocol),
                    detected_plugin: None,
                    probes,
                };
            }
            Err(error) => probes.push(ProtocolProbe {
                protocol: protocol.as_str().to_string(),
                error: Some(format!("{error:#}")),
            }),
        }
    }
    for plugin in plugins {
        let protocol = format!("{}{}", worldbase_plugins::PLUGIN_PROTOCOL_PREFIX, plugin.id);
        match probe_plugin(plugin, base_url, api_key, model).await {
            Ok(()) => {
                probes.push(ProtocolProbe {
                    protocol,
                    error: None,
                });
                return DetectProtocolResult {
                    detected: None,
                    detected_plugin: Some(plugin.id.clone()),
                    probes,
                };
            }
            Err(error) => probes.push(ProtocolProbe {
                protocol,
                error: Some(format!("{error:#}")),
            }),
        }
    }
    DetectProtocolResult {
        detected: None,
        detected_plugin: None,
        probes,
    }
}

async fn probe_plugin(
    plugin: &worldbase_plugins::ProviderPlugin,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<()> {
    let base_url = base_url.trim();
    let model = model.trim();
    if base_url.is_empty() {
        bail!("base URL is required");
    }
    if model.is_empty() {
        bail!("a model id is required to probe the chat protocol");
    }
    let provider = LuaChatProvider::from_plugin(plugin, base_url, api_key.trim(), model);
    let probe = async {
        let mut stream = provider
            .chat_stream(
                None,
                vec![LlmMessage::text(LlmRole::User, PROBE_MESSAGE)],
                Vec::new(),
                PROBE_MAX_TOKENS,
                ChatOptions::default(),
            )
            .await?;
        while let Some(chunk) = stream.next().await {
            match chunk? {
                StreamChunk::Completed { .. } => return Ok(()),
                StreamChunk::TextDelta(_) | StreamChunk::ThinkingDelta(_) => {}
            }
        }
        bail!("plugin stream ended without completion")
    };
    match tokio::time::timeout(PROBE_TIMEOUT, probe).await {
        Ok(result) => result,
        Err(_) => bail!("plugin probe timed out after {}s", PROBE_TIMEOUT.as_secs()),
    }
}

async fn probe_protocol(
    client: &reqwest::Client,
    protocol: ApiProtocol,
    base_url: &str,
    api_key: &str,
    model: &str,
    session_id: &str,
) -> Result<()> {
    let base_url = base_url.trim();
    let api_key = api_key.trim();
    let model = model.trim();
    if base_url.is_empty() {
        bail!("base URL is required");
    }
    if api_key.is_empty() {
        bail!("API key is required");
    }
    if model.is_empty() {
        bail!("a model id is required to probe the chat protocol");
    }

    let (url, body) = match protocol {
        ApiProtocol::OpenAiResponses => (
            crate::urls::responses_url(base_url)?,
            json!({ "model": model, "input": PROBE_MESSAGE }),
        ),
        ApiProtocol::OpenAiChat => (
            crate::urls::chat_completions_url(base_url)?,
            json!({ "model": model, "messages": [{ "role": "user", "content": PROBE_MESSAGE }] }),
        ),
        ApiProtocol::Anthropic => (
            crate::urls::anthropic_messages_url(base_url, crate::anthropic::DEFAULT_BASE_URL)?,
            json!({
                "model": model,
                "messages": [{ "role": "user", "content": PROBE_MESSAGE }],
                "max_tokens": PROBE_MAX_TOKENS,
            }),
        ),
    };

    // A probe is a single best-effort attempt: no retry loop, so a dead
    // endpoint costs at most one timeout instead of three retries × three
    // protocols.
    let headers = crate::http::session_headers(&url, Some(session_id))?;
    let mut request = client
        .post(url)
        .headers(headers)
        .timeout(PROBE_TIMEOUT)
        .json(&body);
    request = match protocol {
        ApiProtocol::Anthropic => request
            .header("x-api-key", api_key)
            .header("anthropic-version", crate::anthropic::API_VERSION),
        ApiProtocol::OpenAiChat | ApiProtocol::OpenAiResponses => request.bearer_auth(api_key),
    };
    let response = request.send().await.context("probe request failed")?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let detail = crate::remote_models::response_error_message(&text);
        if detail.is_empty() {
            bail!("HTTP {status}");
        }
        bail!("HTTP {status}: {detail}");
    }
    if !probe_response_matches(protocol, &text) {
        bail!("endpoint returned 200 but the response shape does not match this protocol");
    }
    Ok(())
}

/// 成功判定必须校验响应形状：部分网关对任意路径都回 200 + HTML 登录页，
/// 只看状态码会产生假阳性。
fn probe_response_matches(protocol: ApiProtocol, body: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    match protocol {
        ApiProtocol::OpenAiResponses => {
            value.get("id").is_some() && value.get("output").and_then(Value::as_array).is_some()
        }
        ApiProtocol::OpenAiChat => value.get("choices").and_then(Value::as_array).is_some(),
        ApiProtocol::Anthropic => value.get("content").and_then(Value::as_array).is_some(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> (String, String) {
        let mut buffer = Vec::new();
        let mut body_length = None;
        loop {
            let mut chunk = [0u8; 4096];
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(count > 0, "client closed HTTP request before completing it");
            buffer.extend_from_slice(&chunk[..count]);
            if let Some(header_end) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                if body_length.is_none() {
                    let headers = String::from_utf8_lossy(&buffer[..header_end]);
                    body_length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .or(Some(0));
                }
                let expected = header_end + 4 + body_length.unwrap_or(0);
                if buffer.len() >= expected {
                    let text = String::from_utf8_lossy(&buffer).into_owned();
                    let (head, body) = text.split_once("\r\n\r\n").unwrap();
                    return (head.to_string(), body.to_string());
                }
            }
        }
    }

    async fn write_response(socket: &mut tokio::net::TcpStream, status: &str, body: &'static str) {
        socket
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn opencode_detection_keeps_one_session_across_protocols() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut sessions = Vec::new();
            for _ in 0..6 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (head, _) = read_http_request(&mut socket).await;
                let session = head.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("x-opencode-session")
                        .then(|| value.trim().to_string())
                });
                sessions.push(session.clone());
                if session.as_deref().unwrap_or_default().is_empty() {
                    write_response(
                        &mut socket,
                        "400 Bad Request",
                        r#"{"error":{"message":"Request is missing x-opencode-session and cannot be routed efficiently."}}"#,
                    )
                    .await;
                } else if head.starts_with("POST /zen/go/v1/messages") {
                    assert!(head.to_lowercase().contains("user-agent: worldbase/"));
                    write_response(&mut socket, "200 OK", r#"{"content":[]}"#).await;
                } else {
                    write_response(
                        &mut socket,
                        "404 Not Found",
                        r#"{"error":{"message":"no such endpoint"}}"#,
                    )
                    .await;
                }
            }
            sessions
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve("opencode.ai", address)
            .build()
            .unwrap();
        let base_url = format!("http://opencode.ai:{}/zen/go/v1", address.port());
        let first = detect_protocol_with_client(&client, &base_url, "test-key", "test-model").await;
        let second =
            detect_protocol_with_client(&client, &base_url, "test-key", "test-model").await;
        let sessions = server.await.unwrap();
        assert_eq!(
            first.detected,
            Some(ApiProtocol::Anthropic),
            "{:?}",
            first.probes.iter().map(|p| &p.error).collect::<Vec<_>>()
        );
        assert_eq!(second.detected, Some(ApiProtocol::Anthropic));
        assert!(sessions[..3].iter().all(|session| session == &sessions[0]));
        assert!(sessions[3..].iter().all(|session| session == &sessions[3]));
        assert_ne!(
            sessions[0], sessions[3],
            "independent detections need independent sessions"
        );
    }

    #[tokio::test]
    async fn prefers_responses_and_sends_only_hi() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (head, body) = read_http_request(&mut socket).await;
            assert!(head.starts_with("POST /v1/responses HTTP/1.1"));
            assert!(head
                .to_lowercase()
                .contains("authorization: bearer probe-key"));
            let payload: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(payload["input"], "hi");
            assert_eq!(payload["model"], "gpt-test");
            // The probe body stays minimal — nothing beyond model + "hi".
            assert_eq!(payload.as_object().unwrap().len(), 2);
            write_response(
                &mut socket,
                "200 OK",
                r#"{"id":"resp_1","output":[{"type":"message","content":[]}]}"#,
            )
            .await;
        });

        let result =
            detect_protocol(&format!("http://{address}/v1"), "probe-key", "gpt-test").await;
        server.await.unwrap();
        assert_eq!(result.detected, Some(ApiProtocol::OpenAiResponses));
        assert_eq!(
            result.probes.len(),
            1,
            "later protocols are not probed after a hit"
        );
        assert!(result.probes[0].error.is_none());
    }

    #[tokio::test]
    async fn network_probe_errors_include_the_underlying_cause() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut socket).await;
                // Close before response headers, matching a failed send.
            }
        });
        let result =
            detect_protocol(&format!("http://{address}/v1"), "test-key", "test-model").await;
        server.await.unwrap();
        assert!(result.detected.is_none());
        assert!(result.probes.iter().all(|probe| probe
            .error
            .as_deref()
            .unwrap()
            .starts_with("probe request failed: ")));
    }

    #[tokio::test]
    async fn falls_through_to_anthropic_with_minimal_bodies() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut seen: Vec<(String, Value)> = Vec::new();
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (head, body) = read_http_request(&mut socket).await;
                let path = head.split_whitespace().nth(1).unwrap().to_string();
                let payload: Value = serde_json::from_str(&body).unwrap();
                seen.push((path, payload));
                if head.starts_with("POST /v1/messages") {
                    assert!(head.to_lowercase().contains("x-api-key: probe-key"));
                    assert!(head
                        .to_lowercase()
                        .contains("anthropic-version: 2023-06-01"));
                    write_response(
                        &mut socket,
                        "200 OK",
                        r#"{"id":"msg_1","content":[{"type":"text","text":"Hello"}]}"#,
                    )
                    .await;
                } else {
                    write_response(
                        &mut socket,
                        "404 Not Found",
                        r#"{"error":{"message":"no such endpoint"}}"#,
                    )
                    .await;
                }
            }
            seen
        });

        let result =
            detect_protocol(&format!("http://{address}/v1"), "probe-key", "claude-test").await;
        let seen = server.await.unwrap();
        assert_eq!(result.detected, Some(ApiProtocol::Anthropic));
        assert_eq!(result.probes.len(), 3);
        assert!(result.probes[0].error.as_deref().unwrap().contains("404"));
        assert!(result.probes[1].error.as_deref().unwrap().contains("404"));
        assert!(result.probes[2].error.is_none());

        // Probe order and per-protocol minimal bodies.
        assert_eq!(seen[0].0, "/v1/responses");
        assert_eq!(seen[0].1["input"], "hi");
        assert_eq!(seen[1].0, "/v1/chat/completions");
        assert_eq!(seen[1].1["messages"][0]["content"], "hi");
        assert_eq!(seen[1].1.as_object().unwrap().len(), 2);
        assert_eq!(seen[2].0, "/v1/messages");
        assert_eq!(seen[2].1["messages"][0]["content"], "hi");
        assert_eq!(seen[2].1["max_tokens"], 16);
        assert_eq!(seen[2].1.as_object().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn http_200_with_wrong_shape_counts_as_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut socket).await;
                // A gateway answering 200 with an HTML login page must not be
                // mistaken for a working chat protocol.
                write_response(&mut socket, "200 OK", r#"{"html":"<login/>"}"#).await;
            }
        });

        let result =
            detect_protocol(&format!("http://{address}/v1"), "probe-key", "any-model").await;
        server.await.unwrap();
        assert_eq!(result.detected, None);
        assert_eq!(result.probes.len(), 3);
        assert!(result.probes.iter().all(|probe| probe.error.is_some()));
    }

    #[test]
    fn shape_validation_covers_each_protocol() {
        assert!(probe_response_matches(
            ApiProtocol::OpenAiResponses,
            r#"{"id":"resp_1","output":[]}"#
        ));
        assert!(!probe_response_matches(
            ApiProtocol::OpenAiResponses,
            r#"{"id":"resp_1"}"#
        ));
        assert!(probe_response_matches(
            ApiProtocol::OpenAiChat,
            r#"{"choices":[{"message":{"content":"hi there"}}]}"#
        ));
        assert!(!probe_response_matches(
            ApiProtocol::OpenAiChat,
            "<html>login</html>"
        ));
        assert!(probe_response_matches(
            ApiProtocol::Anthropic,
            r#"{"content":[{"type":"text","text":"Hello"}]}"#
        ));
        assert!(!probe_response_matches(
            ApiProtocol::Anthropic,
            r#"{"choices":[]}"#
        ));
    }

    #[tokio::test]
    async fn detects_plugin_after_builtin_probes_fail() {
        use crate::lua_provider::test_support::{load_plugin, test_manifest, TestPluginDir};
        let dir = TestPluginDir::new();
        let manifest = test_manifest();
        let plugin = load_plugin(
            &dir,
            &manifest,
            json!({"apiVersion": "1", "path": "/plugin/chat"}),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..4 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (head, body) = read_http_request(&mut socket).await;
                let path = head.split_whitespace().nth(1).unwrap().to_string();
                let payload = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
                seen.push((path.clone(), payload));
                if path == "/plugin/chat" {
                    write_response(&mut socket, "200 OK", r#"{"text":"hi there"}"#).await;
                } else {
                    write_response(
                        &mut socket,
                        "404 Not Found",
                        r#"{"error":{"message":"no such endpoint"}}"#,
                    )
                    .await;
                }
            }
            seen
        });

        let result = detect_protocol_with_plugins(
            &format!("http://{address}"),
            "test-key",
            "demo-model",
            &[plugin],
        )
        .await;
        let seen = server.await.unwrap();

        assert_eq!(result.detected, None);
        assert_eq!(result.detected_plugin.as_deref(), Some("demo-chat"));
        assert_eq!(result.probes.len(), 4);
        assert_eq!(result.probes[0].protocol, "openai-responses");
        assert_eq!(result.probes[1].protocol, "openai-chat");
        assert_eq!(result.probes[2].protocol, "anthropic");
        assert_eq!(result.probes[3].protocol, "plugin:demo-chat");
        assert!(result.probes[..3].iter().all(|probe| probe.error.is_some()));
        assert!(result.probes[3].error.is_none());

        let (path, payload) = &seen[3];
        assert_eq!(path, "/plugin/chat");
        assert_eq!(payload["model"], "demo-model");
        assert_eq!(payload["max_tokens"], 16);
        assert_eq!(payload["messages"][0]["content"][0]["text"], "hi");
        assert!(payload["system_prompt"].is_null());
        assert_eq!(payload["tools"], json!([]));
    }

    #[tokio::test]
    async fn plugin_probe_failure_falls_through_to_the_next_plugin() {
        use crate::lua_provider::test_support::{load_plugin, test_manifest, TestPluginDir};
        let first_dir = TestPluginDir::new();
        let first_manifest = test_manifest();
        let mut first_manifest = first_manifest;
        first_manifest["id"] = json!("first-chat");
        first_manifest["name"] = json!("First Chat");
        std::fs::write(
            first_dir.path.join("plugin.json"),
            serde_json::to_string_pretty(&first_manifest).unwrap(),
        )
        .unwrap();
        let first = load_plugin(
            &first_dir,
            &first_manifest,
            json!({"apiVersion": "1", "path": "/first/chat"}),
        );

        let second_dir = TestPluginDir::new();
        let second_manifest = test_manifest();
        let mut second_manifest = second_manifest;
        second_manifest["id"] = json!("second-chat");
        second_manifest["name"] = json!("Second Chat");
        std::fs::write(
            second_dir.path.join("plugin.json"),
            serde_json::to_string_pretty(&second_manifest).unwrap(),
        )
        .unwrap();
        let second = load_plugin(
            &second_dir,
            &second_manifest,
            json!({"apiVersion": "1", "path": "/second/chat"}),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut paths = Vec::new();
            for _ in 0..5 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (head, _) = read_http_request(&mut socket).await;
                let path = head.split_whitespace().nth(1).unwrap().to_string();
                paths.push(path.clone());
                if path == "/first/chat" {
                    write_response(
                        &mut socket,
                        "500 Internal Server Error",
                        r#"{"error":{"message":"boom"}}"#,
                    )
                    .await;
                } else if path == "/second/chat" {
                    write_response(&mut socket, "200 OK", r#"{"text":"ok"}"#).await;
                } else {
                    write_response(&mut socket, "404 Not Found", r#"{"error":"nope"}"#).await;
                }
            }
            paths
        });

        let result = detect_protocol_with_plugins(
            &format!("http://{address}"),
            "test-key",
            "demo-model",
            &[first, second],
        )
        .await;
        let paths = server.await.unwrap();

        assert_eq!(result.detected, None);
        assert_eq!(result.detected_plugin.as_deref(), Some("second-chat"));
        assert_eq!(result.probes.len(), 5);
        assert_eq!(result.probes[3].protocol, "plugin:first-chat");
        assert!(result.probes[3].error.as_deref().unwrap().contains("500"));
        assert_eq!(result.probes[4].protocol, "plugin:second-chat");
        assert!(result.probes[4].error.is_none());
        assert_eq!(
            paths,
            vec![
                "/responses",
                "/chat/completions",
                "/v1/messages",
                "/first/chat",
                "/second/chat"
            ]
        );
    }

    #[tokio::test]
    async fn no_plugins_keeps_builtin_only_result_shape() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut socket).await;
                write_response(&mut socket, "404 Not Found", r#"{"error":"nope"}"#).await;
            }
        });
        let result = detect_protocol_with_plugins(
            &format!("http://{address}"),
            "probe-key",
            "any-model",
            &[],
        )
        .await;
        server.await.unwrap();
        assert_eq!(result.detected, None);
        assert_eq!(result.detected_plugin, None);
        assert_eq!(
            result
                .probes
                .iter()
                .map(|probe| probe.protocol.as_str())
                .collect::<Vec<_>>(),
            vec!["openai-responses", "openai-chat", "anthropic"]
        );
    }
}
