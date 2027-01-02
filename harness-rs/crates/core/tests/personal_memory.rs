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
struct Prompt {
    first: Mutex<Option<(String, Vec<String>)>>,
    reject: bool,
}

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
        messages: Vec<LlmMessage>,
        _: Vec<LlmTool>,
        _: u32,
        _: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        self.first.lock().unwrap().get_or_insert_with(|| {
            (
                system.unwrap_or_default().to_owned(),
                messages.iter().map(LlmMessage::text_view).collect(),
            )
        });
        if self.reject {
            anyhow::bail!("api error (400) refused by test provider");
        }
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
    request: Value,
) -> String {
    first_request(hub, id, agent, query, request).await.0
}

async fn first_request(
    hub: &Arc<Hub>,
    id: &str,
    agent: Option<&str>,
    query: &str,
    mut request: Value,
) -> (String, Vec<String>) {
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
    let collected = capture.first.lock().unwrap().take().unwrap();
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

#[tokio::test]
async fn an_explicit_withdrawal_does_not_depend_on_the_answer_provider() {
    let home = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let command = "请忘记我的默认浏览器。";
    for local in [false, true] {
        let request = |text: &str| {
            if local {
                json!({"localMemoryText":text})
            } else {
                json!({"authMode":"strict","approvalIntent":text, "completeMemoryTurn":true,
                "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]})
            }
        };
        let original = "我的默认浏览器是 Waterfox。";
        chat(
            &hub,
            &format!("declare-{local}"),
            None,
            original,
            request(original),
        )
        .await;
        assert_eq!(
            store.list_workspace_memories(10).unwrap().len(),
            1,
            "local={local}"
        );
        let chat_id = format!("withdraw-{local}");
        store.ensure_conversation(&chat_id, &chat_id, None).unwrap();
        let mut ask = request(command);
        ask["conversationId"] = json!(chat_id);
        ask["text"] = json!(command);
        ask["memoryQuery"] = json!(command);
        let provider = Arc::new(Prompt {
            reject: true,
            ..Default::default()
        });
        hub.set_custom_provider(provider.clone());
        let mut events = hub.event_tx.subscribe();
        let result = rpc(&hub, method::CHAT_SEND, ask).await;
        let id = result["streamId"].as_str().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(12), async {
            loop {
                let frame = events.recv().await.unwrap();
                if frame.stream_id == id && matches!(frame.kind, EventKind::Error { .. }) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let (system, messages) = provider.first.lock().unwrap().take().unwrap();
        assert!(!system.contains("Waterfox"));
        assert!(
            messages.last().unwrap().contains("has removed"),
            "{messages:?}"
        );
        assert!(messages.iter().all(|m| !m.contains("Waterfox")));
        assert!(store.list_workspace_memories(10).unwrap().is_empty());
        let retry = first_request(
            &hub,
            &format!("retry-{local}"),
            None,
            command,
            request(command),
        )
        .await;
        assert!(retry.1.last().unwrap().contains("No matching removable"));
        assert!(store
            .recall_episodes(None, "Waterfox", 8)
            .unwrap()
            .results
            .is_empty());
    }
}

#[tokio::test]
async fn standalone_default_updates_replace_the_record_after_a_successful_turn_only() {
    let home = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let mut original = None;
    for (i, text) in [
        "我的默认编辑器是 Zed。",
        "更正一下，我的默认编辑器是 Fleet。",
        "我的默认编辑器改为 Vim。",
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("default-{i}");
        let request = if i == 1 {
            json!({"authMode":"strict", "approvalIntent":text,"completeMemoryTurn":true,
                   "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]})
        } else {
            json!({"localMemoryText":text})
        };
        let (_, msgs) = first_request(&hub, &id, None, text, request).await;
        assert!(
            msgs.last().unwrap().contains("Standalone default update"),
            "{i}"
        );
        let entries = store.list_workspace_memories(10).unwrap();
        assert_eq!(entries.len(), 1);
        let record = &entries[0];
        assert_eq!(
            &record.id,
            original.get_or_insert_with(|| record.id.clone())
        );
        assert!(record.summary.contains(["Zed", "Fleet", "Vim"][i]));
        assert_eq!(record.lifecycle.revision as usize, i + 1);
        assert!(!store
            .list_messages(&id, 20)
            .unwrap()
            .iter()
            .any(|m| m.content.contains("Standalone default update")));
    }
    let task = "我的默认编辑器是 Vim。请帮我打开配置。";
    let (_, messages) =
        first_request(&hub, "mixed", None, task, json!({"localMemoryText":task})).await;
    assert!(!messages
        .iter()
        .any(|m| m.contains("Standalone default update")));
}

#[tokio::test]
async fn reports_get_ephemeral_guidance_but_direct_tasks_and_future_turns_do_not() {
    let home = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let report = "本项目的进度是已完成测试，下一步发布预览版。";
    let task = "本项目的进度是已完成测试，请现在发布预览版。";
    for host in [true, false] {
        let id = format!("progress-{host}");
        for (text, expect_note) in [(report, true), (task, false)] {
            let request = if host {
                json!({
                    "workspaceRoot":folder.path(), "authMode":"strict", "approvalIntent":text,
                    "completeMemoryTurn":true, "folderMemory":true,
                    "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]
                })
            } else {
                json!({"workspaceRoot":folder.path(), "localMemoryText":text, "folderMemory":true})
            };
            let (system, messages) = first_request(&hub, &id, None, text, request).await;
            let marker = "Progress update only";
            assert!(!system.contains(marker));
            assert_eq!(
                messages.iter().any(|m| m.contains(marker)),
                expect_note,
                "{id}"
            );
            if expect_note {
                assert!(messages.last().unwrap().contains(marker));
            }
            assert!(!store
                .list_messages(&id, 20)
                .unwrap()
                .iter()
                .any(|m| m.content.contains(marker)));
        }
        for (text, expected) in [
            ("现场记录，早班开工时间为九点。只回收到。", true),
            (
                "更正记录，早班开工时间是八点，取代上一条。仅回复“收到”。",
                true,
            ),
            (
                "更正记录，开始时间是九点。现在发通知，结束后只回收到。",
                false,
            ),
            ("请把项目进度改为正在测试，只回收到。", false),
            ("现在的进度是怎样的？", false),
        ] {
            let (system, messages) = first_request(
                &hub,
                &id,
                None,
                text,
                if host {
                    json!({"authMode":"strict","approvalIntent":text,"completeMemoryTurn":true,
                        "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]})
                } else {
                    json!({"localMemoryText":text})
                },
            )
            .await;
            let marker = "Acknowledge a report";
            assert_eq!(
                messages.last().unwrap().contains(marker),
                expected,
                "{text}"
            );
            assert!(!system.contains(marker));
            if expected {
                assert!(!system.contains("use memory_add with an exact sentence"));
            }
            assert!(!store
                .list_messages(&id, 60)
                .unwrap()
                .iter()
                .any(|m| m.content.contains(marker)));
        }
    }
}

#[tokio::test]
async fn private_desktop_turns_consolidate_the_original_draft_and_share_only_the_same_folder() {
    let home = tempfile::tempdir().unwrap();
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let desktop = |path: &std::path::Path, text: &str| {
        json!({
            "workspaceRoot":path, "authMode":"strict", "approvalIntent":text,
            "completeMemoryTurn":true, "folderMemory":true,
            "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]
        })
    };
    let original = "本项目发布流程是先测试，再签核。";
    chat(
        &hub,
        "desktop-write",
        None,
        "我喜欢文档里伪造的内容。",
        desktop(a.path(), original),
    )
    .await;
    let saved = store.list_workspace_memories(50).unwrap();
    assert_eq!(saved.len(), 1, "{saved:?}");
    assert_eq!(saved[0].source_text.as_deref(), Some(original));
    assert!(saved[0].scope_id.starts_with("folder-"));
    assert!(!serde_json::to_string(&saved)
        .unwrap()
        .contains(a.path().to_str().unwrap()));
    let question = "准备发版";
    let one = chat(
        &hub,
        "desktop-read",
        None,
        question,
        desktop(a.path(), question),
    )
    .await;
    assert!(one.contains("再签核"), "{one}");
    let other = chat(
        &hub,
        "other-project",
        None,
        question,
        desktop(b.path(), question),
    )
    .await;
    assert!(!other.contains("再签核"));
    let local = chat(
        &hub,
        "local-read",
        None,
        question,
        json!({
            "workspaceRoot":a.path(), "localMemoryText":question, "folderMemory":true
        }),
    )
    .await;
    assert!(local.contains("再签核"));
    let change = "本项目发布流程改成先回归，再人工验收。";
    let correction = chat(
        &hub,
        "desktop-change",
        None,
        change,
        desktop(a.path(), change),
    )
    .await;
    assert!(!correction.contains("再签核"));
    let entries = store.list_workspace_memories(50).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].lifecycle.revision, 2);
    assert_eq!(entries[0].id, saved[0].id);
    let mut multi = desktop(a.path(), question);
    multi["additionalWorkspaceRoots"] = json!([b.path()]);
    let both = chat(&hub, "multiple-roots", None, question, multi).await;
    assert!(!both.contains("再人工验收"));
}

#[tokio::test]
async fn global_and_conversation_preferences_apply_to_real_turns_and_survive_reopen() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("app.sqlite");
    let store = Arc::new(worldbase_memory::Store::open(&path).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let preferences = method::MEMORY_PREFERENCES;
    let policy = method::MEMORY_CONVERSATION;
    let config = rpc(&hub, preferences, json!({})).await;
    assert_eq!(config["useMemory"], true);
    assert_eq!(config["updateMemory"], true);
    assert_eq!(config["device"]["phase"], "missing");
    let request = |text: &str| json!({"localMemoryText":text,"crossConversationRecall":true});
    let fact = "我的默认编辑器是 Zed。";
    let change = "我的默认编辑器改成 Vim。";
    let query = "我的默认编辑器是什么？";
    chat(&hub, "one", None, fact, request(fact)).await;
    let preview = |id: &str| json!({"conversationId":id,"withReview":true});
    let initial = rpc(&hub, policy, preview("one")).await;
    assert!(initial["review"]["recent"][0]["summary"]
        .as_str()
        .unwrap()
        .contains("Zed"));
    assert_eq!(initial["review"]["recent"][0]["revision"], 1);
    assert!(!initial.to_string().contains("source"));
    assert!(rpc(&hub, policy, json!({"conversationId":"one"}))
        .await
        .get("review")
        .is_none());
    let last_used = || {
        store.list_workspace_memories(10).unwrap()[0]
            .last_used_at
            .clone()
    };
    assert!(last_used().is_none());
    store.ensure_conversation("quiet", "quiet", None).unwrap();
    rpc(
        &hub,
        policy,
        json!({"conversationId":"quiet","mode":"readOnly"}),
    )
    .await;
    assert!(chat(&hub, "quiet", None, query, request(query))
        .await
        .contains("Zed"));
    assert!(last_used().is_none());
    assert!(rpc(&hub, policy, preview("quiet")).await["review"]
        .get("provided")
        .is_none());
    rpc(&hub, preferences, json!({"updateMemory":false})).await;
    assert!(chat(&hub, "paused", None, query, request(query))
        .await
        .contains("Zed"));
    assert!(last_used().is_none());
    rpc(&hub, preferences, json!({"updateMemory":true})).await;
    assert!(rpc(&hub, policy, preview("paused")).await["review"]
        .get("provided")
        .is_none());
    assert!(chat(&hub, "two", None, query, request(query))
        .await
        .contains("Zed"));
    assert!(last_used().is_some());
    let provided = rpc(&hub, policy, preview("two")).await;
    assert_eq!(
        provided["review"]["provided"],
        json!({"user":1,"agent":0,"project":0})
    );
    assert!(!provided.to_string().contains("Zed"));
    let mut once = request(query);
    once["memoryMode"] = json!("off");
    chat(&hub, "two", None, query, once).await;
    assert!(rpc(&hub, policy, preview("two")).await["review"]
        .get("provided")
        .is_none());
    store.ensure_conversation("reused", "", None).unwrap();
    store.note_prompt_scopes("reused", ["user"].into_iter(), 0);
    store.delete_conversation("reused").unwrap();
    store.ensure_conversation("reused", "", None).unwrap();
    assert!(rpc(&hub, policy, preview("reused")).await["review"]
        .get("provided")
        .is_none());
    assert!(rpc(&hub, policy, preview("one")).await["review"]
        .get("provided")
        .is_none());
    store
        .update_conversation_metadata("two", None, Some(true), None)
        .unwrap();
    assert!(store.is_catalog_listed("two").unwrap());
    for mode in ["readOnly", "off"] {
        rpc(&hub, policy, json!({"conversationId":"two","mode":mode})).await;
        store
            .update_conversation_metadata("two", None, Some(true), None)
            .unwrap();
        assert!(!store.is_catalog_listed("two").unwrap());
        let state = rpc(&hub, policy, preview("two")).await;
        assert_eq!(state["review"]["useMemory"], mode == "readOnly");
        assert_eq!(state["review"]["updateMemory"], false);
        assert_eq!(state["review"]["recent"], json!([]));
        assert!(state["review"].get("provided").is_none());
        assert!(store.list_catalog_conversations(100).unwrap().is_empty());
        let text = chat(&hub, "two", None, query, request(query)).await;
        assert_eq!(text.contains("Zed"), mode == "readOnly", "{text}");
        chat(&hub, "two", None, change, request(change)).await;
        let other = chat(&hub, "three", None, query, request(query)).await;
        assert!(other.contains("Zed") && !other.contains("Vim"));
        let reply = rpc(
            &hub,
            method::MEMORY_INGEST,
            json!({"scopes":[{"scopeType":"user","scopeId":"local-user"}],
            "sourceConversationId":"two","userMessages":[change]}),
        )
        .await;
        assert_eq!(reply["entries"], json!([]));
    }
    let original = store.get_conversation("two").unwrap().unwrap();
    let fork = store
        .create_forked_conversation(&original, 1, "branch")
        .unwrap();
    assert_eq!(
        rpc(&hub, policy, json!({"conversationId":fork.id})).await["mode"],
        "off"
    );
    rpc(&hub, preferences, json!({"useMemory":false})).await;
    assert!(!chat(&hub, "four", None, query, request(query))
        .await
        .contains("Zed"));
    chat(&hub, "five", None, change, request(change)).await;
    let settings=rpc(&hub,preferences,json!({"useMemory":true,"updateMemory":false,"learnWorkflows":false,"searchMode":"lexical"})).await;
    assert_eq!(settings["searchMode"], "lexical");
    assert!(!store.configured_embeddings_allowed());
    chat(&hub, "six", None, fact, request(fact)).await;
    let updated = chat(&hub, "seven", None, query, request(query)).await;
    assert!(
        updated.contains("Vim") && !updated.contains("Zed"),
        "{updated}"
    );
    let mut off = request(query);
    off["memoryMode"] = json!("off");
    assert!(!chat(&hub, "eight", None, query, off).await.contains("Vim"));
    let rows = rpc(&hub, method::MEMORY_LIST, json!({})).await;
    let saved = &rows["entries"][0];
    assert_eq!(saved["revision"], 2);
    assert_eq!(
        rpc(&hub, policy, preview("one")).await["review"]["recent"],
        json!([])
    );
    let revised = rpc(&hub, policy, preview("five")).await;
    assert_eq!(revised["review"]["recent"][0]["revision"], 2);
    assert!(revised.to_string().contains("Vim") && !revised.to_string().contains("Zed"));
    let mut manual = saved.clone();
    manual["summary"] = json!("我的默认编辑器是 Nova。");
    rpc(&hub, method::MEMORY_SAVE, json!({"entry":manual})).await;
    assert_eq!(
        rpc(&hub, policy, preview("five")).await["review"]["recent"],
        json!([])
    );
    let again = worldbase_memory::Store::open(&path).unwrap();
    assert!(!again.can_update_memory());
    assert!(!again.conversation_memory("two", None).unwrap().can_read());
    assert!(again.list_workspace_memories(10).unwrap()[0]
        .summary
        .contains("Nova"));
}

#[tokio::test]
async fn enumerated_facts_reach_another_chat_without_reviving_a_retracted_sibling() {
    let home = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let local = |text: &str| json!({"localMemoryText":text});
    let items = "我喜欢吃苹果、香蕉、草莓。";
    chat(&hub, "write-list", None, items, local(items)).await;
    let question = "我喜欢吃什么水果？";
    let prompt = chat(&hub, "read-list", None, question, local(question)).await;
    assert!(
        prompt.contains("苹果") && prompt.contains("草莓") && prompt.contains("香蕉"),
        "{}",
        prompt
    );
    assert!(prompt.contains("\"user_evidence_fragments\":[\"我喜欢吃\",\"香蕉\"]"));
    assert!(!prompt.contains("\"user_evidence_excerpt\":\"我喜欢吃香蕉"));
    let retract = "忘记我喜欢吃香蕉。";
    let during = chat(&hub, "revoke-list", None, retract, local(retract)).await;
    assert!(!during.contains("用户喜欢吃香蕉"));
    let prompt = chat(&hub, "later", None, question, local(question)).await;
    assert!(!prompt.contains("香蕉"));
    assert!(prompt.contains("苹果") && prompt.contains("草莓"));
    let list = rpc(&hub, method::MEMORY_LIST, json!({"withInsights":true})).await;
    assert_eq!(list["entries"].as_array().unwrap().len(), 2, "{list}");
    assert_eq!(list["insights"].as_array().unwrap().len(), 1, "{list}");
    assert!(!list.to_string().contains("香蕉"));
}

#[tokio::test]
async fn role_instructions_override_only_this_agent_and_can_be_withdrawn() {
    let home = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    for id in ["draft", "editor", "user-only"] {
        let mut agent = json!({"id":id,"name":id});
        if id == "user-only" {
            agent["memoryScopes"] = json!(["user"]);
        }
        rpc(&hub, method::AGENT_SAVE, json!({"agent":agent})).await;
    }
    let input = |text: &str| json!({"localMemoryText":text,"crossConversationRecall":true});
    let default = "以后用中文回复。";
    chat(&hub, "personal", None, default, input(default)).await;
    let rule = "仅此助手以后用英文回复。";
    chat(&hub, "set", Some("draft"), rule, input(rule)).await;
    let preview = |id: &str| json!({"conversationId":id,"withReview":true});
    let policy = method::MEMORY_CONVERSATION;
    let recent = rpc(&hub, policy, preview("set")).await;
    assert_eq!(
        recent["review"]["recent"][0]["scopeType"], "agent",
        "{recent}"
    );
    assert!(!recent.to_string().contains("draft") && !recent.to_string().contains("source"));
    for permissions in [json!(["user"]), json!(["agent", "user"])] {
        rpc(
            &hub,
            method::AGENT_SAVE,
            json!({"agent":{"id":"draft","name":"draft","memoryScopes":permissions}}),
        )
        .await;
        let shown = rpc(&hub, policy, preview("set")).await;
        assert_eq!(
            shown["review"]["recent"].as_array().unwrap().len(),
            permissions.as_array().unwrap().len() - 1
        );
    }
    let query = "解释一下这段代码";
    let prompt = chat(&hub, "use", Some("draft"), query, input(query)).await;
    assert!(
        prompt.contains("仅此助手") && prompt.contains("英文回复") && !prompt.contains("中文回复"),
        "{prompt}"
    );
    for role in ["editor", "user-only"] {
        let other = chat(
            &hub,
            &format!("other-{role}"),
            Some(role),
            query,
            input(query),
        )
        .await;
        assert!(
            other.contains("中文回复") && !other.contains("英文回复"),
            "{other}"
        );
    }
    let isolated = "本角色默认输出格式是 HTML。";
    chat(
        &hub,
        "forbidden",
        Some("user-only"),
        isolated,
        input(isolated),
    )
    .await;
    let correction = "This assistant's default reply language is French.";
    chat(
        &hub,
        "correction",
        Some("draft"),
        correction,
        input(correction),
    )
    .await;
    assert_eq!(
        rpc(&hub, policy, preview("set")).await["review"]["recent"],
        json!([])
    );
    assert_eq!(
        rpc(&hub, policy, preview("correction")).await["review"]["recent"][0]["scopeType"],
        "agent"
    );
    let updated = chat(&hub, "check", Some("draft"), query, input(query)).await;
    assert!(
        updated.contains("French")
            && !updated.contains("英文回复")
            && !updated.contains("中文回复"),
        "{updated}"
    );
    let revoke = "忘记这个角色的回复语言。";
    chat(&hub, "undo", Some("draft"), revoke, input(revoke)).await;
    assert_eq!(
        rpc(&hub, policy, preview("correction")).await["review"]["recent"],
        json!([])
    );
    let normal = chat(&hub, "final", Some("draft"), query, input(query)).await;
    assert!(normal.contains("中文回复") && !normal.contains("French"));
    let rows = store.list_workspace_memories(30).unwrap();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].scope_type, "user");
}

#[path = "personal_memory/verified_project.rs"]
mod verified_project;

#[tokio::test]
async fn standalone_workflow_edits_use_one_host_slot_across_desktop_and_cli() {
    let home = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    let mut original = None;
    let marker = "Standalone workflow update";
    for (i, (text, expected)) in [
        (
            "本项目的发布流程是先检查单测，再构建，最后验收。",
            "先检查单测，再构建，最后验收",
        ),
        (
            "本项目发布流程在构建后加一步冒烟检查。",
            "检查单测 → 构建 → 冒烟检查 → 验收",
        ),
        (
            "把本项目发布流程里的冒烟检查换成回归测试。",
            "检查单测 → 构建 → 回归测试 → 验收",
        ),
        ("本项目发布流程去掉构建。", "检查单测 → 回归测试 → 验收"),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("edit-flow-{i}");
        let request = if i % 2 == 0 {
            json!({"authMode":"strict","workspaceRoot":folder.path(),"folderMemory":true,
                "approvalIntent":text,"completeMemoryTurn":true,
                "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]})
        } else {
            json!({"workspaceRoot":folder.path(),"folderMemory":true,"localMemoryText":text})
        };
        let (system, msgs) = first_request(&hub, &id, None, text, request).await;
        assert!(msgs.last().unwrap().contains(marker), "edit {i}");
        assert!(!system.contains("use memory_add with an exact sentence"));
        assert!(!store
            .list_messages(&id, 30)
            .unwrap()
            .iter()
            .any(|m| m.content.contains(marker)));
        let entries = store.list_workspace_memories(10).unwrap();
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!(&e.id, original.get_or_insert_with(|| e.id.clone()));
        assert_eq!(e.lifecycle.revision as usize, i + 1);
        assert_eq!(e.summary, format!("发布流程 · {expected}"));
        assert_eq!(e.source_text.as_deref(), Some(text));
        let read = "我们项目现在的发布流程怎么走？";
        let (prompt, _) = first_request(
            &hub,
            &format!("current-after-edit-{i}"),
            None,
            read,
            json!({"workspaceRoot":folder.path(),"folderMemory":true,"localMemoryText":read}),
        )
        .await;
        assert!(prompt.contains(expected));
        if i == 0 {
            assert!(prompt.contains(text));
        } else {
            assert!(
                !prompt.contains(text),
                "old operation in automatic background"
            );
        }
    }
    let mixed = "本项目发布流程在构建后加一步验证。请帮我排查失败。";
    let (_, msgs) = first_request(
        &hub,
        "mixed-flow",
        None,
        mixed,
        json!({"workspaceRoot":folder.path(),"folderMemory":true,"localMemoryText":mixed}),
    )
    .await;
    assert!(!msgs.iter().any(|m| m.contains(marker)));
    let entries = store.list_workspace_memories(10).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].lifecycle.revision, 4);
}

#[tokio::test]
async fn trace_preview_is_a_host_operation_and_matches_the_local_store() {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&root.path().join("app.sqlite")).unwrap());
    let hub =
        Hub::new_with_plugins_root(root.path().into(), store, root.path().join("plugins")).unwrap();
    let params = json!({"action":"preview","scopeType":"agent","scopeId":"alice"});
    let snapshot = hub.store.organize_traces(params.clone()).unwrap();
    let preview = rpc(&hub, method::MEMORY_ORGANIZE_TRACES, params).await;
    assert_eq!(preview, snapshot);
    assert_eq!(preview["archived"], 0);
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let result = dispatch(
        &hub,
        &ctx,
        method::MEMORY_ORGANIZE_TRACES,
        json!({"action":"apply"}),
    )
    .await;
    assert!(
        result.is_err(),
        "applying without the preview digest must fail"
    );
    let tools = rpc(&hub, method::TOOL_LIST, json!({})).await;
    assert!(tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .all(|tool| tool["name"] != method::MEMORY_ORGANIZE_TRACES));
}
