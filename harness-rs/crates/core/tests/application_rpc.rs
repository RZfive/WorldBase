//! Direct `tool.call` and application management RPC coverage.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use worldbase_core::application::RunToolCatalog;
use worldbase_core::dispatcher::{dispatch, ConnectionContext};
use worldbase_core::hub::RunHandle;
use worldbase_core::Hub;
use worldbase_protocol::method;
use worldbase_protocol::rpc::{ErrorObject, METHOD_NOT_FOUND, SERVER_ERROR};
use worldbase_protocol::types::{
    error_code, AppHealth, ApplicationRecord, CallContext, Capabilities, CapabilityAvailability,
    CapabilityRecord, CapabilityResult, CapabilityRisk, ChatRunContext, RuntimeKind, RuntimeLease,
};
use worldbase_tools::{ApplicationCapabilityProvider, ToolServices};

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
            lease_id: "lease-test".into(),
            app_id: app.app_id.clone(),
            expires_at_ms: 0,
            runtime_kind: RuntimeKind::HostService,
        })
    }

    async fn invoke(
        &self,
        capability: &CapabilityRecord,
        input: Value,
        _ctx: &CallContext,
        _services: &ToolServices,
    ) -> anyhow::Result<CapabilityResult> {
        Ok(CapabilityResult::ok(json!({
            "capability": capability.capability_id,
            "input": input,
        })))
    }
}

fn setup() -> (Arc<Hub>, std::path::PathBuf) {
    let workspace = std::env::temp_dir().join(format!(
        "worldbase-application-rpc-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&workspace).unwrap();
    let store = Arc::new(
        worldbase_memory::Store::open(&workspace.join("app.sqlite")).expect("open test store"),
    );
    let hub = Hub::new_with_plugins_root(workspace.clone(), store, workspace.join("plugins"))
        .expect("create test hub");
    (hub, workspace)
}

fn app_record(app_id: &str, capability_id: &str, risk: CapabilityRisk) -> ApplicationRecord {
    let tool_name = format!(
        "app__{}__{}",
        app_id.replace('.', "_"),
        capability_id.replace('.', "_")
    );
    ApplicationRecord {
        source_id: "test".into(),
        app_id: app_id.into(),
        name: app_id.into(),
        version: "1.0.0".into(),
        description: "test application".into(),
        tags: vec!["test".into()],
        trust_level: worldbase_protocol::types::TrustLevel::Builtin,
        enabled: true,
        platforms: Vec::new(),
        runtime_kind: RuntimeKind::HostService,
        capabilities: vec![CapabilityRecord {
            app_id: app_id.into(),
            capability_id: capability_id.into(),
            tool_name,
            title: capability_id.into(),
            description: "test capability".into(),
            input_schema: json!({ "type": "object" }),
            output_schema: None,
            risk,
            permissions: Vec::new(),
            data_scopes: Vec::new(),
            provider_ref: "test.echo".into(),
            availability: CapabilityAvailability::Available,
            side_effects: false,
            idempotent: true,
            deadline_ms: Some(5_000),
        }],
        health: AppHealth::ready(),
        last_seen_at: None,
        manifest_hash: "test-hash".into(),
        ai_ready: true,
    }
}

fn register_app(hub: &Arc<Hub>, app_id: &str, capability_id: &str, risk: CapabilityRisk) -> String {
    let record = app_record(app_id, capability_id, risk);
    let tool_name = record.capabilities[0].tool_name.clone();
    hub.application_registry
        .register(record, Arc::new(EchoProvider))
        .expect("register test application");
    tool_name
}

fn register_run(hub: &Arc<Hub>, token: &str, interactive: bool, auto_approve: bool) -> String {
    let stream_id = format!("stream-{}", uuid::Uuid::new_v4().simple());
    let catalog = RunToolCatalog::new(
        stream_id.clone(),
        token.to_string(),
        hub.application_registry.clone(),
        Vec::new(),
        Vec::new(),
        Capabilities::desktop(),
    );
    hub.register_run_catalog(&stream_id, token, catalog);
    hub.runs.lock().unwrap().insert(
        stream_id.clone(),
        RunHandle {
            conversation_id: "conversation-test".into(),
            abort: CancellationToken::new(),
            steering: Default::default(),
            capabilities: Capabilities::desktop(),
            interactive,
            agent_id: None,
            provider_id: None,
            model: None,
            context: ChatRunContext {
                auto_approve_permissions: auto_approve,
                ..ChatRunContext::default()
            },
            group_collaboration: None,
            subagent_nesting_depth: 0,
            windows_elevation_declined: false,
            approval: None,
        },
    );
    stream_id
}

async fn call(hub: &Arc<Hub>, method: &str, params: Value) -> Result<Value, ErrorObject> {
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(hub, &ctx, method, params).await
}

fn error_code(error: &ErrorObject) -> Option<&str> {
    error
        .data
        .as_ref()
        .and_then(|data| data.get("code"))
        .and_then(Value::as_str)
}

#[tokio::test]
async fn computer_use_is_exclusive_to_the_chat_tool_loop() {
    let (hub, workspace) = setup();
    let token = "chat-token";
    register_run(&hub, token, false, false);
    for name in ["computer_observe", "computer_action"] {
        // Never pass a valid screenshot or input request, even if the guard regresses.
        let args = json!({ "invalid": true });
        for (method, params) in [
            (
                method::TOOL_CALL,
                json!({ "tool": name, "args": args, "run_capability_token": token }),
            ),
            (
                method::APPLICATION_INVOKE,
                json!({ "toolName": name, "args": args, "runCapabilityToken": token }),
            ),
            (method::TOOL_CALL, json!({ "name": name, "args": args })),
        ] {
            let error = call(&hub, method, params).await.unwrap_err();
            assert_eq!(error_code(&error), Some(error_code::CAPABILITY_NOT_ACTIVE));
        }
    }
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn direct_app_tool_call_requires_a_run_token() {
    let (hub, workspace) = setup();
    let tool_name = register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);

    let error = call(
        &hub,
        method::TOOL_CALL,
        json!({ "name": tool_name, "args": {} }),
    )
    .await
    .expect_err("app tool without a run token must be rejected");
    assert_eq!(error.code, SERVER_ERROR);
    assert_eq!(
        error_code(&error),
        Some(error_code::RUN_CAPABILITY_TOKEN_REQUIRED)
    );

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn direct_app_tool_call_rejects_invalid_tokens_and_inactive_capabilities() {
    let (hub, workspace) = setup();
    let tool_name = register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);
    let token = "valid-token";
    register_run(&hub, token, true, false);

    let error = call(
        &hub,
        method::TOOL_CALL,
        json!({
            "name": tool_name,
            "args": {},
            "runCapabilityToken": "not-a-token",
        }),
    )
    .await
    .expect_err("invalid token must be rejected");
    assert_eq!(
        error_code(&error),
        Some(error_code::RUN_CAPABILITY_TOKEN_INVALID)
    );

    let error = call(
        &hub,
        method::TOOL_CALL,
        json!({
            "name": tool_name,
            "args": {},
            "run_capability_token": token,
        }),
    )
    .await
    .expect_err("inactive capability must be rejected");
    assert_eq!(error_code(&error), Some(error_code::CAPABILITY_NOT_ACTIVE));

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn activated_app_tool_runs_with_a_valid_token_and_is_audited() {
    let (hub, workspace) = setup();
    let tool_name = register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);
    let token = "run-token-success";
    register_run(&hub, token, true, false);

    let activation = call(
        &hub,
        method::APPLICATION_ACTIVATE,
        json!({
            "toolNames": [tool_name],
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect("activate application capability");
    assert_eq!(activation["activated"], json!([tool_name]));

    let result = call(
        &hub,
        method::TOOL_CALL,
        json!({
            "name": tool_name,
            "args": { "message": "hello" },
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect("direct tool.call with a valid token");
    assert_eq!(result["status"], "ok");
    assert_eq!(result["data"]["capability"], "echo.say");
    assert_eq!(result["data"]["input"]["message"], "hello");

    let audit = call(&hub, method::APPLICATION_AUDIT_LIST, json!({}))
        .await
        .expect("list audit");
    let audits = audit["audits"].as_array().expect("audit array");
    assert!(audits.iter().any(|entry| {
        entry["appId"] == "test.echo"
            && entry["capabilityId"] == "echo.say"
            && entry["status"] == "ok"
    }));

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn application_management_rpcs_round_trip() {
    let (hub, workspace) = setup();
    register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);

    let listed = call(&hub, method::APPLICATION_LIST, json!({}))
        .await
        .expect("application.list");
    let applications = listed["applications"].as_array().expect("applications");
    assert!(applications.iter().any(|app| app["appId"] == "test.echo"));

    let fetched = call(
        &hub,
        method::APPLICATION_GET,
        json!({ "appId": "test.echo" }),
    )
    .await
    .expect("application.get");
    assert_eq!(fetched["application"]["appId"], "test.echo");

    let disabled = call(
        &hub,
        method::APPLICATION_SET_ENABLED,
        json!({ "appId": "test.echo", "enabled": false }),
    )
    .await
    .expect("application.setEnabled");
    assert_eq!(disabled["application"]["enabled"], false);

    let grant = call(
        &hub,
        method::APPLICATION_GRANTS_SAVE,
        json!({
            "appId": "test.echo",
            "capabilityPattern": "echo.*",
            "permissions": ["echo.read"],
            "dataScope": ["workspace"],
            "mode": "allow",
        }),
    )
    .await
    .expect("application.grants.save");
    let grant_id = grant["grant"]["id"].as_str().expect("grant id").to_string();

    let grants = call(
        &hub,
        method::APPLICATION_GRANTS_LIST,
        json!({ "app_id": "test.echo" }),
    )
    .await
    .expect("application.grants.list");
    assert_eq!(grants["grants"][0]["id"], grant_id);

    let revoked = call(
        &hub,
        method::APPLICATION_GRANTS_REVOKE,
        json!({ "grantId": grant_id }),
    )
    .await
    .expect("application.grants.revoke");
    assert_eq!(revoked["revoked"], true);

    let refreshed = call(&hub, method::APPLICATION_REFRESH, json!({}))
        .await
        .expect("application.refresh");
    assert!(refreshed["catalogVersion"].as_u64().unwrap() > 0);

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn available_application_list_filters_actions_without_changing_the_management_list() {
    let (hub, workspace) = setup();
    let registry = &hub.application_registry;
    let mut app = app_record("test.echo", "echo.say", CapabilityRisk::WriteReversible);
    for id in ["private.read", "offline"] {
        let mut action = app.capabilities[0].clone();
        action.capability_id = id.into();
        if id == "offline" {
            action.availability = CapabilityAvailability::Unavailable;
        }
        app.capabilities.push(action);
    }
    registry.register(app, Arc::new(EchoProvider)).unwrap();
    register_app(&hub, "test.disabled", "read", CapabilityRisk::Read);
    registry.set_enabled("test.disabled", false).unwrap();
    register_app(&hub, "test.denied", "read", CapabilityRisk::Read);
    for (app_id, pattern, mode) in [
        ("test.echo", "echo.say", "ask"),
        ("test.echo", "private.*", "deny"),
        ("test.denied", "*", "deny"),
    ] {
        call(
            &hub,
            method::APPLICATION_GRANTS_SAVE,
            json!({"appId": app_id, "capabilityPattern": pattern, "mode": mode}),
        )
        .await
        .unwrap();
    }
    let listed = call(
        &hub,
        method::APPLICATION_LIST,
        json!({"availableOnly": true, "source": "test"}),
    )
    .await
    .unwrap();
    let apps = listed["applications"].as_array().unwrap();
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0]["appId"], "test.echo");
    assert_eq!(apps[0]["capabilities"].as_array().unwrap().len(), 1);
    assert_eq!(apps[0]["capabilities"][0]["capabilityId"], "echo.say");

    let full = call(&hub, method::APPLICATION_LIST, json!({"source": "test"}))
        .await
        .unwrap();
    let apps = full["applications"].as_array().unwrap();
    assert_eq!(apps.len(), 3);
    let echo = apps.iter().find(|app| app["appId"] == "test.echo").unwrap();
    assert_eq!(echo["capabilities"].as_array().unwrap().len(), 3);
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn available_application_list_uses_the_negotiated_host_and_live_providers() {
    let (hub, workspace) = setup();
    let registry = &hub.application_registry;
    // This live managed provider has no on-disk manifest. A project scan
    // would remove it and discard active capabilities in other runs.
    let mut app = app_record("test.mobile", "lookup", CapabilityRisk::Read);
    app.runtime_kind = RuntimeKind::ManagedProject;
    app.platforms = vec!["mobile".into()];
    registry.register(app, Arc::new(EchoProvider)).unwrap();
    registry.set_enabled("test.mobile", true).unwrap();
    let mut desktop = app_record("test.desktop", "lookup", CapabilityRisk::Read);
    desktop.platforms = vec!["desktop".into()];
    registry.register(desktop, Arc::new(EchoProvider)).unwrap();
    let version = registry.version();
    let ctx = ConnectionContext::new(Capabilities::desktop());
    dispatch(
        &hub,
        &ctx,
        method::INITIALIZE,
        json!({"capabilities": Capabilities::mobile("mobile-ios")}),
    )
    .await
    .unwrap();
    let listed = dispatch(
        &hub,
        &ctx,
        method::APPLICATION_LIST,
        json!({"available_only": true, "source": "test"}),
    )
    .await
    .unwrap();
    assert_eq!(listed["catalogVersion"], version);
    assert_eq!(listed["applications"].as_array().unwrap().len(), 1);
    assert_eq!(listed["applications"][0]["appId"], "test.mobile");
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn application_search_activates_with_a_run_token() {
    let (hub, workspace) = setup();
    let tool_name = register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);
    let token = "run-token-search";
    register_run(&hub, token, true, false);

    let result = call(
        &hub,
        method::APPLICATION_SEARCH,
        json!({ "query": tool_name, "runCapabilityToken": token }),
    )
    .await
    .expect("application.search");
    assert!(result["activated"]
        .as_array()
        .unwrap()
        .iter()
        .any(|name| name == &tool_name));

    let error = call(&hub, method::APPLICATION_SEARCH, json!({ "query": "echo" }))
        .await
        .expect_err("search without a token must be rejected");
    assert_eq!(
        error_code(&error),
        Some(error_code::RUN_CAPABILITY_TOKEN_REQUIRED)
    );

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn unattended_risk_policy_never_auto_approves_destructive_capabilities() {
    let (hub, workspace) = setup();
    let destructive = register_app(
        &hub,
        "test.destructive",
        "destructive.run",
        CapabilityRisk::WriteDestructive,
    );
    let reversible = register_app(
        &hub,
        "test.reversible",
        "reversible.write",
        CapabilityRisk::WriteReversible,
    );
    let token = "run-token-unattended";
    register_run(&hub, token, false, true);

    call(
        &hub,
        method::APPLICATION_ACTIVATE,
        json!({
            "toolNames": [destructive, reversible],
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect("activate risk test capabilities");

    let error = call(
        &hub,
        method::TOOL_CALL,
        json!({
            "name": destructive,
            "args": {},
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect_err("destructive capability must not be auto-approved");
    assert_eq!(error_code(&error), Some(error_code::PERMISSION_REQUIRED));

    let result = call(
        &hub,
        method::TOOL_CALL,
        json!({
            "name": reversible,
            "args": {},
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect("reversible capability is allowed by the saved task policy");
    assert_eq!(result["status"], "ok");

    let audit = call(
        &hub,
        method::APPLICATION_AUDIT_LIST,
        json!({ "appId": "test.destructive" }),
    )
    .await
    .expect("list denied audit");
    assert_eq!(audit["audits"][0]["status"], "denied");

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn application_invoke_delegates_to_the_same_tool_path() {
    let (hub, workspace) = setup();
    register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);
    let token = "run-token-invoke";
    register_run(&hub, token, true, false);

    call(
        &hub,
        method::APPLICATION_ACTIVATE,
        json!({
            "toolNames": ["app__test_echo__echo_say"],
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect("activate for invoke");

    let result = call(
        &hub,
        method::APPLICATION_INVOKE,
        json!({
            "appId": "test.echo",
            "capabilityId": "echo.say",
            "input": { "value": 7 },
            "runCapabilityToken": token,
        }),
    )
    .await
    .expect("application.invoke");
    assert_eq!(result["status"], "ok");
    assert_eq!(result["data"]["input"]["value"], 7);

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn application_host_state_changed_updates_capability_availability() {
    let (hub, workspace) = setup();
    register_app(&hub, "test.echo", "echo.say", CapabilityRisk::Read);
    let before = hub.application_registry.version();

    let result = call(
        &hub,
        method::APPLICATION_HOST_STATE_CHANGED,
        json!({
            "hostCapabilityId": "test.echo",
            "availability": "unavailable",
            "stateVersion": 3,
        }),
    )
    .await
    .expect("application.host.state.changed");
    assert_eq!(result["updated"], json!(["test.echo"]));
    assert!(hub.application_registry.version() > before);
    let capability = hub
        .application_registry
        .capabilities_for("test.echo")
        .into_iter()
        .next()
        .expect("capability");
    assert_eq!(capability.availability, CapabilityAvailability::Unavailable);

    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn unsupported_methods_still_return_method_not_found() {
    let (hub, workspace) = setup();
    let error = call(&hub, "application.unknown", json!({}))
        .await
        .expect_err("unsupported method");
    assert_eq!(error.code, METHOD_NOT_FOUND);
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn lightapp_roundtrip_agent_and_view_share_actions_and_revoke_old_code() {
    let (hub, workspace) = setup();
    let token = "lightapp-token";
    register_run(&hub, token, false, false);
    let mut source = json!({
        "name":"计数器",
        "description":"计数",
        "tsx":"export default function App(){return <p>Count</p>}",
        "permissions":["db"],
        "actions":[
            {"name":"count","description":"Read current counter","code":"state.count=(state.count??0)+1; return state.count-1;"},
            {"name":"increment","description":"Add a number","mutates":true,
            "inputSchema":{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"],"additionalProperties":false},
            "code":"state.count=(state.count??0)+input.n;return state.count;"}
        ]
    });
    let app = call(&hub, method::LIGHTAPP_SAVE, source.clone())
        .await
        .unwrap()["app"]
        .clone();
    assert_eq!(app["format"], "tsx");
    assert_eq!(app["surfaces"], json!(["chat", "launchpad"]));
    assert!(app.get("tsx").is_none() && app["actions"][0].get("code").is_none());
    let id = &app["id"];
    assert_eq!(
        call(&hub, method::LIGHTAPP_LIST, json!({})).await.unwrap()["apps"][0],
        app
    );
    let full = call(&hub, method::LIGHTAPP_GET, json!({"id":id}))
        .await
        .unwrap();
    assert_eq!(full["app"]["tsx"], source["tsx"]);
    assert_eq!(
        full["app"]["actions"][0]["code"],
        source["actions"][0]["code"]
    );
    let catalog = hub.lookup_run_catalog(token).unwrap();
    let search = || worldbase_protocol::types::ApplicationSearchParams {
        query: "计数器".into(),
        source: Some("app".into()),
        ..Default::default()
    };
    let activated = catalog.search_and_activate(search()).await.unwrap();
    assert_eq!(activated.activated.len(), 2);
    let tool = activated
        .activated
        .iter()
        .find(|name| name.ends_with("__count"))
        .unwrap()
        .clone();
    let mutating = activated
        .activated
        .iter()
        .find(|name| name.ends_with("__increment"))
        .unwrap();
    let denied = call(
        &hub,
        method::TOOL_CALL,
        json!({"name":mutating,"args":{"n":1},"runCapabilityToken":token}),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&denied), Some(error_code::PERMISSION_REQUIRED));
    let request = json!({"name":tool,"args":{},"runCapabilityToken":token});
    call(
        &hub,
        method::LIGHTAPP_PATCH,
        json!({"id":id,"patch":{"count":4,"title":"kept"}}),
    )
    .await
    .unwrap();
    assert!(call(
        &hub,
        method::LIGHTAPP_INVOKE,
        json!({"id":id,"name":"increment","input":{"n":"oops"}})
    )
    .await
    .is_err());
    let before = call(&hub, method::TOOL_CALL, request.clone())
        .await
        .unwrap();
    assert_eq!(before["data"], 4);
    let writes = (0..6).map(|_| {
        call(
            &hub,
            method::LIGHTAPP_INVOKE,
            json!({"id":id,"name":"increment","input":{"n":1}}),
        )
    });
    assert!(futures::future::join_all(writes)
        .await
        .iter()
        .all(Result::is_ok));
    assert_eq!(
        call(&hub, method::TOOL_CALL, request.clone())
            .await
            .unwrap()["data"],
        10
    );
    source["id"] = id.clone();
    source["actions"][0]["code"]=json!("interface Counter { count:number }; type N=number; const twice=(n:N):number=>n*2; const row:Counter=state as Counter; return twice(row.count!);");
    let edit = call(&hub, method::LIGHTAPP_SAVE, source.clone())
        .await
        .unwrap();
    assert_ne!(edit["app"]["version"], app["version"]);
    assert!(call(&hub, method::TOOL_CALL, request.clone())
        .await
        .is_err());
    assert!(call(
        &hub,
        method::LIGHTAPP_INVOKE,
        json!({"id":id,"name":"count","version":app["version"]})
    )
    .await
    .is_err());
    assert!(call(
        &hub,
        method::LIGHTAPP_PATCH,
        json!({"id":id,"patch":{"count":0},"version":app["version"]})
    )
    .await
    .is_err());
    catalog.search_and_activate(search()).await.unwrap();
    assert_eq!(
        call(&hub, method::TOOL_CALL, request.clone())
            .await
            .unwrap()["data"],
        20
    );
    let app_id = format!("worldbase.lightapp.{}", id.as_str().unwrap());
    call(
        &hub,
        method::APPLICATION_SET_ENABLED,
        json!({"appId":app_id,"enabled":false}),
    )
    .await
    .unwrap();
    assert!(call(&hub, method::TOOL_CALL, request.clone())
        .await
        .is_err());
    assert!(call(
        &hub,
        method::LIGHTAPP_INVOKE,
        json!({"id":id,"name":"count"})
    )
    .await
    .is_err());
    assert!(
        !call(&hub, method::LIGHTAPP_SAVE, source).await.unwrap()["app"]["enabled"]
            .as_bool()
            .unwrap()
    );
    assert!(catalog
        .search_and_activate(search())
        .await
        .unwrap()
        .activated
        .is_empty());
    call(
        &hub,
        method::APPLICATION_SET_ENABLED,
        json!({"appId":app_id,"enabled":true}),
    )
    .await
    .unwrap();
    assert_eq!(
        call(&hub, method::LIGHTAPP_STATE, json!({"id":id}))
            .await
            .unwrap()["state"],
        json!({"count":10,"title":"kept"})
    );
    assert_eq!(
        call(&hub, method::LIGHTAPP_DELETE, json!({"id":id}))
            .await
            .unwrap()["deleted"],
        true
    );
    assert!(hub.application_registry.get(&app_id).is_none());
    assert!(hub.store.get_application(&app_id).unwrap().is_none());
    assert!(call(&hub, method::LIGHTAPP_GET, json!({"id":id}))
        .await
        .is_err());
    assert!(call(&hub, method::LIGHTAPP_DELETE, json!({"id":".."}))
        .await
        .is_err());
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn lightapp_actions_are_synchronous_isolated_bounded_and_transactional() {
    let (hub, workspace) = setup();
    for invalid in [
        json!({"name":"bad","html":"a","tsx":"b"}),
        json!({"name":"bad","permissions":["root"],"html":"<p/>"}),
        json!({"name":"bad","actions":[{"name":"foo","description":"bad","code":"return ; )"}]}),
        json!({"name":"bad","actions":[{"name":"foo","description":"bad","code":"return 2;","inputSchema":{"type":"object","$ref":"http://invalid"}}]}),
        json!({"name":"bad","actions":[{"name":"a.b","description":"a","code":"return 0;"},{"name":"a_b","description":"b","code":"return 1;"}]}),
    ] {
        assert!(call(&hub, method::LIGHTAPP_SAVE, invalid).await.is_err());
    }
    let app=call(&hub,method::LIGHTAPP_SAVE,json!({"name":"Sandbox","actions":[
        {"name":"read","description":"read","code":"return [typeof process,typeof fetch,typeof require,typeof wb,typeof globalThis.injected,state.value||0];"},
        {"name":"bad","description":"fail","mutates":true,"code":"globalThis.injected=1;state.value=42;throw new Error('reverted');"},
        {"name":"hang","description":"timeout","mutates":true,"code":"state.value=3;for(;;){}"},
        {"name":"promise","description":"unsupported","code":"return Promise.resolve(42);"},
        {"name":"write","description":"write","mutates":true,"code":"state.value=7;return true;"}
    ]})).await.unwrap();
    let id = &app["app"]["id"];
    assert!(call(
        &hub,
        method::LIGHTAPP_PATCH,
        json!({"id":id,"patch":{"value":1}})
    )
    .await
    .is_err());
    for name in ["bad", "promise", "hang"] {
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            call(&hub, method::LIGHTAPP_INVOKE, json!({"id":id,"name":name})),
        )
        .await
        .unwrap();
        assert!(result.is_err(), "{name}");
    }
    let read = call(
        &hub,
        method::LIGHTAPP_INVOKE,
        json!({"id":id,"name":"read"}),
    )
    .await
    .unwrap();
    assert_eq!(
        read["result"],
        json!([
            "undefined",
            "undefined",
            "undefined",
            "undefined",
            "undefined",
            0
        ])
    );
    call(
        &hub,
        method::LIGHTAPP_INVOKE,
        json!({"id":id,"name":"write"}),
    )
    .await
    .unwrap();
    assert_eq!(
        call(
            &hub,
            method::LIGHTAPP_INVOKE,
            json!({"id":id,"name":"read"})
        )
        .await
        .unwrap()["result"][5],
        7
    );
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn lightapp_wasm_numeric_exports_are_stateless_and_bounded() {
    // Precompiled tiny modules keep the runtime and tests independent of a WAT compiler.
    // All export the same function name with two numeric inputs and a numeric output.
    const ADD: &str = "AGFzbQEAAAABBwFgAn9/AX8DAgEABwcBA2FkZAAACgkBBwAgACABags=";
    const DIVIDE: &str = "AGFzbQEAAAABBwFgAnx8AXwDAgEABwcBA2FkZAAACgkBBwAgACABows=";
    const LOOP: &str = "AGFzbQEAAAABBwFgAn9/AX8DAgEABwcBA2FkZAAACgsBCQADQAwAC0EACw==";
    const IMPORT: &str = "AGFzbQEAAAABBwFgAn9/AX8CBwEBYQFiAAADAgEABwcBA2FkZAAACgkBBwAgACABags=";
    const OVERSIZED_MEMORY: &str =
        "AGFzbQEAAAABBwFgAn9/AX8DAgEABQMBAEEHBwEDYWRkAAAKCQEHACAAIAFqCw==";

    let (hub, workspace) = setup();
    let action = |name: &str, module: &str| {
        json!({
            "name":name,"description":"Numeric function",
            "wasm":{"base64":module,"export":"add","args":["x","y"]}
        })
    };
    for module in [IMPORT, OVERSIZED_MEMORY, "invalid"] {
        let app = json!({"name":"invalid","actions":[action("bad",module)]});
        assert!(call(&hub, method::LIGHTAPP_SAVE, app).await.is_err());
    }
    for (path, value) in [
        ("/mutates", json!(true)),
        ("/code", json!("return 0;")),
        ("/wasm/export", json!("missing")),
        ("/wasm/args", json!(["x"])),
        ("/wasm/args", json!(vec!["n"; 17])),
        ("/wasm/base64", json!("A".repeat(180_000))),
    ] {
        let mut invalid = action("bad", ADD);
        invalid["mutates"] = json!(false);
        invalid["code"] = json!("");
        *invalid.pointer_mut(path).unwrap() = value;
        let app = json!({"name":"invalid","actions":[invalid]});
        assert!(call(&hub, method::LIGHTAPP_SAVE, app).await.is_err());
    }
    let app = call(
        &hub,
        method::LIGHTAPP_SAVE,
        json!({
            "name":"Math module",
            "actions":[action("sum", ADD), action("divide",DIVIDE), action("infinite",LOOP),
                {"name":"js","description":"constant","code":"return 7;"}]
        }),
    )
    .await
    .unwrap();
    let id = &app["app"]["id"];
    assert_eq!(app["app"]["format"], "headless");
    assert!(app["app"]["actions"][0].get("wasm").is_none());
    assert_eq!(
        call(&hub, method::LIGHTAPP_GET, json!({"id":id}))
            .await
            .unwrap()["app"]["actions"][0]["wasm"]["base64"],
        ADD
    );
    let invoke = |name: &str, x: Value, y: Value| {
        call(
            &hub,
            method::LIGHTAPP_INVOKE,
            json!({"id":id,"name":name,"input":{"x":x,"y":y}}),
        )
    };
    assert_eq!(
        invoke("sum", json!(5), json!(8)).await.unwrap()["result"],
        13
    );
    assert_eq!(
        invoke("divide", json!(5), json!(2)).await.unwrap()["result"],
        2.5
    );
    assert!(invoke("sum", json!("5"), json!(8)).await.is_err());
    assert!(invoke("sum", json!(4.5), json!(8)).await.is_err());
    assert!(invoke("divide", json!(5), json!(0)).await.is_err());
    let error = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        invoke("infinite", json!(1), json!(1)),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert!(format!("{error:?}").contains("fuel"), "{error:?}");
    assert_eq!(invoke("js", json!(1), json!(2)).await.unwrap()["result"], 7);
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn lightapp_mobile_contract_persists_source_state_and_catalog_across_restart() {
    let (hub, workspace) = setup();
    let ctx = ConnectionContext::new(Capabilities::mobile("mobile-ios"));
    for app in [
        json!({"name":"invalid","tsx":"export default function App(){}"}),
        json!({"name":"invalid","html":"<p/>","permissions":["network.fetch"]}),
        json!({"name":"invalid","html":"<p/>","surfaces":["workspace"]}),
    ] {
        assert!(dispatch(&hub, &ctx, method::LIGHTAPP_SAVE, app)
            .await
            .is_err());
    }
    let source = json!({
        "name":"Mobile counter","html":"<p>Counter</p>","permissions":["db","agent.run"],
        "actions":[{"name":"value","description":"Read counter","code":"return state.count;"}]
    });
    let app = dispatch(&hub, &ctx, method::LIGHTAPP_SAVE, source.clone())
        .await
        .unwrap();
    let id = &app["app"]["id"];
    let version = &app["app"]["version"];
    assert_eq!(app["app"]["format"], "html");
    assert!(app["app"].get("html").is_none());
    dispatch(
        &hub,
        &ctx,
        method::LIGHTAPP_PATCH,
        json!({"id":id,"version":version,"patch":{"count":8}}),
    )
    .await
    .unwrap();
    drop(hub);
    let store = Arc::new(worldbase_memory::Store::open(&workspace.join("app.sqlite")).unwrap());
    let hub =
        Hub::new_with_plugins_root(workspace.clone(), store, workspace.join("plugins")).unwrap();
    let read = dispatch(&hub, &ctx, method::LIGHTAPP_GET, json!({"id":id}))
        .await
        .unwrap();
    assert_eq!(read["app"]["html"], source["html"]);
    assert_eq!(read["app"]["version"], *version);
    assert!(read["app"].get("state").is_none());
    let token = "restart-token";
    register_run(&hub, token, false, false);
    let catalog = hub.lookup_run_catalog(token).unwrap();
    let found = catalog
        .search_and_activate(worldbase_protocol::types::ApplicationSearchParams {
            app_id: Some(format!("worldbase.lightapp.{}", id.as_str().unwrap())),
            source: Some("app".into()),
            query: "value".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(found.activated.len(), 1);
    let read = call(
        &hub,
        method::TOOL_CALL,
        json!({
            "name":found.activated[0],"args":{},"runCapabilityToken":token
        }),
    )
    .await
    .unwrap();
    assert_eq!(read["data"], 8);
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn lightapp_exact_tool_discovery_respects_application_grants() {
    let (hub, workspace) = setup();
    let token = "discovery-token";
    register_run(&hub, token, false, false);
    let saved = call(&hub, method::LIGHTAPP_SAVE, json!({
        "name":"Metrics",
        "actions":[{"name":"metrics.daily-total","description":"Daily total","code":"return 42;"}]
    })).await.unwrap();
    let app_id = format!(
        "worldbase.lightapp.{}",
        saved["app"]["id"].as_str().unwrap()
    );
    let query = json!({
        "name":"search_tools","runCapabilityToken":token,
        "args":{"appId":app_id,"source":"app","query":"metrics.daily-total"}
    });
    let found = call(&hub, method::TOOL_CALL, query.clone()).await.unwrap();
    let tool = found["activated"][0].as_str().expect("discovered tool");
    let request = json!({"name":tool,"runCapabilityToken":token,"args":{}});
    assert_eq!(
        call(&hub, method::TOOL_CALL, request.clone())
            .await
            .unwrap()["data"],
        42
    );
    for mode in ["ask", "deny"] {
        call(
            &hub,
            method::APPLICATION_GRANTS_SAVE,
            json!({
                "id":"grant-local","appId":app_id,"capabilityPattern":"metrics.*","mode":mode
            }),
        )
        .await
        .unwrap();
        if mode == "deny" {
            hub.store
                .set_setting("permissions", &json!({(tool):"allow"}))
                .unwrap();
            hub.store
                .set_setting("permissionRules", &json!([{"tool":"*","decision":"allow"}]))
                .unwrap();
        }
        let found = call(&hub, method::TOOL_CALL, query.clone()).await.unwrap();
        assert_eq!(found["activated"][0], tool);
        let denied = call(&hub, method::TOOL_CALL, request.clone())
            .await
            .unwrap_err();
        assert_eq!(error_code(&denied), Some(error_code::PERMISSION_REQUIRED));
    }
    call(
        &hub,
        method::APPLICATION_GRANTS_REVOKE,
        json!({"grantId":"grant-local"}),
    )
    .await
    .unwrap();
    call(&hub, method::TOOL_CALL, query).await.unwrap();
    assert_eq!(
        call(&hub, method::TOOL_CALL, request).await.unwrap()["data"],
        42
    );
    let _ = std::fs::remove_dir_all(workspace);
}
