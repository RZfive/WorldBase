use anyhow::{Context, Result};
use clap::{Args, ValueEnum};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use worldbase_core::dispatcher::{self, ConnectionContext};
use worldbase_core::Hub;
use worldbase_protocol::event::EventKind;
use worldbase_protocol::method;
use worldbase_providers::{AnthropicProvider, OpenAIProvider, OpenAIResponsesProvider, Provider};

pub const DEFAULT_ALLOWED_TOOLS: &str = "read_workspace_file,write_workspace_file,edit_workspace_file,patch_workspace_file,list_workspace_files,glob_workspace,grep_workspace,run_shell_command,get_command_status,manage_todo_list";
pub const DEFAULT_API_KEY_ENV: &str = "WORLDBASE_E2E_API_KEY";
const MAX_ACTION_SUMMARY_CHARS: usize = 160;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum CodingProtocol {
    #[value(name = "openai-chat")]
    OpenAiChat,
    #[value(name = "openai-responses")]
    OpenAiResponses,
    #[value(name = "anthropic")]
    Anthropic,
}

#[derive(Clone, Debug, Args)]
pub struct CodingArgs {
    /// Workspace directory used by workspace tools
    #[arg(long, default_value = ".")]
    pub workspace: PathBuf,
    /// Prompt text
    #[arg(long, conflicts_with = "prompt_file")]
    pub prompt: Option<String>,
    /// Read prompt text from a file
    #[arg(long, conflicts_with = "prompt")]
    pub prompt_file: Option<PathBuf>,
    /// Model identifier
    #[arg(long)]
    pub model: String,
    /// Provider wire protocol
    #[arg(long, value_enum, default_value = "openai-chat")]
    pub protocol: CodingProtocol,
    /// Provider base URL
    #[arg(long)]
    pub base_url: Option<String>,
    /// Environment variable containing the provider API key
    #[arg(long, default_value = DEFAULT_API_KEY_ENV)]
    pub api_key_env: String,
    /// Directory for the isolated store, plugins and runtime data
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// strict requires confirmation, review enables automatic review (recommended), full runs local commands as your user with network and filesystem access
    #[arg(long, value_parser = crate::chat::approval_parser(), conflicts_with_all = ["auto_approve", "no_auto_approve"])]
    pub approval: Option<String>,
    /// Allow scoped unattended writes (legacy default)
    #[arg(
        long,
        default_value_t = true,
        action = clap::ArgAction::Set,
        num_args = 0..=1,
        default_missing_value = "true",
        conflicts_with = "no_auto_approve"
    )]
    pub auto_approve: bool,
    /// Disable unattended auto-approval
    #[arg(long, action = clap::ArgAction::SetTrue)]
    pub no_auto_approve: bool,
    /// Comma-separated allowed tool names
    #[arg(long, default_value = DEFAULT_ALLOWED_TOOLS)]
    pub allowed_tools: String,
    /// Require verification after edits before reporting completion.
    /// Does not add tools or grant permissions. Include coding_verify in
    /// --allowed-tools to use the detected project checks.
    #[arg(long)]
    pub require_verification: bool,
    /// Run timeout in seconds
    #[arg(long, default_value_t = 1200)]
    pub timeout_secs: u64,
    /// Also write the JSON report to this file
    #[arg(long)]
    pub output: Option<PathBuf>,
    /// Print a single compact JSON object to stdout
    #[arg(long)]
    pub json: bool,
}

impl CodingArgs {
    pub fn auto_approve_enabled(&self) -> bool {
        self.approval.is_none() && self.auto_approve && !self.no_auto_approve
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct CodingUsage {
    /// Inclusive input. Cache reads and creation are breakdowns, not additions.
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_creation: u64,
    pub cost: f64,
}

impl Default for CodingUsage {
    fn default() -> Self {
        Self {
            input: 0,
            output: 0,
            cache_read: 0,
            cache_creation: 0,
            cost: 0.0,
        }
    }
}

pub(crate) fn completion_status(stop_reason: String) -> (bool, String, Option<String>) {
    match stop_reason.as_str() {
        "length"
        | "max_tokens"
        | "budget_exceeded"
        | "reasoning_deadline_exceeded"
        | "max_duration"
        | "content_filter"
        | "aborted"
        | "blocked"
        | "partial" => {
            let error = format!("Task incomplete ({stop_reason})");
            (false, stop_reason, Some(error))
        }
        _ => (true, stop_reason, None),
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct CodingReport {
    pub done: bool,
    pub stop_reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub elapsed_ms: u64,
    pub actions: Vec<String>,
    pub usage: CodingUsage,
    pub tool_calls: usize,
    pub tool_errors: usize,
    pub requests: usize,
}

pub fn resolve_prompt(args: &CodingArgs) -> Result<String> {
    let text = if let Some(prompt) = &args.prompt {
        prompt.clone()
    } else if let Some(path) = &args.prompt_file {
        std::fs::read_to_string(path)
            .with_context(|| format!("read prompt file {}", path.display()))?
    } else {
        use std::io::Read;
        let mut buffer = String::new();
        std::io::stdin()
            .read_to_string(&mut buffer)
            .context("read prompt from stdin")?;
        buffer
    };
    anyhow::ensure!(
        !text.trim().is_empty(),
        "prompt is empty; use --prompt, --prompt-file, or stdin"
    );
    Ok(text)
}

pub fn resolve_api_key(args: &CodingArgs) -> Result<String> {
    let read = |name: &str| {
        std::env::var(name)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    if let Some(key) = read(&args.api_key_env) {
        return Ok(key);
    }
    if args.api_key_env == DEFAULT_API_KEY_ENV {
        if let Some(key) = read("OPENCODE_API_KEY") {
            return Ok(key);
        }
    }
    anyhow::bail!(
        "missing API key in environment variable {} (or OPENCODE_API_KEY)",
        args.api_key_env
    )
}

pub fn parse_allowed_tools(raw: &str) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    let tools = raw
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .filter(|name| seen.insert((*name).to_string()))
        .map(str::to_string)
        .collect::<Vec<_>>();
    anyhow::ensure!(
        !tools.is_empty(),
        "--allowed-tools must contain at least one tool name"
    );
    Ok(tools)
}

pub fn build_provider(
    protocol: CodingProtocol,
    api_key: String,
    model: String,
    base_url: Option<String>,
) -> Result<Arc<dyn Provider>> {
    match protocol {
        CodingProtocol::OpenAiChat => Ok(Arc::new(OpenAIProvider::new(api_key, model, base_url))),
        CodingProtocol::OpenAiResponses => Ok(Arc::new(OpenAIResponsesProvider::new(
            api_key, model, base_url,
        ))),
        CodingProtocol::Anthropic => {
            Ok(Arc::new(AnthropicProvider::new(api_key, model, base_url)?))
        }
    }
}

struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    fn new(primary: &str) -> Self {
        let mut secrets = Vec::new();
        let mut add = |value: &str| {
            let value = value.trim();
            if !value.is_empty() && !secrets.iter().any(|seen: &String| seen == value) {
                secrets.push(value.to_string());
            }
        };
        add(primary);
        for (name, value) in std::env::vars() {
            let upper = name.to_ascii_uppercase();
            if value.len() >= 8
                && (upper.contains("KEY")
                    || upper.contains("TOKEN")
                    || upper.contains("SECRET")
                    || upper.contains("PASSWORD"))
            {
                add(&value);
            }
        }
        secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
        Self { secrets }
    }

    fn apply(&self, text: &str) -> String {
        let mut redacted = text.to_string();
        for secret in &self.secrets {
            redacted = redacted.replace(secret, "[REDACTED]");
        }
        redacted
    }
}

fn compact_summary(text: &str, max_chars: usize) -> String {
    let single = text
        .chars()
        .map(|ch| if ch.is_whitespace() { ' ' } else { ch })
        .collect::<String>();
    let trimmed = single.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out = trimmed.chars().take(max_chars).collect::<String>();
    out.push_str("...");
    out
}

fn canonical_workspace(path: &Path) -> Result<PathBuf> {
    let canonical = path
        .canonicalize()
        .with_context(|| format!("workspace not found: {}", path.display()))?;
    anyhow::ensure!(
        canonical.is_dir(),
        "workspace is not a directory: {}",
        canonical.display()
    );
    Ok(canonical)
}

fn prepare_data_dir(dir: Option<&Path>) -> Result<PathBuf> {
    let path = match dir {
        Some(path) => path.to_path_buf(),
        None => {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            std::env::temp_dir().join(format!("worldbase-coding-{}-{nanos}", std::process::id()))
        }
    };
    std::fs::create_dir_all(&path)
        .with_context(|| format!("create data dir {}", path.display()))?;
    let path = path
        .canonicalize()
        .with_context(|| format!("canonicalize data dir {}", path.display()))?;
    std::env::set_var("WORLDBASE_HOME", &path);
    Ok(path)
}

pub async fn execute(args: &CodingArgs) -> Result<CodingReport> {
    let prompt = resolve_prompt(args)?;
    let api_key = resolve_api_key(args)?;
    let provider = build_provider(
        args.protocol,
        api_key.clone(),
        args.model.clone(),
        args.base_url.clone(),
    )?;
    run_with_provider(args, &prompt, provider, &api_key).await
}

pub async fn run_with_provider(
    args: &CodingArgs,
    prompt: &str,
    provider: Arc<dyn Provider>,
    api_key_for_redaction: &str,
) -> Result<CodingReport> {
    let workspace = canonical_workspace(&args.workspace)?;
    let workspace_root = workspace.to_string_lossy().into_owned();
    let allowed_tools = parse_allowed_tools(&args.allowed_tools)?;
    let data_dir = prepare_data_dir(args.data_dir.as_deref())?;
    let redactor = Redactor::new(api_key_for_redaction);
    let started = Instant::now();

    let store = Arc::new(worldbase_memory::Store::open(&data_dir.join("app.sqlite"))?);
    let hub = Hub::new_with_plugins_root(workspace.clone(), store, data_dir.join("plugins"))?;
    hub.set_custom_provider(provider);
    // The legacy scoped default must never opt a headless job into full auto.
    let mode = args.approval.as_deref().unwrap_or("strict");
    let ctx = ConnectionContext::new(crate::turn_capabilities(false, false, mode));

    let conversation = dispatcher::dispatch(
        &hub,
        &ctx,
        method::CONVERSATION_CREATE,
        serde_json::json!({ "title": "worldbase coding" }),
    )
    .await
    .map_err(|error| anyhow::anyhow!("{}", redactor.apply(&error.message)))?;
    let conversation_id = conversation["id"]
        .as_str()
        .context("conversation.create returned no id")?
        .to_string();

    let mut events = hub.event_tx.subscribe();
    let sent = dispatcher::dispatch(
        &hub,
        &ctx,
        method::CHAT_SEND,
        serde_json::json!({
            "conversationId": conversation_id,
            "text": prompt,
            "workspaceRoot": workspace_root,
            "allowedToolNames": allowed_tools,
            "codingMode": args.require_verification,
            "autoApprovePermissions": args.auto_approve_enabled(),
            "authMode": mode,
            "approvalIntent": prompt,
            "subagents": { "mode": "off" }
        }),
    )
    .await
    .map_err(|error| anyhow::anyhow!("{}", redactor.apply(&error.message)))?;
    let stream_id = sent["streamId"]
        .as_str()
        .or_else(|| sent["stream_id"].as_str())
        .context("chat.send returned no streamId")?
        .to_string();

    let mut actions: Vec<String> = Vec::new();
    let mut usage = CodingUsage::default();
    let mut tool_calls = 0usize;
    let mut tool_errors = 0usize;
    let mut requests = 0usize;

    enum LoopOutcome {
        Done(String),
        Error(String),
        Closed,
    }

    let timeout = Duration::from_secs(args.timeout_secs);
    let outcome = tokio::time::timeout(timeout, async {
        loop {
            let frame = match events.recv().await {
                Ok(frame) => frame,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    return LoopOutcome::Closed;
                }
            };
            if frame.stream_id != stream_id {
                continue;
            }
            match frame.kind {
                EventKind::ToolCall { name, .. } => {
                    tool_calls += 1;
                    actions.push(format!("tool_call:{}", redactor.apply(&name)));
                }
                EventKind::ToolResult {
                    name,
                    content,
                    is_error,
                    ..
                } => {
                    if is_error {
                        tool_errors += 1;
                    }
                    let status = if is_error { "error" } else { "ok" };
                    let summary =
                        compact_summary(&redactor.apply(&content), MAX_ACTION_SUMMARY_CHARS);
                    if summary.is_empty() {
                        actions.push(format!("tool_result:{}:{status}", redactor.apply(&name)));
                    } else {
                        actions.push(format!(
                            "tool_result:{}:{status}:{summary}",
                            redactor.apply(&name)
                        ));
                    }
                }
                EventKind::AssistantMessage { content, .. } => {
                    let summary =
                        compact_summary(&redactor.apply(&content), MAX_ACTION_SUMMARY_CHARS);
                    if !summary.is_empty() {
                        actions.push(format!("assistant:{summary}"));
                    }
                }
                // The core owns background review. Sending a denial here
                // would race and override its decision in --approval review.
                EventKind::PermissionRequest { review_status, .. }
                    if review_status.as_deref() == Some("reviewing") => {}
                EventKind::PermissionRequest {
                    request_id,
                    tool_name,
                    ..
                } => {
                    actions.push(format!(
                        "permission_request:{}:denied",
                        redactor.apply(&tool_name)
                    ));
                    let _ = dispatcher::dispatch(
                        &hub,
                        &ctx,
                        method::CHAT_RESPOND,
                        serde_json::json!({ "requestId": request_id, "allow": false }),
                    )
                    .await;
                }
                EventKind::HostRequest {
                    request_id,
                    request_kind,
                    ..
                } => {
                    actions.push(format!(
                        "host_request:{}:unavailable",
                        redactor.apply(&request_kind)
                    ));
                    let _ = dispatcher::dispatch(
                        &hub,
                        &ctx,
                        method::HOST_RESPOND,
                        serde_json::json!({
                            "requestId": request_id,
                            "result": { "error": "unsupported in headless worldbase coding run" }
                        }),
                    )
                    .await;
                }
                EventKind::Usage {
                    input_tokens,
                    output_tokens,
                    cache_read_tokens,
                    cache_creation_tokens,
                    input_includes_cache_read,
                    cost,
                    ..
                } => {
                    requests += 1;
                    let additional_reads = if input_includes_cache_read {
                        0
                    } else {
                        cache_read_tokens
                    };
                    usage.input = usage.input.saturating_add(
                        input_tokens
                            .saturating_add(cache_creation_tokens)
                            .saturating_add(additional_reads),
                    );
                    usage.cache_read = usage.cache_read.saturating_add(cache_read_tokens);
                    usage.cache_creation =
                        usage.cache_creation.saturating_add(cache_creation_tokens);
                    usage.output = usage.output.saturating_add(output_tokens);
                    if cost.is_finite() {
                        usage.cost += cost;
                    }
                }
                EventKind::Done { stop_reason } => {
                    return LoopOutcome::Done(redactor.apply(&stop_reason));
                }
                EventKind::Error { message } => {
                    return LoopOutcome::Error(redactor.apply(&message));
                }
                _ => {}
            }
        }
    })
    .await;

    let (done, stop_reason, error) = match outcome {
        Ok(LoopOutcome::Done(stop_reason)) => completion_status(stop_reason),
        Ok(LoopOutcome::Error(message)) => (false, "error".to_string(), Some(message)),
        Ok(LoopOutcome::Closed) => (
            false,
            "event_loss".to_string(),
            Some("event channel closed before Done or Error".to_string()),
        ),
        Err(_) => {
            let _ = dispatcher::dispatch(
                &hub,
                &ctx,
                method::CHAT_ABORT,
                serde_json::json!({ "streamId": stream_id }),
            )
            .await;
            (
                false,
                "timeout".to_string(),
                Some(format!("timed out after {} seconds", args.timeout_secs)),
            )
        }
    };

    Ok(CodingReport {
        done,
        stop_reason,
        error,
        elapsed_ms: started.elapsed().as_millis() as u64,
        actions,
        usage,
        tool_calls,
        tool_errors,
        requests,
    })
}

pub fn write_report(args: &CodingArgs, report: &CodingReport) -> Result<()> {
    let value = serde_json::to_value(report)?;
    if let Some(path) = &args.output {
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create output dir {}", parent.display()))?;
        }
        let text = if args.json {
            serde_json::to_string(&value)?
        } else {
            serde_json::to_string_pretty(&value)?
        };
        std::fs::write(path, format!("{text}\n"))
            .with_context(|| format!("write output {}", path.display()))?;
    }
    if args.json {
        println!("{}", serde_json::to_string(&value)?);
    } else if args.output.is_none() {
        println!("{}", serde_json::to_string_pretty(&value)?);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use worldbase_providers::{MockProvider, MockTurn};

    static HOME_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[test]
    fn terminal_event_does_not_imply_successful_delivery() {
        for reason in [
            "length",
            "max_tokens",
            "budget_exceeded",
            "reasoning_deadline_exceeded",
            "max_duration",
            "content_filter",
            "aborted",
            "blocked",
            "partial",
        ] {
            let (done, status, error) = completion_status(reason.to_string());
            assert!(!done && error.unwrap().contains(reason));
            assert_eq!(status, reason);
        }
        for reason in ["end_turn", "stop", "tool_use", "tool_calls"] {
            let (done, status, error) = completion_status(reason.to_string());
            assert!(done && error.is_none());
            assert_eq!(status, reason);
        }
    }

    fn write_provider() -> Arc<MockProvider> {
        let script = vec![
            MockTurn {
                text: String::new(),
                tool_calls: vec![(
                    "call-write".into(),
                    "write_workspace_file".into(),
                    json!({ "file_path": "answer.json", "content": "{\"ok\":true}" }),
                )],
                stream_in_chunks: false,
            },
            MockTurn {
                text: String::new(),
                tool_calls: vec![(
                    "call-finish".into(),
                    "finish_task".into(),
                    json!({ "status": "completed", "task_summary": "done" }),
                )],
                stream_in_chunks: false,
            },
        ];
        Arc::new(MockProvider::new("mock-model", script))
    }

    #[tokio::test]
    async fn explicit_auto_accepts_asks_without_weakening_denies_or_legacy_defaults() {
        use clap::Parser;
        let _guard = HOME_LOCK.lock().await;
        let previous_home = std::env::var_os("WORLDBASE_HOME");
        for (flags, rule, written) in [
            (&[][..], "ask", false),
            (&["--approval", "strict"][..], "ask", false),
            (&["--approval", "auto"][..], "ask", true),
            (&["--approval", "auto"][..], "deny", false),
            (&["--approval", "full"][..], "ask", true),
            (&["--approval", "full"][..], "deny", false),
        ] {
            let workspace = tempfile::tempdir().unwrap();
            let data = tempfile::tempdir().unwrap();
            worldbase_memory::Store::open(&data.path().join("app.sqlite"))
                .unwrap()
                .set_setting("permissions", &json!({"write_workspace_file":rule}))
                .unwrap();
            let cli = crate::Cli::try_parse_from(
                ["worldbase", "coding", "--model", "mock-model"]
                    .into_iter()
                    .chain(flags.iter().copied()),
            )
            .unwrap();
            let Some(crate::Commands::Coding(mut args)) = cli.command else {
                unreachable!()
            };
            args.data_dir = Some(data.path().into());
            args.workspace = workspace.path().into();
            args.timeout_secs = 10;
            let report = run_with_provider(&args, "write answer", write_provider(), "fixture")
                .await
                .unwrap();
            assert_eq!(
                workspace.path().join("answer.json").is_file(),
                written,
                "{flags:?} {rule}: {report:?}"
            );
            assert_eq!(report.tool_errors == 0, written, "{report:?}");
            assert!(
                !report
                    .actions
                    .iter()
                    .any(|a| a.starts_with("permission_request:")),
                "{report:?}"
            );
        }
        match previous_home {
            Some(value) => std::env::set_var("WORLDBASE_HOME", value),
            None => std::env::remove_var("WORLDBASE_HOME"),
        }
    }

    #[tokio::test]
    async fn mock_run_writes_workspace_and_isolates_data_dir() {
        let _guard = HOME_LOCK.lock().await;
        let previous_home = std::env::var_os("WORLDBASE_HOME");
        let workspace = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let args = CodingArgs {
            workspace: workspace.path().to_path_buf(),
            prompt: Some("write answer".into()),
            prompt_file: None,
            model: "mock-model".into(),
            protocol: CodingProtocol::OpenAiChat,
            base_url: None,
            api_key_env: DEFAULT_API_KEY_ENV.into(),
            data_dir: Some(data.path().to_path_buf()),
            approval: None,
            auto_approve: true,
            no_auto_approve: false,
            allowed_tools: DEFAULT_ALLOWED_TOOLS.into(),
            require_verification: false,
            timeout_secs: 30,
            output: None,
            json: true,
        };

        let report =
            run_with_provider(&args, "write answer", write_provider(), "test-secret-value")
                .await
                .unwrap();
        assert!(report.done);
        assert!(matches!(
            report.stop_reason.as_str(),
            "stop" | "end_turn" | "tool_use" | "tool_calls"
        ));
        assert!(report.error.is_none());
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("answer.json")).unwrap(),
            "{\"ok\":true}"
        );
        assert!(report
            .actions
            .iter()
            .any(|action| action.starts_with("tool_call:write_workspace_file")));
        assert!(report
            .actions
            .iter()
            .any(|action| action.starts_with("tool_result:write_workspace_file:ok")));
        assert!(report.tool_calls >= 1);
        assert_eq!(report.tool_errors, 0);
        assert!(report.requests >= 2);
        assert!(report.usage.input > 0);
        assert!(report.usage.output > 0);
        assert!(data.path().join("app.sqlite").exists());
        assert!(data.path().join("plugins").exists());
        assert!(!workspace.path().join(".the-world").exists());
        assert!(!workspace.path().join("app.sqlite").exists());

        match previous_home {
            Some(value) => std::env::set_var("WORLDBASE_HOME", value),
            None => std::env::remove_var("WORLDBASE_HOME"),
        }
    }

    #[test]
    fn allowed_tools_are_trimmed_and_deduplicated() {
        let tools =
            parse_allowed_tools(" read_workspace_file, ,write_workspace_file,read_workspace_file ")
                .unwrap();
        assert_eq!(tools, vec!["read_workspace_file", "write_workspace_file"]);
        assert!(parse_allowed_tools(" , ").is_err());
    }

    #[test]
    fn prompt_file_is_read_and_empty_prompt_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("prompt.txt");
        std::fs::write(&path, "do the task").unwrap();
        let mut args = CodingArgs {
            workspace: temp.path().to_path_buf(),
            prompt: None,
            prompt_file: Some(path),
            model: "m".into(),
            protocol: CodingProtocol::OpenAiChat,
            base_url: None,
            api_key_env: DEFAULT_API_KEY_ENV.into(),
            data_dir: None,
            approval: None,
            auto_approve: true,
            no_auto_approve: false,
            allowed_tools: DEFAULT_ALLOWED_TOOLS.into(),
            require_verification: false,
            timeout_secs: 1200,
            output: None,
            json: false,
        };
        assert_eq!(resolve_prompt(&args).unwrap(), "do the task");
        args.prompt_file = None;
        args.prompt = Some("   \n".into());
        assert!(resolve_prompt(&args).is_err());
    }
}
