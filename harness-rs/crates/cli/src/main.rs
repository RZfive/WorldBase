//! The terminal is a host of the same in-process harness as Electron.
mod account;
mod capabilities;
mod chat;
mod coding;
mod commands;
mod desktop;
mod profiles;
mod session;
mod terminal;
mod tui;
mod turn;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use worldbase_core::Hub;
use worldbase_project_runtime::{list_manifests, load_manifest, validate_manifest};
use worldbase_protocol::types::{AppManifest, Capabilities};

#[derive(Parser)]
#[command(
    name = "worldbase",
    version,
    about = "WorldBase · 在当前目录和智能体一起工作",
    after_help = "直接运行 worldbase 进入全屏终端，无需登录即可使用模型。\n  worldbase tui --config ./providers.json\n  worldbase models init           生成外部供应商模板\n  worldbase models                查看可用模型\n  worldbase -C ./repo \"解释代码结构\"\n  worldbase exec --json \"检查构建\"\n  worldbase resume --last          继续上次会话\n  worldbase login                 登录 Connect 在线服务（可选）"
)]
struct Cli {
    /// 选择工作目录，可放在子命令前后
    #[arg(short = 'C', long = "cd", global = true, value_name = "DIR")]
    directory: Option<PathBuf>,
    /// 指定独立数据目录，覆盖 WORLDBASE_HOME
    #[arg(long, global = true, value_name = "DIR")]
    home: Option<PathBuf>,
    /// 外部供应商 JSON 文件，覆盖 WORLDBASE_CONFIG。仅加载可信配置
    #[arg(long, global = true, value_name = "PATH")]
    config: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Commands>,
    #[command(flatten)]
    chat: chat::Args,
}

#[derive(Subcommand)]
enum Commands {
    /// 全屏终端，可带初始消息，Ctrl+P 命令面板
    Tui(chat::Args),
    /// 对话，省略消息进入交互模式
    Chat(chat::Args),
    /// 执行一轮，支持从管道读取多行提示词
    Exec(chat::Args),
    /// 立即执行任务（兼容 run --task）
    Run {
        #[arg(long)]
        task: String,
        #[command(flatten)]
        options: chat::Options,
    },
    /// 列出本机历史，可按标题或内容搜索
    Sessions {
        query: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: u32,
        #[arg(long)]
        json: bool,
    },
    /// 选择会话继续，支持 ID 前缀和 --last
    Resume {
        #[arg(conflicts_with = "last")]
        id: Option<String>,
        #[arg(long)]
        last: bool,
        #[arg(long, short = 'p')]
        prompt: Option<String>,
        #[command(flatten)]
        options: chat::Options,
    },
    /// 显示账号、模型、数据目录与工作区
    Status,
    #[command(flatten)]
    Account(account::Command),
    #[command(flatten)]
    Models(profiles::Command),
    #[command(flatten)]
    Resources(capabilities::Command),
    /// 无人值守编码/基准运行（headless coding）
    Coding(coding::CodingArgs),
    /// 受管项目列表，默认读取桌面项目目录
    Projects {
        #[arg(default_value = "ls")]
        action: String,
        #[arg(short, long)]
        workspace: Option<PathBuf>,
    },
    /// 应用能力清单
    App {
        #[command(subcommand)]
        command: AppCommand,
    },
}

#[derive(Subcommand)]
enum AppCommand {
    /// 校验 manifest 文件或项目目录
    Validate { path: PathBuf },
    /// 列出目录下的应用
    List { dir: PathBuf },
}

fn cli_capabilities(interactive: bool) -> Capabilities {
    // Keep desktop platform semantics for folder tools and AGENTS.md.
    let mut caps = Capabilities::cli();
    caps.features.retain(|feature| match feature.as_str() {
        "webview_automation" | "webhook_receiver" => false,
        "interactive" => interactive,
        _ => true,
    });
    caps
}

// Interactive chats can switch modes. Headless chats get only the selected
// policy, without advertising an interactive host or trusting arbitrary RPC.
fn turn_capabilities(interactive: bool, desktop: bool, mode: &str) -> Capabilities {
    let mut caps = if desktop {
        desktop::capabilities(interactive)
    } else {
        cli_capabilities(interactive)
    };
    if interactive || matches!(mode, "auto" | "full") {
        caps.features
            .push(worldbase_core::agent::CLI_AUTO_APPROVAL.into());
    } else if mode == "review" {
        caps.features
            .push(worldbase_core::agent::CLI_HEADLESS_REVIEW.into());
    }
    caps
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    match worldbase_exec::sandbox::run_helper() {
        Ok(Some(code)) => std::process::exit(code),
        Ok(None) => {}
        Err(error) => {
            eprintln!("worldbase · {}", terminal::clean(&format!("{error:#}")));
            return std::process::ExitCode::FAILURE;
        }
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()),
        )
        .with_ansi(terminal::color())
        .with_writer(tui::diagnostics)
        .init();
    match run(Cli::parse()).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("worldbase · {}", terminal::clean(&format!("{error:#}")));
            if error.is::<turn::Interrupted>() {
                std::process::ExitCode::from(130)
            } else {
                std::process::ExitCode::FAILURE
            }
        }
    }
}

async fn run(cli: Cli) -> Result<()> {
    use Commands::*;
    if let Some(config) = &cli.config {
        anyhow::ensure!(!config.as_os_str().is_empty(), "配置路径不能为空");
        std::env::set_var("WORLDBASE_CONFIG", std::path::absolute(config)?);
    }
    let home = cli.home.unwrap_or_else(profiles::home);
    anyhow::ensure!(!home.as_os_str().is_empty(), "数据目录不能为空");
    let home = std::path::absolute(home)?;
    std::env::set_var("WORLDBASE_HOME", &home);
    let directory = cli.directory.as_deref().unwrap_or(Path::new("."));
    let Some(mut command) = cli.command else {
        return chat::start(cli.chat, directory, false, None).await;
    };
    anyhow::ensure!(cli.chat.message.is_none(), "请将消息放在子命令后");
    let mut outer = cli.chat.options;
    match &mut command {
        Chat(args) | Exec(args) | Tui(args) => args.options.inherit(std::mem::take(&mut outer))?,
        Resume { options, .. } | Run { options, .. } => {
            options.inherit(std::mem::take(&mut outer))?
        }
        Status => {}
        _ => anyhow::ensure!(
            outer == Default::default(),
            "请将参数放在相应子命令之后，如 worldbase tools --json"
        ),
    }
    match command {
        Account(command) => account::execute(command, &home).await?,
        Models(command) => profiles::execute(&build_hub(directory).await?, command).await?,
        Resources(command) => {
            capabilities::execute(&build_hub(directory).await?, command, directory).await?
        }
        Status => {
            let root = outer.workspace.as_deref().unwrap_or(directory);
            chat::status(&*build_hub(root).await?, root, &outer)?;
        }
        Run { task, mut options } => {
            options.title.get_or_insert_with(|| "[任务]".into());
            chat::start(
                chat::Args {
                    message: Some(task),
                    options,
                },
                directory,
                true,
                None,
            )
            .await?
        }
        Sessions { query, limit, json } => {
            let store = worldbase_memory::Store::open_default()?;
            session::list(&store, query.as_deref().unwrap_or(""), limit, json)?;
        }
        Tui(mut args) => {
            args.options.tui = true;
            chat::start(args, directory, false, None).await?
        }
        Chat(args) => chat::start(args, directory, false, None).await?,
        Exec(args) => chat::start(args, directory, true, None).await?,
        Resume {
            id,
            last,
            prompt,
            options,
        } => {
            let resume = if last {
                "last".to_owned()
            } else {
                id.unwrap_or_default()
            };
            chat::start(
                chat::Args {
                    message: prompt,
                    options,
                },
                directory,
                false,
                Some(resume),
            )
            .await?
        }
        Coding(mut args) => {
            if let Some(root) = cli.directory {
                args.workspace = root;
            }
            let report = coding::execute(&args).await?;
            coding::write_report(&args, &report)?;
            if !report.done {
                anyhow::bail!(
                    "worldbase coding failed: {}",
                    report.error.as_deref().unwrap_or("unknown error")
                );
            }
        }
        Projects { action, workspace } => {
            anyhow::ensure!(
                action == "ls" || action == "list",
                "unknown projects action: {action}"
            );
            let root = workspace
                .or(cli.directory)
                .unwrap_or_else(|| home.join("projects"));
            let projects = worldbase_project_runtime::ProjectRuntime::new(root).list_projects()?;
            if projects.is_empty() {
                println!("（无项目）");
            }
            for p in projects {
                println!("{}\t{}\t{}", p.id, p.kind, terminal::clean(&p.path));
            }
        }
        App { command } => match command {
            AppCommand::Validate { path } => {
                let errors = validate_app(&path)?;
                anyhow::ensure!(errors.is_empty(), "{}", errors.join("\n"));
                println!("valid\t{}", path.display());
            }
            AppCommand::List { dir } => {
                for entry in collect_app_entries(&dir)? {
                    println!(
                        "{}\t{}\t{}\t{}",
                        entry.app_id,
                        entry.name,
                        entry.version,
                        entry.path.display()
                    );
                }
            }
        },
    }
    Ok(())
}

async fn build_hub(directory: &Path) -> Result<Arc<Hub>> {
    let folder = directory
        .canonicalize()
        .with_context(|| format!("找不到工作目录 {}", directory.display()))?;
    anyhow::ensure!(folder.is_dir(), "工作区必须是目录");
    let store = Arc::new(worldbase_memory::Store::open_default()?);
    let hub = Hub::new_with_folder_workspace(store.data_dir().join("projects"), store, folder)?;
    capabilities::restore_mcp(&hub).await?;
    Ok(hub)
}

fn manifest_path(path: &Path) -> Result<PathBuf> {
    if path.is_file() {
        return Ok(path.to_path_buf());
    }
    if path.is_dir() {
        let candidate = path.join(".worldbase/app-capabilities.json");
        if candidate.is_file() {
            return Ok(candidate);
        }
        anyhow::bail!("app manifest not found: {}", candidate.display());
    }
    anyhow::bail!("path not found: {}", path.display())
}

fn validate_app(path: &Path) -> Result<Vec<String>> {
    let manifest_path = manifest_path(path)?;
    let text = std::fs::read_to_string(&manifest_path)
        .with_context(|| format!("read app manifest {}", manifest_path.display()))?;
    let manifest: AppManifest = serde_json::from_str(&text)
        .with_context(|| format!("parse app manifest {}", manifest_path.display()))?;
    let mut errors = match validate_manifest(&manifest) {
        Ok(()) => Vec::new(),
        Err(errors) => errors,
    };
    if errors.is_empty() && path.is_dir() {
        if let Err(error) = load_manifest(path) {
            errors.push(error.to_string());
        }
    }
    Ok(errors)
}

struct AppListEntry {
    app_id: String,
    name: String,
    version: String,
    path: PathBuf,
}

fn collect_app_entries(dir: &Path) -> Result<Vec<AppListEntry>> {
    anyhow::ensure!(dir.is_dir(), "not a directory: {}", dir.display());
    Ok(list_manifests(dir)?
        .into_iter()
        .map(|(project_id, manifest)| AppListEntry {
            app_id: manifest.app.id,
            name: manifest.app.name,
            version: manifest.app.version,
            path: dir.join(project_id),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_manifest() -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": 1,
            "app": {
                "id": "worldbase.local.demo",
                "name": "Demo",
                "version": "0.1.0",
                "trustLevel": "untrusted"
            },
            "runtime": { "kind": "managed_project" },
            "capabilities": [{
                "id": "example.search",
                "operation": "example.search",
                "risk": "read",
                "inputSchema": { "type": "object" }
            }]
        })
    }

    fn write_project_manifest(root: &Path, manifest: &serde_json::Value) {
        let manifest_dir = root.join(".worldbase");
        std::fs::create_dir_all(&manifest_dir).unwrap();
        std::fs::write(
            manifest_dir.join("app-capabilities.json"),
            serde_json::to_string_pretty(manifest).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn validate_accepts_a_manifest_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("app-capabilities.json");
        std::fs::write(&path, serde_json::to_string(&valid_manifest()).unwrap()).unwrap();
        assert!(validate_app(&path).unwrap().is_empty());
    }

    #[test]
    fn validate_accepts_a_project_directory() {
        let temp = tempfile::tempdir().unwrap();
        write_project_manifest(temp.path(), &valid_manifest());
        assert!(validate_app(temp.path()).unwrap().is_empty());
    }

    #[test]
    fn validate_reports_each_manifest_error() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("app-capabilities.json");
        let invalid = serde_json::json!({
            "schemaVersion": 2,
            "app": { "id": "bad id!", "version": "" },
            "runtime": { "kind": "managed_project" },
            "capabilities": []
        });
        std::fs::write(&path, serde_json::to_string(&invalid).unwrap()).unwrap();
        let errors = validate_app(&path).unwrap();
        assert!(errors.iter().any(|error| error.contains("schemaVersion")));
        assert!(errors.iter().any(|error| error.contains("invalid app id")));
        assert!(errors.iter().any(|error| error.contains("app.version")));
        assert!(errors.iter().any(|error| error.contains("capability")));
    }

    #[test]
    fn validate_rejects_missing_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let error = validate_app(temp.path()).unwrap_err();
        assert!(error.to_string().contains("app manifest not found"));
    }

    #[test]
    fn automatic_approval_is_opt_in_and_never_advertises_a_fake_terminal() {
        use worldbase_core::agent::CLI_AUTO_APPROVAL;
        assert!(!cli_capabilities(true).has(CLI_AUTO_APPROVAL));
        assert!(!cli_capabilities(false).has(CLI_AUTO_APPROVAL));
        assert!(!turn_capabilities(false, false, "strict").has(CLI_AUTO_APPROVAL));
        assert!(turn_capabilities(true, false, "strict").has(CLI_AUTO_APPROVAL));
        assert_eq!(chat::Options::default().auth_mode(), "strict");
        for (mode, label) in [("auto", "沙箱内自动执行（兼容）"), ("full", "完全访问")]
        {
            let headless = turn_capabilities(false, false, mode);
            assert!(headless.has(CLI_AUTO_APPROVAL));
            assert!(!headless.has("interactive"));
            for sub in ["chat", "exec", "tui", "resume", "run"] {
                let mut argv = vec!["worldbase", sub, "--approval", mode];
                if sub == "run" {
                    argv.extend(["--task", "test"]);
                }
                let cli = Cli::try_parse_from(argv).unwrap();
                let opts = match cli.command.unwrap() {
                    Commands::Chat(args) | Commands::Exec(args) | Commands::Tui(args) => {
                        args.options
                    }
                    Commands::Resume { options, .. } | Commands::Run { options, .. } => options,
                    _ => unreachable!(),
                };
                assert_eq!(opts.auth_mode(), mode);
                assert_eq!(opts.mode_label(), label);
            }
        }
        for flag in [
            "--no-auto-approve",
            "--auto-approve",
            "--auto-approve=false",
        ] {
            assert!(Cli::try_parse_from([
                "worldbase",
                "coding",
                "--model",
                "m",
                "--approval",
                "auto",
                flag
            ])
            .is_err());
        }
    }

    #[test]
    fn headless_review_is_neither_auto_nor_interactive() {
        use worldbase_core::agent::{CLI_AUTO_APPROVAL, CLI_HEADLESS_REVIEW};
        for desktop in [true, false] {
            let caps = turn_capabilities(false, desktop, "review");
            assert!(caps.has(CLI_HEADLESS_REVIEW));
            assert!(!caps.has(CLI_AUTO_APPROVAL));
            assert!(!caps.has("interactive"));
            for mode in chat::APPROVAL_MODES {
                assert!(!turn_capabilities(true, desktop, mode).has(CLI_HEADLESS_REVIEW));
            }
            for mode in ["auto", "full", "strict"] {
                assert!(!turn_capabilities(false, desktop, mode).has(CLI_HEADLESS_REVIEW));
            }
        }
        assert!(!cli_capabilities(false).has(CLI_HEADLESS_REVIEW));
        for mode in chat::APPROVAL_MODES {
            let cli =
                Cli::try_parse_from(["worldbase", "coding", "--model", "m", "--approval", mode])
                    .unwrap();
            let Some(Commands::Coding(args)) = cli.command else {
                unreachable!()
            };
            assert_eq!(args.approval.as_deref(), Some(mode));
            assert!(!args.auto_approve_enabled());
        }
    }

    #[test]
    fn approval_help_lists_only_public_modes() {
        use clap::CommandFactory;
        let cli = Cli::command();
        for command in [
            &cli,
            cli.find_subcommand("exec").unwrap(),
            cli.find_subcommand("coding").unwrap(),
        ] {
            let values = command
                .get_arguments()
                .find(|arg| arg.get_id() == "approval")
                .unwrap()
                .get_possible_values();
            assert_eq!(
                values
                    .iter()
                    .filter(|v| !v.is_hide_set())
                    .map(|v| v.get_name())
                    .collect::<Vec<_>>(),
                ["strict", "review", "full"]
            );
        }
    }

    #[test]
    fn coding_cli_parses_defaults_and_overrides() {
        let cli = Cli::try_parse_from([
            "worldbase",
            "coding",
            "--prompt",
            "hello",
            "--model",
            "deepseek-v4.1-flash",
            "--workspace",
            ".",
        ])
        .unwrap();
        let Some(Commands::Coding(args)) = cli.command else {
            panic!("expected coding command");
        };
        assert_eq!(args.prompt.as_deref(), Some("hello"));
        assert_eq!(args.model, "deepseek-v4.1-flash");
        assert_eq!(args.protocol, coding::CodingProtocol::OpenAiChat);
        assert_eq!(args.api_key_env, coding::DEFAULT_API_KEY_ENV);
        assert_eq!(args.allowed_tools, coding::DEFAULT_ALLOWED_TOOLS);
        assert_eq!(args.timeout_secs, 1200);
        assert!(args.auto_approve_enabled());
        assert!(!args.json);

        let cli = Cli::try_parse_from([
            "worldbase",
            "coding",
            "--prompt",
            "hello",
            "--model",
            "m",
            "--protocol",
            "anthropic",
            "--no-auto-approve",
            "--allowed-tools",
            "read_workspace_file, run_shell_command",
            "--timeout-secs",
            "5",
            "--json",
        ])
        .unwrap();
        let Some(Commands::Coding(args)) = cli.command else {
            panic!("expected coding command");
        };
        assert_eq!(args.protocol, coding::CodingProtocol::Anthropic);
        assert!(!args.auto_approve_enabled());
        assert_eq!(args.timeout_secs, 5);
        assert!(args.json);
        assert_eq!(
            coding::parse_allowed_tools(&args.allowed_tools).unwrap(),
            vec!["read_workspace_file", "run_shell_command"]
        );
    }

    #[test]
    fn list_prints_app_identity_and_path() {
        let temp = tempfile::tempdir().unwrap();
        let alpha = temp.path().join("proj_alpha");
        let beta = temp.path().join("proj_beta");
        write_project_manifest(&alpha, &valid_manifest());
        let mut beta_manifest = valid_manifest();
        beta_manifest["app"]["id"] = serde_json::json!("worldbase.local.beta");
        beta_manifest["app"]["name"] = serde_json::json!("Beta");
        write_project_manifest(&beta, &beta_manifest);

        let entries = collect_app_entries(temp.path()).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].app_id, "worldbase.local.demo");
        assert_eq!(entries[0].name, "Demo");
        assert_eq!(entries[0].version, "0.1.0");
        assert_eq!(entries[0].path, alpha);
        assert_eq!(entries[1].app_id, "worldbase.local.beta");
        assert_eq!(entries[1].name, "Beta");
        assert_eq!(entries[1].path, beta);
    }
}
