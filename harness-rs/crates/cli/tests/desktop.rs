//! No live desktop profile, credentials, connection, or model requests.
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use worldbase_memory::Store;

fn data_dir(home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    let home = home.join("Library/Application Support");
    home.join("WorldBase")
}

fn cli(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_worldbase"));
    command
        .current_dir(home)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("XDG_CONFIG_HOME", home)
        .env("APPDATA", home)
        .env(
            "WORLDBASE_CONNECT_ORIGIN",
            "https://connect.worldbase.world",
        )
        .env_remove("WORLDBASE_HOME")
        .env_remove("WORLDBASE_CONFIG")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("RUST_LOG")
        .env("NO_COLOR", "1");
    command
}

fn invoke(command: &mut Command) -> String {
    let out = command.output().unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(!text.contains("private-fixture") && !err.contains("private-fixture"));
    assert!(out.status.success(), "{text} {err}");
    text
}

fn sessions(home: &Path, query: &str) -> Vec<Value> {
    let mut cmd = cli(home);
    cmd.args(["sessions", "--json"]);
    if !query.is_empty() {
        cmd.arg(query);
    }
    serde_json::from_str(&invoke(&mut cmd)).unwrap()
}

fn save(path: &Path, value: &Value) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, value.to_string()).unwrap();
}

fn load(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn shared_home_is_selected_from_first_launch_and_preserves_legacy_overrides() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let desktop = data_dir(home);
    assert!(sessions(home, "").is_empty());
    assert!(desktop.join("app.sqlite").is_file());
    assert!(!home.join(".the-world").exists());

    let other = tempfile::tempdir().unwrap();
    let home = other.path();
    let legacy = home.join(".the-world");
    let desktop = data_dir(home);
    save(
        &legacy.join("settings.json"),
        &json!({"aiApiKey":"private-fixture","aiModel":"old-model"}),
    );
    assert!(invoke(cli(home).arg("models")).contains("old-model"));
    assert!(!desktop.exists());

    let settings = json!({"aiProviders":{
        "activeProviderId":"retired", "enabledProviderIds":["enabled"],
        "providers":[
            {"id":"disabled","apiKey":"private-fixture","models":["hidden-model"]},
            {"id":"enabled","apiKey":"private-fixture","models":["shared-model"],
             "apiProtocol":"auto","detectedApiProtocol":"openai-responses"}
        ]
    }});
    save(&desktop.join("settings.json"), &settings);
    let models = invoke(cli(home).arg("models"));
    assert!(models.contains("shared-model") && models.contains("openai-responses"));
    assert!(!models.contains("hidden-model") && !models.contains("old-model"));
    let isolated = invoke(cli(home).arg("--home").arg(&legacy).arg("models"));
    assert!(isolated.contains("old-model") && !isolated.contains("shared-model"));
    assert_eq!(load(&desktop.join("settings.json")), settings);
    Store::open(&desktop.join("app.sqlite"))
        .unwrap()
        .set_setting(
            "providers",
            &json!({"providers":[{
                "id":"stale","name":"stale","activeModel":"stale-model","apiKey":"private-fixture"
            }]}),
        )
        .unwrap();
    save(&desktop.join("settings.json"), &json!({"aiApiKey":""}));
    assert!(!invoke(cli(home).arg("models")).contains("stale-model"));
}

#[test]
fn offline_account_observer_reads_only_the_desktop_binding_display_fields() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    // Connect partitions the account store by the public relay origin.
    let dir = data_dir(home).join(
        "online-groups/connect/e7d2c9ef89940a3846576eea/5704327c-5afa-443d-b669-a3507de57c80",
    );
    let binding = json!({
        "account":{"id":"alice","name":"Alice","token":"private-fixture"},
        "device":{"accountId":"alice","id":"desktop","name":"Work","safetyCode":"private-fixture"},
        "secret":"private-fixture"
    });
    save(&dir.join("binding.json"), &binding);
    let status: Value =
        serde_json::from_str(&invoke(cli(home).args(["whoami", "--json"]))).unwrap();
    assert_eq!(status["accounts"][0]["account"]["name"], "Alice");
    assert_eq!(status["accounts"][0]["device"]["name"], "Work");
    assert!(!invoke(
        cli(home)
            .env("WORLDBASE_HOME", home.join("other"))
            .args(["whoami", "--json"])
    )
    .contains("Alice"));
    assert_eq!(load(&dir.join("binding.json")), binding);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
}

#[test]
fn cli_publication_and_desktop_mirror_are_distinct_without_duplicate_sessions() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let desktop = data_dir(home);
    invoke(cli(home).args(["exec", "--provider", "mock", "--title", "terminal", "first"]));
    let original = sessions(home, "").remove(0);
    let id = original["id"].as_str().unwrap();
    let mirror = format!("cli-{id}");
    let inbox = desktop
        .join("cli-conversations")
        .join(format!("{mirror}.json"));
    let mut snapshot = load(&inbox);
    assert_eq!(snapshot["id"], mirror);
    assert_eq!(snapshot["title"], "terminal");
    assert_eq!(snapshot["messages"][0]["content"], "first");
    assert!(snapshot["messages"][0]["id"]
        .as_str()
        .unwrap()
        .starts_with("cli-"));
    assert_eq!(
        snapshot["workspaceRootName"],
        home.file_name().unwrap().to_str().unwrap()
    );
    assert!(snapshot.get("workspace").is_none() && snapshot.get("providerId").is_none());
    assert!(!desktop.join("conversations/catalog.json").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&inbox).unwrap().permissions().mode() & 0o077,
            0
        );
    }
    let file = desktop.join("conversations").join(format!("{mirror}.json"));
    let catalog = desktop.join("conversations/catalog.json");
    save(&file, &snapshot);
    let mut entry = snapshot.clone();
    entry.as_object_mut().unwrap().remove("messages");
    save(&catalog, &json!([entry]));
    assert_eq!(sessions(home, "").len(), 1);
    // Simulate the desktop search mirror and prune, including a lagging
    // desktop snapshot while a newer CLI turn is appended.
    {
        let store = Store::open(&desktop.join("app.sqlite")).unwrap();
        store
            .ensure_conversation(&mirror, "terminal", None)
            .unwrap();
        store
            .replace_messages(&mirror, &store.list_messages(id, 10).unwrap())
            .unwrap();
        store.set_catalog_mirror_only(&mirror, true).unwrap();
        store
            .update_conversation_metadata(id, None, Some(true), None)
            .unwrap();
        store
            .unlist_conversations_except(std::slice::from_ref(&mirror))
            .unwrap();
    }
    invoke(cli(home).args(["resume", "--last", "--provider", "mock", "-p", "second"]));
    assert_eq!(load(&inbox)["messages"].as_array().unwrap().len(), 4);
    assert_eq!(load(&file), snapshot);
    let rows = sessions(home, "");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["messageCount"], 4);

    snapshot["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"role":"user","content":"desktop follow-up"}));
    entry["updatedAt"] = json!("2099-01-01T00:00:00.000Z");
    snapshot["updatedAt"] = entry["updatedAt"].clone();
    save(&file, &snapshot);
    // An independent desktop reply keeps its ID. A subsequent import of
    // new CLI text uses a suffixed ID so that neither side gets overwritten.
    let mut newer = load(&inbox);
    let split_id = format!("{mirror}_4");
    newer["id"] = json!(split_id);
    save(
        &desktop.join(format!("conversations/{split_id}.json")),
        &newer,
    );
    newer.as_object_mut().unwrap().remove("messages");
    save(&catalog, &json!([entry, newer]));
    assert_eq!(sessions(home, "").len(), 2);
    assert_eq!(sessions(home, "desktop follow-up")[0]["id"], mirror);
    invoke(cli(home).args(["resume", &mirror, "--provider", "mock", "-p", "third"]));
    let rows = sessions(home, "");
    let branch = rows
        .iter()
        .find(|c| c["forkedFromConversationId"] == mirror)
        .unwrap();
    assert_eq!(branch["messageCount"], 5);
    assert_eq!(load(&file), snapshot);
    assert_eq!(load(&inbox)["messages"].as_array().unwrap().len(), 4);
}

#[test]
fn companion_history_is_absent_from_sql_json_and_resume_selectors() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let desktop = data_dir(home);
    let indexed = "wb-companion-indexed";
    let json_only = "Wb-CoMpAnIoN-json";
    let rows = [indexed, json_only, "desktop-regular"].map(|id| {
        let row = json!({
            "id":id, "title":id, "updatedAt":"2026-12-30T00:00:00Z",
            "messages":[{"role":"user","content": if id == "desktop-regular" { "ordinary" } else { "private-fixture" }}]
        });
        save(&desktop.join(format!("conversations/{id}.json")), &row);
        row
    });
    let db = desktop.join("app.sqlite");
    {
        let store = Store::open(&db).unwrap();
        store
            .ensure_conversation(indexed, "private-fixture", None)
            .unwrap();
        store
            .replace_messages(
                indexed,
                &serde_json::from_value::<Vec<_>>(rows[0]["messages"].clone()).unwrap(),
            )
            .unwrap();
        store
            .set_setting(
                &format!("cli.workspace.{indexed}"),
                &json!(home.canonicalize().unwrap()),
            )
            .unwrap();
    }
    // Exercise the legacy file scan, then the current JSON catalog.
    for catalog in [false, true] {
        if catalog {
            save(&desktop.join("conversations/catalog.json"), &json!(rows));
        }
        let visible = sessions(home, "");
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0]["id"], "desktop-regular");
        assert!(sessions(home, "private-fixture").is_empty());
    }
    for selector in [indexed, json_only, "wb-companion-json", "wb-comp", "--last"] {
        let output = cli(home)
            .args(["resume", selector, "--provider", "mock", "-p", "continue"])
            .output()
            .unwrap();
        assert!(!output.status.success(), "{selector}");
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(
            error.contains("找不到会话") || error.contains("当前目录"),
            "{error}"
        );
    }
    assert_eq!(
        Store::open(&db)
            .unwrap()
            .list_messages(indexed, 10)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        load(&desktop.join(format!("conversations/{json_only}.json"))),
        rows[1]
    );
}

#[test]
fn desktop_only_history_is_searchable_and_resumed_into_a_safe_text_branch() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let desktop = data_dir(home);
    let catalog = desktop.join("conversations/catalog.json");
    let file = desktop.join("conversations/desktop-1.json");
    let mut conversation = json!({
        "id":"desktop-1","title":"已有桌面历史","updatedAt":"2026-01-01T00:00:00.000Z",
        "agentId":"private-fixture", "authMode":"auto","workspaceRootPath":"private-fixture"
    });
    save(
        &catalog,
        &json!([conversation, {"id":"../bad","updatedAt":"2026","title":"bad"}, null]),
    );
    conversation["messages"] = json!([
        {"role":"system","content":"private-fixture"},
        {"role":"user","content":"【用户附件：private-fixture】"},
        {"role":"user","content":"private-fixture","blocks":[{"kind":"attachment","previewText":"private-fixture"}]},
        {"role":"user","content":"private-fixture","blocks":[
            {"kind":"content","content":[{"type":"text","text":"多模态提问"},{"type":"image_url","image_url":{"url":"private-fixture"}}]},
            {"kind":"attachment","previewText":"private-fixture"}
        ]},
        {"role":"assistant","content":"","thinking":"private-fixture","blocks":[
            {"kind":"tool","toolRun":{"summary":"private-fixture"}},
            {"kind":"content","content":"桌面答复"}
        ]}
    ]);
    save(&file, &conversation);
    let rows = sessions(home, "多模态提问");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["messageCount"], 2);
    invoke(cli(home).args(["resume", "desk", "--provider", "mock", "-p", "继续"]));
    let rows = sessions(home, "");
    assert_eq!(rows.len(), 2);
    let branch = rows
        .iter()
        .find(|c| c["forkedFromConversationId"] == "desktop-1")
        .unwrap();
    let id = branch["id"].as_str().unwrap();
    let snapshot = load(&desktop.join(format!("cli-conversations/cli-{id}.json")));
    assert_eq!(snapshot["messages"][0]["content"], "多模态提问");
    assert_eq!(snapshot["messages"][1]["content"], "桌面答复");
    assert_eq!(snapshot["messages"].as_array().unwrap().len(), 4);
    assert!(!snapshot.to_string().contains("private-fixture"));
    assert_eq!(load(&file), conversation);
    let store = Store::open(&desktop.join("app.sqlite")).unwrap();
    assert!(store.get_conversation("desktop-1").unwrap().is_none());
    assert!(store
        .get_conversation(id)
        .unwrap()
        .unwrap()
        .agent_id
        .is_none());
}

#[cfg(unix)]
#[test]
fn an_unwritable_inbox_does_not_redirect_history_or_fail_a_completed_turn() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let desktop = data_dir(home);
    let other = home.join("unrelated");
    fs::create_dir_all(&desktop).unwrap();
    fs::create_dir_all(&other).unwrap();
    std::os::unix::fs::symlink(&other, desktop.join("cli-conversations")).unwrap();
    invoke(cli(home).args(["exec", "--provider", "mock", "one-turn"]));
    assert_eq!(sessions(home, "")[0]["messageCount"], 2);
    assert_eq!(fs::read_dir(other).unwrap().count(), 0);
}

#[test]
fn terminal_history_permission_is_explicit_and_never_exposes_provider_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let db = data_dir(home).join("app.sqlite");
    for (flag, listed, title) in [
        ("--memory", false, "normal-memory"),
        ("--memory-history", true, "with-history"),
    ] {
        invoke(cli(home).args([
            "exec",
            "--provider",
            "mock",
            flag,
            "--title",
            title,
            "hello",
        ]));
        let threads = sessions(home, title);
        assert_eq!(threads.len(), 1);
        let original = threads[0]["id"].as_str().unwrap();
        let projection = format!("cli-{original}");
        let store = Store::open(&db).unwrap();
        assert!(!store.is_catalog_listed(original).unwrap());
        assert_eq!(store.is_catalog_listed(&projection).unwrap(), listed);
        if listed {
            assert!(store.is_catalog_mirror_only(&projection).unwrap());
            let projected = store.list_messages(&projection, 10).unwrap();
            assert_eq!(projected[0].content, "hello");
            assert!(projected.iter().all(|m| m.parts.is_empty()
                && m.tool_calls.is_empty()
                && m.tool_results.is_empty()));
        }
    }
}

#[test]
fn default_memory_respects_explicit_opt_out_read_only_and_history_grants() {
    use worldbase_protocol::types::MemoryMode;
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let db = data_dir(home).join("app.sqlite");
    let mut profile = None;
    for (title, flags, setting, expected, listed) in [
        ("before-grant", vec![], false, MemoryMode::Normal, false),
        ("after-grant", vec![], true, MemoryMode::Normal, true),
        (
            "without-history",
            vec!["--no-memory-history"],
            true,
            MemoryMode::Normal,
            false,
        ),
        (
            "private-run",
            vec!["--no-memory"],
            true,
            MemoryMode::Off,
            false,
        ),
        (
            "observe-only",
            vec!["--memory-read-only"],
            true,
            MemoryMode::ReadOnly,
            false,
        ),
        ("plan-only", vec!["--plan"], true, MemoryMode::Normal, false),
    ] {
        if let Some(store) = &profile {
            let store: &std::sync::Arc<Store> = store;
            store
                .memory_settings(serde_json::from_value(json!({"cliHistory": setting})).unwrap())
                .unwrap();
        }
        let mut command = cli(home);
        command.args(["exec", "--provider", "mock", "--title", title]);
        command.args(flags);
        invoke(command.arg("我喜欢喝绿茶。"));
        let sessions = sessions(home, title);
        assert_eq!(sessions.len(), 1);
        let id = sessions[0]["id"].as_str().unwrap();
        let store = profile.get_or_insert_with(|| std::sync::Arc::new(Store::open(&db).unwrap()));
        assert_eq!(store.memory_preferences().unwrap().cli_history, setting);
        assert_eq!(store.live_memory_mode(Some(id)), expected);
        assert!(!store.is_catalog_listed(id).unwrap());
        assert_eq!(
            store.is_catalog_listed(&format!("cli-{id}")).unwrap(),
            listed,
            "{title}"
        );
        if title == "before-grant" {
            assert!(store
                .list_workspace_memories(20)
                .unwrap()
                .iter()
                .any(|e| e.summary.contains("绿茶")));
        }
        if matches!(expected, MemoryMode::Off | MemoryMode::ReadOnly) {
            invoke(cli(home).args(["resume", id, "--provider", "mock", "-p", "我喜欢喝红茶。"]));
            assert_eq!(store.live_memory_mode(Some(id)), expected);
            assert!(!store
                .list_workspace_memories(20)
                .unwrap()
                .iter()
                .any(|e| e.summary.contains("红茶")));
        }
    }
    for flags in [
        ["--no-memory", "exec", "--memory"],
        ["--memory-history", "exec", "--no-memory-history"],
    ] {
        let out = cli(home)
            .args(flags)
            .args(["--provider", "mock", "test"])
            .output()
            .unwrap();
        assert!(!out.status.success());
    }
}

#[test]
fn trace_preview_uses_the_shared_desktop_profile_without_modifying_memories() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let desktop = data_dir(home);
    let empty = invoke(cli(home).args(["memory", "organize", "preview"]));
    assert!(empty.contains("未写入") && !desktop.exists());
    let store = Store::open(&desktop.join("app.sqlite")).unwrap();
    let manual = store
        .save_workspace_memory(
            &serde_json::from_value(json!({
                "scopeType":"project","scopeId":"demo","memoryType":"step",
                "title":"常用执行链路","summary":"已完成的工具顺序: read_file -> apply_patch",
                "tags":["workflow","tools"],"details":"手动写入"
            }))
            .unwrap(),
        )
        .unwrap();
    drop(store);
    let path = desktop.join("agent-memory/memory.sqlite");
    let before = fs::read(&path).unwrap();
    let preview = |extra: &[&str]| -> Value {
        serde_json::from_str(&invoke(
            cli(home)
                .args(["memory", "organize", "preview", "--json"])
                .args(extra),
        ))
        .unwrap()
    };
    let plan = preview(&["--project", "demo"]);
    assert_eq!(plan["protected"], 1);
    assert_eq!(plan["archived"], 0);
    assert_eq!(plan["groups"], json!([]));
    assert_eq!(preview(&["--agent"])["scanned"], 0);
    assert_eq!(preview(&["--project", "other"])["scanned"], 0);
    assert_eq!(preview(&["--project", "demo"]), plan);
    let history: Value = serde_json::from_str(&invoke(
        cli(home).args(["memory", "organize", "history", "--json"]),
    ))
    .unwrap();
    assert_eq!(history["history"], json!([]));
    assert_eq!(before, fs::read(&path).unwrap());
    let token = plan["token"].as_str().unwrap();
    assert_eq!(token.len(), 64);
    let wrong_scope = cli(home)
        .args([
            "memory", "organize", "apply", "--agent", "demo", "--token", token,
        ])
        .output()
        .unwrap();
    assert!(!wrong_scope.status.success());
    assert!(String::from_utf8_lossy(&wrong_scope.stderr).contains("trace_preview_changed"));
    let noop: Value = serde_json::from_str(&invoke(cli(home).args([
        "memory",
        "organize",
        "apply",
        "--project",
        "demo",
        "--token",
        token,
        "--json",
    ])))
    .unwrap();
    assert_eq!(noop["archived"], 0);
    assert_eq!(noop["history"], json!([]));
    let listed: Value = serde_json::from_str(&invoke(cli(home).args([
        "memory",
        "常用执行链路",
        "--json",
    ])))
    .unwrap();
    assert_eq!(listed[0]["id"], manual.id);
    let escaped: Value = serde_json::from_str(&invoke(
        cli(home).args(["memory", "--json", "--", "organize"]),
    ))
    .unwrap();
    assert!(escaped.is_array());
}
