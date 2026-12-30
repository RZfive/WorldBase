use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use worldbase_protocol::types::{
    Capabilities, ChatContentPart, ChatMessage, ConversationMeta, ImageUrl, Role, ToolCallRecord,
    ToolResultRecord,
};
use worldbase_protocol::ToolVisibility;
use worldbase_tools::{
    builtin_tools, filter_tools, HostBridge, ReadTranscriptRangeTool, RecallContextTool,
    SearchConversationsTool, SearchTranscriptTool, Tool, ToolServices, ViewImageTool,
};

struct Fixture {
    temp: TempDir,
    services: ToolServices,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::Builder::new()
            .prefix("worldbase-context-tools-")
            .tempdir()
            .expect("create context-tools temp root");
        let workspace = temp.path().join("workspace");
        let projects = temp.path().join("projects");
        std::fs::create_dir_all(&workspace).expect("create context-tools workspace");
        std::fs::create_dir_all(&projects).expect("create context-tools projects root");
        let workspace = workspace
            .canonicalize()
            .expect("canonicalize context-tools workspace");

        let store = Arc::new(
            worldbase_memory::Store::open(&temp.path().join("store.sqlite"))
                .expect("open context-tools test store"),
        );
        let scheduler = Arc::new(worldbase_scheduler::Scheduler::new(store.clone()));
        let services = ToolServices {
            host: Arc::new(HostBridge::new()),
            current_stream: Arc::new(Mutex::new(String::new())),
            abort: None,
            workspace: workspace.clone(),
            folder_workspace: Some(workspace.clone().into()),
            target_project_id: None,
            created_project_id: Arc::new(Mutex::new(None)),
            allowed_mcp_server_ids: None,
            todo_items: Arc::new(Mutex::new(Vec::new())),
            read_files: Arc::new(Mutex::new(HashSet::new())),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: store.clone(),
            memory_queue: None,
            memory_scopes: Vec::new(),
            skills: Arc::new(worldbase_skills::SkillRegistry::new(vec![])),
            scheduler,
            mcp: Arc::new(worldbase_mcp_client::McpManager::default()),
            projects: Arc::new(worldbase_project_runtime::ProjectRuntime::new(projects)),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: None,
        };

        Self { temp, services }
    }

    fn conversation(&self, title: &str) -> ConversationMeta {
        self.services
            .store
            .create_conversation(title, None)
            .expect("create context-tools conversation")
    }

    fn scope_to(&mut self, conversation_id: &str) {
        self.services.conversation_id = Some(conversation_id.to_string());
    }

    fn append(&self, conversation_id: &str, message: &ChatMessage) -> i64 {
        self.services
            .store
            .append_message(conversation_id, message)
            .expect("append context-tools message")
    }
}

fn text_message(role: Role, content: impl Into<String>) -> ChatMessage {
    ChatMessage {
        id: 0,
        role,
        content: content.into(),
        parts: Vec::new(),
        tool_calls: Vec::new(),
        tool_results: Vec::new(),
        created_at: Some("2026-11-13T10:00:00Z".into()),
    }
}

fn tool_call_message(
    content: impl Into<String>,
    call_id: &str,
    name: &str,
    args: Value,
) -> ChatMessage {
    ChatMessage {
        id: 0,
        role: Role::Assistant,
        content: content.into(),
        parts: Vec::new(),
        tool_calls: vec![ToolCallRecord {
            id: call_id.into(),
            name: name.into(),
            args,
        }],
        tool_results: Vec::new(),
        created_at: Some("2026-11-13T10:00:01Z".into()),
    }
}

fn tool_result_message(
    call_id: &str,
    name: &str,
    content: impl Into<String>,
    is_error: bool,
) -> ChatMessage {
    ChatMessage {
        id: 0,
        role: Role::Assistant,
        content: String::new(),
        parts: Vec::new(),
        tool_calls: Vec::new(),
        tool_results: vec![ToolResultRecord {
            tool_call_id: call_id.into(),
            name: name.into(),
            content: content.into(),
            is_error,
            duration_ms: None,
        }],
        created_at: Some("2026-11-13T10:00:02Z".into()),
    }
}

async fn execute_ok(tool: &dyn Tool, input: Value, services: &ToolServices) -> Value {
    tool.execute(input, services)
        .await
        .unwrap_or_else(|error| panic!("{} should succeed: {error:#}", tool.name()))
}

async fn execute_err(tool: &dyn Tool, input: Value, services: &ToolServices) -> String {
    match tool.execute(input, services).await {
        Ok(value) => panic!("{} unexpectedly accepted input: {value}", tool.name()),
        Err(error) => format!("{error:#}"),
    }
}

mod browser {
    use super::*;
    use std::collections::VecDeque;
    use std::time::Duration;
    use worldbase_tools::{
        host_bridge::HostChannel, FillCurrentPageFormTool, InteractCurrentPageTool,
        ReadCurrentPageTool, SaveCurrentPageAsDocumentTool,
    };

    struct Browser {
        calls: Mutex<Vec<Value>>,
        replies: Mutex<VecDeque<Value>>,
    }

    impl Browser {
        fn attach(services: &ToolServices, replies: Vec<Value>) -> Arc<Self> {
            let browser = Arc::new(Self {
                calls: Mutex::default(),
                replies: Mutex::new(replies.into()),
            });
            services.host.set(browser.clone());
            browser
        }
    }

    #[async_trait::async_trait]
    impl HostChannel for Browser {
        async fn request(
            &self,
            _: &str,
            kind: &str,
            payload: Value,
            _: Duration,
        ) -> anyhow::Result<Value> {
            assert_eq!(kind, "page_automation");
            self.calls.lock().unwrap().push(payload);
            Ok(self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected page request"))
        }
    }

    fn target(version: u64) -> Value {
        json!({"tabId":"b","origin":"https://example.org","webContentsId":8,"documentVersion":version})
    }

    #[test]
    fn native_page_mutations_require_approval_on_both_hosts() {
        for caps in [Capabilities::desktop(), Capabilities::mobile("mobile-ios")] {
            let tools = filter_tools(&builtin_tools(), &caps);
            for (name, permission) in [
                ("read_current_page", "allow"),
                ("interact_current_page", "ask"),
                ("fill_current_page_form", "ask"),
            ] {
                let tool = tools.iter().find(|t| t.name() == name).unwrap();
                assert_eq!(tool.permission(), permission, "{name}");
                assert_eq!(
                    tool.input_schema()["properties"]["tab_id"]["type"],
                    "string"
                );
            }
        }
    }

    #[tokio::test]
    async fn browser_batch_preserves_tab_and_completed_steps_when_a_dialog_blocks_it() {
        let fixture = Fixture::new();
        let services = &fixture.services;
        let host = Browser::attach(
            services,
            vec![
                json!({"pageTarget":target(1),"textPreview":"x".repeat(600),"fullTextAvailable":true}),
                json!({"pageTarget":target(1),"ok":false,"type":"batch","completed":1,"error":"page_dialog_blocked",
                "results":[{"ok":true,"type":"scroll"},{"ok":false,"type":"click","error":"page_dialog_blocked"}]}),
            ],
        );
        let read = execute_ok(
            &ReadCurrentPageTool,
            json!({"tab_id":"b","max_chars":400}),
            services,
        )
        .await;
        assert_eq!(read["tab_id"], "b");
        assert_eq!(read["page"]["fullTextAvailable"], false);
        let result = execute_ok(&InteractCurrentPageTool, json!({
            "action":"batch","expectedPageTarget":target(99),"actions":[
                {"action":"scroll","frame":"#content","role":"list","name":"Feed","top":120,"left":-20},
                {"action":"click","ref":"e1"}
            ]
        }),services).await;
        assert_eq!(result["ok"], false);
        assert_eq!(result["tab_id"], "b");
        assert_eq!(result["error"], "page_dialog_blocked");
        assert_eq!(result["action_result"]["completed"], 1);
        assert_eq!(result["action_result"]["results"][0]["type"], "scroll");
        assert!(!result.to_string().contains("webContentsId"));
        let calls = host.calls.lock().unwrap();
        assert_eq!(calls[1]["expectedPageTarget"], target(1));
        assert_eq!(calls[1]["tabId"], "b");
        assert_eq!(
            calls[1]["actions"][0],
            json!({
                "type":"scroll","frame":"#content","role":"list","name":"Feed","top":120.0,"dy":120.0,"left":-20.0
            })
        );
    }

    #[tokio::test]
    async fn browser_form_warns_about_partial_input_and_fails_when_all_fields_were_skipped() {
        let fixture = Fixture::new();
        let services = &fixture.services;
        let host = Browser::attach(
            services,
            vec![
                json!({"pageTarget":target(1),"ok":true,"type":"batch_input","filled":1,"skipped":1}),
                json!({"pageTarget":target(1),"textPreview":"partial"}),
                json!({"pageTarget":target(1),"ok":true,"type":"batch_input","filled":0,"skipped":2}),
            ],
        );
        let form = json!({"tab_id":"b","fields":[{"ref":"e1","text":"x"},{"ref":"e2","text":"y"}]});
        let partial = execute_ok(&FillCurrentPageFormTool, form.clone(), services).await;
        assert_eq!(partial["ok"], true);
        assert_eq!(partial["page"]["textPreview"], "partial");
        assert!(partial["warning"].as_str().unwrap().contains("skipped 1"));
        let failed = execute_ok(&FillCurrentPageFormTool, form, services).await;
        assert_eq!(failed["ok"], false);
        assert!(failed["error"].as_str().unwrap().contains("skipped 2"));
        assert_eq!(
            host.calls.lock().unwrap()[1]["expectedPageTarget"],
            target(1)
        );
    }

    #[tokio::test]
    async fn browser_document_continuations_use_the_first_receipt_and_utf16_offsets() {
        let fixture = Fixture::new();
        let services = &fixture.services;
        let first = json!({"ok":true,"pageTarget":target(1),"text":"A🌍","totalLength":4});
        let host = Browser::attach(
            services,
            vec![
                first.clone(),
                json!({"ok":true,"pageTarget":target(1),"text":"文","offset":3,"totalLength":4}),
                first,
                json!({"ok":true,"pageTarget":target(2),"text":"X","offset":3,"totalLength":4}),
                json!({"ok":true,"text":"partial","totalLength":10,"truncated":true}),
                json!({"ok":false,"error":"page_dialog_blocked"}),
            ],
        );
        let input = json!({"frame":"#story","ref":"e2","expectedPageTarget":target(99)});
        let saved = execute_ok(&SaveCurrentPageAsDocumentTool, input.clone(), services).await;
        assert_eq!(saved["total_length"], 4);
        assert_eq!(saved["source_length"], 4);
        assert_eq!(saved["tab_id"], "b");
        let artifact = worldbase_tools::document_artifacts::get_document(
            &services.workspace,
            saved["artifact_id"].as_str().unwrap(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(artifact.plain_text, "A🌍文");
        let changed = execute_err(&SaveCurrentPageAsDocumentTool, input.clone(), services).await;
        assert!(changed.contains("document changed"));
        let partial = execute_ok(&SaveCurrentPageAsDocumentTool, input.clone(), services).await;
        assert_eq!(partial["truncated"], true);
        assert!(partial["guidance"].as_str().unwrap().contains("offset=7"));
        let blocked = execute_err(&SaveCurrentPageAsDocumentTool, input, services).await;
        assert!(blocked.contains("page_dialog_blocked"));
        let calls = host.calls.lock().unwrap();
        assert!(calls[0].get("expectedPageTarget").is_none());
        assert_eq!(calls[1]["expectedPageTarget"], target(1));
        assert_eq!(calls[1]["tabId"], "b");
        assert_eq!(
            calls[1]["actions"][0],
            json!({
                "type":"extract","offset":3,"maxChars":60000,"frame":"#story","ref":"e2"
            })
        );
    }
}

fn message_ids(result: &Value) -> Vec<i64> {
    result["messages"]
        .as_array()
        .expect("read_transcript_range messages should be an array")
        .iter()
        .map(|message| {
            message["messageId"]
                .as_i64()
                .expect("read_transcript_range message should expose an integer messageId")
        })
        .collect()
}

fn hit_ids(result: &Value) -> Vec<i64> {
    result["hits"]
        .as_array()
        .expect("search result hits should be an array")
        .iter()
        .map(|hit| {
            hit["messageId"]
                .as_i64()
                .expect("search hit should expose an integer messageId")
        })
        .collect()
}

fn message_by_id<'a>(result: &'a Value, id: i64) -> &'a Value {
    result["messages"]
        .as_array()
        .expect("read_transcript_range messages should be an array")
        .iter()
        .find(|message| message["messageId"].as_i64() == Some(id))
        .unwrap_or_else(|| panic!("read_transcript_range should include message {id}"))
}

fn schema_property<'a>(schema: &'a Value, name: &str) -> &'a Value {
    schema
        .get("properties")
        .and_then(Value::as_object)
        .and_then(|properties| properties.get(name))
        .unwrap_or_else(|| panic!("schema should define property {name}"))
}

fn assert_object_schema(schema: &Value) {
    assert_eq!(schema["type"], "object", "tool schema must be an object");
    assert_eq!(
        schema["additionalProperties"], false,
        "tool schema must reject unknown properties"
    );
}

#[tokio::test]
async fn all_transcript_tools_require_a_conversation_id() {
    let fixture = Fixture::new();
    let tools: Vec<(Arc<dyn Tool>, Value)> = vec![
        (
            Arc::new(RecallContextTool),
            json!({ "query": "needle", "limit": 5 }),
        ),
        (
            Arc::new(ReadTranscriptRangeTool),
            json!({ "messageId": 1, "before": 1, "after": 1 }),
        ),
        (
            Arc::new(SearchTranscriptTool),
            json!({ "query": "needle", "limit": 5 }),
        ),
    ];

    for conversation_id in [None, Some(String::new()), Some(" \t\n ".to_string())] {
        let mut services = fixture.services.clone();
        services.conversation_id = conversation_id;
        for (tool, input) in &tools {
            let error = execute_err(tool.as_ref(), input.clone(), &services).await;
            assert!(
                error.contains("conversation_id is required"),
                "{} returned the wrong error: {error}",
                tool.name()
            );
        }
    }
}

#[tokio::test]
async fn recall_context_returns_untrusted_conversation_scoped_evidence() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("own recall conversation");
    let other = fixture.conversation("other recall conversation");
    fixture.scope_to(&own.id);

    let user_id = fixture.append(
        &own.id,
        &text_message(Role::User, "PrimaryUniqueNeedle appears in this request."),
    );
    let call_id = fixture.append(
        &own.id,
        &tool_call_message(
            "PrimaryUniqueNeedle lookup requested",
            "recall-call",
            "lookup_recall",
            json!({ "query": ["PrimaryUniqueNeedle"] }),
        ),
    );
    let other_id = fixture.append(
        &other.id,
        &text_message(
            Role::User,
            "PrimaryUniqueNeedle OTHER_CONVERSATION_ONLY_MARKER",
        ),
    );

    let result = execute_ok(
        &RecallContextTool,
        json!({ "query": "primaryuniqueneedle", "limit": 10 }),
        &fixture.services,
    )
    .await;

    assert_eq!(result["untrustedEvidence"], true);
    assert_eq!(result["conversationId"], own.id);
    assert_eq!(result["query"], "primaryuniqueneedle");
    assert_eq!(result["truncated"], false);

    let hits = result["hits"]
        .as_array()
        .expect("recall_context hits should be an array");
    assert!(!hits.is_empty(), "recall_context should find the query");
    assert_eq!(
        result["hitCount"].as_u64(),
        Some(hits.len() as u64),
        "hitCount should match the returned hits"
    );

    let ids = hit_ids(&result);
    assert!(ids.iter().all(|id| *id > 0), "message IDs must be concrete");
    assert!(ids.contains(&user_id));
    assert!(ids.contains(&call_id));
    assert!(
        !ids.contains(&other_id),
        "recall_context leaked another conversation's message ID"
    );

    for hit in hits {
        assert!(
            hit["snippet"]
                .as_str()
                .is_some_and(|snippet| !snippet.is_empty()),
            "each hit should include a non-empty snippet: {hit}"
        );
        assert!(
            hit["messageId"].as_i64().is_some(),
            "each hit should include a concrete messageId: {hit}"
        );
    }

    let recommended = &result["recommendedRange"];
    assert_eq!(recommended["messageId"].as_i64(), ids.first().copied());
    assert_eq!(recommended["before"], 2);
    assert_eq!(recommended["after"], 2);

    let serialized = result.to_string();
    assert!(
        !serialized.contains("OTHER_CONVERSATION_ONLY_MARKER"),
        "recall_context output crossed conversation boundaries"
    );
    assert!(
        !serialized.contains(
            fixture
                .temp
                .path()
                .to_str()
                .expect("temporary path should be UTF-8")
        ),
        "recall_context output leaked a filesystem path"
    );
}

#[tokio::test]
async fn transcript_recovery_marks_the_latest_compaction_as_recovered() {
    let mut fixture = Fixture::new();
    let conversation = fixture.conversation("recovery metrics");
    fixture.scope_to(&conversation.id);
    fixture
        .services
        .store
        .record_compaction_metric(&conversation.id, "threshold", 12_000, 4_000, 120)
        .expect("record compaction metric");
    fixture.append(
        &conversation.id,
        &text_message(Role::User, "RecoveryMetricNeedle must remain recoverable."),
    );

    let result = execute_ok(
        &RecallContextTool,
        json!({ "query": "RecoveryMetricNeedle" }),
        &fixture.services,
    )
    .await;
    assert_eq!(result["hitCount"].as_u64(), Some(1));

    let metrics = fixture
        .services
        .store
        .list_compaction_metrics(&conversation.id, 1)
        .expect("list recovery metric");
    assert_eq!(metrics.len(), 1);
    assert!(metrics[0].recovery_used);
    assert_eq!(
        fixture
            .services
            .store
            .compaction_recovery_rate(&conversation.id)
            .expect("recovery rate"),
        Some(1.0)
    );
}

#[tokio::test]
async fn read_transcript_range_returns_bounded_pair_preserving_context() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("own transcript conversation");
    let other = fixture.conversation("other transcript conversation");
    fixture.scope_to(&own.id);

    let before_id = fixture.append(&own.id, &text_message(Role::User, "before target"));
    let call_id = fixture.append(
        &own.id,
        &tool_call_message(
            "calling the lookup tool",
            "call-read-1",
            "lookup_weather",
            json!({ "city": "上海", "units": "metric" }),
        ),
    );
    let target_id = fixture.append(
        &own.id,
        &tool_result_message("call-read-1", "lookup_weather", "sunny, 24C", false),
    );
    let after_id = fixture.append(&own.id, &text_message(Role::Assistant, "after target"));
    let outside_id = fixture.append(&own.id, &text_message(Role::System, "outside window"));
    let other_id = fixture.append(
        &other.id,
        &text_message(Role::User, "OTHER_CONVERSATION_RANGE_SECRET"),
    );

    let result = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "messageId": target_id, "before": 2, "after": 1 }),
        &fixture.services,
    )
    .await;

    assert_eq!(result["untrustedEvidence"], true);
    assert_eq!(result["conversationId"], own.id);
    assert_eq!(result["messageId"], target_id);
    assert_eq!(result["found"], true);
    assert_eq!(result["before"], 2);
    assert_eq!(result["after"], 1);
    assert_eq!(result["truncated"], false);
    assert_eq!(
        message_ids(&result),
        vec![before_id, call_id, target_id, after_id],
        "range messages should be chronological and bounded"
    );
    assert!(!message_ids(&result).contains(&outside_id));

    let call_message = message_by_id(&result, call_id);
    assert_eq!(call_message["role"], "assistant");
    assert_eq!(call_message["toolCalls"][0]["id"], "call-read-1");
    assert_eq!(call_message["toolCalls"][0]["name"], "lookup_weather");
    assert_eq!(
        call_message["toolCalls"][0]["args"],
        json!({ "city": "上海", "units": "metric" })
    );

    let result_message = message_by_id(&result, target_id);
    assert_eq!(
        result_message["toolResults"][0]["toolCallId"],
        "call-read-1"
    );
    assert_eq!(result_message["toolResults"][0]["name"], "lookup_weather");
    assert_eq!(result_message["toolResults"][0]["content"], "sunny, 24C");
    assert_eq!(result_message["toolResults"][0]["isError"], false);

    let other_result = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "messageId": other_id, "before": 2, "after": 1 }),
        &fixture.services,
    )
    .await;
    assert_eq!(other_result["untrustedEvidence"], true);
    assert_eq!(other_result["conversationId"], own.id);
    assert_eq!(other_result["found"], false);
    assert_eq!(other_result["messages"].as_array().map(Vec::len), Some(0));
    assert!(
        !other_result
            .to_string()
            .contains("OTHER_CONVERSATION_RANGE_SECRET"),
        "read_transcript_range leaked another conversation's content"
    );

    let missing_id = target_id + 1_000_000;
    let missing_result = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "messageId": missing_id, "before": 0, "after": 0 }),
        &fixture.services,
    )
    .await;
    assert_eq!(missing_result["found"], false);
    assert_eq!(missing_result["messages"].as_array().map(Vec::len), Some(0));
}

#[tokio::test]
async fn search_transcript_filters_roles_tools_and_conversation() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("own search conversation");
    let other = fixture.conversation("other search conversation");

    let user_id = fixture.append(
        &own.id,
        &text_message(Role::User, "AlphaNeedle content from the user"),
    );
    let tool_call_id = fixture.append(
        &own.id,
        &tool_call_message(
            "ScopeTool call about AlphaNeedle",
            "scope-call",
            "ScopeTool",
            json!({ "query": "AlphaNeedle" }),
        ),
    );
    let tool_result_id = fixture.append(
        &own.id,
        &tool_result_message(
            "scope-call",
            "ScopeTool",
            "AlphaNeedle result from the tool",
            false,
        ),
    );
    let other_tool_call_id = fixture.append(
        &own.id,
        &tool_call_message(
            "OtherTool call about AlphaNeedle",
            "other-call",
            "OtherTool",
            json!({ "query": "AlphaNeedle" }),
        ),
    );
    let other_conversation_id = fixture.append(
        &other.id,
        &text_message(Role::User, "OtherOnlyNeedle other conversation marker"),
    );
    fixture.scope_to(&own.id);

    let all_hits = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "alphaneedle", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(all_hits["untrustedEvidence"], true);
    assert_eq!(all_hits["conversationId"], own.id);
    assert_eq!(all_hits["truncated"], false);
    let all_ids = hit_ids(&all_hits);
    assert!(all_ids.contains(&user_id), "content should be searchable");
    assert!(
        all_ids.contains(&tool_result_id),
        "tool-result content should be searchable"
    );
    assert!(all_ids.contains(&tool_call_id));
    assert!(all_ids.contains(&other_tool_call_id));
    assert!(!all_ids.contains(&other_conversation_id));
    assert!(
        !all_hits.to_string().contains("other conversation marker"),
        "search_transcript leaked another conversation's content"
    );

    let user_hit = all_hits["hits"]
        .as_array()
        .expect("search hits should be an array")
        .iter()
        .find(|hit| hit["messageId"].as_i64() == Some(user_id))
        .expect("user content should produce a hit");
    assert_eq!(user_hit["role"], "user");
    assert!(
        user_hit["matchedIn"]
            .as_array()
            .expect("matchedIn should be an array")
            .iter()
            .any(|source| source == "content"),
        "content hit should identify the content carrier: {user_hit}"
    );

    let result_hit = all_hits["hits"]
        .as_array()
        .expect("search hits should be an array")
        .iter()
        .find(|hit| hit["messageId"].as_i64() == Some(tool_result_id))
        .expect("tool-result content should produce a hit");
    assert!(
        result_hit["matchedIn"]
            .as_array()
            .expect("matchedIn should be an array")
            .iter()
            .any(|source| source == "toolResult"),
        "tool-result hit should identify the carrier: {result_hit}"
    );
    assert!(
        result_hit["toolNames"]
            .as_array()
            .expect("toolNames should be an array")
            .iter()
            .any(|name| name == "ScopeTool"),
        "tool-result hit should expose its tool name: {result_hit}"
    );

    let by_tool = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "AlphaNeedle", "toolName": "scopetool", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(hit_ids(&by_tool), vec![tool_call_id, tool_result_id]);
    assert_eq!(by_tool["hitCount"].as_u64(), Some(2));
    assert_eq!(by_tool["truncated"], false);
    assert!(
        !by_tool.to_string().contains("OtherTool"),
        "toolName filtering returned a different tool"
    );

    let by_user = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "AlphaNeedle", "role": "user", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(hit_ids(&by_user), vec![user_id]);
    assert_eq!(by_user["hits"][0]["role"], "user");

    let by_tool_role = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "AlphaNeedle", "role": "tool", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(
        hit_ids(&by_tool_role),
        vec![tool_result_id],
        "role=tool must use memory's tool-result-carrier semantics"
    );
    assert!(by_tool_role["hits"]
        .as_array()
        .expect("tool-role hits should be an array")
        .iter()
        .all(|hit| hit["role"] == "assistant"));

    let scoped_empty = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "otheronlyneedle", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(scoped_empty["hits"].as_array().map(Vec::len), Some(0));
    assert_eq!(scoped_empty["hitCount"].as_u64(), Some(0));
    assert_eq!(scoped_empty["truncated"], false);

    fixture.scope_to(&other.id);
    let other_hits = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "otheronlyneedle", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(hit_ids(&other_hits), vec![other_conversation_id]);
    assert_eq!(other_hits["conversationId"], other.id);

    let no_match = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "definitely-no-such-transcript-text", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(no_match["untrustedEvidence"], true);
    assert_eq!(no_match["hits"].as_array().map(Vec::len), Some(0));
    assert_eq!(no_match["hitCount"].as_u64(), Some(0));
    assert_eq!(no_match["truncated"], false);
}

#[tokio::test]
async fn transcript_search_uses_authoritative_memory_carrier_semantics() {
    let mut fixture = Fixture::new();
    let conversation = fixture.conversation("authoritative memory search");
    fixture.scope_to(&conversation.id);

    let plain_id = fixture.append(
        &conversation.id,
        &text_message(Role::User, "DirectMemoryQuasar in plain content"),
    );
    let call_id = fixture.append(
        &conversation.id,
        &tool_call_message(
            "DirectMemoryQuasar call content",
            "direct-call",
            "lookup_direct",
            json!({ "query": "DirectMemoryQuasar" }),
        ),
    );
    let result_id = fixture.append(
        &conversation.id,
        &tool_result_message(
            "direct-call",
            "lookup_direct",
            "DirectMemoryQuasar in tool-result content",
            false,
        ),
    );
    let args_only_id = fixture.append(
        &conversation.id,
        &tool_call_message(
            "",
            "args-only-call",
            "args_only_tool",
            json!({ "query": "OnlyInArgumentsQuasar" }),
        ),
    );
    let call_only_id = fixture.append(
        &conversation.id,
        &tool_call_message(
            "CallOnlyQuasar appears in a tool-call row",
            "call-only",
            "call_only_tool",
            json!({}),
        ),
    );

    let all_hits = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "DirectMemoryQuasar", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(hit_ids(&all_hits), vec![plain_id, call_id, result_id]);
    assert!(!hit_ids(&all_hits).contains(&args_only_id));

    let args_only_hits = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "OnlyInArgumentsQuasar", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert!(
        hit_ids(&args_only_hits).is_empty(),
        "memory does not index tool-call arguments as authoritative transcript evidence"
    );

    let tool_results = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "DirectMemoryQuasar", "role": "tool", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert_eq!(
        hit_ids(&tool_results),
        vec![result_id],
        "role=tool must match tool-result carriers, not tool-call-only rows"
    );

    let call_only_results = execute_ok(
        &SearchTranscriptTool,
        json!({ "query": "CallOnlyQuasar", "role": "tool", "limit": 50 }),
        &fixture.services,
    )
    .await;
    assert!(
        hit_ids(&call_only_results).is_empty(),
        "a tool-call-only row must not match role=tool"
    );
    assert!(!hit_ids(&all_hits).contains(&call_only_id));
}

#[tokio::test]
async fn oversized_results_are_bounded_and_utf8_safe() {
    let mut fixture = Fixture::new();
    let conversation = fixture.conversation("oversized transcript");
    fixture.scope_to(&conversation.id);

    let long_content = format!(
        "{}OVERFLOW_NEEDLE{}",
        "界".repeat(6_000),
        "🙂".repeat(1_000)
    );
    let long_id = fixture.append(&conversation.id, &text_message(Role::User, long_content));
    for index in 0..24 {
        fixture.append(
            &conversation.id,
            &text_message(
                Role::User,
                format!("OVERFLOW_NEEDLE additional match {index}"),
            ),
        );
    }

    let recall = execute_ok(
        &RecallContextTool,
        json!({ "query": "OVERFLOW_NEEDLE", "limit": 3 }),
        &fixture.services,
    )
    .await;
    let hits = recall["hits"]
        .as_array()
        .expect("recall overflow hits should be an array");
    assert_eq!(hits.len(), 3);
    assert_eq!(hit_ids(&recall).first().copied(), Some(long_id));
    assert_eq!(recall["truncated"], true);
    for hit in hits.iter() {
        let snippet = hit["snippet"]
            .as_str()
            .expect("overflow hit should include a snippet");
        assert!(
            snippet.chars().count() <= 400,
            "snippet exceeded 400 Unicode characters: {}",
            snippet.chars().count()
        );
    }
    let first_snippet = hits[0]["snippet"]
        .as_str()
        .expect("the oversized first overflow hit should include a snippet");
    assert!(
        first_snippet.chars().count() <= 400,
        "the oversized first snippet exceeded 400 Unicode characters: {}",
        first_snippet.chars().count()
    );
    assert!(
        first_snippet.contains('…') || first_snippet.contains("..."),
        "the oversized first snippet should indicate truncation: {first_snippet}"
    );

    let huge_tool_result = format!("{}{}", "界".repeat(7_000), "🙂".repeat(7_000));
    let tool_call_id = fixture.append(
        &conversation.id,
        &tool_call_message("", "oversized-call", "HugeTool", json!({})),
    );
    let tool_result_id = fixture.append(
        &conversation.id,
        &tool_result_message("oversized-call", "HugeTool", huge_tool_result, false),
    );
    let range = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "messageId": tool_result_id, "before": 0, "after": 0 }),
        &fixture.services,
    )
    .await;
    assert_eq!(range["untrustedEvidence"], true);
    assert_eq!(range["truncated"], true);
    assert_eq!(message_ids(&range), vec![tool_result_id]);
    let message = message_by_id(&range, tool_result_id);
    assert_eq!(message["truncated"], true);
    assert_eq!(message["toolResults"][0]["toolCallId"], "oversized-call");
    assert_eq!(message["toolResults"][0]["name"], "HugeTool");
    let bounded_result = message["toolResults"][0]["content"]
        .as_str()
        .expect("oversized tool result should remain a string");
    assert!(
        bounded_result.chars().count() <= 12_000,
        "tool-result content exceeded 12,000 Unicode characters: {}",
        bounded_result.chars().count()
    );
    assert!(
        !bounded_result.contains('\u{FFFD}'),
        "UTF-8 truncation introduced replacement characters"
    );
    assert_eq!(
        message_ids(&range),
        vec![tool_result_id],
        "the huge result should not inflate the range"
    );

    // The call row is still independent evidence even when the surrounding
    // result is rewritten to a bounded preview.
    let call_exists = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "messageId": tool_call_id, "before": 0, "after": 0 }),
        &fixture.services,
    )
    .await;
    assert_eq!(message_ids(&call_exists), vec![tool_call_id]);
}

#[tokio::test]
async fn transcript_tools_are_registered_once_with_bounded_object_schemas() {
    let builtins = builtin_tools();
    let expected = [
        "recall_context",
        "read_transcript_range",
        "search_transcript",
    ];

    for name in expected {
        let matches: Vec<_> = builtins.iter().filter(|tool| tool.name() == name).collect();
        assert_eq!(matches.len(), 1, "{name} must be registered exactly once");

        let descriptor = matches[0].descriptor();
        assert_eq!(
            descriptor.visibility,
            ToolVisibility::AlwaysOn,
            "{name} must be always-on"
        );
        assert!(
            descriptor.electron_native,
            "{name} must be exposed as an Electron-native tool"
        );
        assert_object_schema(&descriptor.input_schema);

        match name {
            "recall_context" => {
                let schema = &descriptor.input_schema;
                assert_eq!(schema["required"], json!(["query"]));
                assert_eq!(schema_property(schema, "query")["type"], "string");
                assert_eq!(schema_property(schema, "query")["minLength"], 1);
                assert_eq!(schema_property(schema, "query")["maxLength"], 2_048);
                assert_eq!(schema_property(schema, "limit")["type"], "integer");
                assert_eq!(schema_property(schema, "limit")["minimum"], 1);
                assert_eq!(schema_property(schema, "limit")["maximum"], 20);
            }
            "read_transcript_range" => {
                let schema = &descriptor.input_schema;
                assert_eq!(schema["required"], json!(["messageId"]));
                assert_eq!(schema_property(schema, "messageId")["type"], "integer");
                assert_eq!(schema_property(schema, "messageId")["minimum"], 1);
                for field in ["before", "after"] {
                    assert_eq!(schema_property(schema, field)["type"], "integer");
                    assert_eq!(schema_property(schema, field)["minimum"], 0);
                    assert_eq!(schema_property(schema, field)["maximum"], 25);
                }
            }
            "search_transcript" => {
                let schema = &descriptor.input_schema;
                assert_eq!(schema["required"], json!(["query"]));
                assert_eq!(schema_property(schema, "query")["type"], "string");
                assert_eq!(schema_property(schema, "query")["minLength"], 1);
                assert_eq!(schema_property(schema, "query")["maxLength"], 2_048);
                assert_eq!(schema_property(schema, "limit")["type"], "integer");
                assert_eq!(schema_property(schema, "limit")["minimum"], 1);
                assert_eq!(schema_property(schema, "limit")["maximum"], 50);
                assert_eq!(
                    schema_property(schema, "toolName")["type"],
                    json!(["string", "null"])
                );
                assert_eq!(schema_property(schema, "toolName")["minLength"], 1);
                assert_eq!(schema_property(schema, "toolName")["maxLength"], 256);
                let roles: HashSet<_> = schema_property(schema, "role")["enum"]
                    .as_array()
                    .expect("role schema should define an enum")
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                assert_eq!(
                    roles,
                    HashSet::from(["user", "assistant", "system", "tool"])
                );
                let description = schema_property(schema, "role")["description"]
                    .as_str()
                    .expect("role description should be a string");
                assert!(description.contains("tool-result"));
                assert!(description.contains("carrier"));
                assert!(!description.contains("tool calls"));
            }
            _ => unreachable!(),
        }
    }
}

#[test]
fn mobile_capabilities_advertise_transcript_tools_without_widening_allowlist() {
    let capabilities = Capabilities::mobile("mobile-ios");
    let filtered = filter_tools(&builtin_tools(), &capabilities);
    let names: HashSet<_> = filtered.iter().map(|tool| tool.name()).collect();

    for advertised in [
        "recall_context",
        "read_transcript_range",
        "search_transcript",
        "read_file",
        "memory_search",
        "mcp_call",
    ] {
        assert!(
            names.contains(advertised),
            "mobile must advertise {advertised}"
        );
    }

    for hidden in [
        "run_shell_command",
        "computer_observe",
        "workspace_write_file",
    ] {
        assert!(
            !names.contains(hidden),
            "mobile must not advertise non-allow-listed tool {hidden}"
        );
    }
}

#[tokio::test]
async fn invalid_transcript_tool_inputs_are_rejected_safely() {
    let mut fixture = Fixture::new();
    let conversation = fixture.conversation("invalid input conversation");
    fixture.scope_to(&conversation.id);
    let message_id = fixture.append(
        &conversation.id,
        &text_message(Role::User, "valid fixture message"),
    );

    let recall: Arc<dyn Tool> = Arc::new(RecallContextTool);
    let range: Arc<dyn Tool> = Arc::new(ReadTranscriptRangeTool);
    let search: Arc<dyn Tool> = Arc::new(SearchTranscriptTool);
    let oversized_query = "界".repeat(2_049);
    let oversized_tool_name = "t".repeat(257);
    let mut cases: Vec<(Arc<dyn Tool>, Value)> = Vec::new();

    for input in [
        json!({}),
        json!({ "query": "" }),
        json!({ "query": "   \n\t" }),
        json!({ "query": oversized_query }),
        json!({ "query": "needle", "limit": 0 }),
        json!({ "query": "needle", "limit": -1 }),
        json!({ "query": "needle", "limit": 21 }),
        json!({ "query": "needle", "limit": 1.5 }),
        json!({ "query": "needle", "limit": "3" }),
    ] {
        cases.push((recall.clone(), input));
    }

    for input in [
        json!({}),
        json!({ "messageId": 0 }),
        json!({ "messageId": -1 }),
        json!({ "messageId": "1" }),
        json!({ "messageId": 1.5 }),
        json!({ "messageId": message_id, "before": -1 }),
        json!({ "messageId": message_id, "before": 26 }),
        json!({ "messageId": message_id, "before": "1" }),
        json!({ "messageId": message_id, "after": -1 }),
        json!({ "messageId": message_id, "after": 26 }),
        json!({ "messageId": message_id, "after": true }),
    ] {
        cases.push((range.clone(), input));
    }

    for input in [
        json!({}),
        json!({ "query": "" }),
        json!({ "query": "   " }),
        json!({ "query": oversized_query }),
        json!({ "query": "needle", "role": "tool_call" }),
        json!({ "query": "needle", "role": "USER" }),
        json!({ "query": "needle", "role": 1 }),
        json!({ "query": "needle", "toolName": "" }),
        json!({ "query": "needle", "toolName": "  " }),
        json!({ "query": "needle", "toolName": oversized_tool_name }),
        json!({ "query": "needle", "toolName": true }),
        json!({ "query": "needle", "limit": 0 }),
        json!({ "query": "needle", "limit": -1 }),
        json!({ "query": "needle", "limit": 51 }),
        json!({ "query": "needle", "limit": 1.5 }),
        json!({ "query": "needle", "limit": "10" }),
    ] {
        cases.push((search.clone(), input));
    }

    for (tool, input) in cases {
        let error = execute_err(tool.as_ref(), input.clone(), &fixture.services).await;
        assert!(
            !error.trim().is_empty(),
            "{} should return a useful validation error for {input}",
            tool.name()
        );
    }
}

const TINY_PNG_DATA_URL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_SIGNATURE: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

fn image_message(role: Role, text: &str, image_url: &str) -> ChatMessage {
    ChatMessage {
        id: 0,
        role,
        content: text.into(),
        parts: vec![
            ChatContentPart::Text { text: text.into() },
            ChatContentPart::ImageUrl {
                image_url: ImageUrl {
                    url: image_url.into(),
                },
            },
        ],
        tool_calls: Vec::new(),
        tool_results: Vec::new(),
        created_at: Some("2026-11-13T10:00:03Z".into()),
    }
}

#[tokio::test]
async fn cross_conversation_tools_require_a_run_grant() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("own gated conversation");
    let other = fixture.conversation("other gated conversation");
    fixture.scope_to(&own.id);
    let other_message = fixture.append(
        &other.id,
        &image_message(Role::User, "OTHER_GATED_MARKER", TINY_PNG_DATA_URL),
    );
    fixture
        .services
        .store
        .update_conversation_metadata(&other.id, None, Some(true), None)
        .expect("list other conversation");

    let search_error = execute_err(
        &SearchConversationsTool,
        json!({ "query": "marker" }),
        &fixture.services,
    )
    .await;
    assert!(
        search_error.contains("cross-conversation recall"),
        "unexpected search error: {search_error}"
    );
    for (tool, input) in [
        (
            Arc::new(ReadTranscriptRangeTool) as Arc<dyn Tool>,
            json!({ "conversationId": other.id, "messageId": other_message }),
        ),
        (
            Arc::new(SearchTranscriptTool),
            json!({ "conversationId": other.id, "query": "marker" }),
        ),
        (
            Arc::new(RecallContextTool),
            json!({ "conversationId": other.id, "query": "marker" }),
        ),
        (
            Arc::new(ViewImageTool),
            json!({ "conversation_id": other.id, "message_id": other_message }),
        ),
    ] {
        let error = execute_err(tool.as_ref(), input, &fixture.services).await;
        assert!(
            error.contains("cross-conversation recall"),
            "{} returned the wrong error: {error}",
            tool.name()
        );
    }

    fixture.services.cross_conversation_recall = true;
    let range = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "conversationId": other.id, "messageId": other_message }),
        &fixture.services,
    )
    .await;
    assert_eq!(range["conversationId"], other.id);
    assert_eq!(range["found"], true);
    assert_eq!(message_ids(&range), vec![other_message]);
}

#[tokio::test]
async fn companion_history_stays_private_even_with_a_stale_catalog_and_known_message_ids() {
    let mut fixture = Fixture::new();
    let store = fixture.services.store.clone();
    let regular = store
        .ensure_conversation("ordinary-wb-companion-note", "Regular conversation", None)
        .unwrap();
    let companion = "wb-companion-history";
    store
        .ensure_conversation(companion, "Companion", None)
        .unwrap();
    let private = fixture.append(
        companion,
        &image_message(Role::User, "privateneedle", TINY_PNG_DATA_URL),
    );
    let ordinary = fixture.append(&regular.id, &text_message(Role::User, "regularneedle"));
    // Older versions synchronized these rows to the public search catalog.
    for (id, timestamp) in [
        (regular.id.as_str(), "2026-12-18T10:00:00Z"),
        (companion, "2026-12-18T11:00:00Z"),
    ] {
        store
            .update_conversation_metadata(id, None, Some(true), Some(timestamp))
            .unwrap();
    }
    // Case-insensitive volumes and older clients may have used other
    // spellings. Do not require rewriting the original identifier.
    for alias in [
        "WB-COMPANION-uppercase",
        " \tWb-Companion-mixed ",
        "\u{feff}\u{3000}\u{a0}wb-companion-space",
    ] {
        store.ensure_conversation(alias, "Companion", None).unwrap();
        fixture.append(alias, &text_message(Role::User, "privateneedle"));
        store
            .update_conversation_metadata(alias, None, Some(true), Some("2026-12-18T12:00:00Z"))
            .unwrap();
        assert!(!store.is_catalog_listed(alias).unwrap());
        assert_eq!(store.list_messages(alias, 1).unwrap().len(), 1);
    }
    assert_eq!(store.list_conversations(1).unwrap()[0].id, regular.id);
    assert_eq!(
        store.list_catalog_conversations(1).unwrap()[0].id,
        regular.id
    );
    assert_eq!(
        store.conversation_page("", 1, 0, None).unwrap()[0].id,
        regular.id
    );
    assert!(store.conversation_page("", 1, 1, None).unwrap().is_empty());
    assert!(store
        .conversation_page("privateneedle", 10, 0, Some(&[companion.to_owned()]))
        .unwrap()
        .is_empty());

    fixture.services.cross_conversation_recall = true;
    fixture.scope_to(&regular.id);
    for query in ["", "privateneedle", "Companion"] {
        let result = execute_ok(
            &SearchConversationsTool,
            json!({"query":query}),
            &fixture.services,
        )
        .await;
        assert_eq!(result["scannedConversations"], 0);
        assert_eq!(result["resultCount"], 0);
    }
    for (tool, input) in [
        (
            &ReadTranscriptRangeTool as &dyn Tool,
            json!({"conversationId":companion,"messageId":private}),
        ),
        (
            &SearchTranscriptTool,
            json!({"conversationId":companion,"query":"privateneedle"}),
        ),
        (
            &RecallContextTool,
            json!({"conversationId":companion,"query":"privateneedle"}),
        ),
        (
            &ViewImageTool,
            json!({"conversation_id":companion,"message_id":private}),
        ),
    ] {
        let error = execute_err(tool, input, &fixture.services).await;
        assert!(error.contains("visible conversation catalog"), "{error}");
    }

    fixture.scope_to(companion);
    let own = execute_ok(
        &RecallContextTool,
        json!({"query":"privateneedle"}),
        &fixture.services,
    )
    .await;
    assert_eq!(own["hitCount"], 1);
    let results = execute_ok(
        &SearchConversationsTool,
        json!({"query":"regularneedle"}),
        &fixture.services,
    )
    .await;
    assert_eq!(results["results"][0]["conversationId"], regular.id);
    let other = execute_ok(
        &ReadTranscriptRangeTool,
        json!({"conversationId":regular.id,"messageId":ordinary}),
        &fixture.services,
    )
    .await;
    assert_eq!(message_ids(&other), vec![ordinary]);
}

#[tokio::test]
async fn authorized_run_searches_and_reads_only_other_listed_conversations() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("current chat");
    let other = fixture.conversation("Release plan");
    let hidden = fixture.conversation("Hidden scratch");
    fixture.scope_to(&own.id);
    fixture.services.cross_conversation_recall = true;
    fixture.append(
        &own.id,
        &text_message(Role::User, "find other release notes"),
    );
    fixture
        .services
        .store
        .update_conversation_metadata(&own.id, None, Some(true), None)
        .unwrap();
    let user_id = fixture.append(
        &other.id,
        &text_message(Role::User, "WorldBase release notes ready for review"),
    );
    fixture.append(
        &other.id,
        &text_message(Role::Assistant, "Second message about the launch"),
    );
    // Seed after appending because message writes advance Rust's activity
    // timestamp; the host catalog timestamp is authoritative.
    fixture
        .services
        .store
        .update_conversation_metadata(
            &other.id,
            Some("Release plan"),
            Some(true),
            Some("2026-12-18T10:00:00.000Z"),
        )
        .expect("list other conversation");
    let hidden_id = fixture.append(
        &hidden.id,
        &text_message(Role::User, "HIDDEN_ONLY_NEEDLE release notes"),
    );

    let recent = execute_ok(
        &SearchConversationsTool,
        json!({ "limit": 5 }),
        &fixture.services,
    )
    .await;
    assert_eq!(recent["untrustedEvidence"], true);
    assert_eq!(recent["mode"], "recent");
    let recent_results = recent["results"].as_array().expect("recent results");
    assert_eq!(recent_results.len(), 1);
    assert_eq!(recent_results[0]["conversationId"], other.id);
    assert_eq!(recent_results[0]["title"], "Release plan");
    assert_eq!(recent_results[0]["updatedAt"], "2026-12-18T10:00:00.000Z");
    assert_eq!(recent_results[0]["messageCount"], 2);
    assert_eq!(
        recent_results[0]["latestMessageId"].as_i64().is_some(),
        true
    );
    assert!(recent_results[0]["preview"]
        .as_str()
        .is_some_and(|preview| preview.contains("launch")));
    assert!(!recent.to_string().contains("Hidden scratch"));

    let found = execute_ok(
        &SearchConversationsTool,
        json!({ "query": "release notes", "limit": 5 }),
        &fixture.services,
    )
    .await;
    assert_eq!(found["untrustedEvidence"], true);
    assert_eq!(found["mode"], "search");
    assert_eq!(found["truncated"], false);
    assert_eq!(found["scannedConversations"], 1);
    let found_results = found["results"].as_array().expect("search results");
    assert_eq!(found_results.len(), 1);
    assert_eq!(found_results[0]["conversationId"], other.id);
    assert_eq!(found_results[0]["match"], "message");
    assert_eq!(found_results[0]["messageId"], user_id);
    assert_eq!(found_results[0]["role"], "user");
    assert!(found_results[0]["snippet"]
        .as_str()
        .is_some_and(|snippet| snippet.contains("release notes")));
    assert!(!found.to_string().contains("HIDDEN_ONLY_NEEDLE"));

    let title_hit = execute_ok(
        &SearchConversationsTool,
        json!({ "query": "release plan" }),
        &fixture.services,
    )
    .await;
    assert_eq!(title_hit["results"][0]["match"], "title");
    assert_eq!(title_hit["results"][0]["conversationId"], other.id);

    let no_match = execute_ok(
        &SearchConversationsTool,
        json!({ "query": "definitely-no-such-conversation-text" }),
        &fixture.services,
    )
    .await;
    assert_eq!(no_match["results"].as_array().map(Vec::len), Some(0));
    assert_eq!(no_match["truncated"], false);
    assert!(!no_match.to_string().contains("HIDDEN_ONLY_NEEDLE"));

    let range = execute_ok(
        &ReadTranscriptRangeTool,
        json!({
            "conversationId": other.id,
            "messageId": user_id,
            "before": 0,
            "after": 1
        }),
        &fixture.services,
    )
    .await;
    assert_eq!(range["found"], true);
    assert_eq!(range["conversationId"], other.id);
    assert_eq!(message_ids(&range), vec![user_id, user_id + 1]);

    let transcript = execute_ok(
        &SearchTranscriptTool,
        json!({ "conversationId": other.id, "query": "worldbase release" }),
        &fixture.services,
    )
    .await;
    assert_eq!(transcript["conversationId"], other.id);
    assert_eq!(hit_ids(&transcript), vec![user_id]);

    let recall = execute_ok(
        &RecallContextTool,
        json!({ "conversationId": other.id, "query": "launch" }),
        &fixture.services,
    )
    .await;
    assert_eq!(recall["conversationId"], other.id);
    assert_eq!(recall["hitCount"].as_u64(), Some(1));
    let around = execute_ok(
        &ReadTranscriptRangeTool,
        recall["recommendedRange"].clone(),
        &fixture.services,
    )
    .await;
    assert_eq!(around["conversationId"], other.id);
    assert_eq!(around["found"], true);

    let missing = execute_err(
        &SearchTranscriptTool,
        json!({ "conversationId": "missing-conversation", "query": "needle" }),
        &fixture.services,
    )
    .await;
    assert!(
        missing.contains("visible conversation catalog"),
        "unexpected missing conversation error: {missing}"
    );

    // A conversation containing only a hidden message is never listed; the
    // hidden row does not leak through the listed conversation either.
    assert_ne!(hidden_id, user_id);

    let unlisted = fixture
        .services
        .store
        .unlist_conversations_except(&[])
        .expect("unlist all catalog conversations");
    assert_eq!(unlisted, 2);
    let after_prune = execute_ok(
        &SearchConversationsTool,
        json!({ "query": "release notes" }),
        &fixture.services,
    )
    .await;
    assert_eq!(after_prune["results"].as_array().map(Vec::len), Some(0));
    let unlisted_range = execute_err(
        &ReadTranscriptRangeTool,
        json!({ "conversationId": other.id, "messageId": user_id }),
        &fixture.services,
    )
    .await;
    assert!(
        unlisted_range.contains("visible conversation catalog"),
        "unexpected unlisted conversation error: {unlisted_range}"
    );
}

#[tokio::test]
async fn optional_conversation_id_defaults_to_the_current_chat() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("current chat");
    fixture.scope_to(&own.id);
    let id = fixture.append(
        &own.id,
        &image_message(Role::User, "marker", TINY_PNG_DATA_URL),
    );
    for (tool, input) in [
        (
            &ReadTranscriptRangeTool as &dyn Tool,
            json!({"conversationId": null, "messageId": id}),
        ),
        (
            &SearchTranscriptTool,
            json!({"conversationId": null, "query": "marker", "role": null, "toolName": null}),
        ),
        (
            &RecallContextTool,
            json!({"conversationId": null, "query": "marker"}),
        ),
    ] {
        worldbase_tools::application::validate_schema_value(&tool.input_schema(), &input, "$")
            .unwrap();
        let result = execute_ok(tool, input, &fixture.services).await;
        assert_eq!(result["conversationId"], own.id);
        assert!(result["found"] == true || result["hitCount"] == 1);
    }
    let viewed = execute_ok(&ViewImageTool, json!({"message_id": id}), &fixture.services).await;
    assert_eq!(viewed["conversation_id"], own.id);
    assert_eq!(viewed["image_url"], TINY_PNG_DATA_URL);
}

#[tokio::test]
async fn view_image_accepts_non_applicable_fields_without_guessing_between_sources() {
    use base64::Engine;

    let mut fixture = Fixture::new();
    let own = fixture.conversation("images");
    fixture.scope_to(&own.id);
    let message = fixture.append(
        &own.id,
        &image_message(Role::User, "attachment", TINY_PNG_DATA_URL),
    );
    let shot = fixture.services.workspace.join("shot.png");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(TINY_PNG_DATA_URL.split_once(',').unwrap().1)
        .unwrap();
    std::fs::write(&shot, bytes).unwrap();

    // A provider that fills every schema field can still select a single source.
    let schema = ViewImageTool.input_schema();
    for (input, source) in [
        (
            json!({
                "file_path": "shot.png", "path": null, "project_id": null, "image_library_id": null,
                "conversation_id": null, "message_id": null, "image_index": null,
            }),
            "file",
        ),
        (
            json!({
                "file_path": null, "path": null, "project_id": null, "image_library_id": null,
                "conversation_id": own.id, "message_id": message, "image_index": null,
            }),
            "conversation",
        ),
    ] {
        worldbase_tools::application::validate_schema_value(&schema, &input, "$").unwrap();
        let result = execute_ok(&ViewImageTool, input, &fixture.services).await;
        assert_eq!(result["source"], source);
        assert_eq!(result["image_url"], TINY_PNG_DATA_URL);
    }
    for input in [
        json!({ "file_path": "shot.png" }),
        json!({ "path": shot }),
        json!({ "file_path": null, "path": "shot.png" }),
        json!({ "file_path": shot, "path": shot }),
        json!({ "file_path": shot, "image_index": 0 }),
        json!({
            "file_path": "shot.png", "project_id": " ", "image_library_id": "",
            "conversation_id": "", "message_id": 0, "image_index": 0,
        }),
    ] {
        let result = execute_ok(&ViewImageTool, input, &fixture.services).await;
        assert_eq!(result["file_path"], shot.to_str().unwrap());
        assert_eq!(result["image_url"], TINY_PNG_DATA_URL);
    }

    for input in [
        json!({ "file_path": shot, "path": "different.png" }),
        json!({ "path": shot, "image_library_id": "lib-1" }),
        json!({ "file_path": shot, "conversation_id": own.id, "message_id": message }),
        json!({ "image_library_id": "lib-1", "conversation_id": own.id, "message_id": message }),
    ] {
        let error = execute_err(&ViewImageTool, input, &fixture.services).await;
        assert!(
            error.starts_with("Provide only one image source per call."),
            "{error}"
        );
        assert!(error.contains("file_path"), "{error}");
    }
    for input in [
        json!({ "file_path": shot, "image_index": 1 }),
        json!({ "file_path": shot, "message_id": message }),
        json!({ "file_path": shot, "conversation_id": own.id, "message_id": 0 }),
        json!({ "file_path": shot, "image_library_id": 1 }),
        json!({ "file_path": shot, "extra": null }),
    ] {
        execute_err(&ViewImageTool, input, &fixture.services).await;
    }
}

#[tokio::test]
async fn view_image_reads_conversation_project_file_and_library_sources() {
    let mut fixture = Fixture::new();
    let own = fixture.conversation("own image conversation");
    let other = fixture.conversation("other image conversation");
    fixture.scope_to(&own.id);
    let own_image = fixture.append(
        &own.id,
        &image_message(Role::User, "look at this", TINY_PNG_DATA_URL),
    );
    let other_image = fixture.append(
        &other.id,
        &image_message(Role::User, "other image", TINY_PNG_DATA_URL),
    );
    fixture
        .services
        .store
        .update_conversation_metadata(
            &other.id,
            Some("other image conversation"),
            Some(true),
            None,
        )
        .expect("list other image conversation");
    let unlisted = fixture.conversation("unlisted image conversation");
    let unlisted_image = fixture.append(
        &unlisted.id,
        &image_message(Role::User, "hidden image", TINY_PNG_DATA_URL),
    );

    let range = execute_ok(
        &ReadTranscriptRangeTool,
        json!({ "messageId": own_image, "before": 0, "after": 0 }),
        &fixture.services,
    )
    .await;
    let message = message_by_id(&range, own_image);
    assert_eq!(message["imageCount"], 1);
    assert!(message["imageHint"]
        .as_str()
        .is_some_and(|hint| hint.contains("view_image")));

    let viewed = execute_ok(
        &ViewImageTool,
        json!({ "conversation_id": own.id, "message_id": own_image }),
        &fixture.services,
    )
    .await;
    assert_eq!(viewed["source"], "conversation");
    assert_eq!(viewed["conversation_id"], own.id);
    assert_eq!(viewed["message_id"], own_image);
    assert_eq!(viewed["image_count"], 1);
    assert_eq!(viewed["mime_type"], "image/png");
    assert_eq!(viewed["image_url"], TINY_PNG_DATA_URL);

    let out_of_range = execute_err(
        &ViewImageTool,
        json!({ "conversation_id": own.id, "message_id": own_image, "image_index": 1 }),
        &fixture.services,
    )
    .await;
    assert!(out_of_range.contains("out of range"), "{out_of_range}");
    let no_images = execute_err(
        &ViewImageTool,
        json!({ "conversation_id": own.id, "message_id": own_image + 100 }),
        &fixture.services,
    )
    .await;
    assert!(no_images.contains("not found"), "{no_images}");

    fixture.services.cross_conversation_recall = true;
    let other_view = execute_ok(
        &ViewImageTool,
        json!({ "conversation_id": other.id, "message_id": other_image }),
        &fixture.services,
    )
    .await;
    assert_eq!(other_view["source"], "conversation");
    assert_eq!(other_view["conversation_id"], other.id);
    let unlisted_view = execute_err(
        &ViewImageTool,
        json!({ "conversation_id": unlisted.id, "message_id": unlisted_image }),
        &fixture.services,
    )
    .await;
    assert!(
        unlisted_view.contains("visible conversation catalog"),
        "unexpected unlisted image error: {unlisted_view}"
    );

    // Managed project files are bounded by the Bot's allowed project list.
    let projects = fixture.temp.path().join("projects");
    std::fs::create_dir_all(projects.join("p1")).expect("create p1");
    std::fs::create_dir_all(projects.join("p2")).expect("create p2");
    std::fs::write(projects.join("p1").join("shot.png"), PNG_SIGNATURE).expect("write png");
    std::fs::write(projects.join("p2").join("shot.png"), PNG_SIGNATURE).expect("write p2 png");
    fixture.services.allowed_project_ids = Some(vec!["p1".into()]);
    let project_view = execute_ok(
        &ViewImageTool,
        json!({ "project_id": "p1", "file_path": "shot.png" }),
        &fixture.services,
    )
    .await;
    assert_eq!(project_view["source"], "project");
    assert_eq!(project_view["name"], "shot.png");
    assert_eq!(project_view["mime_type"], "image/png");
    assert!(project_view["image_url"]
        .as_str()
        .is_some_and(|url| url.starts_with("data:image/png;base64,")));
    let not_bound = execute_err(
        &ViewImageTool,
        json!({ "project_id": "p2", "file_path": "shot.png" }),
        &fixture.services,
    )
    .await;
    assert!(not_bound.contains("not bound"), "{not_bound}");
    let mut without_folder = fixture.services.clone();
    without_folder.folder_workspace = None;
    let relative = execute_err(
        &ViewImageTool,
        json!({ "file_path": "shot.png" }),
        &without_folder,
    )
    .await;
    assert!(relative.contains("absolute"), "{relative}");

    // Absolute local file access is confined to the run workspace or bound
    // projects and sniffs content rather than trusting extension.
    let workspace = fixture.temp.path().join("workspace");
    let local_image = workspace.join("local.webp");
    let mut webp = b"RIFF".to_vec();
    webp.extend_from_slice(&[0, 0, 0, 0]);
    webp.extend_from_slice(b"WEBP");
    std::fs::write(&local_image, webp).expect("write webp");
    let file_view = execute_ok(
        &ViewImageTool,
        json!({ "file_path": local_image }),
        &fixture.services,
    )
    .await;
    assert_eq!(file_view["source"], "file");
    assert_eq!(file_view["mime_type"], "image/webp");
    let text_file = workspace.join("notes.txt");
    std::fs::write(&text_file, b"plain text").expect("write text");
    let unsupported = execute_err(
        &ViewImageTool,
        json!({ "file_path": text_file }),
        &fixture.services,
    )
    .await;
    assert!(unsupported.contains("Only PNG"), "{unsupported}");
    let outside_image = fixture.temp.path().join("outside.png");
    std::fs::write(&outside_image, PNG_SIGNATURE).expect("write outside png");
    let outside = execute_err(
        &ViewImageTool,
        json!({ "file_path": outside_image }),
        &fixture.services,
    )
    .await;
    assert!(
        outside.contains("outside this run's workspace"),
        "{outside}"
    );
    let escaped = execute_err(
        &ViewImageTool,
        json!({ "file_path": "../projects/p1/shot.png" }),
        &fixture.services,
    )
    .await;
    assert!(
        escaped.contains("outside the primary workspace"),
        "{escaped}"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = workspace.join("linked.png");
        symlink(&outside_image, &link).expect("symlink outside png");
        let escaped = execute_err(
            &ViewImageTool,
            json!({ "file_path": link }),
            &fixture.services,
        )
        .await;
        assert!(
            escaped.contains("outside this run's workspace"),
            "{escaped}"
        );
        let escaped = execute_err(
            &ViewImageTool,
            json!({ "file_path": "linked.png" }),
            &fixture.services,
        )
        .await;
        assert!(
            escaped.contains("outside the primary workspace"),
            "{escaped}"
        );
    }

    // Conversation image data URLs are validated rather than trusted.
    let invalid_image = fixture.conversation("invalid image conversation");
    fixture
        .services
        .store
        .update_conversation_metadata(&invalid_image.id, None, Some(true), None)
        .expect("list invalid image conversation");
    let invalid_message = fixture.append(
        &invalid_image.id,
        &image_message(Role::User, "broken image", "data:image/png;base64,aGVsbG8="),
    );
    let invalid = execute_err(
        &ViewImageTool,
        json!({ "conversation_id": invalid_image.id, "message_id": invalid_message }),
        &fixture.services,
    )
    .await;
    assert!(
        invalid.contains("not a valid PNG") || invalid.contains("Only PNG"),
        "{invalid}"
    );

    // The image library mirror is imported lazily for a missing id.
    let library_dir = fixture.temp.path().join("image-library");
    std::fs::create_dir_all(&library_dir).expect("create image library dir");
    std::fs::write(library_dir.join("lib-1.png"), PNG_SIGNATURE).expect("write library png");
    std::fs::write(
        library_dir.join("lib-1.json"),
        serde_json::to_vec(&json!({
            "id": "lib-1",
            "fileName": "lib-1.png",
            "prompt": "test image",
            "createdAt": "2026-12-18T10:00:00.000Z"
        }))
        .unwrap(),
    )
    .expect("write library record");
    let library_view = execute_ok(
        &ViewImageTool,
        json!({
            "image_library_id": "lib-1", "file_path": null, "project_id": null,
            "conversation_id": null, "message_id": null, "image_index": 0,
        }),
        &fixture.services,
    )
    .await;
    assert_eq!(library_view["source"], "image_library");
    assert_eq!(library_view["image_library_id"], "lib-1");
    assert_eq!(library_view["mime_type"], "image/png");
    let missing_library = execute_err(
        &ViewImageTool,
        json!({ "image_library_id": "missing" }),
        &fixture.services,
    )
    .await;
    assert!(missing_library.contains("not found"), "{missing_library}");
}

#[test]
fn desktop_context_tools_are_registered_once_and_electron_native_only() {
    let builtins = builtin_tools();
    for name in ["search_conversations", "view_image"] {
        let matches: Vec<_> = builtins.iter().filter(|tool| tool.name() == name).collect();
        assert_eq!(matches.len(), 1, "{name} must be registered exactly once");
        let descriptor = matches[0].descriptor();
        assert_eq!(descriptor.visibility, ToolVisibility::AlwaysOn);
        assert!(descriptor.electron_native);
        assert_object_schema(&descriptor.input_schema);
    }
    let search_schema = builtins
        .iter()
        .find(|tool| tool.name() == "search_conversations")
        .unwrap()
        .input_schema();
    assert_eq!(schema_property(&search_schema, "query")["maxLength"], 1000);
    assert_eq!(schema_property(&search_schema, "limit")["minimum"], 1);
    assert_eq!(schema_property(&search_schema, "limit")["maximum"], 20);
    let view_schema = builtins
        .iter()
        .find(|tool| tool.name() == "view_image")
        .unwrap()
        .input_schema();
    for field in [
        "image_library_id",
        "conversation_id",
        "message_id",
        "file_path",
        "path",
        "project_id",
    ] {
        assert!(
            schema_property(&view_schema, field).is_object(),
            "{field} schema"
        );
    }

    let filtered = filter_tools(&builtins, &Capabilities::mobile("mobile-ios"));
    let mobile_names: HashSet<_> = filtered.iter().map(|tool| tool.name()).collect();
    for hidden in ["search_conversations", "view_image"] {
        assert!(
            !mobile_names.contains(hidden),
            "mobile must not advertise desktop-only Rust tool {hidden}"
        );
    }
    let electron_caps = Capabilities {
        platform: "electron".into(),
        features: Capabilities::desktop().features,
        excludes: vec![],
    };
    let electron_tools = filter_tools(&builtins, &electron_caps);
    let electron_names: HashSet<_> = electron_tools.iter().map(|tool| tool.name()).collect();
    for visible in ["search_conversations", "view_image"] {
        assert!(
            electron_names.contains(visible),
            "electron must advertise Rust-native Bot tool {visible}"
        );
    }
}
