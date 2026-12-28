//! Run through clap and the real profile store. Every subprocess gets an
//! isolated home and explicit credentials, and never contacts a model API.
use serde_json::json;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

fn cli(dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_worldbase"));
    command
        .current_dir(dir)
        .env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("APPDATA", dir)
        .env("XDG_CONFIG_HOME", dir)
        .env("WORLDBASE_HOME", dir)
        .env_remove("WORLDBASE_CONFIG")
        .env_remove("WB_MODEL_TEST_KEY")
        .env_remove("MY_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("ANTHROPIC_BASE_URL")
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .env_remove("WORLDBASE_MODEL")
        .env_remove("RUST_LOG")
        .env("NO_COLOR", "1");
    command
}

fn invoke(command: &mut Command, input: &str, success: bool) -> String {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!text.contains("fixture-secret"), "credential exposed");
    assert_eq!(output.status.success(), success, "{text}");
    text
}

#[test]
fn desktop_and_cli_profiles_remain_independent() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let desktop = json!({"aiProviders":{
        "activeProviderId":"active", "enabledProviderIds":["active"],
        "providers":[
            {"id":"disabled","apiKey":"fixture-secret","models":["disabled-model"]},
            {"id":"active","name":"Current","models":["fast","large"],"activeModel":"fast",
             "apiKey":"fixture-secret-desktop","baseUrl":"https://example.invalid/v1",
             "detectedApiProtocol":"openai-responses"}
        ]
    }})
    .to_string();
    std::fs::write(root.join("settings.json"), &desktop).unwrap();
    let models = invoke(cli(root).arg("models"), "", true);
    assert!(
        models.contains("* active")
            && models.contains("fast")
            && models.contains("openai-responses")
    );
    assert!(!models.contains("disabled-model"));
    let new = invoke(
        cli(root).args(["models", "add", "demo", "--model", "local", "--key-stdin"]),
        "fixture-secret-cli\n",
        true,
    );
    assert!(new.contains("* demo"));
    let saved = root.join("cli-models.json");
    let contents = std::fs::read_to_string(&saved).unwrap();
    assert!(!contents.contains("fixture-secret-desktop"));
    assert!(contents.contains("fixture-secret-cli"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&saved).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let chosen = invoke(
        cli(root).args(["models", "use", "active", "large"]),
        "",
        true,
    );
    assert!(chosen
        .lines()
        .any(|line| line.contains("* active") && line.contains("large")));
    invoke(cli(root).args(["models", "remove", "active"]), "", false);
    invoke(cli(root).args(["models", "remove", "demo"]), "", true);
    assert!(!std::fs::read_to_string(saved)
        .unwrap()
        .contains("fixture-secret"));
    assert_eq!(
        std::fs::read_to_string(root.join("settings.json")).unwrap(),
        desktop
    );
}

#[test]
fn explicit_mock_is_required_without_a_key() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let error = invoke(cli(root).args(["exec", "hello"]), "", false);
    assert!(error.contains("OPENAI_API_KEY"));
    let text = invoke(
        cli(root).args(["exec", "--provider", "mock", "hello"]),
        "",
        true,
    );
    assert!(text.contains("hello"), "{text}");
    let env = invoke(
        cli(root)
            .env("OPENAI_API_KEY", "fixture-secret-env")
            .env("WORLDBASE_MODEL", "env-model")
            .arg("models"),
        "",
        true,
    );
    assert!(env.contains("env-openai") && env.contains("env-model"));
    assert!(!root.join("cli-models.json").exists());
}

#[test]
fn desktop_detection_respects_an_explicit_home() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    #[cfg(target_os = "macos")]
    let desktop = root.join("Library/Application Support/WorldBase");
    #[cfg(not(target_os = "macos"))]
    let desktop = root.join("WorldBase");
    std::fs::create_dir_all(&desktop).unwrap();
    std::fs::write(
        desktop.join("settings.json"),
        r#"{"aiApiKey":"fixture-secret-old","aiModel":"legacy-desktop"}"#,
    )
    .unwrap();
    let found = invoke(
        cli(root).env_remove("WORLDBASE_HOME").arg("models"),
        "",
        true,
    );
    assert!(found.contains("legacy-desktop"));
    let isolated = invoke(cli(root).arg("models"), "", true);
    assert!(!isolated.contains("legacy-desktop"));
}

#[test]
fn config_routes_are_login_free_and_scoped_even_with_broken_desktop_settings() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    std::fs::write(root.join("settings.json"), "{not a desktop profile").unwrap();
    let source = |id| {
        json!({
            "id":id, "protocol":"openai-responses", "model":"primary",
            "models":["primary","alternate"], "baseUrl":"https://example.invalid/v1",
            "apiKeyEnv":"WB_MODEL_TEST_KEY",
        })
    };
    for (file, id) in [
        ("providers.json", "default-file"),
        ("from-env.json", "env-file"),
        ("explicit.json", "selected-file"),
    ] {
        std::fs::write(root.join(file), source(id).to_string()).unwrap();
    }
    let run = |args: &[&str], env: bool| {
        let mut command = cli(root);
        if env {
            command.env("WORLDBASE_CONFIG", root.join("from-env.json"));
        }
        invoke(
            command
                .env("WB_MODEL_TEST_KEY", "fixture-secret-env")
                .args(args),
            "",
            true,
        )
    };
    assert!(run(&["models"], false).contains("* default-file"));
    assert!(run(&["models"], true).contains("* env-file"));
    let out = run(
        &[
            "--config",
            "explicit.json",
            "models",
            "use",
            "selected-file",
            "alternate",
        ],
        true,
    );
    assert!(out.contains("* selected-file  alternate"));
    assert!(!out.contains("env-file"));
    assert!(
        run(&["models", "--config", "explicit.json"], true).contains("* selected-file  alternate")
    );
    assert!(run(&["models"], true).contains("* env-file  primary"));
    let saved = std::fs::read_to_string(root.join("cli-models.json")).unwrap();
    assert!(!saved.contains("fixture-secret") && !saved.contains("WB_MODEL_TEST_KEY"));
    assert_eq!(
        std::fs::read_to_string(root.join("explicit.json")).unwrap(),
        source("selected-file").to_string()
    );
    assert!(invoke(
        cli(root).args(["--config", "absent.json", "models"]),
        "",
        false
    )
    .contains("absent.json"));
}

#[test]
fn external_routes_do_not_fall_through_to_desktop_or_ambient_keys() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    std::fs::write(
        root.join("settings.json"),
        json!({
            "aiApiKey":"fixture-secret-desktop", "aiModel":"desktop-not-selected"
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        root.join("providers.json"),
        json!({
            "activeProviderId":"credential-required",
            "providers":[
                {"id":"local","model":"llm","baseUrl":"http://localhost:8080/v1","noAuth":true},
                {"id":"credential-required","model":"other","apiKeyEnv":"WB_MODEL_TEST_KEY"}
            ]
        })
        .to_string(),
    )
    .unwrap();
    let models = invoke(cli(root).arg("models"), "", true);
    assert!(models.contains("apiKeyEnv") && !models.contains("desktop-not-selected"));
    let error = invoke(
        cli(root)
            .env("OPENAI_API_KEY", "fixture-secret-ambient")
            .args(["exec", "test"]),
        "",
        false,
    );
    assert!(error.contains("apiKeyEnv"));
    assert!(!root.join("cli-models.json").exists());
}

#[test]
fn template_is_private_and_never_overwrites_existing_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let path = root.join("providers.json");
    invoke(cli(root).args(["models", "init"]), "", true);
    let out = invoke(cli(root).arg("models"), "", true);
    assert!(out.contains("* local") && out.contains("本地免密"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let config =
        json!({"id":"external","apiKey":"fixture-secret-inline","model":"inline"}).to_string();
    std::fs::write(&path, &config).unwrap();
    invoke(
        cli(root).args(["models", "init", "providers.json"]),
        "",
        false,
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), config);
    let out = invoke(cli(root).args(["models", "use", "external"]), "", true);
    assert!(out.contains("* external"));
    assert!(!std::fs::read_to_string(root.join("cli-models.json"))
        .unwrap()
        .contains("fixture-secret"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(invoke(cli(root).arg("models"), "", false).contains("chmod 600"));
    }
}

#[test]
fn only_explicit_loopback_openai_chat_can_be_keyless() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let add = |url, protocol, success| {
        invoke(
            cli(root).args([
                "models",
                "add",
                "demo",
                "--model",
                "model",
                "--no-auth",
                "--base-url",
                url,
                "--protocol",
                protocol,
            ]),
            "",
            success,
        )
    };
    add("https://example.invalid/v1", "openai-chat", false);
    add("http://localhost:8811/v1", "anthropic", false);
    let ok = add("http://[::1]:8811/v1", "openai-chat", true);
    assert!(ok.contains("* demo") && ok.contains("本地免密"));
    assert!(!ok.contains("worldbase:local-no-auth"));
    let file = root.join("providers.json");
    for value in [
        json!({"id":"bad","model":"m","noAuth":true,"baseUrl":"https://example.invalid"}),
        json!({"id":"bad","model":"m","noAuth":true,"baseUrl":"http://localhost","apiKeyEnv":"WB_MODEL_TEST_KEY"}),
        json!({"id":"bad","model":"m","noAuth":true,"baseUrl":"http://localhost","protocol":"openai-responses"}),
        json!({"id":"bad","model":"m","apiKey":{ "fixture-secret": true }}),
    ] {
        std::fs::write(&file, value.to_string()).unwrap();
        invoke(cli(root).arg("models"), "", false);
    }
}
