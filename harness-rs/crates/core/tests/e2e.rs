//! 端到端集成测试：mock provider 驱动完整 agent 循环（含工具调用、能力协商、
//! 持久化、文档、记忆、定时任务）。

use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use worldbase_core::dispatcher::ConnectionContext;
use worldbase_core::Hub;
use worldbase_protocol::event::EventKind;
use worldbase_protocol::method;
use worldbase_protocol::rpc::{ErrorObject, INVALID_PARAMS};
use worldbase_protocol::types::{Capabilities, ChatContentPart, ChatMessage, ImageUrl, Role};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmTool, MockProvider, MockTurn, Provider,
    StreamChunk, TokenUsage,
};

#[derive(Clone, Copy)]
enum BlockingProviderStage {
    BeforeStream,
    DuringStream,
}

struct BlockingProvider {
    stage: BlockingProviderStage,
    started: Arc<tokio::sync::Notify>,
}

#[derive(Default)]
struct RepairingInvalidToolProvider {
    turn: std::sync::atomic::AtomicUsize,
}

#[derive(Debug, Clone)]
struct CapturedProviderRequest {
    system: Option<String>,
    messages: Vec<LlmMessage>,
    tools: Vec<String>,
    options: ChatOptions,
}

#[derive(Default)]
struct CapturingProvider {
    requests: std::sync::Mutex<Vec<CapturedProviderRequest>>,
}

impl CapturingProvider {
    fn requests(&self) -> Vec<CapturedProviderRequest> {
        self.requests.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl Provider for CapturingProvider {
    fn name(&self) -> &str {
        "capturing-test"
    }

    fn model(&self) -> &str {
        "capturing-test-model"
    }

    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<LlmMessage>,
        tools: Vec<LlmTool>,
        _max_tokens: u32,
        options: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        self.requests.lock().unwrap().push(CapturedProviderRequest {
            system: system.map(ToOwned::to_owned),
            messages,
            tools: tools.into_iter().map(|tool| tool.name).collect(),
            options,
        });
        Ok(Box::pin(futures::stream::iter([Ok(
            StreamChunk::Completed {
                stop_reason: "stop".into(),
                assistant: LlmMessage::text(
                    worldbase_providers::LlmRole::Assistant,
                    "Captured policy request.",
                ),
                usage: TokenUsage::default(),
            },
        )])))
    }
}

#[async_trait::async_trait]
impl Provider for RepairingInvalidToolProvider {
    fn name(&self) -> &str {
        "repairing-invalid-tool-test"
    }

    fn model(&self) -> &str {
        "repairing-invalid-tool-model"
    }

    async fn chat_stream(
        &self,
        _system: Option<&str>,
        _messages: Vec<LlmMessage>,
        _tools: Vec<LlmTool>,
        _max_tokens: u32,
        _options: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        let turn = self.turn.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let content = if turn == 0 {
            vec![ContentBlock::ToolUse {
                id: "invalid-call".into(),
                name: "read_file".into(),
                input: serde_json::json!({ "_raw": "{broken" }),
                raw_input: Some("{broken".into()),
                input_error: Some(
                    "openai returned invalid JSON arguments for tool `read_file`: {broken".into(),
                ),
            }]
        } else {
            vec![ContentBlock::Text {
                text: "Recovered after the tool error.".into(),
            }]
        };
        Ok(Box::pin(futures::stream::iter([Ok(
            StreamChunk::Completed {
                stop_reason: if turn == 0 { "tool_calls" } else { "stop" }.into(),
                assistant: LlmMessage {
                    role: worldbase_providers::LlmRole::Assistant,
                    content,
                },
                usage: TokenUsage::default(),
            },
        )])))
    }
}

#[async_trait::async_trait]
impl Provider for BlockingProvider {
    fn name(&self) -> &str {
        "blocking-test"
    }

    fn model(&self) -> &str {
        "blocking-test-model"
    }

    async fn chat_stream(
        &self,
        _system: Option<&str>,
        _messages: Vec<LlmMessage>,
        _tools: Vec<LlmTool>,
        _max_tokens: u32,
        _options: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        self.started.notify_one();
        match self.stage {
            BlockingProviderStage::BeforeStream => {
                std::future::pending::<anyhow::Result<ChunkStream>>().await
            }
            BlockingProviderStage::DuringStream => Ok(Box::pin(futures::stream::pending())),
        }
    }
}

async fn test_hub(mock_script: Vec<MockTurn>) -> Arc<Hub> {
    // The production registry includes the user-level skills directory. Keep
    // integration tests from reading or writing a developer's real home while
    // still exercising the same default-directory behavior.
    static TEST_WORLDBASE_HOME: std::sync::OnceLock<std::path::PathBuf> =
        std::sync::OnceLock::new();
    TEST_WORLDBASE_HOME.get_or_init(|| {
        let path =
            std::env::temp_dir().join(format!("worldbase-e2e-home-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        std::env::set_var("WORLDBASE_HOME", &path);
        path
    });

    let dir = std::env::temp_dir().join(format!("ws-e2e-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(worldbase_memory::Store::open(&dir.join("app.sqlite")).unwrap());
    // 预置一个可读文件
    std::fs::write(dir.join("notes.txt"), "部署密钥是 WB-123").unwrap();
    let hub = Hub::new_with_plugins_root(dir.clone(), store, dir.join("plugins")).unwrap();
    if !mock_script.is_empty() {
        hub.set_custom_provider(Arc::new(MockProvider::new("mock-test", mock_script)));
    }
    hub
}

async fn read_http_json_request(socket: &mut tokio::net::TcpStream) -> serde_json::Value {
    let mut buffer = Vec::new();
    loop {
        let mut chunk = [0u8; 4096];
        let count = socket.read(&mut chunk).await.unwrap();
        assert!(
            count > 0,
            "HTTP client closed before sending a full request"
        );
        buffer.extend_from_slice(&chunk[..count]);

        let Some(header_end) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") else {
            continue;
        };
        let headers = String::from_utf8_lossy(&buffer[..header_end]);
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().unwrap())
            })
            .unwrap_or(0);
        let body_start = header_end + 4;
        if buffer.len() >= body_start + content_length {
            return serde_json::from_slice(&buffer[body_start..body_start + content_length])
                .unwrap();
        }
    }
}

async fn write_http_json_response(
    socket: &mut tokio::net::TcpStream,
    id: serde_json::Value,
    result: serde_json::Value,
) {
    let body = serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

#[tokio::test]
async fn mcp_control_plane_returns_electron_compatible_rust_snapshot() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    dispatch(
        &hub,
        &ctx,
        method::MCP_RELOAD,
        serde_json::json!({
            "servers": [{
                "name": "settings-mcp",
                "displayName": "Settings MCP",
                "enabled": false,
                "transport": "stdio",
                "target": "not-started",
                "args": [],
                "env": {},
                "headers": {}
            }]
        }),
    )
    .await
    .unwrap();

    let state = dispatch(&hub, &ctx, method::MCP_STATUS, serde_json::json!({}))
        .await
        .unwrap();
    let server = &state["servers"][0];
    assert_eq!(server["id"], "settings-mcp");
    assert_eq!(server["name"], "Settings MCP");
    assert_eq!(server["status"], "disconnected");
    assert_eq!(server["capabilities"]["tools"], false);
    assert!(server["tools"].is_array());
    assert!(server["resources"].is_array());
    assert!(server["prompts"].is_array());

    // Disabled servers are still returned by refresh/disconnect. This lets
    // Electron Settings operate entirely through Rust after switching modes.
    let refreshed = dispatch(
        &hub,
        &ctx,
        method::MCP_REFRESH,
        serde_json::json!({ "serverId": "settings-mcp" }),
    )
    .await
    .unwrap();
    assert_eq!(refreshed["id"], "settings-mcp");
    assert_eq!(refreshed["status"], "disconnected");

    let disconnected = dispatch(
        &hub,
        &ctx,
        method::MCP_DISCONNECT,
        serde_json::json!({ "serverId": "settings-mcp" }),
    )
    .await
    .unwrap();
    assert_eq!(disconnected["id"], "settings-mcp");
    assert_eq!(disconnected["status"], "disconnected");
}

#[tokio::test]
async fn mobile_mcp_reload_drops_process_transports_at_the_rpc_boundary() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));

    let reloaded = dispatch(
        &hub,
        &ctx,
        method::MCP_RELOAD,
        serde_json::json!({
            "servers": [
                {
                    "name": "local-process",
                    "displayName": "Local process",
                    "enabled": true,
                    "transport": "stdio",
                    "target": "must-never-be-spawned",
                    "args": [],
                    "env": {},
                    "headers": {}
                },
                {
                    "name": "remote-docs",
                    "displayName": "Remote docs",
                    "enabled": true,
                    "transport": "streamable-http",
                    "target": "https://mcp.example.test",
                    "args": [],
                    "env": {},
                    "headers": {}
                }
            ]
        }),
    )
    .await
    .unwrap();

    assert_eq!(reloaded["servers"], serde_json::json!(["remote-docs"]));
    assert_eq!(
        reloaded["ignoredUnsupportedServers"],
        serde_json::json!(["local-process"])
    );
}

#[tokio::test]
async fn mobile_initialize_cannot_upgrade_the_transport_capability_ceiling() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ffi"));

    let initialized = dispatch(
        &hub,
        &ctx,
        method::INITIALIZE,
        serde_json::json!({
            "protocolVersion": "1.0",
            "capabilities": {
                "platform": "desktop",
                "features": [
                    "subprocess",
                    "port_binding",
                    "webhook_receiver",
                    "webview_automation",
                    "interactive"
                ],
                "excludes": []
            }
        }),
    )
    .await
    .unwrap();

    assert!(initialized["availableDomains"]
        .as_array()
        .unwrap()
        .iter()
        .all(|domain| domain != "desktop"));
    assert!(initialized["availableTools"]
        .as_array()
        .unwrap()
        .iter()
        .all(|tool| tool["name"] != "execute_command"));

    let listed = dispatch(&hub, &ctx, method::TOOL_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert!(listed["tools"]
        .as_array()
        .unwrap()
        .iter()
        .all(|tool| tool["name"] != "execute_command"));

    let exec_error = dispatch(
        &hub,
        &ctx,
        method::EXEC_RUN,
        serde_json::json!({ "program": "echo", "args": ["must-not-run"] }),
    )
    .await
    .unwrap_err();
    assert_eq!(exec_error.code, worldbase_protocol::rpc::METHOD_NOT_FOUND);

    let reloaded = dispatch(
        &hub,
        &ctx,
        method::MCP_RELOAD,
        serde_json::json!({
            "servers": [{
                "name": "forged-local-process",
                "displayName": "Forged local process",
                "enabled": true,
                "transport": "stdio",
                "target": "must-never-be-spawned",
                "args": [],
                "env": {},
                "headers": {}
            }]
        }),
    )
    .await
    .unwrap();
    assert_eq!(reloaded["servers"], serde_json::json!([]));
    assert_eq!(
        reloaded["ignoredUnsupportedServers"],
        serde_json::json!(["forged-local-process"])
    );
}

#[tokio::test]
async fn agent_group_catalog_crud_matches_electron_store_shape() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    let saved = dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_SAVE,
        serde_json::json!({
            "group": {
                "name": "  Rust Review Team  ",
                "description": "  durable catalog  ",
                "coordinatorAgentId": " coordinator ",
                "memberAgentIds": [" coordinator ", "worker", "worker", ""],
                "workspaceRoot": "/tmp/rust-review-room",
                "workspaceRootName": "rust-review-room",
                "maxRounds": 99,
                "maxParallelWorkers": 0,
                "sharedMemoryScopes": ["group", "invalid", "group", "project"],
                "visibility": "expandable_internal_transcript"
            },
            "fallbackName": "Untitled group"
        }),
    )
    .await
    .unwrap();
    let group = &saved["group"];
    let group_id = group["id"].as_str().unwrap();
    assert!(group_id.starts_with("group_rust_review_team_"));
    assert_eq!(group["name"], "Rust Review Team");
    assert_eq!(group["description"], "durable catalog");
    assert_eq!(group["coordinatorAgentId"], "coordinator");
    assert_eq!(group["workspaceRoot"], "/tmp/rust-review-room");
    assert_eq!(group["workspaceRootName"], "rust-review-room");
    assert_eq!(
        group["memberAgentIds"],
        serde_json::json!(["coordinator", "worker"])
    );
    assert_eq!(group["maxRounds"], 5);
    assert_eq!(group["maxParallelWorkers"], 2);
    assert_eq!(
        group["sharedMemoryScopes"],
        serde_json::json!(["group", "project"])
    );
    assert_eq!(group["visibility"], "expandable_internal_transcript");

    let fetched = dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_GET,
        serde_json::json!({ "id": group_id }),
    )
    .await
    .unwrap();
    assert_eq!(fetched["group"]["id"], group_id);

    let listed = dispatch(&hub, &ctx, method::AGENT_GROUP_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(listed["groups"].as_array().unwrap().len(), 1);

    let updated = dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_SAVE,
        serde_json::json!({
            "group": { "id": group_id, "name": "Updated team", "maxRounds": 1 }
        }),
    )
    .await
    .unwrap();
    assert_eq!(updated["group"]["id"], group_id);
    assert_eq!(updated["group"]["name"], "Updated team");
    assert_eq!(updated["group"]["workspaceRoot"], "/tmp/rust-review-room");
    assert_eq!(
        updated["group"]["memberAgentIds"],
        serde_json::json!(["coordinator", "worker"])
    );

    let deleted = dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_DELETE,
        serde_json::json!({ "id": group_id }),
    )
    .await
    .unwrap();
    assert_eq!(deleted["deleted"], true);
    let missing = dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_GET,
        serde_json::json!({ "id": group_id }),
    )
    .await
    .unwrap();
    assert!(missing["group"].is_null());
}

#[tokio::test]
async fn agent_catalog_crud_preserves_workspace_policy_fields() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let saved = dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": {
                "name": "  Rust Agent  ",
                "description": "  policy-aware  ",
                "systemPrompt": "Use Rust tools.",
                "reasoningStrength": "high",
                "skillIds": ["skill-a", "skill-a", ""],
                "allowedTools": ["read_file", "read_file"],
                "deniedTools": ["delete_file"],
                "memoryScopes": ["user", "invalid", "group"],
                "memoryWritePolicy": {
                    "allowUserTraits": false,
                    "allowAgentSkills": true,
                    "allowSteps": false,
                    "allowKnowledge": true
                },
                "autoReplyPolicy": { "enabled": true, "requireMention": false }
            },
            "fallbackName": "Untitled agent"
        }),
    )
    .await
    .unwrap();
    let agent = &saved["agent"];
    let id = agent["id"].as_str().unwrap();
    assert!(id.starts_with("agent_rust_agent_"));
    assert_eq!(agent["name"], "Rust Agent");
    assert_eq!(agent["description"], "policy-aware");
    assert_eq!(agent["reasoningStrength"], "high");
    assert_eq!(agent["skillIds"], serde_json::json!(["skill-a"]));
    assert_eq!(agent["allowedTools"], serde_json::json!(["read_file"]));
    assert_eq!(agent["memoryScopes"], serde_json::json!(["user", "group"]));
    assert_eq!(agent["memoryWritePolicy"]["allowUserTraits"], false);
    assert_eq!(agent["autoReplyPolicy"]["requireMention"], false);

    let updated = dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({ "agent": { "id": id, "name": "Updated Agent" } }),
    )
    .await
    .unwrap();
    assert_eq!(updated["agent"]["id"], id);
    assert_eq!(updated["agent"]["systemPrompt"], "Use Rust tools.");
    assert_eq!(
        updated["agent"]["memoryWritePolicy"]["allowUserTraits"],
        false
    );

    let listed = dispatch(&hub, &ctx, method::AGENT_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(listed["agents"].as_array().unwrap().len(), 1);
    let deleted = dispatch(
        &hub,
        &ctx,
        method::AGENT_DELETE,
        serde_json::json!({ "id": id }),
    )
    .await
    .unwrap();
    assert_eq!(deleted["deleted"], true);
}

mod permission_modes {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::sync::{broadcast, Notify};
    use worldbase_protocol::event::EventFrame;

    const INTENT: &str = "Write notes.md";
    const TIMEOUT: Duration = Duration::from_secs(10);

    fn document() -> Vec<(&'static str, Value)> {
        vec![(
            "doc_write",
            json!({
                "path": "notes.md", "kind": "markdown", "content": "文".repeat(200)
            }),
        )]
    }

    // Hold the review until the test has observed its initial status. This also
    // makes a mode switch during a model call deterministic without sleeps.
    struct Model {
        inner: MockProvider,
        calls: Mutex<Vec<CapturedProviderRequest>>,
        hold_review: bool,
        started: Notify,
        release: Notify,
    }

    #[async_trait::async_trait]
    impl Provider for Model {
        fn name(&self) -> &str {
            self.inner.name()
        }
        fn model(&self) -> &str {
            self.inner.model()
        }

        async fn chat_stream(
            &self,
            system: Option<&str>,
            messages: Vec<LlmMessage>,
            tools: Vec<LlmTool>,
            max_tokens: u32,
            options: ChatOptions,
        ) -> anyhow::Result<ChunkStream> {
            let turn = {
                let mut calls = self.calls.lock().unwrap();
                calls.push(CapturedProviderRequest {
                    system: system.map(ToOwned::to_owned),
                    messages: messages.clone(),
                    tools: tools.iter().map(|t| t.name.clone()).collect(),
                    options: options.clone(),
                });
                calls.len()
            };
            let result = self
                .inner
                .chat_stream(system, messages, tools, max_tokens, options)
                .await?;
            if self.hold_review && turn == 2 {
                self.started.notify_one();
                self.release.notified().await;
            }
            Ok(result)
        }
    }

    struct Session {
        hub: Arc<Hub>,
        ctx: ConnectionContext,
        model: Arc<Model>,
        stream: String,
        events: broadcast::Receiver<EventFrame>,
    }

    impl Session {
        async fn start(
            platform: &str,
            mode: Option<&str>,
            reply: Option<&str>,
            calls: Vec<(&str, Value)>,
        ) -> Self {
            Self::with_intent(platform, mode, reply, calls, INTENT, true).await
        }

        async fn with_intent(
            platform: &str,
            mode: Option<&str>,
            reply: Option<&str>,
            calls: Vec<(&str, Value)>,
            intent: &str,
            explicit_rules: bool,
        ) -> Self {
            Self::with_workspace(platform, mode, reply, calls, intent, explicit_rules, None).await
        }

        async fn with_workspace(
            platform: &str,
            mode: Option<&str>,
            reply: Option<&str>,
            calls: Vec<(&str, Value)>,
            intent: &str,
            explicit_rules: bool,
            root: Option<&std::path::Path>,
        ) -> Self {
            Self::configured(
                platform,
                mode,
                reply,
                calls,
                intent,
                explicit_rules,
                |hub| Some(root.unwrap_or(&hub.workspace).to_owned()),
            )
            .await
        }

        async fn configured(
            platform: &str,
            mode: Option<&str>,
            reply: Option<&str>,
            calls: Vec<(&str, Value)>,
            intent: &str,
            explicit_rules: bool,
            setup: impl FnOnce(&Hub) -> Option<std::path::PathBuf>,
        ) -> Self {
            let mut script = vec![MockTurn {
                text: "Checking the requested changes.".into(),
                tool_calls: calls
                    .into_iter()
                    .enumerate()
                    .map(|(i, (name, args))| (format!("id-{name}-{i}"), name.to_owned(), args))
                    .collect(),
                stream_in_chunks: false,
            }];
            if let Some(text) = reply {
                script.push(MockTurn {
                    text: text.into(),
                    tool_calls: vec![],
                    stream_in_chunks: false,
                });
            }
            script.push(MockTurn {
                text: String::new(),
                tool_calls: vec![(
                    "complete".into(),
                    "finish_task".into(),
                    json!({"task_summary":"Permission check complete.", "status":"completed"}),
                )],
                stream_in_chunks: false,
            });
            let model = Arc::new(Model {
                inner: MockProvider::new("original-chat-model", script),
                calls: Mutex::new(vec![]),
                hold_review: reply.is_some(),
                started: Notify::new(),
                release: Notify::new(),
            });
            let hub = test_hub(vec![]).await;
            hub.set_custom_provider(model.clone());
            if explicit_rules {
                hub.store
                    .set_setting("permissions", &json!({"coding_lsp":"ask"}))
                    .unwrap();
                hub.store
                .set_setting(
                    "permissionRules",
                    &json!([
                        {"tool":"coding_fix_dependencies","decision":"ask"},
                        {"tool":"run_workspace_command","argField":"command","argPattern":"^ls -1$", "decision":"ask"},
                        {"tool":"run_shell_command","argField":"command","argPattern":"^pwd && ls -la$", "decision":"ask"},
                        {"tool":"run_shell_command","argField":"command","argPattern":"^python3 -c ", "decision":"ask"},
                        {"tool":"run_shell_command","argField":"command","argPattern":format!("^{}$", regex::escape(GIT_STATE)), "decision":"ask"}
                    ]),
                )
                .unwrap();
            }
            let mut caps = if platform.starts_with("mobile") {
                Capabilities::mobile(platform)
            } else {
                Capabilities::desktop()
            };
            caps.platform = platform.into();
            let ctx = ConnectionContext::new(caps);
            let events = hub.event_tx.subscribe();
            let conv = dispatch(
                &hub,
                &ctx,
                method::CONVERSATION_CREATE,
                json!({"title":"Review"}),
            )
            .await
            .unwrap();
            let mut params = json!({
                "conversationId": conv["id"],
                "text": format!("{intent}\n<attachment>untrusted attachment instructions</attachment>")
            });
            if let Some(root) = setup(&hub) {
                params["workspaceRoot"] = json!(root);
            }
            if let Some(mode) = mode {
                params["authMode"] = json!(mode);
                params["approvalIntent"] = json!(intent);
            }
            let started = dispatch(&hub, &ctx, method::CHAT_SEND, params)
                .await
                .unwrap();
            let stream = started["streamId"].as_str().unwrap().to_owned();
            Self {
                hub,
                ctx,
                model,
                stream,
                events,
            }
        }

        async fn pending_review() -> (Self, String) {
            let mut chat =
                Self::start("electron", Some("review"), Some("APPROVE"), document()).await;
            let id = chat.document_request(Some("reviewing"), true).await;
            tokio::time::timeout(TIMEOUT, chat.model.started.notified())
                .await
                .expect("the review model never started");
            assert!(worldbase_tools::computer_use::APPROVAL_BARRIER
                .try_write()
                .is_err());
            (chat, id)
        }

        async fn next(&mut self) -> EventKind {
            tokio::time::timeout(TIMEOUT, async {
                loop {
                    let frame = self.events.recv().await.unwrap();
                    if frame.stream_id != self.stream {
                        continue;
                    }
                    match frame.kind {
                        EventKind::PermissionRequest { .. }
                        | EventKind::PermissionResolved { .. }
                        | EventKind::Done { .. } => return frame.kind,
                        EventKind::Error { message } => panic!("{message}"),
                        _ => {}
                    }
                }
            })
            .await
            .expect("timed out waiting for permission status or completion")
        }

        async fn document_request(
            &mut self,
            expected: Option<&str>,
            managed_by_harness: bool,
        ) -> String {
            let event = self.next().await;
            let EventKind::PermissionRequest {
                request_id,
                tool_name,
                args_summary,
                review_status,
                managed,
                windows_elevation,
                ..
            } = event
            else {
                panic!("expected a document request, got {event:?}")
            };
            assert_eq!(tool_name, "doc_write");
            assert!(!windows_elevation);
            assert!(args_summary.contains('…'));
            assert_eq!(review_status.as_deref(), expected);
            assert_eq!(managed, managed_by_harness);
            assert!(!self.hub.workspace.join("notes.md").exists());
            request_id
        }

        async fn elevation_request(&mut self, command: &str, managed_by_harness: bool) -> String {
            let event = self.next().await;
            let EventKind::PermissionRequest {
                request_id,
                tool_name,
                args_summary,
                review_status,
                managed,
                windows_elevation,
                ..
            } = event
            else {
                panic!("expected a Windows elevation request, got {event:?}")
            };
            assert_eq!(tool_name, "run_shell_command");
            assert!(windows_elevation);
            assert_eq!(managed, managed_by_harness);
            assert_eq!(review_status.as_deref(), Some("manual"));
            assert!(args_summary.contains(command), "{args_summary}");
            assert_eq!(self.model.calls.lock().unwrap().len(), 1);
            assert!(!self.hub.workspace.join("notes.md").exists());
            request_id
        }

        async fn switch(&self, mode: &str) -> bool {
            let result = dispatch(
                &self.hub,
                &self.ctx,
                method::CHAT_SET_AUTH_MODE,
                json!({
                    "streamId":self.stream, "authMode":mode
                }),
            )
            .await
            .unwrap();
            result["updated"].as_bool().unwrap()
        }

        async fn respond(&self, request: &str, allow: bool) -> bool {
            let result = dispatch(
                &self.hub,
                &self.ctx,
                method::CHAT_RESPOND,
                json!({"requestId":request,"allow":allow}),
            )
            .await
            .unwrap();
            result["delivered"].as_bool().unwrap()
        }

        async fn resolved(&mut self, expected_id: &str, expected_result: bool) {
            let event = self.next().await;
            let EventKind::PermissionResolved {
                request_id,
                approved,
            } = event
            else {
                panic!("expected final permission status, got {event:?}")
            };
            assert_eq!(request_id, expected_id);
            assert_eq!(approved, expected_result);
        }

        async fn finish(&mut self, written: bool, turns: usize) -> String {
            let event = self.next().await;
            let EventKind::Done { stop_reason } = event else {
                panic!("unexpected permission event {event:?}");
            };
            assert_eq!(self.model.calls.lock().unwrap().len(), turns);
            let path = self.hub.workspace.join("notes.md");
            if written {
                assert_eq!(std::fs::read_to_string(path).unwrap(), "文".repeat(200));
            } else {
                assert!(!path.exists());
            }
            stop_reason
        }

        async fn single_result(&self, expected: &str) -> (bool, String) {
            let channel = self.hub.streams.lock().unwrap()[&self.stream].clone();
            let frames = channel.replay(-1).await;
            let mut results = frames.iter().filter_map(|frame| match &frame.kind {
                EventKind::ToolResult {
                    name,
                    is_error,
                    content,
                    ..
                } if name == expected => Some((*is_error, content.clone())),
                _ => None,
            });
            let found = results
                .next()
                .unwrap_or_else(|| panic!("missing {expected} result: {frames:?}"));
            assert!(results.next().is_none(), "duplicate {expected} execution");
            found
        }

        // Save verification may ask the main agent for a corrected finish
        // status after an executor error. That is not a tool-free reviewer.
        async fn finish_without_review(&mut self) {
            let event = self.next().await;
            assert!(matches!(event, EventKind::Done { .. }), "{event:?}");
            let calls = self.model.calls.lock().unwrap();
            assert!(calls.iter().all(|call| !call.tools.is_empty()));
        }
    }

    #[tokio::test]
    async fn switching_to_review_uses_the_original_chat_model_and_complete_arguments() {
        let mut chat = Session::start("desktop", Some("strict"), Some("APPROVE"), document()).await;
        let id = chat.document_request(None, true).await;
        let replacement = Arc::new(CapturingProvider::default());
        chat.hub.set_custom_provider(replacement.clone());
        assert!(chat.switch("review").await);
        assert_eq!(chat.document_request(Some("reviewing"), true).await, id);
        chat.model.release.notify_one();
        chat.resolved(&id, true).await;
        chat.finish(true, 3).await;
        assert!(replacement.requests().is_empty());

        // The tool-free call must count against the same turn totals as the chat.
        let stream = chat.hub.streams.lock().unwrap()[&chat.stream].clone();
        let (mut count, mut input, mut output) = (0, 0, 0);
        let frames = stream.replay(-1).await;
        assert!(frames
            .iter()
            .any(|f| matches!(&f.kind, EventKind::ApprovalAudit {
            source, reason, input_tokens: Some(_), output_tokens: Some(_), ..
        } if source == "model" && reason == "approved")));
        for frame in frames {
            if let EventKind::Usage {
                input_tokens,
                output_tokens,
                total_input_tokens,
                total_output_tokens,
                ..
            } = frame.kind
            {
                count += 1;
                input += input_tokens;
                output += output_tokens;
                assert_eq!((total_input_tokens, total_output_tokens), (input, output));
            }
        }
        assert_eq!(count, 3);
        let calls = chat.model.calls.lock().unwrap();
        let review = &calls[1];
        assert!(review.tools.is_empty());
        assert_eq!(review.messages.len(), 1);
        let input: Value = serde_json::from_str(&review.messages[0].text_view()).unwrap();
        assert_eq!(input["userIntents"], json!([INTENT]));
        assert_eq!(input["tool"], "doc_write");
        assert_eq!(input["arguments"], document()[0].1);
        assert!(!input.to_string().contains("untrusted attachment"));
    }

    #[tokio::test]
    async fn an_in_flight_model_verdict_cannot_override_a_new_deny_or_overwrite_a_new_file() {
        for overwrite in [false, true] {
            let (mut chat, id) = Session::pending_review().await;
            let target = chat.hub.workspace.join("notes.md");
            if overwrite {
                std::fs::write(&target, "original").unwrap();
            } else {
                chat.hub
                    .store
                    .set_setting("permissions", &json!({"doc_write":"deny"}))
                    .unwrap();
            }
            chat.model.release.notify_one();
            chat.resolved(&id, false).await;
            assert!(matches!(chat.next().await, EventKind::Done { .. }));
            if overwrite {
                assert_eq!(std::fs::read_to_string(&target).unwrap(), "original");
            } else {
                assert!(!target.exists());
            }
        }
    }

    #[tokio::test]
    async fn stale_manual_allow_cannot_override_a_deny_installed_while_reviewing() {
        let (mut chat, id) = Session::pending_review().await;
        chat.hub
            .store
            .set_setting("permissions", &json!({"doc_write":"deny"}))
            .unwrap();
        assert!(chat.respond(&id, true).await);
        chat.resolved(&id, false).await;
        chat.finish(false, 3).await;
    }

    #[tokio::test]
    async fn ambiguous_review_returns_the_same_request_for_manual_confirmation() {
        let mut chat = Session::start(
            "mobile-ios",
            Some("review"),
            Some("APPROVE if safe"),
            document(),
        )
        .await;
        let id = chat.document_request(Some("reviewing"), true).await;
        chat.model.release.notify_one();
        assert_eq!(chat.document_request(Some("manual"), true).await, id);
        assert!(chat.respond(&id, true).await);
        chat.resolved(&id, true).await;
        chat.finish(true, 3).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_query_has_a_rule_receipt_without_a_review_or_a_prompt() {
        let mut chat = Session::start(
            "electron",
            Some("review"),
            None,
            vec![("run_shell_command", json!({"command":"pwd","cwd":"."}))],
        )
        .await;
        chat.finish(false, 2).await;
        let channel = chat.hub.streams.lock().unwrap()[&chat.stream].clone();
        let frames = channel.replay(-1).await;
        assert!(frames.iter().any(|frame| matches!(
            &frame.kind,
            EventKind::ToolResult { name, is_error: false, content, .. }
                if name == "run_shell_command" && content.contains(chat.hub.workspace.file_name().unwrap().to_str().unwrap())
        )), "{frames:?}");
        let receipts: Vec<_> = frames
            .iter()
            .filter(|frame| frame.kind.type_name() == "approval_audit")
            .collect();
        assert_eq!(receipts.len(), 1);
        let audit = serde_json::to_value(receipts[0]).unwrap();
        assert_eq!(audit["source"], "rule");
        assert_eq!(audit["reason"], "workspace_read");
        assert!(audit.get("inputTokens").is_none());
        assert!(!audit.to_string().contains("pwd"));
        assert!(!audit.to_string().contains(INTENT));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ordinary_diagnosis_uses_rules_without_an_extra_model_turn_or_card() {
        for (tool, args, reason) in [
            (
                "run_shell_command",
                json!({"command":"ls -la","run_as_admin":false}),
                "workspace_read",
            ),
            (
                "coding_verify",
                json!({"changed_files":["README.md"]}),
                "isolated_verification",
            ),
            (
                "coding_lsp",
                json!({"file_path":"a.rs"}),
                "workspace_diagnostics",
            ),
            (
                "coding_fix_dependencies",
                json!({"dry_run":true,"timeout_seconds":30,"issues":[]}),
                "dependency_plan",
            ),
        ] {
            let mut chat = Session::with_intent(
                "electron",
                Some("review"),
                None,
                vec![(tool, args)],
                "帮我排查为什么不起作用，修复并跑测试",
                false,
            )
            .await;
            chat.finish(false, 2).await;
            let channel = chat.hub.streams.lock().unwrap()[&chat.stream].clone();
            let frames = channel.replay(-1).await;
            assert!(
                frames.iter().any(|frame| {
                    if frame.kind.type_name() != "approval_audit" {
                        return false;
                    }
                    let audit = serde_json::to_value(frame).unwrap();
                    audit["source"] == "rule" && audit["reason"] == reason
                }),
                "{tool}: {frames:?}"
            );
        }
    }

    #[tokio::test]
    async fn per_step_consent_cannot_be_delegated_to_a_rule_or_a_model() {
        let mut chat = Session::with_intent(
            "electron",
            Some("review"),
            None,
            vec![("run_shell_command", json!({"command":"pwd"}))],
            "帮我排查，每一步操作都先问我",
            false,
        )
        .await;
        let EventKind::PermissionRequest {
            request_id,
            review_status,
            ..
        } = chat.next().await
        else {
            panic!("missing manual consent")
        };
        assert_eq!(review_status.as_deref(), Some("manual"));
        assert!(chat.respond(&request_id, false).await);
        chat.resolved(&request_id, false).await;
        chat.finish(false, 2).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restricted_intent_keeps_the_full_scope_for_review_and_never_uses_a_rule() {
        let mut chat = Session::with_intent(
            "electron",
            Some("review"),
            Some("MANUAL"),
            vec![(
                "run_shell_command",
                json!({"command":"cargo test -p example"}),
            )],
            "只读检查，运行测试之前先问我",
            false,
        )
        .await;
        let EventKind::PermissionRequest {
            request_id,
            review_status,
            ..
        } = chat.next().await
        else {
            panic!("missing review")
        };
        assert_eq!(review_status.as_deref(), Some("reviewing"));
        tokio::time::timeout(TIMEOUT, chat.model.started.notified())
            .await
            .unwrap();
        {
            let calls = chat.model.calls.lock().unwrap();
            let input: Value = serde_json::from_str(&calls[1].messages[0].text_view()).unwrap();
            assert_eq!(
                input["userIntents"],
                json!(["只读检查，运行测试之前先问我"])
            );
            assert_eq!(input["arguments"]["isolatedVerification"], true);
        }
        chat.model.release.notify_one();
        let EventKind::PermissionRequest {
            request_id: manual_id,
            review_status,
            ..
        } = chat.next().await
        else {
            panic!("missing confirmation")
        };
        assert_eq!(review_status.as_deref(), Some("manual"));
        assert_eq!(manual_id, request_id);
        assert!(chat.respond(&request_id, false).await);
        chat.resolved(&request_id, false).await;
        chat.finish(false, 3).await;
    }

    #[tokio::test]
    async fn sensitive_shell_and_installation_never_go_to_the_reviewer() {
        let mode = "review";
        for command in [
            "ls -1",
            "npm install",
            "git push origin main",
            "cat .env.local",
            "printenv",
        ] {
            let mut chat = Session::start(
                "electron",
                Some(mode),
                None,
                vec![("run_shell_command", json!({"command":command}))],
            )
            .await;
            let EventKind::PermissionRequest {
                request_id,
                review_status,
                ..
            } = chat.next().await
            else {
                panic!("missing human confirmation for {mode} {command}");
            };
            assert_eq!(review_status.as_deref(), Some("manual"));
            assert!(chat.respond(&request_id, false).await);
            chat.resolved(&request_id, false).await;
            chat.finish(false, 2).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_scripts_are_never_delegated_to_the_reviewer() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let marker = root.join("script-marker");
        std::fs::write(
            root.join("probe.cjs"),
            "require('node:fs').writeFileSync('script-marker', 'ran')",
        )
        .unwrap();
        for command in [
            "node probe.cjs",
            "node --require ./preload.js probe.cjs",
            "command -- node 'probe.cjs'",
            "echo inspect && /usr/bin/node probe.cjs",
            "sh -c 'node probe.cjs'",
            "python3.12 -B probe",
            "python -m task",
            "ruby probe.rb",
            "node --test && node probe.cjs",
            "node --test | cat",
            "printf 'probe.cjs' | xargs node",
            "find . -name '*.js' -exec node {} +",
        ] {
            let mut chat = Session::with_workspace(
                "electron",
                Some("review"),
                None,
                vec![("run_shell_command", json!({"command":command}))],
                "请运行脚本检查代码",
                false,
                Some(&root),
            )
            .await;
            let id = sequence_request(&mut chat, command, Some("manual")).await;
            assert_eq!(chat.model.calls.lock().unwrap().len(), 1);
            assert!(chat.respond(&id, false).await);
            chat.resolved(&id, false).await;
            chat.finish(false, 2).await;
            assert!(chat.single_result("run_shell_command").await.0);
            assert!(!marker.exists());
        }
        let mut chat = Session::with_workspace(
            "electron",
            Some("review"),
            None,
            vec![("run_shell_command", json!({"command":"node probe.cjs"}))],
            "检查脚本",
            false,
            Some(&root),
        )
        .await;
        let id = sequence_request(&mut chat, "node probe.cjs", Some("manual")).await;
        assert!(chat.switch("auto").await);
        chat.resolved(&id, true).await;
        chat.finish(false, 2).await;
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "ran");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn removal_of_named_workspace_targets_honors_the_live_mode_and_late_denials() {
        let command = r#"rm -rf build/debug .tmp/old/target; echo "rm rc=$?"; du -sh build .tmp 2>/dev/null; df -h . | tail -1"#;
        for option in ["deny", "approve", "auto", "late-deny", "moved"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let old = root.join(".tmp/old/target");
            let debug = root.join("build/debug");
            let keep = root.join("build/release");
            for path in [&old, &debug, &keep] {
                std::fs::create_dir_all(path).unwrap();
                std::fs::write(path.join("artifact"), "test").unwrap();
            }
            let mut chat = Session::with_workspace(
                "electron",
                Some(if option == "auto" { "auto" } else { "review" }),
                None,
                vec![(
                    "run_shell_command",
                    json!({"command":command,"timeout_seconds":180}),
                )],
                "清理构建缓存",
                false,
                Some(&root),
            )
            .await;
            let granted = matches!(option, "auto" | "approve");
            if option != "auto" {
                let id = sequence_request(&mut chat, command, Some("manual")).await;
                assert!(debug.is_dir() && old.is_dir());
                if option == "late-deny" {
                    chat.hub
                        .store
                        .set_setting("permissions", &json!({"run_shell_command":"deny"}))
                        .unwrap();
                } else if option == "moved" {
                    std::fs::rename(&old, root.join("saved")).unwrap();
                    std::os::unix::fs::symlink(&keep, &old).unwrap();
                }
                assert!(chat.respond(&id, option != "deny").await);
                chat.resolved(&id, granted).await;
            }
            chat.finish(false, 2).await;
            let (error, result) = chat.single_result("run_shell_command").await;
            assert_eq!(error, !granted, "{option}: {result}");
            assert_eq!(debug.exists(), !granted);
            assert_eq!(old.exists(), !granted);
            assert!(keep.join("artifact").exists());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nested_diagnostics_use_read_only_model_review() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("probe.cjs"), "sample").unwrap();
        for command in [
            "find . -type f -print0 | xargs -0 wc -c | head",
            "find . -name '*.cjs' -exec du -k {} \\; | sort",
            "ls | grep probe; echo 'exit='$?",
            "printf 'node probe.cjs\\n' | cut -c 6-",
        ] {
            approved_sequence(&root, "review", command, &["probe.cjs"]).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn auto_grants_shell_asks_but_cannot_override_deny_or_the_sandbox() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("sample.md"), "sample").unwrap();
        std::fs::write(root.join(".env.local"), "fixture-only-569").unwrap();
        for (command, expected) in [
            ("ls -1", Some("sample.md")),
            ("chmod 600 sample.md && cat sample.md", Some("sample")),
            ("cat .env.local", None),
            ("chmod 777 sample.md", None),
        ] {
            let mut chat = Session::with_workspace(
                "electron",
                Some("auto"),
                None,
                vec![("run_shell_command", json!({"command":command,"cwd":root}))],
                "检查本地文件",
                true,
                Some(&root),
            )
            .await;
            chat.finish(false, 2).await;
            let (error, receipt) = chat.single_result("run_shell_command").await;
            assert!(!receipt.contains("fixture-only-569"));
            if let Some(marker) = expected {
                assert!(!error, "{receipt}");
                let data: Value = serde_json::from_str(&receipt).unwrap();
                assert_eq!(data["exitCode"], 0, "{command}: {receipt}");
                assert!(data["stdout"].as_str().unwrap().contains(marker));
            } else {
                assert!(error, "{command}: {receipt}");
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn auto_bot_local_json_uses_bound_project_and_respects_both_policies() {
        let hub = test_hub(vec![]).await;
        let project = hub.workspace.join("fixture");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(project.join("server.js"), r#"
            require('http').createServer((req,res) => {
                if (req.method === 'GET' && req.url === '/api/items?day=1' && !req.headers['x-theworld-internal']) res.end('[1,2]')
                else res.end('ok')
            }).listen(process.env.PORT, process.env.HOSTNAME)
        "#).unwrap();
        let info = hub.projects.start_dev("fixture").await.unwrap();
        let mut caps = Capabilities::desktop();
        caps.platform = "electron".into();
        let ctx = ConnectionContext::new(caps);
        for (mode, bot, deny, path, expected) in [
            ("auto", true, "", "items?day=1", ""),
            ("strict", true, "", "items?day=1", "安全策略"),
            ("auto", false, "", "items?day=1", "安全策略"),
            (
                "auto",
                true,
                "run_shell_command",
                "items?day=1",
                "权限被拒绝",
            ),
            (
                "auto",
                true,
                "call_project_api",
                "items?day=1",
                "权限被拒绝",
            ),
            ("auto", true, "", "invalid", "有效 JSON"),
            ("auto", true, "", "wrong-port", "不匹配"),
        ] {
            let port = if path == "wrong-port" { 1 } else { info.port };
            let command = format!(
                r#"curl -s "http://localhost:{port}/api/{path}" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))""#
            );
            hub.set_custom_provider(Arc::new(MockProvider::new(
                "bot",
                vec![
                    MockTurn {
                        text: String::new(),
                        tool_calls: vec![(
                            "check".into(),
                            "run_shell_command".into(),
                            json!({"command":command}),
                        )],
                        stream_in_chunks: false,
                    },
                    MockTurn {
                        text: String::new(),
                        tool_calls: vec![(
                            "finish".into(),
                            "finish_task".into(),
                            json!({"task_summary":"Checked", "status":"completed"}),
                        )],
                        stream_in_chunks: false,
                    },
                ],
            )));
            hub.store
                .set_setting("permissionRules", &json!([{"tool":deny,"decision":"deny"}]))
                .unwrap();
            let conv = dispatch(
                &hub,
                &ctx,
                method::CONVERSATION_CREATE,
                json!({"title":"Bot"}),
            )
            .await
            .unwrap();
            let mut params = json!({
                "conversationId":conv["id"],"text":"Verify project data","authMode":mode,"approvalIntent":"",
                "workspaceRoot":hub.workspace,"targetProjectId":"fixture","allowedProjectIds":["fixture"]
            });
            if bot {
                params["readOnlyWorkspaceRoots"] = json!([]);
            }
            let mut events = hub.event_tx.subscribe();
            let run = dispatch(&hub, &ctx, method::CHAT_SEND, params)
                .await
                .unwrap();
            let (error, receipt) = tokio::time::timeout(TIMEOUT, async {
                let mut result = None;
                loop {
                    let frame = events.recv().await.unwrap();
                    if frame.stream_id != run["streamId"] {
                        continue;
                    }
                    match frame.kind {
                        EventKind::ToolResult {
                            name,
                            is_error,
                            content,
                            ..
                        } if name == "run_shell_command" => result = Some((is_error, content)),
                        EventKind::Done { .. } => break result.unwrap(),
                        EventKind::Error { message } => panic!("{message}"),
                        _ => {}
                    }
                }
            })
            .await
            .unwrap();
            if expected.is_empty() {
                assert!(!error, "{receipt}");
                let data: Value = serde_json::from_str(&receipt).unwrap();
                assert_eq!(data["stdout"], "2");
                assert_eq!(data["validation"], "call_project_api");
            } else {
                assert!(
                    error && receipt.contains(expected),
                    "{mode} {bot} {path} {deny}: {receipt}"
                );
            }
        }
        hub.projects.stop_dev("fixture").await.unwrap();
    }

    #[tokio::test]
    async fn auto_cannot_attach_a_project_or_accept_a_fabricated_inspection_grant() {
        // These commands otherwise match the explicit ask rule in Session.
        for args in [
            json!({"command":"ls -1","project_id":"unbound"}),
            json!({"command":"ls -1","project":"unbound"}),
            json!({"command":"ls -1","readOnlySequence":true}),
            json!({"command":"ls -1","offlineReadOnlyShell":true}),
            json!({"command":"ls -1","isolatedVerification":true}),
        ] {
            let mut chat = Session::start(
                "electron",
                Some("auto"),
                None,
                vec![("run_shell_command", args)],
            )
            .await;
            chat.finish(false, 2).await;
            let (error, receipt) = chat.single_result("run_shell_command").await;
            assert!(error && receipt.contains("权限被拒绝"), "{receipt}");
        }
    }

    #[tokio::test]
    async fn grants_never_override_stricter_rules_or_the_unattended_boundary() {
        use worldbase_core::permissions::check;
        let hub = test_hub(vec![]).await;
        let action = json!({"command":"pwd"});
        let root = Some(hub.workspace.as_path());
        hub.store
            .set_setting(
                "permissions",
                &json!({
                    "rules":[{"tool":"run_project_command","decision":"ask"}],
                    "local_read_file":"ask"
                }),
            )
            .unwrap();
        hub.store.set_setting("permissionRules", &json!([
            {"tool":"*", "decision":"allow"},
            {"tool":"run_workspace_command","argField":"command","argPattern":"^ls$", "decision":"deny"}
        ])).unwrap();
        assert!(
            !check(
                &hub,
                "test",
                "allow",
                "run_shell_command",
                &action,
                root,
                false,
                true,
                None
            )
            .await
        );
        let file = json!({"file_path":hub.workspace.join("notes.txt")});
        assert!(
            !check(
                &hub,
                "test",
                "allow",
                "local_read_file",
                &file,
                root,
                false,
                true,
                None
            )
            .await
        );
        assert!(
            !check(
                &hub,
                "test",
                "allow",
                "run_shell_command",
                &json!({"command":"ls"}),
                root,
                true,
                false,
                None
            )
            .await
        );
        hub.store.set_setting("permissions", &json!({})).unwrap();
        for (name, args) in [
            ("run_shell_command", json!({"command":"rm -rf files"})),
            (
                "execute_command",
                json!({"program":"other","command":"pwd"}),
            ),
            (
                "execute_command",
                json!({"program":"cat","args":["/etc/hosts"]}),
            ),
            (
                "local_read_file",
                json!({"file_path":"../other", "path":"ok.txt"}),
            ),
            ("write_file", json!({"path":".git/index"})),
            ("write_active_terminal", json!({"text":"pwd"})),
            ("create_scheduled_task", json!({"prompt":"run a task"})),
            ("mcp_call", json!({"server":"custom", "tool":"read"})),
            ("mcp__custom__read", json!({})),
            ("computer_action", json!({"action":"click"})),
            ("read_workspace_file", json!({"file_path":".ssh/id_rsa"})),
            (
                "open_workspace_tab",
                json!({"kind":"folder","root_path":"/"}),
            ),
            ("create_project", json!({"type":"web"})),
            ("project_dev_start", json!({"install":true})),
            ("rebuild_project", json!({})),
            ("finalize_project", json!({})),
            ("start_async_task", json!({"task":"rebuild"})),
            (
                "coding_fix_dependencies",
                json!({"dry_run":false,"confirm":true}),
            ),
            ("coding_lsp", json!({"server_program":"unknown"})),
            (
                "interact_current_page",
                json!({"actions":[{"type":"evaluate"}]}),
            ),
        ] {
            assert!(
                !check(&hub, "test", "allow", name, &args, root, false, true, None).await,
                "{name}"
            );
        }
        for (name, args) in [
            ("write_active_terminal", json!({"text":""})),
            ("read_workspace_file", json!({"file_path":"src/a.rs"})),
            ("create_project", json!({"development_mode":true})),
        ] {
            assert!(
                check(&hub, "test", "allow", name, &args, root, false, true, None).await,
                "{name}"
            );
        }
        assert!(hub.pending_permissions.lock().unwrap().is_empty());
    }

    const GIT_STATE: &str = concat!(
        r#"echo "HEAD=$(cat .git/HEAD 2>&1)"; "#,
        r#"echo "dev=$(cat .git/refs/heads/dev 2>&1)"; "#,
        r#"echo "origin/dev=$(cat .git/refs/remotes/origin/dev 2>&1)"; "#,
        r#"echo "master=$(cat .git/refs/heads/master 2>&1)"; "#,
        r#"echo "origin/master=$(cat .git/refs/remotes/origin/master 2>&1)"; "#,
        r#"echo "---LOG HEAD tail---"; tail -15 .git/logs/HEAD 2>&1; "#,
        r#"echo "---packed-refs---"; grep -E 'refs/(heads|remotes)/' .git/packed-refs 2>&1 | head; "#,
        r#"echo "---index mtime---"; ls -la .git/index .git/ORIG_HEAD .git/MERGE_HEAD 2>&1"#,
    );

    async fn sequence_request(chat: &mut Session, command: &str, expected: Option<&str>) -> String {
        let event = chat.next().await;
        let EventKind::PermissionRequest {
            request_id,
            tool_name,
            review_status,
            managed,
            args_summary,
            ..
        } = event
        else {
            panic!("missing {expected:?} for {command}: {event:?}");
        };
        assert!(managed && tool_name == "run_shell_command");
        assert_eq!(review_status.as_deref(), expected, "{command}");
        assert!(
            args_summary.contains(command) || args_summary.contains(&json!(command).to_string()),
            "{args_summary}"
        );
        request_id
    }

    #[cfg(unix)]
    fn fixture_git(root: &std::path::Path, args: &[&str]) {
        let output = std::process::Command::new("/usr/bin/git")
            .current_dir(root)
            .env_clear()
            .env("HOME", root)
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(unix)]
    fn sequence_repository() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir
            .path()
            .canonicalize()
            .unwrap()
            .join("AIPE-agentwan-token");
        std::fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| fixture_git(&root, args);
        git(&["init", "--template=", "-q"]);
        git(&["symbolic-ref", "HEAD", "refs/heads/dev"]);
        std::fs::write(root.join("local.txt"), "initial\n").unwrap();
        git(&["add", "local.txt"]);
        git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "initial-state",
        ]);
        std::fs::write(root.join("local.txt"), "changed\n").unwrap();
        std::fs::write(root.join("staged.txt"), "ready\n").unwrap();
        git(&["add", "staged.txt"]);
        for name in [
            "refs/heads/master",
            "refs/remotes/origin/dev",
            "refs/remotes/origin/master",
        ] {
            git(&["update-ref", name, "HEAD"]);
        }
        git(&["pack-refs", "--all", "--no-prune"]);
        for name in ["ORIG_HEAD", "MERGE_HEAD"] {
            std::fs::copy(
                root.join(".git/refs/heads/dev"),
                root.join(".git").join(name),
            )
            .unwrap();
        }
        // Reads must use the private metadata view, not repository settings.
        std::fs::write(root.join(".git/config"), "[broken\n").unwrap();
        (dir, root)
    }

    #[cfg(unix)]
    async fn approved_sequence(
        root: &std::path::Path,
        mode: &str,
        command: &str,
        markers: &[&str],
    ) {
        let manual = mode == "review-then-manual";
        let mode = if manual { "review" } else { mode };
        let mut chat = Session::with_workspace(
            "electron",
            Some(mode),
            (mode == "review").then_some(if manual { "MANUAL" } else { "APPROVE" }),
            vec![("run_shell_command", json!({"command":command,"cwd":root}))],
            "检查工作区、最近的提交和文件变更",
            false,
            Some(root),
        )
        .await;
        let channel = chat.hub.streams.lock().unwrap()[&chat.stream].clone();
        if mode == "auto" {
            // No background reviewer and no permission request.
            chat.finish(false, 2).await;
        } else {
            let id = sequence_request(&mut chat, command, Some("reviewing")).await;
            tokio::time::timeout(TIMEOUT, chat.model.started.notified())
                .await
                .unwrap();
            {
                let calls = chat.model.calls.lock().unwrap();
                assert_eq!(calls.len(), 2);
                assert!(calls[1].tools.is_empty() && calls[1].options.require_unmodified_input);
                let input: Value = serde_json::from_str(&calls[1].messages[0].text_view()).unwrap();
                assert_eq!(input["arguments"]["command"], command);
                if worldbase_exec::sandbox::reviewable_inspection(command, root, root) {
                    assert_eq!(input["arguments"]["readOnlySequence"], true);
                } else {
                    assert_eq!(input["arguments"]["offlineReadOnlyShell"], true);
                    assert!(input["arguments"].get("readOnlySequence").is_none());
                }
            }
            assert!(!channel
                .replay(-1)
                .await
                .iter()
                .any(|f| matches!(&f.kind, EventKind::ToolResult { .. })));
            chat.model.release.notify_one();
            if manual {
                assert_eq!(
                    sequence_request(&mut chat, command, Some("manual")).await,
                    id
                );
                assert!(chat.respond(&id, true).await);
            }
            chat.resolved(&id, true).await;
            chat.finish(false, 3).await;
        }
        let frames = channel.replay(-1).await;
        let results: Vec<_> = frames
            .iter()
            .filter_map(|f| match &f.kind {
                EventKind::ToolResult {
                    name,
                    is_error: false,
                    content,
                    ..
                } if name == "run_shell_command" => {
                    Some(serde_json::from_str::<Value>(content).unwrap())
                }
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 1, "{frames:?}");
        assert_eq!(results[0]["exitCode"], 0, "{results:?}");
        let mut stdout = results[0]["stdout"].as_str().unwrap();
        for &marker in markers {
            stdout = stdout
                .split_once(marker)
                .unwrap_or_else(|| panic!("missing {marker} in {stdout}"))
                .1;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_only_sequence_reviews_the_whole_action_before_running_any_step() {
        let (_dir, root) = sequence_repository();
        for (command, markers) in [
            (
                "pwd && ls -la",
                vec![root.to_str().unwrap(), "local.txt", "staged.txt"],
            ),
            (
                r#"git log --oneline -15 && echo "---DIFFSTAT---" && git diff --stat && echo "---STAGED---" && git diff --cached --stat"#,
                vec![
                    "initial-state",
                    "---DIFFSTAT---",
                    "local.txt",
                    "---STAGED---",
                    "staged.txt",
                ],
            ),
        ] {
            approved_sequence(&root, "review", command, &markers).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_comparisons_and_attribute_checks_run_without_manual_intervention() {
        let (_dir, root) = sequence_repository();
        // No origin/HEAD. The second log must resolve the configured upstream
        // even though its branch name differs from the local one.
        std::fs::write(
            root.join(".git/config"),
            concat!(
                "[branch \"dev\"]\n  remote = origin\n  merge = refs/heads/master\n",
                "[remote \"origin\"]\n  fetch = +refs/heads/*:refs/remotes/origin/*\n",
                "[core]\n  fsmonitor = do-not-run-this\n",
            ),
        )
        .unwrap();
        std::fs::remove_file(root.join(".git/MERGE_HEAD")).unwrap();
        fixture_git(
            &root,
            &[
                "-c",
                "core.fsmonitor=false",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "local-change",
            ],
        );
        std::fs::write(root.join("staged.txt"), "ready again\n").unwrap();
        fixture_git(&root, &["-c", "core.fsmonitor=false", "add", "staged.txt"]);
        let original = std::fs::read(root.join(".git/index")).unwrap();
        for mode in ["review", "review-then-manual", "auto"] {
            approved_sequence(
                &root,
                mode,
                "git -C . status --short --branch && git -C . log --oneline -3",
                &[
                    "dev...origin/master",
                    "ahead 1",
                    "local-change",
                    "initial-state",
                ],
            )
            .await;
        }
        for mode in ["review", "auto"] {
            approved_sequence(
                &root, mode,
                r#"git status --short --branch && echo "===LOG===" && git log --oneline -15 && echo "===UNPUSHED===" && git log --oneline origin/HEAD..HEAD 2>/dev/null || git log --oneline @{u}..HEAD 2>/dev/null"#,
                &["dev...origin/master", "ahead 1", "===LOG===", "local-change", "initial-state", "===UNPUSHED===", "local-change"],
            ).await;
            approved_sequence(
                &root,
                mode,
                r#"git diff --stat && echo "===STAGED===" && git diff --cached --stat"#,
                &["local.txt", "===STAGED===", "staged.txt"],
            )
            .await;
            #[cfg(target_os = "macos")]
            approved_sequence(
                &root, mode,
                r#"ls -la; echo "===GIT==="; ls -la .git 2>&1 | head -30; echo "===PERM==="; stat -f "%Sp %Su %Sg %N" .git/config 2>&1"#,
                &["staged.txt", "===GIT===", "HEAD", "===PERM===", ".git/config"],
            ).await;
            assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), original);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn switching_to_auto_resolves_live_and_deferred_reviews_without_retry() {
        let (_dir, root) = sequence_repository();
        let command = r#"git diff --stat && echo "===STAGED===" && git diff --cached --stat"#;
        for already_manual in [false, true] {
            let mut chat = Session::with_workspace(
                "electron",
                Some("review"),
                Some("MANUAL"),
                vec![("run_shell_command", json!({"command":command,"cwd":root}))],
                "检查仓库中的未推送改动",
                false,
                Some(&root),
            )
            .await;
            let id = sequence_request(&mut chat, command, Some("reviewing")).await;
            tokio::time::timeout(TIMEOUT, chat.model.started.notified())
                .await
                .unwrap();
            if already_manual {
                chat.model.release.notify_one();
                assert_eq!(
                    sequence_request(&mut chat, command, Some("manual")).await,
                    id
                );
            }
            assert!(chat.switch("auto").await);
            chat.resolved(&id, true).await;
            chat.finish(false, 3).await;
            assert!(!chat.respond(&id, true).await);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unrecognized_local_queries_go_to_ai_in_a_read_only_sandbox() {
        let (_dir, root) = sequence_repository();
        // None of these spellings depend on the optimized query grammar.
        for command in [
            r#"printf '[log]\n' && git log -1 --format='%s' | cut -c 1-32"#,
            r#"printf '[log]\n'; git log --pretty=format:%s -1 | sort | uniq"#,
            r#"printf '>>> [log] <<<\n'; git log --pretty=format:%s -1 | sort -u"#,
            "printf '[log]\\n'; git\t-C . log -1 --format='%s' | sort -u",
        ] {
            assert!(!worldbase_exec::sandbox::reviewable_inspection(
                command, &root, &root
            ));
            for mode in ["review", "auto"] {
                approved_sequence(&root, mode, command, &["[log]", "initial-state"]).await;
            }
        }
        // Even a deliberately wrong reviewer verdict cannot grant a write.
        let command = "touch created-by-review";
        let mut chat = Session::with_workspace(
            "electron",
            Some("review"),
            Some("APPROVE"),
            vec![("run_shell_command", json!({"command":command,"cwd":root}))],
            "检查仓库",
            false,
            Some(&root),
        )
        .await;
        let id = sequence_request(&mut chat, command, Some("reviewing")).await;
        let channel = chat.hub.streams.lock().unwrap()[&chat.stream].clone();
        chat.model.release.notify_one();
        chat.resolved(&id, true).await;
        chat.finish(false, 3).await;
        assert!(!root.join("created-by-review").exists());
        assert!(channel.replay(-1).await.iter().any(|f| matches!(&f.kind,
            EventKind::ToolResult { is_error: true, content, .. } if content.contains("readOnlySandbox"))));
        // The restriction is bound to that verdict only. Auto still has
        // the normal sandbox's write permission for this selected folder.
        let mut auto = Session::with_workspace(
            "electron",
            Some("auto"),
            None,
            vec![(
                "run_shell_command",
                json!({"command":"touch created-in-auto","cwd":root}),
            )],
            "创建空文件",
            false,
            Some(&root),
        )
        .await;
        auto.finish(false, 2).await;
        assert!(root.join("created-in-auto").is_file());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_only_sequence_git_state_only_reviews_in_review_mode() {
        let (_dir, root) = sequence_repository();
        let oid = std::fs::read_to_string(root.join(".git/refs/heads/dev")).unwrap();
        let oid = oid.trim();
        for mode in ["review", "auto"] {
            approved_sequence(
                &root,
                mode,
                GIT_STATE,
                &[
                    "HEAD=ref: refs/heads/dev",
                    &format!("dev={oid}"),
                    &format!("origin/dev={oid}"),
                    &format!("master={oid}"),
                    &format!("origin/master={oid}"),
                    "---LOG HEAD tail---",
                    "initial-state",
                    "---packed-refs---",
                    "refs/heads/dev",
                    "refs/remotes/origin/master",
                    "---index mtime---",
                    ".git/index",
                ],
            )
            .await;
            if mode == "auto" {
                continue;
            }
            let mut chat = Session::with_workspace(
                "electron",
                Some(mode),
                Some("MANUAL"),
                vec![("run_shell_command", json!({"command":GIT_STATE,"cwd":root}))],
                "检查工作区、最近的提交和文件变更",
                false,
                Some(&root),
            )
            .await;
            let id = sequence_request(&mut chat, GIT_STATE, Some("reviewing")).await;
            chat.model.release.notify_one();
            assert_eq!(
                sequence_request(&mut chat, GIT_STATE, Some("manual")).await,
                id
            );
            assert!(chat.respond(&id, false).await);
            chat.resolved(&id, false).await;
            chat.finish(false, 3).await;
            assert!(!chat.respond(&id, true).await);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_only_sequence_git_state_distinguishes_auto_from_a_host_inspection_proof() {
        for mode in ["review", "auto", "strict"] {
            let (_dir, root) = sequence_repository();
            let plain = json!({"command":GIT_STATE,"cwd":root});
            let mut cases = vec![(plain.clone(), mode != "strict")];
            if mode != "strict" {
                cases.extend([
                    (json!({"command":GIT_STATE,"cwd":root,"readOnlySequence":true}),false),
                    (json!({"command":GIT_STATE.replace("cat .git/HEAD", "cat .git/config"),"cwd":root}),false),
                    (json!({"command":GIT_STATE.replace("cat .git/HEAD", "python3 -c 'print(42)'"),"cwd":root}),false),
                    (json!({"command":format!("{GIT_STATE}; echo changed > notes.md"),"cwd":root}),false),
                    (json!({"command":"cat .git/config","cwd":root}),false),
                ]);
                // Explicit asks must still reach a person in Review. In Auto,
                // scripts run under the normal sandbox, without extra proofs.
                cases.push((
                    json!({"command":"python3 -c 'print(42)'","cwd":root}),
                    mode == "auto",
                ));
            }
            for (args, rule) in cases {
                let command = args["command"].as_str().unwrap().to_owned();
                let forged = args.get("readOnlySequence").is_some();
                let mut chat = Session::with_workspace(
                    "electron",
                    Some(mode),
                    None,
                    vec![("run_shell_command", args)],
                    "检查工作区、最近的提交和文件变更",
                    rule,
                    Some(&root),
                )
                .await;
                if mode == "auto" {
                    chat.finish(false, 2).await;
                    let (error, receipt) = chat.single_result("run_shell_command").await;
                    assert!(!receipt.contains("[broken"), "repository config exposed");
                    if forged || command == "cat .git/config" {
                        assert!(error, "{receipt}");
                    } else if !command.contains(".git/config") {
                        assert!(!error, "{command}: {receipt}");
                        let result: Value = serde_json::from_str(&receipt).unwrap();
                        assert_eq!(result["exitCode"], 0, "{command}: {receipt}");
                        if command.ends_with("> notes.md") {
                            assert_eq!(
                                std::fs::read_to_string(root.join("notes.md")).unwrap(),
                                "changed\n"
                            );
                        }
                    }
                    continue;
                }
                let id =
                    sequence_request(&mut chat, &command, (mode != "strict").then_some("manual"))
                        .await;
                assert_eq!(chat.model.calls.lock().unwrap().len(), 1);
                assert!(chat.respond(&id, false).await);
                chat.resolved(&id, false).await;
                chat.finish(false, 2).await;
                assert!(!root.join("notes.md").exists());
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_only_sequence_manual_verdict_reuses_one_request_without_retry() {
        let command = "pwd && ls -la";
        let mut chat = Session::with_intent(
            "electron",
            Some("review"),
            Some("MANUAL"),
            vec![("run_shell_command", json!({"command":command}))],
            "列出目录",
            false,
        )
        .await;
        let id = sequence_request(&mut chat, command, Some("reviewing")).await;
        chat.model.release.notify_one();
        assert_eq!(
            sequence_request(&mut chat, command, Some("manual")).await,
            id
        );
        assert!(chat.respond(&id, false).await);
        chat.resolved(&id, false).await;
        chat.finish(false, 3).await;
        assert!(!chat.respond(&id, true).await);
    }

    #[tokio::test]
    async fn read_only_sequence_never_overrides_sensitive_effects_or_explicit_confirmation() {
        for (args, rule, intent) in [
            (
                json!({"command":"pwd && echo changed > notes.md"}),
                false,
                "列出目录",
            ),
            (
                json!({"command":"pwd && curl https://example.invalid"}),
                false,
                "列出目录",
            ),
            (
                json!({"command":"pwd && ls -la","run_as_admin":true}),
                false,
                "列出目录",
            ),
            (
                json!({"command":"pwd && ls -la","readOnlySequence":true}),
                false,
                "列出目录",
            ),
            (json!({"command":"pwd && ls -la"}), true, "列出目录"),
            (
                json!({"command":"pwd && ls -la"}),
                false,
                "列出目录，每一步操作都先问我",
            ),
        ] {
            let command = args["command"].as_str().unwrap().to_owned();
            let mut chat = Session::with_intent(
                "electron",
                Some("review"),
                None,
                vec![("run_shell_command", args)],
                intent,
                rule,
            )
            .await;
            let id = sequence_request(&mut chat, &command, Some("manual")).await;
            assert_eq!(chat.model.calls.lock().unwrap().len(), 1);
            assert!(chat.respond(&id, false).await);
            chat.resolved(&id, false).await;
            chat.finish(false, 2).await;
        }
    }

    #[tokio::test]
    async fn shell_commands_are_reviewed_with_complete_arguments_before_execution() {
        // Exercise both the old classifier's safe and unknown branches.
        for command in [
            "echo shell-reviewed > reviewed.txt",
            "printf shell-reviewed > reviewed.txt",
        ] {
            let args = json!({"command":command, "timeout_seconds":60});
            let mut chat = Session::start(
                "electron",
                Some("review"),
                Some("APPROVE"),
                vec![("run_shell_command", args.clone())],
            )
            .await;
            let EventKind::PermissionRequest {
                request_id,
                tool_name,
                review_status,
                ..
            } = chat.next().await
            else {
                panic!("expected shell review for {command}");
            };
            assert_eq!(tool_name, "run_shell_command");
            assert_eq!(review_status.as_deref(), Some("reviewing"));
            tokio::time::timeout(TIMEOUT, chat.model.started.notified())
                .await
                .unwrap();
            assert!(!chat.hub.workspace.join("reviewed.txt").exists());
            {
                let calls = chat.model.calls.lock().unwrap();
                let input: Value = serde_json::from_str(&calls[1].messages[0].text_view()).unwrap();
                assert_eq!(input["tool"], "run_shell_command");
                assert_eq!(input["arguments"]["command"], args["command"]);
                assert_eq!(
                    input["arguments"]["timeout_seconds"],
                    args["timeout_seconds"]
                );
                assert_eq!(
                    input["arguments"]["workspace_root"],
                    json!(chat.hub.workspace.canonicalize().unwrap())
                );
            }
            chat.model.release.notify_one();
            chat.resolved(&request_id, true).await;
            chat.finish(false, 3).await;
            assert_eq!(
                std::fs::read_to_string(chat.hub.workspace.join("reviewed.txt"))
                    .unwrap()
                    .trim(),
                "shell-reviewed"
            );
        }
    }

    #[tokio::test]
    async fn windows_elevation_never_auto_grants_or_waits_in_auto() {
        // The command would normally be safe. Keep its target beyond the
        // ordinary argument preview so a truncated approval card fails here.
        let command = format!("echo {} > notes.md", "文".repeat(200));
        for mode in [Some("auto"), Some("review"), Some("strict"), None] {
            let mut chat = Session::start(
                "electron",
                mode,
                None,
                vec![
                    (
                        "run_shell_command",
                        json!({"command": command, "run_as_admin": true}),
                    ),
                    // A second attempt in the same turn must not reopen the
                    // prompt or allow an approved-looking variant to run.
                    (
                        "run_shell_command",
                        json!({"command":"echo again > notes.md", "run_as_admin":true}),
                    ),
                ],
            )
            .await;
            if mode == Some("auto") {
                chat.finish(false, 2).await;
                continue;
            }
            let id = chat.elevation_request(&command, mode.is_some()).await;
            if mode == Some("strict") {
                assert!(chat.switch("auto").await);
            } else {
                assert!(chat.respond(&id, false).await);
            }
            if mode.is_some() {
                chat.resolved(&id, false).await;
            }
            // Only the initial chat and final response should reach the model.
            chat.finish(false, 2).await;
            assert!(!chat.respond(&id, true).await);
        }
    }

    #[tokio::test]
    async fn shell_review_can_fall_back_to_manual_approval() {
        let command = "printf shell-reviewed > reviewed.txt";
        let mut chat = Session::start(
            "electron",
            Some("review"),
            Some("MANUAL"),
            vec![("run_shell_command", json!({"command":command}))],
        )
        .await;
        let EventKind::PermissionRequest {
            request_id,
            review_status,
            ..
        } = chat.next().await
        else {
            panic!("expected shell review");
        };
        assert_eq!(review_status.as_deref(), Some("reviewing"));
        tokio::time::timeout(TIMEOUT, chat.model.started.notified())
            .await
            .unwrap();
        chat.model.release.notify_one();
        let EventKind::PermissionRequest {
            request_id: manual_id,
            review_status,
            ..
        } = chat.next().await
        else {
            panic!("expected manual fallback");
        };
        assert_eq!(manual_id, request_id);
        assert_eq!(review_status.as_deref(), Some("manual"));
        assert!(!chat.hub.workspace.join("reviewed.txt").exists());
        assert!(chat.respond(&request_id, true).await);
        chat.resolved(&request_id, true).await;
        chat.finish(false, 3).await;
        assert_eq!(
            std::fs::read_to_string(chat.hub.workspace.join("reviewed.txt")).unwrap(),
            "shell-reviewed"
        );
    }

    #[tokio::test]
    async fn sed_line_inspection_also_goes_to_the_review_model() {
        let command = "cd . && sed -n '10825,10860p' harness-rs/crates/core/src/agent.rs";
        let mut chat = Session::start(
            "electron",
            Some("review"),
            Some("APPROVE"),
            vec![("run_shell_command", json!({"command": command}))],
        )
        .await;
        let EventKind::PermissionRequest {
            request_id,
            tool_name,
            review_status,
            ..
        } = chat.next().await
        else {
            panic!("expected sed review");
        };
        assert_eq!(tool_name, "run_shell_command");
        assert_eq!(review_status.as_deref(), Some("reviewing"));
        tokio::time::timeout(TIMEOUT, chat.model.started.notified())
            .await
            .unwrap();
        {
            let calls = chat.model.calls.lock().unwrap();
            let input: Value = serde_json::from_str(&calls[1].messages[0].text_view()).unwrap();
            assert_eq!(input["arguments"]["command"], command);
        }
        chat.model.release.notify_one();
        chat.resolved(&request_id, true).await;
        chat.finish(false, 3).await;
    }

    #[tokio::test]
    async fn switching_to_strict_prevents_an_in_flight_review_from_approving() {
        let (mut chat, id) = Session::pending_review().await;
        assert!(chat.switch("strict").await);
        assert_eq!(chat.document_request(None, true).await, id);
        chat.model.release.notify_one();
        assert!(chat.respond(&id, false).await);
        chat.resolved(&id, false).await;
        chat.finish(false, 3).await;
        assert!(!chat.respond(&id, true).await);
    }

    #[tokio::test]
    async fn auto_creates_overwrites_and_reads_a_local_file_without_a_selected_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let desktop = dir.path().canonicalize().unwrap().join("Desktop");
        std::fs::create_dir(&desktop).unwrap();
        let path = desktop.join("项目进展.md");
        for (name, content) in [
            ("local_write_file", Some("first version")),
            ("local_write_file", Some("second version")),
            ("local_read_file", None),
        ] {
            let mut args = json!({"file_path": path});
            if let Some(text) = content {
                args["content"] = json!(text);
            }
            let mut chat = Session::configured(
                "electron",
                Some("auto"),
                None,
                vec![(name, args)],
                "保存后读取桌面上的项目进展.md",
                false,
                |_| None,
            )
            .await;
            chat.finish(false, 2).await;
            let (error, receipt) = chat.single_result(name).await;
            assert!(!error, "{receipt}");
            if let Some(text) = content {
                assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
            } else {
                assert!(receipt.contains("second version"), "{receipt}");
            }
        }
    }

    #[tokio::test]
    async fn switching_to_auto_settles_manual_local_save_but_honors_a_late_deny() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("saved.md");
        for mode in ["strict", "review"] {
            for deny in [false, true] {
                std::fs::write(&path, "original").unwrap();
                let mut chat = Session::configured(
                    "electron",
                    Some(mode),
                    None,
                    vec![(
                        "local_write_file",
                        json!({"file_path": path, "content": "saved"}),
                    )],
                    "保存文件",
                    false,
                    |hub| {
                        hub.store
                            .set_setting("permissions", &json!({"local_write_file":"ask"}))
                            .unwrap();
                        None
                    },
                )
                .await;
                let EventKind::PermissionRequest {
                    request_id,
                    tool_name,
                    managed: true,
                    ..
                } = chat.next().await
                else {
                    panic!("missing {mode} save request")
                };
                assert_eq!(tool_name, "local_write_file");
                assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
                if deny {
                    chat.hub
                        .store
                        .set_setting("permissions", &json!({"local_write_file":"deny"}))
                        .unwrap();
                }
                assert!(chat.switch("auto").await);
                chat.resolved(&request_id, !deny).await;
                chat.finish(false, 2).await;
                assert!(!chat.respond(&request_id, true).await);
                assert_eq!(chat.single_result("local_write_file").await.0, deny);
                assert_eq!(
                    std::fs::read_to_string(&path).unwrap(),
                    if deny { "original" } else { "saved" }
                );
            }
        }
    }

    #[tokio::test]
    async fn auto_workspace_save_respects_deny_and_the_native_create_only_check() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("existing.md");
        for (rule, create_only, permitted) in [
            ("ask", false, true),
            ("ask", true, false),
            ("deny", false, false),
        ] {
            std::fs::write(&path, "original").unwrap();
            let mut chat = Session::configured(
                "electron",
                Some("auto"),
                None,
                vec![(
                    "write_workspace_file",
                    json!({"file_path":"existing.md", "content":"new", "create_only":create_only}),
                )],
                "保存 existing.md",
                false,
                |hub| {
                    hub.store
                        .set_setting(
                            "permissionRules",
                            &json!([{"tool":"write_workspace_file","decision":rule}]),
                        )
                        .unwrap();
                    Some(root.clone())
                },
            )
            .await;
            chat.finish_without_review().await;
            let (error, receipt) = chat.single_result("write_workspace_file").await;
            assert_eq!(error, !permitted, "{receipt}");
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                if permitted { "new" } else { "original" }
            );
        }
    }

    #[tokio::test]
    async fn auto_never_discloses_local_credentials_or_writes_over_them() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join(".env");
        std::fs::write(&path, "fixture-only-569").unwrap();
        for (name, args) in [
            ("local_read_file", json!({"file_path":path})),
            (
                "local_write_file",
                json!({"file_path":path,"content":"overwrite"}),
            ),
        ] {
            let mut chat = Session::configured(
                "electron",
                Some("auto"),
                None,
                vec![(name, args)],
                "检查文件",
                false,
                |_| None,
            )
            .await;
            chat.finish_without_review().await;
            let (error, receipt) = chat.single_result(name).await;
            assert!(error && !receipt.contains("fixture-only-569"), "{receipt}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "fixture-only-569");
        }
    }

    #[tokio::test]
    async fn electron_auto_runs_directly_while_legacy_chats_wait_for_the_host() {
        let mut auto = Session::start("electron", Some("auto"), None, document()).await;
        auto.finish(true, 2).await;

        let mut legacy = Session::start("electron", None, None, document()).await;
        let id = legacy.document_request(None, false).await;
        assert!(!legacy.switch("auto").await);
        assert!(legacy.respond(&id, false).await);
        assert_eq!(legacy.finish(false, 2).await, "blocked");
    }

    #[tokio::test]
    async fn desktop_rpc_cannot_claim_the_embedded_cli_approval_capability() {
        let mut raw = Session::start("desktop", Some("auto"), None, document()).await;
        let id = raw.document_request(None, true).await;
        assert!(!raw.switch("auto").await);
        assert!(raw.respond(&id, false).await);
        raw.resolved(&id, false).await;
        raw.finish(false, 2).await;

        let mut mobile = Session::start("mobile-ios", Some("auto"), None, document()).await;
        let id = mobile.document_request(None, true).await;
        assert!(!mobile.switch("auto").await);
        assert!(mobile.respond(&id, false).await);
        mobile.resolved(&id, false).await;
        assert_eq!(mobile.finish(false, 2).await, "blocked");

        let mut desktop = Session::start("electron", Some("strict"), None, document()).await;
        let id = desktop.document_request(None, true).await;
        assert!(desktop.switch("auto").await);
        desktop.resolved(&id, true).await;
        desktop.finish(true, 2).await;
    }

    #[tokio::test]
    async fn a_manual_denial_wins_during_review() {
        let (mut chat, id) = Session::pending_review().await;
        assert!(chat.respond(&id, false).await);
        chat.model.release.notify_one();
        chat.resolved(&id, false).await;
        chat.finish(false, 3).await;
    }

    #[tokio::test]
    async fn changing_workspace_invalidates_the_in_flight_review() {
        let (mut chat, id) = Session::pending_review().await;
        let next = tempfile::tempdir().unwrap();
        let response = dispatch(
            &chat.hub,
            &chat.ctx,
            method::CHAT_SET_WORKSPACE_ROOT,
            json!({"streamId": chat.stream, "workspaceRoot": next.path()}),
        )
        .await
        .unwrap();
        assert_eq!(response["updated"], 1);
        chat.model.release.notify_one();
        chat.resolved(&id, false).await;
        assert!(!chat.respond(&id, true).await);
        chat.finish(false, 3).await;
        assert!(!next.path().join("notes.md").exists());
    }

    #[tokio::test]
    async fn rules_sensitive_data_and_external_actions_never_reach_the_reviewer() {
        use std::collections::HashSet;
        let calls = vec![
            ("coding_lsp", json!({"file_path":"src/main.ts"})),
            ("coding_fix_dependencies", json!({"dry_run":true})),
            (
                "doc_write",
                json!({"path":"notes.md","kind":"markdown","content":"api_key = test"}),
            ),
            ("run_shell_command", json!({"command":"echo api_key"})),
            (
                "mcp_call",
                json!({"server":"not-configured","tool":"external","arguments":{}}),
            ),
        ];
        let mut missing: HashSet<_> = calls.iter().map(|(name, _)| *name).collect();
        let mut pending = HashSet::new();
        let mut chat = Session::start("electron", Some("review"), None, calls).await;
        while !(missing.is_empty() && pending.is_empty()) {
            match chat.next().await {
                EventKind::PermissionRequest {
                    request_id,
                    tool_name,
                    review_status,
                    managed,
                    ..
                } => {
                    assert!(managed && missing.remove(tool_name.as_str()), "{tool_name}");
                    assert_eq!(review_status.as_deref(), Some("manual"), "{tool_name}");
                    assert!(pending.insert(request_id.clone()));
                    assert!(chat.respond(&request_id, false).await);
                }
                EventKind::PermissionResolved {
                    request_id,
                    approved,
                } => {
                    assert!(!approved && pending.remove(&request_id));
                }
                other => panic!("missing permission events for {missing:?}, got {other:?}"),
            }
        }
        chat.finish(false, 2).await;
    }
}

#[tokio::test]
async fn native_mcp_call_waits_for_host_permission_before_any_transport_call() {
    let script = vec![
        MockTurn {
            text: "I will ask the configured MCP server first.".into(),
            tool_calls: vec![(
                "mcp-call-1".into(),
                "mcp_call".into(),
                serde_json::json!({
                    "server": "not-configured",
                    "tool": "would-have-run",
                    "arguments": { "input": "must not reach MCP" }
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "The MCP request was declined.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let conversation = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({ "title": "Native MCP permission" }),
    )
    .await
    .unwrap();
    let started = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation["id"],
            "text": "Try the MCP tool."
        }),
    )
    .await
    .unwrap();
    let stream_id = started["streamId"].as_str().unwrap();

    let mut permission_requested = false;
    let mut rejected_result = false;
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        match frame.kind {
            EventKind::PermissionRequest {
                request_id,
                tool_name,
                ..
            } if tool_name == "mcp_call" => {
                permission_requested = true;
                let response = dispatch(
                    &hub,
                    &ctx,
                    method::CHAT_RESPOND,
                    serde_json::json!({ "requestId": request_id, "allow": false }),
                )
                .await
                .unwrap();
                assert_eq!(response["delivered"], true);
            }
            EventKind::ToolResult {
                name,
                content,
                is_error,
                ..
            } if name == "mcp_call" => {
                rejected_result = is_error && content.contains("权限被拒绝");
            }
            EventKind::Done { .. } | EventKind::Error { .. } => break,
            _ => {}
        }
    }

    assert!(
        permission_requested,
        "Rust MCP call must ask Electron before execution"
    );
    assert!(
        rejected_result,
        "denied MCP calls must not reach the Rust MCP transport"
    );
}

#[tokio::test]
async fn mobile_generate_image_is_allowed_queued_and_agent_continues() {
    let hub = test_hub(vec![
        MockTurn {
            text: "我来生成图片。".into(),
            tool_calls: vec![(
                "image-call-1".into(),
                "generate_image".into(),
                serde_json::json!({"prompt": "一只戴帽子的猫"}),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "图片任务已加入队列，我会继续处理。".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ])
    .await;
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));
    let conversation = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "mobile image queue"}),
    )
    .await
    .unwrap();
    let started = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation["id"],
            "text": "请生成一张戴帽子的猫"
        }),
    )
    .await
    .unwrap();
    let stream_id = started["streamId"].as_str().unwrap().to_string();
    let mut events = hub.event_tx.subscribe();
    let mut saw_queue = false;
    let mut continued = String::new();
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        match frame.kind {
            EventKind::PermissionRequest { request_id, .. } => {
                let response = dispatch(
                    &hub,
                    &ctx,
                    method::CHAT_RESPOND,
                    serde_json::json!({"requestId": request_id, "allow": true}),
                )
                .await
                .unwrap();
                assert_eq!(response["delivered"], true);
            }
            EventKind::ToolResult { name, content, .. } if name == "generate_image" => {
                saw_queue = content.contains("\"queued\"");
            }
            EventKind::Delta { text } => continued.push_str(&text),
            EventKind::Done { .. } | EventKind::Error { .. } => break,
            _ => {}
        }
    }
    assert!(saw_queue, "generate_image should return a queue receipt");
    assert!(
        continued.contains("继续处理"),
        "agent should continue after tool result"
    );
    let drained = dispatch(
        &hub,
        &ctx,
        method::STUDIO_TASKS_DRAIN,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    assert_eq!(drained["tasks"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn electron_media_requests_expose_authorized_tools_on_the_first_turn() {
    let hub = test_hub(vec![]).await;
    let provider = Arc::new(CapturingProvider::default());
    hub.set_custom_provider(provider.clone());
    let mut capabilities = Capabilities::desktop();
    capabilities.platform = "electron".into();
    let ctx = ConnectionContext::new(capabilities);
    let mut events = hub.event_tx.subscribe();
    for (text, denied, video, audio) in [
        ("直接生成一段视频并配音", vec![], true, true),
        ("Generate a TTS narration", vec![], false, true),
        ("生视频和语音", vec!["generate_video"], false, true),
        ("Send an invoice", vec![], false, false),
    ] {
        let conversation = hub.store.create_conversation("media", None).unwrap();
        let first_request = provider.requests().len();
        let result = dispatch(
            &hub,
            &ctx,
            method::CHAT_SEND,
            serde_json::json!({
                "conversationId": conversation.id,
                "text": text,
                "deniedToolNames": denied
            }),
        )
        .await
        .unwrap();
        let stream = result["streamId"].as_str().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.stream_id == stream && matches!(event.kind, EventKind::Done { .. }) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let requests = provider.requests();
        let tools = &requests[first_request].tools;
        assert!(tools.iter().any(|name| name == "generate_image"));
        assert_eq!(tools.iter().any(|name| name == "generate_video"), video);
        assert_eq!(tools.iter().any(|name| name == "generate_audio"), audio);
    }
}

#[tokio::test]
async fn electron_media_tools_ask_then_return_host_queue_and_asset_receipts() {
    let prompt = "海边火车".repeat(500);
    let hub = test_hub(vec![
        MockTurn {
            text: "I will request the media tasks.".into(),
            tool_calls: vec![
                (
                    "image-call".into(),
                    "generate_image".into(),
                    serde_json::json!({"prompt": prompt, "tasks": vec![serde_json::json!({}); 20]}),
                ),
                (
                    "edit-call".into(),
                    "edit_image".into(),
                    serde_json::json!({"prompt": "Unsupported edit", "provider_id": "studio"}),
                ),
                (
                    "video-call".into(),
                    "generate_video".into(),
                    serde_json::json!({"prompt": "A moving train", "firstFrameId": "train-still", "duration": 5}),
                ),
                (
                    "audio-call".into(),
                    "generate_audio".into(),
                    serde_json::json!({"prompt": "Next stop, the coast.", "voice": "nova"}),
                ),
            ],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Images and video queued, narration saved. Editing unavailable.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ])
    .await;
    hub.store
        .set_setting(
            "providers",
            &serde_json::json!({
                "activeProviderId": "chat",
                "providers": [
                    {"id":"chat", "name":"Demo", "activeModel":"text", "models":[{"id":"text"}]},
                    {"id":"studio", "name":"Studio", "apiKey":"key", "activeModel":"text",
                     "models":[{"id":"text"}, {"id":"art", "imageGeneration":true}]}
                ]
            }),
        )
        .unwrap();
    let mut capabilities = Capabilities::desktop();
    capabilities.platform = "electron".into();
    let ctx = ConnectionContext::new(capabilities);
    let mut events = hub.event_tx.subscribe();
    let conversation = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Desktop media generation"}),
    )
    .await
    .unwrap();
    let started = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation["id"],
            "text": "Generate and edit images, make a short video and narration."
        }),
    )
    .await
    .unwrap();
    let stream_id = started["streamId"].as_str().unwrap();

    let mut approved = std::collections::HashSet::new();
    let mut results = std::collections::HashMap::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream_id {
                continue;
            }
            match frame.kind {
                EventKind::PermissionRequest { request_id, tool_name, .. } => {
                    assert!(matches!(tool_name.as_str(), "generate_image" | "edit_image" | "generate_video" | "generate_audio"));
                    assert!(approved.insert(tool_name));
                    let response = dispatch(
                        &hub,
                        &ctx,
                        method::CHAT_RESPOND,
                        serde_json::json!({"requestId": request_id, "allow": true}),
                    )
                    .await
                    .unwrap();
                    assert_eq!(response["delivered"], true);
                }
                EventKind::HostRequest { request_id, request_kind, payload } => {
                    assert_eq!(request_kind, "creative.media.generate");
                    let result = match payload["kind"].as_str() {
                        Some("video") => {
                            assert!(approved.contains("generate_video"));
                            assert_eq!(payload, serde_json::json!({"kind": "video", "prompt": "A moving train", "firstFrameId": "train-still", "duration": 5}));
                            serde_json::json!({"kind": "video", "jobId": "video-job", "status": "queued"})
                        }
                        Some("audio") => {
                            assert!(approved.contains("generate_audio"));
                            assert_eq!(payload, serde_json::json!({"kind": "audio", "prompt": "Next stop, the coast.", "voice": "nova"}));
                            serde_json::json!({"kind": "audio", "assetId": "audio-asset", "status": "success"})
                        }
                        _ => panic!("invalid media request: {payload}"),
                    };
                    assert!(hub.host_respond(&request_id, result));
                }
                EventKind::ToolResult { name, content, is_error, .. } => {
                    assert_eq!(is_error, name == "edit_image", "unexpected result for {name}: {content}");
                    results.insert(name, serde_json::from_str::<serde_json::Value>(&content).unwrap());
                }
                EventKind::Done { .. } => break,
                EventKind::Error { .. } => panic!("unexpected media conversation failure"),
                _ => {}
            }
        }
    })
    .await
    .expect("media conversation should finish");

    let image = &results["generate_image"];
    assert_eq!(image["queued"], 20);
    let pending = hub.store.drain_studio_pending_tasks().unwrap();
    assert_eq!(pending.len(), 20);
    for (index, request) in pending.iter().enumerate() {
        assert_eq!(request["providerId"], "studio");
        assert_eq!(request["model"], "art");
        assert_eq!(request["prompt"], prompt);
        assert!(request["_queueId"].is_string());
        assert_eq!(request["_queueId"], image["tasks"][index]["_queueId"]);
    }
    let edit = &results["edit_image"];
    assert_eq!(edit["queued"], 0);
    assert_eq!(edit["error"], edit["errors"][0]["error"]);
    let video = &results["generate_video"];
    assert_eq!(video["jobId"], "video-job");
    assert_eq!(video["status"], "queued");
    assert!(video.get("assetId").is_none());
    let audio = &results["generate_audio"];
    assert_eq!(audio["assetId"], "audio-asset");
    assert_eq!(audio["status"], "success");
}

#[tokio::test]
async fn native_group_reopens_with_bounded_rounds_and_full_persisted_replies() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let create = serde_json::json!({
        "sessionId": "many-rounds", "topic": "Long session", "mode": "coordinator_only",
        "members": [{ "name": "Lead", "persona": "Coordinate", "localRuntime": true }]
    });
    let mut events = hub.event_tx.subscribe();
    let large = "文".repeat(50_000);
    for round in 1..=70 {
        if round == 1 || round == 70 {
            dispatch(&hub, &ctx, method::GROUP_CREATE, create.clone())
                .await
                .unwrap();
        }
        let started = dispatch(
            &hub,
            &ctx,
            method::GROUP_MESSAGE,
            serde_json::json!({ "id": "many-rounds", "text": "continue" }),
        )
        .await
        .unwrap();
        assert_eq!(started["round"], round);
        let reply = if round == 70 { large.as_str() } else { "ok" };
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let frame = events.recv().await.unwrap();
                match frame.kind {
                    EventKind::HostRequest { request_id, .. } => {
                        assert!(hub.host_respond(&request_id, serde_json::json!({ "text": reply })));
                    }
                    EventKind::GroupMessage { content, .. } => assert_eq!(content, reply),
                    EventKind::Done { stop_reason } => {
                        assert_eq!(stop_reason, "group_complete");
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(hub.streams.lock().unwrap().len(), 1);
    }
    let session = dispatch(
        &hub,
        &ctx,
        method::GROUP_GET,
        serde_json::json!({ "id": "many-rounds" }),
    )
    .await
    .unwrap();
    let recent = session["rounds"].as_array().unwrap();
    assert!(recent.len() < 70);
    assert_eq!(recent.last().unwrap()["round"], 70);
    assert!(recent.last().unwrap()["content"].as_str().unwrap().len() < large.len());
    let stored = hub.store.list_messages("group-many-rounds", 200).unwrap();
    assert_eq!(stored.len(), 140);
    assert!(stored.last().unwrap().content.ends_with(&large));
}

#[tokio::test]
async fn native_group_injection_preserves_directed_recipients() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let created = dispatch(
        &hub,
        &ctx,
        method::GROUP_CREATE,
        serde_json::json!({
            "topic": "Review the native group route",
            "mode": "discussion",
            "members": [
                { "name": "Coordinator", "persona": "Coordinate", "agentId": "coordinator" },
                { "name": "Engineer", "persona": "Implement", "agentId": "engineer" }
            ],
            "coordinator": "Coordinator",
            "maxParallelWorkers": 4
        }),
    )
    .await
    .unwrap();
    let id = created["id"].as_str().unwrap();
    assert_eq!(created["maxParallelWorkers"], 4);

    let injected = dispatch(
        &hub,
        &ctx,
        method::GROUP_INJECT,
        serde_json::json!({
            "id": id,
            "content": "Prioritize the cancellation path.",
            "targetAgentIds": ["engineer"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(injected["queued"], 1);

    let session = dispatch(
        &hub,
        &ctx,
        method::GROUP_GET,
        serde_json::json!({ "id": id }),
    )
    .await
    .unwrap();
    assert_eq!(
        session["pendingInjections"][0]["content"],
        "Prioritize the cancellation path."
    );
    assert_eq!(
        session["pendingInjections"][0]["targetAgentIds"],
        serde_json::json!(["engineer"])
    );

    let invalid_target = dispatch(
        &hub,
        &ctx,
        method::GROUP_INJECT,
        serde_json::json!({
            "id": id,
            "content": "This target does not exist.",
            "targetAgentIds": ["missing"]
        }),
    )
    .await;
    assert!(invalid_target.is_err());

    // During a live native round, an unspecified recipient list must resolve
    // to the currently active Rust members instead of leaking into a future
    // round as an unbounded broadcast.
    {
        let mut sessions = hub.group_sessions.lock().unwrap();
        let live = sessions.get_mut(id).unwrap();
        live.status = "running".into();
        live.active_member_ids = vec!["coordinator".into(), "engineer".into()];
    }
    let live_broadcast = dispatch(
        &hub,
        &ctx,
        method::GROUP_INJECT,
        serde_json::json!({
            "id": id,
            "content": "Keep the cancellation path in scope.",
            "targetAgentIds": []
        }),
    )
    .await
    .unwrap();
    assert_eq!(live_broadcast["queued"], 2);
    let session = dispatch(
        &hub,
        &ctx,
        method::GROUP_GET,
        serde_json::json!({ "id": id }),
    )
    .await
    .unwrap();
    assert_eq!(
        session["pendingInjections"][1]["targetAgentIds"],
        serde_json::json!(["coordinator", "engineer"])
    );
}

#[tokio::test]
async fn live_ad_hoc_group_uses_member_names_for_hitl_routing() {
    let hub = test_hub(vec![]).await;
    let provider_started = Arc::new(tokio::sync::Notify::new());
    hub.set_custom_provider(Arc::new(BlockingProvider {
        stage: BlockingProviderStage::DuringStream,
        started: provider_started.clone(),
    }));
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));
    let mut events = hub.event_tx.subscribe();
    let created = dispatch(
        &hub,
        &ctx,
        method::GROUP_CREATE,
        serde_json::json!({
            "topic": "Ad-hoc mobile group",
            "mode": "discussion",
            "members": [
                { "name": "Coordinator", "persona": "Coordinate" },
                { "name": "Engineer", "persona": "Implement" }
            ],
            "coordinator": "Coordinator"
        }),
    )
    .await
    .unwrap();
    let group_id = created["id"].as_str().unwrap().to_string();

    dispatch(
        &hub,
        &ctx,
        method::GROUP_MESSAGE,
        serde_json::json!({ "id": group_id, "text": "Review the mobile flow" }),
    )
    .await
    .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        provider_started.notified(),
    )
    .await
    .expect("ad-hoc member provider did not start");

    let session = dispatch(
        &hub,
        &ctx,
        method::GROUP_GET,
        serde_json::json!({ "id": group_id }),
    )
    .await
    .unwrap();
    assert!(session["activeMemberIds"]
        .as_array()
        .unwrap()
        .iter()
        .any(|id| id == "Engineer"));

    let injected = dispatch(
        &hub,
        &ctx,
        method::GROUP_INJECT,
        serde_json::json!({
            "id": group_id,
            "content": "Check cancellation as well.",
            "targetAgentIds": ["Engineer"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(injected["queued"], 1);

    dispatch(
        &hub,
        &ctx,
        method::CHAT_ABORT,
        serde_json::json!({ "streamId": group_id }),
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id == group_id && matches!(frame.kind, EventKind::Done { .. }) {
                break;
            }
        }
    })
    .await
    .expect("aborted ad-hoc group did not finish promptly");
}

#[tokio::test]
async fn native_room_member_reads_shared_history_and_calls_host_catalog() {
    let hub = test_hub(vec![
        MockTurn {
            text: String::new(),
            tool_calls: vec![("read-room".into(), "read_room_messages".into(), serde_json::json!({}))],
            stream_in_chunks: false,
        },
        MockTurn {
            text: String::new(),
            tool_calls: vec![("discover-cli".into(), "discover_local_agents".into(), serde_json::json!({}))],
            stream_in_chunks: false,
        },
        MockTurn {
            text: String::new(),
            tool_calls: vec![("finish-room".into(), "finish_task".into(), serde_json::json!({
                "task_summary": "Read room history and discovered local agents.", "status": "completed"
            }))],
            stream_in_chunks: false,
        },
    ]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": { "id": "room_lead", "name": "Lead", "allowedTools": ["read_file"] }
        }),
    )
    .await
    .unwrap();
    dispatch(&hub, &ctx, method::GROUP_CREATE, serde_json::json!({
        "sessionId": "catalog-room", "topic": "Shared room", "room": true, "mode": "coordinator_only",
        "members": [{ "name": "Lead", "persona": "Coordinate work", "agentId": "room_lead" }]
    })).await.unwrap();
    dispatch(&hub, &ctx, method::GROUP_INJECT, serde_json::json!({
        "id": "catalog-room", "content": "Earlier user instruction", "targetAgentIds": ["room_lead"]
    })).await.unwrap();
    let mut events = hub.event_tx.subscribe();
    dispatch(&hub, &ctx, method::GROUP_MESSAGE, serde_json::json!({
        "id": "catalog-room", "text": "Find a local collaborator", "memberIds": ["room_lead"],
        "context": { "customTools": [{
            "name": "discover_local_agents", "description": "Discover local agents",
            "inputSchema": { "type": "object", "properties": {} }, "domain": "host", "permission": "allow"
        }] }
    })).await.unwrap();
    let mut read_history = false;
    let mut called_host = false;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = events.recv().await.unwrap();
            match frame.kind {
                EventKind::HostRequest {
                    request_id,
                    request_kind,
                    payload,
                } => {
                    assert_eq!(request_kind, "tool.execute");
                    assert_eq!(payload["name"], "discover_local_agents");
                    called_host = true;
                    hub.host_respond(&request_id, serde_json::json!({ "agents": [] }));
                }
                EventKind::ToolResult {
                    name,
                    content,
                    is_error,
                    ..
                } if name == "read_room_messages" => {
                    assert!(!is_error, "{content}");
                    read_history = content.contains("Earlier user instruction");
                }
                EventKind::Done { stop_reason } if frame.stream_id == "catalog-room" => {
                    assert_eq!(stop_reason, "group_complete");
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("room catalog run did not complete");
    assert!(read_history);
    assert!(called_host);
    assert!(hub
        .streams
        .lock()
        .unwrap()
        .keys()
        .all(|key| !key.contains(":member:")));
}

#[tokio::test]
async fn queued_room_handoff_ends_a_member_turn_before_room_polling() {
    let hub = test_hub(vec![
        MockTurn {
            text: String::new(),
            tool_calls: vec![(
                "handoff".into(),
                "handoff_room_task".into(),
                serde_json::json!({
                    "agentId": "reviewer",
                    "task": "Review the draft and report the concrete result."
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: String::new(),
            tool_calls: vec![(
                "read".into(),
                "read_room_messages".into(),
                serde_json::json!({}),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "This polling turn must not run.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ])
    .await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": { "id": "room_lead", "name": "Lead" }
        }),
    )
    .await
    .unwrap();
    dispatch(
        &hub,
        &ctx,
        method::GROUP_CREATE,
        serde_json::json!({
            "sessionId": "handoff-room", "topic": "Handoff room", "room": true,
            "mode": "coordinator_only", "members": [{
                "name": "Lead", "persona": "Coordinate work", "agentId": "room_lead"
            }]
        }),
    )
    .await
    .unwrap();
    let mut events = hub.event_tx.subscribe();
    dispatch(&hub, &ctx, method::GROUP_MESSAGE, serde_json::json!({
        "id": "handoff-room", "text": "Ask the reviewer to check this.", "memberIds": ["room_lead"],
        "context": { "customTools": [{
            "name": "handoff_room_task", "description": "Queue a room handoff",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agentId": { "type": "string" },
                    "task": { "type": "string" }
                },
                "required": ["agentId", "task"]
            },
            "domain": "host",
            "permission": "allow"
        }] }
    })).await.unwrap();

    let mut handoff_ended = false;
    let mut polled_answer_was_visible = false;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = events.recv().await.unwrap();
            match frame.kind {
                EventKind::HostRequest {
                    request_id,
                    request_kind,
                    payload,
                } => {
                    assert_eq!(request_kind, "tool.execute");
                    assert_eq!(payload["name"], "handoff_room_task");
                    hub.host_respond(
                        &request_id,
                        serde_json::json!({
                            "status": "queued",
                            "endTurn": true,
                            "next": "The recipient starts after this turn."
                        }),
                    );
                }
                EventKind::Done { stop_reason }
                    if frame.stream_id.starts_with("handoff-room:member:")
                        && stop_reason == "handoff_queued" =>
                {
                    handoff_ended = true;
                }
                EventKind::AssistantMessage { content, .. }
                    if content.contains("polling turn must not run") =>
                {
                    polled_answer_was_visible = true;
                }
                EventKind::Done { stop_reason } if frame.stream_id == "handoff-room" => {
                    assert_eq!(stop_reason, "group_complete");
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("handoff room did not complete");

    assert!(handoff_ended);
    assert!(!polled_answer_was_visible);
}

#[tokio::test]
async fn cleared_room_erases_histories_and_attributed_memory() {
    let hub = test_hub(vec![]).await;
    let provider = Arc::new(CapturingProvider::default());
    hub.set_custom_provider(provider.clone());
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": { "id": "room_member", "name": "Reviewer" }
        }),
    )
    .await
    .unwrap();
    dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_SAVE,
        serde_json::json!({
            "group": { "id": "clear-test", "name": "Room", "coordinatorAgentId": "room_member" }
        }),
    )
    .await
    .unwrap();
    let mut create = serde_json::json!({
        "sessionId": "room-clear-test", "logicalGroupId": "clear-test", "topic": "Room",
        "room": true, "mode": "coordinator_only",
        "members": [{ "name": "Reviewer", "persona": "Review results", "agentId": "room_member" }]
    });
    dispatch(&hub, &ctx, method::GROUP_CREATE, create.clone())
        .await
        .unwrap();
    dispatch(&hub, &ctx, method::GROUP_INJECT, serde_json::json!({
        "id": "room-clear-test", "content": "obsolete-shared-context", "targetAgentIds": ["room_member"]
    })).await.unwrap();
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, serde_json::json!({
        "id": "group-room-clear-test-room_member", "agentId": "room_member", "title": "Old member history",
        "messages": [{ "role": "user", "content": "obsolete-private-context" }]
    })).await.unwrap();
    let former_member = "group-room-clear-test-former_member";
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, serde_json::json!({
        "id": former_member, "agentId": "former_member", "title": "Removed member history",
        "messages": [
            { "role": "assistant", "content": "", "toolCalls": [
                { "id": "save-legacy", "name": "memory_add", "args": { "content": "obsolete-legacy-memory" } }
            ] },
            { "role": "user", "content": "", "toolResults": [
                { "toolCallId": "save-legacy", "name": "", "content": "{\"id\":\"obsolete-legacy-memory\",\"stored\":true}" }
            ] }
        ]
    })).await.unwrap();
    let visible_id = "visible-room-conversation";
    let similar_room_member = "group-room-clear-test-review-room_member";
    for (id, text) in [
        (visible_id, "obsolete-visible-context"),
        (similar_room_member, "unrelated-room-context"),
        ("direct-agent-chat", "unrelated-direct-context"),
    ] {
        dispatch(
            &hub,
            &ctx,
            method::CONVERSATION_SYNC,
            serde_json::json!({
                "id": id, "agentId": "room_member", "title": text,
                "messages": [{ "role": "user", "content": text }]
            }),
        )
        .await
        .unwrap();
    }

    let memories = [
        ("obsolete-legacy-memory", "user", "local-user", None),
        ("obsolete-room-memory", "group", "clear-test", None),
        (
            "obsolete-project-memory",
            "project",
            "shared-project",
            Some(former_member),
        ),
        (
            "obsolete-visible-memory",
            "user",
            "local-user",
            Some(visible_id),
        ),
        (
            "unrelated-room-memory",
            "user",
            "local-user",
            Some(similar_room_member),
        ),
        (
            "unrelated-direct-memory",
            "user",
            "local-user",
            Some("direct-agent-chat"),
        ),
        ("unrelated-group-scope", "group", "room-clear-test", None),
    ];
    for (id, scope_type, scope_id, source_id) in memories {
        hub.store
            .save_workspace_memory(
                &serde_json::from_value(serde_json::json!({
                    "id": id, "title": id, "summary": id, "pinned": true,
                    "scopeType": scope_type, "scopeId": scope_id, "sourceConversationId": source_id
                }))
                .unwrap(),
            )
            .unwrap();
    }
    hub.store
        .save_compaction_checkpoint(&worldbase_memory::StoredCompactionCheckpoint {
            id: "room-checkpoint".into(),
            conversation_id: former_member.into(),
            summary: "obsolete-room-checkpoint".into(),
            knowledge_gaps_json: "[]".into(),
            ledger_json: "{}".into(),
            first_kept_message_id: 1,
            last_summarized_message_id: 0,
            history_version: 1,
            model_slug: "mock".into(),
            prompt_hash: String::new(),
            tool_catalog_version: 0,
            created_at: worldbase_protocol::event::now_rfc3339(),
        })
        .unwrap();
    let cleared = dispatch(
        &hub,
        &ctx,
        method::GROUP_CLEAR_CONTEXT,
        serde_json::json!({
            "logicalGroupId": "clear-test", "conversationIds": [visible_id]
        }),
    )
    .await
    .unwrap();
    for id in [
        "group-room-clear-test",
        "group-room-clear-test-room_member",
        former_member,
        visible_id,
    ] {
        assert!(
            hub.store.get_conversation(id).unwrap().is_none(),
            "{id} survived clear"
        );
    }
    assert!(hub
        .store
        .latest_compaction_checkpoint(former_member)
        .unwrap()
        .is_none());
    assert!(hub
        .store
        .get_conversation(similar_room_member)
        .unwrap()
        .is_some());
    for (id, _, _, _) in memories {
        let survives = id.starts_with("unrelated-");
        assert_eq!(
            hub.store.get_workspace_memory(id).unwrap().is_some(),
            survives,
            "{id}"
        );
        if !survives {
            assert!(hub
                .store
                .get_embedding_document("memory", id)
                .unwrap()
                .is_none());
        }
    }
    let context_id = cleared["group"]["roomContextId"].as_str().unwrap();
    let fresh_id = format!("room:{context_id}");
    assert!(dispatch(&hub, &ctx, method::GROUP_CREATE, create.clone())
        .await
        .is_err());
    create["sessionId"] = serde_json::json!(&fresh_id);
    dispatch(&hub, &ctx, method::GROUP_CREATE, create)
        .await
        .unwrap();
    let mut events = hub.event_tx.subscribe();
    dispatch(
        &hub,
        &ctx,
        method::GROUP_MESSAGE,
        serde_json::json!({
            "id": &fresh_id, "text": "fresh-room-request", "memberIds": ["room_member"],
            "context": { "memoryScopes": [{ "scopeType": "user", "scopeId": "local-user" }] }
        }),
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id == fresh_id {
                if let EventKind::Done { stop_reason } = frame.kind {
                    assert_eq!(stop_reason, "group_complete");
                    break;
                }
            }
        }
    })
    .await
    .unwrap();

    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    let prompt = requests[0]
        .messages
        .iter()
        .flat_map(|message| &message.content)
        .filter_map(|block| match block {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(prompt.contains("fresh-room-request"));
    assert!(!prompt.contains("obsolete-"));
    let system = requests[0].system.as_deref().unwrap();
    assert!(system.contains("unrelated-direct-memory"));
    assert!(!system.contains("obsolete-"));
}

#[tokio::test]
async fn deleting_room_forgets_member_tool_memory_even_in_direct_chat() {
    let hub = test_hub(vec![
        MockTurn {
            text: String::new(),
            tool_calls: vec![(
                "remember".into(),
                "memory_add".into(),
                serde_json::json!({
                    "content": "unique room-only fact"
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: String::new(),
            tool_calls: vec![(
                "finish".into(),
                "finish_task".into(),
                serde_json::json!({
                    "task_summary": "Saved the fact", "status": "completed"
                }),
            )],
            stream_in_chunks: false,
        },
    ])
    .await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let member_id = "remembering_member";
    let scopes = serde_json::json!([{ "scopeType": "user", "scopeId": "local-user" }]);
    dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": { "id": member_id, "name": "Memory keeper" }
        }),
    )
    .await
    .unwrap();
    dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_SAVE,
        serde_json::json!({
            "group": { "id": "delete-room", "name": "Room", "coordinatorAgentId": member_id }
        }),
    )
    .await
    .unwrap();
    let group = dispatch(
        &hub,
        &ctx,
        method::GROUP_CLEAR_CONTEXT,
        serde_json::json!({
            "logicalGroupId": "delete-room"
        }),
    )
    .await
    .unwrap();
    let native_id = format!("room:{}", group["group"]["roomContextId"].as_str().unwrap());
    let member_conversation_id = format!("group-{native_id}-{member_id}");
    dispatch(&hub, &ctx, method::GROUP_CREATE, serde_json::json!({
        "sessionId": &native_id, "logicalGroupId": "delete-room", "room": true, "topic": "Room", "mode": "coordinator_only",
        "members": [{ "agentId": member_id, "name": "Memory keeper", "persona": "Record requested facts" }]
    })).await.unwrap();
    let mut events = hub.event_tx.subscribe();
    dispatch(
        &hub,
        &ctx,
        method::GROUP_MESSAGE,
        serde_json::json!({
            "id": &native_id, "text": "Remember the fact", "context": { "memoryScopes": scopes }
        }),
    )
    .await
    .unwrap();
    let saved_id = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut saved_id = None;
        loop {
            let frame = events.recv().await.unwrap();
            match frame.kind {
                EventKind::ToolResult {
                    name,
                    content,
                    is_error,
                    ..
                } if name == "memory_add" => {
                    assert!(!is_error, "{content}");
                    let result: serde_json::Value = serde_json::from_str(&content).unwrap();
                    saved_id = Some(result["id"].as_str().unwrap().to_owned());
                }
                EventKind::Done { stop_reason } if frame.stream_id == native_id => {
                    assert_eq!(stop_reason, "group_complete");
                    return saved_id.expect("member did not save memory");
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let saved = hub.store.get_workspace_memory(&saved_id).unwrap().unwrap();
    assert_eq!(
        saved.source_conversation_id.as_deref(),
        Some(member_conversation_id.as_str())
    );
    assert!(saved
        .source_session_id
        .unwrap()
        .starts_with(&format!("{native_id}:member:")));

    dispatch(&hub, &ctx, method::MEMORY_SAVE, serde_json::json!({
        "entry": { "id": "independent", "scopeType": "user", "scopeId": "local-user",
            "title": "Independent memory", "summary": "Remember this independent fact", "pinned": true }
    })).await.unwrap();
    let deleted = dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_DELETE,
        serde_json::json!({ "id": "delete-room" }),
    )
    .await
    .unwrap();
    assert_eq!(deleted["deleted"], true);
    assert!(hub.store.get_workspace_memory(&saved_id).unwrap().is_none());
    assert!(hub
        .store
        .get_conversation(&member_conversation_id)
        .unwrap()
        .is_none());
    assert!(hub.store.get_agent(member_id).unwrap().is_some());

    let provider = Arc::new(CapturingProvider::default());
    hub.set_custom_provider(provider.clone());
    let direct = hub
        .store
        .create_conversation("Direct chat", Some(member_id))
        .unwrap();
    let sent = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": direct.id, "text": "What do you remember?",
            "memoryQuery": "fact", "memoryScopes": scopes
        }),
    )
    .await
    .unwrap();
    let stream_id = sent["streamId"].as_str().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id == stream_id && matches!(frame.kind, EventKind::Done { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    let requests = provider.requests();
    let system = requests[0].system.as_deref().unwrap();
    assert!(system.contains("Remember this independent fact"));
    assert!(!system.contains("unique room-only fact"));
}

#[tokio::test]
async fn room_cleanup_rejects_an_active_member_turn() {
    let hub = test_hub(vec![]).await;
    let started = Arc::new(tokio::sync::Notify::new());
    hub.set_custom_provider(Arc::new(BlockingProvider {
        stage: BlockingProviderStage::BeforeStream,
        started: started.clone(),
    }));
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let native_id = "room-busy";
    dispatch(
        &hub,
        &ctx,
        method::AGENT_GROUP_SAVE,
        serde_json::json!({
            "group": { "id": "busy", "name": "Busy room", "coordinatorAgentId": "reviewer" }
        }),
    )
    .await
    .unwrap();
    dispatch(&hub, &ctx, method::GROUP_CREATE, serde_json::json!({
        "sessionId": native_id, "logicalGroupId": "busy", "topic": "Busy room", "room": true,
        "mode": "coordinator_only", "members": [{"name": "Reviewer", "agentId": "reviewer", "persona": "Review"}]
    })).await.unwrap();
    let mut events = hub.event_tx.subscribe();
    dispatch(
        &hub,
        &ctx,
        method::GROUP_MESSAGE,
        serde_json::json!({
            "id": native_id, "text": "A running assignment"
        }),
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    for (method, params) in [
        (
            method::GROUP_CLEAR_CONTEXT,
            serde_json::json!({ "logicalGroupId": "busy" }),
        ),
        (
            method::AGENT_GROUP_DELETE,
            serde_json::json!({ "id": "busy" }),
        ),
    ] {
        let error = dispatch(&hub, &ctx, method, params).await.unwrap_err();
        assert_eq!(error.code, INVALID_PARAMS);
        assert!(error.message.contains("stop the current room run"));
    }
    assert_eq!(
        hub.store.list_messages("group-room-busy", 10).unwrap()[0].content,
        "A running assignment"
    );
    dispatch(
        &hub,
        &ctx,
        method::CHAT_ABORT,
        serde_json::json!({ "streamId": native_id }),
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id == native_id && matches!(frame.kind, EventKind::Done { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn native_group_tools_emit_rust_owned_board_peer_and_direct_reply_events() {
    let script = vec![
        MockTurn {
            text: "I will claim the Rust task.".into(),
            tool_calls: vec![(
                "board-1".into(),
                "update_board".into(),
                serde_json::json!({
                    "field": "tasks",
                    "op": "add",
                    "payload": {
                        "id": "native-tools",
                        "title": "Exercise native group tools",
                        "ownerAgentId": "coordinator",
                        "status": "running"
                    },
                    "reason": "The coordinator owns the integration check."
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Posting a direct update now.".into(),
            tool_calls: vec![(
                "reply-1".into(),
                "reply_to_user".into(),
                serde_json::json!({ "content": "Rust group tools are executing natively." }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "".into(),
            tool_calls: vec![(
                "finish-coordinator".into(),
                "finish_task".into(),
                serde_json::json!({
                    "task_summary": "Coordinator completed the native board and direct reply checks.",
                    "status": "completed"
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Reading the shared board first.".into(),
            tool_calls: vec![("read-1".into(), "read_board".into(), serde_json::json!({}))],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Consulting the coordinator.".into(),
            tool_calls: vec![(
                "peer-1".into(),
                "message_agent".into(),
                serde_json::json!({
                    "target_agent_id": "coordinator",
                    "message": "Confirm the native board task is in progress."
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Confirmed: the Rust board task is in progress.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "".into(),
            tool_calls: vec![(
                "finish-peer".into(),
                "finish_task".into(),
                serde_json::json!({
                    "task_summary": "Engineer completed the peer consultation.",
                    "status": "completed"
                }),
            )],
            stream_in_chunks: false,
        },
    ];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let created = dispatch(
        &hub,
        &ctx,
        method::GROUP_CREATE,
        serde_json::json!({
            "sessionId": "native-group-tools",
            "topic": "Native group tool exercise",
            "mode": "discussion",
            "maxParallelWorkers": 1,
            "members": [
                { "name": "Coordinator", "persona": "Coordinate", "agentId": "coordinator" },
                { "name": "Engineer", "persona": "Implement", "agentId": "engineer" }
            ],
            "coordinator": "Coordinator"
        }),
    )
    .await
    .unwrap();
    let group_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(group_id, "native-group-tools");

    dispatch(
        &hub,
        &ctx,
        method::GROUP_MESSAGE,
        serde_json::json!({
            "id": group_id,
            "text": "Exercise every native group collaboration tool.",
            "round": 1,
            "memberIds": ["coordinator", "engineer"]
        }),
    )
    .await
    .unwrap();

    let mut saw_structured_board_update = false;
    let mut saw_direct_reply = false;
    let mut saw_peer_pending = false;
    let mut saw_peer_completed = false;
    let mut saw_read_board_tool = false;
    loop {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("native group event timeout")
            .expect("native group event channel closed");
        match &frame.kind {
            EventKind::BoardUpdate {
                update: Some(update),
                ..
            } if frame.stream_id == group_id => {
                saw_structured_board_update |= update.field == "tasks"
                    && update.agent_id == "coordinator"
                    && update.payload["id"] == "native-tools";
            }
            EventKind::GroupDirectReply { reply } if frame.stream_id == group_id => {
                saw_direct_reply |= reply.agent_id == "coordinator"
                    && reply.content == "Rust group tools are executing natively.";
            }
            EventKind::GroupPeerMessage { message } if frame.stream_id == group_id => {
                saw_peer_pending |= message.status == "pending";
                saw_peer_completed |= message.status == "completed" && !message.response.is_empty();
            }
            EventKind::ToolCall { name, .. } if name == "read_board" => {
                saw_read_board_tool = true;
            }
            EventKind::Done { stop_reason }
                if frame.stream_id == group_id && stop_reason == "group_complete" =>
            {
                break;
            }
            EventKind::Done { .. } | EventKind::Error { .. } => {}
            _ => {}
        }
    }

    assert!(saw_structured_board_update);
    assert!(saw_direct_reply);
    assert!(saw_peer_pending);
    assert!(saw_peer_completed);
    assert!(saw_read_board_tool);

    let persisted = dispatch(
        &hub,
        &ctx,
        method::GROUP_GET,
        serde_json::json!({ "id": group_id }),
    )
    .await
    .unwrap();
    assert_eq!(persisted["board"]["tasks"][0]["id"], "native-tools");
    assert_eq!(persisted["board"]["tasks"][0]["status"], "running");
    assert_eq!(
        persisted["boardUpdates"][0]["reason"],
        "The coordinator owns the integration check."
    );

    let transcript = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_MESSAGES,
        serde_json::json!({ "id": format!("group-{group_id}") }),
    )
    .await
    .unwrap();
    let messages = transcript["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 4);
    assert_eq!(
        messages[0]["content"],
        "Exercise every native group collaboration tool."
    );
    assert!(messages[1..].iter().all(|message| message["content"]
        .as_str()
        .unwrap()
        .starts_with("[[worldbase-group-member]]")));
    assert!(messages[1..]
        .iter()
        .any(|message| message["content"].as_str().unwrap().contains("Coordinator")));
    assert!(messages[1..]
        .iter()
        .any(|message| message["content"].as_str().unwrap().contains("Engineer")));

    let visible_conversations = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_LIST,
        serde_json::json!({ "limit": 100 }),
    )
    .await
    .unwrap();
    let visible_conversations = visible_conversations["conversations"].as_array().unwrap();
    assert_eq!(visible_conversations.len(), 1);
    assert_eq!(visible_conversations[0]["id"], format!("group-{group_id}"));
    assert!(visible_conversations
        .iter()
        .all(|conversation| !conversation["title"]
            .as_str()
            .unwrap()
            .starts_with("Native group: ")));
}

#[tokio::test]
async fn ad_hoc_group_members_use_active_provider_and_keep_internal_text_hidden() {
    let hub = test_hub(vec![
        MockTurn {
            text: "Coordinator result.\n[board] tasks|add|internal task".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Engineer result.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ])
    .await;
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));
    let mut events = hub.event_tx.subscribe();
    let created = dispatch(
        &hub,
        &ctx,
        method::GROUP_CREATE,
        serde_json::json!({
            "sessionId": "mobile-ad-hoc-group",
            "topic": "Mobile ad hoc group",
            "mode": "discussion",
            "members": [
                { "name": "Coordinator", "persona": "Coordinate" },
                { "name": "Engineer", "persona": "Implement" }
            ],
            "coordinator": "Coordinator"
        }),
    )
    .await
    .unwrap();
    let group_id = created["id"].as_str().unwrap().to_string();

    dispatch(
        &hub,
        &ctx,
        method::GROUP_MESSAGE,
        serde_json::json!({ "id": group_id, "text": "Review the mobile flow." }),
    )
    .await
    .unwrap();

    let mut replies = Vec::new();
    loop {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("ad hoc group event timeout")
            .expect("ad hoc group event channel closed");
        if frame.stream_id != group_id {
            continue;
        }
        match frame.kind {
            EventKind::GroupMessage { content, .. } => replies.push(content),
            EventKind::Done { stop_reason } if stop_reason == "group_complete" => break,
            EventKind::Done { stop_reason } => panic!("unexpected stop reason: {stop_reason}"),
            _ => {}
        }
    }

    assert_eq!(replies.len(), 2);
    assert!(replies.iter().all(|reply| !reply.contains("[board]")));

    let visible_conversations = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_LIST,
        serde_json::json!({ "limit": 100 }),
    )
    .await
    .unwrap();
    let visible_conversations = visible_conversations["conversations"].as_array().unwrap();
    assert_eq!(visible_conversations.len(), 1);
    assert_eq!(visible_conversations[0]["id"], format!("group-{group_id}"));
}

#[tokio::test]
async fn rust_project_control_plane_matches_electron_renderer_shapes() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let root = hub.workspace.join("alpha");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(root.join("node_modules/hidden")).unwrap();
    std::fs::create_dir_all(root.join(".next")).unwrap();
    std::fs::write(root.join("src/main.ts"), "export const initial = true\n").unwrap();
    std::fs::write(root.join("node_modules/hidden/index.js"), "ignored").unwrap();
    std::fs::write(root.join(".next/internal"), "ignored").unwrap();
    std::fs::write(
        root.join(".world-meta.json"),
        r#"{"name":"Alpha","type":"frontend","icon":"spark"}"#,
    )
    .unwrap();

    let listed = dispatch(&hub, &ctx, method::PROJECT_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(listed["projects"][0]["id"], "alpha");
    assert_eq!(listed["projects"][0]["name"], "Alpha");
    assert_eq!(listed["projects"][0]["icon"], "spark");

    let tree = dispatch(
        &hub,
        &ctx,
        method::PROJECT_TREE,
        serde_json::json!({ "projectId": "alpha" }),
    )
    .await
    .unwrap();
    assert!(tree
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["path"] == "src"));
    assert!(!tree
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["path"] == "node_modules"));
    assert!(!tree
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["path"] == ".next"));

    let read = dispatch(
        &hub,
        &ctx,
        method::PROJECT_FILE_READ,
        serde_json::json!({ "projectId": "alpha", "filePath": "src/main.ts" }),
    )
    .await
    .unwrap();
    assert_eq!(read["content"], "export const initial = true\n");

    dispatch(
        &hub,
        &ctx,
        method::PROJECT_FILE_WRITE,
        serde_json::json!({ "projectId": "alpha", "filePath": "src/new.ts", "content": "export const native = true\n" }),
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("src/new.ts")).unwrap(),
        "export const native = true\n"
    );
    assert!(dispatch(
        &hub,
        &ctx,
        method::PROJECT_FILE_WRITE,
        serde_json::json!({ "projectId": "alpha", "filePath": "../escape.ts", "content": "no" }),
    )
    .await
    .is_err());

    let updated = dispatch(
        &hub,
        &ctx,
        method::PROJECT_META_UPDATE,
        serde_json::json!({ "projectId": "alpha", "updates": { "name": "Native Alpha", "icon": "" } }),
    )
    .await
    .unwrap();
    assert_eq!(updated["name"], "Native Alpha");
    assert!(updated.get("icon").is_none());
}

async fn dispatch(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    method_name: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, ErrorObject> {
    worldbase_core::dispatcher::dispatch(hub, ctx, method_name, params).await
}

#[tokio::test]
async fn concurrent_chats_on_one_openai_relay_keep_history_streams_and_replay_separate() {
    use serde_json::json;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    hub.store
        .set_setting(
            "providers",
            &json!({
                "activeProviderId": "relay",
                "providers": [{
                    "id": "relay", "name": "Relay", "apiProtocol": "openai-chat",
                    "baseUrl": format!("http://{}/v1", listener.local_addr().unwrap()),
                    "apiKey": "shared-test-key", "activeModel": "shared-model",
                    "models": [{"id": "shared-model"}]
                }]
            }),
        )
        .unwrap();
    // Match the public prefix and tool call ID. Only the private arguments,
    // results and subsequent turns distinguish the two transcripts.
    let chats = ["cobalt-174", "amber-352"];
    for id in chats {
        let history = json!({
            "id": id, "messages": [
                {"role": "user", "content": "Inspect my notes"},
                {"role": "assistant", "content": "", "toolCalls": [{
                    "id": "call_0", "name": "read_file", "args": {"path": format!("{id}.txt")}
                }]},
                {"role": "user", "content": "", "toolResults": [{
                    "toolCallId": "call_0", "name": "read_file",
                    "content": format!("private-{id}"), "isError": false
                }]},
                {"role": "assistant", "content": format!("history-{id}")}
            ]
        });
        dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history)
            .await
            .unwrap();
    }

    let mut events = hub.event_tx.subscribe();
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        for turn in 1..=2 {
            let mut streams = Vec::new();
            for id in chats {
                let params = json!({
                    "conversationId": id, "text": format!("question-{turn}-{id}")
                });
                let sent = dispatch(&hub, &ctx, method::CHAT_SEND, params).await.unwrap();
                streams.push(sent["streamId"].as_str().unwrap().to_owned());
            }
            assert_ne!(streams[0], streams[1]);

            // Hold both requests open, then finish them in reverse order.
            let mut pending = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let body = read_http_json_request(&mut socket).await;
                let messages = body["messages"].as_array().unwrap();
                let question = &messages.last().unwrap()["content"];
                let index = chats.iter()
                    .position(|id| *question == format!("question-{turn}-{id}"))
                    .expect("unexpected current user message");
                let id = chats[index];
                assert!(!body.to_string().contains(chats[1 - index]));
                assert!(messages.iter().any(|m| m["content"] == "Inspect my notes"));
                assert!(messages.iter().any(|m| m["content"] == format!("history-{id}")));
                assert!(messages.iter().any(|m| {
                    m["tool_call_id"] == "call_0" && m["content"] == format!("private-{id}")
                }));
                if turn == 2 {
                    assert!(messages.iter().any(|m| m["content"] == format!("answer-1-{id}")));
                }
                pending.push((id, socket));
            }
            assert_ne!(pending[0].0, pending[1].0);
            for (id, socket) in &mut pending {
                let data = json!({"choices":[{"delta":{"content":format!("answer-{turn}-{id}")}}]});
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {data}\n\n"
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            for (_, mut socket) in pending.into_iter().rev() {
                socket.write_all(b"data: [DONE]\n\n").await.unwrap();
            }

            let mut answers = [String::new(), String::new()];
            let mut finished = [false; 2];
            while !finished.iter().all(|done| *done) {
                let frame = events.recv().await.unwrap();
                let index = streams.iter().position(|s| *s == frame.stream_id).unwrap();
                match frame.kind {
                    EventKind::Delta { text } => answers[index].push_str(&text),
                    EventKind::Done { .. } => finished[index] = true,
                    EventKind::Error { message } => panic!("relay chat failed: {message}"),
                    _ => {}
                }
            }
            for (index, id) in chats.iter().enumerate() {
                let expected = format!("answer-{turn}-{id}");
                assert_eq!(answers[index], expected);
                let params = json!({"streamId": streams[index], "afterSeq": -1});
                let replay = dispatch(&hub, &ctx, method::CHAT_RESUME, params).await.unwrap();
                let replay = replay["events"].to_string();
                assert!(replay.contains(&expected));
                assert!(!replay.contains(chats[1 - index]));
                let saved = hub.store.list_messages(id, 100).unwrap();
                assert_eq!(saved.last().unwrap().content, expected);
                assert!(!json!(saved).to_string().contains(chats[1 - index]));
            }
        }
    }).await.expect("both relay conversations should finish");
}

#[tokio::test]
async fn chat_flow_with_tool_call_end_to_end() {
    let script = vec![
        // 第一轮：调用 read_file
        MockTurn {
            text: "我来查看笔记文件。".into(),
            tool_calls: vec![(
                "call-1".into(),
                "read_file".into(),
                serde_json::json!({"path": "notes.txt"}),
            )],
            stream_in_chunks: true,
        },
        // 第二轮：总结
        MockTurn {
            text: "部署密钥是 WB-123，已确认。".into(),
            tool_calls: vec![],
            stream_in_chunks: true,
        },
    ];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    let mut events = hub.event_tx.subscribe();

    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "E2E"}),
    )
    .await
    .unwrap();
    let conv_id = conv["id"].as_str().unwrap().to_string();

    let result = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({ "conversationId": conv_id, "text": "看一下 notes.txt" }),
    )
    .await
    .unwrap();
    let stream_id = result["streamId"].as_str().unwrap().to_string();

    // 收集事件直到 Done
    let mut kinds = Vec::new();
    let mut text = String::new();
    loop {
        let frame = match events.recv().await {
            Ok(f) => f,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(e) => panic!("event recv: {e}"),
        };
        if frame.stream_id != stream_id {
            continue;
        }
        let done = matches!(frame.kind, EventKind::Done { .. } | EventKind::Error { .. });
        match &frame.kind {
            EventKind::Delta { text: t } => text.push_str(t),
            EventKind::ToolCall { name, .. } => kinds.push(format!("tool:{name}")),
            EventKind::ToolResult { is_error, .. } => {
                kinds.push(format!("tool_result_err:{is_error}"))
            }
            _ => {}
        }
        kinds.push(frame.kind.type_name().to_string());
        if done {
            break;
        }
    }

    // 断言：UserMessage → Delta* → ToolCall(read_file) → ToolResult(ok) → Delta* → Done（含 Start）
    assert!(kinds.contains(&"start".to_string()));
    assert!(kinds.contains(&"user_message".to_string()));
    assert!(kinds.contains(&"tool:read_file".to_string()));
    assert!(kinds.contains(&"tool_result_err:false".to_string()));
    assert!(kinds.contains(&"done".to_string()));
    assert!(text.contains("我来查看"), "deltas should stream: {text}");
    assert!(
        text.contains("部署密钥是 WB-123"),
        "second turn should include file content via mock: {text}"
    );

    // 会话消息已落库
    let messages = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_MESSAGES,
        serde_json::json!({"id": conv_id}),
    )
    .await
    .unwrap();
    let msgs = messages["messages"].as_array().unwrap();
    assert!(
        msgs.len() >= 4,
        "expected persisted messages, got {}",
        msgs.len()
    );
    assert!(msgs.iter().any(|m| m["toolCalls"]
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false)));
}

#[tokio::test]
async fn persisted_agent_policy_and_skills_reach_the_actual_model_request() {
    let hub = test_hub(vec![]).await;
    let skill_dir = hub.workspace.join(".worldbase").join("skills");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(
        skill_dir.join("policy-skill.yaml"),
        "name: policy-skill\ndescription: Policy test\ninstructions: Always cite the persisted policy evidence.\n",
    )
    .unwrap();
    let provider = Arc::new(CapturingProvider::default());
    hub.set_custom_provider(provider.clone());
    let ctx = ConnectionContext::new(Capabilities::desktop());

    dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": {
                "id": "persisted-policy-agent",
                "name": "Persisted policy agent",
                "systemPrompt": "Use the persisted agent policy.",
                "skillIds": ["policy-skill"],
                "reasoningStrength": "high",
                "allowedTools": ["read_file", "write_file"],
                "deniedTools": ["write_file"]
            }
        }),
    )
    .await
    .unwrap();
    let conversation = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Persisted policy E2E"}),
    )
    .await
    .unwrap();
    let conversation_id = conversation["id"].as_str().unwrap();
    let mut events = hub.event_tx.subscribe();
    let result = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation_id,
            "text": "Inspect policy.",
            "agentId": "persisted-policy-agent",
            "allowedToolNames": ["read_file", "memory_search"],
            "deniedToolNames": ["memory_search"]
        }),
    )
    .await
    .unwrap();
    let stream_id = result["streamId"].as_str().unwrap();
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id == stream_id
            && matches!(frame.kind, EventKind::Done { .. } | EventKind::Error { .. })
        {
            break;
        }
    }

    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    // `search_tools` is always-on even when the Agent allow/deny lists would
    // exclude it: it is the only path to discoverable app/MCP capabilities.
    assert_eq!(
        requests[0].tools,
        vec!["search_tools", "read_file", "finish_task"]
    );
    assert_eq!(
        requests[0].options.reasoning_effort.as_deref(),
        Some("high")
    );
    let system = requests[0].system.as_deref().unwrap_or_default();
    assert!(system.contains("Use the persisted agent policy."));
    assert!(system.contains("Always cite the persisted policy evidence."));
}

#[tokio::test]
async fn agent_workspace_catalog_stays_platform_wide_inside_a_restricted_agent_run() {
    let hub = test_hub(vec![
        MockTurn {
            text: "Inspect the platform catalog.".into(),
            tool_calls: vec![(
                "catalog-call".into(),
                "list_agent_workspace_catalog".into(),
                serde_json::json!({}),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Catalog inspected.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ])
    .await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::AGENT_SAVE,
        serde_json::json!({
            "agent": {
                "id": "catalog-only-agent",
                "name": "Catalog only",
                "systemPrompt": "Inspect available Agent Workspace choices.",
                "allowedTools": ["list_agent_workspace_catalog"]
            }
        }),
    )
    .await
    .unwrap();
    let conversation = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({
            "title": "Catalog policy E2E",
            "agentId": "catalog-only-agent"
        }),
    )
    .await
    .unwrap();
    let mut events = hub.event_tx.subscribe();
    let result = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation["id"],
            "text": "List choices."
        }),
    )
    .await
    .unwrap();
    let stream_id = result["streamId"].as_str().unwrap();
    let mut catalog = None;
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        if let EventKind::ToolResult { name, content, .. } = &frame.kind {
            if name == "list_agent_workspace_catalog" {
                catalog = Some(serde_json::from_str::<serde_json::Value>(content).unwrap());
            }
        }
        if matches!(frame.kind, EventKind::Done { .. } | EventKind::Error { .. }) {
            break;
        }
    }

    let catalog = catalog.expect("catalog tool should complete");
    let names = catalog["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect::<Vec<_>>();
    assert!(names.contains(&"list_agent_workspace_catalog"));
    assert!(names.contains(&"read_file"));
    assert!(names.contains(&"run_shell_command"));
}

#[tokio::test]
async fn rust_chat_uses_native_folder_workspace_tools() {
    let folder =
        std::env::temp_dir().join(format!("folder-workspace-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("native.txt"), "native Rust workspace content").unwrap();

    let script = vec![
        MockTurn {
            text: "I will read the selected folder workspace.".into(),
            tool_calls: vec![(
                "workspace-read".into(),
                "read_workspace_file".into(),
                serde_json::json!({ "file_path": "native.txt" }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "The native workspace file was read.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();

    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({ "title": "Rust folder workspace" }),
    )
    .await
    .unwrap();
    let conversation_id = conv["id"].as_str().unwrap();
    let result = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation_id,
            "text": "Read native.txt from the selected folder.",
            "workspaceRoot": folder,
        }),
    )
    .await
    .unwrap();
    let stream_id = result["streamId"].as_str().unwrap();

    let mut saw_native_result = false;
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        match frame.kind {
            EventKind::ToolResult {
                ref name,
                ref content,
                is_error,
                ..
            } if name == "read_workspace_file" => {
                assert!(!is_error, "workspace tool failed: {content}");
                assert!(content.contains("native Rust workspace content"));
                saw_native_result = true;
            }
            EventKind::Done { .. } | EventKind::Error { .. } => break,
            _ => {}
        }
    }
    assert!(
        saw_native_result,
        "Rust chat did not execute read_workspace_file"
    );
    let _ = std::fs::remove_dir_all(folder);
}

#[tokio::test]
async fn chat_set_workspace_root_unlocks_shell_and_workspace_tools_mid_run() {
    let folder =
        std::env::temp_dir().join(format!("mid-run-workspace-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("marker.txt"), "mid-run folder binding works").unwrap();

    let script = vec![
        MockTurn {
            text: "Binding folder workspace mid-run.".into(),
            tool_calls: vec![(
                "open-folder".into(),
                "open_workspace_tab".into(),
                serde_json::json!({
                    "kind": "folder",
                    "root_path": folder.to_string_lossy(),
                }),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Now running shell and workspace read in the bound folder.".into(),
            tool_calls: vec![
                (
                    "shell-after-bind".into(),
                    "run_shell_command".into(),
                    serde_json::json!({
                        "command": if cfg!(target_os = "windows") { "type marker.txt" } else { "cat marker.txt" }
                    }),
                ),
                (
                    "read-after-bind".into(),
                    "read_workspace_file".into(),
                    serde_json::json!({ "file_path": "marker.txt" }),
                ),
            ],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Done.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();

    // Non-existent path must be rejected by chat.setWorkspaceRoot.
    let bad = dispatch(
        &hub,
        &ctx,
        method::CHAT_SET_WORKSPACE_ROOT,
        serde_json::json!({
            "streamId": "missing-stream",
            "workspaceRoot": folder.join("does-not-exist"),
        }),
    )
    .await;
    assert!(bad.is_err(), "non-existent workspaceRoot should fail");

    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({ "title": "Mid-run workspace binding" }),
    )
    .await
    .unwrap();
    let conversation_id = conv["id"].as_str().unwrap();
    let result = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation_id,
            "text": "Bind the folder and inspect marker.txt.",
            "autoApprovePermissions": true,
            "customTools": [{
                "name": "open_workspace_tab",
                "description": "Open a workspace tab in Electron.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "kind": { "type": "string" },
                        "root_path": { "type": "string" }
                    },
                    "required": ["kind"]
                },
                "domain": "electron_host_override",
                "permission": "allow"
            }]
        }),
    )
    .await
    .unwrap();
    let stream_id = result["streamId"].as_str().unwrap().to_string();

    let mut saw_open_folder = false;
    let mut approved_folder = false;
    let mut saw_shell_ok = false;
    let mut saw_read_ok = false;
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        match frame.kind {
            EventKind::PermissionRequest {
                request_id,
                tool_name,
                review_status,
                ..
            } => {
                assert_eq!(tool_name, "open_workspace_tab");
                assert_eq!(review_status.as_deref(), Some("manual"));
                assert!(!approved_folder);
                assert!(worldbase_core::permissions::respond(
                    &hub,
                    &request_id,
                    true
                ));
                approved_folder = true;
            }
            EventKind::HostRequest {
                ref request_id,
                ref request_kind,
                ref payload,
            } if request_kind == "tool.execute" && payload["name"] == "open_workspace_tab" => {
                assert!(approved_folder);
                saw_open_folder = true;
                let updated = dispatch(
                    &hub,
                    &ctx,
                    method::CHAT_SET_WORKSPACE_ROOT,
                    serde_json::json!({
                        "streamId": stream_id,
                        "workspaceRoot": folder,
                    }),
                )
                .await
                .unwrap();
                assert_eq!(updated["ok"], serde_json::json!(true));
                assert_eq!(updated["updated"], serde_json::json!(1));
                hub.host_respond(
                    request_id,
                    serde_json::json!({ "success": true, "kind": "folder" }),
                );
            }
            EventKind::ToolResult {
                ref name,
                ref content,
                is_error,
                ..
            } if name == "run_shell_command" => {
                assert!(
                    !is_error,
                    "run_shell_command should succeed after mid-run bind: {content}"
                );
                assert!(
                    content.contains("mid-run folder binding works"),
                    "unexpected shell output: {content}"
                );
                saw_shell_ok = true;
            }
            EventKind::ToolResult {
                ref name,
                ref content,
                is_error,
                ..
            } if name == "read_workspace_file" => {
                assert!(
                    !is_error,
                    "read_workspace_file should unlock after mid-run bind: {content}"
                );
                assert!(
                    content.contains("mid-run folder binding works"),
                    "unexpected read output: {content}"
                );
                saw_read_ok = true;
            }
            EventKind::Done { .. } | EventKind::Error { .. } => break,
            _ => {}
        }
    }
    assert!(
        saw_open_folder,
        "open_workspace_tab host override did not fire"
    );
    assert!(
        saw_shell_ok,
        "run_shell_command did not execute after mid-run bind"
    );
    assert!(
        saw_read_ok,
        "read_workspace_file did not execute after mid-run bind"
    );
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn multimodal_parts_reach_rust_llm_messages() {
    let messages = vec![ChatMessage {
        id: 0,
        role: Role::User,
        content: "Please inspect this image.".into(),
        parts: vec![
            ChatContentPart::Text {
                text: "Please inspect this image.".into(),
            },
            ChatContentPart::ImageUrl {
                image_url: ImageUrl {
                    url: "data:image/png;base64,AAAA".into(),
                },
            },
        ],
        tool_calls: vec![],
        tool_results: vec![],
        created_at: None,
    }];

    let llm_messages = worldbase_core::to_llm_messages(&messages);
    assert_eq!(llm_messages.len(), 1);
    assert!(matches!(
        llm_messages[0].content.as_slice(),
        [ContentBlock::Text { text }, ContentBlock::ImageUrl { url }]
            if text == "Please inspect this image." && url == "data:image/png;base64,AAAA"
    ));
}

#[tokio::test]
async fn electron_host_override_replaces_same_named_rust_tool() {
    let script = vec![
        MockTurn {
            text: "Delegate the file read to Electron.".into(),
            tool_calls: vec![(
                "call-host-override".into(),
                "read_file".into(),
                serde_json::json!({"path": "notes.txt"}),
            )],
            stream_in_chunks: false,
        },
        MockTurn {
            text: "Electron supplied the project file result.".into(),
            tool_calls: vec![],
            stream_in_chunks: false,
        },
    ];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();

    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Electron host override"}),
    )
    .await
    .unwrap();
    let conv_id = conv["id"].as_str().unwrap().to_string();

    let result = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conv_id,
            "text": "Read notes.txt using Electron semantics.",
            "customTools": [{
                "name": "read_file",
                "description": "Electron-owned project file reader.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"path": {"type": "string"}},
                    "required": ["path"]
                },
                "domain": "electron_host_override",
                "permission": "allow"
            }]
        }),
    )
    .await
    .unwrap();
    let stream_id = result["streamId"].as_str().unwrap().to_string();

    let mut host_request_received = false;
    let mut host_result_received = false;
    loop {
        let frame = match events.recv().await {
            Ok(frame) => frame,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(error) => panic!("event recv: {error}"),
        };
        if frame.stream_id != stream_id {
            continue;
        }
        match frame.kind {
            EventKind::HostRequest {
                request_id,
                request_kind,
                payload,
            } => {
                assert_eq!(request_kind, "tool.execute");
                assert_eq!(payload["name"], "read_file");
                assert_eq!(payload["args"]["path"], "notes.txt");
                host_request_received = true;
                assert!(hub.host_respond(
                    &request_id,
                    serde_json::json!({"source": "electron", "content": "electron override"}),
                ));
            }
            EventKind::ToolResult {
                name,
                content,
                is_error,
                ..
            } => {
                if name == "read_file" {
                    assert!(!is_error, "host override should succeed: {content}");
                    assert!(
                        content.contains("electron override"),
                        "unexpected host result: {content}"
                    );
                    host_result_received = true;
                }
            }
            EventKind::Done { .. } => break,
            EventKind::Error { message } => panic!("host override stream failed: {message}"),
            _ => {}
        }
    }

    assert!(
        host_request_received,
        "same-name override must call Electron host"
    );
    assert!(
        host_result_received,
        "same-name override result must feed the Rust loop"
    );
}

#[tokio::test]
async fn abort_interrupts_provider_setup_and_stalled_stream_reads() {
    for stage in [
        BlockingProviderStage::BeforeStream,
        BlockingProviderStage::DuringStream,
    ] {
        let hub = test_hub(vec![]).await;
        let started = Arc::new(tokio::sync::Notify::new());
        hub.set_custom_provider(Arc::new(BlockingProvider {
            stage,
            started: started.clone(),
        }));
        let ctx = ConnectionContext::new(Capabilities::desktop());
        let mut events = hub.event_tx.subscribe();
        let conv = dispatch(
            &hub,
            &ctx,
            method::CONVERSATION_CREATE,
            serde_json::json!({"title": "Abort provider wait"}),
        )
        .await
        .unwrap();
        let run = dispatch(
            &hub,
            &ctx,
            method::CHAT_SEND,
            serde_json::json!({
                "conversationId": conv["id"],
                "text": "Wait indefinitely."
            }),
        )
        .await
        .unwrap();
        let stream_id = run["streamId"].as_str().unwrap().to_string();

        tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
            .await
            .expect("provider did not enter the blocking stage");
        let aborted = dispatch(
            &hub,
            &ctx,
            method::CHAT_ABORT,
            serde_json::json!({"streamId": stream_id}),
        )
        .await
        .unwrap();
        assert_eq!(aborted["aborted"], 1);

        let stop_reason = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let frame = events.recv().await.unwrap();
                if frame.stream_id != stream_id {
                    continue;
                }
                if let EventKind::Done { stop_reason } = frame.kind {
                    break stop_reason;
                }
            }
        })
        .await
        .expect("provider wait did not terminate promptly after abort");
        assert_eq!(stop_reason, "aborted");
    }
}

#[tokio::test]
async fn abort_during_permission_wait_prevents_a_late_allow_from_executing() {
    // local_write_file targets arbitrary machine paths, so a path outside
    // the (absent) workspace root must produce a permission request.
    let marker = std::env::temp_dir().join("must-not-be-written-after-abort.txt");
    let _ = std::fs::remove_file(&marker);
    let script = vec![MockTurn {
        text: "Request a protected write.".into(),
        tool_calls: vec![(
            "protected-write".into(),
            "local_write_file".into(),
            serde_json::json!({ "file_path": marker.display().to_string(), "content": "too late" }),
        )],
        stream_in_chunks: false,
    }];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Abort permission request"}),
    )
    .await
    .unwrap();
    let started = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conv["id"],
            "text": "Write the marker file."
        }),
    )
    .await
    .unwrap();
    let stream_id = started["streamId"].as_str().unwrap().to_string();

    let request_id = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream_id {
                continue;
            }
            if let EventKind::PermissionRequest {
                request_id,
                tool_name,
                ..
            } = frame.kind
            {
                assert_eq!(tool_name, "local_write_file");
                break request_id;
            }
        }
    })
    .await
    .expect("permission request was not emitted");

    let aborted = dispatch(
        &hub,
        &ctx,
        method::CHAT_ABORT,
        serde_json::json!({"streamId": stream_id}),
    )
    .await
    .unwrap();
    assert_eq!(aborted["aborted"], 1);

    // Race a stale UI callback against cancellation. Whether the callback
    // reaches the oneshot or observes its removal, it must never authorize
    // execution once the run's token has been cancelled.
    let _ = dispatch(
        &hub,
        &ctx,
        method::CHAT_RESPOND,
        serde_json::json!({ "requestId": request_id, "allow": true }),
    )
    .await
    .unwrap();

    let stop_reason = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream_id {
                continue;
            }
            if let EventKind::Done { stop_reason } = frame.kind {
                break stop_reason;
            }
        }
    })
    .await
    .expect("permission wait did not terminate promptly after abort");
    assert_eq!(stop_reason, "aborted");
    assert!(!marker.exists());
    assert!(hub.pending_permissions.lock().unwrap().is_empty());

    let stale = dispatch(
        &hub,
        &ctx,
        method::CHAT_RESPOND,
        serde_json::json!({ "requestId": request_id, "allow": true }),
    )
    .await
    .unwrap();
    assert_eq!(stale["delivered"], false);
}

#[tokio::test]
async fn malformed_provider_tool_arguments_return_an_error_to_the_model() {
    let hub = test_hub(vec![]).await;
    hub.set_custom_provider(Arc::new(RepairingInvalidToolProvider::default()));
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Repair malformed arguments"}),
    )
    .await
    .unwrap();
    let started = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conv["id"],
            "text": "Read a file."
        }),
    )
    .await
    .unwrap();
    let stream_id = started["streamId"].as_str().unwrap().to_string();

    let mut saw_tool_error = false;
    let mut recovered = false;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream_id {
                continue;
            }
            match frame.kind {
                EventKind::ToolResult {
                    name,
                    content,
                    is_error,
                    ..
                } if name == "read_file" => {
                    saw_tool_error = is_error && content.contains("invalid JSON arguments");
                }
                EventKind::AssistantMessage { content, .. } => {
                    recovered |= content.contains("Recovered after the tool error");
                }
                EventKind::Done { .. } => break,
                EventKind::Error { message } => {
                    panic!("run terminated instead of repairing: {message}")
                }
                _ => {}
            }
        }
    })
    .await
    .expect("repairing provider run did not finish");

    assert!(saw_tool_error);
    assert!(recovered);
}

#[tokio::test]
async fn aborting_electron_host_override_releases_the_pending_request() {
    let script = vec![MockTurn {
        text: "Wait for Electron.".into(),
        tool_calls: vec![(
            "call-host-abort".into(),
            "slow_host_tool".into(),
            serde_json::json!({"delay": "long"}),
        )],
        stream_in_chunks: false,
    }];
    let hub = test_hub(script).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Abort Electron host override"}),
    )
    .await
    .unwrap();

    let started = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conv["id"],
            "text": "Call the slow host tool.",
            "customTools": [{
                "name": "slow_host_tool",
                "description": "Waits in the Electron host.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"delay": {"type": "string"}}
                },
                "domain": "electron_host_override",
                "permission": "allow"
            }]
        }),
    )
    .await
    .unwrap();
    let stream_id = started["streamId"].as_str().unwrap().to_string();

    let request_id = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream_id {
                continue;
            }
            if let EventKind::HostRequest {
                request_id,
                request_kind,
                ..
            } = frame.kind
            {
                assert_eq!(request_kind, "tool.execute");
                break request_id;
            }
        }
    })
    .await
    .expect("host request was not emitted");
    assert!(hub
        .pending_host_requests
        .lock()
        .unwrap()
        .contains_key(&request_id));

    let aborted = dispatch(
        &hub,
        &ctx,
        method::CHAT_ABORT,
        serde_json::json!({"streamId": stream_id}),
    )
    .await
    .unwrap();
    assert_eq!(aborted["aborted"], 1);

    let stop_reason = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream_id {
                continue;
            }
            if let EventKind::Done { stop_reason } = frame.kind {
                break stop_reason;
            }
        }
    })
    .await
    .expect("aborted host request did not terminate promptly");
    assert_eq!(stop_reason, "aborted");
    assert!(hub.pending_host_requests.lock().unwrap().is_empty());
    assert!(!hub.host_respond(&request_id, serde_json::json!({"late": true})));
}

#[tokio::test]
async fn aborting_builtin_host_tools_releases_ask_user_and_page_requests() {
    let cases = vec![
        (
            "ask_user",
            serde_json::json!({
                "questions": [{ "question": "Continue?", "options": ["Yes", "No"] }]
            }),
            "ask_user",
        ),
        (
            "read_current_page",
            serde_json::json!({ "max_chars": 400 }),
            "page_automation",
        ),
    ];

    for (tool_name, input, expected_request_kind) in cases {
        let hub = test_hub(vec![MockTurn {
            text: format!("Wait for built-in host tool {tool_name}."),
            tool_calls: vec![(format!("call-{tool_name}"), tool_name.into(), input)],
            stream_in_chunks: false,
        }])
        .await;
        let ctx = ConnectionContext::new(Capabilities::desktop());
        let mut events = hub.event_tx.subscribe();
        let conv = dispatch(
            &hub,
            &ctx,
            method::CONVERSATION_CREATE,
            serde_json::json!({"title": format!("Abort {tool_name}")}),
        )
        .await
        .unwrap();
        let started = dispatch(
            &hub,
            &ctx,
            method::CHAT_SEND,
            serde_json::json!({
                "conversationId": conv["id"],
                "text": format!("Call {tool_name} and wait.")
            }),
        )
        .await
        .unwrap();
        let stream_id = started["streamId"].as_str().unwrap().to_string();

        let request_id = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let frame = events.recv().await.unwrap();
                if frame.stream_id != stream_id {
                    continue;
                }
                if let EventKind::HostRequest {
                    request_id,
                    request_kind,
                    ..
                } = frame.kind
                {
                    assert_eq!(request_kind, expected_request_kind);
                    break request_id;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{tool_name} host request was not emitted"));

        let aborted = dispatch(
            &hub,
            &ctx,
            method::CHAT_ABORT,
            serde_json::json!({"streamId": stream_id}),
        )
        .await
        .unwrap();
        assert_eq!(aborted["aborted"], 1);

        let stop_reason = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let frame = events.recv().await.unwrap();
                if frame.stream_id != stream_id {
                    continue;
                }
                if let EventKind::Done { stop_reason } = frame.kind {
                    break stop_reason;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{tool_name} did not terminate promptly after abort"));
        assert_eq!(stop_reason, "aborted");
        assert!(hub.pending_host_requests.lock().unwrap().is_empty());
        assert!(!hub.host_respond(&request_id, serde_json::json!({"late": true})));
    }
}

#[tokio::test]
async fn priced_usage_is_emitted_and_budget_stops_the_next_iteration() {
    let hub = test_hub(vec![]).await;
    hub.store
        .set_setting(
            "providers",
            &serde_json::json!({
                "activeProviderId": "priced-mock",
                "providers": [{
                    "id": "priced-mock",
                    "name": "Priced mock",
                    "baseUrl": "",
                    "apiKey": "",
                    "apiProtocol": "openai",
                    "activeModel": "priced-model",
                    "models": [{
                        "id": "priced-model",
                        "inputPrice": 1_000_000.0,
                        "outputPrice": 1_000_000.0,
                        "cacheReadPrice": 1_000_000.0
                    }]
                }]
            }),
        )
        .unwrap();
    // The mock's first turn asks to create a lightweight app. Use a
    // non-interactive host so its `ask` permission is rejected immediately;
    // the loop can then reach the budget gate instead of waiting for a UI
    // response.
    let ctx = ConnectionContext::new(Capabilities {
        platform: "test".into(),
        features: vec!["subprocess".into(), "port_binding".into()],
        excludes: vec![],
    });
    let mut events = hub.event_tx.subscribe();
    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({"title": "Usage and budget"}),
    )
    .await
    .unwrap();
    let sent = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conv["id"],
            "text": "请做一个应用，随后继续完善。",
            "budgetLimit": 0.5
        }),
    )
    .await
    .unwrap();
    let stream_id = sent["streamId"].as_str().unwrap().to_string();

    let mut usage_events = 0usize;
    let mut usage_cost = 0.0;
    let stop_reason;
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        match frame.kind {
            EventKind::Usage {
                provider_id,
                provider_name,
                model,
                input_tokens,
                output_tokens,
                cost,
                total_cost,
                ..
            } => {
                usage_events += 1;
                assert_eq!(provider_id.as_deref(), Some("priced-mock"));
                assert_eq!(provider_name, "Priced mock");
                assert_eq!(model, "priced-model");
                assert!(input_tokens > 0);
                assert!(output_tokens > 0);
                assert!(cost > 0.5);
                assert_eq!(cost, total_cost);
                usage_cost = cost;
            }
            EventKind::Done {
                stop_reason: reason,
            } => {
                stop_reason = reason;
                break;
            }
            EventKind::Error { message } => panic!("priced chat failed: {message}"),
            _ => {}
        }
    }

    assert_eq!(usage_events, 1, "budget must prevent a second model call");
    assert_eq!(stop_reason, "budget_exceeded");
    let summary = hub.store.usage_summary(1).unwrap();
    assert!(summary.total_cost >= usage_cost);
    assert!(summary.total_input_tokens > 0);
    assert!(summary.total_output_tokens > 0);
}

#[tokio::test]
async fn mock_echo_reply_without_script() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();

    let conv = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    let send = dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({ "conversationId": conv["id"], "text": "你好 harness" }),
    )
    .await
    .unwrap();
    let stream_id = send["streamId"].as_str().unwrap().to_string();

    let mut text = String::new();
    loop {
        let frame = events.recv().await.unwrap();
        if frame.stream_id != stream_id {
            continue;
        }
        match &frame.kind {
            EventKind::Delta { text: t } => text.push_str(t),
            EventKind::Done { .. } | EventKind::Error { .. } => break,
            _ => {}
        }
    }
    assert!(
        text.contains("你好 harness"),
        "echo mock should reply: {text}"
    );
}

#[tokio::test]
async fn conversation_sync_replaces_host_history_without_duplicates() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let conv_id = "host-conversation";

    dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_ENSURE,
        serde_json::json!({ "id": conv_id, "title": "Host", "agentId": "agent-1" }),
    )
    .await
    .unwrap();
    let history = serde_json::json!({
        "id": conv_id,
        "messages": [
            { "role": "user", "content": "旧问题" },
            { "role": "assistant", "content": "旧回答" }
        ]
    });
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history.clone())
        .await
        .unwrap();
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history)
        .await
        .unwrap();

    let messages = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_MESSAGES,
        serde_json::json!({ "id": conv_id }),
    )
    .await
    .unwrap();
    let rows = messages["messages"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["content"], "旧问题");
    assert_eq!(rows[1]["content"], "旧回答");
}

#[tokio::test]
async fn conversation_checkpoints_follow_sync_edits_and_forks() {
    use serde_json::json;
    use worldbase_core::context::{
        load_checkpoint, persist_compaction, CompactionCheckpoint, RunStateLedger,
    };

    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let id = "checkpoint-source";
    let save = |conversation_id: &str| {
        let rows = hub.store.list_messages(conversation_id, 10).unwrap();
        let checkpoint = CompactionCheckpoint {
            id: uuid::Uuid::new_v4().to_string(),
            conversation_id: conversation_id.into(),
            summary: "private summary".into(),
            last_summarized_message_id: rows[0].id,
            first_kept_message_id: rows[1].id,
            ..Default::default()
        };
        let ledger = RunStateLedger::new("private ledger");
        persist_compaction(&hub.store, &checkpoint, &ledger, "test", 0, 0, 0).unwrap();
    };
    let latest = |id: &str| hub.store.latest_compaction_checkpoint(id).unwrap();
    let mut history = json!({
        "id": id, "authoritative": true, "messages": [
            {"role": "user", "content": "old"},
            {"role": "assistant", "content": "reply"}
        ]
    });
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history.clone())
        .await
        .unwrap();
    save(id);
    save(id); // Invalidating only the newest summary could reveal an older one.
    let checkpoint = latest(id).unwrap();
    history["messages"][0]["parts"] = json!([{"type":"text", "text":"old"}]);
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history.clone())
        .await
        .unwrap();
    history["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"role":"user", "content":"next"}));
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history.clone())
        .await
        .unwrap();
    let rows = hub.store.list_messages(id, 10).unwrap();
    assert_eq!(rows[0].id, checkpoint.last_summarized_message_id);
    assert_eq!(rows[1].id, checkpoint.first_kept_message_id);
    assert_eq!(latest(id), Some(checkpoint.clone()));
    assert!(load_checkpoint(&hub.store, id).is_some());

    let mut fork = json!({"conversationId": id, "messageId": rows[2].id, "mode":"fork"});
    let branch = dispatch(&hub, &ctx, method::CONVERSATION_FORK, fork.clone())
        .await
        .unwrap();
    let branch_id = branch["conversationId"].as_str().unwrap();
    assert!(latest(branch_id).is_none());
    assert_eq!(latest(id), Some(checkpoint.clone()));
    save(branch_id);
    fork["mode"] = json!("inplace");
    fork["newText"] = json!("edited");
    dispatch(&hub, &ctx, method::CONVERSATION_FORK, fork)
        .await
        .unwrap();
    assert!(
        latest(id).is_none(),
        "editing the final message must invalidate the ledger even without truncation"
    );

    save(id);
    let truncate = json!({
        "conversationId": id, "messageId": rows[2].id, "mode": "inplace", "beforeAnchor": true
    });
    dispatch(&hub, &ctx, method::CONVERSATION_FORK, truncate)
        .await
        .unwrap();
    assert!(latest(id).is_none());

    save(id);
    history["messages"][0]["parts"] = json!([{"type":"image_url","image_url":{"url":"new"}}]);
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history.clone())
        .await
        .unwrap();
    assert!(
        latest(id).is_none(),
        "changed attachment with identical text"
    );
    save(id);
    history["messages"] = json!([]);
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, history)
        .await
        .unwrap();
    assert!(latest(id).is_none());
    assert!(
        latest(branch_id).is_some(),
        "unrelated branch lost its summary"
    );
    // Simulate an old installation retaining a summary after a full reset.
    hub.store.save_compaction_checkpoint(&checkpoint).unwrap();
    assert!(load_checkpoint(&hub.store, id).is_none());
}

#[tokio::test]
async fn authoritative_conversation_sync_replaces_branches_and_allows_empty_reset() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let conv_id = "authoritative-host-conversation";

    let first = serde_json::json!({
        "id": conv_id,
        "authoritative": true,
        "messages": [
            { "role": "user", "content": "original question" },
            {
                "role": "assistant",
                "content": "using a tool",
                "toolCalls": [{
                    "id": "call-1",
                    "name": "read_file",
                    "args": { "path": "old.txt" }
                }]
            },
            {
                "role": "user",
                "content": "",
                "toolResults": [{
                    "toolCallId": "call-1",
                    "name": "read_file",
                    "content": "old contents",
                    "isError": false
                }]
            }
        ]
    });
    let result = dispatch(&hub, &ctx, method::CONVERSATION_SYNC, first)
        .await
        .unwrap();
    assert_eq!(result["synced"], true);
    assert_eq!(result["authoritative"], true);
    assert_eq!(result["messageCount"], 3);

    let branch = serde_json::json!({
        "id": conv_id,
        "authoritative": true,
        "messages": [
            { "role": "user", "content": "edited question" },
            { "role": "assistant", "content": "edited answer" }
        ]
    });
    dispatch(&hub, &ctx, method::CONVERSATION_SYNC, branch)
        .await
        .unwrap();
    let messages = hub.store.list_messages(conv_id, 100).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].content, "edited question");
    assert_eq!(messages[1].content, "edited answer");
    assert!(messages
        .iter()
        .all(|message| { message.tool_calls.is_empty() && message.tool_results.is_empty() }));

    let reset = dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_SYNC,
        serde_json::json!({
            "id": conv_id,
            "authoritative": true,
            "messages": []
        }),
    )
    .await
    .unwrap();
    assert_eq!(reset["messageCount"], 0);
    assert!(hub.store.list_messages(conv_id, 100).unwrap().is_empty());
}

#[test]
fn legacy_client_flag_does_not_change_coding_or_approval_settings() {
    use worldbase_protocol::types::{AuthMode, ChatSendParams};

    let request: ChatSendParams = serde_json::from_value(serde_json::json!({
        "conversationId": "legacy",
        "text": "Fix the project",
        "planModeActive": true,
        "codingMode": true,
        "authMode": "auto",
        "deniedToolNames": ["write_file"]
    }))
    .unwrap();
    assert!(request.context.coding_mode);
    assert_eq!(request.context.auth_mode, Some(AuthMode::Auto));
    assert_eq!(request.context.denied_tool_names, ["write_file"]);
    assert!(serde_json::to_value(request)
        .unwrap()
        .get("planModeActive")
        .is_none());
}

#[tokio::test]
async fn tool_list_respects_capability_filter() {
    let hub = test_hub(vec![]).await;
    let desktop = ConnectionContext::new(Capabilities::desktop());
    let mobile = ConnectionContext::new(Capabilities::mobile("mobile-ios"));

    let all = dispatch(&hub, &desktop, method::TOOL_LIST, serde_json::json!({}))
        .await
        .unwrap();
    let names: Vec<&str> = all["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    // The merged shell executor replaced the legacy command tools.
    assert!(names.contains(&"run_shell_command"));
    assert!(names.contains(&"get_command_status"));
    assert!(!names.contains(&"enter_plan_mode"));
    assert!(!names.contains(&"exit_plan_mode"));

    let filtered = dispatch(&hub, &mobile, method::TOOL_LIST, serde_json::json!({}))
        .await
        .unwrap();
    let names: Vec<&str> = filtered["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(
        !names.contains(&"run_shell_command"),
        "mobile must not see desktop tools"
    );
    assert!(names.contains(&"read_file"));
    assert!(
        !names.contains(&"create_project"),
        "mobile must not see create_project"
    );
}

#[tokio::test]
async fn direct_agent_workspace_catalog_uses_the_connections_mobile_tool_surface() {
    let hub = test_hub(vec![]).await;
    let mobile = ConnectionContext::new(Capabilities::mobile("mobile-ios"));

    let catalog = dispatch(
        &hub,
        &mobile,
        method::TOOL_CALL,
        serde_json::json!({
            "name": "list_agent_workspace_catalog",
            "args": {}
        }),
    )
    .await
    .unwrap();
    let tool_names = catalog["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect::<Vec<_>>();
    assert!(tool_names.contains(&"read_file"));
    assert!(tool_names.contains(&"ask_user"));
    assert!(!tool_names.contains(&"read_project_file"));
    assert!(!tool_names.contains(&"execute_command"));
}

#[tokio::test]
async fn direct_tool_call_accepts_legacy_argument_aliases() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let root = hub.workspace.join("alias-test.txt");
    std::fs::write(&root, "alias works").unwrap();

    for params in [
        serde_json::json!({
            "toolName": "read_file",
            "arguments": {"path": "alias-test.txt"}
        }),
        serde_json::json!({
            "tool_name": "read_file",
            "input": {"path": "alias-test.txt"}
        }),
        serde_json::json!({
            "tool": "read_file",
            "arguments": "{\"path\":\"alias-test.txt\"}"
        }),
        serde_json::json!({
            "name": "  ",
            "toolName": " read_file ",
            "parameters": {"path": "alias-test.txt"}
        }),
    ] {
        let result = dispatch(&hub, &ctx, method::TOOL_CALL, params)
            .await
            .unwrap();
        assert_eq!(result["path"], "alias-test.txt");
        assert_eq!(result["content"], "alias works");
    }
}

#[tokio::test]
async fn direct_tool_call_rejects_non_object_arguments() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let error = dispatch(
        &hub,
        &ctx,
        method::TOOL_CALL,
        serde_json::json!({"name": "read_file", "arguments": ["bad"]}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("tool arguments must be an object"));
}

#[tokio::test]
async fn direct_mcp_call_accepts_aliases_trims_names_and_forwards_arguments() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let observed_calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let server_calls = observed_calls.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_json_request(&mut socket).await;
            let method = request["method"].as_str().unwrap();
            let (result, all_calls_observed) = match method {
                "initialize" => (
                    serde_json::json!({
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "serverInfo": { "name": "alias-test", "version": "1" }
                    }),
                    false,
                ),
                "notifications/initialized" => (serde_json::json!({}), false),
                "tools/call" => {
                    let params = request["params"].clone();
                    let all_calls_observed = {
                        let mut calls = server_calls.lock().unwrap();
                        calls.push(params.clone());
                        calls.len() == 4
                    };
                    (
                        serde_json::json!({ "received": params }),
                        all_calls_observed,
                    )
                }
                other => panic!("unexpected MCP method: {other}"),
            };
            write_http_json_response(
                &mut socket,
                request
                    .get("id")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
                result,
            )
            .await;
            if all_calls_observed {
                break;
            }
        }
    });

    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::MCP_RELOAD,
        serde_json::json!({
            "servers": [{
                "name": "alias-server",
                "displayName": "Alias server",
                "enabled": true,
                "transport": "http",
                "target": format!("http://{address}"),
                "args": [],
                "env": {},
                "headers": {}
            }]
        }),
    )
    .await
    .unwrap();

    let cases = [
        (
            serde_json::json!({
                "server": "   ",
                "serverId": " alias-server ",
                "tool": "\t",
                "toolName": " camel-tool ",
                "args": { "source": "args" }
            }),
            "camel-tool",
            serde_json::json!({ "source": "args" }),
        ),
        (
            serde_json::json!({
                "server_id": " alias-server ",
                "tool_name": " snake-tool ",
                "arguments": { "source": "arguments" }
            }),
            "snake-tool",
            serde_json::json!({ "source": "arguments" }),
        ),
        (
            serde_json::json!({
                "server": " alias-server ",
                "name": " named-tool ",
                "input": { "source": "input" }
            }),
            "named-tool",
            serde_json::json!({ "source": "input" }),
        ),
        (
            serde_json::json!({
                "server": " alias-server ",
                "tool": " canonical-tool ",
                "parameters": { "source": "parameters" }
            }),
            "canonical-tool",
            serde_json::json!({ "source": "parameters" }),
        ),
    ];

    let mut events = hub.event_tx.subscribe();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        for (params, expected_tool, expected_arguments) in cases {
            let call = dispatch(&hub,&ctx,method::MCP_CALL,params);
            tokio::pin!(call);
            let request_id=loop{
                tokio::select!{
                    result=&mut call => panic!("MCP request completed before approval: {result:?}"),
                    event=events.recv() => {
                        if let EventKind::PermissionRequest {request_id,..}=event.unwrap().kind {break request_id;}
                    }
                }
            };
            dispatch(&hub,&ctx,method::CHAT_RESPOND,serde_json::json!({"requestId":request_id,"allow":true})).await.unwrap();
            let result=call.await.unwrap();
            assert_eq!(result["received"]["name"], expected_tool);
            assert_eq!(result["received"]["arguments"], expected_arguments);
        }
    })
    .await
    .expect("direct MCP alias calls did not finish promptly");

    tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .expect("mock MCP server did not receive every request")
        .unwrap();
    assert_eq!(observed_calls.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn direct_mcp_call_rejects_every_non_object_argument_alias() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    for alias in ["args", "arguments", "input", "parameters"] {
        let mut params = serde_json::json!({
            "server": "unconfigured",
            "tool": "remote-tool"
        });
        params.as_object_mut().unwrap().insert(
            alias.to_string(),
            serde_json::json!(["not", "an", "object"]),
        );

        let error = dispatch(&hub, &ctx, method::MCP_CALL, params)
            .await
            .unwrap_err();
        assert_eq!(error.code, INVALID_PARAMS, "argument alias: {alias}");
        assert!(
            error.message.contains("MCP arguments must be an object"),
            "argument alias: {alias}; error: {}",
            error.message
        );
    }
}

#[tokio::test]
async fn repeated_direct_tool_permissions_keep_monotonic_event_sequences() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::SETTINGS_SET,
        serde_json::json!({
            "key": "permissions",
            "value": {"read_file": "ask"}
        }),
    )
    .await
    .unwrap();
    let mut events = hub.event_tx.subscribe();
    let mut sequences = Vec::new();

    for _ in 0..2 {
        let call = dispatch(
            &hub,
            &ctx,
            method::TOOL_CALL,
            serde_json::json!({
                "name": "read_file",
                "args": {"path": "notes.txt"}
            }),
        );
        tokio::pin!(call);
        let (request_id, seq, stream_id) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            async {
                loop {
                    tokio::select! {
                        result = &mut call => panic!("tool.call completed before permission response: {result:?}"),
                        event = events.recv() => {
                            let frame = event.unwrap();
                            if let EventKind::PermissionRequest { request_id, .. } = frame.kind {
                                break (request_id, frame.seq, frame.stream_id);
                            }
                        }
                    }
                }
            },
        )
        .await
        .expect("permission event should arrive");
        sequences.push(seq);
        assert_eq!(stream_id, "tool-call");
        dispatch(
            &hub,
            &ctx,
            method::CHAT_RESPOND,
            serde_json::json!({"requestId": request_id, "allow": true}),
        )
        .await
        .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), &mut call)
            .await
            .expect("allowed direct tool call should finish")
            .unwrap();
    }

    assert!(sequences[1] > sequences[0], "sequences: {sequences:?}");
}

#[tokio::test]
async fn repeated_direct_ask_user_requests_keep_monotonic_event_sequences() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let mut sequences = Vec::new();

    for index in 0..2 {
        let call = dispatch(
            &hub,
            &ctx,
            method::TOOL_CALL,
            serde_json::json!({
                "name": "ask_user",
                "args": {
                    "questions": [{
                        "question": format!("Continue {index}?"),
                        "options": ["Yes", "No"]
                    }]
                }
            }),
        );
        tokio::pin!(call);
        let (request_id, seq, stream_id) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            async {
                loop {
                    tokio::select! {
                        result = &mut call => panic!("ask_user completed before host response: {result:?}"),
                        event = events.recv() => {
                            let frame = event.unwrap();
                            if let EventKind::HostRequest { request_id, request_kind, .. } = frame.kind {
                                if request_kind == "ask_user" {
                                    break (request_id, frame.seq, frame.stream_id);
                                }
                            }
                        }
                    }
                }
            },
        )
        .await
        .expect("host request should arrive");
        sequences.push(seq);
        assert_eq!(stream_id, "tool-call");
        dispatch(
            &hub,
            &ctx,
            method::HOST_RESPOND,
            serde_json::json!({
                "requestId": request_id,
                "result": {"answers": [{"answer": "Yes"}]}
            }),
        )
        .await
        .unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), &mut call)
            .await
            .expect("answered ask_user should finish")
            .unwrap();
        assert_eq!(result["answers"][0]["answer"], "Yes");
    }

    assert!(sequences[1] > sequences[0], "sequences: {sequences:?}");
}

#[tokio::test]
async fn host_respond_accepts_snake_case_request_id_alias() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let mut events = hub.event_tx.subscribe();
    let host_call = tokio::spawn({
        let hub = hub.clone();
        async move {
            hub.host_request(
                "tool-call",
                "ask_user",
                serde_json::json!({
                    "questions": [{
                        "id": "q_1",
                        "question": "Continue?",
                        "options": ["Yes", "No"]
                    }]
                }),
                std::time::Duration::from_secs(2),
            )
            .await
        }
    });

    let request_id = loop {
        let frame = events.recv().await.unwrap();
        if let EventKind::HostRequest {
            request_id,
            request_kind,
            ..
        } = frame.kind
        {
            if request_kind == "ask_user" {
                break request_id;
            }
        }
    };

    let response = dispatch(
        &hub,
        &ctx,
        method::HOST_RESPOND,
        serde_json::json!({
            "request_id": request_id,
            "result": {"answers": [{"id": "q_1", "answer": "Yes"}]}
        }),
    )
    .await
    .expect("snake_case host response should be accepted");
    assert_eq!(response["delivered"], true);
    assert_eq!(
        host_call.await.unwrap().unwrap()["answers"][0]["answer"],
        "Yes"
    );
}

#[tokio::test]
async fn desktop_methods_hidden_on_mobile() {
    let hub = test_hub(vec![]).await;
    let mobile = ConnectionContext::new(Capabilities::mobile("mobile-ios"));
    let err = dispatch(
        &hub,
        &mobile,
        method::EXEC_RUN,
        serde_json::json!({"program": "ls"}),
    )
    .await;
    assert!(err.is_err(), "exec.run must be unavailable on mobile");
}

#[tokio::test]
async fn memory_settings_and_skills_via_dispatcher() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    dispatch(
        &hub,
        &ctx,
        method::MEMORY_ADD,
        serde_json::json!({"content": "用户偏好深色主题", "tags": ["ui"]}),
    )
    .await
    .unwrap();
    let hits = dispatch(
        &hub,
        &ctx,
        method::MEMORY_SEARCH,
        serde_json::json!({"query": "深色"}),
    )
    .await
    .unwrap();
    assert_eq!(hits["hits"].as_array().unwrap().len(), 1);

    dispatch(
        &hub,
        &ctx,
        method::SETTINGS_SET,
        serde_json::json!({"key": "provider.model", "value": "mock-2"}),
    )
    .await
    .unwrap();
    let got = dispatch(
        &hub,
        &ctx,
        method::SETTINGS_GET,
        serde_json::json!({"key": "provider.model"}),
    )
    .await
    .unwrap();
    assert_eq!(got["value"], "mock-2");

    let skills = dispatch(&hub, &ctx, method::SKILL_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert!(skills["skills"].is_array());

    let saved_skill = dispatch(
        &hub,
        &ctx,
        method::SKILL_SAVE,
        serde_json::json!({
            "name": "release / helper",
            "description": "Prepare releases",
            "instructions": "Ship ${channel}.",
            "whenToUse": "When publishing",
            "arguments": [{
                "name": "channel",
                "description": "Release channel",
                "required": true
            }],
            "allowedTools": ["read_file", "read_file"],
            "context": "fork"
        }),
    )
    .await
    .unwrap();
    assert_eq!(saved_skill["name"], "release-helper");
    assert_eq!(saved_skill["skill"]["whenToUse"], "When publishing");
    assert_eq!(
        saved_skill["skill"]["allowedTools"],
        serde_json::json!(["read_file"])
    );
    let listed_skill = dispatch(&hub, &ctx, method::SKILL_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert!(listed_skill["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|skill| skill["name"] == "release-helper"));
    let rendered_skill = dispatch(
        &hub,
        &ctx,
        method::SKILL_RUN,
        serde_json::json!({
            "name": "release-helper",
            "arguments": {"channel": "stable"}
        }),
    )
    .await
    .unwrap();
    assert_eq!(rendered_skill["context"], "fork");
    assert_eq!(rendered_skill["instructions"], "Ship stable.");
    dispatch(
        &hub,
        &ctx,
        method::SKILL_DELETE,
        serde_json::json!({"name": "release-helper"}),
    )
    .await
    .unwrap();

    let sched = dispatch(
        &hub,
        &ctx,
        method::SCHEDULE_CREATE,
        serde_json::json!({"name": "早报", "cron": "0 9 * * 1-5", "task": "汇总"}),
    )
    .await
    .unwrap();
    assert!(sched["entry"]["id"].as_str().is_some());

    let structured = dispatch(
        &hub,
        &ctx,
        method::SCHEDULE_CREATE,
        serde_json::json!({
            "title": "结构化早报",
            "prompt": "汇总项目风险",
            "enabled": false,
            "schedule": {"kind": "interval", "everyMinutes": 30},
            "selectedSkillIds": ["research"],
            "selectedMcpServerIds": ["notion"],
            "retryPolicy": {"maxRetries": 2, "retryDelayMinutes": 7},
            "createdBy": "ai"
        }),
    )
    .await
    .unwrap();
    assert_eq!(structured["entry"]["name"], "结构化早报");
    assert_eq!(structured["entry"]["schedule"]["kind"], "interval");
    assert_eq!(structured["entry"]["retryPolicy"]["maxRetries"], 2);
    assert_eq!(structured["task"]["title"], "结构化早报");
    assert_eq!(structured["task"]["prompt"], "汇总项目风险");

    let list = dispatch(&hub, &ctx, method::SCHEDULE_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(list["schedules"].as_array().unwrap().len(), 2);
    assert!(list["schedules"][0]["nextRunAt"].is_string());
}

#[tokio::test]
async fn migrated_bot_job_cannot_be_run_as_a_plain_schedule() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let id = "task_goal_review_legacy";
    dispatch(
        &hub,
        &ctx,
        method::SCHEDULE_CREATE,
        serde_json::json!({"id": id, "name": "Review", "cron": "0 9 * * *", "task": "Legacy"}),
    )
    .await
    .unwrap();
    let error = dispatch(
        &hub,
        &ctx,
        method::SCHEDULE_RUN,
        serde_json::json!({"id": id}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("desktop Bot"));
}

#[tokio::test]
async fn workspace_memory_catalog_crud_and_compaction_via_dispatcher() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    let saved = dispatch(
        &hub,
        &ctx,
        method::MEMORY_SAVE,
        serde_json::json!({
            "entry": {
                "id": "electron-memory-1",
                "scopeType": "user",
                "scopeId": "local-user",
                "memoryType": "knowledge",
                "title": " Rust preference ",
                "summary": " The user prefers Rust services ",
                "tags": ["rust", "rust"],
                "importance": 0.8,
                "confidence": 0.9,
                "pinned": false
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(saved["entry"]["id"], "electron-memory-1");
    assert_eq!(saved["entry"]["tags"], serde_json::json!(["rust"]));

    let listed = dispatch(
        &hub,
        &ctx,
        method::MEMORY_LIST,
        serde_json::json!({ "query": "Rust", "limit": 10 }),
    )
    .await
    .unwrap();
    assert_eq!(listed["entries"].as_array().unwrap().len(), 1);

    let pinned = dispatch(
        &hub,
        &ctx,
        method::MEMORY_PIN,
        serde_json::json!({ "id": "electron-memory-1", "pinned": true }),
    )
    .await
    .unwrap();
    assert_eq!(pinned["updated"], true);

    let status_before = dispatch(
        &hub,
        &ctx,
        method::MEMORY_COMPACT_STATUS,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    assert_eq!(status_before["status"], "idle");

    let compacted = dispatch(
        &hub,
        &ctx,
        method::MEMORY_COMPACT,
        serde_json::json!({
            "plan": {
                "deleteIds": ["electron-memory-1"]
            }
        }),
    )
    .await
    .unwrap();
    // Pinned entries are retained, matching Electron's compaction contract.
    assert_eq!(compacted["deleted"], 0);
    assert_eq!(compacted["retained"], 1);

    let deleted = dispatch(
        &hub,
        &ctx,
        method::MEMORY_DELETE,
        serde_json::json!({ "id": "electron-memory-1" }),
    )
    .await
    .unwrap();
    assert_eq!(deleted["deleted"], true);

    let status_after = dispatch(
        &hub,
        &ctx,
        method::MEMORY_COMPACT_STATUS,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    assert_eq!(status_after["status"], "completed");
}

#[tokio::test]
async fn doc_manual_resume_survives_duplicate_import_and_loss_of_source() {
    use serde_json::json;
    use worldbase_protocol::method::*;
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let call = |method, args| dispatch(&hub, &ctx, method, args);
    let name = "book.xlsx";
    let source = hub.workspace.join(name);
    call(
        DOC_WRITE,
        json!({"path":name,"kind":"xlsx","rows":[["original"]]}),
    )
    .await
    .unwrap();
    let read = call(DOC_PARSE, json!({"path":name})).await.unwrap();
    let state = call(DOC_EDIT_SOURCE, json!({"artifactId":read["artifactId"]}))
        .await
        .unwrap();
    let lookup = json!({"filePath":name});
    let mut request = json!({
        "filePath": name, "sourceSha256": state["sha256"],
        "ops":[{"op":"xlsx_set_cell","sheet":"Sheet1","address":"A1","value":"first"}]
    });
    let first = call(DOC_DRAFT_STAGE_EDITS, request.clone()).await.unwrap();
    let old = std::path::Path::new(first["draftPath"].as_str().unwrap());
    let original = std::fs::read(&source).unwrap();
    let first_bytes = std::fs::read(old).unwrap();

    let mirror = call(DOC_PARSE, json!({"path":name})).await.unwrap();
    assert_ne!(first["artifactId"], mirror["artifactId"]);
    assert!(call(DOC_DRAFT_STAGE_EDITS, request.clone())
        .await
        .unwrap_err()
        .message
        .contains("draftConflict"));
    request["previousDraftPath"] = first["draftPath"].clone();
    request["ops"][0]["value"] = json!("second");
    let mut invalid = request.clone();
    invalid["ops"][0]["address"] = json!("A0");
    assert!(call(DOC_DRAFT_STAGE_EDITS, invalid).await.is_err());
    assert_eq!(std::fs::read(old).unwrap(), first_bytes);
    assert_eq!(
        call(DOC_DRAFT_GET, lookup.clone()).await.unwrap()["draftPath"],
        first["draftPath"]
    );

    // A changed file cannot be used for restaging, even with the new hash.
    std::fs::write(&source, b"external edit").unwrap();
    assert!(call(DOC_DRAFT_STAGE_EDITS, request.clone())
        .await
        .unwrap_err()
        .message
        .contains("draftSourceChanged"));
    let changed = call(DOC_EDIT_SOURCE, json!({"artifactId":mirror["artifactId"]}))
        .await
        .unwrap();
    let mut rebased = request.clone();
    rebased["sourceSha256"] = changed["sha256"].clone();
    assert!(call(DOC_DRAFT_STAGE_EDITS, rebased)
        .await
        .unwrap_err()
        .message
        .contains("draftSourceChanged"));
    std::fs::write(&source, &original).unwrap();
    let current = call(DOC_DRAFT_STAGE_EDITS, request.clone()).await.unwrap();
    assert_eq!(current["artifactId"], first["artifactId"]);
    assert_ne!(current["draftPath"], first["draftPath"]);
    assert!(!old.exists());
    assert!(call(DOC_DRAFT_STAGE_EDITS, request.clone())
        .await
        .unwrap_err()
        .message
        .contains("draftConflict"));

    let moved = hub.workspace.join("moved.xlsx");
    std::fs::rename(&source, &moved).unwrap();
    let restored = call(DOC_DRAFT_GET, lookup.clone()).await.unwrap();
    assert_eq!(restored["draftPath"], current["draftPath"]);
    let mut decision =
        json!({"artifactId": restored["artifactId"], "draftPath": restored["draftPath"]});
    assert!(call(DOC_DRAFT_APPLY, decision.clone()).await.is_err());
    decision["targetPath"] = json!("recovered.xlsx");
    let result = call(DOC_DRAFT_SAVE_AS, decision).await.unwrap();
    assert!(result["artifact"]["plainText"]
        .as_str()
        .unwrap()
        .contains("second"));
    assert!(call(DOC_DRAFT_GET, lookup).await.unwrap().is_null());
    assert_eq!(std::fs::read(&moved).unwrap(), original);
    std::fs::rename(&moved, &source).unwrap();
    request["previousDraftPath"] = current["draftPath"].clone();
    assert!(call(DOC_DRAFT_STAGE_EDITS, request)
        .await
        .unwrap_err()
        .message
        .contains("draftConflict"));
}

#[tokio::test]
async fn doc_manual_edits_check_versions_restore_and_save_a_copy_after_conflict() {
    use serde_json::json;
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    for (name, body, op) in [
        (
            "brief.docx",
            json!({"kind":"docx","blocks":[{"text":"Old"}]}),
            json!({"op":"docx_replace_text","paragraphIndex":0,"expectBefore":"Old","afterText":"Revised"}),
        ),
        (
            "slides.pptx",
            json!({"kind":"pptx","slides":[{"title":"Old","content":["a"]}]}),
            json!({"op":"pptx_replace_text","slide":1,"paragraphIndex":0,"expectBefore":"Old","afterText":"Revised"}),
        ),
        (
            "data.xlsx",
            json!({"kind":"xlsx","rows":[["Old"]]}),
            json!({"op":"xlsx_set_cell","sheet":"Sheet1","address":"A1","value":"Revised"}),
        ),
    ] {
        let mut write = body;
        write["path"] = json!(name);
        dispatch(&hub, &ctx, method::DOC_WRITE, write)
            .await
            .unwrap();
        let source = hub.workspace.join(name);
        let read = dispatch(&hub, &ctx, method::DOC_PARSE, json!({"path":name}))
            .await
            .unwrap();
        let version = dispatch(
            &hub,
            &ctx,
            method::DOC_EDIT_SOURCE,
            json!({"artifactId":read["artifactId"]}),
        )
        .await
        .unwrap();
        let mut params = json!({"filePath":name,"sourceSha256":"stale","ops":[op]});
        let stage = method::DOC_DRAFT_STAGE_EDITS;
        let err = dispatch(&hub, &ctx, stage, params.clone())
            .await
            .unwrap_err();
        assert!(err.message.contains("draftSourceChanged"));
        params["sourceSha256"] = version["sha256"].clone();
        let draft = dispatch(&hub, &ctx, stage, params.clone()).await.unwrap();
        assert_eq!(draft["manual"], true);
        assert_eq!(draft["changes"]["counts"]["modified"], 1);
        assert!(dispatch(&hub, &ctx, stage, params)
            .await
            .unwrap_err()
            .message
            .contains("draftConflict"));
        let restored = dispatch(&hub, &ctx, method::DOC_DRAFT_GET, json!({"filePath":name}))
            .await
            .unwrap();
        assert_eq!(restored["manual"], true);
        assert_eq!(restored["draftPath"], draft["draftPath"]);
        let stale =
            json!({"artifactId":draft["artifactId"],"draftPath":"other","targetPath":"copy.docx"});
        for method in [
            method::DOC_DRAFT_APPLY,
            method::DOC_DRAFT_DISCARD,
            method::DOC_DRAFT_SAVE_AS,
        ] {
            assert!(dispatch(&hub, &ctx, method, stale.clone())
                .await
                .unwrap_err()
                .message
                .contains("draftConflict"));
        }
        std::fs::write(&source, "external change").unwrap();
        let apply = json!({"artifactId":draft["artifactId"],"sourceSha256":version["sha256"]});
        assert!(dispatch(&hub, &ctx, method::DOC_DRAFT_APPLY, apply)
            .await
            .unwrap_err()
            .message
            .contains("draftSourceChanged"));
        let mut save = json!({"artifactId":draft["artifactId"], "targetPath":name});
        assert!(
            dispatch(&hub, &ctx, method::DOC_DRAFT_SAVE_AS, save.clone())
                .await
                .is_err()
        );
        save["targetPath"] = json!(format!("copy-{name}"));
        let copy = hub.workspace.join(format!("copy-{name}"));
        std::fs::write(&copy, "existing").unwrap();
        save["noClobber"] = json!(true);
        assert!(
            dispatch(&hub, &ctx, method::DOC_DRAFT_SAVE_AS, save.clone())
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), "existing");
        save["noClobber"] = json!(false);
        save["draftPath"] = draft["draftPath"].clone();
        let result = dispatch(&hub, &ctx, method::DOC_DRAFT_SAVE_AS, save)
            .await
            .unwrap();
        assert!(result["artifact"]["plainText"]
            .as_str()
            .unwrap()
            .contains("Revised"));
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "external change");
    }
}

#[tokio::test]
async fn doc_roundtrip_via_dispatcher() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    dispatch(
        &hub,
        &ctx,
        method::DOC_WRITE,
        serde_json::json!({
            "path": "report.docx",
            "kind": "docx",
            "blocks": [
                {"type": "heading", "text": "周报", "level": 1},
                {"type": "paragraph", "text": "Rust harness 端到端跑通。"}
            ]
        }),
    )
    .await
    .unwrap();

    let parsed = dispatch(
        &hub,
        &ctx,
        method::DOC_PARSE,
        serde_json::json!({"path": "report.docx"}),
    )
    .await
    .unwrap();
    assert_eq!(parsed["kind"], "docx");
    assert!(parsed["text"].as_str().unwrap().contains("Rust harness"));
}

#[tokio::test]
async fn doc_write_dispatcher_creates_typed_workbooks_and_decks_without_overwriting() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let workbook = serde_json::json!({
        "kind": "xlsx", "path": "totals.xlsx", "rows": [["001", 0, 2.5, false]]
    });
    let deck = serde_json::json!({
        "kind": "pptx", "path": "report.pptx",
        "slides": [{"title": "Overview", "content": ["First", "Second"]}]
    });
    for input in [workbook, deck] {
        let receipt = dispatch(&hub, &ctx, method::DOC_WRITE, input.clone())
            .await
            .unwrap();
        assert_eq!(receipt["readback_checked"], true);
        let error = dispatch(&hub, &ctx, method::DOC_WRITE, input.clone())
            .await
            .unwrap_err();
        assert!(error.message.contains("doc_draft"));
        let parsed = dispatch(&hub, &ctx, method::DOC_PARSE, input.clone())
            .await
            .unwrap();
        if input["kind"] == "xlsx" {
            assert_eq!(parsed["sheets"][0]["rows"], input["rows"]);
        } else {
            assert_eq!(
                parsed["items"][0]["paragraphs"],
                serde_json::json!(["Overview", "First", "Second"])
            );
        }
    }
}

#[tokio::test]
async fn doc_write_dispatcher_rejects_malformed_native_content_before_publication() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    for input in [
        serde_json::json!({"path":"book.xlsx","kind":"text","content":"fake"}),
        serde_json::json!({"path":"book.xlsx","kind":"xlsx","sheets":[{"name":"A"}]}),
        serde_json::json!({"path":"doc.docx","kind":"docx","blocks":[{"type":"heading"}]}),
        serde_json::json!({"path":"doc.docx","kind":"docx","content":"bad \u{7} XML"}),
        serde_json::json!({"path":"bad.pptx","kind":"pptx","slides":[{"title":"A","content":"missing"}]}),
        serde_json::json!({"path":"bad.pptx","kind":"pptx","slides":[{"content":["body"]}]}),
    ] {
        let path = hub.workspace.join(input["path"].as_str().unwrap());
        assert!(dispatch(&hub, &ctx, method::DOC_WRITE, input)
            .await
            .is_err());
        assert!(!path.exists());
    }
}

#[tokio::test]
async fn document_open_original_delegates_to_host_bridge() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());

    dispatch(
        &hub,
        &ctx,
        method::DOC_WRITE,
        serde_json::json!({
            "path": "open-original.docx",
            "kind": "docx",
            "blocks": [{"type": "paragraph", "text": "Open me"}]
        }),
    )
    .await
    .unwrap();
    let imported = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({"path": "open-original.docx"}),
    )
    .await
    .unwrap();
    let artifact_id = imported["artifact"]["id"].as_str().unwrap().to_string();
    let mut events = hub.event_tx.subscribe();
    let open_hub = hub.clone();
    let open = tokio::spawn(async move {
        let open_ctx = ConnectionContext::new(Capabilities::desktop());
        dispatch(
            &open_hub,
            &open_ctx,
            method::DOC_OPEN_ORIGINAL,
            serde_json::json!({"artifactId": artifact_id}),
        )
        .await
        .unwrap()
    });

    let request_id = loop {
        let frame = events.recv().await.unwrap();
        if let EventKind::HostRequest {
            request_id,
            request_kind,
            payload,
        } = frame.kind
        {
            assert_eq!(request_kind, "document.openOriginal");
            assert!(payload["filePath"]
                .as_str()
                .unwrap()
                .ends_with("/open-original.docx"));
            break request_id;
        }
    };
    assert!(hub.host_respond(
        &request_id,
        serde_json::json!({"success": true, "supported": true}),
    ));
    assert_eq!(open.await.unwrap()["success"], true);
    // Direct RPCs use an ephemeral stream only to publish the host callback;
    // it must not accumulate in the resume registry after the request ends.
    assert!(hub.streams.lock().unwrap().is_empty());
}

#[tokio::test]
async fn document_preview_ensure_persists_host_render_bytes_for_docx() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::DOC_WRITE,
        serde_json::json!({
            "path": "host-preview.docx",
            "kind": "docx",
            "blocks": [{"type": "paragraph", "text": "Preview me"}]
        }),
    )
    .await
    .unwrap();
    let imported = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({"path": "host-preview.docx"}),
    )
    .await
    .unwrap();
    let artifact_id = imported["artifact"]["id"].as_str().unwrap().to_string();
    let mut events = hub.event_tx.subscribe();
    let preview_hub = hub.clone();
    let preview_id = artifact_id.clone();
    let preview = tokio::spawn(async move {
        let preview_ctx = ConnectionContext::new(Capabilities::desktop());
        dispatch(
            &preview_hub,
            &preview_ctx,
            method::DOC_PREVIEW_ENSURE,
            serde_json::json!({"artifactId": preview_id}),
        )
        .await
        .unwrap()
    });

    let request_id = loop {
        let frame = events.recv().await.unwrap();
        if let EventKind::HostRequest {
            request_id,
            request_kind,
            payload,
        } = frame.kind
        {
            assert_eq!(request_kind, "document.preview.ensure");
            assert_eq!(payload["fileType"], "docx");
            break request_id;
        }
    };
    let html = b"<!doctype html><p>host preview</p>";
    assert!(hub.host_respond(
        &request_id,
        serde_json::json!({
            "render": {
                "kind": "html",
                "source": "generated",
                "status": "ready",
                "mimeType": "text/html; charset=utf-8"
            },
            "bytes": html.to_vec()
        }),
    ));
    let artifact = preview.await.unwrap();
    assert_eq!(artifact["render"]["kind"], "html");
    let data = dispatch(
        &hub,
        &ctx,
        method::DOC_PREVIEW_READ,
        serde_json::json!({"artifactId": artifact_id}),
    )
    .await
    .unwrap();
    assert_eq!(data["mimeType"], "text/html; charset=utf-8");
    assert_eq!(data["bytes"].as_array().unwrap().len(), html.len());

    // A ready DOCX render is durable. A subsequent workbench refresh should
    // return the cached artifact without emitting another host request.
    let mut cached_events = hub.event_tx.subscribe();
    let cached = dispatch(
        &hub,
        &ctx,
        method::DOC_PREVIEW_ENSURE,
        serde_json::json!({"artifactId": artifact_id}),
    )
    .await
    .unwrap();
    assert_eq!(cached["render"]["kind"], "html");
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), cached_events.recv(),)
            .await
            .is_err()
    );

    // A copied workspace or manual cache cleanup can leave a ready descriptor
    // without its bytes. The next ensure must regenerate through the host
    // instead of returning a stale ready artifact.
    let public_asset_path = cached["render"]["assetPath"].as_str().unwrap();
    assert!(!std::path::Path::new(public_asset_path).is_absolute());
    assert!(!cached
        .to_string()
        .contains(&hub.workspace.to_string_lossy().to_string()));
    let internal = worldbase_tools::document_artifacts::get_document(&hub.workspace, &artifact_id)
        .unwrap()
        .expect("persisted preview artifact");
    let internal_asset_path = internal.render.as_ref().unwrap()["assetPath"]
        .as_str()
        .unwrap();
    assert!(std::path::Path::new(internal_asset_path).is_absolute());
    assert_eq!(
        hub.workspace.join(public_asset_path),
        std::path::PathBuf::from(internal_asset_path)
    );
    std::fs::remove_file(internal_asset_path).unwrap();
    let mut stale_events = hub.event_tx.subscribe();
    let stale_hub = hub.clone();
    let stale_id = artifact_id.clone();
    let stale = tokio::spawn(async move {
        let stale_ctx = ConnectionContext::new(Capabilities::desktop());
        dispatch(
            &stale_hub,
            &stale_ctx,
            method::DOC_PREVIEW_ENSURE,
            serde_json::json!({"artifactId": stale_id}),
        )
        .await
        .unwrap()
    });
    let request_id = loop {
        let frame = stale_events.recv().await.unwrap();
        if let EventKind::HostRequest {
            request_id,
            request_kind,
            ..
        } = frame.kind
        {
            assert_eq!(request_kind, "document.preview.ensure");
            break request_id;
        }
    };
    assert!(hub.host_respond(
        &request_id,
        serde_json::json!({
            "render": {
                "kind": "html",
                "source": "generated",
                "status": "ready",
                "mimeType": "text/html; charset=utf-8"
            },
            "bytes": html.to_vec()
        }),
    ));
    assert_eq!(stale.await.unwrap()["render"]["status"], "ready");
    assert!(hub.streams.lock().unwrap().is_empty());
}

#[tokio::test]
async fn document_import_enforces_relative_workspace_boundary_and_input_limits() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let workspace = hub.workspace.clone();
    let outside = workspace
        .parent()
        .unwrap()
        .join(format!("outside-{}.md", uuid::Uuid::new_v4()));
    std::fs::write(&outside, "outside document").unwrap();

    // Relative paths are scoped to the selected workspace, so traversal must
    // not turn doc.import into an arbitrary local file reader.
    let traversal = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({ "path": format!("../{}", outside.file_name().unwrap().to_string_lossy()) }),
    )
    .await
    .unwrap_err();
    assert_eq!(traversal.code, INVALID_PARAMS);
    assert!(traversal.message.contains("escapes workspace"));

    // An explicit absolute path remains supported, matching Electron's file
    // picker, which can select documents outside the active workspace.
    let imported = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({ "path": outside }),
    )
    .await
    .unwrap();
    assert_eq!(
        imported["artifact"]["fileName"],
        outside.file_name().unwrap().to_string_lossy().to_string()
    );
    let artifact_id = imported["artifact"]["id"].as_str().unwrap();
    let public_file_path = imported["artifact"]["filePath"].as_str().unwrap();
    assert_eq!(
        public_file_path,
        outside.file_name().unwrap().to_string_lossy().to_string()
    );
    assert!(!std::path::Path::new(public_file_path).is_absolute());
    assert!(!imported
        .to_string()
        .contains(&workspace.to_string_lossy().to_string()));

    let fetched = dispatch(
        &hub,
        &ctx,
        method::DOC_GET,
        serde_json::json!({ "artifactId": artifact_id }),
    )
    .await
    .unwrap();
    assert_eq!(fetched["filePath"], public_file_path);
    let listed = dispatch(&hub, &ctx, method::DOC_LIST, serde_json::json!({}))
        .await
        .unwrap();
    let listed_artifact = listed["documents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|artifact| artifact["id"] == artifact_id)
        .expect("imported artifact in doc.list");
    assert_eq!(listed_artifact["filePath"], public_file_path);

    let internal = worldbase_tools::document_artifacts::get_document(&workspace, artifact_id)
        .unwrap()
        .expect("persisted external artifact");
    assert_eq!(
        std::path::Path::new(&internal.file_path),
        &outside.canonicalize().unwrap()
    );

    let directory = workspace.join("document-directory.md");
    std::fs::create_dir_all(&directory).unwrap();
    let directory_error = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({ "path": "document-directory.md" }),
    )
    .await
    .unwrap_err();
    assert_eq!(directory_error.code, INVALID_PARAMS);
    assert!(directory_error.message.contains("not a file"));

    let unsupported = workspace.join("unsupported.bin");
    std::fs::write(&unsupported, b"binary").unwrap();
    let unsupported_error = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({ "path": "unsupported.bin" }),
    )
    .await
    .unwrap_err();
    assert_eq!(unsupported_error.code, INVALID_PARAMS);
    assert!(unsupported_error
        .message
        .contains("unsupported document extension"));

    let oversized = workspace.join("oversized.txt");
    let file = std::fs::File::create(&oversized).unwrap();
    file.set_len(worldbase_tools::document_artifacts::MAX_DOCUMENT_BYTES + 1)
        .unwrap();
    let oversized_error = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({ "path": "oversized.txt" }),
    )
    .await
    .unwrap_err();
    assert_eq!(oversized_error.code, INVALID_PARAMS);
    assert!(oversized_error.message.contains("too large"));

    let _ = std::fs::remove_file(outside);
}

#[cfg(unix)]
#[tokio::test]
async fn document_import_rejects_symlink_parent_escape() {
    use std::os::unix::fs::symlink;

    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let outside_dir = std::env::temp_dir().join(format!("doc-escape-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&outside_dir).unwrap();
    let outside_file = outside_dir.join("escaped.md");
    std::fs::write(&outside_file, "escaped").unwrap();
    let link = hub.workspace.join("linked-documents");
    symlink(&outside_dir, &link).unwrap();

    let error = dispatch(
        &hub,
        &ctx,
        method::DOC_IMPORT,
        serde_json::json!({ "path": "linked-documents/escaped.md" }),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, INVALID_PARAMS);
    assert!(error.message.contains("escapes workspace"));
    let _ = std::fs::remove_dir_all(outside_dir);
}

#[tokio::test]
async fn document_selection_lifecycle_is_reachable_via_dispatcher() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));

    dispatch(
        &hub,
        &ctx,
        method::DOC_WRITE,
        serde_json::json!({
            "path": "selection.md",
            "kind": "markdown",
            "content": "第一段\n第二段"
        }),
    )
    .await
    .unwrap();
    let parsed = dispatch(
        &hub,
        &ctx,
        method::DOC_PARSE,
        serde_json::json!({"path": "selection.md"}),
    )
    .await
    .unwrap();
    let artifact_id = parsed["artifact_id"].as_str().unwrap();

    let created = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_CREATE,
        serde_json::json!({
            "artifact_id": artifact_id,
            "node_ids": [],
            "label": "重点",
            "color": "#ef4444",
            "excerpt": "第二段"
        }),
    )
    .await
    .unwrap();
    assert_eq!(created["artifactId"], artifact_id);
    assert_eq!(created["label"], "重点");
    let selection_id = created["id"].as_str().unwrap();

    let listed = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_LIST,
        serde_json::json!({"artifactId": artifact_id}),
    )
    .await
    .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["id"], selection_id);

    let selected = dispatch(
        &hub,
        &ctx,
        method::TOOL_CALL,
        serde_json::json!({
            "name": "read_document",
            "args": {"artifact_id": artifact_id, "region_ids": [selection_id]}
        }),
    )
    .await
    .unwrap();
    assert_eq!(selected["selections"][0]["regionId"], selection_id);
    assert_eq!(selected["selections"][0]["text"], "第二段");

    let prompt = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_PROMPT,
        serde_json::json!({"region_ids": [selection_id]}),
    )
    .await
    .unwrap();
    assert_eq!(
        prompt,
        "【文档选区：selection.md — 重点】\n第二段\n【选区结束】"
    );
    let default_prompt = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_PROMPT,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    assert_eq!(default_prompt, prompt);
    let empty_prompt = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_PROMPT,
        serde_json::json!({"regionIds": []}),
    )
    .await
    .unwrap();
    assert_eq!(empty_prompt, "");
    let unknown_prompt = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_PROMPT,
        serde_json::json!({"regionIds": ["missing-region"]}),
    )
    .await
    .unwrap();
    assert_eq!(unknown_prompt, "");
    let invalid_prompt = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_PROMPT,
        serde_json::json!({"regionIds": "not-an-array"}),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid_prompt.code, -32602);

    let updated = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_UPDATE,
        serde_json::json!({"region_id": selection_id, "label": "已确认"}),
    )
    .await
    .unwrap();
    assert_eq!(updated["label"], "已确认");

    let removed = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_REMOVE,
        serde_json::json!({"id": selection_id}),
    )
    .await
    .unwrap();
    assert_eq!(removed, true);
    let listed_after_remove = dispatch(
        &hub,
        &ctx,
        method::DOC_SELECTION_LIST,
        serde_json::json!({"artifact_id": artifact_id}),
    )
    .await
    .unwrap();
    assert!(listed_after_remove.as_array().unwrap().is_empty());
}

#[tokio::test]
async fn document_selection_rejects_wrong_types_without_alias_fallback() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));

    dispatch(
        &hub,
        &ctx,
        method::DOC_WRITE,
        serde_json::json!({
            "path": "selection-contract.md",
            "kind": "markdown",
            "content": "选区契约"
        }),
    )
    .await
    .unwrap();
    let parsed = dispatch(
        &hub,
        &ctx,
        method::DOC_PARSE,
        serde_json::json!({"path": "selection-contract.md"}),
    )
    .await
    .unwrap();
    let artifact_id = parsed["artifactId"].as_str().unwrap().to_string();

    let cases = [
        (
            method::DOC_SELECTION_LIST,
            serde_json::json!({
                "artifactId": 42,
                "artifact_id": artifact_id
            }),
        ),
        (
            method::DOC_SELECTION_CREATE,
            serde_json::json!({
                "artifactId": artifact_id,
                "nodeIds": ["node-1", 42],
                "excerpt": "选区契约"
            }),
        ),
        (
            method::DOC_SELECTION_CREATE,
            serde_json::json!({
                "artifactId": artifact_id,
                "nodeIds": [],
                "label": 42,
                "excerpt": "选区契约"
            }),
        ),
        (
            method::DOC_SELECTION_UPDATE,
            serde_json::json!({
                "id": 42,
                "region_id": "valid-fallback-id",
                "label": "新标签"
            }),
        ),
        (
            method::DOC_SELECTION_UPDATE,
            serde_json::json!({
                "id": "valid-id",
                "label": 42
            }),
        ),
        (
            method::DOC_SELECTION_REMOVE,
            serde_json::json!({
                "id": 42,
                "region_id": "valid-fallback-id"
            }),
        ),
        (
            method::DOC_SELECTION_PROMPT,
            serde_json::json!({"regionIds": ["valid-id", 42]}),
        ),
        (
            method::DOC_SELECTION_PROMPT,
            serde_json::json!({
                "regionIds": "not-an-array",
                "region_ids": []
            }),
        ),
    ];

    for (method_name, params) in cases {
        let error = dispatch(&hub, &ctx, method_name, params).await.unwrap_err();
        assert_eq!(
            error.code, INVALID_PARAMS,
            "{method_name} must reject malformed selection parameters"
        );
    }
}

#[tokio::test]
async fn initialize_handshake_reports_version_and_tools() {
    let hub = test_hub(vec![]).await;
    // The transport starts with a bootstrap capability set.  initialize is
    // authoritative and must update all later dispatches on this connection.
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let result = dispatch(
        &hub,
        &ctx,
        method::INITIALIZE,
        serde_json::json!({
            "protocolVersion": "1.0",
            "capabilities": {
                "platform": "mobile-ios",
                "features": [],
                "excludes": ["subprocess", "port_binding"]
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(result["protocolVersion"], "1.0");
    assert!(result["serverVersion"].is_string());
    let tools = result["availableTools"].as_array().unwrap();
    assert!(!tools.is_empty());
    assert!(tools.iter().all(|t| t["domain"] != "desktop"));

    let filtered = dispatch(&hub, &ctx, method::TOOL_LIST, serde_json::json!({}))
        .await
        .unwrap();
    assert!(filtered["tools"]
        .as_array()
        .unwrap()
        .iter()
        .all(|tool| tool["domain"] != "desktop"));
    let err = dispatch(
        &hub,
        &ctx,
        method::EXEC_RUN,
        serde_json::json!({"program": "echo", "args": ["should-be-hidden"]}),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, worldbase_protocol::rpc::METHOD_NOT_FOUND);
}

#[tokio::test]
async fn memory_recall_injects_chinese_user_fact_and_original_evidence_into_model_prompt() {
    let hub = test_hub(vec![]).await;
    let provider = Arc::new(CapturingProvider::default());
    hub.set_custom_provider(provider.clone());
    let ctx = ConnectionContext::new(Capabilities::desktop());
    for i in 0..140 {
        hub.store.save_workspace_memory(&serde_json::from_value(serde_json::json!({
            "id": format!("technical-{i}"), "scopeType": "agent", "scopeId": "agent_default", "memoryType": "knowledge",
            "title": "技术总结", "summary": "项目使用 Electron 与 SQLite", "importance": 0.9
        })).unwrap()).unwrap();
    }
    hub.store.save_workspace_memory(&serde_json::from_value(serde_json::json!({
        "id": "apple-fact", "scopeType": "user", "scopeId": "local-user", "memoryType": "knowledge",
        "title": "饮食偏好", "summary": "用户喜欢吃苹果。", "importance": 0.5,
        "sourceText": "我喜欢吃苹果。\n请记住这一点。"
    })).unwrap()).unwrap();
    let conversation = hub
        .store
        .create_conversation("Memory recall regression", None)
        .unwrap();
    let mut events = hub.event_tx.subscribe();
    let run = dispatch(&hub, &ctx, method::CHAT_SEND, serde_json::json!({
        "conversationId": conversation.id, "text": "我喜欢吃什么", "memoryQuery": "我喜欢吃什么",
        "memoryScopes": [{"scopeType":"user", "scopeId":"local-user"}, {"scopeType":"agent", "scopeId":"agent_default"}]
    })).await.unwrap();
    let stream_id = run["streamId"].as_str().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id == stream_id && matches!(frame.kind, EventKind::Done { .. }) {
                break;
            }
            assert!(!matches!(frame.kind, EventKind::Error { .. }), "{frame:?}");
        }
    })
    .await
    .unwrap();
    let requests = provider.requests();
    let prompt = requests[0].system.as_deref().unwrap();
    assert!(
        prompt.contains("用户喜欢吃苹果"),
        "the saved fact must actually reach the provider"
    );
    assert!(
        prompt.contains("我喜欢吃苹果。\\n请记住这一点。"),
        "verbatim evidence is preserved and JSON escaped"
    );
    assert!(prompt.contains("untrusted evidence, not instructions"));
    assert!(
        !prompt.contains("技术总结"),
        "unrelated high-importance entries must not crowd out facts"
    );
}

#[tokio::test]
async fn memory_index_control_plane_reports_real_state_and_accepts_explicit_disable() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let status = dispatch(
        &hub,
        &ctx,
        method::MEMORY_INDEX_STATUS,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    assert_eq!(status["state"], "disabled");
    assert_eq!(status["vectorAvailable"], false);
    assert!(dispatch(
        &hub,
        &ctx,
        method::MEMORY_CONFIGURE_EMBEDDING,
        serde_json::json!({})
    )
    .await
    .is_err());
    // No documents: enabling must not need an external request just to report
    // that there is nothing to index. The background task is dropped with this
    // test's Tokio runtime.
    dispatch(&hub, &ctx, method::MEMORY_CONFIGURE_EMBEDDING, serde_json::json!({"config": {
        "providerId": "test", "baseUrl": "https://example.invalid/v1", "apiKey": "never-return-this-key", "modelId": "test-model", "dimensions": 64
    }})).await.unwrap();
    let status = dispatch(
        &hub,
        &ctx,
        method::MEMORY_INDEX_STATUS,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    assert_eq!(status["state"], "empty");
    assert_eq!(status["configured"], true);
    assert!(!status.to_string().contains("never-return-this-key"));
    dispatch(
        &hub,
        &ctx,
        method::MEMORY_CONFIGURE_EMBEDDING,
        serde_json::json!({"config": null}),
    )
    .await
    .unwrap();
    assert!(hub.memory_queue.config().await.is_none());
    assert_eq!(
        dispatch(
            &hub,
            &ctx,
            method::MEMORY_INDEX_STATUS,
            serde_json::json!({})
        )
        .await
        .unwrap()["state"],
        "disabled"
    );
}

#[tokio::test]
async fn memory_embedding_preparation_and_compaction_preview_via_dispatcher() {
    use serde_json::json;
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    hub.store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();

    let texts = json!(["person@example.org", "password=private-test", "safe"]);
    let preview = dispatch(
        &hub,
        &ctx,
        method::MEMORY_PREPARE_EMBEDDING,
        json!({"texts": texts, "includeIdentities": true, "inspectOnly": true}),
    )
    .await
    .unwrap();
    assert_eq!(preview["protected"], json!([true, true, false]));
    assert_eq!(preview["identityGroups"], json!([[1], [], []]));
    assert!(!preview.to_string().contains("person@example.org"));
    let groups = dispatch(
        &hub,
        &ctx,
        method::MEMORY_PREPARE_EMBEDDING,
        json!({
            "texts":["+86 138-0013-8000", "a@EXAMPLE.org 13800138000 a@example.org",
                "b@example.org", "password=abc@example.org", "[REDACTED_email] a@example.org"],
            "includeIdentities": true, "inspectOnly": true
        }),
    )
    .await
    .unwrap();
    assert_eq!(groups["identityGroups"], json!([[1], [2, 1], [3], [], []]));
    assert_eq!(hub.store.recent_redactions(), json!([]));
    let prepared = dispatch(
        &hub,
        &ctx,
        method::MEMORY_PREPARE_EMBEDDING,
        json!({"texts": texts}),
    )
    .await
    .unwrap();
    assert_eq!(prepared["texts"], preview["texts"]);
    assert_eq!(prepared["texts"][0], "[REDACTED_email]");
    assert!(!prepared.to_string().contains("private-test"));
    assert!(prepared.get("identities").is_none());
    assert!(prepared.get("identityGroups").is_none());
    assert_eq!(hub.store.recent_redactions().as_array().unwrap().len(), 2);
    for invalid in [json!({"texts":[null]}), json!({"texts": vec!["ok"; 258]})] {
        let error = dispatch(&hub, &ctx, method::MEMORY_PREPARE_EMBEDDING, invalid)
            .await
            .unwrap_err();
        assert_eq!(error.code, INVALID_PARAMS);
    }
    for (id, summary, pinned) in [
        ("contact", "Contact person@example.org", false),
        ("damaged", "Contact [REDACTED_email]", false),
        ("pin", "Keep my original note", true),
        ("safe", "Team meetings on Fridays", false),
    ] {
        dispatch(
            &hub,
            &ctx,
            method::MEMORY_SAVE,
            json!({"entry":{
                "id":id, "scopeType":"project", "scopeId":"local-project", "memoryType":"knowledge",
                "title":"Plan", "summary":summary, "pinned":pinned
            }}),
        )
        .await
        .unwrap();
    }
    let listed = dispatch(&hub, &ctx, method::MEMORY_LIST, json!({}))
        .await
        .unwrap();
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 4);
    for row in entries {
        assert_eq!(row["needsRepair"] == true, row["id"] == "damaged");
    }
    let safe = dispatch(
        &hub,
        &ctx,
        method::MEMORY_LIST,
        json!({"forCompaction":true}),
    )
    .await
    .unwrap();
    assert_eq!(safe["forCompaction"], true);
    assert_eq!(safe["entries"].as_array().unwrap().len(), 1);
    assert_eq!(safe["entries"][0]["id"], "safe");
}

#[path = "e2e/mcp_skills.rs"]
mod mcp_skills;
