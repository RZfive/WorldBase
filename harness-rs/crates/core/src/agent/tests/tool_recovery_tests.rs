use super::*;

const NUDGE: &str = "[TOOL_LOOP_NUDGE]";

#[test]
fn request_output_uses_free_context_independently_of_the_compaction_reserve() {
    let budget = model_token_budget(1_000_000);
    assert_eq!(budget.request_output_tokens(43_528, None), 948_280);
    let glm = model_output_limit(None, "GLM-5.4");
    assert_eq!(budget.request_output_tokens(43_528, glm), 128_000);
    assert_eq!(model_output_limit(None, "glm-5.4-other"), None);
    let smaller = model_token_budget(128_000);
    assert_eq!(smaller.request_output_tokens(90_000, glm), 34_000);
    assert_eq!(smaller.request_output_tokens(70_000, glm), 54_000);
    assert_eq!(smaller.request_output_tokens(70_000, Some(2048)), 2048);
    let tiny = model_token_budget(8192);
    assert_eq!(tiny.request_output_tokens(4096, None), 3840);
    assert_eq!(tiny.request_output_tokens(8192, None), 1);
}

#[test]
fn route_output_metadata_overrides_fallback_and_does_not_change_context() {
    let entry = serde_json::from_value(json!({
        "id":"p", "name":"P", "models":[
            {"id":"glm-5.4","contextWindowTokens":1_000_000,"maxOutputTokens":64_000},
            {"id":"other","maxOutputTokens":200_000},
            {"id":"old","contextWindowK":64}
        ]
    }))
    .unwrap();
    assert_eq!(model_output_limit(Some(&entry), "glm-5.4"), Some(64_000));
    assert_eq!(model_output_limit(Some(&entry), "other"), Some(200_000));
    assert_eq!(model_output_limit(Some(&entry), "old"), None);
    assert_eq!(
        provider_context_window_tokens(Some(&entry), "glm-5.4", "anthropic"),
        1_000_000
    );
}

#[tokio::test]
async fn bot_length_stop_resumes_after_receipts_without_replaying_the_truncated_batch() {
    let (hub, _, workspace, id) = protocol_test_hub(vec![]);
    let mut provider = ProtocolProvider::new(vec![
        tool_turn(
            "read",
            "read_workspace_file",
            json!({"file_path":"notes.txt"}),
        ),
        protocol_assistant(
            "discard-draft",
            vec![
                protocol_tool_call(
                    "cut",
                    "write_workspace_file",
                    json!({"file_path":"no.txt","content":"uncommitted"}),
                ),
                protocol_tool_call(
                    "cut-finish",
                    FINISH_TASK_TOOL_NAME,
                    json!({"task_summary":"discard-report"}),
                ),
            ],
        ),
        tool_turn(
            "read-next",
            "read_workspace_file",
            json!({"file_path":"other.txt"}),
        ),
        finish_turn(),
    ]);
    std::fs::write(workspace.join("other.txt"), "verified").unwrap();
    provider.forced_stops = vec![None, Some("max_tokens")];
    let provider = Arc::new(provider);
    hub.set_custom_provider(provider.clone());
    let context = ChatRunContext {
        workspace_root: Some(workspace.to_string_lossy().into_owned()),
        read_only_workspace_roots: Some(Vec::new()),
        allowed_tool_names: vec!["read_workspace_file".into()],
        ..Default::default()
    };
    let events = collect_protocol_chat_as(hub.clone(), &id, context, None, true).await;
    assert!(
        matches!(events.last(), Some(EventKind::Done { .. })),
        "{events:?}"
    );
    assert_eq!(
        tool_result_order(&events),
        vec![("read".into(), false), ("read-next".into(), false)]
    );
    assert!(!workspace.join("no.txt").exists());
    let requests = provider.requests();
    assert_eq!(requests.len(), 4);
    for (i, request) in requests.iter().enumerate() {
        assert!(request.options.exact_output_budget);
        let estimated = TokenEstimator::new().estimate_request(
            &request.system,
            &request.messages,
            &request.tools,
        );
        assert_eq!(
            request.max_tokens,
            model_token_budget(DEFAULT_CONTEXT_WINDOW_TOKENS)
                .request_output_tokens(estimated, None)
        );
        let text = format!("{:?}", request.messages);
        assert_eq!(text.contains("WB_OUTPUT_LIMIT_RECOVERY"), i == 2);
        assert!(!text.contains("discard-") && !text.contains("uncommitted"));
        if i >= 2 {
            assert!(text.contains("protocol fixture"));
        }
    }
    let saved = format!("{:?}", hub.store.list_messages(&id, 20).unwrap());
    assert!(!saved.contains("discard-") && !saved.contains("uncommitted"));
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn bot_first_turn_bounds_consecutive_stalls_and_resumes_only_length() {
    for reason in [
        "length",
        "max_tokens",
        "partial",
        "content_filter",
        "budget_exceeded",
        "max_duration",
        "reasoning_deadline_exceeded",
    ] {
        let (hub, _, workspace, id) = protocol_test_hub(vec![]);
        let mut provider = ProtocolProvider::new(vec![finish_turn(); 3]);
        provider.forced_stops = vec![Some(reason); 3];
        let provider = Arc::new(provider);
        hub.set_custom_provider(provider.clone());
        let context = ChatRunContext {
            workspace_root: Some(workspace.to_string_lossy().into_owned()),
            read_only_workspace_roots: Some(Vec::new()),
            ..Default::default()
        };
        let events = collect_protocol_chat_as(hub.clone(), &id, context, None, true).await;
        assert!(
            matches!(events.last(), Some(EventKind::Error { message }) if message.contains(reason))
        );
        let resumes = matches!(reason, "length" | "max_tokens");
        assert_eq!(provider.requests().len(), if resumes { 3 } else { 1 });
        assert_eq!(hub.store.list_messages(&id, 20).unwrap().len(), 1);
        drop(hub);
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[test]
fn active_tasks_outlive_the_old_wall_clock_limit_but_not_provider_deadlines() {
    let hours = |h: u64| std::time::Duration::from_secs(h * 3600);
    assert!(!run_expired(hours(41), hours(40), false));
    assert!(run_expired(hours(41), hours(33), false));
    assert!(run_expired(hours(24), hours(23), true));
    assert!(!run_expired(hours(23), hours(22), true));
}

#[tokio::test]
async fn chat_and_bot_recover_each_new_step_without_replaying_partial_calls() {
    for bot in [false, true] {
        let (hub, _, workspace, id) = protocol_test_hub(vec![]);
        let mut turns = Vec::new();
        let mut stops = Vec::new();
        for i in 1..=5 {
            turns.push(tool_turn(
                &format!("cut-{i}"),
                "write_workspace_file",
                json!({"file_path":"partial.txt","content":"never run this"}),
            ));
            stops.push(Some(if i % 2 == 1 { "length" } else { "max_tokens" }));
            let file = format!("note-{i}.txt");
            std::fs::write(workspace.join(&file), format!("evidence-{i}")).unwrap();
            turns.push(tool_turn(
                &format!("read-{i}"),
                "read_workspace_file",
                json!({"file_path":file}),
            ));
            stops.push(None);
        }
        turns.push(finish_turn());
        let mut provider = ProtocolProvider::new(turns);
        provider.forced_stops = stops;
        let provider = Arc::new(provider);
        hub.set_custom_provider(provider.clone());
        let events = collect_protocol_chat_as(
            hub.clone(),
            &id,
            ChatRunContext {
                workspace_root: Some(workspace.to_string_lossy().into_owned()),
                read_only_workspace_roots: bot.then(Vec::new),
                ..Default::default()
            },
            None,
            bot,
        )
        .await;
        assert!(
            matches!(events.last(), Some(EventKind::Done { .. })),
            "{events:?}"
        );
        assert_eq!(tool_result_order(&events).len(), 5);
        let requests = provider.requests();
        assert_eq!(requests.len(), 11);
        for (n, request) in requests.iter().enumerate() {
            let payload = format!("{:?}", request.messages);
            assert!(!payload.contains("partial.txt"));
            assert_eq!(payload.matches("WB_OUTPUT_LIMIT_RECOVERY").count(), n % 2);
        }
        assert!(!workspace.join("partial.txt").exists());
        assert!(
            !format!("{:?}", hub.store.list_messages(&id, 100).unwrap()).contains("partial.txt")
        );
        drop(hub);
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[test]
fn changed_observations_and_new_siblings_break_an_alternating_cycle() {
    let mut state = tool_recovery::ToolRecovery::default();
    let read = |path| tool_turn("new", "read_file", json!({"path":path}));
    for i in 0..8 {
        let target = if i % 2 == 0 { "a" } else { "b" };
        let changed = state.observe(
            &read(target).tool_uses(),
            &[tool_execution(
                &i.to_string(),
                "read_file",
                "unchanged",
                false,
            )],
        );
        assert_eq!(changed, i < 2);
    }
    assert!(state.repeats(&read("a")));
    assert!(state.repeats(&read("b")));
    assert!(!state.repeats(&finish_turn()));
    let mut mixed = read("a");
    mixed.content.push(protocol_tool_call(
        "third",
        "read_file",
        json!({"path":"c"}),
    ));
    assert!(!state.repeats(&mixed));
    assert!(state.observe(
        &mixed.tool_uses(),
        &[
            tool_execution("new", "read_file", "unchanged", false),
            tool_execution("third", "read_file", "changed", false),
        ]
    ));
    for i in 0..600 {
        assert!(state.observe(
            &read("a").tool_uses(),
            &[tool_execution("same", "read_file", &i.to_string(), false)]
        ));
        assert!(!state.repeats(&read("a")) && !state.exhausted());
    }
}

#[test]
fn long_reconciliation_reads_are_not_a_loop_and_do_not_inflate_receipts() {
    let mut state = tool_recovery::ToolRecovery::default();
    for pass in 0..2 {
        for i in 0..160 {
            let name = "read_workspace_file";
            let path = format!("untrusted_{i}");
            let call = tool_turn("id", name, json!({"file_path":path}));
            let row = json!({"file_path":path,"start_line":1,"has_more":false,"truncated":i==0});
            assert!(!state.repeats(&call));
            assert_eq!(
                state.observe(
                    &call.tool_uses(),
                    &[tool_execution("id", name, &row.to_string(), false)]
                ),
                pass == 0
            );
            assert!(!state.exhausted());
        }
    }
    let progress = state.progress(&[]).unwrap().text_view();
    assert!(progress.contains("159 distinct") && !progress.contains("untrusted"));
    state.steer();
    assert!(state.progress(&[]).is_none());
}

#[test]
fn active_command_output_renews_progress_but_poll_clocks_do_not() {
    let mut state = tool_recovery::ToolRecovery::default();
    let name = "get_command_status";
    let call = tool_turn("id", name, json!({"command_id":"build"}));
    for i in 0..60 {
        let row = json!({"status":"running","duration_ms":i,"stdoutTail":i.min(30)});
        assert_eq!(
            state.observe(
                &call.tool_uses(),
                &[tool_execution("id", name, &row.to_string(), false)]
            ),
            i <= 30
        );
        if i <= 30 {
            assert!(!state.repeats(&call) && !state.exhausted());
        }
    }
    assert!(state.exhausted());
}

#[test]
fn preflight_rejects_empty_page_batch_and_accepts_correction() {
    let mut state = tool_recovery::ToolRecovery::default();
    let page = |steps| {
        tool_turn(
            "id",
            "interact_current_page",
            json!({"action":"batch","actions":steps}),
        )
    };
    assert!(state.repeats(&page(json!([]))));
    assert!(state
        .nudge(&[])
        .unwrap()
        .text_view()
        .contains("nonempty actions array"));
    assert!(!state.repeats(&page(json!([{"action":"click","ref":"e1"}]))));
}

#[test]
fn project_transport_metadata_does_not_hide_a_loop_but_body_changes_count() {
    let receipt = |date, body| {
        result_fingerprint(
            "call_project_api",
            &json!({"headers":{"Date":date,"x-request-id":date},"body":body}).to_string(),
        )
    };
    assert_eq!(receipt(1, "a"), receipt(2, "a"));
    assert_ne!(receipt(1, "a"), receipt(2, "b"));
}

#[tokio::test]
async fn checkpoint_covers_live_tail_beyond_the_history_lookup_window() {
    let (hub, _, workspace, id) = protocol_test_hub(vec![]);
    let mut checkpoint = CompactionCheckpoint::default();
    for i in 0..515 {
        let message =
            serde_json::from_value(json!({"role":"user","content":format!("receipt-{i}")}))
                .unwrap();
        let row = hub.store.append_message(&id, &message).unwrap();
        if i == 14 {
            checkpoint.last_summarized_message_id = row;
        }
    }
    let rows = compaction_source_history(&hub.store, &id, Some(&checkpoint), 501);
    assert_eq!(rows.len(), 500);
    assert_eq!(rows[0].content, "receipt-15");
    assert_eq!(rows[499].content, "receipt-514");
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn chat_and_bot_continue_across_checkpoint_with_current_receipts() {
    for bot in [false, true] {
        let (hub, _, workspace, id) = protocol_test_hub(vec![]);
        let count = CHECKPOINT_INTERVAL + 2;
        let mut turns = Vec::new();
        for i in 0..count {
            let path = format!("receipt-{i}.txt");
            std::fs::write(workspace.join(&path), "ok").unwrap();
            turns.push(tool_turn(
                &format!("read-{i}"),
                "read_workspace_file",
                json!({"file_path":path}),
            ));
        }
        turns.push(finish_turn());
        let provider = Arc::new(ProtocolProvider::new(turns));
        hub.set_custom_provider(provider.clone());
        let context = ChatRunContext {
            workspace_root: Some(workspace.to_string_lossy().into_owned()),
            read_only_workspace_roots: Some(Vec::new()),
            allowed_tool_names: vec!["read_workspace_file".into()],
            ..Default::default()
        };
        let events = collect_protocol_chat_as(hub.clone(), &id, context, None, bot).await;
        assert!(
            matches!(events.last(), Some(EventKind::Done { .. })),
            "{:?}",
            events.last()
        );
        assert_eq!(
            tool_result_order(&events)
                .iter()
                .filter(|(_, error)| !error)
                .count(),
            count
        );
        assert!(events
            .iter()
            .any(|e| matches!(e,EventKind::Notice{text} if text.contains("自动续跑第 2 段"))));
        let requests = provider.requests();
        assert_eq!(requests.len(), count + 1);
        let progress: Vec<_> = requests
            .last()
            .unwrap()
            .messages
            .iter()
            .map(LlmMessage::text_view)
            .filter(|s| s.contains("[RUN_RECEIPTS]"))
            .collect();
        assert_eq!(progress.len(), 1);
        assert!(progress[0].contains(&format!("{count} distinct")));
        drop(hub);
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[tokio::test]
async fn long_spilled_results_compare_full_contents_not_random_artifact_names() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = tool_recovery::ToolRecovery::default();
    let call = tool_turn("read", "read_file", json!({"path":"huge"}));
    for (id, middle, fresh) in [("a", "one", true), ("b", "one", false), ("c", "two", true)] {
        let padding = "a".repeat(60_000);
        let payload = json!({"content":format!("{padding}{middle}{padding}")});
        let (content, failed, _, original) =
            process_tool_result(Ok(payload), "read_file", id, Some(dir.path())).await;
        assert!(original.is_some() && !failed);
        let mut result = tool_execution(id, "read_file", &content, false);
        result.original_fingerprint = original;
        assert_eq!(state.observe(&call.tool_uses(), &[result]), fresh);
    }
}

#[tokio::test]
async fn distinct_failed_guesses_without_progress_stop_in_chat_and_bot() {
    for bot in [false, true] {
        let turns = (0..22)
            .map(|i| {
                tool_turn(
                    &format!("err-{i}"),
                    "read_workspace_file",
                    json!({"file_path":format!("missing-{i}.txt")}),
                )
            })
            .collect();
        let (hub, provider, workspace, id) = protocol_test_hub(turns);
        let events = collect_protocol_chat_as(
            hub.clone(),
            &id,
            ChatRunContext {
                workspace_root: Some(workspace.to_string_lossy().into_owned()),
                read_only_workspace_roots: bot.then(Vec::new),
                ..Default::default()
            },
            None,
            bot,
        )
        .await;
        assert!(
            matches!(events.last(), Some(EventKind::Error{message}) if message.contains("[TOOL_LOOP]"))
        );
        assert!(provider.requests().len() < 22);
        assert!(tool_result_order(&events).iter().all(|(_, error)| *error));
        drop(hub);
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[test]
fn page_batches_with_missing_action_keep_their_steps_and_share_replay_protection() {
    let name = "interact_current_page";
    let steps = json!([
        {"action":"input","ref":"e1","text":"item"},
        {"action":"click","name":"Lookup","ref":"e2"},
        {"action":"wait_for","text":"Found","timeout":15000}
    ]);
    let mut args = json!({"actions":steps, "tab_id":"one", "include_snapshot":true});
    let mut call = tool_turn("id", name, args.clone());
    tool_recovery::normalize_page_batches(&mut call);
    args["action"] = json!("batch");
    assert_eq!(call.tool_uses()[0].2, args);
    let mut state = tool_recovery::ToolRecovery::default();
    let stopped = json!({"action_result":{"type":"batch","ok":false,"completed":2}});
    state.record_attempt(
        &args,
        &tool_execution("id", name, &stopped.to_string(), true),
    );
    assert!(state.repeats(&call));

    for (tool, input) in [
        ("other", json!({"actions":steps})),
        (name, json!({"action":"find","actions":steps})),
        (name, json!({"type":"click","actions":steps})),
        (name, json!({"selector":"#wrong","actions":steps})),
        (name, json!({"actions":[null]})),
        (name, json!({"actions":[]})),
    ] {
        let mut call = tool_turn("id", tool, input.clone());
        tool_recovery::normalize_page_batches(&mut call);
        assert_eq!(call.tool_uses()[0].2, input);
    }
}

#[test]
fn browser_snapshot_clocks_are_not_progress_but_page_and_diagnostic_changes_are() {
    for name in [
        "read_current_page",
        "interact_current_page",
        "fill_current_page_form",
    ] {
        let mut state = tool_recovery::ToolRecovery::default();
        let call = tool_turn("id", name, json!({"tab_id":"tab"}));
        for (clock, text, event_time, repeated) in [
            (1, "a", 10, false),
            (2, "a", 10, false),
            (3, "a", 10, true),
            (4, "b", 10, false),
            (5, "b", 10, false),
            (6, "b", 11, false),
        ] {
            let content = json!({"page":{"capturedAt":clock, "textPreview":text,
                "console":[{"timestamp":event_time,"message":"error"}]}})
            .to_string();
            state.observe(
                &call.tool_uses(),
                &[tool_execution("id", name, &content, false)],
            );
            assert_eq!(state.repeats(&call), repeated);
        }
    }
}

#[test]
fn interrupted_page_batches_are_not_replayed_even_as_one_of_several_calls() {
    let name = "interact_current_page";
    let mut state = tool_recovery::ToolRecovery::default();
    let args = json!({"action":"batch", "tab_id":"one","actions":[
        {"action":"click","ref":"e1"},{"action":"wait_for","text":"Done"}]});
    let call = tool_turn("id", name, args.clone());
    let failed = tool_execution(
        "id",
        name,
        &json!({"ok":false, "error":"PRIVATE",
        "action_result":{"type":"batch","ok":false,"completed":1}})
        .to_string(),
        true,
    );
    state.record_attempt(&args, &failed);
    state.observe(&call.tool_uses(), &[failed]);
    assert!(state.repeats(&call));
    let advice = state
        .nudge(&[prompt_tool("read_current_page", "")])
        .unwrap()
        .text_view();
    assert!(advice.contains("read_current_page") && advice.contains("missing steps"));
    assert!(
        !advice.contains("PRIVATE")
            && !state
                .nudge(&[])
                .unwrap()
                .text_view()
                .contains("read_current_page")
    );
    let mut mixed = call.clone();
    mixed
        .content
        .push(protocol_tool_call("check", "read_current_page", json!({})));
    assert!(!state.repeats(&mixed));
    assert!(state.replay_error(name, &args).is_some());
    let mut no_snapshot = args.clone();
    no_snapshot["include_snapshot"] = json!(false);
    assert!(state.replay_error(name, &no_snapshot).is_some());
    assert!(state.replay_error(name, &args["actions"][1]).is_none());
    let mut other = args.clone();
    other["tab_id"] = json!("two");
    assert!(state.replay_error(name, &other).is_none());
    // A completed first attempt at navigation is uncertain even if the
    // outer batch did not count it as a completed step.
    let navigation = tool_execution(
        "nav",
        name,
        &json!({"action_result":{"type":"batch",
        "ok":false,"completed":0,"results":[{"type":"click","navigationTimedOut":true}]}})
        .to_string(),
        true,
    );
    state.record_attempt(&other, &navigation);
    assert!(state.replay_error(name, &other).is_some());

    let fill = "fill_current_page_form";
    let fields = json!({"fields":[{"ref":"e2","text":"one"},{"ref":"e3","text":"two"}]});
    let partial = tool_execution(
        "fill",
        fill,
        r#"{"ok":true,"action_result":{"type":"batch_input","ok":true,"filled":1,"skipped":1}}"#,
        false,
    );
    state.record_attempt(&fields, &partial);
    state.observe(
        &tool_turn("fill", fill, fields.clone()).tool_uses(),
        &[partial],
    );
    assert!(state
        .nudge(&[])
        .unwrap()
        .text_view()
        .contains("missing steps"));
    assert!(state.replay_error(fill, &fields).is_some());
}

#[test]
fn project_replays_account_for_real_repairs_and_uncertain_writes() {
    let name = "call_project_api";
    let mut state = tool_recovery::ToolRecovery::default();
    let request = |method: &str, id| json!({"project_id":"p","method":method,"path":"/items","body":{"id":id}});
    let get = request("GET", 1);
    let bad = tool_execution(
        "id",
        name,
        r#"{"status":500,"ok":false,"body":"PRIVATE Permission denied"}"#,
        true,
    );
    state.record_attempt(&get, &bad);
    state.observe(&tool_turn("id", name, get.clone()).tool_uses(), &[bad]);
    let advice = state.nudge(&[]).unwrap().text_view();
    assert!(advice.contains("server logs") && !advice.contains("PRIVATE"));
    assert!(state.replay_error(name, &request("get", 1)).is_some());
    assert!(state.replay_error(name, &request("GET", 2)).is_none());
    for (project, failed) in [("other", false), ("p", true)] {
        state.record_attempt(
            &json!({"project_id":project}),
            &tool_execution("build", "rebuild_project", "{}", failed),
        );
        assert!(state.replay_error(name, &get).is_some());
    }
    state.record_attempt(
        &json!({"project_id":"p"}),
        &tool_execution("fix", "edit_project_file", "{}", false),
    );
    assert!(state.replay_error(name, &get).is_none());

    for (method, error, status) in [
        ("POST", true, 500),
        ("PUT", false, 200),
        ("DELETE", false, 204),
    ] {
        let write = request(method, 1);
        let receipt = json!({"ok":!error,"status":status});
        state.record_attempt(
            &write,
            &tool_execution("write", name, &receipt.to_string(), error),
        );
        state.record_attempt(
            &get,
            &tool_execution("read", name, r#"{"ok":true,"status":200}"#, false),
        );
        assert!(state.repeats(&tool_turn("repeat", name, write)));
        assert!(state
            .nudge(&[])
            .unwrap()
            .text_view()
            .contains("read-only check"));
        assert!(state.replay_error(name, &request(method, 2)).is_none());
    }
}

#[tokio::test]
async fn api_error_classification_preserves_the_http_envelope_and_ignores_other_tools() {
    for (name, status, ok, failed) in [
        ("call_project_api", 500, false, true),
        ("call_project_api", 302, true, true),
        ("call_project_api", 200, true, false),
        ("call_project_api", 200, false, true),
        ("unrelated", 500, false, false),
    ] {
        let data = json!({"status":status,"ok":ok,"body":{"error":"server text"},"headers":{"date":"now"}});
        let (content, is_error, _, _) =
            process_tool_result(Ok(data.clone()), name, "id", None).await;
        assert_eq!(is_error, failed);
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        for key in ["status", "ok", "body", "headers"] {
            assert_eq!(parsed[key], data[key]);
        }
    }
    let data = json!({"status":500,"ok":false,"body":"server text".repeat(8000)});
    let (content, is_error, _, _) =
        process_tool_result(Ok(data), "call_project_api", "id", None).await;
    assert!(is_error && content.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
    let receipt: serde_json::Value = serde_json::from_str(&content).unwrap();
    assert_eq!(receipt["status"], 500);
    assert_eq!(receipt["outputTruncated"], true);
    assert!(receipt["bodyPreview"]
        .as_str()
        .unwrap()
        .starts_with("server text"));
}

#[test]
fn bot_page_discovery_uses_only_its_authorized_catalog() {
    let hub = memory_prompt_test_hub();
    for enabled in [false, true] {
        let mut entries = worldbase_tools::builtin_tools()
            .into_iter()
            .filter(|tool| {
                enabled
                    || !matches!(
                        tool.name(),
                        "manage_workspace_tabs" | "read_current_page" | "interact_current_page"
                    )
            })
            .map(|tool| catalog_entry(tool, ToolVisibility::AlwaysOn))
            .collect::<Vec<_>>();
        let deferred = DeferredTools::prepare(&mut entries, &ChatRunContext::default(), false);
        let catalog = RunToolCatalog::new(
            "test".into(),
            "token".into(),
            hub.application_registry.clone(),
            entries,
            Vec::new(),
            Capabilities::desktop(),
        );
        let visible = |name: &str| {
            catalog
                .snapshot()
                .entries
                .iter()
                .any(|entry| entry.descriptor.name == name)
        };
        assert!(!visible("manage_workspace_tabs"));
        deferred.activate_bot(&catalog, false);
        assert_eq!(visible("manage_workspace_tabs"), enabled);
        assert!(
            !visible("call_project_api")
                && !visible("query_project_database")
                && !visible("read_current_page")
        );
        deferred.activate_bot(&catalog, true);
        assert!(visible("call_project_api") && visible("query_project_database"));
        if enabled {
            deferred.after_success(&catalog, "manage_workspace_tabs", &json!({"action":"list"}));
        }
        assert_eq!(visible("read_current_page"), enabled);
        assert_eq!(visible("interact_current_page"), enabled);
    }
}

#[tokio::test]
async fn cold_project_status_is_scoped_transient_and_does_not_launch_or_call_an_api() {
    for (allowed, denied, expect) in [
        (vec!["fixture"], vec![], true),
        (vec!["fixture"], vec!["get_project_status"], false),
        (vec!["fixture"], vec!["start_project_server"], false),
        (vec!["fixture", "other"], vec![], false),
    ] {
        let (hub, provider, workspace, id) = protocol_test_hub(vec![
            tool_turn(
                "read",
                "read_workspace_file",
                json!({"file_path":"notes.txt"}),
            ),
            finish_turn(),
        ]);
        std::fs::create_dir(workspace.join("fixture")).unwrap();
        let context = ChatRunContext {
            workspace_root: Some(workspace.to_string_lossy().into_owned()),
            read_only_workspace_roots: Some(Vec::new()),
            target_project_id: Some("fixture".into()),
            allowed_project_ids: Some(allowed.into_iter().map(str::to_owned).collect()),
            denied_tool_names: denied.into_iter().map(str::to_owned).collect(),
            ..Default::default()
        };
        let events = collect_protocol_chat_as(hub.clone(), &id, context, None, true).await;
        assert_eq!(tool_result_order(&events), vec![("read".into(), false)]);
        let requests = provider.requests();
        assert_eq!(requests.len(), 2);
        let hint = |i: usize| format!("{:?}", requests[i].messages).contains("[PROJECT_RUNTIME]");
        assert_eq!(hint(0), expect);
        assert!(!hint(1));
        assert!(hub.projects.server_known_stopped("fixture"));
        let history = hub.store.list_messages(&id, 10).unwrap();
        assert!(!format!("{history:?}").contains("[PROJECT_RUNTIME]"));
        drop(hub);
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn project_api_http_errors_reach_tools_and_model_without_repeating_requests() {
    let name = "call_project_api";
    let get = |path: &str| json!({"method":"GET","project_id":"fixture","path":path});
    let (hub, provider, workspace, id) = protocol_test_hub(vec![
        tool_turn("first", name, get("/a")),
        tool_turn("twice", name, get("/a")),
        protocol_assistant(
            "",
            vec![
                protocol_tool_call("stale", name, get("/a")),
                protocol_tool_call("other", name, get("/b")),
                protocol_tool_call("again", name, get("/b")),
            ],
        ),
        tool_turn("corrected", name, get("/a?valid=1")),
        finish_turn(),
    ]);
    let project = workspace.join("fixture");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(
        project.join("server.js"),
        r#"
        const seen = []
        require('http').createServer((req,res) => {
            if (req.headers['x-theworld-internal']) seen.push(req.url)
            res.writeHead(req.url === '/a?valid=1' ? 200 : 500, {'content-type':'application/json'})
            res.end(JSON.stringify({seen}))
        }).listen(process.env.PORT, process.env.HOSTNAME)
    "#,
    )
    .unwrap();
    hub.projects.start_dev("fixture").await.unwrap();
    assert!(!hub.projects.server_known_stopped("fixture"));
    let events = run_protocol_chat_with_context(
        hub.clone(),
        &id,
        ChatRunContext {
            target_project_id: Some("fixture".into()),
            ..Default::default()
        },
    )
    .await;
    hub.projects.stop_dev("fixture").await.unwrap();
    assert_eq!(
        tool_result_order(&events),
        vec![
            ("first".into(), true),
            ("stale".into(), true),
            ("other".into(), true),
            ("again".into(), true),
            ("corrected".into(), false)
        ]
    );
    let requests = provider.requests();
    assert!(
        requests[1]
            .messages
            .iter()
            .flat_map(|m| &m.content)
            .any(|block| matches!(block,
        ContentBlock::ToolResult {tool_use_id,is_error:true,content}
            if tool_use_id == "first" && content.contains("HTTP 500") && content.contains("seen")))
    );
    let final_receipt = events
        .iter()
        .find_map(|event| match event {
            EventKind::ToolResult {
                call_id, content, ..
            } if call_id == "corrected" => serde_json::from_str::<serde_json::Value>(content).ok(),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        final_receipt["body"]["seen"],
        json!(["/a", "/b", "/a?valid=1"])
    );
    drop(hub);
    std::fs::remove_dir_all(workspace).unwrap();
}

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
    provider.forced_stops = vec![Some("content_filter")];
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
