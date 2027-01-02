//! 全栈项目运行时：Node/pnpm 探测、项目创建、依赖安装、dev server 生命周期。
//!
//! bundled Node 产物存在时优先使用（`dist/node-bin`），否则回退系统 Node；
//! 仅桌面/server 构建链接本 crate。

mod app_manifest;
mod app_rpc;
mod control;
mod preview_bridge;
mod preview_data;
mod runtime_wrapper;

pub use app_manifest::{
    list_manifests, load_manifest, manifest_hash, validate_manifest, APP_MANIFEST_RELATIVE_PATH,
    APP_REVOCATIONS_RELATIVE_PATH,
};
pub use app_rpc::{
    discover_at, invoke_at, APP_RPC_DISCOVERY_PATH, APP_RPC_INVOKE_PATH, MAX_APP_RPC_RESPONSE_BYTES,
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    env,
    ffi::OsString,
    fs,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::net::TcpStream;
use worldbase_exec::sandbox::{self, Profile};
use worldbase_protocol::types::{AppManifest, DevServerInfo, ProjectInfo, RuntimeLease};

const MAX_LOG_ENTRIES: usize = 500;
const MAX_LOG_ENTRY_BYTES: usize = 16 * 1024;
const MAX_LOG_BUFFER_BYTES: usize = 1024 * 1024;
const LAN_SERVER_PORT: u16 = 19527;
const START_READY_TIMEOUT: Duration = Duration::from_secs(15);

/// The app controls responses on its assigned port, but is not authorized
/// to send a probe, invocation body or app token to any other service.
fn loopback_client(timeout: Duration) -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()?)
}

// Host-side metadata access and cleanup must never follow a project's link.
// These are fixed runtime paths, not user-selected source files.
fn managed_path(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = root.canonicalize()?;
    for component in Path::new(relative).components() {
        let Component::Normal(name) = component else {
            anyhow::bail!("invalid managed project path");
        };
        path.push(name);
        match path.symlink_metadata() {
            Ok(metadata) => {
                anyhow::ensure!(
                    !metadata.is_symlink() && path.canonicalize()? == path,
                    "managed project path cannot be a link: {relative}"
                );
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    anyhow::ensure!(
        !sandbox::sensitive_path(&path),
        "protected managed project path"
    );
    Ok(path)
}

pub struct ProjectRuntime {
    projects_dir: PathBuf,
    servers: tokio::sync::Mutex<HashMap<String, DevServerHandle>>,
    restart_policies: Mutex<HashMap<String, String>>,
    restart_counts: Mutex<HashMap<String, u32>>,
    /// Serialize the periodic gateway recovery pass. A slow HTTP health probe
    /// must not overlap the next scheduled pass and restart the same project
    /// twice.
    gateway_health_check: tokio::sync::Mutex<()>,
    app_tokens: Mutex<HashMap<String, String>>,
    /// Serialize app-token recovery. Parallel capability calls can observe the
    /// same stale runtime; the first one restarts it while the others wait and
    /// then retry against the replacement process.
    app_token_recovery: tokio::sync::Mutex<()>,
    app_manifests: Mutex<HashMap<String, AppManifest>>,
    app_leases: Mutex<HashMap<String, RuntimeLease>>,
}

struct DevServerHandle {
    info: DevServerInfo,
    child: tokio::process::Child,
    bridge: Option<preview_bridge::Bridge>,
    sandbox: Option<(sandbox::ProcessTree, Option<sandbox::Guard>)>,
    logs: SharedLogBuffer,
    started_at: String,
    exit_code: Option<i32>,
    error: Option<String>,
    stop_requested: bool,
}

enum RuntimeCommand {
    NextDev { next_bin: PathBuf },
    Shell { command: String },
}

struct RuntimeLaunch {
    command: RuntimeCommand,
    cwd: PathBuf,
    port: u16,
    node_env: &'static str,
}

impl DevServerHandle {
    fn refresh_lifecycle(&mut self) {
        match self.child.try_wait() {
            Ok(Some(exit_status)) => self.record_exit(exit_status),
            Ok(None)
                if self
                    .bridge
                    .as_ref()
                    .is_some_and(preview_bridge::Bridge::is_finished) =>
            {
                self.error = Some("Isolated preview bridge closed unexpectedly".into());
                self.info.status = "crashed".into();
                let _ = self.child.start_kill();
            }
            Ok(None) => {}
            Err(error) => {
                self.info.status = "error".into();
                self.error = Some(format!("unable to inspect project process: {error}"));
            }
        }
    }

    fn record_exit(&mut self, exit_status: std::process::ExitStatus) {
        self.bridge = None;
        self.sandbox = None;
        self.exit_code = exit_status.code();
        self.info.status = if self.stop_requested || exit_status.success() {
            "stopped"
        } else {
            "crashed"
        }
        .into();
    }

    fn is_active(&self) -> bool {
        matches!(
            self.info.status.as_str(),
            "starting" | "running" | "stopping"
        )
    }
}

/// A runtime process log entry. Its JSON form deliberately matches Electron's
/// `{ type, text, time }` log contract.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectRuntimeLogEntry {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
    pub time: u64,
}

type SharedLogBuffer = Arc<Mutex<RuntimeLogBuffer>>;

#[derive(Default)]
struct RuntimeLogBuffer {
    entries: VecDeque<ProjectRuntimeLogEntry>,
    total_bytes: usize,
}

impl RuntimeLogBuffer {
    fn append(&mut self, kind: &str, text: String) {
        if text.is_empty() {
            return;
        }
        let text = retain_log_tail(&text, MAX_LOG_ENTRY_BYTES);
        let entry_bytes = text.len();
        self.entries.push_back(ProjectRuntimeLogEntry {
            kind: kind.into(),
            text,
            time: unix_time_millis(),
        });
        self.total_bytes += entry_bytes;
        while self.entries.len() > MAX_LOG_ENTRIES || self.total_bytes > MAX_LOG_BUFFER_BYTES {
            let Some(removed) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(removed.text.len());
        }
    }

    fn recent(&self, max_entries: usize) -> Vec<ProjectRuntimeLogEntry> {
        let skip = self.entries.len().saturating_sub(max_entries);
        self.entries.iter().skip(skip).cloned().collect()
    }
}

fn retain_log_tail(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.into();
    }

    const TRUNCATED_PREFIX: &str = "...[truncated]\n";
    let retained_bytes = max_bytes.saturating_sub(TRUNCATED_PREFIX.len());
    let mut start = text.len().saturating_sub(retained_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("{TRUNCATED_PREFIX}{}", &text[start..])
}

fn unix_time_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

async fn capture_process_output<R>(mut stream: R, kind: &'static str, logs: SharedLogBuffer)
where
    R: AsyncRead + Unpin,
{
    let mut buffer = [0u8; 4096];
    loop {
        match stream.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => {
                let text = String::from_utf8_lossy(&buffer[..read]).into_owned();
                logs.lock()
                    .expect("runtime log lock poisoned")
                    .append(kind, text.clone());
                tracing::debug!(target: "project_runtime", stream = kind, "{}", text.trim());
            }
            Err(error) => {
                tracing::debug!(target: "project_runtime", stream = kind, "process log stream ended: {error}");
                break;
            }
        }
    }
}

/// Match Electron's ProcessMonitor contract: startup succeeds only after the
/// allocated TCP port accepts connections. A short connect timeout keeps a
/// crashed process from blocking the harness for the full startup window.
async fn wait_for_port_or_exit(
    child: &mut tokio::process::Child,
    port: u16,
    timeout: Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if child.try_wait().ok().flatten().is_some() {
            return false;
        }
        if tokio::time::timeout(
            Duration::from_secs(1),
            TcpStream::connect(("127.0.0.1", port)),
        )
        .await
        .is_ok_and(|result| result.is_ok())
        {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn which(prog: &str) -> Option<PathBuf> {
    // 简易 PATH 探测（避免依赖 which crate）。`split_paths` 同时兼容
    // Unix 的 `:` 和 Windows 的 `;`，否则 Flutter/Windows fallback 会把
    // 整个 PATH 当成一个目录而永远找不到 node/pnpm。
    let path = std::env::var_os("PATH")?;
    for dir in env::split_paths(&path) {
        for candidate in runtime_binary_candidates(&dir, prog) {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn command_env_path() -> OsString {
    env::var_os("PATH").unwrap_or_default()
}

fn shell_quote(value: &str) -> String {
    if cfg!(windows) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        format!("'{}'", value.replace('\'', "'\"'\"'"))
    }
}

fn runtime_binary_candidates(root: &Path, name: &str) -> Vec<PathBuf> {
    let base = root.join(name);
    #[cfg(windows)]
    {
        if Path::new(name).extension().is_some() {
            vec![base]
        } else {
            // Node ships extensionless POSIX scripts beside Windows shims.
            // Prefer native executables or a recognised package-manager shim.
            vec![
                root.join(format!("{name}.exe")),
                root.join(format!("{name}.cmd")),
                root.join(format!("{name}.bat")),
                base,
            ]
        }
    }
    #[cfg(not(windows))]
    {
        vec![base]
    }
}

fn push_unique_path(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.iter().any(|existing| existing == &path) {
        paths.push(path);
    }
}

fn runtime_ancestor_dirs(path: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut current = path;
    loop {
        push_unique_path(&mut dirs, current.to_path_buf());
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent;
    }
    dirs
}

fn bundled_node_candidates_from(
    executable: Option<&Path>,
    current_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(executable) = executable {
        if let Some(parent) = executable.parent() {
            candidates.extend(runtime_binary_candidates(parent, "node-bin/node"));
            if let Some(grandparent) = parent.parent() {
                candidates.extend(runtime_binary_candidates(grandparent, "node-bin/node"));
            }
        }
    }
    if let Some(current_dir) = current_dir {
        candidates.extend(runtime_binary_candidates(current_dir, "dist/node-bin/node"));
        candidates.extend(runtime_binary_candidates(
            current_dir,
            "resources/node-bin/node",
        ));
        candidates.extend(runtime_binary_candidates(current_dir, "node-bin/node"));
    }
    // Keep the relative candidate as a final fallback for callers that alter
    // the process cwd between discovery and execution. Normal application
    // paths above are absolute, so wrappers never accidentally resolve this
    // path relative to a project cwd.
    candidates.extend(runtime_binary_candidates(
        Path::new("."),
        "dist/node-bin/node",
    ));
    candidates
}

fn bundled_node_candidates() -> Vec<PathBuf> {
    bundled_node_candidates_from(
        std::env::current_exe().ok().as_deref(),
        env::current_dir().ok().as_deref(),
    )
}

fn bundled_pnpm_candidates_from(
    executable: Option<&Path>,
    current_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(executable) = executable {
        if let Some(parent) = executable.parent() {
            roots.extend(runtime_ancestor_dirs(parent));
        }
    }
    if let Some(current_dir) = current_dir {
        roots.extend(runtime_ancestor_dirs(current_dir));
    }

    let mut candidates = Vec::new();
    for root in roots {
        // Development layout and the normal packaged app.asar-unpacked
        // layout. The latter is needed because pnpm is unpacked separately
        // from the Rust app-server executable by electron-builder.
        for package_root in [
            root.join("node_modules/pnpm"),
            root.join("app.asar.unpacked/node_modules/pnpm"),
            root.join("resources/app.asar.unpacked/node_modules/pnpm"),
            root.join("apps/electron/node_modules/pnpm"),
        ] {
            push_unique_path(&mut candidates, package_root.join("bin/pnpm.cjs"));
            push_unique_path(&mut candidates, package_root.join("dist/pnpm.cjs"));
        }
    }
    candidates
}

fn bundled_pnpm_candidates() -> Vec<PathBuf> {
    bundled_pnpm_candidates_from(
        std::env::current_exe().ok().as_deref(),
        env::current_dir().ok().as_deref(),
    )
}

fn bundled_pnpm_cli() -> Option<PathBuf> {
    if let Some(pnpm) = env::var_os("WORLDBASE_RUNTIME_PNPM")
        .map(PathBuf::from)
        .and_then(existing_file)
    {
        return Some(pnpm);
    }
    bundled_pnpm_candidates()
        .into_iter()
        .find_map(existing_file)
}

fn existing_file(path: PathBuf) -> Option<PathBuf> {
    if !path.is_file() {
        return None;
    }
    Some(fs::canonicalize(&path).unwrap_or(path))
}

fn paths_match(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn is_auto_bundled_node(node: &Path) -> bool {
    bundled_node_candidates()
        .into_iter()
        .any(|candidate| paths_match(node, &candidate))
}

fn runtime_wrapper_dir(node: &Path) -> Result<Option<PathBuf>> {
    runtime_wrappers(node, false)
}

fn runtime_wrappers(node: &Path, prefer_installed_managers: bool) -> Result<Option<PathBuf>> {
    let force_node_wrapper = env::var("WORLDBASE_RUNTIME_NODE_IS_ELECTRON")
        .map(|value| value == "1")
        .unwrap_or(false);
    let configured_node = env::var_os("WORLDBASE_RUNTIME_NODE")
        .map(PathBuf::from)
        .is_some_and(|path| path.is_file());
    let auto_bundled_node = is_auto_bundled_node(node);
    let pnpm_cli = bundled_pnpm_cli();
    // An explicitly configured node path must win over the host's `node`
    // binary even when the host did not provide a pnpm wrapper. Electron sets
    // this variable for its packaged runtime; keeping the same behavior for a
    // pure-Rust process also makes Flutter's command tools deterministic.
    runtime_wrapper_dir_with_options(
        node,
        force_node_wrapper,
        configured_node,
        auto_bundled_node,
        pnpm_cli,
        prefer_installed_managers,
    )
}

fn runtime_wrapper_dir_with_options(
    node: &Path,
    force_node_wrapper: bool,
    configured_node: bool,
    auto_bundled_node: bool,
    pnpm_cli: Option<PathBuf>,
    prefer_installed_managers: bool,
) -> Result<Option<PathBuf>> {
    if !force_node_wrapper && !configured_node && !auto_bundled_node && pnpm_cli.is_none() {
        return Ok(None);
    }

    // Electron keys its wrapper directory by the bundled Node/pnpm paths. A
    // PID-only directory lets concurrent projects (and concurrent tests)
    // overwrite one another's wrappers, which can leave a running child
    // pointing at a deleted temporary Node binary. Include all inputs that
    // affect the generated scripts so each runtime profile is isolated while
    // still reusing wrappers across projects in the same process.
    let mut hasher = Sha256::new();
    hasher.update(node.to_string_lossy().as_bytes());
    hasher.update([0]);
    hasher.update(
        pnpm_cli
            .as_deref()
            .map(Path::to_string_lossy)
            .unwrap_or_default()
            .as_bytes(),
    );
    hasher.update([0]);
    hasher.update([u8::from(force_node_wrapper)]);
    // An interactive build must see the requested package manager's flags,
    // lockfile semantics and local cache. Keep the bundled aliases only as
    // fallbacks. Managed installs still use the host-controlled runtime.
    let aliases = ["pnpm", "npm", "npx"]
        .into_iter()
        .filter(|name| {
            !prefer_installed_managers
                || !which(name).is_some_and(|p| {
                    p.is_absolute() && !p.components().any(|c| c.as_os_str() == "node_modules")
                })
        })
        .collect::<Vec<_>>();
    if prefer_installed_managers {
        hasher.update(b"\0command-managers\0");
        hasher.update(aliases.join(",").as_bytes());
    }
    let digest = hasher.finalize();
    let digest = format!("{digest:x}");
    // Older clients truncate their wrappers in place. Keep them out of
    // this namespace even when both clients use the same bundled Node.
    let dir = env::temp_dir().join(format!("worldbase-runtime-v2-{}", &digest[..12]));
    fs::create_dir_all(&dir)
        .with_context(|| format!("create runtime wrapper dir {}", dir.display()))?;

    #[cfg(windows)]
    {
        let node_script = dir.join("node.cmd");
        let node_prefix = if force_node_wrapper {
            "set ELECTRON_RUN_AS_NODE=1\r\n"
        } else {
            ""
        };
        runtime_wrapper::publish(
            &node_script,
            &format!("@echo off\r\n{node_prefix}\"{}\" %*\r\n", node.display()),
        )?;
        if let Some(pnpm_cli) = pnpm_cli {
            let body = format!(
                "@echo off\r\n{node_prefix}\"{}\" \"{}\" %*\r\n",
                node.display(),
                pnpm_cli.display()
            );
            for name in aliases {
                runtime_wrapper::publish(&dir.join(format!("{name}.cmd")), &body)?;
            }
        }
    }

    #[cfg(not(windows))]
    {
        let node_script = dir.join("node");
        let node_prefix = if force_node_wrapper {
            "exec env ELECTRON_RUN_AS_NODE=1"
        } else {
            "exec"
        };
        runtime_wrapper::publish(
            &node_script,
            &format!(
                "#!/bin/sh\n{node_prefix} {} \"$@\"\n",
                shell_quote(&node.display().to_string())
            ),
        )?;
        if let Some(pnpm_cli) = pnpm_cli {
            let body = format!(
                "#!/bin/sh\n{node_prefix} {} {} \"$@\"\n",
                shell_quote(&node.display().to_string()),
                shell_quote(&pnpm_cli.display().to_string())
            );
            for name in aliases {
                runtime_wrapper::publish(&dir.join(name), &body)?;
            }
        }
    }

    Ok(Some(dir))
}

fn project_data_base_url(project_id: &str) -> String {
    format!("http://127.0.0.1:{LAN_SERVER_PORT}/api/projects/{project_id}/data")
}

fn with_runtime_environment(
    command: &mut tokio::process::Command,
    node: &Path,
    project_id: &str,
    project_root: &Path,
    cwd: &Path,
    port: u16,
    node_env: &str,
) -> Result<()> {
    let mut path_entries = Vec::new();
    if let Some(wrapper_dir) = runtime_wrapper_dir(node)? {
        path_entries.push(wrapper_dir.into_os_string());
    }
    path_entries.push(cwd.join("node_modules/.bin").into_os_string());
    if cwd != project_root {
        path_entries.push(project_root.join("node_modules/.bin").into_os_string());
    }
    path_entries.extend(env::split_paths(&command_env_path()).map(|path| path.into_os_string()));
    let path = env::join_paths(path_entries).unwrap_or_default();

    command
        .env("PATH", path)
        .env("PORT", port.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .env("HOST", "127.0.0.1")
        .env("NODE_ENV", node_env)
        .env("THE_WORLD_PROJECT_ID", project_id)
        .env("THE_WORLD_PROJECT_ROOT", project_root)
        .env(
            "THE_WORLD_LAN_BASE_URL",
            format!("http://127.0.0.1:{LAN_SERVER_PORT}"),
        )
        .env(
            "THE_WORLD_RESOURCE_PROXY_BASE_URL",
            format!("http://127.0.0.1:{LAN_SERVER_PORT}/api/resource-proxy"),
        )
        .env(
            "THE_WORLD_PROJECT_DATA_BASE_URL",
            project_data_base_url(project_id),
        )
        .env(
            "THE_WORLD_SYSTEM_BASE_URL",
            format!("http://127.0.0.1:{LAN_SERVER_PORT}/api/system"),
        )
        .env(
            "NEXT_PUBLIC_THE_WORLD_LAN_BASE_URL",
            format!("http://127.0.0.1:{LAN_SERVER_PORT}"),
        )
        .env(
            "NEXT_PUBLIC_THE_WORLD_RESOURCE_PROXY_BASE_URL",
            format!("http://127.0.0.1:{LAN_SERVER_PORT}/api/resource-proxy"),
        )
        .env(
            "NEXT_PUBLIC_THE_WORLD_PROJECT_DATA_BASE_URL",
            project_data_base_url(project_id),
        )
        .env(
            "NEXT_PUBLIC_THE_WORLD_SYSTEM_BASE_URL",
            format!("http://127.0.0.1:{LAN_SERVER_PORT}/api/system"),
        );
    Ok(())
}

/// The download phase must not pick a package manager from project-local
/// node_modules/.bin, run lifecycle scripts, or load per-project credentials.
/// Compilation and preview use separate, offline profiles.
fn install_command(root: &Path, node: &Path) -> Result<tokio::process::Command> {
    for name in [
        ".npmrc",
        ".yarnrc",
        ".yarnrc.yml",
        ".pnpmfile.cjs",
        "pnpmfile.cjs",
    ] {
        match root.join(name).symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
            Ok(_) => anyhow::bail!(
                "automatic install cannot load project package manager configuration ({name})"
            ),
        }
    }
    let manager = if root.join("pnpm-lock.yaml").is_file() {
        "pnpm"
    } else if root.join("yarn.lock").is_file() {
        "yarn"
    } else {
        "npm"
    };
    anyhow::ensure!(
        !node.canonicalize()?.starts_with(root),
        "the package installer cannot use the project's Node executable"
    );
    let mut dirs = Vec::new();
    if let Some(wrapper_dir) = runtime_wrapper_dir(node)? {
        dirs.push(wrapper_dir);
    }
    dirs.extend(env::split_paths(&command_env_path()).filter(|path| {
        path.is_absolute()
            && path
                .canonicalize()
                .is_ok_and(|resolved| !resolved.starts_with(root))
    }));
    // The host wrapper maps both npm and pnpm to bundled pnpm. Call the
    // trusted script directly: a .cmd wrapper is not an executable on MXC.
    let bundled = bundled_pnpm_cli().filter(|_| manager != "yarn");
    let mut command = if let Some(cli) = bundled {
        anyhow::ensure!(
            !cli.starts_with(root),
            "refusing project-local package installer"
        );
        let mut command = tokio::process::Command::new(node);
        command.arg(cli);
        if env::var("WORLDBASE_RUNTIME_NODE_IS_ELECTRON").as_deref() == Ok("1") {
            command.env("ELECTRON_RUN_AS_NODE", "1");
        }
        command
    } else {
        let executable = dirs
            .iter()
            .flat_map(|dir| runtime_binary_candidates(dir, manager))
            .find(|path| {
                path.is_file()
                    && path
                        .canonicalize()
                        .is_ok_and(|resolved| !resolved.starts_with(root))
            })
            .with_context(|| format!("{manager} package manager not found outside this project"))?;
        tokio::process::Command::new(executable)
    };
    command
        .current_dir(root)
        .args(["install", "--ignore-scripts"])
        .env("PATH", env::join_paths(dirs)?)
        .env("CI", "true")
        .env("NPM_CONFIG_IGNORE_SCRIPTS", "true")
        .env("NPM_CONFIG_IGNORE_PNPMFILE", "true")
        .env("NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS", "false")
        .env("NPM_CONFIG_AUDIT", "false")
        .env("NPM_CONFIG_FUND", "false")
        .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
        .env("YARN_IGNORE_PATH", "1")
        .env("YARN_ENABLE_SCRIPTS", "false")
        .env("GIT_TERMINAL_PROMPT", "0");
    Ok(command)
}

/// A build can produce far more output than a tool can display. Drain both
/// pipes concurrently with the process and keep just the bounded log tail.
async fn project_output(
    mut command: tokio::process::Command,
    root: &Path,
    profile: Profile,
) -> Result<(std::process::ExitStatus, String)> {
    let _sandbox = sandbox::confine(&mut command, root, profile)?;
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("start managed project job")?;
    let tree = sandbox::ProcessTree::new(child.id());
    let logs = Arc::new(Mutex::new(RuntimeLogBuffer::default()));
    let stdout = child.stdout.take().context("project stdout unavailable")?;
    let stderr = child.stderr.take().context("project stderr unavailable")?;
    let (status, (), ()) = tokio::time::timeout(Duration::from_secs(900), async {
        tokio::join!(
            async move {
                let result = child.wait().await;
                drop(tree);
                result
            },
            capture_process_output(stdout, "stdout", logs.clone()),
            capture_process_output(stderr, "stderr", logs.clone())
        )
    })
    .await
    .context("managed project job timed out")?;
    let output = logs
        .lock()
        .expect("runtime log lock poisoned")
        .entries
        .iter()
        .map(|entry| entry.text.as_str())
        .collect();
    Ok((status?, output))
}

/// Apply the bundled-runtime environment used by short-lived command tools.
///
/// This is deliberately narrower than [`with_runtime_environment`]: command
/// tools only receive the runtime PATH and non-interactive package-manager
/// defaults before the sandbox clears inherited variables. `project_root` is used to
/// expose the root `node_modules/.bin` when the command runs from a subdir.
pub fn apply_command_runtime_environment(
    command: &mut tokio::process::Command,
    cwd: &Path,
    project_root: Option<&Path>,
) -> Result<()> {
    let project_root = project_root.unwrap_or(cwd);
    let mut path_entries = Vec::new();
    // Command tools also expose read-only utilities such as `git`, `cat`, and
    // `echo`. A Flutter installation may legitimately have no Node runtime;
    // keep those commands usable and let a Node-dependent command report the
    // normal child-process "not found" failure instead of rejecting every
    // command before spawn.
    if let Some(node) = bundled_node().or_else(|| which("node")) {
        if let Some(wrapper_dir) = runtime_wrappers(&node, true)? {
            path_entries.push(wrapper_dir.into_os_string());
        }
    }
    path_entries.push(cwd.join("node_modules/.bin").into_os_string());
    if cwd != project_root {
        path_entries.push(project_root.join("node_modules/.bin").into_os_string());
    }
    path_entries.extend(env::split_paths(&command_env_path()).map(|path| path.into_os_string()));
    let path = env::join_paths(path_entries).unwrap_or_default();

    command
        .env("PATH", path)
        .env("CI", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NPM_CONFIG_AUDIT", "false")
        .env("NPM_CONFIG_FUND", "false")
        .env("npm_config_audit", "false")
        .env("npm_config_fund", "false");
    Ok(())
}

fn extract_runtime_backend(meta: &Value) -> Option<&serde_json::Map<String, Value>> {
    meta.get("runtime")?
        .as_object()?
        .get("backend")?
        .as_object()
}

fn configured_port(backend: Option<&serde_json::Map<String, Value>>) -> Option<u16> {
    backend
        .and_then(|backend| backend.get("port"))
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0)
}

fn command_looks_like_development(command: &str) -> bool {
    command.contains(" run dev") || command.contains("next dev") || command.contains("--watch")
}

fn command_needs_node_modules(command: &str) -> bool {
    command.starts_with("npm ")
        || command.starts_with("pnpm ")
        || command.starts_with("yarn ")
        || command.contains("next ")
        || command.starts_with("npx ")
}

fn runtime_port_placeholder_for(windows: bool) -> &'static str {
    if windows {
        "%PORT%"
    } else {
        "$PORT"
    }
}

fn runtime_port_placeholder() -> &'static str {
    runtime_port_placeholder_for(cfg!(windows))
}

/// Runtime commands are persisted in project metadata and may have been
/// authored by the Electron runtime on another platform. Normalize the
/// shell-specific spelling before handing the command to `sh -c`/`cmd /C` so
/// a project remains portable between Electron and Flutter.
fn normalize_runtime_port_placeholder_for(command: &str, windows: bool) -> String {
    if windows {
        command.replace("$PORT", "%PORT%")
    } else {
        command.replace("%PORT%", "$PORT")
    }
}

fn normalize_runtime_port_placeholder(command: &str) -> String {
    normalize_runtime_port_placeholder_for(command, cfg!(windows))
}

fn package_dependencies(package: &Value) -> HashMap<String, String> {
    let mut dependencies = HashMap::new();
    for key in ["dependencies", "devDependencies"] {
        let Some(entries) = package.get(key).and_then(Value::as_object) else {
            continue;
        };
        for (name, version) in entries {
            if let Some(version) = version.as_str() {
                dependencies.insert(name.clone(), version.to_string());
            }
        }
    }
    dependencies
}

/// Infer the initial runtime command when a created project's metadata does
/// not provide one. Electron uses the same order: package start/dev scripts,
/// then common Node entry points, then the conventional server entry point.
fn default_runtime_command_for_files(files: &Map<String, Value>) -> String {
    let scripts = files
        .get("package.json")
        .and_then(Value::as_str)
        .and_then(|content| serde_json::from_str::<Value>(content).ok())
        .and_then(|package| package.get("scripts").cloned())
        .and_then(|scripts| scripts.as_object().cloned());
    if let Some(scripts) = scripts {
        if scripts.get("start").and_then(Value::as_str).is_some() {
            return "npm start".into();
        }
        if scripts.get("dev").and_then(Value::as_str).is_some() {
            return "npm run dev".into();
        }
    }
    if files.contains_key("src/server.js") && !files.contains_key("server.js") {
        return "node src/server.js".into();
    }
    if files.contains_key("app.js") && !files.contains_key("server.js") {
        return "node app.js".into();
    }
    if files.contains_key("index.js") && !files.contains_key("server.js") {
        return "node index.js".into();
    }
    "node server.js".into()
}

const NEXT_CONFIG_TEMPLATE: &str = r#"/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone'
}

module.exports = nextConfig
"#;

const NEXT_JS_LAYOUT_TEMPLATE: &str = r#"import './globals.css'

export const metadata = {
  title: 'WorldBase App',
  description: 'Generated from WorldBase base template'
}

export default function RootLayout ({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
"#;

const NEXT_TS_LAYOUT_TEMPLATE: &str = r#"import './globals.css'
import type { Metadata } from 'next'
import type { ReactNode } from 'react'

export const metadata: Metadata = {
  title: 'WorldBase App',
  description: 'Generated from WorldBase base template'
}

export default function RootLayout ({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
"#;

const NEXT_JS_PAGE_TEMPLATE: &str = r#"const highlights = [
  {
    title: 'Fast customization',
    description: 'Update this starter page with the requested modules, content, and actions.'
  },
  {
    title: 'Built-in styling',
    description: 'Global tokens and responsive layout are ready so the app does not render unstyled.'
  },
  {
    title: 'Runtime ready',
    description: 'Keep the Next.js App Router structure so build and startup stay compatible with WorldBase.'
  }
]

export default function HomePage () {
  return (
    <main className="page-shell">
      <section className="hero-card">
        <span className="eyebrow">WorldBase starter template</span>
        <h1>Start from a working Next.js baseline</h1>
        <p className="hero-copy">
          Replace this content with the requested product experience while keeping the starter structure intact.
        </p>
      </section>

      <section className="feature-grid">
        {highlights.map(item => (
          <article key={item.title} className="feature-card">
            <h2>{item.title}</h2>
            <p>{item.description}</p>
          </article>
        ))}
      </section>
    </main>
  )
}
"#;

// Keep the Rust-generated starter usable without requiring a separate CSS
// asset. This mirrors Electron's reset/tokens/responsive baseline while
// intentionally staying small enough to keep tool responses deterministic.
const NEXT_GLOBALS_CSS_TEMPLATE: &str = r#":root {
  color-scheme: light;
  --background: #f4f7fb;
  --surface: #ffffff;
  --text: #172033;
  --muted: #5f6b85;
  --border: rgba(15, 23, 42, 0.08);
  --accent: #2563eb;
}

* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; }
body {
  min-height: 100vh;
  font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  background: var(--background);
  color: var(--text);
}
a { color: inherit; text-decoration: none; }
button, input, select, textarea { font: inherit; }
.page-shell { width: min(1100px, calc(100vw - 48px)); margin: 0 auto; padding: 48px 0 72px; }
.hero-card, .feature-card { border: 1px solid var(--border); background: var(--surface); box-shadow: 0 16px 40px rgba(15, 23, 42, 0.08); }
.hero-card { padding: 32px; border-radius: 8px; }
.eyebrow { color: var(--accent); font-size: .875rem; font-weight: 700; }
.hero-card h1 { margin: 18px 0 12px; font-size: clamp(2rem, 4vw, 3.5rem); line-height: 1.05; }
.hero-copy { margin: 0; max-width: 720px; color: var(--muted); line-height: 1.7; }
.feature-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; margin-top: 24px; }
.feature-card { padding: 24px; border-radius: 8px; }
.feature-card h2 { margin: 0 0 12px; font-size: 1.05rem; }
.feature-card p { margin: 0; color: var(--muted); line-height: 1.65; }
@media (max-width: 900px) { .page-shell { width: min(100vw - 32px, 1100px); padding-top: 32px; } .feature-grid { grid-template-columns: 1fr; } }
"#;

fn is_next_config_path(path: &str) -> bool {
    matches!(
        path,
        "next.config.js" | "next.config.mjs" | "next.config.ts" | "next.config.cjs"
    )
}

fn detect_next_project_files(files: &Map<String, Value>, meta: &Map<String, Value>) -> bool {
    if meta
        .get("framework")
        .and_then(Value::as_str)
        .is_some_and(|framework| framework.eq_ignore_ascii_case("nextjs"))
        || files.keys().any(|path| is_next_config_path(path))
    {
        return true;
    }
    files
        .get("package.json")
        .and_then(Value::as_str)
        .and_then(|content| serde_json::from_str::<Value>(content).ok())
        .map(|package| package_dependencies(&package).contains_key("next"))
        .unwrap_or(false)
}

fn has_typescript_sources(files: &Map<String, Value>) -> bool {
    files
        .keys()
        .any(|path| path.ends_with(".ts") || path.ends_with(".tsx"))
}

fn app_root_for_files(files: &Map<String, Value>) -> &'static str {
    if files.keys().any(|path| path.starts_with("src/app/")) {
        "src/app"
    } else {
        "app"
    }
}

fn root_app_file(files: &Map<String, Value>, app_root: &str, base: &str) -> Option<String> {
    ["js", "jsx", "ts", "tsx"].iter().find_map(|extension| {
        let path = format!("{app_root}/{base}.{extension}");
        files.contains_key(&path).then_some(path)
    })
}

fn add_globals_import(source: &str) -> String {
    if source.contains("'./globals.css'") || source.contains("\"./globals.css\"") {
        return source.to_string();
    }
    let trimmed = source.trim_start();
    for quote in ['\'', '"'] {
        let directive = format!("{quote}use client{quote}");
        if let Some(rest) = trimmed.strip_prefix(&directive) {
            let (prefix, rest) = if let Some(rest) = rest.strip_prefix(';') {
                (format!("{directive};"), rest)
            } else {
                (directive, rest)
            };
            return format!("{prefix}\nimport './globals.css'\n\n{}", rest.trim_start());
        }
    }
    format!("import './globals.css'\n\n{trimmed}")
}

/// Apply Electron's Next.js starter invariants to a file map before it is
/// persisted. Invalid package JSON is deliberately left untouched so the
/// later install/build stage can report the same validation failure as TS.
fn apply_next_starter_template(
    files: &Map<String, Value>,
    meta: &Map<String, Value>,
    force_default: bool,
) -> (Map<String, Value>, bool) {
    let mut next_files = files.clone();
    let is_next = force_default || detect_next_project_files(files, meta);
    if !is_next {
        return (next_files, false);
    }

    let uses_typescript = has_typescript_sources(&next_files);
    let app_root = app_root_for_files(&next_files);
    let layout_path = format!(
        "{app_root}/layout.{}",
        if uses_typescript { "tsx" } else { "js" }
    );
    let page_path = format!(
        "{app_root}/page.{}",
        if uses_typescript { "tsx" } else { "js" }
    );
    let globals_path = format!("{app_root}/globals.css");

    let parsed_package = next_files
        .get("package.json")
        .and_then(Value::as_str)
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|value| value.as_object().cloned());
    let mut package = parsed_package.clone().unwrap_or_default();
    if parsed_package.is_none() && !next_files.contains_key("package.json") {
        package.insert(
            "name".into(),
            Value::String("worldbase-generated-app".into()),
        );
    }
    if parsed_package.is_some() || !next_files.contains_key("package.json") {
        package.entry("private").or_insert(Value::Bool(true));
        let mut scripts = package
            .remove("scripts")
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        scripts
            .entry("dev")
            .or_insert_with(|| Value::String("next dev".into()));
        scripts.insert("build".into(), Value::String("next build".into()));
        scripts.insert("start".into(), Value::String("next start".into()));
        package.insert("scripts".into(), Value::Object(scripts));

        let mut dependencies = package
            .remove("dependencies")
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        let mut dev_dependencies = package
            .remove("devDependencies")
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        // Electron's compatibility profile selects Next 15/React 19 on all
        // currently supported desktop Node runtimes. Keep the same ranges in
        // Rust so a switch does not produce a different lockfile graph.
        dependencies.insert("next".into(), Value::String("^15.0.0".into()));
        dependencies.insert("react".into(), Value::String("^19.0.0".into()));
        dependencies.insert("react-dom".into(), Value::String("^19.0.0".into()));
        for name in ["next", "react", "react-dom"] {
            dev_dependencies.remove(name);
        }
        if uses_typescript {
            dev_dependencies
                .entry("typescript")
                .or_insert_with(|| Value::String("^5.0.0".into()));
            dev_dependencies
                .entry("@types/node")
                .or_insert_with(|| Value::String("^20.0.0".into()));
            dev_dependencies
                .entry("@types/react")
                .or_insert_with(|| Value::String("^19.0.0".into()));
        }
        package.insert("dependencies".into(), Value::Object(dependencies));
        if dev_dependencies.is_empty() {
            package.remove("devDependencies");
        } else {
            package.insert("devDependencies".into(), Value::Object(dev_dependencies));
        }
        if let Ok(text) = serde_json::to_string_pretty(&Value::Object(package)) {
            next_files.insert("package.json".into(), Value::String(format!("{text}\n")));
        }
    } else if !next_files.contains_key("package.json") {
        // A detected Next project with no package file receives Electron's
        // generated package baseline.
        let package = json!({
            "name": "worldbase-generated-app",
            "private": true,
            "scripts": { "dev": "next dev", "build": "next build", "start": "next start" },
            "dependencies": { "next": "^15.0.0", "react": "^19.0.0", "react-dom": "^19.0.0" },
            "devDependencies": if uses_typescript { json!({ "typescript": "^5.0.0", "@types/node": "^20.0.0", "@types/react": "^19.0.0" }) } else { json!({}) }
        });
        next_files.insert(
            "package.json".into(),
            Value::String(format!(
                "{}\n",
                serde_json::to_string_pretty(&package).unwrap_or_default()
            )),
        );
    }

    if let Some(existing) = root_app_file(&next_files, app_root, "layout") {
        if let Some(source) = next_files.get(&existing).and_then(Value::as_str) {
            next_files.insert(existing, Value::String(add_globals_import(source)));
        }
    } else {
        next_files.insert(
            layout_path,
            Value::String(
                if uses_typescript {
                    NEXT_TS_LAYOUT_TEMPLATE
                } else {
                    NEXT_JS_LAYOUT_TEMPLATE
                }
                .into(),
            ),
        );
    }
    if root_app_file(&next_files, app_root, "page").is_none() {
        next_files.insert(page_path, Value::String(NEXT_JS_PAGE_TEMPLATE.into()));
    }
    next_files
        .entry(globals_path)
        .or_insert_with(|| Value::String(NEXT_GLOBALS_CSS_TEMPLATE.into()));
    if !next_files.keys().any(|path| is_next_config_path(path)) {
        next_files.insert(
            "next.config.js".into(),
            Value::String(NEXT_CONFIG_TEMPLATE.into()),
        );
    }
    (next_files, true)
}

fn replace_configured_port(
    command: &str,
    configured_port: Option<u16>,
    allocated_port: u16,
) -> String {
    let Some(configured_port) = configured_port else {
        return command.to_string();
    };
    if configured_port == allocated_port {
        return command.to_string();
    }
    let configured = configured_port.to_string();
    let placeholder = runtime_port_placeholder();
    command
        .replace(
            &format!("--port={configured}"),
            &format!("--port={placeholder}"),
        )
        .replace(
            &format!("--port {configured}"),
            &format!("--port {placeholder}"),
        )
        .replace(&format!("-p {configured}"), &format!("-p {placeholder}"))
        .replace(&format!("-p{configured}"), &format!("-p{placeholder}"))
}

impl ProjectRuntime {
    pub fn new(projects_dir: PathBuf) -> Self {
        Self {
            projects_dir,
            servers: tokio::sync::Mutex::new(Default::default()),
            restart_policies: Mutex::new(Default::default()),
            restart_counts: Mutex::new(Default::default()),
            gateway_health_check: tokio::sync::Mutex::new(()),
            app_tokens: Mutex::new(Default::default()),
            app_token_recovery: tokio::sync::Mutex::new(()),
            app_manifests: Mutex::new(Default::default()),
            app_leases: Mutex::new(Default::default()),
        }
    }

    pub fn runtime_tools(&self) -> Result<Value> {
        let node = bundled_node()
            .or_else(|| which("node"))
            .map(|p| p.display().to_string());
        let pnpm = bundled_pnpm_cli()
            .or_else(|| which("pnpm"))
            .map(|p| p.display().to_string());
        Ok(json!({
            "node": node,
            "pnpm": pnpm,
            "projects_dir": self.projects_dir.display().to_string(),
        }))
    }

    /// Resolve a managed project directory without allowing callers to escape
    /// the projects root. Electron identifies projects by a single directory
    /// name, so accepting paths here would make every project-facing tool
    /// address the wrong filesystem boundary.
    pub fn project_root(&self, project_id: &str) -> Result<PathBuf> {
        let project_id = normalize_project_id(project_id)?;
        std::fs::create_dir_all(&self.projects_dir)
            .with_context(|| format!("create projects dir {}", self.projects_dir.display()))?;
        let projects_root = self
            .projects_dir
            .canonicalize()
            .with_context(|| format!("resolve projects dir {}", self.projects_dir.display()))?;
        let requested = projects_root.join(project_id);
        let project = requested
            .canonicalize()
            .with_context(|| format!("project not found: {project_id}"))?;
        anyhow::ensure!(project.is_dir(), "project is not a directory: {project_id}");
        anyhow::ensure!(
            project == requested,
            "project path escapes projects directory"
        );
        anyhow::ensure!(
            !sandbox::sensitive_path(&project),
            "protected project directory"
        );
        Ok(project)
    }

    /// Resolve a relative path inside a managed project. Parent traversal and
    /// symlink escapes are rejected before a filesystem operation is started.
    ///
    /// This intentionally permits a not-yet-created project root. Electron's
    /// ProjectFS allows `write_project_file` to create the first file in a
    /// managed project directory, and the caller creates the missing parents
    /// after this function has established the containment boundary.
    pub fn project_path(&self, project_id: &str, relative_path: &str) -> Result<PathBuf> {
        let project_id = normalize_project_id(project_id)?;
        std::fs::create_dir_all(&self.projects_dir)
            .with_context(|| format!("create projects dir {}", self.projects_dir.display()))?;
        let projects_root = self
            .projects_dir
            .canonicalize()
            .with_context(|| format!("resolve projects dir {}", self.projects_dir.display()))?;
        let project_root = projects_root.join(project_id);
        let relative = Path::new(relative_path);
        anyhow::ensure!(
            !relative.is_absolute()
                && !relative.components().any(|component| {
                    matches!(
                        component,
                        Component::ParentDir | Component::RootDir | Component::Prefix(_)
                    )
                }),
            "project file path escapes project"
        );

        let candidate = project_root.join(relative);
        anyhow::ensure!(
            !sandbox::sensitive_path(&candidate),
            "protected project path"
        );
        let mut existing = candidate.clone();
        let mut missing = Vec::new();
        while let Err(error) = existing.symlink_metadata() {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error.into());
            }
            let Some(name) = existing.file_name().map(|name| name.to_os_string()) else {
                anyhow::bail!("invalid project file path")
            };
            missing.push(name);
            let Some(parent) = existing.parent() else {
                anyhow::bail!("invalid project file path")
            };
            existing = parent.to_path_buf();
        }

        let mut resolved = existing.canonicalize()?;
        for component in missing.iter().rev() {
            resolved.push(component);
        }
        anyhow::ensure!(
            resolved.starts_with(&project_root),
            "project file path escapes project"
        );
        anyhow::ensure!(
            !sandbox::sensitive_path(&resolved),
            "protected project path"
        );
        Ok(resolved)
    }

    /// 创建全栈项目骨架（Next.js App Router 结构，最小可运行）。
    pub async fn create_project(&self, name: &str) -> Result<ProjectInfo> {
        self.create_project_with_files(name, "fullstack", &Map::new(), Value::Null)
            .await
    }

    /// Create a managed project using the same on-disk contract consumed by
    /// Electron's ProjectFS.  The Rust harness owns the bytes and metadata;
    /// Electron can immediately list, edit, package and launch the result.
    pub async fn create_project_with_files(
        &self,
        name: &str,
        project_type: &str,
        files: &Map<String, Value>,
        meta: Value,
    ) -> Result<ProjectInfo> {
        self.create_project_with_files_and_template(name, project_type, files, meta, true)
            .await
    }

    /// Create a project at an explicit Electron-compatible directory ID. The
    /// agent-facing `create_project` tool generates this ID before calling the
    /// runtime; keeping the ID explicit prevents the runtime from silently
    /// changing it during a TS/Rust harness handoff.
    pub async fn create_project_with_id_and_files_and_template(
        &self,
        project_id: &str,
        name: &str,
        project_type: &str,
        files: &Map<String, Value>,
        meta: Value,
        default_template: bool,
    ) -> Result<ProjectInfo> {
        self.create_project_internal(
            Some(project_id),
            name,
            project_type,
            files,
            meta,
            default_template,
        )
        .await
    }

    /// Create a project with caller-provided files without implicitly adding
    /// the legacy Next.js skeleton.  Electron's `create_project` tool uses
    /// this mode for development workflows where `files` may be omitted.
    /// The explicit `default_template` switch keeps the public legacy API
    /// compatible with `create_project`, while allowing the tool contract to
    /// distinguish an empty project from a requested starter project.
    pub async fn create_project_with_files_and_template(
        &self,
        name: &str,
        project_type: &str,
        files: &Map<String, Value>,
        meta: Value,
        default_template: bool,
    ) -> Result<ProjectInfo> {
        self.create_project_internal(None, name, project_type, files, meta, default_template)
            .await
    }

    async fn create_project_internal(
        &self,
        explicit_project_id: Option<&str>,
        name: &str,
        project_type: &str,
        files: &Map<String, Value>,
        meta: Value,
        default_template: bool,
    ) -> Result<ProjectInfo> {
        let safe_name: String = name
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let safe_name = safe_name.trim_matches('-').to_string();
        let safe = explicit_project_id
            .map(str::trim)
            .filter(|project_id| !project_id.is_empty())
            .unwrap_or(&safe_name);
        anyhow::ensure!(
            !safe.is_empty(),
            "project name must contain a usable path character"
        );
        normalize_project_id(safe)?;
        let dir = self.projects_dir.join(safe);
        anyhow::ensure!(
            !sandbox::sensitive_path(&dir),
            "protected project directory"
        );
        anyhow::ensure!(!dir.exists(), "project already exists: {safe}");
        tokio::fs::create_dir_all(&dir).await?;

        let mut full_meta = meta.as_object().cloned().unwrap_or_default();
        let (prepared_files, files_are_next) =
            apply_next_starter_template(files, &full_meta, default_template && files.is_empty());
        for (relative_path, content) in &prepared_files {
            let content = content.as_str().ok_or_else(|| {
                anyhow::anyhow!("project file {relative_path:?} must be a string")
            })?;
            let target = self.project_path(safe, relative_path)?;
            let parent = target
                .parent()
                .ok_or_else(|| anyhow::anyhow!("invalid project file path: {relative_path}"))?;
            tokio::fs::create_dir_all(parent).await?;
            tokio::fs::write(target, content).await?;
        }

        full_meta.insert("id".into(), Value::String(safe.to_string()));
        full_meta
            .entry("name")
            .or_insert_with(|| Value::String(name.to_string()));
        full_meta
            .entry("type")
            .or_insert_with(|| Value::String(project_type.to_string()));
        full_meta
            .entry("createdAt")
            .or_insert_with(|| Value::String(worldbase_protocol::event::now_rfc3339()));
        if files_are_next {
            full_meta
                .entry("framework")
                .or_insert_with(|| Value::String("nextjs".into()));
        }
        let runtime = full_meta.entry("runtime").or_insert_with(|| json!({}));
        if !runtime.is_object() {
            *runtime = json!({});
        }
        let runtime = runtime.as_object_mut().expect("object inserted above");
        runtime.entry("backend").or_insert_with(|| {
            if files_are_next {
                json!({ "command": "node .next/standalone/server.js" })
            } else {
                json!({ "command": default_runtime_command_for_files(&prepared_files) })
            }
        });
        let workflow = full_meta.entry("workflow").or_insert_with(|| json!({}));
        if !workflow.is_object() {
            *workflow = json!({});
        }
        let workflow = workflow.as_object_mut().expect("object inserted above");
        workflow
            .entry("mode")
            .or_insert_with(|| Value::String("development".into()));
        workflow.entry("incremental").or_insert(Value::Bool(true));
        tokio::fs::write(
            dir.join(".world-meta.json"),
            serde_json::to_string_pretty(&Value::Object(full_meta))?,
        )
        .await?;

        Ok(ProjectInfo {
            id: safe.to_string(),
            name: name.into(),
            path: dir.display().to_string(),
            kind: if files_are_next { "nextjs" } else { "project" }.into(),
            dev_server: None,
        })
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectInfo>> {
        let mut out = Vec::new();
        if !self.projects_dir.is_dir() {
            return Ok(out);
        }
        for entry in std::fs::read_dir(&self.projects_dir)? {
            let entry = entry?;
            let path = entry.path();
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let id = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            let kind = if path.join("package.json").is_file() {
                "nextjs"
            } else {
                "project"
            };
            out.push(ProjectInfo {
                id: id.clone(),
                name: id,
                path: path.display().to_string(),
                kind: kind.into(),
                dev_server: None,
            });
        }
        out.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(out)
    }

    fn resolve_runtime_launch(
        &self,
        project_id: &str,
        project_path: &Path,
    ) -> Result<RuntimeLaunch> {
        let meta_path = managed_path(project_path, ".world-meta.json")?;
        let meta = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|contents| serde_json::from_str::<Value>(&contents).ok())
            .unwrap_or_else(|| json!({}));
        let backend = extract_runtime_backend(&meta);
        let configured_port = configured_port(backend);
        let port = pick_free_port(configured_port)?;

        let standalone_dir = project_path.join(".next/standalone");
        if standalone_dir.join("server.js").is_file() {
            return Ok(RuntimeLaunch {
                command: RuntimeCommand::Shell {
                    command: "node server.js".into(),
                },
                cwd: standalone_dir,
                port,
                node_env: "production",
            });
        }

        let configured_command = backend
            .and_then(|backend| backend.get("command"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|command| !command.is_empty());
        let cwd = backend
            .and_then(|backend| backend.get("cwd"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|cwd| !cwd.is_empty())
            .map(|cwd| self.project_path(project_id, cwd))
            .transpose()?
            .unwrap_or_else(|| project_path.to_path_buf());
        anyhow::ensure!(
            cwd.is_dir(),
            "runtime cwd is not a directory: {}",
            cwd.display()
        );

        if let Some(command) = configured_command {
            let command = replace_configured_port(command, configured_port, port);
            let command = normalize_runtime_port_placeholder(&command);
            let node_env = if command_looks_like_development(&command) {
                "development"
            } else {
                "production"
            };
            if command_needs_node_modules(&command) && !cwd.join("node_modules").is_dir() {
                anyhow::bail!("node_modules not installed; run install first");
            }
            return Ok(RuntimeLaunch {
                command: RuntimeCommand::Shell { command },
                cwd,
                port,
                node_env,
            });
        }

        let package_json = managed_path(project_path, "package.json")?;
        if package_json.is_file() {
            let package: Value = serde_json::from_str(&fs::read_to_string(&package_json)?)
                .context("parse project package.json")?;
            let next_bin = project_path.join("node_modules/.bin/next");
            let dependencies = package_dependencies(&package);
            if dependencies.contains_key("next") {
                anyhow::ensure!(next_bin.is_file(), "next not installed; run install first");
                return Ok(RuntimeLaunch {
                    command: RuntimeCommand::NextDev { next_bin },
                    cwd: project_path.to_path_buf(),
                    port,
                    node_env: "development",
                });
            }
            let scripts = package
                .get("scripts")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let command = if scripts.contains_key("start") {
                "npm start"
            } else if scripts.contains_key("dev") {
                "npm run dev"
            } else {
                ""
            };
            if !command.is_empty() {
                anyhow::ensure!(
                    project_path.join("node_modules").is_dir(),
                    "node_modules not installed; run install first"
                );
                return Ok(RuntimeLaunch {
                    command: RuntimeCommand::Shell {
                        command: command.into(),
                    },
                    cwd: project_path.to_path_buf(),
                    port,
                    node_env: if command_looks_like_development(command) {
                        "development"
                    } else {
                        "production"
                    },
                });
            }
        }

        for entry in ["server.js", "index.js", "app.js"] {
            if project_path.join(entry).is_file() {
                return Ok(RuntimeLaunch {
                    command: RuntimeCommand::Shell {
                        command: format!("node {entry}"),
                    },
                    cwd: project_path.to_path_buf(),
                    port,
                    node_env: "development",
                });
            }
        }
        if project_path.join("index.html").is_file() {
            return Ok(RuntimeLaunch {
                command: RuntimeCommand::Shell {
                    command: format!(
                        "npx --no-install http-server . -a 127.0.0.1 -p {} -c-1",
                        runtime_port_placeholder()
                    ),
                },
                cwd: project_path.to_path_buf(),
                port,
                node_env: "development",
            });
        }

        anyhow::bail!("project has no runnable runtime backend: {project_id}")
    }

    /// Install a managed project's dependencies using the same package-manager
    /// surface exposed to a packaged Electron runtime. The wrapper directory
    /// makes `npm`/`pnpm` resolve to Electron's bundled pnpm when supplied by
    /// the host, while development builds continue to work with system tools.
    pub async fn install(&self, project_path: &Path) -> Result<String> {
        let node = bundled_node()
            .or_else(|| which("node"))
            .context("node runtime not found")?;
        let project_id = project_path
            .file_name()
            .and_then(|name| name.to_str())
            .context("invalid managed project path")?;
        let root = self.project_root(project_id)?;
        anyhow::ensure!(
            project_path.canonicalize()? == root,
            "invalid dependency installation root"
        );
        let command = install_command(&root, &node)?;
        let (status, output) = project_output(command, &root, Profile::Install).await?;
        let log = format!("exit={}\n{output}", status.code().unwrap_or(-1));
        anyhow::ensure!(status.success(), "dependency install failed: {log}");
        Ok(log)
    }

    /// Start a dev server and retain its lifecycle state plus bounded process
    /// output. A stopped/crashed handle remains available for status and log
    /// inspection until the next start for that project replaces it.
    pub async fn start_dev(&self, project_id: &str) -> Result<DevServerInfo> {
        let mut servers = self.servers.lock().await;
        if let Some(handle) = servers.get_mut(project_id) {
            handle.refresh_lifecycle();
            if handle.is_active() {
                return Ok(handle.info.clone());
            }
        }
        // Preserve completed process logs until a deliberate new start, then
        // replace the old handle with the new server lifecycle.
        servers.remove(project_id);

        let project_path = self.project_root(project_id)?;
        let node = bundled_node()
            .or_else(|| which("node"))
            .context("node runtime not found")?;

        // A read-only API call, health recovery or restart can reach this
        // path. None of these grants permission to download packages.
        let package_json = managed_path(&project_path, "package.json")?;
        let standalone_server = managed_path(&project_path, ".next/standalone/server.js")?;
        let is_next_project = control::is_next_project(&project_path);
        if package_json.is_file() && !standalone_server.is_file() {
            if !project_path.join("node_modules").is_dir() {
                let package: Value = serde_json::from_str(&fs::read_to_string(&package_json)?)?;
                anyhow::ensure!(
                    package_dependencies(&package).is_empty(),
                    "dependencies missing for {project_id}; request approval to install or rebuild first"
                );
            }
            if is_next_project {
                control::ensure_next_standalone_config(&project_path)?;
                let build = self.build_project_for_ui(project_id).await?;
                let built = build
                    .get("success")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    && standalone_server.is_file();
                if !built {
                    let output = build
                        .get("output")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let error = build
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Next.js standalone build failed before start");
                    anyhow::bail!(
                        "Next.js standalone build failed before start: {error}{}",
                        if output.is_empty() {
                            String::new()
                        } else {
                            format!("\n{output}")
                        }
                    );
                }
            }
        }
        let launch = self.resolve_runtime_launch(project_id, &project_path)?;
        let mut command = match &launch.command {
            RuntimeCommand::NextDev { next_bin } => {
                let mut command = tokio::process::Command::new(&node);
                command
                    .arg(next_bin)
                    .arg("dev")
                    .args(["--hostname", "127.0.0.1"])
                    .arg("-p")
                    .arg(launch.port.to_string());
                command
            }
            RuntimeCommand::Shell { command } => {
                #[cfg(windows)]
                let command_process = {
                    let mut command_process = tokio::process::Command::new("cmd");
                    command_process.arg("/C").arg(command);
                    command_process
                };
                #[cfg(not(windows))]
                let command_process = {
                    let mut command_process = tokio::process::Command::new("/bin/sh");
                    command_process.arg("-c").arg(command);
                    command_process
                };
                command_process
            }
        };
        let full_access = has_full_access(&project_path);
        let listener = if !full_access && cfg!(any(target_os = "linux", windows)) {
            Some(preview_bridge::prepare(&node, &mut command, launch.port).await?)
        } else {
            None
        };
        command.current_dir(&launch.cwd);
        with_runtime_environment(
            &mut command,
            &node,
            project_id,
            &project_path,
            &launch.cwd,
            launch.port,
            launch.node_env,
        )?;
        // App tokens are scoped to this ProjectRuntime instance. Issue one
        // before every managed-app spawn, regardless of whether the caller is
        // the capability bridge, the project lifecycle tools, or the UI.
        // Otherwise a process started outside ensure_app_ready can run without
        // WORLDBASE_APP_TOKEN and reject the host's first capability call.
        if let Some(manifest) = self.app_manifest(project_id).ok().flatten() {
            let token = self.ensure_app_token(project_id)?;
            let app_id = if manifest.app.id.trim().is_empty() {
                project_id.to_string()
            } else {
                manifest.app.id
            };
            command
                .env("WORLDBASE_APP_TOKEN", token)
                .env("WORLDBASE_APP_ID", app_id);
        }
        let sandbox = if full_access {
            None
        } else {
            Some(preview_data::confine(&mut command, &project_path, launch.port)?)
        };
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            // Never inherit the host's NDJSON control pipe.
            .stdin(if listener.is_some() {
                std::process::Stdio::piped()
            } else {
                std::process::Stdio::null()
            })
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .with_context(|| format!("spawn project runtime for {project_id}"))?;
        let pid = child.id();
        let tree = sandbox::ProcessTree::new(pid);
        let logs = Arc::new(Mutex::new(RuntimeLogBuffer::default()));
        let bridge = listener
            .map(|socket| preview_bridge::Bridge::start(socket, &mut child, Arc::clone(&logs)))
            .transpose()?;
        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(capture_process_output(stdout, "stdout", Arc::clone(&logs)));
        }
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(capture_process_output(stderr, "stderr", Arc::clone(&logs)));
        }

        let info = DevServerInfo {
            port: launch.port,
            url: format!("http://127.0.0.1:{}", launch.port),
            status: "starting".into(),
            pid,
        };
        servers.insert(
            project_id.to_string(),
            DevServerHandle {
                info: info.clone(),
                child,
                bridge,
                sandbox: Some((tree, sandbox)),
                logs,
                started_at: worldbase_protocol::event::now_rfc3339(),
                exit_code: None,
                error: None,
                stop_requested: false,
            },
        );

        let ready = if let Some(handle) = servers.get_mut(project_id) {
            if let Some(bridge) = &mut handle.bridge {
                // A host-side connect alone would only probe our own listener.
                matches!(
                    tokio::time::timeout(START_READY_TIMEOUT, &mut bridge.ready).await,
                    Ok(Ok(()))
                )
            } else {
                wait_for_port_or_exit(&mut handle.child, info.port, START_READY_TIMEOUT).await
            }
        } else {
            false
        };
        if ready {
            if let Some(handle) = servers.get_mut(project_id) {
                handle.refresh_lifecycle();
                if handle.is_active() {
                    handle.info.status = "running".into();
                    return Ok(handle.info.clone());
                }
                let logs = handle
                    .logs
                    .lock()
                    .expect("runtime log lock poisoned")
                    .recent(40)
                    .into_iter()
                    .map(|entry| entry.text)
                    .collect::<Vec<_>>()
                    .join("\n");
                anyhow::bail!(
                    "Project process terminated before ready.{}",
                    if logs.is_empty() {
                        String::new()
                    } else {
                        format!("\n{logs}")
                    }
                );
            }
        }

        // Keep startup failure recoverable and deterministic. The TS runtime
        // stops a process that never opens its port and includes recent logs
        // in the error surfaced to the model.
        if let Some(handle) = servers.get_mut(project_id) {
            if handle.bridge.is_some() {
                handle.logs.lock().expect("runtime log lock poisoned").append(
                    "stderr", "Isolated preview could not reach the assigned service. On Windows the project must use a Node listener on PORT.".into(),
                );
            }
            handle.refresh_lifecycle();
            let already_stopped = !handle.is_active();
            if !already_stopped {
                handle.stop_requested = true;
                handle.info.status = "stopping".into();
                let _ = handle.child.start_kill();
                if let Ok(status) = handle.child.wait().await {
                    handle.record_exit(status);
                }
                handle.info.status = "stopped".into();
            }
            let logs = handle
                .logs
                .lock()
                .expect("runtime log lock poisoned")
                .recent(40)
                .into_iter()
                .map(|entry| entry.text)
                .collect::<Vec<_>>()
                .join("\n");
            anyhow::bail!(
                "Project did not become ready on port {} within {} seconds.{}",
                info.port,
                START_READY_TIMEOUT.as_secs(),
                if logs.is_empty() {
                    String::new()
                } else {
                    format!("\n{logs}")
                }
            );
        }
        anyhow::bail!("Project process disappeared before becoming ready")
    }

    pub async fn stop_dev(&self, project_id: &str) -> Result<bool> {
        let mut servers = self.servers.lock().await;
        let Some(handle) = servers.get_mut(project_id) else {
            return Ok(false);
        };
        handle.refresh_lifecycle();
        if !handle.is_active() {
            return Ok(false);
        }

        handle.stop_requested = true;
        handle.info.status = "stopping".into();
        if let Err(error) = handle.child.start_kill() {
            handle.refresh_lifecycle();
            if handle.is_active() {
                handle.info.status = "error".into();
                handle.error = Some(format!("unable to stop project process: {error}"));
                return Err(error).context("stop project dev server");
            }
            return Ok(true);
        }
        match handle.child.wait().await {
            Ok(exit_status) => handle.record_exit(exit_status),
            Err(error) => {
                handle.info.status = "error".into();
                handle.error = Some(format!("unable to wait for project process: {error}"));
                return Err(error).context("wait for project dev server to stop");
            }
        }
        Ok(true)
    }

    pub async fn status(&self, project_id: &str) -> Result<Value> {
        let snapshot = {
            let mut servers = self.servers.lock().await;
            let Some(handle) = servers.get_mut(project_id) else {
                return Ok(json!({
                    "project": project_id,
                    "project_id": project_id,
                    "projectId": project_id,
                    "status": "not_started",
                    "running": false,
                    "alive": false,
                    "healthy": false,
                }));
            };
            handle.refresh_lifecycle();
            RuntimeStatusSnapshot::from_handle(handle)
        };

        let healthy = if snapshot.active {
            loopback_client(Duration::from_secs(2))?
                .get(format!("http://127.0.0.1:{}/", snapshot.info.port))
                .send()
                .await
                .is_ok()
        } else {
            false
        };

        // Reap an exit that happened during the health probe as well. This
        // avoids reporting a stale `starting` state for a process that died
        // between the initial inspection and the HTTP request.
        let snapshot = {
            let mut servers = self.servers.lock().await;
            match servers.get_mut(project_id) {
                Some(handle) if handle.info.pid == snapshot.info.pid => {
                    handle.refresh_lifecycle();
                    if healthy && handle.info.status == "starting" && handle.is_active() {
                        handle.info.status = "running".into();
                    }
                    RuntimeStatusSnapshot::from_handle(handle)
                }
                _ => snapshot,
            }
        };

        let healthy = healthy && snapshot.active;
        let url = snapshot.active.then(|| snapshot.info.url.clone());
        Ok(json!({
            "project": project_id,
            "project_id": project_id,
            "projectId": project_id,
            "status": snapshot.info.status,
            "running": snapshot.info.status == "running",
            "alive": snapshot.active,
            "port": snapshot.info.port,
            "url": url,
            "pid": snapshot.info.pid,
            "started_at": snapshot.started_at,
            "startedAt": snapshot.started_at,
            "exit_code": snapshot.exit_code,
            "exitCode": snapshot.exit_code,
            "error": snapshot.error,
            "healthy": healthy,
            "log_count": snapshot.log_count,
        }))
    }

    /// A cold-start hint only. Never wait behind a launch, refresh a child,
    /// probe HTTP or infer that a server is ready from its presence here.
    pub fn server_known_stopped(&self, project_id: &str) -> bool {
        self.servers.try_lock().is_ok_and(|servers| {
            servers
                .get(project_id)
                .is_none_or(|handle| handle.info.status == "stopped")
        })
    }

    /// Read only the managed process lifecycle for a task list. Avoid issuing
    /// a health-check request to every app on every phone refresh.
    pub async fn process_states(&self) -> HashMap<String, String> {
        self.servers
            .lock()
            .await
            .iter_mut()
            .map(|(id, server)| {
                server.refresh_lifecycle();
                (id.clone(), server.info.status.clone())
            })
            .collect()
    }

    /// Return recent buffered process output in chronological order. Buffering
    /// is per runtime process and is intentionally retained after it exits so
    /// callers can diagnose a failed startup.
    pub async fn logs(&self, project_id: &str, max_entries: usize) -> Vec<ProjectRuntimeLogEntry> {
        let logs = {
            let servers = self.servers.lock().await;
            servers
                .get(project_id)
                .map(|handle| Arc::clone(&handle.logs))
        };
        logs.map(|logs| {
            logs.lock()
                .expect("runtime log lock poisoned")
                .recent(max_entries)
        })
        .unwrap_or_default()
    }

    /// Append a browser-side runtime message to the project selected by its
    /// local dev-server port. Electron console events carry the page URL, not
    /// a project id, so this lookup keeps the log buffer owned by Rust.
    pub async fn append_external_log_by_port(
        &self,
        port: u16,
        kind: &str,
        text: &str,
    ) -> Result<Option<String>> {
        anyhow::ensure!(
            matches!(kind, "stdout" | "stderr"),
            "invalid project log kind: {kind}"
        );
        let matching = {
            let servers = self.servers.lock().await;
            servers.iter().find_map(|(project_id, handle)| {
                (handle.info.port == port).then(|| (project_id.clone(), Arc::clone(&handle.logs)))
            })
        };
        let Some((project_id, logs)) = matching else {
            return Ok(None);
        };
        logs.lock()
            .expect("runtime log lock poisoned")
            .append(kind, text.to_string());
        Ok(Some(project_id))
    }
}

struct RuntimeStatusSnapshot {
    info: DevServerInfo,
    active: bool,
    started_at: String,
    exit_code: Option<i32>,
    error: Option<String>,
    log_count: usize,
}

impl RuntimeStatusSnapshot {
    fn from_handle(handle: &DevServerHandle) -> Self {
        Self {
            info: handle.info.clone(),
            active: handle.is_active(),
            started_at: handle.started_at.clone(),
            exit_code: handle.exit_code,
            error: handle.error.clone(),
            log_count: handle
                .logs
                .lock()
                .expect("runtime log lock poisoned")
                .entries
                .len(),
        }
    }
}

// Only the host can grant access. Never trust a manifest inside the app.
fn has_full_access(project: &Path) -> bool {
    let Some(host) = project.parent().and_then(Path::parent) else {
        return false;
    };
    let Ok(bytes) = std::fs::read(host.join("full-access-projects.json")) else {
        return false;
    };
    let Ok(ids) = serde_json::from_slice::<Vec<String>>(&bytes) else {
        return false;
    };
    ids.iter().any(|id| project.file_name() == Some(id.as_ref()))
}

fn normalize_project_id(project_id: &str) -> Result<&str> {
    let project_id = project_id.trim();
    anyhow::ensure!(
        !project_id.is_empty()
            && project_id != "."
            && project_id != ".."
            && !project_id.contains(['/', '\\', '\0', ':']),
        "invalid project id: {project_id}"
    );
    Ok(project_id)
}

fn bundled_node() -> Option<PathBuf> {
    if let Some(node) = env::var_os("WORLDBASE_RUNTIME_NODE")
        .map(PathBuf::from)
        .and_then(existing_file)
    {
        return Some(node);
    }
    // 与 Electron 打包约定：extraResources/node-bin/node。逐个构造候选
    // 路径，避免 current_exe()/parent() 任一失败时提前返回而跳过 dist
    // fallback；同时把相对路径规范化成绝对路径，供 cwd 已切换的子进程
    // 和 runtime wrapper 稳定使用。
    bundled_node_candidates()
        .into_iter()
        .find_map(existing_file)
}

fn pick_free_port(preferred: Option<u16>) -> Result<u16> {
    if let Some(port) = preferred {
        if let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", port)) {
            drop(listener);
            return Ok(port);
        }
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn full_access_requires_exact_host_grant() {
        let host = tempfile::tempdir().unwrap();
        let project = host.path().join("projects/disk");
        assert!(!has_full_access(&project));
        let policy = host.path().join("full-access-projects.json");
        std::fs::write(&policy, r#"["disk"]"#).unwrap();
        assert!(has_full_access(&project));
        assert!(!has_full_access(&project.with_file_name("disk2")));
        std::fs::write(policy, "invalid").unwrap();
        assert!(!has_full_access(&project));
    }

    #[tokio::test]
    async fn buffered_logs_keep_stream_type_order_and_bounds() {
        let logs = Arc::new(Mutex::new(RuntimeLogBuffer::default()));
        let (mut stdout_writer, stdout_reader) = tokio::io::duplex(128);
        let (mut stderr_writer, stderr_reader) = tokio::io::duplex(128);
        let stdout_task = tokio::spawn(capture_process_output(
            stdout_reader,
            "stdout",
            Arc::clone(&logs),
        ));
        let stderr_task = tokio::spawn(capture_process_output(
            stderr_reader,
            "stderr",
            Arc::clone(&logs),
        ));

        stdout_writer.write_all(b"stdout line\n").await.unwrap();
        stderr_writer.write_all(b"stderr line\n").await.unwrap();
        drop(stdout_writer);
        drop(stderr_writer);
        stdout_task.await.unwrap();
        stderr_task.await.unwrap();

        let entries = logs.lock().unwrap().recent(10);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|entry| {
            entry.kind == "stdout" && entry.text == "stdout line\n" && entry.time > 0
        }));
        assert!(entries.iter().any(|entry| {
            entry.kind == "stderr" && entry.text == "stderr line\n" && entry.time > 0
        }));

        let mut bounded = RuntimeLogBuffer::default();
        bounded.append("stdout", "a".repeat(MAX_LOG_ENTRY_BYTES + 32));
        assert_eq!(bounded.entries.len(), 1);
        assert!(bounded.entries[0].text.starts_with("...[truncated]\n"));
        assert!(bounded.entries[0].text.len() <= MAX_LOG_ENTRY_BYTES);
        for index in 0..=MAX_LOG_ENTRIES {
            bounded.append("stderr", index.to_string());
        }
        assert_eq!(bounded.entries.len(), MAX_LOG_ENTRIES);
        assert_eq!(bounded.entries.front().unwrap().kind, "stderr");

        let mut byte_bounded = RuntimeLogBuffer::default();
        for _ in 0..100 {
            byte_bounded.append("stdout", "b".repeat(MAX_LOG_ENTRY_BYTES));
        }
        assert!(byte_bounded.total_bytes <= MAX_LOG_BUFFER_BYTES);
        assert!(byte_bounded.entries.len() < MAX_LOG_ENTRIES);
    }

    #[tokio::test]
    async fn status_reaps_completed_process_and_retains_logs() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = ProjectRuntime::new(dir.path().to_path_buf());
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .arg("--help")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let exit_status = child.wait().await.unwrap();
        assert!(exit_status.success());
        let logs = Arc::new(Mutex::new(RuntimeLogBuffer::default()));
        logs.lock()
            .unwrap()
            .append("stderr", "server stopped\n".into());
        runtime.servers.lock().await.insert(
            "completed".into(),
            DevServerHandle {
                info: DevServerInfo {
                    port: 43123,
                    url: "http://127.0.0.1:43123".into(),
                    status: "running".into(),
                    pid,
                },
                child,
                bridge: None,
                sandbox: None,
                logs,
                started_at: worldbase_protocol::event::now_rfc3339(),
                exit_code: None,
                error: None,
                stop_requested: false,
            },
        );

        assert_eq!(
            runtime
                .append_external_log_by_port(43123, "stdout", "browser console\n")
                .await
                .unwrap()
                .as_deref(),
            Some("completed")
        );
        assert_eq!(
            runtime
                .append_external_log_by_port(43124, "stdout", "other project\n")
                .await
                .unwrap(),
            None
        );

        let status = runtime.status("completed").await.unwrap();
        assert_eq!(status["status"], "stopped");
        assert_eq!(status["running"], false);
        assert_eq!(status["alive"], false);
        assert_eq!(status["healthy"], false);
        assert_eq!(status["exit_code"], 0);
        assert_eq!(status["url"], Value::Null);

        let entries = runtime.logs("completed", 10).await;
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].kind, "stderr");
        assert_eq!(entries[0].text, "server stopped\n");
        assert_eq!(entries[1].kind, "stdout");
        assert_eq!(entries[1].text, "browser console\n");
    }

    #[tokio::test]
    async fn gateway_recovery_runs_in_the_health_loop_not_a_status_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("crashed-project");
        tokio::fs::create_dir_all(&project).await.unwrap();
        tokio::fs::write(
            project.join(".world-meta.json"),
            r#"{"name":"Crashed project","runtime":{"backend":{"command":""}}}"#,
        )
        .await
        .unwrap();

        let runtime = ProjectRuntime::new(dir.path().to_path_buf());
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .arg("--worldbase-intentionally-invalid-test-argument")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let exit_status = child.wait().await.unwrap();
        assert!(!exit_status.success());
        runtime.servers.lock().await.insert(
            "crashed-project".into(),
            DevServerHandle {
                info: DevServerInfo {
                    port: 43124,
                    url: "http://127.0.0.1:43124".into(),
                    status: "running".into(),
                    pid,
                },
                child,
                bridge: None,
                sandbox: None,
                logs: Arc::new(Mutex::new(RuntimeLogBuffer::default())),
                started_at: worldbase_protocol::event::now_rfc3339(),
                exit_code: None,
                error: None,
                stop_requested: false,
            },
        );

        let snapshot = runtime.gateway_service_map_for_ui().await.unwrap();
        assert_eq!(snapshot["services"][0]["status"], "crashed");
        assert_eq!(snapshot["services"][0]["restartCount"], 0);

        runtime.gateway_health_check_for_ui().await.unwrap();
        assert_eq!(
            runtime
                .restart_counts
                .lock()
                .unwrap()
                .get("crashed-project")
                .copied(),
            Some(1)
        );
    }

    #[tokio::test]
    async fn create_and_list_project() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let info = rt.create_project("my-app").await.unwrap();
        assert!(Path::new(&info.path).join("package.json").is_file());
        let meta: Value = serde_json::from_str(
            &tokio::fs::read_to_string(Path::new(&info.path).join(".world-meta.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta["id"], "my-app");
        assert_eq!(meta["name"], "my-app");
        assert_eq!(meta["framework"], "nextjs");
        let list = rt.list_projects().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "my-app");
        let tools = rt.runtime_tools().unwrap();
        assert!(tools["projects_dir"].as_str().is_some());
    }

    #[tokio::test]
    async fn project_path_stays_inside_the_selected_project() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        tokio::fs::create_dir_all(dir.path().join("one"))
            .await
            .unwrap();
        tokio::fs::create_dir_all(dir.path().join("two"))
            .await
            .unwrap();
        tokio::fs::write(dir.path().join("two/file.txt"), "two")
            .await
            .unwrap();

        let project_two = dir.path().join("two").canonicalize().unwrap();
        assert_eq!(
            rt.project_path("two", "file.txt").unwrap(),
            project_two.join("file.txt")
        );
        assert!(rt.project_path("two", "../one/file.txt").is_err());
        assert!(rt.project_root("../one").is_err());
    }

    #[tokio::test]
    async fn project_path_allows_first_managed_write_without_crossing_root() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());

        let target = rt.project_path("fresh-project", "src/index.ts").unwrap();
        assert_eq!(
            target,
            dir.path()
                .canonicalize()
                .unwrap()
                .join("fresh-project/src/index.ts")
        );
        tokio::fs::create_dir_all(target.parent().unwrap())
            .await
            .unwrap();
        tokio::fs::write(&target, "export {}").await.unwrap();

        assert_eq!(
            tokio::fs::read_to_string(dir.path().join("fresh-project/src/index.ts"))
                .await
                .unwrap(),
            "export {}"
        );
        assert!(rt
            .project_path("fresh-project", "../../outside.txt")
            .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn project_roots_and_new_file_paths_cannot_alias_other_projects() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_owned());
        let real = dir.path().join("real");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, dir.path().join("alias")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("missing"), real.join("dangling")).unwrap();
        assert!(rt.project_root("alias").is_err());
        assert!(rt.project_path("real", "dangling").is_err());
        assert!(rt.project_path("real", "dangling/child").is_err());
    }

    #[test]
    fn preview_and_project_files_share_the_protected_path_policy() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_owned());
        let root = dir.path().join("app");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("visible.txt"), "visible").unwrap();
        for path in [".env", "credentials.json", "client.pem", ".git/config"] {
            let target = root.join(path);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(&target, "private").unwrap();
            assert!(rt.read_project_file_for_ui("app", path).is_err());
            assert!(rt
                .write_project_file_for_ui("app", path, "changed")
                .is_err());
            assert!(rt.folder_workspace_read_for_ui(&root, path).is_err());
            assert_eq!(fs::read_to_string(&target).unwrap(), "private");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join(".env"), root.join("alias.txt")).unwrap();
            assert!(rt.read_project_file_for_ui("app", "alias.txt").is_err());
            assert!(rt.folder_workspace_read_for_ui(&root, "alias.txt").is_err());
        }
        assert_eq!(
            rt.folder_workspace_list_for_ui(&root).unwrap()["totalEntries"],
            1
        );
        assert_eq!(rt.project_file_tree("app").unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn metadata_and_build_cleanup_cannot_follow_project_links() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_owned());
        let root = dir.path().join("app");
        let sibling = dir.path().join("other");
        fs::create_dir(&root).unwrap();
        fs::create_dir_all(sibling.join("cache")).unwrap();
        fs::write(sibling.join("cache/file"), "keep").unwrap();
        fs::write(sibling.join("meta"), r#"{"name":"private"}"#).unwrap();
        symlink(sibling.join("meta"), root.join(".world-meta.json")).unwrap();
        symlink(&sibling, root.join(".worldbase")).unwrap();
        symlink(&sibling, root.join(".next")).unwrap();
        assert!(rt.project_meta("app").is_err());
        assert!(load_manifest(&root).is_err());
        assert!(rt.cleanup_project_for_ui("app", false, true).await.is_err());
        assert_eq!(
            fs::read_to_string(sibling.join("cache/file")).unwrap(),
            "keep"
        );
    }

    #[tokio::test]
    async fn preview_does_not_implicitly_install_dependencies() {
        if bundled_node().or_else(|| which("node")).is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_owned());
        let root = dir.path().join("pending");
        fs::create_dir(&root).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"dependencies":{"example":"file:./missing"}}"#,
        )
        .unwrap();
        let err = rt.start_dev("pending").await.unwrap_err();
        assert!(err.to_string().contains("request approval"), "{err:#}");
        assert!(!root.join("node_modules").exists());
        assert!(!root.join("package-lock.json").exists());
    }

    #[test]
    fn install_rejects_project_credentials_and_hook_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for filename in [".npmrc", ".pnpmfile.cjs", ".yarnrc.yml"] {
            fs::write(root.join(filename), "fixture").unwrap();
            let err = install_command(&root, Path::new("node")).unwrap_err();
            assert!(err.to_string().contains(filename), "{err:#}");
            fs::remove_file(root.join(filename)).unwrap();
        }
    }

    #[tokio::test]
    async fn approved_install_does_not_run_package_scripts() {
        if bundled_node().or_else(|| which("node")).is_none()
            || (bundled_pnpm_cli().is_none() && which("npm").is_none())
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_owned());
        let root = dir.path().join("approved");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("package.json"), r#"{"name":"offline-fixture","version":"1.0.0","scripts":{"postinstall":"node -e \"require('fs').writeFileSync('postinstall-ran','yes')\""}} "#).unwrap();
        rt.install(&root).await.unwrap();
        assert!(!root.join("postinstall-ran").exists());
    }

    #[tokio::test]
    async fn create_project_with_files_keeps_electron_meta_contract() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let mut files = Map::new();
        files.insert(
            "src/main.ts".into(),
            Value::String("export const ok = true".into()),
        );
        let info = rt
            .create_project_with_files(
                "Rust workspace",
                "frontend",
                &files,
                json!({ "icon": "code", "runtime": { "backend": { "command": "npm run dev" } } }),
            )
            .await
            .unwrap();
        let meta: Value = serde_json::from_str(
            &tokio::fs::read_to_string(Path::new(&info.path).join(".world-meta.json"))
                .await
                .unwrap(),
        )
        .unwrap();

        assert_eq!(meta["id"], "Rust-workspace");
        assert_eq!(meta["name"], "Rust workspace");
        assert_eq!(meta["type"], "frontend");
        assert_eq!(meta["icon"], "code");
        assert_eq!(meta["runtime"]["backend"]["command"], "npm run dev");
        assert!(Path::new(&info.path).join("src/main.ts").is_file());
    }

    #[tokio::test]
    async fn explicit_project_id_applies_next_template_to_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let mut files = Map::new();
        files.insert(
            "package.json".into(),
            Value::String(r#"{"dependencies":{"next":"1","react":"18","react-dom":"18"}}"#.into()),
        );
        files.insert(
            "app/page.tsx".into(),
            Value::String("export default function Page () { return <main>ok</main> }".into()),
        );
        let info = rt
            .create_project_with_id_and_files_and_template(
                "proj_partial_1234abcd",
                "Partial Next",
                "frontend",
                &files,
                Value::Null,
                false,
            )
            .await
            .unwrap();
        assert_eq!(info.id, "proj_partial_1234abcd");
        let root = Path::new(&info.path);
        assert!(root.join("app/layout.tsx").is_file());
        assert!(root.join("app/globals.css").is_file());
        assert!(root.join("next.config.js").is_file());
        let package: Value = serde_json::from_str(
            &tokio::fs::read_to_string(root.join("package.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(package["dependencies"]["next"], "^15.0.0");
        assert_eq!(package["scripts"]["build"], "next build");
        let meta: Value = serde_json::from_str(
            &tokio::fs::read_to_string(root.join(".world-meta.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta["id"], "proj_partial_1234abcd");
        assert_eq!(meta["framework"], "nextjs");
        assert_eq!(
            meta["runtime"]["backend"]["command"],
            "node .next/standalone/server.js"
        );
    }

    #[tokio::test]
    async fn explicit_project_id_preserves_existing_layout_and_injects_globals_import() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let mut files = Map::new();
        files.insert(
            "next.config.js".into(),
            Value::String("module.exports = {}".into()),
        );
        files.insert(
            "app/layout.js".into(),
            Value::String(
                "'use client';\nexport default function Layout ({ children }) { return children }"
                    .into(),
            ),
        );
        let info = rt
            .create_project_with_id_and_files_and_template(
                "proj_layout_1234abcd",
                "Layout Next",
                "frontend",
                &files,
                Value::Null,
                false,
            )
            .await
            .unwrap();
        let layout = tokio::fs::read_to_string(Path::new(&info.path).join("app/layout.js"))
            .await
            .unwrap();
        assert!(layout.starts_with("'use client';\nimport './globals.css'"));
        assert!(!Path::new(&info.path).join("app/layout.tsx").exists());
    }

    #[test]
    fn metadata_launch_uses_command_cwd_and_preferred_port() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let project = dir.path().join("custom");
        std::fs::create_dir_all(project.join("api")).unwrap();
        std::fs::write(
            project.join(".world-meta.json"),
            r#"{"runtime":{"backend":{"command":"node server.js","cwd":"api","port":32123}}}"#,
        )
        .unwrap();

        let launch = rt.resolve_runtime_launch("custom", &project).unwrap();
        assert_eq!(launch.cwd, project.join("api").canonicalize().unwrap());
        assert_eq!(launch.port, 32123);
        assert_eq!(launch.node_env, "production");
        match launch.command {
            RuntimeCommand::Shell { command } => assert_eq!(command, "node server.js"),
            RuntimeCommand::NextDev { .. } => panic!("expected custom runtime command"),
        }
    }

    #[test]
    fn standalone_output_overrides_legacy_backend_command() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let project = dir.path().join("standalone");
        std::fs::create_dir_all(project.join(".next/standalone")).unwrap();
        std::fs::write(project.join(".next/standalone/server.js"), "// standalone").unwrap();
        std::fs::write(
            project.join(".world-meta.json"),
            r#"{"runtime":{"backend":{"command":"npm run dev","cwd":"ignored"}}}"#,
        )
        .unwrap();

        let launch = rt.resolve_runtime_launch("standalone", &project).unwrap();
        assert_eq!(launch.cwd, project.join(".next/standalone"));
        assert_eq!(launch.node_env, "production");
        match launch.command {
            RuntimeCommand::Shell { command } => assert_eq!(command, "node server.js"),
            RuntimeCommand::NextDev { .. } => panic!("expected standalone runtime command"),
        }
    }

    #[test]
    fn configured_port_is_rewritten_only_after_fallback() {
        assert_eq!(
            replace_configured_port("npm run dev -- --port 3000", Some(3000), 4173),
            format!("npm run dev -- --port {}", runtime_port_placeholder())
        );
        assert_eq!(
            replace_configured_port("npm run dev -- --port 3000", Some(3000), 3000),
            "npm run dev -- --port 3000"
        );
    }

    #[test]
    fn runtime_port_placeholder_supports_both_shells() {
        assert_eq!(runtime_port_placeholder_for(false), "$PORT");
        assert_eq!(runtime_port_placeholder_for(true), "%PORT%");
        assert_eq!(
            normalize_runtime_port_placeholder_for("npm run dev -- --port $PORT", true),
            "npm run dev -- --port %PORT%"
        );
        assert_eq!(
            normalize_runtime_port_placeholder_for("npm run dev -- --port %PORT%", false),
            "npm run dev -- --port $PORT"
        );
    }

    #[test]
    fn static_site_launch_uses_platform_port_placeholder() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let project = dir.path().join("static");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("index.html"), "<h1>static</h1>").unwrap();

        let launch = rt.resolve_runtime_launch("static", &project).unwrap();
        match launch.command {
            RuntimeCommand::Shell { command } => assert_eq!(
                command,
                format!(
                    "npx --no-install http-server . -a 127.0.0.1 -p {} -c-1",
                    runtime_port_placeholder()
                )
            ),
            RuntimeCommand::NextDev { .. } => panic!("expected static runtime command"),
        }
    }

    #[test]
    fn configured_commands_are_normalized_for_the_current_shell() {
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let project = dir.path().join("portable");
        std::fs::create_dir_all(project.join("node_modules")).unwrap();
        std::fs::write(
            project.join(".world-meta.json"),
            r#"{"runtime":{"backend":{"command":"node server.js --port %PORT%","port":32123}}}"#,
        )
        .unwrap();

        let launch = rt.resolve_runtime_launch("portable", &project).unwrap();
        match launch.command {
            RuntimeCommand::Shell { command } => assert_eq!(
                command,
                normalize_runtime_port_placeholder_for(
                    "node server.js --port %PORT%",
                    cfg!(windows)
                )
            ),
            RuntimeCommand::NextDev { .. } => panic!("expected configured runtime command"),
        }
    }

    #[test]
    fn bundled_node_fallback_checks_dist_and_uses_an_absolute_path() {
        let dir = tempfile::tempdir().unwrap();
        let node = dir.path().join("dist/node-bin/node");
        std::fs::create_dir_all(node.parent().unwrap()).unwrap();
        std::fs::write(&node, b"bundled node").unwrap();

        let candidates = bundled_node_candidates_from(None, Some(dir.path()));
        assert!(candidates.iter().any(|candidate| candidate == &node));
        assert_eq!(
            candidates.into_iter().find_map(existing_file),
            Some(node.canonicalize().unwrap())
        );
    }

    #[test]
    fn bundled_pnpm_fallback_checks_development_and_unpacked_layouts() {
        let dir = tempfile::tempdir().unwrap();
        let development = dir.path().join("node_modules/pnpm/bin/pnpm.cjs");
        std::fs::create_dir_all(development.parent().unwrap()).unwrap();
        std::fs::write(&development, b"bundled pnpm").unwrap();

        let candidates = bundled_pnpm_candidates_from(None, Some(dir.path()));
        assert!(candidates.iter().any(|candidate| candidate == &development));
        assert_eq!(
            candidates.into_iter().find_map(existing_file),
            Some(development.canonicalize().unwrap())
        );

        let unpacked_root = dir.path().join("app.asar.unpacked/node_modules/pnpm");
        let unpacked = unpacked_root.join("dist/pnpm.cjs");
        std::fs::create_dir_all(unpacked.parent().unwrap()).unwrap();
        std::fs::write(&unpacked, b"unpacked pnpm").unwrap();
        let candidates = bundled_pnpm_candidates_from(None, Some(dir.path()));
        assert!(candidates.iter().any(|candidate| candidate == &unpacked));
    }

    #[test]
    fn automatically_discovered_bundled_node_gets_a_high_priority_wrapper() {
        let dir = tempfile::tempdir().unwrap();
        let node = dir.path().join("node-bin/node");
        std::fs::create_dir_all(node.parent().unwrap()).unwrap();
        std::fs::write(&node, b"bundled node").unwrap();

        let wrapper_dir = runtime_wrapper_dir_with_options(&node, false, false, true, None, false)
            .unwrap()
            .expect("bundled node should get a wrapper");
        let wrapper = wrapper_dir.join(if cfg!(windows) { "node.cmd" } else { "node" });
        let script = std::fs::read_to_string(wrapper).unwrap();
        assert!(script.contains(&node.display().to_string()));
    }

    #[test]
    fn runtime_wrapper_creates_npm_and_npx_aliases_for_bundled_pnpm() {
        let dir = tempfile::tempdir().unwrap();
        let node = dir.path().join("node-bin/node");
        let pnpm = dir.path().join("node_modules/pnpm/bin/pnpm.cjs");
        std::fs::create_dir_all(node.parent().unwrap()).unwrap();
        std::fs::create_dir_all(pnpm.parent().unwrap()).unwrap();
        std::fs::write(&node, b"bundled node").unwrap();
        std::fs::write(&pnpm, b"bundled pnpm").unwrap();

        let wrapper_dir =
            runtime_wrapper_dir_with_options(&node, true, true, true, Some(pnpm.clone()), false)
                .unwrap()
                .expect("bundled runtime should get wrappers");
        for name in ["node", "pnpm", "npm", "npx"] {
            let path = wrapper_dir.join(if cfg!(windows) {
                format!("{name}.cmd")
            } else {
                name.to_string()
            });
            let script = std::fs::read_to_string(path).unwrap();
            assert!(script.contains(&node.display().to_string()));
            if name != "node" {
                assert!(script.contains(&pnpm.display().to_string()));
            }
        }
    }

    #[tokio::test]
    async fn custom_node_runtime_runs_with_electron_project_environment() {
        if bundled_node().or_else(|| which("node")).is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let project = dir.path().join("runtime-project");
        tokio::fs::create_dir_all(&project).await.unwrap();
        tokio::fs::write(
            project.join("server.js"),
            "const http = require('http'); http.createServer((_, res) => res.end(process.env.THE_WORLD_PROJECT_ID + ':' + process.env.PORT)).listen(process.env.PORT, process.env.HOSTNAME);",
        )
        .await
        .unwrap();

        let info = rt.start_dev("runtime-project").await.unwrap();
        let mut status = Value::Null;
        for _ in 0..30 {
            status = rt.status("runtime-project").await.unwrap();
            if status["status"] == "running" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(status["status"], "running");
        let body = loopback_client(Duration::from_secs(2))
            .unwrap()
            .get(&info.url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, format!("runtime-project:{}", info.port));
        assert!(rt.stop_dev("runtime-project").await.unwrap());
    }

    #[tokio::test]
    async fn managed_app_spawn_issues_token_and_recovers_token_rotation() {
        if bundled_node().or_else(|| which("node")).is_none() {
            return;
        }

        const TOKEN_AWARE_SERVER: &str = r#"
const http = require('http');
const token = process.env.WORLDBASE_APP_TOKEN;
const appId = process.env.WORLDBASE_APP_ID;
const server = http.createServer((req, res) => {
  if (req.url === '/worldbase/capabilities/invoke' && req.method === 'POST') {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', errorCode: 'permission_required', message: 'invalid app token' }));
      return;
    }
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', data: { appId } }));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok');
});
server.listen(Number(process.env.PORT), process.env.HOSTNAME);
"#;

        let dir = tempfile::tempdir().unwrap();
        let rt = ProjectRuntime::new(dir.path().to_path_buf());
        let project = dir.path().join("token-app");
        tokio::fs::create_dir_all(project.join(".worldbase"))
            .await
            .unwrap();
        tokio::fs::write(
            project.join(".worldbase/app-capabilities.json"),
            include_str!("../tests/fixtures/valid-manifest.json"),
        )
        .await
        .unwrap();
        tokio::fs::write(project.join("server.js"), TOKEN_AWARE_SERVER)
            .await
            .unwrap();

        // This is the path used by start_project_server: it must issue and
        // inject a token even when nobody has invoked the capability bridge yet.
        rt.start_dev("token-app").await.unwrap();
        assert!(rt.app_token("token-app").is_some());

        let ctx = worldbase_protocol::types::CallContext::default();
        let first = rt
            .invoke_app_capability("token-app", "tasks.health", json!({}), &ctx)
            .await
            .unwrap();
        assert_eq!(first.status, "ok");
        let first_pid = rt.status("token-app").await.unwrap()["pid"]
            .as_u64()
            .unwrap();

        // Simulate an app-server restart: the process keeps the old token while
        // the new runtime instance has a different token in memory.
        let replacement = uuid::Uuid::new_v4().simple().to_string();
        rt.app_tokens
            .lock()
            .unwrap()
            .insert("token-app".into(), replacement);

        let second = rt
            .invoke_app_capability("token-app", "tasks.health", json!({}), &ctx)
            .await
            .unwrap();
        assert_eq!(second.status, "ok");
        let replacement_pid = rt.status("token-app").await.unwrap()["pid"]
            .as_u64()
            .unwrap();
        assert_ne!(replacement_pid, first_pid);
        assert!(rt.stop_dev("token-app").await.unwrap());
    }
}
