use super::*;

const NUDGE: &str = "[TOOL_LOOP_NUDGE]";

#[tokio::test]
async fn a_denied_save_does_not_get_plain_text_completion_nudges() {
    let (hub, provider, workspace, id) = protocol_test_hub(vec![
        tool_turn(
            "write",
            "write_workspace_file",
            json!({"file_path":"new.txt","content":"draft"}),
        ),
        protocol_assistant("Done.", vec![]),
    ]);
    hub.store
        .set_setting("permissions", &json!({"write_workspace_file":"deny"}))
        .unwrap();
    let events = run_protocol_chat_with_context(
        hub.clone(),
        &id,
        ChatRunContext {
            workspace_root: Some(workspace.to_string_lossy().into_owned()),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(provider.requests().len(), 2);
    assert!(!workspace.join("new.txt").exists());
    assert!(events
        .iter()
        .any(|event| matches!(event, EventKind::Done {stop_reason} if stop_reason == "blocked")));
    assert!(!hub
        .store
        .list_messages(&id, 20)
        .unwrap()
        .iter()
        .any(|m| m.content == "Done."));
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn a_denied_write_is_unresolved_after_a_successful_read() {
    let (hub, provider, workspace, id) = protocol_test_hub(vec![
        tool_turn(
            "save",
            "write_workspace_file",
            json!({"file_path":"out.txt","content":"draft"}),
        ),
        tool_turn(
            "check",
            "read_workspace_file",
            json!({"file_path":"in.txt"}),
        ),
        tool_turn(
            "finish",
            FINISH_TASK_TOOL_NAME,
            json!({"status":"completed","task_summary":"Saved the draft."}),
        ),
    ]);
    std::fs::write(workspace.join("in.txt"), "draft").unwrap();
    hub.store
        .set_setting("permissions", &json!({"write_workspace_file":"deny"}))
        .unwrap();
    let events = run_protocol_chat_with_context(
        hub.clone(),
        &id,
        ChatRunContext {
            workspace_root: Some(workspace.to_string_lossy().into_owned()),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(provider.requests().len(), 3);
    assert!(!workspace.join("out.txt").exists());
    assert!(events.iter().any(|event| matches!(event,
        EventKind::ToolResult { call_id, is_error: false, .. } if call_id == "check")));
    assert!(events
        .iter()
        .any(|event| matches!(event, EventKind::Done {stop_reason} if stop_reason == "blocked")));
    assert!(!hub
        .store
        .list_messages(&id, 20)
        .unwrap()
        .iter()
        .any(|m| m.content.contains("Saved the draft.")));
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn interrupted_scheduled_text_is_not_a_completed_report() {
    let (hub, _, workspace, _) = protocol_test_hub(vec![]);
    let mut provider = ProtocolProvider::new(vec![protocol_assistant("Half a report", vec![])]);
    provider.forced_stop = Some("content_filter");
    hub.set_custom_provider(Arc::new(provider));
    let result = run_scheduled_task_with_context(
        hub.clone(),
        "interrupt",
        "check",
        "Produce the report",
        None,
        None,
        ChatRunContext::default(),
    )
    .await;
    assert_eq!(
        result
            .unwrap_err()
            .downcast::<worldbase_scheduler::UnfinishedRun>()
            .unwrap(),
        worldbase_scheduler::UnfinishedRun::Interrupted
    );
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn scheduled_reports_preserve_incomplete_status_through_the_host_bridge() {
    use worldbase_scheduler::UnfinishedRun;
    for (status, expected) in [
        ("partial", Some(UnfinishedRun::Partial)),
        ("blocked", Some(UnfinishedRun::Blocked)),
        ("completed", None),
    ] {
        let (hub, provider, workspace, _) = protocol_test_hub(vec![tool_turn(
            "report",
            FINISH_TASK_TOOL_NAME,
            json!({"status":status,"task_summary":"Draft saved."}),
        )]);
        let result = run_scheduled_task_with_context(
            hub.clone(),
            "outcome",
            "check",
            "Produce the report",
            None,
            None,
            ChatRunContext::default(),
        )
        .await;
        match expected {
            Some(status) => assert_eq!(
                result.unwrap_err().downcast::<UnfinishedRun>().unwrap(),
                status
            ),
            None => result.unwrap(),
        }
        assert_eq!(provider.requests().len(), 1);
        drop(hub);
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[tokio::test]
async fn scheduled_runs_do_not_report_unresolved_paths_as_success() {
    let turns = (0..6)
        .map(|i| {
            tool_turn(
                &format!("bad-{i}"),
                "read_file",
                json!({"path":"[redacted]/file.txt"}),
            )
        })
        .collect();
    let (hub, _, workspace, _) = protocol_test_hub(turns);
    let error = run_scheduled_task_with_context(
        hub.clone(),
        "stuck",
        "check",
        "read file",
        None,
        None,
        ChatRunContext::default(),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("文件位置"), "{error}");
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn a_persistent_image_loop_closes_with_one_visible_blocker_and_no_error() {
    let turns = (0..10)
        .map(|i| {
            tool_turn(
                &format!("image-{i}"),
                "view_image",
                json!({"file_path":"missing.png"}),
            )
        })
        .collect();
    let (hub, provider, workspace, id) = protocol_test_hub(turns);
    let context = ChatRunContext {
        workspace_root: Some(workspace.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    assert_eq!(
        tool_result_order(&events),
        vec![("image-0".into(), true), ("image-1".into(), true)]
    );
    let requests = provider.requests();
    assert!(requests.len() < 10);
    let last = requests
        .last()
        .unwrap()
        .messages
        .last()
        .unwrap()
        .text_view();
    assert!(last.contains("finish_task") && last.contains("blocked"));
    assert!(
        matches!(events.as_slice(), [.., EventKind::AssistantMessage { content, .. }, EventKind::Done { stop_reason }]
        if content.contains("图片") && stop_reason == "blocked")
    );
    let stored = hub.store.list_messages(&id, 20).unwrap();
    assert!(stored.last().unwrap().content.contains("图片"));
    let visible = json!([events, stored]).to_string();
    assert!(!visible.contains("TOOL_LOOP") && !visible.contains("image-2"));
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn draft_guidance_requires_visible_editing_tools_and_keeps_saving_with_the_user() {
    let prompt = |names: &[&str]| {
        let tools = names
            .iter()
            .map(|name| prompt_tool(name, ""))
            .collect::<Vec<_>>();
        document_tools_prompt(&PromptToolContext { tools: &tools }).unwrap_or_default()
    };
    for names in [&["doc_parse"][..], &["doc_write"], &["read_document"], &[]] {
        let text = prompt(names);
        assert!(!text.contains("doc_draft"));
        assert!(!text.contains("xlsx_fill_formula"));
    }
    let text = prompt(&["doc_parse", "doc_draft"]);
    for term in [
        "artifact_id",
        "original file_path",
        "replacement draft",
        "draftPath",
        "saving to the user",
        "xlsx_fill_formula",
        "top-left formula",
        "recalculated",
    ] {
        assert!(text.contains(term));
    }
}

#[test]
fn draft_recovery_uses_fixed_categories_and_clears_after_success() {
    let tools = [prompt_tool("doc_draft", "")];
    let call = tool_turn("id", "doc_draft", json!({"kind":"xlsx","ops":[]}));
    for (error, advice) in [
        ("invalid document artifact id", "artifact_id"),
        ("文档不存在: PRIVATE", "file_path"),
        (
            "doc_draft 需要 artifact_id 或 file_path 之一",
            "artifact_id",
        ),
        ("ops[0] PRIVATE", "xlsx_fill_formula"),
        ("draftConflict: PRIVATE", "Stop editing"),
        ("draftSourceChanged: PRIVATE", "Stop editing"),
    ] {
        let mut state = tool_recovery::ToolRecovery::default();
        state.observe(
            &call.tool_uses(),
            &[tool_execution("id", "doc_draft", error, true)],
        );
        let reply = state.nudge(&tools).unwrap().text_view();
        assert!(reply.contains(advice));
        assert!(!reply.contains("PRIVATE"));
        assert!(!state.repeats(&call));
        let hidden = state.nudge(&[]).unwrap().text_view();
        assert!(!hidden.contains("doc_draft") && !hidden.contains("xlsx_"));
        state.observe(
            &call.tool_uses(),
            &[tool_execution("id", "doc_draft", error, false)],
        );
        assert!(state.nudge(&tools).is_none());
    }
}

#[test]
fn draft_recovery_preserves_denial_priority_and_ignores_unrelated_diagnostics() {
    let tools = [prompt_tool("doc_draft", "")];
    for (tool, kind, error) in [
        ("doc_draft", "pptx", "ops[0] missing slide"),
        ("doc_draft", "xlsx", "unexpected failure"),
        ("doc_parse", "xlsx", "ops[0] invalid"),
        ("other", "xlsx", "invalid document artifact id"),
    ] {
        let mut state = tool_recovery::ToolRecovery::default();
        state.observe(
            &tool_turn("id", tool, json!({"kind":kind})).tool_uses(),
            &[tool_execution("id", tool, error, true)],
        );
        assert!(state.nudge(&tools).is_none());
    }
    let mut state = tool_recovery::ToolRecovery::default();
    state.observe(
        &tool_turn("id", "doc_draft", json!({"kind":"xlsx"})).tool_uses(),
        &[tool_execution("id", "doc_draft", "ops[0] 权限被拒绝", true)],
    );
    let reply = state.nudge(&tools).unwrap().text_view();
    assert!(reply.contains("Leave the denied operation alone"));
    assert!(!reply.contains("xlsx_"));
}

#[test]
fn failed_page_receipts_ignore_timestamps_but_keep_new_http_evidence() {
    let mut recovery = tool_recovery::ToolRecovery::default();
    let fetch = |id| {
        tool_turn(
            id,
            "fetch_webpage",
            json!({"urls":["https://example.org/missing"]}),
        )
    };
    for (id, status, stalled) in [
        ("one", 404, false),
        ("two", 404, true),
        ("three", 503, false),
    ] {
        let receipt =
            json!({"failure_count":1, "results":[{"ok":false, "status":status, "fetched_at":id}]});
        recovery.observe(
            &fetch(id).tool_uses(),
            &[tool_execution(
                id,
                "fetch_webpage",
                &receipt.to_string(),
                false,
            )],
        );
        assert!(recovery.nudge(&[]).unwrap().text_view().contains("URL"));
        assert_eq!(recovery.repeats(&fetch("next")), stalled);
    }
}

#[test]
fn only_the_unchanged_batch_is_suppressed_and_live_polls_stay_available() {
    let mut recovery = tool_recovery::ToolRecovery::default();
    let read = |path| tool_turn("read", "read_file", json!({"path":path}));
    let same = read("notes.txt");
    for i in 1..=3 {
        recovery.observe(
            &same.tool_uses(),
            &[tool_execution("read", "read_file", "same", false)],
        );
        assert_eq!(recovery.repeats(&same), i == 3);
    }
    assert!(recovery.nudge(&[]).unwrap().text_view().contains("Reuse"));
    assert!(!recovery.repeats(&read("other.txt")));
    let mut mixed = same.clone();
    mixed
        .content
        .push(protocol_tool_call("list", "list_dir", json!({})));
    assert!(!recovery.repeats(&mixed));
    let poll = tool_turn("poll", "get_task_status", json!({"id":"job"}));
    for _ in 0..8 {
        recovery.observe(
            &poll.tool_uses(),
            &[tool_execution(
                "poll",
                "get_task_status",
                r#"{"status":"queued"}"#,
                false,
            )],
        );
        assert!(!recovery.repeats(&poll) && recovery.nudge(&[]).is_none());
    }
}

#[tokio::test]
async fn missing_image_gets_one_private_path_hint_then_recovers_with_a_listing() {
    let (hub, provider, workspace, id) = protocol_test_hub(vec![
        tool_turn("miss", "view_image", json!({"file_path":"missing.png"})),
        tool_turn("list", "list_workspace_files", json!({})),
        tool_turn("found", "view_image", json!({"file_path":"actual.png"})),
        finish_turn(),
    ]);
    image::DynamicImage::new_rgb8(1, 1)
        .save(workspace.join("actual.png"))
        .unwrap();
    let context = ChatRunContext {
        workspace_root: Some(workspace.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    assert_eq!(
        tool_result_order(&events),
        vec![
            ("miss".into(), true),
            ("list".into(), false),
            ("found".into(), false)
        ]
    );
    assert!(matches!(events.last(), Some(EventKind::Done { .. })));
    let requests = provider.requests();
    let hint = requests[1]
        .messages
        .iter()
        .map(LlmMessage::text_view)
        .find(|text| text.contains(NUDGE))
        .expect("missing path recovery hint");
    assert!(hint.contains("file_path"));
    assert!(["list_workspace_files", "glob_workspace"]
        .iter()
        .any(|name| has_tool(&requests[1], name) && hint.contains(*name)));
    assert!(json!(requests[2].messages)
        .to_string()
        .contains("actual.png"));
    assert!(requests[3].messages.iter().flat_map(|m| &m.content).any(
        |block| matches!(block, ContentBlock::ImageUrl { url } if url.starts_with("data:image/png;"))
    ));
    for request in &requests[2..] {
        assert!(!json!(request.messages).to_string().contains(NUDGE));
    }
    let stored = hub.store.list_messages(&id, 20).unwrap();
    assert!(!json!([events, stored]).to_string().contains(NUDGE));
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn masked_writes_can_recover_without_dispatching_or_saving_the_bad_proposals() {
    let tag = "[WB_token_0123456789abcdef_123]";
    let (hub, provider, workspace, id) = protocol_test_hub(vec![
        tool_turn(
            "masked-write",
            "write_workspace_file",
            json!({"file_path":"bad.txt","content":tag}),
        ),
        tool_turn(
            "masked-command",
            "run_shell_command",
            json!({"command":format!("cat > bad.txt <<'END'\n{tag}\nEND")}),
        ),
        tool_turn(
            "read",
            "read_workspace_file",
            json!({"file_path":"notes.txt"}),
        ),
        tool_turn(
            "repair",
            "edit_workspace_file",
            json!({"file_path":"notes.txt","old_string":"fixture","new_string":"checked"}),
        ),
        finish_turn(),
    ]);
    hub.store
        .set_setting(worldbase_privacy::SETTING, &json!(true))
        .unwrap();
    let context = ChatRunContext {
        workspace_root: Some(workspace.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let events = run_protocol_chat_with_context(hub.clone(), &id, context).await;
    assert_eq!(
        tool_result_order(&events),
        vec![("read".into(), false), ("repair".into(), false)]
    );
    assert!(!workspace.join("bad.txt").exists());
    assert_eq!(
        std::fs::read_to_string(workspace.join("notes.txt")).unwrap(),
        "protocol checked"
    );
    let requests = provider.requests();
    for request in &requests[1..=2] {
        let wire = json!(request.messages).to_string();
        assert!(wire.contains("unmasked fragment"));
        assert!(!wire.contains("invalid placeholder") && !wire.contains("Check the selected root"));
    }
    let visible = json!([
        events,
        hub.store.list_messages(&id, 20).unwrap(),
        requests[3].messages
    ])
    .to_string();
    for marker in [
        tag,
        "masked-write",
        "masked-command",
        "unmasked fragment",
        NUDGE,
    ] {
        assert!(!visible.contains(marker), "{marker}");
    }
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn stale_alias_blocks_only_the_bad_write_in_a_mixed_batch() {
    let tag = "[WB_email_0123456789abcdef_42]";
    let (hub, _, workspace, id) = protocol_test_hub(vec![
        protocol_assistant(
            "",
            vec![
                protocol_tool_call(
                    "invalid",
                    "write_workspace_file",
                    json!({"file_path":"bad.txt","content":tag}),
                ),
                protocol_tool_call(
                    "valid",
                    "read_workspace_file",
                    json!({"file_path":"notes.txt"}),
                ),
            ],
        ),
        tool_turn(
            "corrected",
            "write_workspace_file",
            json!({"file_path":"report.txt","content":"checked"}),
        ),
        finish_turn(),
    ]);
    let events = run_protocol_chat_with_context(
        hub.clone(),
        &id,
        ChatRunContext {
            workspace_root: Some(workspace.to_string_lossy().into_owned()),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        tool_result_order(&events),
        vec![
            ("invalid".into(), true),
            ("valid".into(), false),
            ("corrected".into(), false),
        ]
    );
    assert!(!workspace.join("bad.txt").exists());
    assert_eq!(
        std::fs::read_to_string(workspace.join("report.txt")).unwrap(),
        "checked"
    );
    let visible = json!([events, hub.store.list_messages(&id, 20).unwrap()]).to_string();
    assert!(visible.contains("unmasked fragment") && visible.contains("protocol fixture"));
    assert!(!visible.contains(tag));
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn consecutive_masked_paths_are_corrected_without_dispatch_or_history() {
    let bad = |id| {
        tool_turn(
            id,
            "read_file",
            json!({"path":"/Users/[redacted]/notes.txt"}),
        )
    };
    let (hub, provider, workspace, id) = protocol_test_hub(vec![
        bad("masked-retry-1"),
        bad("masked-retry-2"),
        tool_turn("valid", "read_file", json!({"path":"notes.txt"})),
        finish_turn(),
    ]);
    let events = run_protocol_chat(hub.clone(), &id).await;
    assert_eq!(tool_result_order(&events), vec![("valid".into(), false)]);
    assert!(matches!(events.last(), Some(EventKind::Done { .. })));
    let requests = provider.requests();
    assert!(json!(requests[2].messages).to_string().contains(NUDGE));
    let last = json!(requests[3].messages).to_string();
    assert!(last.contains("protocol fixture"));
    let stored = hub.store.list_messages(&id, 20).unwrap();
    let visible = json!([events, stored]).to_string();
    for marker in ["masked-retry-", "[redacted]", NUDGE] {
        assert!(!last.contains(marker) && !visible.contains(marker));
    }
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}
