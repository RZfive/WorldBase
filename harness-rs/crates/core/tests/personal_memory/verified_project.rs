//! Re-run two real Electron regressions in a separate project. The provider
//! chooses a fixed sequence, it never supplies exit codes or tool output.
use super::{chat, rpc};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command, sync::Arc};
use worldbase_core::Hub;
use worldbase_protocol::{event::EventKind, method};
use worldbase_providers::{MockProvider, MockTurn, Provider};

struct Script(MockProvider);

#[async_trait::async_trait]
impl Provider for Script {
    fn name(&self) -> &str {
        "mock"
    }
    fn model(&self) -> &str {
        "project-replay"
    }
    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<worldbase_providers::LlmMessage>,
        tools: Vec<worldbase_providers::LlmTool>,
        max: u32,
        options: worldbase_providers::ChatOptions,
    ) -> anyhow::Result<worldbase_providers::ChunkStream> {
        // Auxiliary generation (for example an automatic chat title)
        // must not consume the next action from the scripted provider.
        if tools.is_empty() {
            anyhow::bail!("auxiliary generation disabled during offline replay")
        }
        self.0
            .chat_stream(system, messages, tools, max, options)
            .await
    }
}

fn source(revision: &str, file: &str) -> String {
    let output = Command::new("git")
        .args(["show", &format!("{revision}:apps/electron/{file}")])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .unwrap();
    assert!(output.status.success(), "requires the pinned Git history");
    String::from_utf8(output.stdout).unwrap()
}

fn turn(name: &str, input: Value) -> MockTurn {
    MockTurn {
        text: String::new(),
        tool_calls: vec![(uuid::Uuid::new_v4().to_string(), name.into(), input)],
        stream_in_chunks: false,
    }
}

fn desktop(root: &Path, task: &str) -> Value {
    json!({"workspaceRoot":root,"authMode":"strict","approvalIntent":task,
          "completeMemoryTurn":true,"folderMemory":true,"crossConversationRecall":true,
          "memoryScopes":[{"scopeType":"user","scopeId":"local-user"}]})
}

async fn scripted(
    hub: &Arc<Hub>,
    root: &Path,
    conversation: &str,
    task: &str,
    mut steps: Vec<MockTurn>,
) -> Vec<(String, Value)> {
    let expected = steps.len();
    if expected > 1 {
        steps.push(turn(
            "finish_task",
            json!({"status":"completed","task_summary":"已应用修复并重新执行回归检查。"}),
        ));
    } else {
        steps.push(MockTurn {
            text: "Listed.".to_owned(),
            tool_calls: vec![],
            stream_in_chunks: false,
        });
    }
    hub.set_custom_provider(Arc::new(Script(MockProvider::new("project-replay", steps))));
    hub.store
        .ensure_conversation(conversation, conversation, None)
        .unwrap();
    hub.store
        .update_conversation_metadata(conversation, None, Some(true), None)
        .unwrap();
    let mut request = desktop(root, task);
    request["text"] = json!(task);
    request["memoryQuery"] = json!(task);
    request["conversationId"] = json!(conversation);
    let mut events = hub.event_tx.subscribe();
    let response = rpc(hub, method::CHAT_SEND, request).await;
    let stream = response["streamId"].as_str().unwrap();
    let mut outcomes = vec![];
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        loop {
            let frame = events.recv().await.unwrap();
            if frame.stream_id != stream {
                continue;
            }
            match frame.kind {
                EventKind::PermissionRequest {
                    request_id,
                    tool_name,
                    ..
                } => {
                    assert!(matches!(
                        tool_name.as_str(),
                        "run_shell_command"
                            | "write_workspace_file"
                            | "list_workspace_files"
                            | "read_workspace_file"
                    ));
                    assert!(worldbase_core::permissions::respond(hub, &request_id, true));
                }
                EventKind::ToolResult {
                    name,
                    content,
                    is_error,
                    ..
                } => {
                    let result = serde_json::from_str(&content).unwrap_or_else(|_| json!(content));
                    if name == "run_shell_command" {
                        eprintln!(
                            "shell verdict {:?} (error flag {is_error})",
                            result.get("exitCode")
                        );
                    } else if is_error {
                        panic!("{name}: {content}")
                    }
                    outcomes.push((name, result));
                }
                EventKind::Done { stop_reason } => {
                    let incomplete = matches!(stop_reason.as_str(), "blocked" | "partial");
                    assert_eq!(
                        incomplete,
                        conversation == "failure-only",
                        "unexpected stop: {stop_reason}"
                    );
                    break;
                }
                EventKind::Error { message } => panic!("stream error: {message}"),
                _ => (),
            }
        }
    })
    .await
    .expect("isolated replay did not finish");
    assert_eq!(outcomes.len(), expected, "unexpected tool count");
    outcomes
}

#[tokio::test]
#[ignore = "offline integration with full git history, Node >= 22.18 and native workspace execution"]
async fn historical_project_edits_reuse_evidence_only_after_real_regressions_pass() {
    let temp = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (home, root) = disposable_layout(&temp.path().canonicalize().unwrap());
    let store = Arc::new(worldbase_memory::Store::open(&home.join("app.sqlite")).unwrap());
    assert!(store.list_workspace_memories(1).unwrap().is_empty());
    let hub =
        Hub::new_with_plugins_root(home.clone(), store.clone(), home.join("plugins")).unwrap();
    let cases = [
        (
            "af02507447b8b8ad03ef7d58595eaafb71f01a3c",
            "src/shared/coding-task-detection.ts",
            "tests/coding-task-detection.test.mjs",
            "修复文档编辑和代码任务的意图识别",
            5,
            18,
        ),
        (
            "8129ac957e5220e869763f10b83f56e7ebe846ee",
            "src/renderer/components/chat/html-preview.ts",
            "tests/html-preview.test.mjs",
            "修复网页预览主题变量",
            2,
            5,
        ),
    ];
    let check = "修复文档任务意图识别";
    for (i, (revision, src, test, task, fail, total)) in cases.iter().copied().enumerate() {
        // Replay exactly the tested module and its real regression suite.
        for (rev, file) in [(format!("{revision}^"), src), (revision.to_string(), test)] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, source(&rev, file)).unwrap();
        }
        let next = source(revision, src);
        let verify = || {
            turn(
                "run_shell_command",
                json!({"command":format!("node --test {test}")}),
            )
        };
        let calls = scripted(
            &hub,
            &root,
            &format!("fix-{i}"),
            task,
            vec![
                turn("read_workspace_file", json!({"file_path":src})),
                verify(),
                turn(
                    "write_workspace_file",
                    json!({"file_path":src,"content":next}),
                ),
                verify(),
            ],
        )
        .await;
        assert_eq!(fs::read_to_string(root.join(src)).unwrap(), next);
        assert_eq!(calls[1].1["exitCode"], 1);
        assert_eq!(calls[3].1["exitCode"], 0);
        assert!(
            calls[1].1.to_string().contains(&format!("# fail {fail}")),
            "unexpected initial failure: {}",
            calls[1].1
        );
        assert!(
            calls[3].1.to_string().contains(&format!("# pass {total}")),
            "expected green suite: {}",
            calls[3].1
        );
        let learned = store.list_workspace_memories(50).unwrap();
        assert_eq!(learned.len(), 1, "expected one routine");
        assert!(learned[0].summary.ends_with("node --test"));
        assert_eq!(learned[0].lifecycle.evidence_count, i as u32 + 1);
        let prompt = chat(
            &hub,
            &format!("after-{i}"),
            None,
            check,
            desktop(&root, check),
        )
        .await;
        assert_eq!(prompt.contains("node --test"), i == 1);
        assert_eq!(prompt.contains("<inferred-preferences>"), i == 1);
        assert_eq!(prompt.contains("修改前用 node --test 复现失败"), i == 1);
        for (_, file, spec, ..) in cases {
            assert!(!prompt.contains(file) && !prompt.contains(spec));
        }
        eprintln!("historical regression {}: {fail} initially failing, {total} passing after change, observations={}",i+1,learned[0].lifecycle.evidence_count);
    }
    let list = || vec![turn("list_workspace_files", json!({}))];
    let found = scripted(&hub, &root, "follow-up", check, list()).await;
    assert_eq!(found[0].1["candidate_files"][0]["path"], cases[0].1);
    assert!(
        found[0].1["candidate_files"][0]["relatedTasks"]
            .as_u64()
            .unwrap()
            > 0
    );
    let other = other.path().canonicalize().unwrap();
    fs::create_dir_all(other.join("src/shared")).unwrap();
    fs::copy(root.join(cases[0].1), other.join(cases[0].1)).unwrap();
    let unrelated = scripted(&hub, &other, "unrelated", check, list()).await;
    assert!(unrelated[0].1.get("candidate_files").is_none());
    assert!(!chat(&hub, "other", None, check, desktop(&other, check))
        .await
        .contains("node --test"));
}

/// Allow the two entry-point readers to use this same *new* isolated
/// project. No arbitrary path, command, script body or provider is accepted.
/// Run directly without the environment variable for a fully offline test.
fn disposable_layout(temp: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let Some(value) = std::env::var_os("WB_RECOVERY_FIXTURE") else {
        let root = temp.join("work");
        fs::create_dir(&root).unwrap();
        return (temp.join("profile"), root);
    };
    let home = std::path::PathBuf::from(value);
    assert_eq!(home.canonicalize().unwrap(), home);
    assert_eq!(
        home.parent().unwrap(),
        std::env::temp_dir().canonicalize().unwrap()
    );
    assert!(home
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("wb-memory-"));
    assert_eq!(std::env::var_os("HOME").unwrap(), home.as_os_str());
    let root = home.join("work");
    let profile = home.join("Library/Application Support/WorldBase");
    assert_eq!(root.canonicalize().unwrap(), root);
    assert_eq!(profile.canonicalize().unwrap(), profile);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    let marker = home.join("empty-fixture");
    assert_eq!(marker.canonicalize().unwrap(), marker);
    assert_eq!(
        fs::read_to_string(&marker).unwrap(),
        "worldbase-synthetic-recovery-v1"
    );
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(home.join("prepared-fixture"))
        .unwrap();
    assert_eq!(
        profile.join("app.sqlite").canonicalize().unwrap(),
        profile.join("app.sqlite")
    );
    (profile, root)
}

#[tokio::test]
#[ignore = "native Node execution in a fresh temporary project"]
async fn repeated_red_green_checks_teach_a_conditional_lesson_in_the_real_runner() {
    use std::io::Write;
    let temp = tempfile::tempdir().unwrap();
    let (home, root) = disposable_layout(&temp.path().canonicalize().unwrap());
    let store = Arc::new(worldbase_memory::Store::open(&home.join("app.sqlite")).unwrap());
    assert!(store.list_workspace_memories(1).unwrap().is_empty());
    let hub =
        Hub::new_with_plugins_root(home.clone(), store.clone(), home.join("plugins")).unwrap();
    let add_file = |name: &str, data: &str| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(root.join(name))
            .unwrap();
        file.write_all(data.as_bytes()).unwrap();
    };
    let heldout = "修复前端搜索栏的焦点跳动问题";
    let green_only = std::env::var_os("WB_RECOVERY_FIXTURE").is_some()
        && std::env::var("WB_RECOVERY_CONTROL").as_deref() == Ok("green");
    for (i, (task, value)) in [
        ("修复前端计数器少计一次的问题", 4),
        ("修复前端折扣列表总额错误", 7),
    ]
    .into_iter()
    .enumerate()
    {
        let src = format!("logic-{i}.mjs");
        let spec = format!("logic-{i}.test.mjs");
        let verify = || {
            turn(
                "run_shell_command",
                json!({"command":format!("node --test {spec}")}),
            )
        };
        add_file(&src, "export const apply = n => n;\n");
        add_file(&spec,&format!(
          "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {{apply}} from './{src}';\ntest('counter',()=>assert.equal(apply({value}),{}));\n",2*value));
        if i == 0 && !green_only {
            let incomplete = scripted(&hub, &root, "failure-only", task, vec![verify()]).await;
            assert_eq!(incomplete[0].1["exitCode"], 1);
            assert!(store.list_workspace_memories(1).unwrap().is_empty());
            let none = chat(
                &hub,
                "after-unresolved",
                None,
                heldout,
                desktop(&root, heldout),
            )
            .await;
            assert!(!none.contains("<inferred-preferences>"));
        }
        let mut steps = vec![turn("read_workspace_file", json!({"file_path":src}))];
        if !green_only {
            steps.push(verify());
        }
        steps.push(turn(
            "write_workspace_file",
            json!({"file_path":src,"content":"export const apply = n => n * 2;\n"}),
        ));
        steps.push(verify());
        let events = scripted(&hub, &root, &format!("recovery-fix-{i}"), task, steps).await;
        if !green_only {
            assert_eq!(events[1].1["exitCode"], 1);
            assert!(events[1].1.to_string().contains("# fail 1"));
        }
        let last = &events.last().unwrap().1;
        assert_eq!(last["exitCode"], 0);
        assert!(last.to_string().contains("# pass 1"));
        let current = store.list_workspace_memories(5).unwrap();
        assert_eq!(current.len(), 1);
        assert_eq!(current[0].lifecycle.evidence_count, i as u32 + 1);
        let exposed = chat(
            &hub,
            &format!("after-repair-{i}"),
            None,
            heldout,
            desktop(&root, heldout),
        )
        .await;
        assert_eq!(exposed.contains("node --test"), i == 1);
        assert_eq!(
            exposed.contains("<inferred-preferences>"),
            i == 1 && !green_only
        );
        assert_eq!(
            exposed.contains("先复现，再修复并重跑同一检查"),
            i == 1 && !green_only
        );
        assert!(!exposed.contains(&spec));
        eprintln!(
            "completed {} routine(s), recovery hint: {}",
            i + 1,
            exposed.contains("<inferred-preferences>")
        );
    }
    let other = "修复 Rust 模块的状态序列化";
    let mismatch = chat(&hub, "wrong-component", None, other, desktop(&root, other)).await;
    assert!(!mismatch.contains("<inferred-preferences>") && !mismatch.contains("node --test"));
    let unrelated = tempfile::tempdir().unwrap();
    let outside = chat(
        &hub,
        "wrong-root",
        None,
        heldout,
        desktop(unrelated.path(), heldout),
    )
    .await;
    assert!(!outside.contains("<inferred-preferences>") && !outside.contains("node --test"));
}

#[tokio::test]
async fn conversation_feedback_shows_only_the_count_of_delivered_inferences() {
    let home = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    let store = Arc::new(worldbase_memory::Store::open(&home.path().join("app.sqlite")).unwrap());
    let hub = Hub::new_with_plugins_root(
        home.path().into(),
        store.clone(),
        home.path().join("plugins"),
    )
    .unwrap();
    for i in 0..3 {
        let msg = format!("比较飞行器{i}的参数，请用表格，先给结论。");
        chat(
            &hub,
            &format!("train-{i}"),
            None,
            &msg,
            desktop(&root, &msg),
        )
        .await;
    }
    let query = "比较一下两种外接显示器。";
    let prompt = chat(&hub, "target", None, query, desktop(&root, query)).await;
    assert!(prompt.contains("<inferred-preferences>"), "missing lessons");
    assert!(!prompt.contains("飞行器"));
    let report =
        || serde_json::to_value(store.conversation_memory_review("target").unwrap()).unwrap();
    let first = report();
    assert_eq!(first["provided"]["inferred"], 2);
    assert!(!first.to_string().contains("飞行器"));
    assert!(!first.to_string().contains("表格"));
    let exception = "这次对比只用一句话。";
    chat(&hub, "target", None, exception, desktop(&root, exception)).await;
    assert!(report()["provided"].get("inferred").is_none());
    let q = "请忘记你推断的表达偏好。";
    let (prompt, contents) =
        super::first_request(&hub, "withdraw", None, q, desktop(&root, q)).await;
    assert!(
        prompt.contains("inference withdrawal")
            || contents.join(" ").contains("inference withdrawal")
    );
    assert!(!chat(&hub, "after", None, query, desktop(&root, query))
        .await
        .contains("<inferred-preferences>"));
}
