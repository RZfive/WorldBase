//! Agent-loop integration with the per-run application tool catalog.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use worldbase_core::agent::{run_scheduled_task_with_context, start_chat};
use worldbase_core::hub::Hub;
use worldbase_protocol::types::{
    AppHealth, ApplicationRecord, CallContext, Capabilities, CapabilityAvailability,
    CapabilityRecord, CapabilityResult, CapabilityRisk, ChatRunContext, RuntimeKind, RuntimeLease,
    TrustLevel,
};
use worldbase_providers::{
    ChatOptions, ChunkStream, ContentBlock, LlmMessage, LlmRole, LlmTool, Provider, StreamChunk,
    TokenUsage,
};
use worldbase_tools::{ApplicationCapabilityProvider, ToolCatalogRuntime, ToolServices};

struct TestContext {
    hub: Arc<Hub>,
    provider: Arc<ScriptedProvider>,
    conversation_id: String,
    _dir: tempfile::TempDir,
}

#[derive(Clone)]
struct CapturedRequest {
    system: String,
    tool_names: Vec<String>,
    dynamic_system_suffix: Option<String>,
    lightapp_schema_bytes: usize,
}

struct ScriptedProvider {
    turns: Mutex<VecDeque<LlmMessage>>,
    requests: Mutex<Vec<CapturedRequest>>,
}

impl ScriptedProvider {
    fn new(turns: Vec<LlmMessage>) -> Self {
        Self {
            turns: Mutex::new(turns.into()),
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

#[async_trait]
impl Provider for ScriptedProvider {
    fn name(&self) -> &str {
        "application-agent-scripted"
    }

    fn model(&self) -> &str {
        "application-agent-model"
    }

    async fn chat_stream(
        &self,
        system: Option<&str>,
        messages: Vec<LlmMessage>,
        tools: Vec<LlmTool>,
        _max_tokens: u32,
        options: ChatOptions,
    ) -> anyhow::Result<ChunkStream> {
        let prompt = messages
            .iter()
            .rev()
            .find(|message| message.role == LlmRole::User)
            .map(LlmMessage::text_view)
            .unwrap_or_default();
        self.requests.lock().unwrap().push(CapturedRequest {
            system: system.unwrap_or_default().to_string(),
            tool_names: tools.iter().map(|tool| tool.name.clone()).collect(),
            dynamic_system_suffix: options.dynamic_system_suffix.clone(),
            lightapp_schema_bytes: tools
                .iter()
                .filter(|tool| tool.name.starts_with("app__wb_"))
                .map(|tool| serde_json::to_vec(tool).unwrap().len())
                .sum(),
        });
        let assistant = self
            .turns
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| anyhow::anyhow!("unexpected extra model request for {prompt}"))?;
        let stop_reason = if assistant.tool_uses().is_empty() {
            "end_turn"
        } else {
            "tool_use"
        };
        Ok(Box::pin(futures::stream::iter([Ok(
            StreamChunk::Completed {
                stop_reason: stop_reason.into(),
                assistant,
                usage: TokenUsage::default(),
            },
        )])))
    }
}

struct GatedProvider {
    started: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
}

#[async_trait]
impl Provider for GatedProvider {
    fn name(&self) -> &str {
        "application-agent-gated"
    }

    fn model(&self) -> &str {
        "application-agent-gated-model"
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
        self.release.notified().await;
        Ok(Box::pin(futures::stream::iter([Ok(
            StreamChunk::Completed {
                stop_reason: "end_turn".into(),
                assistant: assistant_text("done"),
                usage: TokenUsage::default(),
            },
        )])))
    }
}

struct EchoProvider;

#[async_trait]
impl ApplicationCapabilityProvider for EchoProvider {
    fn provider_ref(&self) -> &str {
        "test.echo"
    }

    async fn health(&self, _app: &ApplicationRecord) -> anyhow::Result<AppHealth> {
        Ok(AppHealth::ready())
    }

    async fn ensure_ready(
        &self,
        app: &ApplicationRecord,
        _ctx: &CallContext,
    ) -> anyhow::Result<RuntimeLease> {
        Ok(RuntimeLease {
            lease_id: "lease".into(),
            app_id: app.app_id.clone(),
            expires_at_ms: 0,
            runtime_kind: RuntimeKind::HostService,
        })
    }

    async fn invoke(
        &self,
        _capability: &CapabilityRecord,
        input: Value,
        _ctx: &CallContext,
        _services: &ToolServices,
    ) -> anyhow::Result<CapabilityResult> {
        Ok(CapabilityResult::ok(input))
    }
}

fn assistant_text(text: &str) -> LlmMessage {
    LlmMessage {
        role: LlmRole::Assistant,
        content: vec![ContentBlock::Text { text: text.into() }],
    }
}

fn tool_call(id: &str, name: &str, input: Value) -> ContentBlock {
    ContentBlock::ToolUse {
        id: id.into(),
        name: name.into(),
        input,
        raw_input: None,
        input_error: None,
    }
}

fn assistant_with_tool(name: &str, input: Value) -> LlmMessage {
    LlmMessage {
        role: LlmRole::Assistant,
        content: vec![tool_call("call-1", name, input)],
    }
}

fn app_record() -> ApplicationRecord {
    ApplicationRecord {
        source_id: "test:echo".into(),
        app_id: "test.echo".into(),
        name: "Echo".into(),
        version: "1.0.0".into(),
        description: "Echo test app".into(),
        tags: vec!["echo".into()],
        trust_level: TrustLevel::Builtin,
        enabled: true,
        platforms: Vec::new(),
        runtime_kind: RuntimeKind::HostService,
        capabilities: vec![CapabilityRecord {
            app_id: "test.echo".into(),
            capability_id: "echo".into(),
            tool_name: "app__test_echo__echo".into(),
            title: "Echo".into(),
            description: "Echo back the input payload".into(),
            input_schema: json!({
                "type": "object",
                "properties": { "message": { "type": "string" } }
            }),
            output_schema: None,
            risk: CapabilityRisk::Read,
            permissions: Vec::new(),
            data_scopes: Vec::new(),
            provider_ref: "test.echo".into(),
            availability: CapabilityAvailability::Available,
            side_effects: false,
            idempotent: true,
            deadline_ms: None,
        }],
        health: AppHealth::ready(),
        last_seen_at: None,
        manifest_hash: String::new(),
        ai_ready: true,
    }
}

fn setup(turns: Vec<LlmMessage>) -> TestContext {
    let dir = tempfile::tempdir().expect("create test dir");
    let store = Arc::new(
        worldbase_memory::Store::open(&dir.path().join("app.sqlite")).expect("open test store"),
    );
    let conversation_id = store
        .create_conversation("application agent", None)
        .expect("create conversation")
        .id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .expect("create hub");
    let provider = Arc::new(ScriptedProvider::new(turns));
    hub.set_custom_provider(provider.clone());
    TestContext {
        hub,
        provider,
        conversation_id,
        _dir: dir,
    }
}

fn setup_with_skill(
    turns: Vec<LlmMessage>,
    skill_name: &str,
    description: &str,
    instructions: &str,
) -> TestContext {
    let dir = tempfile::tempdir().expect("create test dir");
    let skill_dir = dir.path().join(".worldbase").join("skills");
    std::fs::create_dir_all(&skill_dir).expect("create skill dir");
    std::fs::write(
        skill_dir.join(format!("{skill_name}.md")),
        format!("---\nname: {skill_name}\ndescription: {description}\n---\n\n{instructions}\n"),
    )
    .expect("write skill");
    let store = Arc::new(
        worldbase_memory::Store::open(&dir.path().join("app.sqlite")).expect("open test store"),
    );
    let conversation_id = store
        .create_conversation("application skill", None)
        .expect("create conversation")
        .id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .expect("create hub");
    let provider = Arc::new(ScriptedProvider::new(turns));
    hub.set_custom_provider(provider.clone());
    TestContext {
        hub,
        provider,
        conversation_id,
        _dir: dir,
    }
}

fn start(ctx: &TestContext) -> worldbase_core::agent::ChatRun {
    start_chat(
        ctx.hub.clone(),
        ctx.conversation_id.clone(),
        "exercise the catalog".into(),
        Vec::new(),
        Capabilities::desktop(),
        false,
        None,
        None,
        None,
        ChatRunContext::default(),
    )
    .expect("start chat")
}

async fn wait_for_catalog(hub: &Hub, token: &str) -> Arc<dyn ToolCatalogRuntime> {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(catalog) = hub.lookup_run_catalog(token) {
                return catalog;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("run catalog was not registered")
}

async fn wait_for_run_end(hub: &Hub, stream_id: &str) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if !hub.runs.lock().unwrap().contains_key(stream_id) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("run did not clean up");
}

#[tokio::test]
async fn application_agent_discoverable_app_is_hidden_until_search_activates_it() {
    let ctx = setup(vec![
        assistant_with_tool("search_tools", json!({ "query": "echo" })),
        assistant_text("done"),
    ]);
    ctx.hub
        .application_registry
        .register(app_record(), Arc::new(EchoProvider))
        .expect("register app");

    let run = start(&ctx);
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    assert!(requests.len() >= 2, "expected at least two model turns");
    let first = &requests[0].tool_names;
    assert!(first.iter().any(|name| name == "search_tools"));
    assert!(first.iter().any(|name| name == "read_file"));
    assert!(
        !first.iter().any(|name| name == "app__test_echo__echo"),
        "discoverable capability leaked into the initial catalog: {first:?}"
    );

    let second = &requests[1].tool_names;
    assert!(
        second.iter().any(|name| name == "app__test_echo__echo"),
        "search did not activate the capability for the next turn: {second:?}"
    );
    assert!(second.iter().any(|name| name == "search_tools"));
    assert!(
        second.iter().any(|name| name == "read_file"),
        "always-on tools must stay in the catalog"
    );
}

#[tokio::test]
async fn application_agent_search_tools_survives_agent_allow_and_deny_lists() {
    let ctx = setup(vec![assistant_text("done")]);
    let run = start_chat(
        ctx.hub.clone(),
        ctx.conversation_id.clone(),
        "respect the agent policy".into(),
        Vec::new(),
        Capabilities::desktop(),
        false,
        None,
        None,
        None,
        ChatRunContext {
            allowed_tool_names: vec!["read_file".into()],
            denied_tool_names: vec!["search_tools".into()],
            ..Default::default()
        },
    )
    .expect("start chat");
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    let tools = &requests[0].tool_names;
    assert!(
        tools.iter().any(|name| name == "search_tools"),
        "search_tools must survive an agent deny list: {tools:?}"
    );
    assert!(tools.iter().any(|name| name == "read_file"));
    assert!(
        !tools.iter().any(|name| name == "write_file"),
        "the agent allow list must still hide other always-on tools: {tools:?}"
    );
}

#[tokio::test]
async fn coding_scene_refresh_preserves_finish_task_without_widening_the_allowlist() {
    // Exercise the same catalog refresh as a first coding_verify call without
    // depending on an installed project toolchain or running a command.
    let ctx = setup(vec![
        assistant_with_tool("select_work_mode", json!({"mode": "coding"})),
        assistant_with_tool(
            "finish_task",
            json!({"status": "completed", "task_summary": "Selected coding mode."}),
        ),
    ]);
    let run = start_chat(
        ctx.hub.clone(),
        ctx.conversation_id.clone(),
        "Select coding mode and stop.".into(),
        Vec::new(),
        Capabilities::desktop(),
        false,
        None,
        None,
        None,
        ChatRunContext {
            allowed_tool_names: vec!["select_work_mode".into()],
            ..Default::default()
        },
    )
    .expect("start chat");
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    assert_eq!(requests.len(), 2);
    assert!(
        requests[0].system != requests[1].system,
        "scene did not change"
    );
    for (turn, request) in requests.into_iter().enumerate() {
        let mut names = request.tool_names;
        names.sort();
        assert_eq!(
            names,
            ["finish_task", "search_tools", "select_work_mode"],
            "unexpected provider tools in turn {turn}"
        );
    }
}

#[tokio::test]
async fn application_agent_search_activates_skill_instructions_into_the_dynamic_suffix() {
    let ctx = setup_with_skill(
        vec![
            assistant_with_tool("search_tools", json!({ "query": "release notes" })),
            assistant_text("done"),
        ],
        "release-notes",
        "Write release notes",
        "Always mention the changelog.",
    );

    let run = start(&ctx);
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    assert!(requests.len() >= 2, "expected at least two model turns");
    let first_suffix = requests[0].dynamic_system_suffix.as_deref();
    assert!(
        first_suffix.is_none_or(|suffix| !suffix.contains("Always mention the changelog.")),
        "skill instructions leaked before activation: {first_suffix:?}"
    );
    let second_suffix = requests[1]
        .dynamic_system_suffix
        .as_deref()
        .unwrap_or_default();
    assert!(
        second_suffix.contains("## Active skills"),
        "activated skill was not added to the dynamic suffix: {second_suffix:?}"
    );
    assert!(
        second_suffix.contains("Always mention the changelog."),
        "skill instructions missing from the dynamic suffix: {second_suffix:?}"
    );
}

#[tokio::test]
async fn application_agent_run_token_resolves_catalog_and_is_cleaned_up() {
    let dir = tempfile::tempdir().expect("create test dir");
    let store = Arc::new(
        worldbase_memory::Store::open(&dir.path().join("app.sqlite")).expect("open test store"),
    );
    let conversation_id = store
        .create_conversation("application token", None)
        .expect("create conversation")
        .id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .expect("create hub");
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    hub.set_custom_provider(Arc::new(GatedProvider {
        started: started.clone(),
        release: release.clone(),
    }));

    let run = start_chat(
        hub.clone(),
        conversation_id,
        "hold the run".into(),
        Vec::new(),
        Capabilities::desktop(),
        false,
        None,
        None,
        None,
        ChatRunContext::default(),
    )
    .expect("start chat");
    let token = run.run_capability_token.clone();
    assert!(!token.is_empty());
    assert_eq!(
        hub.run_capability_token_for_stream(&run.stream_id),
        Some(token.clone()),
        "chat.send must be able to resolve the token synchronously"
    );

    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("provider did not start");
    let catalog = wait_for_catalog(&hub, &token).await;
    assert!(catalog.active_tool_names().is_empty());
    assert!(hub
        .run_tool_catalogs
        .lock()
        .unwrap()
        .contains_key(&run.stream_id));

    release.notify_one();
    wait_for_run_end(&hub, &run.stream_id).await;

    assert!(
        hub.lookup_run_catalog(&token).is_none(),
        "token must not resolve after the run ends"
    );
    assert!(hub
        .run_capability_token_for_stream(&run.stream_id)
        .is_none());
    assert!(!hub
        .run_tool_catalogs
        .lock()
        .unwrap()
        .contains_key(&run.stream_id));
}

#[tokio::test]
async fn application_agent_abort_removes_the_run_catalog_and_token() {
    let dir = tempfile::tempdir().expect("create test dir");
    let store = Arc::new(
        worldbase_memory::Store::open(&dir.path().join("app.sqlite")).expect("open test store"),
    );
    let conversation_id = store
        .create_conversation("application abort", None)
        .expect("create conversation")
        .id;
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .expect("create hub");
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    hub.set_custom_provider(Arc::new(GatedProvider {
        started: started.clone(),
        release: release.clone(),
    }));

    let run = start_chat(
        hub.clone(),
        conversation_id,
        "abort the run".into(),
        Vec::new(),
        Capabilities::desktop(),
        false,
        None,
        None,
        None,
        ChatRunContext::default(),
    )
    .expect("start chat");
    let token = run.run_capability_token.clone();

    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("provider did not start");
    let _catalog = wait_for_catalog(&hub, &token).await;

    let abort = hub
        .runs
        .lock()
        .unwrap()
        .get(&run.stream_id)
        .map(|run| run.abort.clone())
        .expect("run handle");
    abort.cancel();
    wait_for_run_end(&hub, &run.stream_id).await;

    assert!(hub.lookup_run_catalog(&token).is_none());
    assert!(!hub
        .run_tool_catalogs
        .lock()
        .unwrap()
        .contains_key(&run.stream_id));
    release.notify_one();
}

#[tokio::test]
async fn application_agent_subagent_inherits_parent_active_tools() {
    let ctx = setup(vec![
        assistant_with_tool("search_tools", json!({ "query": "echo" })),
        assistant_with_tool(
            "spawn_subagents",
            json!({
                "tasks": [{
                    "description": "child",
                    "prompt": "inspect the inherited catalog"
                }]
            }),
        ),
        assistant_text("child done"),
        assistant_text("parent done"),
    ]);
    ctx.hub
        .application_registry
        .register(app_record(), Arc::new(EchoProvider))
        .expect("register app");

    let run = start(&ctx);
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    assert!(
        requests.len() >= 4,
        "expected parent/child model turns, got {}",
        requests.len()
    );
    let child = requests
        .iter()
        .find(|request| {
            request
                .system
                .contains("spawned subagent at nesting depth 1")
        })
        .expect("child request was not captured");
    assert!(
        child
            .tool_names
            .iter()
            .any(|name| name == "app__test_echo__echo"),
        "child did not inherit the parent's active capability: {:?}",
        child.tool_names
    );
}

#[tokio::test]
async fn application_agent_scheduled_run_builds_and_cleans_its_run_catalog() {
    let dir = tempfile::tempdir().expect("create test dir");
    let store = Arc::new(
        worldbase_memory::Store::open(&dir.path().join("app.sqlite")).expect("open test store"),
    );
    let hub =
        Hub::new_with_plugins_root(dir.path().to_path_buf(), store, dir.path().join("plugins"))
            .expect("create hub");
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    hub.set_custom_provider(Arc::new(GatedProvider {
        started: started.clone(),
        release: release.clone(),
    }));

    let task_hub = hub.clone();
    let task = tokio::spawn(async move {
        run_scheduled_task_with_context(
            task_hub,
            "schedule-1",
            "catalog test",
            "run the scheduled task",
            None,
            None,
            ChatRunContext::default(),
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("scheduled provider did not start");
    assert_eq!(
        hub.run_tool_catalogs.lock().unwrap().len(),
        1,
        "scheduled runs must register a run catalog, not a separate static catalog"
    );
    assert_eq!(hub.run_tokens.lock().unwrap().len(), 1);

    release.notify_one();
    task.await
        .expect("scheduled task panicked")
        .expect("scheduled task failed");
    assert!(hub.run_tool_catalogs.lock().unwrap().is_empty());
    assert!(hub.run_tokens.lock().unwrap().is_empty());
    assert!(hub
        .streams
        .lock()
        .unwrap()
        .keys()
        .all(|key| !key.starts_with("schedule-")));
}

#[tokio::test]
async fn manual_schedule_keeps_replay_and_delivers_the_report() {
    use worldbase_protocol::event::EventKind;
    let ctx = setup(vec![assistant_text("final report")]);
    let hub = &ctx.hub;
    let mut events = hub.event_tx.subscribe();
    let entry = hub
        .scheduler
        .create("demo", "0 10 * * *", "report")
        .unwrap();
    let (stream, _) = worldbase_core::agent::start_scheduled_task(hub.clone(), &entry)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let EventKind::HostRequest {
                request_id,
                request_kind,
                payload,
            } = events.recv().await.unwrap().kind
            {
                hub.host_respond(&request_id, json!({}));
                if request_kind == "scheduler.report" {
                    assert_eq!(payload["outputText"], "final report");
                    assert_eq!(payload["trigger"], "manual");
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    let channel = hub.streams.lock().unwrap()[&stream].clone();
    let frames = channel.replay(-1).await;
    assert!(matches!(
        frames.last().unwrap().kind,
        EventKind::Done { .. }
    ));
}

#[tokio::test]
async fn cancelled_scheduler_future_releases_run_and_progress_subscription() {
    let ctx = setup(vec![]);
    let hub = &ctx.hub;
    let started = Arc::new(tokio::sync::Notify::new());
    hub.set_custom_provider(Arc::new(GatedProvider {
        started: started.clone(),
        release: Arc::new(tokio::sync::Notify::new()),
    }));
    let task_hub = hub.clone();
    let task = tokio::spawn(async move {
        run_scheduled_task_with_context(
            task_hub,
            "cancelled",
            "cancelled",
            "wait",
            None,
            None,
            ChatRunContext::default(),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    let channel = hub.streams.lock().unwrap().values().next().unwrap().clone();
    assert_eq!(channel.tx.receiver_count(), 1);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    tokio::time::timeout(Duration::from_secs(2), async {
        while channel.tx.receiver_count() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(hub.runs.lock().unwrap().is_empty());
    assert!(hub.streams.lock().unwrap().is_empty());
    assert!(hub.run_tool_catalogs.lock().unwrap().is_empty());
    assert!(hub.run_tokens.lock().unwrap().is_empty());
}

#[tokio::test]
async fn builtin_application_capabilities_are_searchable() {
    let ctx = setup(vec![
        assistant_with_tool("search_tools", json!({ "query": "document" })),
        assistant_text("done"),
    ]);

    let run = start(&ctx);
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    assert!(requests.len() >= 2, "expected at least two model turns");
    let second = &requests[1].tool_names;
    assert!(
        second
            .iter()
            .any(|name| name.starts_with("app__worldbase_documents__")),
        "builtin document capabilities were not activated: {second:?}"
    );
}

#[tokio::test]
async fn first_lightapp_call_resolves_the_exact_action_without_search_or_retry() {
    let ctx = setup(vec![]);
    let source = json!({
        "name":"Translations",
        "actions":[
            {
                "name":"translate", "description":"Look up a translation",
                "code":"return input.text === 'translation' ? '翻译' : null;"
            },
            {"name":"translate_all", "description":"Look up all translations", "code":"return [];"}
        ]
    });
    let app = worldbase_tools::lightapp_tool::save(&ctx.hub.store, source)
        .await
        .unwrap();
    ctx.hub.application_registry.sync_light_apps().unwrap();
    let tool = format!("app__wb_{}__translate", app.id);
    ctx.provider.turns.lock().unwrap().extend([
        assistant_with_tool(&tool, json!({"text":"translation"})),
        assistant_with_tool(
            "finish_task",
            json!({"task_summary":"翻译","status":"completed"}),
        ),
    ]);
    let mut events = ctx.hub.event_tx.subscribe();
    let run = start(&ctx);
    wait_for_run_end(&ctx.hub, &run.stream_id).await;

    let requests = ctx.provider.requests();
    assert_eq!(requests.len(), 2);
    assert!(!requests[0].tool_names.contains(&tool));
    assert!(requests[1].tool_names.contains(&tool));
    assert!(!requests[1].tool_names.contains(&format!("{tool}_all")));
    let mut results = Vec::new();
    while let Ok(frame) = events.try_recv() {
        if let worldbase_protocol::event::EventKind::ToolResult {
            name,
            content,
            is_error,
            ..
        } = frame.kind
        {
            assert!(!is_error, "{content}");
            results.push((
                name,
                serde_json::from_str::<Value>(&content).unwrap()["data"].clone(),
            ));
        }
    }
    assert_eq!(results, [(tool, json!("翻译"))]);
}

#[tokio::test]
async fn lightapp_surface_includes_relevant_small_reads_without_loading_the_bundle() {
    let ctx = setup(vec![]);
    let mut actions = (0..6)
        .map(|i| {
            json!({
                "name":format!("other{i}"),"description":"x".repeat(1400),"code":"return null;"
            })
        })
        .collect::<Vec<_>>();
    actions.extend([
        json!({"name":"dispatch","mutates":true,"description":"发货","code":"return true;"}),
        json!({"name":"huge","description":"待发货件数","code":"return null;",
            "inputSchema":{"type":"object","properties":{"q":{"type":"string","description":"x".repeat(5000)}}}}),
        json!({"name":"pending","description":"获取待发货件数","code":"return 13;"}),
    ]);
    let app = worldbase_tools::lightapp_tool::save(
        &ctx.hub.store,
        json!({
            "name":"Warehouse","actions":actions
        }),
    )
    .await
    .unwrap();
    ctx.hub.application_registry.sync_light_apps().unwrap();
    let read = format!("app__wb_{}__pending", app.id);
    ctx.provider
        .turns
        .lock()
        .unwrap()
        .extend([assistant_with_tool(&read, json!({})), assistant_text("13")]);
    let requests = run_surface_chat(
        &ctx,
        &app.id,
        "这个应用的待发货件数是多少？",
        Default::default(),
    )
    .await;
    assert_eq!(requests.len(), 2);
    let first = &requests[0];
    assert!(first.tool_names.contains(&read));
    assert!(first
        .tool_names
        .iter()
        .any(|name| name == "read_lightweight_app"));
    assert!(first.tool_names.iter().any(|name| name == "search_tools"));
    assert!(
        first
            .tool_names
            .iter()
            .filter(|n| n.starts_with("app__wb_"))
            .count()
            <= 3
    );
    assert!(first.lightapp_schema_bytes <= 4096);
    assert!(!first
        .tool_names
        .iter()
        .any(|n| n.ends_with("__dispatch") || n.ends_with("__huge")));
    assert_eq!(
        requests[1]
            .tool_names
            .iter()
            .filter(|n| **n == read)
            .count(),
        1
    );
}

#[tokio::test]
async fn lightapp_surface_respects_policy_grants_host_and_explicit_other_app() {
    let ctx = setup(vec![]);
    let app = worldbase_tools::lightapp_tool::save(&ctx.hub.store, json!({
        "name":"Warehouse","actions":(["open","ask","denied","hidden","rule","host","agent"].map(|name|
            json!({"name":name,"description":name,"code":"return 1;"})))
    })).await.unwrap();
    worldbase_tools::lightapp_tool::save(&ctx.hub.store, json!({
        "name":"Planetarium","actions":[{"name":"observations","description":"List observations","code":"return [];"}]
    })).await.unwrap();
    let registry = &ctx.hub.application_registry;
    registry.sync_light_apps().unwrap();
    let tool = |name: &str| format!("app__wb_{}__{name}", app.id);
    for (name, mode) in [("ask", "ask"), ("denied", "deny")] {
        registry
            .save_grant(worldbase_protocol::types::ApplicationGrant {
                app_id: app.catalog_id(),
                capability_pattern: name.into(),
                mode: mode.into(),
                ..Default::default()
            })
            .unwrap();
    }
    ctx.hub
        .store
        .set_setting("permissions", &json!({(tool("hidden")):"deny"}))
        .unwrap();
    ctx.hub
        .store
        .set_setting(
            "permissionRules",
            &json!([{"tool":tool("rule"),"decision":"deny"}]),
        )
        .unwrap();
    let mut context = ChatRunContext::default();
    context.denied_tool_names.push(tool("agent"));
    context.custom_tools.push(
        serde_json::from_value(json!({
            "name":tool("host"), "domain":"electron_host_override","visibility":"discoverable",
            "description":"Host callback","inputSchema":{"type":"object"}
        }))
        .unwrap(),
    );
    for (text, allow_only_source, expect_read) in [
        ("Use this app", false, true),
        ("Use Planetarium", false, false),
        ("Use this app", true, false),
    ] {
        let mut request = context.clone();
        if allow_only_source {
            request
                .allowed_tool_names
                .push("read_lightweight_app".into());
        }
        ctx.provider
            .turns
            .lock()
            .unwrap()
            .push_back(assistant_text("done"));
        let requests = run_surface_chat(&ctx, &app.id, text, request).await;
        let visible = requests
            .last()
            .unwrap()
            .tool_names
            .iter()
            .filter(|n| n.starts_with("app__wb_"))
            .cloned()
            .collect::<Vec<_>>();
        assert_eq!(
            visible,
            if expect_read {
                vec![tool("open")]
            } else {
                vec![]
            }
        );
    }
}

#[tokio::test]
async fn lightapp_surface_only_omits_the_heading_for_completed_lookups() {
    let ctx = setup(vec![]);
    let app = worldbase_tools::lightapp_tool::save(&ctx.hub.store, json!({
        "name":"Statistics", "actions":[
            {"name":"total","description":"Total requests","code":"return 17;"},
            {"name":"mark","description":"Mark as seen","mutates":true,"code":"state.seen=true;return true;"}
        ]
    })).await.unwrap();
    ctx.hub.application_registry.sync_light_apps().unwrap();
    for (status, write, expected) in [
        ("completed", false, "17"),
        ("partial", false, "## 任务小结\n\n17"),
        ("completed", true, "## 任务小结\n\n17"),
    ] {
        if write {
            ctx.provider
                .turns
                .lock()
                .unwrap()
                .push_back(assistant_with_tool(
                    &format!("app__wb_{}__mark", app.id),
                    json!({}),
                ));
        }
        ctx.provider.turns.lock().unwrap().extend([
            assistant_with_tool(&format!("app__wb_{}__total", app.id), json!({})),
            assistant_with_tool("finish_task", json!({"status":status,"task_summary":"17"})),
        ]);
        run_surface_chat(
            &ctx,
            &app.id,
            "Give only the current total",
            ChatRunContext {
                auto_approve_permissions: write,
                ..Default::default()
            },
        )
        .await;
        let messages = ctx
            .hub
            .store
            .list_messages(&ctx.conversation_id, 50)
            .unwrap();
        assert_eq!(messages.last().unwrap().content, expected);
        if write {
            let (state, _) = ctx.hub.store.lightapp_state(&app.id, &app.version).unwrap();
            assert_eq!(state["seen"], true);
        }
    }
}

async fn run_surface_chat(
    ctx: &TestContext,
    id: &str,
    text: &str,
    mut context: ChatRunContext,
) -> Vec<CapturedRequest> {
    context.active_surface.light_app_id = Some(id.to_owned());
    let run = start_chat(
        ctx.hub.clone(),
        ctx.conversation_id.clone(),
        text.into(),
        Vec::new(),
        Capabilities {
            platform: "electron".into(),
            ..Capabilities::desktop()
        },
        false,
        None,
        None,
        None,
        context,
    )
    .unwrap();
    wait_for_run_end(&ctx.hub, &run.stream_id).await;
    ctx.provider.requests()
}

#[tokio::test]
async fn lightapp_lookup_accepts_the_answer_after_a_direct_read() {
    check_lightapp_lookup("direct", false).await;
}

#[tokio::test]
async fn lightapp_lookup_accepts_the_answer_after_source_and_search() {
    check_lightapp_lookup("search", false).await;
    check_lightapp_lookup("source+search", false).await;
}

#[tokio::test]
async fn lightapp_lookup_preserves_explicit_finish_for_other_work() {
    for path in [
        "discovery only",
        "wrong app",
        "failed search",
        "write",
        "nonlocal",
        "denied",
    ] {
        check_lightapp_lookup(path, true).await;
    }
}

#[tokio::test]
async fn lightapp_lookup_prompt_routes_live_data_to_actions_before_source() {
    let suffix = check_lightapp_lookup("discovery only", true).await;
    let hint = suffix.split_once("## Visible lightweight app").unwrap().1;
    assert!(hint.find("search_tools").unwrap() < hint.find("read_lightweight_app").unwrap());
    assert!(hint.contains("non-empty") && hint.contains("query"));
    assert!(hint.contains("appId") && hint.contains("source \"app\""));
}

async fn check_lightapp_lookup(path: &str, expect_nudge: bool) -> String {
    use worldbase_protocol::event::EventKind;

    let ctx = setup(vec![]);
    let app = worldbase_tools::lightapp_tool::save(
        &ctx.hub.store,
        json!({
            "name":"Inventory",
            "actions":[
                {"name":"count","description":"Current count","code":"return state.count;"},
                {"name":"restock","description":"Restock items","mutates":true,
                 "code":"state.count += 1; return state.count;"}
            ]
        }),
    )
    .await
    .unwrap();
    ctx.hub
        .store
        .commit_lightapp_state(&app.id, &app.version, 0, &json!({"count":41}))
        .unwrap();
    ctx.hub.application_registry.sync_light_apps().unwrap();
    let read = format!("app__wb_{}__count", app.id);
    let mut turns = Vec::new();
    let mut context = ChatRunContext {
        auto_approve_permissions: true,
        ..Default::default()
    };
    match path {
        "direct" => {}
        "search" | "source+search" | "discovery only" => {
            if path != "search" {
                turns.push(assistant_with_tool(
                    "read_lightweight_app",
                    json!({"id":app.id}),
                ));
            }
            turns.push(assistant_with_tool(
                "search_tools",
                json!({"source":"app","appId":app.catalog_id(),"query":"count"}),
            ));
        }
        "wrong app" => turns.push(assistant_with_tool(
            "search_tools",
            json!({"source":"app","appId":"worldbase.lightapp.other","query":"count"}),
        )),
        "failed search" => turns.push(assistant_with_tool(
            "search_tools",
            json!({"source":"app","appId":app.catalog_id(),"query":""}),
        )),
        "write" => turns.push(assistant_with_tool(
            &format!("app__wb_{}__restock", app.id),
            json!({}),
        )),
        "nonlocal" => {
            // This provider shares the local naming convention and read risk.
            let mut other = app_record();
            other.app_id = "worldbase.lightapp.external".into();
            ctx.hub
                .application_registry
                .register(other, Arc::new(EchoProvider))
                .unwrap();
            let name = "app__wb_external__echo";
            context.inherited_tool_names.push(name.into());
            turns.push(assistant_with_tool(name, json!({"message":"hello"})));
        }
        "denied" => {
            ctx.hub
                .application_registry
                .save_grant(worldbase_protocol::types::ApplicationGrant {
                    app_id: app.catalog_id(),
                    capability_pattern: "count".into(),
                    mode: "deny".into(),
                    ..Default::default()
                })
                .unwrap();
        }
        _ => unreachable!(),
    }
    let count = if path == "write" { 42 } else { 41 };
    if path != "discovery only" {
        turns.push(assistant_with_tool(&read, json!({})));
    }
    let tool_turns = turns.len();
    turns.push(assistant_text(&count.to_string()));
    turns.push(assistant_with_tool(
        "finish_task",
        json!({"task_summary":"duplicate","status":"completed"}),
    ));
    ctx.provider.turns.lock().unwrap().extend(turns);
    let mut events = ctx.hub.event_tx.subscribe();
    context.active_surface.light_app_id = Some(app.id);
    let run = start_chat(
        ctx.hub.clone(),
        ctx.conversation_id.clone(),
        "How many items? Answer with a number only.".into(),
        Vec::new(),
        Capabilities {
            platform: "electron".into(),
            ..Capabilities::desktop()
        },
        false,
        None,
        None,
        None,
        context,
    )
    .unwrap();
    wait_for_run_end(&ctx.hub, &run.stream_id).await;
    let mut results = 0;
    while let Ok(frame) = events.try_recv() {
        match frame.kind {
            EventKind::ToolResult {
                name,
                content,
                is_error,
                ..
            } => {
                results += 1;
                let denied = path == "denied" && name == read;
                assert_eq!(
                    is_error,
                    denied || (path == "failed search" && name == "search_tools"),
                    "{path}: {name}: {content}"
                );
                if denied {
                    assert!(content.contains("权限被拒绝"), "{content}");
                } else if name == read {
                    assert_eq!(
                        serde_json::from_str::<Value>(&content).unwrap()["data"],
                        count
                    );
                }
            }
            EventKind::Error { message } => panic!("{path}: {message}"),
            _ => {}
        }
    }
    assert_eq!(results, tool_turns, "{path}");
    let requests = ctx.provider.requests();
    assert_eq!(
        requests.len(),
        tool_turns + 1 + usize::from(expect_nudge),
        "{path}"
    );
    requests[0].dynamic_system_suffix.clone().unwrap()
}

#[tokio::test]
async fn lightapp_writes_follow_live_chat_approval_and_explicit_restrictions() {
    use worldbase_core::dispatcher::{dispatch, ConnectionContext};
    use worldbase_core::permissions::respond;
    use worldbase_protocol::{event::EventKind, method};
    use worldbase_tools::lightapp_tool;

    for (mode, restriction) in [
        ("auto", "direct"),
        ("auto", "searched"),
        ("strict", "direct"),
        ("review", "direct"),
        ("auto", "grant_ask"),
        ("auto", "grant_deny"),
        ("auto", "tool_ask"),
        ("auto", "tool_deny"),
        ("auto", "rule_ask"),
    ] {
        let ctx = setup(vec![]);
        let hub = &ctx.hub;
        let connection = ConnectionContext::new(Capabilities {
            platform: "electron".into(),
            ..Capabilities::desktop()
        });
        let rpc = |method, params| dispatch(hub, &connection, method, params);
        let source = json!({
            "name":"Translations", "actions":[{
                "name":"delete_translation", "description":"Delete a translation",
                "mutates":true, "code":"delete state.translation; return true;"
            }]
        });
        let app = lightapp_tool::save(&hub.store, source).await.unwrap();
        hub.application_registry.sync_light_apps().unwrap();
        let app_id = app.catalog_id();
        let tool = hub.application_registry.capabilities_for(&app_id)[0]
            .tool_name
            .clone();
        let original = json!({"translation":"hello"});
        hub.store
            .commit_lightapp_state(&app.id, &app.version, 0, &original)
            .unwrap();
        let state = || hub.store.lightapp_state(&app.id, &app.version).unwrap().0;
        if let Some(grant) = restriction.strip_prefix("grant_") {
            let params = json!({
                "appId":app_id, "capabilityPattern":"delete_translation", "mode":grant
            });
            rpc(method::APPLICATION_GRANTS_SAVE, params).await.unwrap();
        }
        if let Some(rule) = restriction.strip_prefix("tool_") {
            hub.store
                .set_setting("permissions", &json!({(tool.clone()):rule}))
                .unwrap();
        }
        if restriction == "rule_ask" {
            hub.store
                .set_setting("permissionRules", &json!([{"tool":tool,"decision":"ask"}]))
                .unwrap();
        }
        let must_ask = mode != "auto";
        let deleted = mode != "review" && !matches!(restriction, "grant_deny" | "tool_deny");
        let mut turns = vec![];
        if restriction == "searched" {
            turns.push(assistant_with_tool(
                "search_tools",
                json!({"source":"app", "query":tool}),
            ));
        }
        turns.push(assistant_with_tool(&tool, json!({})));
        turns.push(assistant_with_tool(
            "finish_task",
            json!({"task_summary":"done","status":"completed"}),
        ));
        ctx.provider.turns.lock().unwrap().extend(turns);
        let mut events = hub.event_tx.subscribe();
        let params = json!({
            "conversationId":ctx.conversation_id, "text":"Delete the translation",
            "authMode":mode
        });
        let run = rpc(method::CHAT_SEND, params).await.unwrap();
        let stream = run["streamId"].as_str().unwrap();
        let mut prompted = false;
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let frame = events.recv().await.unwrap();
                if frame.stream_id != stream {
                    continue;
                }
                match frame.kind {
                    EventKind::PermissionRequest {
                        request_id,
                        tool_name,
                        managed,
                        ..
                    } => {
                        assert!(managed && !prompted);
                        assert_eq!(tool_name, tool);
                        assert_eq!(state(), original);
                        prompted = true;
                        if mode == "strict" {
                            let params = json!({"streamId":stream, "authMode":"auto"});
                            let result = rpc(method::CHAT_SET_AUTH_MODE, params).await.unwrap();
                            assert_eq!(result["updated"], true);
                        } else {
                            assert!(must_ask, "unexpected Auto prompt for {restriction}");
                            assert!(respond(hub, &request_id, false));
                        }
                    }
                    EventKind::ToolResult {
                        name,
                        content,
                        is_error,
                        ..
                    } if name == tool => {
                        assert_eq!(is_error, !deleted, "{content}");
                        if is_error {
                            assert!(content.contains("权限被拒绝"), "{content}");
                        }
                    }
                    EventKind::Error { message } => panic!("{message}"),
                    EventKind::Done { .. } => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert!(ctx.provider.requests()[1].tool_names.contains(&tool));
        assert_eq!(prompted, must_ask);
        assert_eq!(state(), if deleted { json!({}) } else { original });
    }
}

#[tokio::test]
async fn lightapp_created_in_run_is_discoverable_before_the_next_user_message() {
    let ctx = setup(vec![
        assistant_with_tool(
            "create_lightweight_app",
            json!({
                "name":"Calculator","actions":[{
                    "name":"cube","description":"Cube a number","code":"return input.n ** 3;",
                    "inputSchema":{"type":"object","properties":{"n":{"type":"number"}},"required":["n"]}
                }]
            }),
        ),
        assistant_with_tool("search_tools", json!({"source":"app","query":"cube"})),
        assistant_text("done"),
    ]);
    let mut caps = Capabilities::desktop();
    caps.platform = "electron".into();
    let run = start_chat(
        ctx.hub.clone(),
        ctx.conversation_id.clone(),
        "make a calculator".into(),
        Vec::new(),
        caps,
        false,
        None,
        None,
        None,
        ChatRunContext {
            auto_approve_permissions: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_for_run_end(&ctx.hub, &run.stream_id).await;
    let requests = ctx.provider.requests();
    assert!(requests[0]
        .tool_names
        .iter()
        .any(|name| name == "create_lightweight_app"));
    assert!(requests[0]
        .tool_names
        .iter()
        .any(|name| name == "read_lightweight_app"));
    assert!(!requests[0]
        .tool_names
        .iter()
        .any(|name| name == "create_project"));
    assert!(requests
        .iter()
        .skip(2)
        .any(|turn| turn.tool_names.iter().any(|name| name.ends_with("__cube"))));
    assert!(requests
        .iter()
        .all(|turn| !turn.tool_names.iter().any(|name| name == "coding_verify")));
    let apps = ctx.hub.store.list_lightapps().unwrap();
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].format, "headless");
}

/// The saved task is the only source of access. Drive both dispatch paths
/// with the same deterministic model and capture actual execution receipts.
async fn scheduled_tool(
    task: &str,
    selected: &[&std::path::Path],
    permission: Option<&str>,
    tool: &str,
    input: Value,
    manual: bool,
) -> (bool, String) {
    use worldbase_protocol::event::EventKind;
    let ctx = setup(vec![
        assistant_with_tool(tool, input),
        assistant_with_tool(
            "finish_task",
            json!({"status":"completed", "task_summary":"done"}),
        ),
        assistant_text("done"),
    ]);
    let hub = &ctx.hub;
    if let Some(policy) = permission {
        hub.store
            .set_setting("permissions", &json!({(tool):policy}))
            .unwrap();
    }
    let mut entry = hub.scheduler.create("report", "0 18 * * *", task).unwrap();
    entry.read_only_workspace_roots = selected.iter().map(|p| p.display().to_string()).collect();
    if manual {
        entry.tool_policy = worldbase_protocol::types::ScheduleToolPolicy::AutoApprove;
    }
    let mut events = hub.event_tx.subscribe();
    if manual {
        worldbase_core::agent::start_scheduled_task(hub.clone(), &entry)
            .await
            .unwrap();
    } else {
        let context = hub.scheduled_task_context(&entry);
        assert!(context.workspace_root.is_none() && context.additional_workspace_roots.is_empty());
        // The scheduler returns an error for blocked outcomes. In that case
        // we still want the tool receipt and the report.
        let _ = tokio::time::timeout(
            Duration::from_secs(20),
            run_scheduled_task_with_context(
                hub.clone(),
                &entry.id,
                &entry.name,
                task,
                None,
                None,
                context,
            ),
        )
        .await
        .expect("scheduled operation waited for a user");
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut result = None;
        loop {
            match events.recv().await.unwrap().kind {
                EventKind::ToolResult {
                    name,
                    content,
                    is_error,
                    ..
                } if name == tool => {
                    result = Some((is_error, content));
                }
                EventKind::HostRequest {
                    request_id,
                    request_kind,
                    payload,
                } => {
                    hub.host_respond(&request_id, json!({}));
                    if request_kind == "scheduler.report" {
                        assert_eq!(
                            payload["trigger"],
                            if manual { "manual" } else { "schedule" }
                        );
                        return result.expect("missing tool receipt");
                    }
                }
                EventKind::PermissionRequest { .. } => panic!("unattended task prompted"),
                _ => {}
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn scheduled_read_only_folders_never_become_write_grants() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let one = base.join("one");
    let two = base.join("two");
    std::fs::create_dir(&one).unwrap();
    std::fs::create_dir(&two).unwrap();
    let file = two.join("readme.txt");
    std::fs::write(&file, "allowed-data").unwrap();
    std::fs::write(two.join(".env"), "private").unwrap();
    std::fs::write(base.join("sibling"), "unrelated").unwrap();
    let saved = [one.as_path(), two.as_path()];
    let read = json!({"file_path":file});
    let (failed, output) =
        scheduled_tool("read", &saved, None, "local_read_file", read.clone(), false).await;
    assert!(!failed && output.contains("allowed-data"), "{output}");
    let (failed, output) =
        scheduled_tool("list", &saved, None, "list_dir", json!({"path":two}), true).await;
    assert!(!failed && output.contains("readme.txt"), "{output}");
    for (tool, args) in [
        (
            "local_write_file",
            json!({"file_path":file,"content":"bad"}),
        ),
        (
            "run_shell_command",
            json!({"cwd":two,"command":"echo bad > readme.txt"}),
        ),
        ("local_read_file", json!({"file_path":base.join("sibling")})),
        ("local_read_file", json!({"file_path":two.join(".env")})),
        ("read_file", json!({"path":one.join("../sibling")})),
    ] {
        let (failed, output) = scheduled_tool("report", &saved, None, tool, args, true).await;
        assert!(failed, "{tool}: {output}");
    }
    #[cfg(unix)]
    {
        let link = two.join("link");
        std::os::unix::fs::symlink(base.join("sibling"), &link).unwrap();
        let (failed, output) = scheduled_tool(
            "read",
            &saved,
            None,
            "local_read_file",
            json!({"file_path":link}),
            true,
        )
        .await;
        assert!(failed && !output.contains("unrelated"), "{output}");
    }
    for rule in ["ask", "deny"] {
        let (failed, output) = scheduled_tool(
            "read",
            &saved,
            Some(rule),
            "local_read_file",
            read.clone(),
            true,
        )
        .await;
        assert!(failed && output.contains("权限被拒绝"), "{output}");
    }
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "allowed-data");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn scheduled_read_only_git_report_across_workspaces() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap().join("report-token");
    std::fs::create_dir(&root).unwrap();
    for args in [
        vec!["init", "-q", "--template="],
        vec!["commit", "--allow-empty", "-qm", "weekly-check"],
    ] {
        let status = std::process::Command::new("/usr/bin/git")
            .current_dir(&root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args([
                "-c",
                "user.name=reporter",
                "-c",
                "user.email=test@example.invalid",
            ])
            .args(args)
            .status()
            .unwrap();
        assert!(status.success());
    }
    let task = format!("读取仓库`{}`的提交记录，生成日报", root.display());
    let args = json!({"cwd":root, "command":r#"git log --since="yesterday 18:00" --author=reporter --pretty=format:"%h|%an|%ad|%s" --numstat --all"#});
    let plain = format!("工作周报，仓库路径：{}，查询 git log", root.display());
    let inline = format!(
        r#"用 git log生成日报，示例 `cd "{}" && git log`"#,
        root.display()
    );
    for (prompt, manual) in [(&task, false), (&plain, true), (&inline, false)] {
        let (failed, output) =
            scheduled_tool(prompt, &[], None, "run_shell_command", args.clone(), manual).await;
        assert!(
            !failed && output.contains("weekly-check") && output.contains("readOnlySandbox"),
            "{output}"
        );
    }
    let (failed, output) = scheduled_tool(
        &task,
        &[],
        Some("deny"),
        "run_shell_command",
        json!({"cwd":root, "command":"ls"}),
        false,
    )
    .await;
    assert!(failed && output.contains("权限被拒绝"), "{output}");
    let offline = root.join("not-mounted");
    for (prompt, folders) in [
        ("git log", vec![]),
        (&task, vec![offline.as_path()]),
        (&task, vec![dir.path()]),
    ] {
        let (failed, output) = scheduled_tool(
            prompt,
            &folders,
            None,
            "run_shell_command",
            args.clone(),
            false,
        )
        .await;
        assert!(failed && !output.contains("weekly-check"), "{output}");
    }
    for rule in ["ask", "deny"] {
        let (failed, output) = scheduled_tool(
            &task,
            &[],
            Some(rule),
            "run_shell_command",
            args.clone(),
            true,
        )
        .await;
        assert!(failed && output.contains("权限被拒绝"), "{output}");
    }
    for (tool, input) in [
        (
            "local_read_file",
            json!({"file_path":root.join(".git/HEAD")}),
        ),
        ("run_shell_command", json!({"cwd":root,"command":"ls"})),
        (
            "run_shell_command",
            json!({"cwd":root,"command":"git log --since=yesterday && echo bad > out"}),
        ),
    ] {
        let (failed, output) = scheduled_tool(&task, &[], None, tool, input, true).await;
        assert!(failed, "{output}");
    }
    assert!(!root.join("out").exists());
}

/// One provider turn per step so a later tool call can only rely on grants
/// acquired by an earlier, completed call in this particular scheduled run.
async fn scheduled_steps(
    task: &str,
    selected: &[&std::path::Path],
    workspace: Option<&std::path::Path>,
    auto: bool,
    steps: &[(&str, Value)],
) -> Vec<(bool, String)> {
    use worldbase_protocol::event::EventKind;
    let mut turns: Vec<_> = steps
        .iter()
        .enumerate()
        .map(|(index, (name, input))| LlmMessage {
            role: LlmRole::Assistant,
            content: vec![tool_call(&format!("step-{index}"), name, input.clone())],
        })
        .collect();
    turns.push(assistant_with_tool(
        "finish_task",
        json!({"status":"completed", "task_summary":"done"}),
    ));
    turns.push(assistant_text("done"));
    let ctx = setup(turns);
    let hub = &ctx.hub;
    let mut entry = hub.scheduler.create("report", "0 18 * * *", task).unwrap();
    entry.read_only_workspace_roots = selected.iter().map(|p| p.display().to_string()).collect();
    entry.workspace_root = workspace.map(|p| p.display().to_string());
    if auto {
        entry.tool_policy = worldbase_protocol::types::ScheduleToolPolicy::AutoApprove;
    }
    let mut events = hub.event_tx.subscribe();
    let run = run_scheduled_task_with_context(
        hub.clone(),
        &entry.id,
        &entry.name,
        task,
        None,
        None,
        hub.scheduled_task_context(&entry),
    );
    let collect = async {
        let mut results = Vec::new();
        loop {
            match events.recv().await.unwrap().kind {
                EventKind::ToolResult {
                    call_id,
                    content,
                    is_error,
                    ..
                } if call_id.starts_with("step-") => {
                    assert_eq!(call_id, format!("step-{}", results.len()));
                    results.push((is_error, content));
                }
                EventKind::HostRequest {
                    request_id,
                    request_kind,
                    payload,
                } => {
                    hub.host_respond(&request_id, json!({}));
                    if request_kind == "scheduler.report" {
                        assert_eq!(payload["trigger"], "schedule");
                        assert_eq!(results.len(), steps.len(), "{results:?} {payload}");
                        return results;
                    }
                }
                EventKind::PermissionRequest { .. } => panic!("unattended task prompted"),
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(30), async {
        let (outcome, results) = tokio::join!(run, collect);
        if results.iter().all(|(failed, _)| !failed) {
            outcome.expect("scheduled run failed with no failed tools");
        }
        results
    })
    .await
    .expect("unattended task waited for a user")
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn scheduled_read_only_git_daily_and_weekly_reports_bind_patches_to_verified_log_ids() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let repo = base.join("daily report-token");
    let other = base.join("weekly mirror");
    std::fs::create_dir(&repo).unwrap();
    let git = |args: &[&str], when: u64| {
        let result = std::process::Command::new("/usr/bin/git")
            .current_dir(&repo)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &base)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_DATE", format!("@{when} +0000"))
            .env("GIT_COMMITTER_DATE", format!("@{when} +0000"))
            .args([
                "-c",
                "user.name=reporter",
                "-c",
                "user.email=test@example.invalid",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_string()
    };
    let recent = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        - 120;
    git(&["init", "-q", "--template="], recent);
    std::fs::write(repo.join("archive.txt"), "historic-only\n").unwrap();
    git(&["add", "archive.txt"], recent);
    git(&["commit", "-qm", "expired"], recent - 30 * 86_400);
    let old = git(&["rev-parse", "HEAD"], recent);
    std::fs::write(repo.join("src.txt"), "fresh-patch\n").unwrap();
    git(&["add", "src.txt"], recent);
    // Even a full ID on its own line in a commit message cannot grant access.
    git(&["commit", "-qm", "daily-change", "-m", &old], recent);
    let head = git(&["rev-parse", "HEAD"], recent);
    let short = &head[..8];
    let day = git(
        &["show", "-s", "--format=%ad", "--date=format:%m-%d", "HEAD"],
        recent,
    );
    // Both repositories contain the exact same commits. A failed cross-repo
    // check must be caused by authorization, not a missing Git object.
    git(
        &[
            "clone",
            "-q",
            "--no-hardlinks",
            "--template=",
            ".",
            other.to_str().unwrap(),
        ],
        recent,
    );
    std::fs::write(repo.join("src.txt"), "local-draft\n").unwrap();

    let task = format!(
        "从仓库`{}`和`{}`的提交生成日报与周报。用 git log 查询时间窗口，git status --short 检查状态，git show 核实每条提交的补丁和统计。",
        repo.display(), other.display()
    );
    let shell = "run_shell_command";
    let at = |cwd: &std::path::Path, command: &str| (shell, json!({"cwd":cwd, "command":command}));
    let daily = format!(
        r#"git -C "{}" log --since="yesterday 18:00" --until="now" --pretty=format:"%h|%an|%s|%b" --stat"#,
        repo.display()
    );
    let weekly = r#"git log --all --since="7 days ago" --author='reporter' --no-merges --pretty=format:'%h|%ad|%s' --date=format:'%m-%d'"#;
    let steps = [
        (shell, json!({"command":daily})),
        at(&repo, "git status --short"),
        at(&repo, &format!("git show {short}")),
        at(&repo, weekly),
        (
            shell,
            json!({"command":format!("git -C '{}' show {short} --stat", repo.display())}),
        ),
        at(&repo, &format!("git show {old}")),
        at(&other, &format!("git show {short}")),
    ];
    let results = scheduled_steps(&task, &[], None, false, &steps).await;
    for (index, expected) in [
        "|reporter|daily-change|",
        "M src.txt",
        "+fresh-patch",
        &format!("|{day}|daily-change"),
        "1 file changed",
    ]
    .iter()
    .enumerate()
    {
        let (failed, output) = &results[index];
        assert!(
            !failed && output.contains(*expected) && output.contains("readOnlySandbox"),
            "step {index}: {output}"
        );
    }
    assert!(results[0].1.contains(&old), "{}", results[0].1);
    for (failed, output) in &results[5..] {
        assert!(
            *failed && !output.contains("historic-only") && !output.contains("fresh-patch"),
            "{output}"
        );
    }
    assert_eq!(
        std::fs::read_to_string(repo.join("src.txt")).unwrap(),
        "local-draft\n"
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn scheduled_multi_folder_data_analysis_and_project_commands() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let input = base.join("data source");
    let work = base.join("report output");
    std::fs::create_dir(&input).unwrap();
    std::fs::create_dir(&work).unwrap();
    let csv = input.join("daily.csv");
    std::fs::write(&csv, "name,n\npear,6\norange,8\n").unwrap();
    std::fs::write(input.join(".env"), "secret-pear").unwrap();
    std::fs::write(
        work.join("check.py"),
        "from pathlib import Path\nPath('verified.txt').write_text('passed')\nprint('ok-project')",
    )
    .unwrap();
    let steps = [
        (
            "glob_workspace",
            json!({"dir_path":input,"pattern":"*.csv"}),
        ),
        (
            "grep_workspace",
            json!({"dir_path":input,"pattern":"pear","is_regexp":false}),
        ),
        ("read_workspace_file", json!({"file_path":csv})),
        (
            "run_shell_command",
            json!({"cwd":input, "command":"awk -F, 'NR>1 {print $1}' daily.csv | sort"}),
        ),
        (
            "run_shell_command",
            json!({"cwd":input, "command":r#"python3 -c "import csv; print('sum',sum(int(r['n']) for r in csv.DictReader(open('daily.csv'))))""#}),
        ),
        (
            "write_workspace_file",
            json!({"file_path":"report.md","content":"daily totals","create_only":true}),
        ),
        ("run_shell_command", json!({"command":"python3 check.py"})),
        (
            "write_workspace_file",
            json!({"file_path":csv,"content":"changed"}),
        ),
        (
            "run_shell_command",
            json!({"cwd":input,"command":r#"python3 -c "open('should-not-exist','w').write('x')""#}),
        ),
    ];
    let results = scheduled_steps(
        "核对数据，向工作文件夹写入报告并运行校验脚本。",
        &[&input],
        Some(&work),
        true,
        &steps,
    )
    .await;
    for (i, expected) in [
        "daily.csv",
        "pear",
        "orange",
        "orange",
        "sum 14",
        "verified",
        "ok-project",
    ]
    .iter()
    .enumerate()
    {
        let (failed, output) = &results[i];
        assert!(
            !failed && output.contains(expected) && !output.contains("secret-pear"),
            "step {i}: {output}"
        );
    }
    assert!(results[3].1.contains("readOnlySandbox") && results[4].1.contains("readOnlySandbox"));
    assert!(results[7].0, "{:?}", results[7]);
    assert!(
        results[8].0 || results[8].1.contains("\"status\":\"failed\""),
        "{:?}",
        results[8]
    );
    assert!(!input.join("should-not-exist").exists());
    assert!(std::fs::read_to_string(csv).unwrap().starts_with("name,n"));
    assert_eq!(
        std::fs::read_to_string(work.join("report.md")).unwrap(),
        "daily totals"
    );
    assert_eq!(
        std::fs::read_to_string(work.join("verified.txt")).unwrap(),
        "passed"
    );
}

#[tokio::test]
async fn scheduled_read_only_tool_catalog_includes_native_search_without_writes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("data.txt"), "invoice-ID-2368").unwrap();
    let steps = [
        ("list_workspace_files", json!({"dir_path":root})),
        (
            "grep_workspace",
            json!({"dir_path":root,"pattern":"invoice-ID"}),
        ),
        ("read_workspace_file", json!({"file_path":"data.txt"})),
        (
            "write_workspace_file",
            json!({"file_path":"blocked","content":"no"}),
        ),
    ];
    let results = scheduled_steps("检索文件夹中的发票", &[&root], None, false, &steps).await;
    for (i, expected) in ["data.txt", "invoice-ID-2368", "invoice-ID-2368"]
        .iter()
        .enumerate()
    {
        assert!(
            !results[i].0 && results[i].1.contains(expected),
            "{:?}",
            results[i]
        );
    }
    assert!(results[3].0);
    assert!(!root.join("blocked").exists());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn scheduled_unbound_calculation_uses_private_per_run_scratch() {
    let steps = [
        (
            "run_shell_command",
            json!({"command":"python3 -c \"print(17*23)\""}),
        ),
        (
            "write_workspace_file",
            json!({"file_path":"intermediate.txt", "content":"computed"}),
        ),
        (
            "read_workspace_file",
            json!({"file_path":"intermediate.txt"}),
        ),
    ];
    let results = scheduled_steps("calculate", &[], None, true, &steps).await;
    assert!(!results[0].0 && results[0].1.contains("391"), "{results:?}");
    assert!(
        !results[1].0 && results[2].1.contains("computed"),
        "{results:?}"
    );
    let result: Value = serde_json::from_str(&results[0].1).unwrap();
    let root = std::path::Path::new(result["cwd"].as_str().unwrap());
    assert!(root
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("wb-schedule-"));
    assert!(!root.exists(), "private scratch survived completion");
}
