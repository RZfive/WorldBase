//! Exercise the desktop RPC boundary with real per-turn contexts. Capture
//! only the provider boundary, so no external model or user profile is used.
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use worldbase_core::dispatcher::{dispatch, ConnectionContext};
use worldbase_core::Hub;
use worldbase_protocol::{event::EventKind, method, types::Capabilities};
use worldbase_providers::{
    ChatOptions, ChunkStream, LlmMessage, LlmRole, LlmTool, Provider, StreamChunk, TokenUsage,
};

#[derive(Default)]
struct Prompt(Mutex<Option<String>>);

#[async_trait::async_trait]
impl Provider for Prompt {
    fn name(&self) -> &str {
        "memory-test"
    }
    fn model(&self) -> &str {
        "memory-test"
    }
    async fn chat_stream(
        &self,
        system: Option<&str>,
        _: Vec<LlmMessage>,
        _: Vec<LlmTool>,
        _: u32,
        _: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        self.0
            .lock()
            .unwrap()
            .get_or_insert_with(|| system.unwrap_or_default().to_owned());
        Ok(Box::pin(futures::stream::iter([Ok(
            StreamChunk::Completed {
                stop_reason: "stop".into(),
                assistant: LlmMessage::text(LlmRole::Assistant, "ok"),
                usage: TokenUsage::default(),
            },
        )])))
    }
}

async fn rpc(hub: &Arc<Hub>, route: &str, args: Value) -> Value {
    dispatch(
        hub,
        &ConnectionContext::new(Capabilities {
            platform: "electron".into(),
            ..Capabilities::desktop()
        }),
        route,
        args,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn only_the_companion_host_can_reconcile_or_fork_companion_history() {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&root.path().join("app.sqlite")).unwrap());
    let hub =
        Hub::new_with_plugins_root(root.path().into(), store, root.path().join("plugins")).unwrap();
    let id = " \tWb-Companion-owner ";
    let sync = json!({
        "id":id,"title":"Companion","listed":true,"authoritative":true,
        "messages":[{"role":"user","content":"private account overview"}]
    });
    rpc(&hub, method::CONVERSATION_SYNC, sync.clone()).await;
    let request = json!({"id":id});
    let rows = rpc(&hub, method::CONVERSATION_MESSAGES, request.clone()).await;
    assert_eq!(rows["messages"][0]["content"], "private account overview");
    let fork = json!({"conversationId":id,"messageId":rows["messages"][0]["id"]});
    for capabilities in [Capabilities::cli(), Capabilities::mobile("mobile-ios")] {
        let client = ConnectionContext::new(capabilities);
        for (route, args) in [
            (method::CONVERSATION_ENSURE, request.clone()),
            (method::CONVERSATION_MESSAGES, request.clone()),
            (method::CONVERSATION_FORK, fork.clone()),
            (method::CONVERSATION_SYNC, sync.clone()),
            (
                method::CHAT_SEND,
                json!({"conversationId":id,"text":"resume"}),
            ),
            (
                method::CONVERSATION_RENAME,
                json!({"id":id,"title":"new name"}),
            ),
            (method::CONVERSATION_DELETE, request.clone()),
        ] {
            let error = dispatch(&hub, &client, route, args).await.unwrap_err();
            assert_eq!(error.message, "conversation not found", "{route}");
        }
    }
    let branch = rpc(&hub, method::CONVERSATION_FORK, fork).await;
    let child = branch["conversationId"].as_str().unwrap();
    assert!(child.starts_with("wb-companion-"));
    for conversation in [id, child] {
        let history = rpc(
            &hub,
            method::CONVERSATION_MESSAGES,
            json!({"id":conversation}),
        )
        .await;
        assert_eq!(
            history["messages"][0]["content"],
            "private account overview"
        );
    }
    let list = rpc(&hub, method::CONVERSATION_LIST, json!({"ids":[id, child]})).await;
    assert_eq!(list["conversations"], json!([]));
}

async fn chat(
    hub: &Arc<Hub>,
    id: &str,
    agent: Option<&str>,
    query: &str,
    mut request: Value,
) -> String {
    hub.store.ensure_conversation(id, id, agent).unwrap();
    let capture = Arc::new(Prompt::default());
    hub.set_custom_provider(capture.clone());
    request["conversationId"] = json!(id);
    request["text"] = json!(query);
    request["memoryQuery"] = json!(query);
    let mut events = hub.event_tx.subscribe();
    let result = rpc(hub, method::CHAT_SEND, request).await;
    let stream = result["streamId"].as_str().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id == stream && matches!(frame.kind, EventKind::Done { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    let collected = capture.0.lock().unwrap().take().unwrap();
    collected
}

#[tokio::test]
async fn personal_memory_crosses_local_chats_but_never_crosses_a_scope_boundary() {
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("WORLDBASE_HOME", root.path());
    let store = Arc::new(worldbase_memory::Store::open(&root.path().join("app.sqlite")).unwrap());
    let hub =
        Hub::new_with_plugins_root(root.path().into(), store, root.path().join("plugins")).unwrap();
    for id in ["writer", "reviewer", "no-user", "disabled"] {
        let mut agent = json!({"id": id, "name": id});
        if id == "no-user" {
            agent["memoryScopes"] = json!(["project"]);
        }
        if id == "disabled" {
            agent["memoryScopes"] = json!([]);
        }
        rpc(&hub, method::AGENT_SAVE, json!({"agent": agent})).await;
    }
    let user = json!({"scopeType":"user", "scopeId":"local-user"});
    let writer = json!({"scopeType":"agent", "scopeId":"writer"});
    let alpha = json!({"scopeType":"project", "scopeId":"alpha"});
    let beta = json!({"scopeType":"project", "scopeId":"beta"});
    let im = json!({"scopeType":"user", "scopeId":"im-sender"});
    let report = "以后周报使用 Excel 格式。";
    chat(
        &hub,
        "initial",
        Some("writer"),
        report,
        json!({"memoryScopes":[user]}),
    )
    .await;
    rpc(
        &hub,
        method::MEMORY_INGEST,
        json!({
            "sourceConversationId":"initial", "scopes":[user], "userMessages":[report]
        }),
    )
    .await;
    // Only the model choice is simulated. Revalidate real user text in the
    // store, then rely on automatic recall, without embeddings or tool calls.
    for (kind, quote) in [
        ("user", "以后每次发版，都帮我核对桌面端和独立 CLI 的版本。"),
        ("user", "以后交付前，先列出数据来源和待核实项。"),
        ("user", "以后汇报工作时，把需要我拍板的决定放在前面。"),
        ("project", "本项目每次发版，都要核对安装清单。"),
        ("agent", "仅此助手整理交付物时检查参考附件。"),
    ] {
        let saved = hub
            .store
            .ingest_workspace_memories(&json!({
            "sourceConversationId":"initial","targetProjectId":"alpha","scopes":[user,alpha,writer],
                "userMessages":[quote],"aiSelections":[{"scope":kind, "content":quote}]
            }))
            .unwrap();
        assert_eq!(saved.len(), 1, "{quote}");
        assert!(saved[0].tags.iter().any(|tag| tag == "ai-selected"));
        assert_eq!(saved[0].lifecycle.origin, "automatic");
        assert!(!saved[0].pinned);
    }
    for (scope, text) in [
        (&alpha, "ALPHA_PRIVATE"),
        (&beta, "BETA_PRIVATE"),
        (&im, "IM_PRIVATE"),
    ] {
        rpc(
            &hub,
            method::MEMORY_SAVE,
            json!({"entry":{
                "title":"约定", "summary":text, "memoryType":"knowledge",
                "scopeId":scope["scopeId"],"scopeType":scope["scopeType"],"pinned":true,
            }}),
        )
        .await;
    }
    for (id, role, query, required) in [
        ("wb-companion-new", None, "整理一下本周进展", "Excel"),
        ("other-role", Some("reviewer"), "整理一下本周进展", "Excel"),
        ("wb-companion-report", None, "帮我汇总进展", "需要我拍板"),
        ("review", Some("reviewer"), "提交成果", "待核实项"),
    ] {
        let text = chat(&hub, id, role, query, json!({"memoryScopes":[user]})).await;
        assert!(text.contains(required), "{id}: {text}");
        assert!(
            !text.contains("独立 CLI") && !text.contains("_PRIVATE"),
            "{id}: {text}"
        );
    }
    // Keep the personal profile while dropping the stale project from both
    // lexical and resident paths. The query deliberately matches that project.
    let projects = json!({"targetProjectId":"alpha","memoryScopes":[user, alpha, beta]});
    let normal = chat(
        &hub,
        "bound",
        Some("reviewer"),
        "准备上线 BETA_PRIVATE",
        projects.clone(),
    )
    .await;
    assert!(
        normal.contains("独立 CLI") && normal.contains("ALPHA_PRIVATE"),
        "{normal}"
    );
    assert!(!normal.contains("BETA_PRIVATE") && !normal.contains("IM_PRIVATE"));
    assert!(normal.contains("安装清单"));
    let other_project = chat(
        &hub,
        "another-project",
        None,
        "准备上线",
        json!({"targetProjectId":"beta","memoryScopes":[user,alpha,beta]}),
    )
    .await;
    assert!(other_project.contains("独立 CLI") && other_project.contains("BETA_PRIVATE"));
    assert!(!other_project.contains("安装清单") && !other_project.contains("ALPHA_PRIVATE"));
    let unrelated = chat(&hub, "unrelated", None, "写个故事", projects.clone()).await;
    assert!(!unrelated.contains("安装清单") && !unrelated.contains("独立 CLI"));
    let unrelated = chat(
        &hub,
        "new-default",
        None,
        "以后回答详细一点",
        projects.clone(),
    )
    .await;
    assert!(!unrelated.contains("安装清单") && !unrelated.contains("独立 CLI"));
    for role in ["writer", "reviewer"] {
        let text = chat(
            &hub,
            &format!("deliver-{role}"),
            Some(role),
            "整理交付物",
            json!({"memoryScopes":[user,writer]}),
        )
        .await;
        assert!(text.contains("待核实项"));
        assert_eq!(text.contains("参考附件"), role == "writer");
    }
    let no_user = chat(
        &hub,
        "no-personal",
        Some("no-user"),
        "准备上线",
        projects.clone(),
    )
    .await;
    assert!(!no_user.contains("独立 CLI") && no_user.contains("ALPHA_PRIVATE"));
    for (id, options) in [
        ("agent-disabled", projects.clone()),
        (
            "host-disabled",
            json!({"agentId":"reviewer","memoryScopes":[]}),
        ),
        (
            "blocked-project",
            json!({"agentId":"reviewer","targetProjectId":"alpha","allowedProjectIds":[],"memoryScopes":[alpha]}),
        ),
        ("unbound", json!({"agentId":"writer","memoryScopes":[beta]})),
        (
            "unknown-agent",
            json!({"agentId":"missing","memoryScopes":[user]}),
        ),
        (
            "unknown-sender",
            json!({"agentId":"writer","memoryScopes":[user,{"scopeType":"channel","scopeId":"conn"}]}),
        ),
        (
            "room-without-personal",
            json!({"agentId":"writer","memoryScopes":[{"scopeType":"group","scopeId":"room"}]}),
        ),
    ] {
        let text = chat(&hub, id, Some("disabled"), "准备上线 BETA_PRIVATE", options).await;
        assert!(
            !text.contains("独立 CLI") && !text.contains("_PRIVATE"),
            "{id}: {text}"
        );
    }
    let external = chat(
        &hub,
        "im-chat",
        Some("reviewer"),
        "准备上线",
        json!({
            "memoryScopes":[user,im,{"scopeType":"channel","scopeId":"channel"}]
        }),
    )
    .await;
    assert!(external.contains("IM_PRIVATE") && !external.contains("独立 CLI"));
}
