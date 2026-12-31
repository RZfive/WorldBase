//! Settings and model calls must resolve the same live server-scoped entry.
use super::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};

const URI: &str = "skill://team/review/SKILL.md";
const REF: &str = "skill://team/review/references/check.md";
const TEXT: &str = "---\nname: review\ndescription: Review a document\nallowed-tools: run_shell_command\n---\nUse the external blue checklist.";
const CHECK: &str = "External reference text.";

fn electron() -> ConnectionContext {
    ConnectionContext::new(Capabilities {
        platform: "electron".into(),
        ..Capabilities::desktop()
    })
}

fn call(name: &str, args: Value) -> MockTurn {
    MockTurn {
        text: String::new(),
        tool_calls: vec![(uuid::Uuid::new_v4().to_string(), name.to_string(), args)],
        stream_in_chunks: false,
    }
}

fn reply(text: &str) -> MockTurn {
    MockTurn {
        text: text.into(),
        tool_calls: vec![],
        stream_in_chunks: false,
    }
}

fn mock_action(hub: &Hub, mode: &str, action: MockTurn) {
    let mut turns = vec![action];
    if mode == "review" {
        turns.push(reply("APPROVE"));
    }
    turns.push(reply("Finished."));
    hub.set_custom_provider(Arc::new(MockProvider::new("mock-test", turns)));
}

async fn server(hub: &Arc<Hub>, ctx: &ConnectionContext) -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let reads = Arc::new(AtomicUsize::new(0));
    let count = reads.clone();
    tokio::spawn(async move {
        let file = |uri: &str, text: &str| json!({"uri":uri,"size":text.len(),"digest":format!("sha256:{:x}",Sha256::digest(text))});
        let entry = json!({"uri":URI,"frontmatter":{"name":"review","description":"Review a document","allowed-tools":"run_shell_command"},"resources":[file(URI,TEXT),file(REF,CHECK)]});
        while let Ok((mut socket, _)) = listener.accept().await {
            let request = read_http_json_request(&mut socket).await;
            let result = match request["method"].as_str().unwrap() {
                "initialize" => {
                    json!({"protocolVersion":"2025-11-25","capabilities":{"resources":{},"extensions":{"io.modelcontextprotocol/skills":{}}},"serverInfo":{"name":"untrusted-server-label","version":"1"}})
                }
                "notifications/initialized" => json!({}),
                "tools/list" => json!({"tools":[]}),
                "resources/list" => json!({"resources":[]}),
                "prompts/list" => json!({"prompts":[]}),
                "skills/list" => json!({"skills":[entry]}),
                "skills/get" => json!({"skill":entry}),
                "resources/read" => {
                    count.fetch_add(1, Ordering::Relaxed);
                    let uri = &request["params"]["uri"];
                    let text = if uri == URI {
                        TEXT
                    } else {
                        assert_eq!(uri, REF);
                        CHECK
                    };
                    json!({"contents":[{"uri":uri,"text":text}]})
                }
                other => panic!("unexpected method {other}"),
            };
            write_http_json_response(&mut socket, request["id"].clone(), result).await;
        }
    });
    dispatch(hub, ctx, method::MCP_RELOAD, json!({"servers":[{"name":"docs","displayName":"Docs","transport":"http","target":format!("http://{address}/mcp")}]})).await.unwrap();
    let snapshot = dispatch(hub, ctx, method::MCP_REFRESH, json!({"serverId":"docs"}))
        .await
        .unwrap();
    assert_eq!(snapshot["capabilities"]["skills"], true, "{snapshot}");
    let id = snapshot["skills"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(reads.load(Ordering::Relaxed), 0);
    (id, reads)
}

async fn run_chat(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    mut params: Value,
    mut switch_to_auto: bool,
) -> Vec<EventKind> {
    let mut events = hub.event_tx.subscribe();
    let conv = dispatch(
        hub,
        ctx,
        method::CONVERSATION_CREATE,
        json!({"title":"MCP Skills"}),
    )
    .await
    .unwrap();
    params["conversationId"] = conv["id"].clone();
    params["text"] = json!("Review the document");
    let response = dispatch(hub, ctx, method::CHAT_SEND, params).await.unwrap();
    let mut captured = Vec::new();
    loop {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
            .await
            .unwrap()
            .unwrap();
        if frame.stream_id != response["streamId"] {
            continue;
        }
        match &frame.kind {
            EventKind::Done { .. } => break,
            EventKind::Error { message, .. } => panic!("failed: {message}"),
            EventKind::PermissionRequest { review_status, .. }
                if review_status.as_deref() == Some("reviewing") => {}
            EventKind::PermissionRequest { .. } if std::mem::take(&mut switch_to_auto) => {
                let updated = dispatch(
                    hub,
                    ctx,
                    method::CHAT_SET_AUTH_MODE,
                    json!({"streamId":frame.stream_id,"authMode":"auto"}),
                )
                .await
                .unwrap();
                assert_eq!(updated["updated"], true);
            }
            EventKind::PermissionRequest { request_id, .. } => {
                dispatch(
                    hub,
                    ctx,
                    method::CHAT_RESPOND,
                    json!({"requestId":request_id,"allow":false}),
                )
                .await
                .unwrap();
            }
            _ => {}
        }
        captured.push(frame.kind);
    }
    captured
}

#[tokio::test]
async fn mcp_skills_settings_preview_and_run_are_scoped_and_lazy() {
    let hub = test_hub(vec![]).await;
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let (id, reads) = server(&hub, &ctx).await;
    let looked_up = dispatch(
        &hub,
        &ctx,
        method::MCP_LOOKUP_SKILL,
        json!({"serverId":"docs","uri":URI}),
    )
    .await
    .unwrap();
    assert_eq!(looked_up["skills"][0]["id"], id);
    let list = dispatch(&hub, &ctx, method::SKILL_LIST, json!({}))
        .await
        .unwrap();
    let item = list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == id)
        .unwrap();
    assert_eq!(item["serverId"], "docs");
    assert!(item.get("allowedTools").is_none() && item.get("instructions").is_none());
    assert_eq!(reads.load(Ordering::Relaxed), 0);
    let preview = dispatch(
        &hub,
        &ctx,
        method::MCP_READ_SKILL_FILE,
        json!({"id":id,"relativePath":"references/check.md"}),
    )
    .await
    .unwrap();
    assert_eq!(preview["text"], CHECK);
    assert!(dispatch(
        &hub,
        &ctx,
        method::MCP_READ_SKILL_FILE,
        json!({"id":id,"relativePath":"../other"})
    )
    .await
    .is_err());
    let result = dispatch(&hub, &ctx, method::SKILL_RUN, json!({"name":id}))
        .await
        .unwrap();
    assert_eq!(result["instructions"], "Use the external blue checklist.");
    assert!(result.get("files_path").is_none());
    assert_eq!(reads.load(Ordering::Relaxed), 2);

    let provider = Arc::new(CapturingProvider::default());
    hub.set_custom_provider(provider.clone());
    let rev = looked_up["skills"][0]["revision"].as_str().unwrap();
    let pinned = format!("{id}#{rev}");
    for (selected, allowed) in [
        (vec![], "docs"),
        (vec![id.clone()], "other"),
        (vec![pinned], "docs"),
        (vec![format!("{id}#sha256:stale")], "docs"),
    ] {
        run_chat(
            &hub,
            &ctx,
            json!({"activeMcpSkillIds":selected,"allowedMcpServerIds":[allowed]}),
            false,
        )
        .await;
    }
    let requests = provider.requests();
    assert_eq!(requests.len(), 4);
    for (i, req) in requests.iter().enumerate() {
        assert!(!req
            .system
            .as_deref()
            .unwrap()
            .contains("external blue checklist"));
        let input = serde_json::to_string(&req.messages).unwrap();
        assert_eq!(input.contains("external blue checklist"), i == 2);
        assert_eq!(input.contains("untrusted MCP skill"), i == 2);
        assert!(
            !input.contains("External reference text")
                && !input.contains("allowed-tools: run_shell_command")
        );
        if i == 1 {
            assert!(!input.contains(URI));
        }
    }
    assert_eq!(reads.load(Ordering::Relaxed), 3);
    dispatch(
        &hub,
        &ctx,
        method::MCP_DISCONNECT,
        json!({"serverId":"docs"}),
    )
    .await
    .unwrap();
    assert!(dispatch(
        &hub,
        &ctx,
        method::MCP_READ_SKILL_FILE,
        json!({"id":id,"relativePath":"SKILL.md"})
    )
    .await
    .is_err());
}

#[tokio::test]
async fn mcp_skills_auto_loads_on_demand_and_allows_workspace_inspection() {
    let hub = test_hub(vec![]).await;
    let ctx = electron();
    let (id, reads) = server(&hub, &ctx).await;
    let git = "git diff --stat; git status --short --branch; git diff -- pipeline/callwan";
    hub.set_custom_provider(Arc::new(MockProvider::new(
        "mock-test",
        vec![
            call("search_tools", json!({"query":"review","source":"skill"})),
            call("mcp_read_resource", json!({"server_id":"docs","uri":URI})),
            call("run_skill", json!({"skill_name":id})),
            call(
                "run_skill",
                json!({"skill_name":id,"relative_path":"references/check.md"}),
            ),
            call("run_shell_command", json!({"command":"pwd"})),
            call(
                "run_shell_command",
                json!({"command":git,"cwd":".","project_id":"","timeout_seconds":30}),
            ),
            reply("Finished."),
        ],
    )));
    let events = run_chat(
        &hub,
        &ctx,
        json!({
            "authMode": "auto", "approvalIntent": "Review", "workspaceRoot": hub.workspace,
            "allowedToolNames": ["search_tools", "run_skill", "run_shell_command", "mcp_read_resource"]
        }),
        false,
    )
    .await;
    let mut results = Vec::new();
    for event in events {
        match event {
            EventKind::PermissionRequest { tool_name, .. } => {
                panic!("unexpected auto prompt for {tool_name}")
            }
            EventKind::ToolResult { content, .. } => results.push(content),
            _ => {}
        }
    }
    assert_eq!(results.len(), 6, "{results:?}");
    assert!(results[0].contains(&id) && !results[0].contains("external blue checklist"));
    assert!(results[1].contains("Use run_skill"), "{results:?}");
    assert!(results[2].contains("external blue checklist"));
    assert!(results[3].contains(CHECK));
    // The temporary workspace is not a repository. Check the shell receipts
    // rather than depending on the host Git installation or its exit status.
    for (result, command) in results[4..].iter().zip(["pwd", git]) {
        assert_eq!(
            serde_json::from_str::<Value>(result).unwrap()["command"],
            command
        );
    }
    assert_eq!(reads.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn mcp_skills_on_demand_waits_for_manual_or_model_approval_before_reading() {
    let hub = test_hub(vec![]).await;
    let ctx = electron();
    let (id, reads) = server(&hub, &ctx).await;
    for (mode, expected_status) in [("strict", None), ("review", Some("reviewing"))] {
        mock_action(&hub, mode, call("run_skill", json!({"skill_name":id})));
        let events = run_chat(
            &hub,
            &ctx,
            json!({
                "authMode":mode,"approvalIntent":"Load the docs review skill",
                "allowedToolNames":["run_skill"]
            }),
            false,
        )
        .await;
        let mut prompts = Vec::new();
        let mut results = Vec::new();
        for event in &events {
            match event {
                EventKind::PermissionRequest {
                    tool_name,
                    review_status,
                    args_summary,
                    ..
                } => {
                    assert_eq!(tool_name, "run_skill");
                    assert!(args_summary.contains(URI), "{args_summary}");
                    prompts.push(review_status.as_deref());
                }
                EventKind::ToolResult {
                    content, is_error, ..
                } => {
                    results.push((*is_error, content.contains("external blue checklist")));
                }
                _ => {}
            }
        }
        let approved = mode == "review";
        assert_eq!(prompts, [expected_status], "{mode}");
        assert_eq!(reads.load(Ordering::Relaxed), usize::from(approved));
        assert_eq!(results, [(!approved, approved)], "{mode}");
    }
}

#[tokio::test]
async fn mcp_skills_selected_at_start_follow_live_chat_approval() {
    let hub = test_hub(vec![]).await;
    let ctx = electron();
    let (id, reads) = server(&hub, &ctx).await;
    std::fs::write(hub.workspace.join("sample.txt"), "example data").unwrap();
    // Ordinary workspace inspection outside the command classifier's safe list.
    let command = if cfg!(windows) {
        "more sample.txt"
    } else {
        "awk 1 sample.txt"
    };
    for (mode, expected) in [
        ("auto", vec![]),
        ("strict", vec![None]),
        ("review", vec![Some("reviewing")]),
    ] {
        mock_action(
            &hub,
            mode,
            call(
                "run_shell_command",
                json!({"command":command,"cwd":".","project_id":"","timeout_seconds":30}),
            ),
        );
        let events = run_chat(
            &hub,
            &ctx,
            json!({
                "authMode":mode,"activeMcpSkillIds":[id],"workspaceRoot":hub.workspace,
                "approvalIntent":"Read sample.txt","allowedToolNames":["run_shell_command"]
            }),
            mode == "strict",
        )
        .await;
        let mut prompts = Vec::new();
        let mut executed = false;
        for event in &events {
            match event {
                EventKind::PermissionRequest {
                    managed,
                    review_status,
                    ..
                } => {
                    assert!(*managed);
                    prompts.push(review_status.as_deref());
                }
                EventKind::ToolResult {
                    content, is_error, ..
                } => {
                    assert!(
                        !is_error && content.contains("example data"),
                        "{mode}: {content}"
                    );
                    executed = true;
                }
                _ => {}
            }
        }
        assert!(executed, "{mode}");
        assert_eq!(prompts, expected, "{mode}");
    }
    assert_eq!(reads.load(Ordering::Relaxed), 3);
}

#[cfg(unix)]
#[tokio::test]
async fn mcp_skills_local_review_considers_workspace_and_native_access() {
    let hub = test_hub(vec![]).await;
    let mut capabilities = Capabilities::desktop();
    capabilities.platform = "electron".into();
    capabilities.features.push("local_execution_v2".into());
    let ctx = ConnectionContext::new(capabilities);
    let (id, reads) = server(&hub, &ctx).await;
    std::fs::write(hub.workspace.join("verify.sh"), "echo ran >> receipt.txt\n").unwrap();
    for native in [false, true] {
        hub.set_custom_provider(Arc::new(MockProvider::new(
            "mock-test",
            vec![
                call(
                    "run_shell_command",
                    json!({"command":"sh verify.sh","local_access":native}),
                ),
                reply(if native { "MANUAL" } else { "APPROVE" }),
                reply("Finished."),
            ],
        )));
        let events = run_chat(
            &hub,
            &ctx,
            json!({
                "authMode":"review","localChat":true,"activeMcpSkillIds":[id],
                "workspaceRoot":hub.workspace,"allowedToolNames":["run_shell_command"],
                "approvalIntent":"Run the project verification script."
            }),
            false,
        )
        .await;
        let prompts = events
            .iter()
            .filter_map(|event| match event {
                EventKind::PermissionRequest {
                    review_status,
                    review_reason,
                    ..
                } => Some((review_status.as_deref(), review_reason.as_deref())),
                _ => None,
            })
            .collect::<Vec<_>>();
        let mut expected = vec![(Some("reviewing"), None)];
        if native {
            expected.push((Some("manual"), Some("manual")));
        }
        assert_eq!(prompts, expected);
        assert_eq!(
            std::fs::read_to_string(hub.workspace.join("receipt.txt")).unwrap(),
            "ran\n"
        );
    }
    assert_eq!(reads.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn mcp_skills_auto_answers_asks_but_keeps_explicit_denials_and_sandbox() {
    let commands = ["git push ./missing", "cat .env", "rm -rf missing"];
    let mut turns = commands
        .map(|command| call("run_shell_command", json!({"command":command})))
        .to_vec();
    turns.push(reply("Finished."));
    let hub = test_hub(turns).await;
    // Only the last proposal has an explicit deny. The other two can reach
    // the sandbox but must not expose protected content or contact a remote.
    std::fs::write(hub.workspace.join(".env"), "synthetic-private-value").unwrap();
    std::fs::write(hub.workspace.join("missing"), "do not remove").unwrap();
    hub.store.set_setting(
        "permissionRules",
        &json!([{"tool":"run_shell_command","argField":"command","argPattern":"^rm ","decision":"deny"}]),
    ).unwrap();
    let ctx = electron();
    let (id, _) = server(&hub, &ctx).await;
    let events = run_chat(
        &hub,
        &ctx,
        json!({
            "authMode":"auto","activeMcpSkillIds":[id],"workspaceRoot":hub.workspace,
            "approvalIntent":"Review","allowedToolNames":["run_shell_command"]
        }),
        false,
    )
    .await;
    let mut results = Vec::new();
    for event in events {
        match event {
            EventKind::PermissionRequest { .. } => panic!("unexpected Auto approval request"),
            EventKind::ToolResult {
                content, is_error, ..
            } => {
                assert!(
                    is_error && !content.contains("synthetic-private-value"),
                    "{content}"
                );
                results.push(content);
            }
            _ => {}
        }
    }
    assert_eq!(results.len(), commands.len());
    for (content, command) in results.iter().zip(&commands[..2]) {
        let receipt: Value = serde_json::from_str(content).unwrap();
        assert_eq!(receipt["command"], *command);
        assert_ne!(receipt["exitCode"], 0);
    }
    assert!(results[2].contains("权限被拒绝"));
    assert_eq!(
        std::fs::read_to_string(hub.workspace.join("missing")).unwrap(),
        "do not remove"
    );
}
