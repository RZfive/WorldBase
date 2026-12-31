//! One live, host-authorized invocation. This is deliberately separate from
//! Tool::execute, the general exec RPC, and the sandbox profile parser.
use super::*;

struct Target {
    cwd: PathBuf,
    root: Option<PathBuf>,
    project_id: Option<String>,
}

fn target(input: &Value, services: &ToolServices) -> Result<Target> {
    anyhow::ensure!(
        cfg!(any(target_os = "macos", target_os = "linux", windows)),
        "local command execution is unavailable on this platform"
    );
    anyhow::ensure!(
        !dependencies::requested(input)
            && matches!(input.get("local_access"), None | Some(Value::Bool(_)))
            && matches!(input.get("run_as_admin"), None | Some(Value::Bool(false))),
        "local command execution cannot combine multiple grants"
    );
    let requested = match input.get("cwd") {
        None => Path::new(""),
        Some(Value::String(value)) => Path::new(value),
        _ => anyhow::bail!("cwd must be a string"),
    };
    let folders = services.folder_workspace.as_ref();
    let project = match input.get("project_id").or_else(|| input.get("project")) {
        Some(Value::String(id)) if !id.trim().is_empty() => Some(project_path(input, services)?),
        None | Some(Value::String(_)) if folders.is_none() => target_project_workspace(services)?,
        None | Some(Value::String(_)) => None,
        _ => anyhow::bail!("project_id must be a string"),
    };
    let home = || env::home_dir().context("no home directory available, specify an absolute cwd");
    let path = if requested.is_absolute() {
        requested.to_owned()
    } else if let Ok(relative) = requested.strip_prefix("~") {
        home()?.join(relative)
    } else {
        let base = match (&project, folders) {
            (Some((_, root)), _) => root.clone(),
            (_, Some(folders)) => folders.primary.clone(),
            _ => home()?,
        };
        base.join(requested)
    };
    let cwd = path
        .canonicalize()
        .with_context(|| format!("resolve cwd {}", path.display()))?;
    anyhow::ensure!(cwd.is_dir(), "cwd must be a directory");

    // A command explicitly targeting a different directory must not mark
    // the active managed project's build as up-to-date.
    let (project_id, root) = if let Some((id, root)) = project {
        let root = root.canonicalize()?;
        if cwd.starts_with(&root) {
            (Some(id), Some(root))
        } else {
            (None, None)
        }
    } else {
        let root = folders.and_then(|folders| {
            std::iter::once(&folders.primary)
                .chain(&folders.additional)
                .filter(|root| cwd.starts_with(root))
                .max_by_key(|root| root.components().count())
                .cloned()
        });
        (None, root)
    };
    Ok(Target {
        cwd,
        root,
        project_id,
    })
}

/// Resolve the exact location used by the command for approval and recheck.
pub fn native_shell_cwd(input: &Value, services: &ToolServices) -> Result<PathBuf> {
    Ok(target(input, services)?.cwd)
}

/// Caller must have approved this exact invocation for local execution.
pub async fn run_native_shell(input: Value, services: &ToolServices) -> Result<Value> {
    let target = target(&input, services)?;
    let spill_dir = services.store.data_dir().join("tool-results");
    run_managed_command(
        require_str(&input, "command")?,
        &target.cwd,
        timeout_argument(&input, "timeout_seconds", "timeout", 120, 5, 600),
        target.project_id.as_deref(),
        worldbase_exec::sandbox::Profile::Workspace,
        target.root.as_deref(),
        target
            .project_id
            .as_ref()
            .map(|_| Arc::clone(&services.projects)),
        CommandPolicy::NativeShell,
        Some(&spill_dir),
        services.abort.clone(),
    )
    .await
}

pub(super) fn program() -> Result<PathBuf> {
    #[cfg(windows)]
    {
        let system = env::var_os("SystemRoot").context("missing SystemRoot")?;
        Ok(PathBuf::from(system).join("System32/cmd.exe"))
    }
    #[cfg(not(windows))]
    Ok(PathBuf::from("/bin/sh"))
}

pub(super) fn configure(process: &mut Command, command: &str) {
    // Electron already merges the user's login PATH. Preserve that environment,
    // Git configuration and SSH agent without prepending project executables.
    process.env("GIT_TERMINAL_PROMPT", "0").kill_on_drop(true);
    #[cfg(windows)]
    // cmd.exe parses the command as one raw string, not CRT-escaped argv.
    // Keep quoted paths, commit messages and shell operators intact.
    process
        .args(["/D", "/S", "/C"])
        .raw_arg(format!("\"{command}\""))
        .creation_flags(0x08000000);
    #[cfg(not(windows))]
    process.arg("-c").arg(command);
}

pub(super) fn parse(command: &str) -> Result<ParsedCommand> {
    anyhow::ensure!(!command.trim().is_empty(), "Command must not be empty.");
    anyhow::ensure!(command.len() <= MAX_COMMAND_CHARS, "command is too long");
    anyhow::ensure!(!command.contains('\0'), "invalid command");
    // The active session has already checked the complete command. Parsing
    // here is only for build accounting. Preserve native shell syntax.
    let tokens = tokenize_command(command).unwrap_or_default();
    let base_command = tokens
        .first()
        .map(|token| normalize_command_name(token))
        .unwrap_or_default();
    Ok(ParsedCommand {
        base_command,
        tokens,
    })
}
