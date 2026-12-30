//! Real provider loop, tool dispatch, steering, cancellation and root replay.
//! No remote model or host processes are required.
use futures::StreamExt;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use worldbase_core::{dispatcher::dispatch, ConnectionContext, Hub};
use worldbase_protocol::{
    event::{EventKind, SubagentStatus},
    types::{Capabilities, SubagentOptions},
};
use worldbase_providers::{
    ChatOptions, ChunkStream, LlmMessage, LlmRole, LlmTool, MockProvider, MockTurn, Provider,
    StreamChunk,
};

#[derive(Default)]
struct Assignments {
    requests: Mutex<Vec<(String, String, Vec<String>)>>,
}

#[async_trait::async_trait]
impl Provider for Assignments {
    fn name(&self) -> &str {
        "assignments"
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
        let prompt = messages
            .iter()
            .filter(|m| m.role == LlmRole::User)
            .map(LlmMessage::text_view)
            .find(|s| !s.is_empty())
            .unwrap_or_default();
        self.requests.lock().unwrap().push((
            prompt.clone(),
            system.unwrap_or_default().to_owned(),
            tools.iter().map(|tool| tool.name.clone()).collect(),
        ));
        let corrected = messages
            .iter()
            .any(|m| m.role == LlmRole::User && m.text_view() == "revised scope");
        let first = !messages.iter().any(|m| m.role == LlmRole::Assistant);
        let (text, tool_calls) = match prompt.as_str() {
            "delegate" if first => (
                "",
                vec![(
                    "batch".into(),
                    "spawn_subagents".into(),
                    json!({
                        "tasks": [
                            {"description":"same title","prompt":"hold"},
                            {"description":"same title","prompt":"change"},
                            {"description":"never started","prompt":"skip"},
                            {"description":"nested work","prompt":"nest"}
                        ]
                    }),
                )],
            ),
            "partial delegation" if first => (
                "",
                vec![(
                    "batch".into(),
                    "spawn_subagents".into(),
                    json!({"tasks":[{"description":"verify work","prompt":"incomplete check"}]}),
                )],
            ),
            "incomplete check" if first => (
                "",
                vec![(
                    "finish".into(),
                    "finish_task".into(),
                    json!({"status":"partial","task_summary":"The checks did not finish."}),
                )],
            ),
            "recover" if first => (
                "",
                vec![(
                    "batch".into(),
                    "spawn_subagents".into(),
                    json!({"tasks":[{"description":"find image","prompt":"missing image"}]}),
                )],
            ),
            "missing image" => (
                "repeated draft",
                vec![(
                    "image".into(),
                    "view_image".into(),
                    json!({"file_path":"missing.png"}),
                )],
            ),
            "elevate" if first => (
                "",
                vec![(
                    "batch".into(),
                    "spawn_subagents".into(),
                    json!({"tasks": [{"description":"admin command","prompt":"child elevate"}]}),
                )],
            ),
            "child elevate" if first => (
                "",
                vec![(
                    "elevated".into(),
                    "run_shell_command".into(),
                    json!({"command":"echo blocked > notes.md","run_as_admin":true}),
                )],
            ),
            "write" | "nested write" if first => (
                "",
                vec![(
                    "batch".into(),
                    "spawn_subagents".into(),
                    json!({
                        "tasks": [{"description":"write notes","prompt": if prompt == "nested write" { "write" } else { "child write" }}]
                    }),
                )],
            ),
            "child write" if first => (
                "",
                vec![(
                    "write-file".into(),
                    "doc_write".into(),
                    json!({"path":"notes.md", "kind":"markdown","content":"record"}),
                )],
            ),
            _ if system.is_some_and(|s| s.starts_with("Review a single")) => {
                let action: Value = serde_json::from_str(&prompt).unwrap();
                assert!(tools.is_empty());
                assert_eq!(messages.len(), 1);
                assert_eq!(action["tool"], "doc_write");
                assert_eq!(action["arguments"]["path"], "notes.md");
                match action["userIntents"][0].as_str() {
                    Some("write notes.md") => ("APPROVE", vec![]),
                    Some("review pending") => return Ok(Box::pin(futures::stream::pending())),
                    _ => ("MANUAL", vec![]),
                }
            }
            "sync outputs" if first => (
                "",
                vec![(
                    "batch".into(),
                    "spawn_subagents".into(),
                    json!({
                        "tasks": [
                            {"description":"update todos","prompt":"sync todo"},
                            {"description":"edit code","prompt":"sync write"},
                            {"description":"nested todo","prompt":"sync nested"}
                        ]
                    }),
                )],
            ),
            "sync todo" if first => (
                "",
                vec![(
                    "todo-call".into(),
                    "manage_todo_list".into(),
                    json!({"items": [
                        {"id": 1, "title": "读取项目", "status": "in_progress"},
                        {"id": 2, "title": "修改代码", "status": "pending"}
                    ]}),
                )],
            ),
            "sync write" if first => (
                "",
                vec![(
                    "write-call".into(),
                    "write_workspace_file".into(),
                    json!({"file_path": "src/sync.ts", "content": "export const value = 2;\n"}),
                )],
            ),
            "sync nested" if first => (
                "",
                vec![(
                    "nested-call".into(),
                    "spawn_subagents".into(),
                    json!({"tasks": [{"description":"leaf todo","prompt":"sync nested leaf"}]}),
                )],
            ),
            "sync nested leaf" if first => (
                "",
                vec![(
                    "leaf-todo".into(),
                    "manage_todo_list".into(),
                    json!({"items": [{"id": 3, "title": "叶子完成", "status": "completed"}]}),
                )],
            ),
            "page" if first => (
                "",
                vec![(
                    "page-task".into(),
                    "spawn_subagents".into(),
                    json!({"tasks":[{"description":"read title", "prompt":"child page"}]}),
                )],
            ),
            "child page" if first => (
                "",
                vec![(
                    "page-call".into(),
                    "interact_current_page".into(),
                    json!({"action":"batch","actions":[{"type":" evaluate ","script":"document.title"}]}),
                )],
            ),
            "ask" if first => (
                "",
                vec![(
                    "question-call".into(),
                    "spawn_subagents".into(),
                    json!({
                        "tasks":[{"description":"confirm choice", "prompt":"ask privately"}]
                    }),
                )],
            ),
            "ask privately" if first => (
                "",
                vec![(
                    "question".into(),
                    "ask_user".into(),
                    json!({
                        "questions":[{"question":"Private question?", "options":["Yes","No"]}]
                    }),
                )],
            ),
            "ask privately" => ("got reply", vec![]),
            "nest" if first => (
                "",
                vec![(
                    "inner-call".into(),
                    "spawn_subagents".into(),
                    json!({
                        "tasks":[{"description":"leaf task","prompt":"leaf"}]
                    }),
                )],
            ),
            "hold" | "change" if !corrected => {
                return Ok(Box::pin(
                    futures::stream::iter([
                        Ok(StreamChunk::ThinkingDelta("private reasoning".into())),
                        Ok(StreamChunk::TextDelta("unfinished draft".into())),
                    ])
                    .chain(futures::stream::pending()),
                ))
            }
            "change" if corrected => ("updated child answer", vec![]),
            "nest" => ("nested answer", vec![]),
            "leaf" => ("leaf answer", vec![]),
            _ => ("parent answer", vec![]),
        };
        MockProvider::new(
            "test",
            vec![MockTurn {
                text: text.to_owned(),
                tool_calls,
                stream_in_chunks: true,
            }],
        )
        .chat_stream(system, messages, tools, max_tokens, options)
        .await
    }
}

fn setup() -> (
    tempfile::TempDir,
    Arc<Hub>,
    ConnectionContext,
    Arc<Assignments>,
    String,
) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&dir.path().join("test.sqlite")).unwrap());
    let id = store.create_conversation("parent", None).unwrap().id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .unwrap();
    let provider = Arc::new(Assignments::default());
    hub.set_custom_provider(provider.clone());
    (
        dir,
        hub,
        ConnectionContext::new(Capabilities::desktop()),
        provider,
        id,
    )
}

#[tokio::test]
async fn child_controls_are_scoped_and_nested_progress_is_replayable() {
    let (_dir, hub, ctx, provider, id) = setup();
    let mut events = hub.event_tx.subscribe();
    let result = dispatch(
        &hub,
        &ctx,
        "chat.send",
        json!({
            "conversationId":id,"text":"delegate","subagents":{"mode":"parallel","maxParallel":1}
        }),
    )
    .await
    .unwrap();
    let root = result["streamId"].as_str().unwrap();
    let mut children = HashMap::new();
    let mut statuses = HashMap::new();
    let mut steered = false;
    let mut held = false;
    let mut stopped = false;
    let mut report = Value::Null;
    let mut active = 0;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap_or_else(|_| panic!("stream stalled: {statuses:?}, children {children:?}"))
            .unwrap();
        if frame.stream_id == root {
            match frame.kind {
                EventKind::SubagentUpdate { call_id, task } => {
                    assert_eq!(call_id, "batch");
                    assert!(task.task_id.starts_with(&format!("{root}:subagent:1:")));
                    if task.parent_task_id.is_some() {
                        assert_eq!(task.parent_task_id.as_ref(), children.get(&3));
                        assert_eq!(task.description, "leaf task");
                        if task.status == SubagentStatus::Completed {
                            assert_eq!(task.result.as_deref(), Some("leaf answer"));
                        }
                        continue;
                    }
                    if task.status == SubagentStatus::Queued {
                        children.insert(task.index, task.task_id.clone());
                    }
                    let old = statuses.insert(task.index, task.status);
                    if task.status == SubagentStatus::Running && old == Some(SubagentStatus::Queued)
                    {
                        active += 1;
                        assert_eq!(active, 1, "parallel limit not respected");
                    }
                    if matches!(
                        task.status,
                        SubagentStatus::Completed
                            | SubagentStatus::Failed
                            | SubagentStatus::Cancelled
                    ) && old == Some(SubagentStatus::Running)
                    {
                        active -= 1;
                    }
                    if task.status == SubagentStatus::Completed && task.index == 1 {
                        assert_eq!(task.result.as_deref(), Some("updated child answer"));
                    }
                    if task.instruction.is_some() {
                        assert_eq!(task.index, 1);
                        assert_eq!(task.instruction.as_deref(), Some("revised scope"));
                        steered = true;
                    }
                }
                EventKind::ToolResult { name, content, .. } if name == "spawn_subagents" => {
                    report = serde_json::from_str(&content).unwrap();
                }
                EventKind::Done { .. } => break,
                EventKind::Error { message } => panic!("{message}"),
                EventKind::Steered { .. } | EventKind::ThinkingDelta { .. } => {
                    panic!("private child output leaked")
                }
                _ => {}
            }
        } else if matches!(frame.kind, EventKind::Delta { ref text } if text == "unfinished draft")
        {
            if children.get(&0) == Some(&frame.stream_id) {
                held = true;
            }
            if children.get(&1) == Some(&frame.stream_id) && !steered {
                let queued = dispatch(
                    &hub,
                    &ctx,
                    "chat.steer",
                    json!({
                        "streamId":frame.stream_id, "text":" revised scope "
                    }),
                )
                .await
                .unwrap();
                assert_eq!(queued["queued"], true);
            }
        }
        if held && children.len() == 4 && !stopped {
            stopped = true;
            for index in [2, 0] {
                let response = dispatch(
                    &hub,
                    &ctx,
                    "chat.abort",
                    json!({"streamId":children[&index]}),
                )
                .await
                .unwrap();
                assert_eq!(response["aborted"], 1);
            }
        }
    }
    assert!(
        stopped && steered,
        "did not run controls: {report:?}, {statuses:?}"
    );
    assert_ne!(children[&0], children[&1]);
    assert_eq!(statuses[&0], SubagentStatus::Cancelled);
    assert_eq!(statuses[&1], SubagentStatus::Completed);
    assert_eq!(statuses[&2], SubagentStatus::Cancelled);
    assert_eq!(statuses[&3], SubagentStatus::Completed);
    assert_eq!(report["completed_count"], 2);
    assert_eq!(report["cancelled_count"], 2);
    assert_eq!(report["failed_count"], 0);
    assert_eq!(report["results"][1]["result"], "updated child answer");
    assert_eq!(report["results"][3]["result"], "nested answer");
    let replay = dispatch(
        &hub,
        &ctx,
        "chat.resume",
        json!({"streamId":root, "afterSeq":-1}),
    )
    .await
    .unwrap();
    let frames = replay["events"].as_array().unwrap();
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame["kind"] == "done")
            .count(),
        1
    );
    let updates: Vec<_> = frames
        .iter()
        .filter(|frame| frame["kind"] == "subagent_update")
        .collect();
    assert!(updates
        .iter()
        .all(|f| f["callId"] == "batch" && f["task"]["taskId"].is_string()));
    for frame in &updates {
        let decoded: worldbase_protocol::event::EventFrame =
            serde_json::from_value((**frame).clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), **frame);
    }
    assert!(updates
        .iter()
        .any(|f| f["task"]["parentTaskId"] == children[&3] && f["task"]["status"] == "completed"));
    assert!(!replay.to_string().contains("private reasoning"));
    assert!(!replay.to_string().contains("unfinished draft"));
    assert!(hub
        .streams
        .lock()
        .unwrap()
        .keys()
        .all(|s| !s.contains(":subagent:")));
    let requests = provider.requests.lock().unwrap();
    assert!(!requests.iter().any(|(prompt, _, _)| prompt == "skip"));
    assert!(requests[0].1.contains("user prefers parallel work"));
    assert!(requests
        .iter()
        .any(|(p, _, tools)| p == "leaf" && !tools.iter().any(|t| t == "spawn_subagents")));
}

#[tokio::test]
async fn child_todo_and_code_changes_are_forwarded_to_the_parent_stream() {
    let (_dir, hub, ctx, _provider, id) = setup();
    let mut events = hub.event_tx.subscribe();
    let result = dispatch(
        &hub,
        &ctx,
        "chat.send",
        json!({
            "conversationId": id,
            "text": "sync outputs",
            "workspaceRoot": hub.workspace,
            "subagents": {"mode": "parallel", "maxParallel": 3}
        }),
    )
    .await
    .unwrap();
    let root = result["streamId"].as_str().unwrap().to_owned();
    let mut todo_updates = Vec::new();
    let mut coding_results = Vec::new();
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("stream stalled")
            .unwrap();
        if frame.stream_id != root {
            continue;
        }
        match frame.kind {
            EventKind::SubagentTodoUpdate {
                call_id,
                task_id,
                items,
            } => todo_updates.push((call_id, task_id, items)),
            EventKind::SubagentCodingResult {
                call_id,
                task_id,
                name,
                content,
            } => coding_results.push((call_id, task_id, name, content)),
            EventKind::Done { .. } => break,
            EventKind::Error { message } => panic!("{message}"),
            _ => {}
        }
    }
    assert_eq!(todo_updates.len(), 2, "direct and nested todo updates");
    assert!(todo_updates.iter().all(|(call_id, task_id, _)| {
        call_id == "batch" && task_id.starts_with(&format!("{root}:subagent:1:"))
    }));
    let direct = todo_updates
        .iter()
        .find(|(_, task_id, _)| !task_id.contains(":subagent:2:"))
        .expect("direct child todo update");
    assert_eq!(direct.2.len(), 2);
    assert_eq!(direct.2[0].id, 1);
    assert_eq!(direct.2[0].title, "读取项目");
    assert_eq!(
        direct.2[0].status,
        worldbase_protocol::event::TodoStatus::InProgress
    );
    assert_eq!(
        direct.2[1].status,
        worldbase_protocol::event::TodoStatus::NotStarted
    );
    let nested = todo_updates
        .iter()
        .find(|(_, task_id, _)| task_id.contains(":subagent:2:"))
        .expect("nested child todo update");
    assert_eq!(nested.2.len(), 1);
    assert_eq!(
        nested.2[0].status,
        worldbase_protocol::event::TodoStatus::Completed
    );

    assert_eq!(coding_results.len(), 1);
    let (call_id, task_id, name, content) = &coding_results[0];
    assert_eq!(call_id, "batch");
    assert!(task_id.starts_with(&format!("{root}:subagent:1:")));
    assert_eq!(name, "write_workspace_file");
    let payload: Value = serde_json::from_str(content).unwrap();
    assert_eq!(payload["file_path"], "src/sync.ts");
    assert_eq!(payload["content_truncated"], false);
    assert!(payload.get("before_content").is_some());
    assert_eq!(payload["after_content"], "export const value = 2;\n");
    let on_disk = std::fs::read_to_string(hub.workspace.join("src/sync.ts")).unwrap();
    assert_eq!(on_disk, "export const value = 2;\n");

    let replay = dispatch(
        &hub,
        &ctx,
        "chat.resume",
        json!({"streamId": root, "afterSeq": -1}),
    )
    .await
    .unwrap();
    let frames = replay["events"].as_array().unwrap();
    let todo_frames: Vec<_> = frames
        .iter()
        .filter(|frame| frame["kind"] == "subagent_todo_update")
        .collect();
    assert_eq!(todo_frames.len(), 2);
    for frame in &todo_frames {
        assert_eq!(frame["callId"], "batch");
        assert!(frame["taskId"].is_string());
        assert!(frame["items"].is_array());
    }
    assert!(todo_frames
        .iter()
        .any(|frame| frame["items"][0]["status"] == "in-progress"));
    let coding_frames: Vec<_> = frames
        .iter()
        .filter(|frame| frame["kind"] == "subagent_coding_result")
        .collect();
    assert_eq!(coding_frames.len(), 1);
    assert_eq!(coding_frames[0]["callId"], "batch");
    assert_eq!(coding_frames[0]["name"], "write_workspace_file");
    assert!(coding_frames[0]["content"].is_string());
}

#[tokio::test]
async fn disabled_mode_removes_the_tool_and_parallel_prompt() {
    let (_dir, hub, ctx, provider, id) = setup();
    let mut events = hub.event_tx.subscribe();
    dispatch(
        &hub,
        &ctx,
        "chat.send",
        json!({
            "conversationId":id,"text":"direct","subagents":{"mode":"off","maxParallel":6}
        }),
    )
    .await
    .unwrap();
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        match frame.kind {
            EventKind::Done { .. } => break,
            EventKind::Error { message } => panic!("{message}"),
            EventKind::SubagentUpdate { .. } => panic!("disabled delegation"),
            _ => {}
        }
    }
    let requests = provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(!requests[0].2.iter().any(|t| t == "spawn_subagents"));
    assert!(!requests[0].1.contains("Parallel work with subagents"));
}

#[test]
fn parallelism_is_bounded_even_for_non_desktop_hosts() {
    for (options, expected) in [
        (json!({}), 4),
        (json!({"maxParallel":0}), 1),
        (json!({"maxParallel":36}), 36),
        (json!({"maxParallel":255}), 255),
    ] {
        assert_eq!(
            serde_json::from_value::<SubagentOptions>(options)
                .unwrap()
                .parallelism(),
            expected
        );
    }
}

async fn run_delegation(
    prompt: &str,
    mode: &str,
    intent: &str,
    interrupt: Option<&str>,
    denied: bool,
) -> (Vec<SubagentStatus>, bool, usize) {
    let (_dir, hub, _, provider, id) = setup();
    let mut caps = Capabilities::desktop();
    caps.platform = "electron".to_owned();
    let ctx = ConnectionContext::new(caps);
    if denied {
        hub.store
            .set_setting("permissions", &json!({"doc_write":"deny"}))
            .unwrap();
    }
    let mut events = hub.event_tx.subscribe();
    let result = dispatch(&hub, &ctx, "chat.send", json!({
        "conversationId":id, "text":prompt,"authMode":mode,"approvalIntent":intent, "workspaceRoot":hub.workspace
    })).await.unwrap();
    let root = result["streamId"].as_str().unwrap();
    let mut states = vec![];
    let mut interrupted = false;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(6), events.recv())
            .await
            .unwrap()
            .unwrap();
        match frame.kind {
            EventKind::SubagentUpdate { task, .. } if frame.stream_id == root => {
                assert!(!serde_json::to_string(&task)
                    .unwrap()
                    .contains("Private question?"));
                if task.status == SubagentStatus::Reviewing && !interrupted {
                    match interrupt {
                        Some("stop") => {
                            let response = dispatch(
                                &hub,
                                &ctx,
                                "chat.abort",
                                json!({"streamId":task.task_id}),
                            )
                            .await
                            .unwrap();
                            assert_eq!(response["aborted"], 1);
                            interrupted = true;
                        }
                        Some("strict") => {
                            dispatch(
                                &hub,
                                &ctx,
                                worldbase_protocol::method::CHAT_SET_AUTH_MODE,
                                json!({"streamId":root,"authMode":"strict"}),
                            )
                            .await
                            .unwrap();
                            interrupted = true;
                        }
                        _ => {}
                    }
                }
                if prompt != "nested write" || task.parent_task_id.is_some() {
                    states.push(task.status);
                }
            }
            EventKind::PermissionRequest { .. } => panic!("child opened a user permission request"),
            EventKind::HostRequest { request_kind, .. }
                if matches!(
                    request_kind.as_str(),
                    "ask_user" | "sudo_password" | "page_automation"
                ) =>
            {
                panic!("child issued a parent-only host request: {request_kind}")
            }
            EventKind::Error { message } => panic!("{message}"),
            EventKind::Done { .. } if frame.stream_id == root => break,
            _ => {}
        }
    }
    assert_eq!(interrupt.is_some(), interrupted);
    assert!(hub.pending_permissions.lock().unwrap().is_empty());
    assert!(hub.pending_host_requests.lock().unwrap().is_empty());
    let calls = provider.requests.lock().unwrap();
    assert!(calls
        .iter()
        .filter(|(p, _, _)| p == "child write" || p == "ask privately")
        .all(|(_, _, tools)| !tools.iter().any(|t| t == "ask_user")));
    let reviews = calls
        .iter()
        .filter(|(_, s, _)| s.starts_with("Review a single"))
        .count();
    (states, hub.workspace.join("notes.md").is_file(), reviews)
}

#[tokio::test]
async fn a_partial_child_report_is_not_successful_delivery() {
    let (states, _, _) =
        run_delegation("partial delegation", "auto", "verify work", None, false).await;
    assert_eq!(states.last(), Some(&SubagentStatus::Failed));
}

#[tokio::test]
async fn a_stalled_child_returns_a_blocker_instead_of_a_success() {
    let (states, _, _) = run_delegation("recover", "auto", "find image", None, false).await;
    assert_eq!(states.last(), Some(&SubagentStatus::Failed));
}

#[tokio::test]
async fn parent_reviews_direct_and_nested_work_using_only_the_root_user_intent() {
    for prompt in ["write", "nested write"] {
        let (states, written, reviews) =
            run_delegation(prompt, "review", "write notes.md", None, false).await;
        assert_eq!(reviews, 1, "{states:?}");
        assert!(written, "{prompt}: {states:?}");
        assert_eq!(states.last(), Some(&SubagentStatus::Completed));
    }
}

#[tokio::test]
async fn windows_elevation_is_handed_back_even_when_the_parent_is_in_auto_mode() {
    let (states, written, reviews) =
        run_delegation("elevate", "auto", "write notes.md", None, false).await;
    assert_eq!(states.last(), Some(&SubagentStatus::Handoff));
    assert!(!written);
    assert_eq!(reviews, 0);
}

#[tokio::test]
async fn unapproved_work_returns_to_parent_without_a_user_prompt_or_permissions_upgrade() {
    for (mode, intent, denied, expected_reviews) in [
        ("strict", "write notes.md", false, 0),
        ("review", "read only", false, 1),
        ("review", "", false, 0),
        ("auto", "write notes.md", true, 0),
    ] {
        let (states, written, reviews) = run_delegation("write", mode, intent, None, denied).await;
        assert_eq!(reviews, expected_reviews, "{mode}: {states:?}");
        assert!(!written);
        assert_eq!(
            states.last(),
            Some(&SubagentStatus::Handoff),
            "{mode}: {states:?}"
        );
    }
    let (_, written, reviews) =
        run_delegation("write", "auto", "write notes.md", None, false).await;
    assert!(written);
    assert_eq!(reviews, 0);
}

#[tokio::test]
async fn child_page_evaluation_returns_to_parent_without_host_dispatch_in_auto() {
    let (states, _, reviews) = run_delegation("page", "auto", "read title", None, false).await;
    assert_eq!(reviews, 0);
    assert_eq!(states.last(), Some(&SubagentStatus::Handoff));
}

#[tokio::test]
async fn children_cannot_open_questions_to_request_approval_even_in_auto() {
    let (states, _, reviews) = run_delegation("ask", "auto", "ask for approval", None, false).await;
    assert_eq!(reviews, 0);
    assert_eq!(states.last(), Some(&SubagentStatus::Handoff));
}

#[tokio::test]
async fn parent_review_reacts_to_a_child_stop_or_a_live_mode_change() {
    for (interrupt, expected) in [
        ("stop", SubagentStatus::Cancelled),
        ("strict", SubagentStatus::Handoff),
    ] {
        let (states, written, _) =
            run_delegation("write", "review", "review pending", Some(interrupt), false).await;
        assert!(!written);
        assert_eq!(states.last(), Some(&expected), "{states:?}");
    }
}
