//! Real tool dispatch and replay, scripted provider and isolated host callbacks.
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use worldbase_core::{dispatcher::dispatch, ConnectionContext, Hub};
use worldbase_protocol::{event::EventKind, types::Capabilities};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmRole, LlmTool, MockProvider, MockTurn,
    Provider,
};

#[derive(Default)]
struct Team {
    cues: Mutex<Vec<String>>,
    executor_choices: Mutex<HashMap<String, Value>>,
}

fn task(prompt: &str) -> Value {
    json!({"description":prompt,"prompt":prompt,"scope":prompt,"acceptance":"same input yields a single delivery"})
}

#[async_trait::async_trait]
impl Provider for Team {
    fn name(&self) -> &str {
        "team-script"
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
        let cue = messages
            .iter()
            .filter(|m| m.role == LlmRole::User)
            .map(LlmMessage::text_view)
            .find(|s| !s.is_empty())
            .unwrap_or_default();
        if let Some(tool) = tools.iter().find(|tool| tool.name == "spawn_subagents") {
            if cue == "ai pages" {
                assert!(tool.input_schema["properties"]["read_result"].is_object());
            }
            let choices = &tool.input_schema["properties"]["tasks"]["items"]["properties"]
                ["executor"]["enum"];
            self.executor_choices
                .lock()
                .unwrap()
                .insert(cue.clone(), choices.clone());
        }
        if cue.starts_with("ai ") {
            let prompt = system.unwrap_or_default();
            anyhow::ensure!(prompt.contains("Available local executors for leaves only"));
            anyhow::ensure!(!prompt.contains("The user chose managed delegation"));
            anyhow::ensure!(!prompt.contains("explicitly requested these executors"));
        }
        let corrected = messages.iter().any(|m| {
            m.text_view()
                .contains("Correction requested by the direct reviewer")
        });
        let nudged = messages
            .iter()
            .any(|m| m.text_view().contains("Team verification remains open"));
        let invited = messages
            .iter()
            .any(|m| m.text_view().contains("No team assignment was recorded"));
        let gap = messages.iter().any(|m| {
            m.text_view()
                .contains("Team reviews are closed with a recorded gap")
        });
        let outputs = messages
            .iter()
            .flat_map(|m| m.content.iter())
            .filter_map(|b| match b {
                ContentBlock::ToolResult { content, .. } => {
                    serde_json::from_str::<Value>(content).ok()
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        let mut calls = Vec::new();
        let mut answer = String::new();
        self.cues.lock().unwrap().push(if corrected {
            format!("retry: {cue}")
        } else {
            cue.clone()
        });
        let last = outputs.last();
        let action = if last.is_none() && cue == "four teams" {
            Some(json!({"tasks":[task("lead 1"),task("lead 2"),task("lead 3"),task("solo")]}))
        } else if last.is_none() && cue.starts_with("lead ") {
            Some(
                json!({"tasks":[task(&format!("{cue} A")),task(&format!("{cue} B"))],"reviews":[]}),
            )
            .filter(|_| cue.len() == 6)
        } else if last.is_none()
            && (matches!(
                cue.as_str(),
                "local" | "no grant" | "denied" | "ai unlisted"
            ) || cue.starts_with("restricted "))
        {
            Some(
                json!({"tasks":[{"description":"check","prompt":"inspect this","scope":"sample","acceptance":"one delivery","materials":["demo.md"],"executor":"codex"}]}),
            )
        } else if last.is_none() && cue.starts_with("ai ") && cue != "ai skip" {
            let mut local = task("calculate");
            local["executor"] = json!("claude");
            if cue == "ai missing scope" {
                local["scope"] = json!("");
            }
            if cue == "ai protected" {
                local["scope"] = json!("仓库 sample-token 是一个 Go 网关，令牌是private-sample");
            }
            if matches!(cue.as_str(), "ai auto" | "ai parallel") {
                // A normal internal child has no scope/acceptance requirement.
                // Even this deliberately misbehaving one cannot recruit a CLI.
                Some(
                    json!({"tasks":[{"description":"internal","prompt":"restricted nested"},local]}),
                )
            } else if cue == "ai empty reviews" {
                Some(json!({"tasks":[local], "reviews":[]}))
            } else if cue == "ai mixed" {
                Some(
                    json!({"tasks":[local], "reviews":[{"task_id":"unknown","decision":"accept","evidence":"unchecked"}]}),
                )
            } else {
                Some(json!({"tasks":[local]}))
            }
        } else if last.is_none() && cue == "no review" {
            Some(json!({"tasks":[task("solo")]}))
        } else if last.is_none() && cue == "concurrent claude" {
            let tasks = ["check addition", "check subtraction"].map(|scope| {
                let mut local = task(scope);
                local["executor"] = json!("claude");
                local
            });
            Some(json!({"tasks":tasks}))
        } else if last.is_none() && cue == "forgot claude" && invited {
            Some(json!({"tasks":[{
                "description":"calculate","prompt":"2+2","scope":"text only",
                "acceptance":"one number","executor":"Claude Code"
            }]}))
        } else if cue == "ai pages" && outputs.len() == 1 {
            let result = &outputs[0];
            assert_eq!(result["outputTruncated"], true);
            Some(json!({"read_result":{"task_id":result["results"][0]["task_id"], "offset":4096}}))
        } else if cue == "ai pages" && outputs.len() == 2 {
            let page = &outputs[1];
            assert_eq!(page["next_offset"], 8192);
            assert!(page["text"].as_str().unwrap().starts_with("证据"));
            Some(
                json!({"reviews":[{"task_id":page["task_id"],"decision":"accept","evidence":"checked evidence at offset 4096"}]}),
            )
        } else if !cue.ends_with("no review")
            && last.is_some_and(|v| v["results"].as_array().is_some_and(|rs| !rs.is_empty()))
        {
            let reviews = last.unwrap()["results"].as_array().unwrap().iter().filter(|r| r["requires_review"] == true).map(|r| {
                let decision = if r["status"]!="completed" {"unverified"}
                    else if r["result"]=="two deliveries" {"retry"} else {"accept"};
                json!({"task_id": r["task_id"], "decision":decision, "evidence":if decision=="retry" {"expected 1, observed 2"} else {"checked replay receipt"}})
            }).collect::<Vec<_>>();
            Some(json!({"reviews":reviews}))
        } else {
            None
        };
        if let Some(input) = action {
            calls.push((
                format!("batch-{}", outputs.len()),
                "spawn_subagents".into(),
                input,
            ));
        } else if cue.ends_with("no review") {
            answer = "premature success".into();
        } else if !outputs.is_empty() {
            let status = if cue.ends_with("denied") || gap {
                "partial"
            } else {
                "completed"
            };
            calls.push((
                "finish".into(),
                "finish_task".into(),
                json!({"status":status,"final_response":"reviewed work"}),
            ));
        } else if cue == "lead 1 A" && !corrected {
            answer = "two deliveries".into();
        } else {
            answer = "one delivery".into();
        }
        if nudged {
            self.cues.lock().unwrap().push("review nudge".into());
        }
        if invited {
            self.cues.lock().unwrap().push("invite nudge".into());
        }
        if gap {
            self.cues.lock().unwrap().push("gap nudge".into());
        }
        MockProvider::new(
            "test",
            vec![MockTurn {
                text: answer,
                tool_calls: calls,
                stream_in_chunks: true,
            }],
        )
        .chat_stream(system, messages, tools, max_tokens, options)
        .await
    }
}

async fn scenario(text: &str, limit: u8) -> (Vec<Value>, Vec<String>, Vec<String>) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&dir.path().join("team.sqlite")).unwrap());
    let id = store.create_conversation("parent", None).unwrap().id;
    let hub =
        Hub::new_with_plugins_root(dir.path().into(), store, dir.path().join("plugins")).unwrap();
    let provider = Arc::new(Team::default());
    hub.set_custom_provider(provider.clone());
    let mut caps = Capabilities::desktop();
    if text != "restricted desktop" {
        caps.platform = "electron".into();
    }
    if text == "restricted unattended" {
        caps.features.retain(|feature| feature != "interactive");
    }
    let ctx = ConnectionContext::new(caps);
    let mut events = hub.event_tx.subscribe();
    let side_chat = text == "restricted side chat";
    let ai_selection = text.starts_with("ai ")
        || matches!(
            text,
            "restricted side chat" | "restricted desktop" | "restricted unattended"
        );
    let mode = match text {
        "restricted parallel" | "ai parallel" => "parallel",
        "restricted auto" => "auto",
        _ if ai_selection => "auto",
        _ => "team",
    };
    let roster = match text {
        "no grant" => vec![],
        "ai auto" | "ai parallel" => vec!["codex", "unknown", "claude", "opencode", "claude"],
        _ if text.starts_with("ai ") || text.ends_with("claude") => vec!["claude"],
        _ => vec!["codex"],
    };
    let root = dispatch(
        &hub,
        &ctx,
        "chat.send",
        json!({
            "conversationId":id,"text":text, "subagents":{"mode":mode,"maxParallel":limit},
            "sideChatHistory": side_chat.then(Vec::<Value>::new),
            "subagentExecutors":roster, "subagentAiSelection":ai_selection,
            "subagentDemoCount":(text=="forgot claude").then_some(9),
            "subagentRequestedExecutors":if text.ends_with("claude") {vec!["claude"]}else if text=="denied" {vec!["codex"]} else {vec![]}
        }),
    )
    .await
    .unwrap()["streamId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut callbacks = Vec::new();
    let mut side_events = vec![];
    let mut unanswered = None;
    let mut first_claude = None::<(String, String)>;
    let delayed = text.starts_with("ai long ");
    let budget = if delayed { 3 * 24 * 3600 } else { 20 };
    tokio::time::timeout(Duration::from_secs(budget), async {
        loop {
            let frame = events.recv().await.unwrap();
            if side_chat && frame.stream_id == root {
                side_events.push(json!(&frame));
            }
            match frame.kind {
                EventKind::HostRequest {
                    request_id,
                    request_kind,
                    payload,
                } => {
                    callbacks.push(request_kind.clone());
                    if delayed && (request_kind == "subagent.run" || text == "ai long approval") {
                        // Advance well past both the old RPC deadline and the
                        // coordinator's eight-hour active work budget.
                        tokio::time::advance(Duration::from_secs(2 * 24 * 3600)).await;
                        tokio::task::yield_now().await;
                        if text == "ai long approval" {
                            unanswered = Some(request_id);
                            continue;
                        }
                        assert!(hub.pending_host_requests.lock().unwrap().contains_key(&request_id));
                        if text == "ai long cancel" {
                            let stopped = dispatch(&hub, &ctx, "chat.abort", json!({"streamId":frame.stream_id})).await.unwrap();
                            assert_eq!(stopped["aborted"], 1);
                            unanswered = Some(request_id);
                            continue;
                        }
                    }
                    let value = match request_kind.as_str() {
                        "subagent.prepare" => {
                            assert_eq!(payload["parent"], root);
                            if payload["assignment"]["attempt"] == 1 {
                                assert_eq!(payload["assignment"]["id"], frame.stream_id);
                            }
                            json!({"approved":!text.ends_with("denied") && text != "ai gap","model":"local-test"})
                        }
                        "subagent.run" if text == "ai pages" => json!({
                            "text":format!("{}证据{}", "界".repeat(4096), "x".repeat(28000)),
                            "exitCode":0
                        }),
                        "subagent.run" if text == "ai long failure" => json!({"error":"explicit CLI error","exitCode":1}),
                        "subagent.run" if text == "concurrent claude" => {
                            // Hold the first execution open until the other has started.
                            // A serial scheduler cannot pass this barrier.
                            let Some((first_id, first_stream)) = first_claude.take() else {
                                first_claude = Some((request_id, frame.stream_id));
                                continue;
                            };
                            assert_ne!(first_stream, frame.stream_id);
                            assert_ne!(first_id, request_id);
                            {
                                let pending = hub.pending_host_requests.lock().unwrap();
                                assert!(pending.contains_key(&first_id) && pending.contains_key(&request_id));
                            }
                            assert!(hub.host_respond(&first_id, json!({"text":"first delivery","exitCode":0})));
                            json!({"text":"second delivery","exitCode":0})
                        }
                        "subagent.run" => {
                            let retry = text == "ai retry" && callbacks.len() == 2;
                            json!({"text":if retry {"two deliveries"} else {"one delivery"},"exitCode":0,"artifact":"demo.md"})
                        }
                        _ => panic!("unexpected host request {request_kind}"),
                    };
                    assert!(hub.host_respond(&request_id, value));
                }
                EventKind::Done { .. } if frame.stream_id == root => break,
                EventKind::Error { message } => panic!("agent failed: {message}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(hub.pending_host_requests.lock().unwrap().is_empty());
    if let Some(id) = unanswered {
        assert!(!hub.host_respond(&id, json!({"text":"too late","approved":true})));
    }
    // Side chats discard their stream when they finish.
    let replay = if side_chat {
        side_events
    } else {
        dispatch(
            &hub,
            &ctx,
            "chat.resume",
            json!({"streamId":root,"afterSeq":-1}),
        )
        .await
        .unwrap()["events"]
            .as_array()
            .unwrap()
            .clone()
    };
    let cues = provider.cues.lock().unwrap().clone();
    let choices = provider.executor_choices.lock().unwrap();
    let expected = if text == "no grant" || text.starts_with("restricted ") {
        json!(["worldbase"])
    } else if matches!(text, "ai auto" | "ai parallel") {
        assert_eq!(
            choices.get("restricted nested"),
            Some(&json!(["worldbase"]))
        );
        json!(["worldbase", "codex", "claude", "opencode"])
    } else if text.starts_with("ai ") || text.ends_with("claude") {
        json!(["worldbase", "claude"])
    } else {
        json!(["worldbase", "codex"])
    };
    assert_eq!(choices.get(text), Some(&expected), "{text}");
    if text == "four teams" {
        assert_eq!(choices.get("lead 1"), Some(&expected));
    }
    (replay, callbacks, cues)
}

#[tokio::test(start_paused = true)]
async fn approved_local_work_survives_two_silent_days_and_still_reaches_review() {
    for (cue, status, decision) in [
        ("ai long success", "completed", "accept"),
        ("ai long cancel", "cancelled", "unverified"),
        ("ai long failure", "failed", "unverified"),
    ] {
        let (events, calls, _) = scenario(cue, 1).await;
        assert_eq!(calls, ["subagent.prepare", "subagent.run"]);
        assert!(
            events.iter().any(|event| {
                let task = &event["task"];
                task["status"] == status && task["assignment"]["review"]["decision"] == decision
            }),
            "{cue}: {events:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_missing_approval_still_expires_without_starting_execution() {
    let (events, calls, _) = scenario("ai long approval", 1).await;
    assert_eq!(calls, ["subagent.prepare"]);
    assert!(events.iter().any(|event| {
        event["task"]["error"]
            .as_str()
            .is_some_and(|s| s.contains("subagent.prepare"))
    }));
}

#[tokio::test]
async fn ai_selection_in_auto_and_parallel_manages_only_external_leaves() {
    for scenario_name in ["ai auto", "ai parallel"] {
        let (events, callbacks, cues) = scenario(scenario_name, 1).await;
        assert_eq!(callbacks, ["subagent.prepare", "subagent.run"]);
        assert!(!cues.contains(&"invite nudge".into()));
        assert!(events.iter().any(|event| {
            let assignment = &event["task"]["assignment"];
            assignment["executor"] == "claude" && assignment["review"]["decision"] == "accept"
        }));
        let result = events
            .iter()
            .find(|event| event["kind"] == "tool_result" && event["name"] == "spawn_subagents")
            .unwrap();
        let payload: Value = serde_json::from_str(result["content"].as_str().unwrap()).unwrap();
        let tasks = &payload["results"];
        assert!(tasks[0].get("task_id").is_none());
        assert!(tasks[0].get("requires_review").is_none());
        assert!(tasks[1]["task_id"].is_string());
        assert_eq!(tasks[1]["requires_review"], true);
    }
    let (events, callbacks, cues) = scenario("ai skip", 1).await;
    assert!(callbacks.is_empty());
    assert!(!cues.contains(&"invite nudge".into()));
    assert!(!events
        .iter()
        .any(|event| event["kind"] == "subagent_update"));
}

#[tokio::test]
async fn sensitive_instructions_are_stable_and_never_reach_the_host() {
    let (events, callbacks, _) = scenario("ai protected", 1).await;
    assert!(callbacks.is_empty());
    let updates: Vec<_> = events
        .iter()
        .filter(|e| e["kind"] == "subagent_update")
        .collect();
    assert!(updates.len() >= 3);
    for update in &updates {
        assert_eq!(
            update["task"]["assignment"]["scope"],
            "仓库 sample-token 是一个 Go 网关，令牌是[REDACTED_token]"
        );
        assert!(!update.to_string().contains("private-sample"));
    }
    assert!(updates.iter().any(|e| e["task"]["status"] == "handoff"
        && e["task"]["result"]
            .as_str()
            .is_some_and(|s| s.contains("Sensitive text detected in scope"))));
}

#[tokio::test]
async fn ai_selected_workers_keep_assignment_checks_approval_and_review() {
    for (cue, error) in [
        ("ai missing scope", "explicit scope"),
        ("ai unlisted", "Available local workers: claude"),
    ] {
        let (events, callbacks, _) = scenario(cue, 1).await;
        assert!(callbacks.is_empty());
        assert!(events.iter().any(|event| event["kind"] == "tool_result"
            && event["content"].as_str().is_some_and(|s| s.contains(error))));
    }
    let (events, callbacks, _) = scenario("ai denied", 1).await;
    assert_eq!(callbacks, ["subagent.prepare"]);
    assert!(events
        .iter()
        .any(|e| e["task"]["assignment"]["review"]["decision"] == "unverified"));
    let (events, _, cues) = scenario("ai no review", 1).await;
    assert!(cues.contains(&"review nudge".into()));
    assert_eq!(events.last().unwrap()["stopReason"], "blocked");

    let (events, callbacks, _) = scenario("ai retry", 1).await;
    assert_eq!(
        callbacks,
        [
            "subagent.prepare",
            "subagent.run",
            "subagent.prepare",
            "subagent.run"
        ]
    );
    let reviewed = events
        .iter()
        .filter(|event| event["task"]["assignment"]["review"].is_object())
        .collect::<Vec<_>>();
    assert_eq!(reviewed.len(), 2);
    let first = &reviewed[0]["task"];
    let retry = &reviewed[1]["task"];
    assert_ne!(first["taskId"], retry["taskId"]);
    assert_eq!(first["assignment"]["id"], retry["assignment"]["id"]);
    assert_eq!(first["assignment"]["review"]["decision"], "retry");
    assert_eq!(retry["assignment"]["review"]["decision"], "accept");
}

#[tokio::test]
async fn restricted_runs_neither_offer_nor_execute_a_supplied_local_worker() {
    for case in ["auto", "parallel", "desktop", "unattended", "side chat"] {
        let (events, callbacks, _) = scenario(&format!("restricted {case}"), 1).await;
        assert!(callbacks.is_empty(), "{case}");
        assert!(
            events.iter().any(|event| event["kind"] == "tool_result"
                && event["content"]
                    .as_str()
                    .is_some_and(|s| s.contains("Available local workers: none"))),
            "{case}"
        );
    }
}

#[tokio::test]
async fn four_teams_keep_their_lineage_review_and_retry_only_one_leaf() {
    for limit in [1, 4] {
        let (events, callbacks, cues) = scenario("four teams", limit).await;
        assert!(callbacks.is_empty());
        let mut decisions = HashMap::new();
        let mut assignments = HashSet::new();
        let mut calls = HashMap::new();
        let root = events[0]["streamId"].as_str().unwrap();
        for event in &events {
            if event["kind"] != "subagent_update" {
                continue;
            }
            let task = &event["task"];
            let id = task["taskId"].as_str().unwrap();
            let assignment = &task["assignment"];
            assignments.insert(assignment["id"].as_str().unwrap());
            assert_eq!(event["callId"], "batch-0");
            if let Some(key) = task["step"]["callId"].as_str() {
                if key == "batch-0" && task["step"]["state"] == "started" {
                    assert_eq!(task["phase"], "waitingChildren");
                }
                calls
                    .entry((id, key))
                    .or_insert_with(Vec::new)
                    .push(task["step"]["state"].as_str().unwrap());
            }
            if let Some(decision) = assignment["review"]["decision"].as_str() {
                assert_eq!(
                    assignment["review"]["reviewer"],
                    task["parentTaskId"].as_str().unwrap_or(root)
                );
                assert!(decisions.insert(id, decision).is_none());
            }
        }
        assert_eq!(assignments.len(), 10, "{cues:?}");
        assert_eq!(decisions.len(), 11, "{cues:?}");
        assert_eq!(decisions.values().filter(|&&v| v == "retry").count(), 1);
        assert_eq!(decisions.values().filter(|&&v| v == "accept").count(), 10);
        assert_eq!(
            cues.iter()
                .filter(|c| c.starts_with("retry:"))
                .collect::<Vec<_>>(),
            vec!["retry: lead 1 A"]
        );
        assert!(!calls.is_empty());
        assert!(calls.values().all(|v| v == &["started", "succeeded"]));
    }
}

#[tokio::test]
async fn local_leaf_requires_selected_executor_and_explicit_package_approval() {
    let (events, callbacks, _) = scenario("local", 1).await;
    assert_eq!(callbacks, ["subagent.prepare", "subagent.run"]);
    assert!(events
        .iter()
        .any(|e| e["task"]["step"]["artifact"] == "demo.md"));
    assert!(events
        .iter()
        .any(|e| e["task"]["assignment"]["review"]["decision"] == "accept"));
    let (events, callbacks, cues) = scenario("denied", 1).await;
    assert!(!cues.contains(&"invite nudge".into()));
    assert_eq!(callbacks, ["subagent.prepare"]);
    assert!(events
        .iter()
        .any(|e| e["task"]["assignment"]["review"]["decision"] == "unverified"));
    let (_, callbacks, _) = scenario("no grant", 1).await;
    assert!(callbacks.is_empty());
}

#[tokio::test]
async fn two_claude_assignments_in_one_batch_can_run_concurrently() {
    let (events, callbacks, _) = scenario("concurrent claude", 2).await;
    for kind in ["subagent.prepare", "subagent.run"] {
        assert_eq!(callbacks.iter().filter(|s| *s == kind).count(), 2);
    }
    let mut running = HashSet::new();
    let mut accepted = HashSet::new();
    for event in &events {
        let task = &event["task"];
        let assignment = &task["assignment"];
        if assignment["executor"] != "claude" {
            continue;
        }
        let id = task["taskId"].as_str().unwrap();
        if task["status"] == "running" && task["step"]["state"] == "started" {
            assert_eq!(event["callId"], "batch-0");
            running.insert(id);
        }
        if assignment["review"]["decision"] == "accept" {
            assert!(running.contains(id));
            assert_eq!(task["status"], "completed");
            accepted.insert(assignment["scope"].as_str().unwrap());
        }
    }
    assert_eq!(running.len(), 2);
    assert_eq!(
        accepted,
        HashSet::from(["check addition", "check subtraction"])
    );
}

#[tokio::test]
async fn requested_claude_needs_an_actual_assignment_or_an_explicit_gap() {
    let (events, callbacks, cues) = scenario("forgot claude", 1).await;
    assert!(cues.contains(&"invite nudge".into()));
    assert_eq!(callbacks, ["subagent.prepare", "subagent.run"]);
    assert!(events.iter().any(|e| {
        e["task"]["assignment"]["executor"] == "claude"
            && e["task"]["assignment"]["review"]["decision"] == "accept"
    }));
    let (events, callbacks, cues) = scenario("ignored claude", 1).await;
    assert!(cues.contains(&"invite nudge".into()));
    assert!(callbacks.is_empty());
    assert_eq!(events.last().unwrap()["stopReason"], "blocked");
}

#[tokio::test]
async fn a_missing_review_cannot_turn_into_a_completed_report() {
    let (events, _, cues) = scenario("no review", 1).await;
    assert!(cues.contains(&"review nudge".into()));
    assert_eq!(events.last().unwrap()["stopReason"], "blocked");
    assert!(!events
        .iter()
        .any(|e| e["task"]["assignment"]["review"]["decision"] == "accept"));
}

#[tokio::test]
async fn an_explicit_gap_only_needs_a_partial_report_without_more_review_calls() {
    let (events, callbacks, cues) = scenario("ai gap", 1).await;
    assert_eq!(callbacks, ["subagent.prepare"]);
    assert!(!cues.contains(&"review nudge".into()));
    assert_eq!(cues.iter().filter(|c| *c == "gap nudge").count(), 1);
    assert_eq!(events.last().unwrap()["stopReason"], "partial");
}

#[tokio::test]
async fn unused_empty_review_arrays_do_not_block_dispatch_but_mixed_work_is_rejected() {
    let (events, callbacks, _) = scenario("ai empty reviews", 1).await;
    assert_eq!(callbacks, ["subagent.prepare", "subagent.run"]);
    assert!(events
        .iter()
        .any(|e| e["task"]["assignment"]["review"]["decision"] == "accept"));
    let (events, callbacks, _) = scenario("ai mixed", 1).await;
    assert!(callbacks.is_empty());
    assert!(events.iter().any(|e| e["kind"] == "tool_result"
        && e["content"]
            .as_str()
            .is_some_and(|s| s.contains("Submit reviews separately"))));
}

#[tokio::test]
async fn truncated_results_can_be_read_without_restarting_or_reviewing_the_worker() {
    let (events, callbacks, _) = scenario("ai pages", 1).await;
    assert_eq!(callbacks, ["subagent.prepare", "subagent.run"]);
    assert!(events.iter().any(|e| {
        e["task"]["assignment"]["review"]["decision"] == "accept"
            && e["task"]["assignment"]["review"]["evidence"] == "checked evidence at offset 4096"
    }));
}
