use super::rpc::protect;
use super::*;

#[test]
fn desktop_mcp_updates_override_the_normalized_snapshot() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("settings.json");
    assert_eq!(desktop_servers(dir.path())?, None);
    std::fs::write(
        &path,
        r#"{"mcpServers":[{"id":"local","enabled":false,"cwd":""}]}"#,
    )?;
    let value = desktop_servers(dir.path())?.unwrap();
    assert_eq!(value[0]["enabled"], false);
    assert!(value[0]["cwd"].is_null());
    std::fs::write(&path, r#"{"mcpServers":[]}"#)?;
    assert_eq!(desktop_servers(dir.path())?, Some(json!([])));
    std::fs::write(&path, r#"{"mcpServers":null}"#)?;
    assert!(desktop_servers(dir.path()).is_err());
    Ok(())
}

#[test]
fn terminal_views_protect_credentials_but_keep_ids_and_usage() {
    let mut value = json!({
        "providers": [{"id":"local","apiKey":"private-provider-value"}],
        "settings": {"key":"custom.access_token","value":"hidden-credential"},
        "example": "echo private-provider-value",
        "baseUrl":"https://example.invalid/v1?key=hidden-query",
        "headers": {"Custom": "hidden-key"},
        "config": {"other": "hidden-plugin-setting"},
        "env": {"UNLABELED":"hidden-variable"},
        "totalOutputTokens": 12
    });
    protect(&mut value);
    let text = value.to_string();
    assert!(!text.contains("hidden-"));
    assert!(!text.contains("private-provider-value"));
    assert_eq!(value["providers"][0]["id"], "local");
    assert_eq!(value["totalOutputTokens"], 12);
    assert!(!cell(&json!("bad\u{1b}[2J\nname"))
        .chars()
        .any(char::is_control));
}

#[test]
fn local_paths_respect_cd_and_preserve_explicit_roots() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("repo");
    std::fs::create_dir(&root)?;
    std::fs::write(root.join("notes.md"), "# Local")?;
    std::fs::write(temp.path().join("private.md"), "# External")?;
    let params = local_params(DOC_IMPORT, json!({"path":"notes.md"}), &root)?;
    assert_eq!(params["path"], json!(root.join("notes.md")));
    assert!(local_params(DOC_PARSE, json!({"path":"../private.md"}), &root).is_err());
    assert_eq!(
        local_params(WORKSPACE_LIST, json!({}), &root)?["rootPath"],
        json!(root)
    );
    let explicit = json!({"root_path":"other","filePath":"a"});
    assert_eq!(
        local_params(WORKSPACE_READ, explicit.clone(), &root)?,
        explicit
    );
    assert!(local_params(MCP_RELOAD, json!([]), &root).is_err());
    Ok(())
}

#[test]
fn discovery_routes_stateful_operations_to_the_live_transport() {
    for method in [
        CHAT_SEND,
        LAN_API_START,
        MEMORY_CONFIGURE_EMBEDDING,
        GROUP_MESSAGE,
    ] {
        assert!(ALL_METHODS.contains(&method) && needs_session(method));
    }
    for method in [
        MEMORY_INDEX_STATUS,
        PROVIDER_DETECT_PROTOCOL,
        STUDIO_GENERATE,
        SCHEDULE_RUN,
        SKILL_LIST,
    ] {
        assert!(ALL_METHODS.contains(&method) && !needs_session(method));
    }
}
