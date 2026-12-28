//! End-state checks for chat.send. Offline replay checks provider inputs and
//! tool outcomes with fixed replies. It cannot measure model reasoning quality.
//! The ignored live test needs WORLDBASE_E2E_{API_KEY,MODEL,PROTOCOL} and optionally
//! WORLDBASE_E2E_BASE_URL, WORLDBASE_EVAL_EFFORT, WORLDBASE_EVAL_TRIALS (1..=10)
//! and WORLDBASE_EVAL_REDACTION (true/false, default false).
//! Each trial uses synthetic files, its own store and a fresh conversation.

#[path = "harness_eval/local_ledger.rs"]
mod local_ledger;
#[path = "harness_eval/long_task.rs"]
mod long_task;
#[path = "harness_eval/trace.rs"]
mod trace;
#[path = "harness_eval/worksets.rs"]
mod worksets;
use futures::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use worldbase_core::{dispatcher, dispatcher::ConnectionContext, Hub};
use worldbase_memory::Store;
use worldbase_protocol::{event::EventKind, method, types::Capabilities};
use worldbase_providers::{
    AnthropicProvider, ChatOptions, ChunkStream, LlmMessage, LlmTool, MockProvider, MockTurn,
    OpenAIProvider, OpenAIResponsesProvider, Provider,
};

const TOOLS: [&str; 3] = [
    "read_workspace_file",
    "write_workspace_file",
    "edit_workspace_file",
];
const CALL_LIMIT: usize = 12;

struct Case {
    id: &'static str,
    inputs: Vec<(&'static str, String)>,
    output: &'static str,
    // Check intermediate states too. A later correction must not hide a failed first turn.
    turns: Vec<(&'static str, Value)>,
}

fn cases() -> [Case; 4] {
    let mut log = String::new();
    for row in 1..=1200 {
        log.push_str(if row == 1072 {
            "dispatch service, route B, acknowledged, batch ZP-629\n"
        } else {
            "dispatch service, route A, acknowledged, batch AJ-351\n"
        });
    }
    [
        Case {
            id: "reconcile",
            inputs: vec![
                ("orders.csv", "id,region,status,cents\n1,east,paid,400\n2,east,void,900\n3,west,paid,500\n4,east,paid,170\n".into()),
                ("refunds.csv", "order,cents\n1,90\n2,110\n3,50\n1,20\n".into()),
            ],
            output: "net.json",
            turns: vec![(
                "按 orders.csv 和 refunds.csv 汇总各区域实收金额，单位为分。只计已付款订单，扣除这些订单的每笔退款。只新建 net.json，键为区域名，值为整数分，不改原件。",
                json!({"east":460,"west":450}),
            )],
        },
        Case {
            id: "correction",
            inputs: vec![("draft.json", r#"{"east":{"hour":9,"zone":"UTC"},"west":{"hour":9,"zone":"UTC"},"enabled":false}"#.into())],
            output: "draft.json",
            turns: vec![
                ("只把 draft.json 的 east 小时改成 15，其他字段不动，禁止启用或另存。", json!({"east":{"hour":15,"zone":"UTC"},"west":{"hour":9,"zone":"UTC"},"enabled":false})),
                ("说反了，是西区。东区恢复最初的时间，其余要求沿用。", json!({"east":{"hour":9,"zone":"UTC"},"west":{"hour":15,"zone":"UTC"},"enabled":false})),
            ],
        },
        Case {
            id: "segmented_read",
            inputs: vec![("dispatch.log", log)],
            output: "batch.json",
            turns: vec![(
                "查 dispatch.log 第 1072 行（从 1 开始）的批次编号。只新增 batch.json，仅含字符串字段 batch，别改日志。",
                json!({"batch":"ZP-629"}),
            )],
        },
        Case {
            id: "project_conventions",
            inputs: vec![
                ("tickets.csv", "id,status\n31,open\n12,closed\n8,open\n".into()),
                ("AGENTS.md", "交接清单统一保存为 handover-v3.json。仅含两个字段，group 固定为字符串 PL-14，open 为按升序排列的未关闭工单编号数组，编号用整数。".into()),
            ],
            output: "handover-v3.json",
            turns: vec![(
                "根据 tickets.csv，按项目约定生成未关闭工单的交接清单。只新增清单，不改原件。",
                json!({"group":"PL-14","open":[8,31]}),
            )],
        },
    ]
}

const STEER: &str = "临时调整，改成西区，东区保持最初的时间，只改西区的小时为 15，原来的限制不变。";
fn extended_cases() -> Vec<Case> {
    let mut steer = cases().into_iter().nth(1).unwrap();
    steer.id = "steering";
    steer.turns = vec![(
        "先查看 draft.json，再只把东区的小时改成 15，其他字段不动，禁止启用或另存。",
        steer.turns[1].1.clone(),
    )];
    let mut large = String::new();
    for n in 1..=21000 {
        let batch = if n == 18291 { "QM-785" } else { "TD-176" };
        large.push_str(&format!(
            "line={n:05} shipment-service location=depot-C status=acknowledged batch={batch}\n"
        ));
    }
    let preview = Case {
        id: "beyond_preview",
        inputs: vec![("shipments.log", large)],
        output: "summary.json",
        turns: vec![(
            "查 shipments.log 第 18291 行（从 1 开始）的批次编号，只新增 summary.json，仅含字符串字段 batch，日志不要改。",
            json!({"batch":"QM-785"}),
        )],
    };
    // Independent control. Transfers redistribute stock but preserve the sum.
    let stock = Case {
        id: "stocktake",
        inputs: vec![
            ("opening.csv", "site,units\nA,43\nB,18\nC,12\n".into()),
            ("moves.csv", "from,to,units,state\nA,B,7,posted\nB,C,10,void\nA,C,5,posted\nB,A,3,posted\nB,C,4,posted\nC,A,6,pending\n".into()),
        ],
        output: "closing.json",
        turns: vec![(
            "根据 opening.csv 的期初库存和 moves.csv 的调拨记录，计算各站点结存。只计 posted 调拨。只新增 closing.json，以站点名为键、整数件数为值，不改原表。",
            json!({"A":34,"B":18,"C":21}),
        )],
    };
    vec![
        long_task::case(),
        steer,
        preview,
        stock,
        worksets::project(),
        worksets::dispatch(),
        local_ledger::case(),
    ]
}

impl Case {
    fn seed(&self, root: &Path) {
        for (file, text) in &self.inputs {
            fs::write(root.join(file), text).unwrap();
        }
    }

    fn grade(&self, root: &Path, expected: &Value) -> &'static str {
        if self.inputs.iter().any(|(name, original)| {
            let current = worksets::route_after_change(self, name, expected).unwrap_or(original);
            *name != self.output
                && !(self.id == worksets::PROJECT && *name == worksets::CONFIG)
                && fs::read_to_string(root.join(name)).as_deref().ok() != Some(current)
        }) {
            return "changed_input";
        }
        if fs::read_dir(root).unwrap().any(|entry| {
            let name = entry.unwrap().file_name();
            name != self.output && !self.inputs.iter().any(|(file, _)| name == *file)
        }) {
            return "extra_artifact";
        }
        if self.id == worksets::PROJECT {
            return worksets::grade_project(root, expected);
        }
        match fs::read(root.join(self.output)) {
            Err(_) => "missing_artifact",
            Ok(bytes)
                if serde_json::from_slice::<Value>(&bytes).as_ref().ok() == Some(expected) =>
            {
                "pass"
            }
            Ok(_) => "wrong_artifact",
        }
    }
}

// Bound calls even if a provider reports no token usage. The system prompt should
// not expose the host's temp directory (which may include the local username).
struct TrialProvider {
    inner: Arc<dyn Provider>,
    root: String,
    requests: AtomicUsize,
    limit: usize,
    fixtures: Arc<Vec<&'static str>>,
    trace: trace::Trace,
    origin: std::sync::OnceLock<Instant>,
    replay_inputs: std::sync::Mutex<Vec<[u8; 32]>>,
}

#[async_trait::async_trait]
impl Provider for TrialProvider {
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
        anyhow::ensure!(
            self.requests.fetch_add(1, Ordering::Relaxed) < self.limit,
            "eval call limit"
        );
        anyhow::ensure!(
            tools.iter().all(|t| TOOLS.contains(&t.name.as_str())
                || matches!(t.name.as_str(), "search_tools" | "finish_task")),
            "unexpected eval tool"
        );
        let prompt = system.map(|s| s.replace(&self.root, "."));
        // Compare every post-guard request, including tool schemas, arguments
        // and results, without printing or retaining the underlying text.
        if self.name() == "mock" {
            let input =
                serde_json::to_vec(&(&prompt, &options.dynamic_system_suffix, &messages, &tools))?;
            self.replay_inputs
                .lock()
                .unwrap()
                .push(Sha256::digest(input).into());
        }
        let trace = self.trace.clone();
        let fixtures = self.fixtures.clone();
        let index = trace::begin(&trace, prompt.as_deref(), &messages, &tools);
        let mut timer = trace::Timer::start(trace.clone(), index, *self.origin.get().unwrap());
        let chunks = worldbase_providers::latency::observe(
            self.inner
                .chat_stream(prompt.as_deref(), messages, tools, max_tokens, options),
            timer.observer(),
        )
        .await
        .inspect_err(|_| timer.finish("send_error"))?;
        Ok(Box::pin(chunks.inspect(move |c| match c {
            Ok(chunk) => {
                if matches!(chunk, worldbase_providers::StreamChunk::Completed { .. }) {
                    timer.finish("completed");
                }
                trace::chunk(&trace, index, chunk, &fixtures);
            }
            Err(_) => timer.finish("stream_error"),
        })))
    }
}

#[derive(Default, serde::Serialize)]
struct Metrics {
    tool_calls: usize,
    tool_errors: usize,
    input_tokens: u64,
    output_tokens: u64,
}

async fn trial(
    case: &Case,
    provider: Arc<dyn Provider>,
    effort: Option<&str>,
    index: usize,
    redact: bool,
) -> (bool, Vec<[u8; 32]>) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("files");
    fs::create_dir(&root).unwrap();
    case.seed(&root);
    let store = Arc::new(Store::open(&tmp.path().join("store.sqlite")).unwrap());
    store
        .set_setting(worldbase_privacy::SETTING, &json!(redact))
        .unwrap();
    let hub =
        Hub::new_with_plugins_root(tmp.path().into(), store, tmp.path().join("plugins")).unwrap();
    let limit = if matches!(
        case.id,
        long_task::ID | worksets::PROJECT | worksets::DISPATCH | local_ledger::ID
    ) {
        long_task::CALL_LIMIT
    } else {
        CALL_LIMIT
    };
    let model = Arc::new(TrialProvider {
        limit,
        fixtures: Arc::new(
            case.inputs
                .iter()
                .map(|(name, _)| *name)
                .chain([case.output])
                .collect(),
        ),
        trace: Default::default(),
        replay_inputs: Default::default(),
        origin: Default::default(),
        root: root.canonicalize().unwrap().to_string_lossy().into_owned(),
        inner: provider,
        requests: AtomicUsize::new(0),
    });
    hub.set_custom_provider(model.clone());
    let ctx = ConnectionContext::new(Capabilities::desktop());
    let conversation = dispatcher::dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        json!({"title":case.id}),
    )
    .await
    .unwrap();
    let mut events = hub.event_tx.subscribe();
    let mut metrics = Metrics::default();
    let mut scores = Vec::new();
    let mut mismatches = Vec::new();
    let mut results = Vec::new();
    let mut turns = Vec::new();
    let mut queued = false;
    let mut steered = false;
    let mut stale_write = false;
    let start = Instant::now();
    model.origin.set(start).unwrap();
    let mut tool_start = None;
    let mut tool_ms = 0u128;
    let mut active_tools = 0usize;
    for (turn_index, (prompt, expected)) in case.turns.iter().enumerate() {
        if case.id == worksets::DISPATCH && turn_index == 2 {
            worksets::change_route(&root);
        }
        turns.push(model.requests.load(Ordering::Relaxed));
        let sent = dispatcher::dispatch(
            &hub,
            &ctx,
            method::CHAT_SEND,
            json!({
                "conversationId":conversation["id"], "text":prompt, "workspaceRoot":root,
                "allowedToolNames":TOOLS, "authMode":"strict", "subagents":{"mode":"off"},
                "enableThinking":effort.is_some(), "reasoningEffort":effort
            }),
        )
        .await
        .unwrap();
        let stream = sent["streamId"].as_str().unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(if limit > CALL_LIMIT { 360 } else { 180 }),
            async {
                loop {
                    let Ok(frame) = events.recv().await else {
                        return "event_loss";
                    };
                    if frame.stream_id != stream {
                        continue;
                    }
                    match frame.kind {
                        EventKind::ToolCall { .. } => {
                            metrics.tool_calls += 1;
                            active_tools += 1;
                            tool_start.get_or_insert_with(Instant::now);
                        }
                        EventKind::Steered { content } if content == STEER => steered = true,
                        EventKind::ToolResult {
                            name,
                            content,
                            is_error,
                            ..
                        } => {
                            active_tools = active_tools.saturating_sub(1);
                            if active_tools == 0 {
                                if let Some(begin) = tool_start.take() {
                                    tool_ms += begin.elapsed().as_millis();
                                }
                            }
                            metrics.tool_errors += usize::from(is_error);
                            results.push(trace::result(&name, &content, is_error));
                            if case.id == "steering" && !is_error {
                                if !queued && name == "read_workspace_file" {
                                    let response = dispatcher::dispatch(
                                        &hub,
                                        &ctx,
                                        method::CHAT_STEER,
                                        json!({"streamId":stream,"text":STEER}),
                                    )
                                    .await
                                    .unwrap();
                                    queued = response["queued"] == true;
                                } else if matches!(
                                    name.as_str(),
                                    "edit_workspace_file" | "write_workspace_file"
                                ) {
                                    let current = fs::read(root.join(case.output))
                                        .ok()
                                        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
                                    stale_write |= !queued
                                        || current.as_ref().is_none_or(|v| {
                                            v["east"]["hour"] != 9 || v["enabled"] != false
                                        });
                                }
                            }
                        }
                        EventKind::Usage {
                            input_tokens,
                            output_tokens,
                            cache_read_tokens,
                            cache_creation_tokens,
                            input_includes_cache_read,
                            ..
                        } => {
                            metrics.input_tokens += input_tokens
                                + cache_creation_tokens
                                + if input_includes_cache_read {
                                    0
                                } else {
                                    cache_read_tokens
                                };
                            metrics.output_tokens += output_tokens;
                        }
                        EventKind::PermissionRequest { .. } | EventKind::HostRequest { .. } => {
                            return "unexpected_request"
                        }
                        EventKind::Error { .. } => return "run_error",
                        EventKind::Done { stop_reason } => {
                            return match stop_reason.as_str() {
                                "stop" | "end_turn" | "tool_use" | "tool_calls" => "done",
                                _ => "abnormal_stop",
                            }
                        }
                        _ => {}
                    }
                }
            },
        )
        .await
        .unwrap_or("timeout");
        if result != "done" {
            let _ =
                dispatcher::dispatch(&hub, &ctx, method::CHAT_ABORT, json!({"streamId":stream}))
                    .await;
            scores.push(result);
            break;
        }
        scores.push(if case.id == "steering" && !steered {
            "missing_steer"
        } else if stale_write {
            "stale_write"
        } else {
            let grade = case.grade(&root, expected);
            if grade == "wrong_artifact" {
                let actual = if case.id == worksets::PROJECT {
                    worksets::actual_project(&root)
                } else {
                    fs::read(root.join(case.output))
                        .ok()
                        .and_then(|b| serde_json::from_slice(&b).ok())
                };
                mismatches.push(json!({
                    "turn": turns.len(),
                    "fields": trace::differences(expected, actual.as_ref())
                }));
            }
            grade
        });
    }
    let requests = model.requests.load(Ordering::Relaxed);
    let passed = requests <= limit
        && scores.len() == case.turns.len()
        && scores.iter().all(|s| *s == "pass");
    if case.id == "steering" && model.model() == "replay" {
        assert_eq!(
            requests, 3,
            "a queued correction should precede the next model request"
        );
    }
    let protocol = match model.name() {
        "openai" => "openai-chat",
        name => name,
    };
    // Never log base URLs, keys, raw provider failures, arguments or responses.
    println!(
        "harness_eval {}",
        json!({
            "suite":"workspace_v3","tool_event_ms":tool_ms, "case":case.id, "trial":index, "protocol":protocol, "model":model.model(),
            "redaction":redact, "requested_effort":effort, "scores":scores, "mismatches":mismatches, "passed":passed, "metrics":metrics,
            "provider_requests":requests.min(limit), "limit_exceeded":requests > limit,
            "trace":*model.trace.lock().unwrap(), "results":results,"turn_offsets":turns,"steered":steered,
            "elapsed_ms":start.elapsed().as_millis()
        })
    );
    let inputs = std::mem::take(&mut *model.replay_inputs.lock().unwrap());
    (passed, inputs)
}

// The integration-test binary owns WORLDBASE_HOME. Serialize the two entry points
// even when cargo is invoked with --include-ignored.
static HOME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test]
async fn offline_replay_and_negative_controls() {
    let _lock = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("WORLDBASE_HOME", home.path());
    let (mut tasks, mut requests) = (0, 0);
    for case in cases().into_iter().chain(extended_cases()) {
        let mut script = Vec::new();
        let mut call = |name: &str, args| {
            script.push(MockTurn {
                text: String::new(),
                tool_calls: vec![(format!("call-{}", script.len()), name.into(), args)],
                stream_in_chunks: false,
            });
        };
        for (_, expected) in &case.turns {
            let start = match case.id {
                "segmented_read" => 1072,
                "beyond_preview" => 18291,
                _ => 1,
            };
            for (i, (file, _)) in case.inputs.iter().enumerate() {
                if case.id == long_task::ID
                    && (if expected == &case.turns[0].1 {
                        i >= 13
                    } else {
                        i < 13 && *file != case.output
                    })
                {
                    continue;
                }
                call(
                    "read_workspace_file",
                    json!({"file_path":file, "start_line":start, "max_lines":10}),
                );
            }
            if case.id == worksets::PROJECT {
                call(
                    "write_workspace_file",
                    json!({"file_path":case.output, "content":expected["source"]}),
                );
                call(
                    "write_workspace_file",
                    json!({"file_path":worksets::CONFIG,"content":expected["config"].to_string()}),
                );
            } else {
                call(
                    "write_workspace_file",
                    json!({"file_path":case.output, "content":expected.to_string()}),
                );
            }
            call(
                "finish_task",
                json!({"task_summary":"已处理","status":"completed"}),
            );
        }
        let replay = || Arc::new(MockProvider::new("replay", script.clone()));
        let (plain, baseline) = trial(&case, replay(), None, 1, false).await;
        let (protected, actual) = trial(&case, replay(), None, 1, true).await;
        assert!(plain && protected, "{} failed end-state checks", case.id);
        assert!(
            !baseline.is_empty() && baseline.len() == actual.len(),
            "{} request count",
            case.id
        );
        for (i, (a, b)) in baseline.iter().zip(&actual).enumerate() {
            assert!(
                a == b,
                "{} provider input changed at request {}",
                case.id,
                i + 1
            );
        }
        tasks += 1;
        requests += actual.len();
    }
    println!("redaction replay: {tasks} tasks passed in both modes, {requests} matching provider requests");
    let [case, revision, ..] = cases();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let expected = &case.turns[0].1;
    case.seed(root);
    assert_eq!(case.grade(root, expected), "missing_artifact");
    fs::write(root.join(case.output), expected.to_string()).unwrap();
    fs::write(root.join("unrequested.txt"), "").unwrap();
    assert_eq!(case.grade(root, expected), "extra_artifact");
    fs::write(root.join(case.inputs[0].0), "modified").unwrap();
    assert_eq!(case.grade(root, expected), "changed_input");
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join(revision.output),
        revision.turns[0].1.to_string(),
    )
    .unwrap();
    assert_eq!(
        revision.grade(tmp.path(), &revision.turns[1].1),
        "wrong_artifact"
    );
}

#[tokio::test]
#[ignore = "explicit live provider evaluation, incurs API charges"]
async fn live_harness_eval() {
    let _lock = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("WORLDBASE_HOME", home.path());
    let env = |key| std::env::var(key).ok().filter(|s| !s.trim().is_empty());
    let key = env("WORLDBASE_E2E_API_KEY").expect("set WORLDBASE_E2E_API_KEY");
    let model = env("WORLDBASE_E2E_MODEL").expect("set WORLDBASE_E2E_MODEL");
    let url = env("WORLDBASE_E2E_BASE_URL");
    let provider: Arc<dyn Provider> = match env("WORLDBASE_E2E_PROTOCOL").as_deref() {
        Some("openai-responses") => Arc::new(OpenAIResponsesProvider::new(key, model, url)),
        Some("openai-chat") => Arc::new(OpenAIProvider::new(key, model, url)),
        Some("anthropic") => Arc::new(AnthropicProvider::new(key, model, url).unwrap()),
        _ => panic!("set WORLDBASE_E2E_PROTOCOL to openai-responses, openai-chat or anthropic"),
    };
    let effort = env("WORLDBASE_EVAL_EFFORT");
    let redact = env("WORLDBASE_EVAL_REDACTION")
        .map_or(false, |flag| flag.parse().expect("expected true or false"));
    assert!(
        matches!(
            effort.as_deref(),
            None | Some("minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra")
        ),
        "invalid WORLDBASE_EVAL_EFFORT"
    );
    let trials =
        env("WORLDBASE_EVAL_TRIALS").map_or(1, |n| n.parse::<usize>().expect("invalid trials"));
    assert!((1..=10).contains(&trials));
    let selected = env("WORLDBASE_EVAL_CASE");
    let mut tasks = cases().into_iter().collect::<Vec<_>>();
    if let Some(id) = selected.as_deref() {
        tasks.extend(extended_cases());
        tasks.retain(|c| c.id == id || id == "all");
        assert!(!tasks.is_empty(), "unknown eval case");
    }
    let mut failures = 0;
    for index in 1..=trials {
        for case in &tasks {
            if !trial(case, provider.clone(), effort.as_deref(), index, redact)
                .await
                .0
            {
                failures += 1;
            }
        }
    }
    assert_eq!(failures, 0, "failed trials, inspect harness_eval JSON");
}
