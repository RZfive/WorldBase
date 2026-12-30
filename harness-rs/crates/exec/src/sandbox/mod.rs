//! The host selects an execution profile. Wire parameters and model output can
//! never select a backend, disable the sandbox, or supply sandbox rules.
use anyhow::{bail, ensure, Context, Result};
use std::{
    collections::BTreeMap,
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};
use tokio::process::Command;

mod cache;
mod development;
#[cfg(target_os = "macos")]
mod mac;
#[cfg(any(windows, target_os = "linux", all(test, target_os = "macos")))]
mod mxc;
mod snapshot;
mod stores;
pub use cache::BuildCache;
pub use development::LocalDependency;
#[cfg(any(windows, test))]
mod windows_shim;
pub use snapshot::verification_copy;
mod git;
pub use git::{
    report_log_ids_command, report_log_query, report_show_commit, report_show_query,
    report_status_query,
};
#[cfg(unix)]
mod inspection;
mod proxy;
mod registry;
pub use registry::Registry;
mod query;
mod sequence;
pub use query::{query_command, read_only_query, review_only_query};
pub use sequence::{reviewable_inspection, reviewable_sequence};
#[cfg(test)]
mod tests;

/// Hint for selecting the isolated Git view, never evidence for an approval.
/// Keep the shell and the guard in sync regardless of options or whitespace.
pub fn shell_uses_git(command: &str) -> bool {
    shell_words(command).any(|word| {
        let name = word.rsplit(['/', '\\']).next().unwrap_or_default();
        name.eq_ignore_ascii_case("git") || name.eq_ignore_ascii_case("git.exe")
    })
}

fn shell_words(command: &str) -> impl Iterator<Item = &str> {
    command.split(|c: char| c.is_whitespace() || ";&|()\"'".contains(c))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Profile {
    ReadOnly,
    Workspace,
    /// A one-invocation grant from the live session. It is intentionally
    /// absent from Profile::parse and the general exec RPC.
    Dependencies(Registry),
    Install,
    Preview(u16),
    Mcp,
    Agent {
        writable: bool,
    },
}
impl Profile {
    fn writable(self) -> bool {
        matches!(
            self,
            Self::Workspace
                | Self::Dependencies(_)
                | Self::Install
                | Self::Preview(_)
                | Self::Agent { writable: true }
        )
    }
    fn local(self) -> bool {
        matches!(
            self,
            Self::Workspace | Self::ReadOnly | Self::Dependencies(_)
        )
    }
    fn parse(value: &str) -> Result<Self> {
        Ok(match value {
            "read-only" => Self::ReadOnly,
            "workspace" => Self::Workspace,
            "install" => Self::Install,
            "mcp" => Self::Mcp,
            "agent" | "agent-read-only" => Self::Agent {
                writable: value == "agent",
            },
            _ => {
                let port = value
                    .strip_prefix("preview:")
                    .context("unknown sandbox profile")?
                    .parse()?;
                ensure!(port != 0, "preview requires an assigned port");
                Self::Preview(port)
            }
        })
    }
}

// Git can read historical files directly from the object database. Use the
// same protected components there as for ordinary filesystem reads.
const SENSITIVE_NAMES: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".azure",
    ".kube",
    ".docker",
    ".codex",
    ".agents",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".env",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "credentials.json",
    "credentials",
    "secrets.json",
];
const SENSITIVE_SUFFIXES: &[&str] = &[".pem", ".p12", ".pfx", ".key", ".kdbx"];

pub fn sensitive_path(path: &Path) -> bool {
    let mut git = false;
    for part in path.components() {
        let name = part.as_os_str().to_string_lossy().to_ascii_lowercase();
        let name = name.trim_end_matches([' ', '.']);
        if SENSITIVE_NAMES.contains(&name)
            || name.starts_with(".env.")
            || SENSITIVE_SUFFIXES.iter().any(|s| name.ends_with(s))
            || (git && matches!(name, "config" | "config.worktree" | "hooks" | "credentials"))
        {
            return true;
        }
        git = name == ".git";
    }
    false
}

/// Use the checked file handle for all subsequent reads, including parsers.
pub fn open_authorized_file(path: &Path) -> Result<std::fs::File> {
    ensure!(
        !sensitive_path(path) && path.is_absolute(),
        "protected file"
    );
    let file = snapshot::open_source(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            file.metadata()?.nlink() == 1,
            "multiple file links require a standalone copy"
        );
    }
    Ok(file)
}

pub fn validate_root(path: &Path) -> Result<PathBuf> {
    let root = path.canonicalize().context("sandbox root unavailable")?;
    ensure!(
        root.is_dir() && root.parent().is_some() && !sensitive_path(&root),
        "a specific non-sensitive workspace is required"
    );
    for key in ["HOME", "USERPROFILE", "WORLDBASE_HOME"] {
        if let Some(home) = env::var_os(key).and_then(|p| PathBuf::from(p).canonicalize().ok()) {
            ensure!(
                !home.starts_with(&root),
                "sandbox root includes the host home or application settings"
            );
        }
    }
    Ok(root)
}

/// Keep scratch data and the narrow network proxy alive for exactly one job.
#[derive(Debug)]
#[must_use = "the sandbox lease must outlive the child"]
pub struct Guard {
    _scratch: tempfile::TempDir,
    _cache: Option<std::sync::Arc<cache::Directory>>,
    _proxy: Option<proxy::Proxy>,
    #[cfg(any(windows, target_os = "linux", all(test, target_os = "macos")))]
    descriptor: Option<tempfile::NamedTempFile>,
}

#[cfg_attr(
    not(any(windows, target_os = "linux", target_os = "macos")),
    allow(dead_code)
)]
#[derive(Debug)]
struct Plan {
    root: PathBuf,
    cwd: PathBuf,
    program: PathBuf,
    args: Vec<OsString>,
    vars: BTreeMap<OsString, OsString>,
    read: Vec<PathBuf>,
    write: Vec<PathBuf>,
    #[cfg(target_os = "macos")]
    cache: Option<PathBuf>,
    #[cfg(target_os = "macos")]
    sockets: Vec<PathBuf>,
    #[cfg(any(windows, target_os = "linux", all(test, target_os = "macos")))]
    extra_dependencies: Vec<PathBuf>,
    profile: Profile,
    proxy: Option<u16>,
}

fn trusted_tool_dir(p: &Path) -> bool {
    p.is_absolute()
        && !sensitive_path(p)
        && !p.components().any(|c| c.as_os_str() == "node_modules")
}
fn executable(program: &OsStr, cwd: &Path) -> Result<PathBuf> {
    let path = Path::new(program);
    ensure!(!program.is_empty(), "no sandbox program");
    if path.components().count() > 1 {
        let path = cwd.join(path);
        ensure!(path.is_file(), "executable not found: {}", path.display());
        // Preserve the final filename. Tools such as rustup choose a frontend from argv[0].
        return Ok(path);
    }
    #[cfg(target_os = "macos")]
    if matches!(program.to_str(), Some("git" | "python3")) {
        for bin in [
            "/Library/Developer/CommandLineTools/usr/bin",
            "/Applications/Xcode.app/Contents/Developer/usr/bin",
        ] {
            let resolved = Path::new(bin).join(program);
            if resolved.is_file() {
                return Ok(resolved);
            }
        }
    }
    let search_path = env::var_os("PATH").unwrap_or_default();
    let dirs = env::split_paths(&search_path);
    #[cfg(unix)]
    if matches!(program.to_str(), Some("sh" | "bash" | "zsh"))
        && Path::new("/bin").join(program).is_file()
    {
        return Ok(Path::new("/bin").join(program));
    }
    #[cfg(windows)]
    if program.eq_ignore_ascii_case("cmd") || program.eq_ignore_ascii_case("cmd.exe") {
        return Ok(
            PathBuf::from(env::var_os("SystemRoot").context("missing SystemRoot")?)
                .join("System32/cmd.exe"),
        );
    }
    for dir in dirs.filter(|p| trusted_tool_dir(p)) {
        let candidate = dir.join(path);
        #[cfg(windows)]
        if candidate.extension().is_none() {
            for ext in ["exe", "cmd", "bat"] {
                if candidate.with_extension(ext).is_file() {
                    return Ok(candidate.with_extension(ext));
                }
            }
        }
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    bail!("program not found on the trusted PATH: {}", path.display())
}

fn prepare(cmd: &Command, root: &Path, profile: Profile) -> Result<(Plan, Guard)> {
    let root = validate_root(root)?;
    let c = cmd.as_std();
    let cwd = c
        .get_current_dir()
        .unwrap_or(&root)
        .canonicalize()
        .context("sandbox cwd unavailable")?;
    ensure!(
        cwd.starts_with(&root) && !sensitive_path(&cwd),
        "working directory escapes sandbox"
    );
    let program = executable(c.get_program(), &cwd)?;
    let target = program.canonicalize()?;
    ensure!(
        !sensitive_path(&target),
        "executable is in a protected directory"
    );
    let args = c.get_args().map(OsStr::to_owned).collect::<Vec<_>>();
    let scratch = cache::private_dir("wb-task-")?;
    let tmp = scratch.path().canonicalize()?;
    let sequence_git = sequence::verify(&program, &args, &cwd, &root, profile, &tmp)?;
    let mut read = vec![target];
    #[cfg(windows)]
    let (program, args) = windows_shim::resolve(program, args, &cwd, &mut read)?;
    let mut write = vec![tmp.clone()];
    if profile.writable() {
        write.push(root.clone());
    } else {
        read.push(root.clone());
    }
    // Version managers install node and the package-manager entry scripts
    // under the user's home. Expose the actual tools, never that home or
    // unrelated siblings. Resolve them before prepending project-local bins.
    for name in [
        "node", "pnpm", "npm", "npx", "yarn", "python3", "python", "go", "cargo", "rustc", "rg",
    ] {
        if let Ok(path) = executable(OsStr::new(name), &cwd).and_then(|p| Ok(p.canonicalize()?)) {
            if sensitive_path(&path) || path.starts_with(&root) {
                continue;
            }
            if let Some(package) = path.ancestors().find(|dir| {
                dir.parent().and_then(Path::file_name) == Some(OsStr::new("node_modules"))
                    && dir.file_name().is_some_and(|s| {
                        matches!(s.to_str(), Some("npm" | "pnpm" | "yarn" | "corepack"))
                    })
            }) {
                read.push(package.to_owned());
            }
            read.push(path);
        }
    }
    let mut vars: BTreeMap<OsString, OsString> = BTreeMap::new();
    for key in [
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "COLORTERM",
        "TZ",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "ComSpec",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "CommonProgramFiles",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
    ] {
        if let Some(value) = env::var_os(key) {
            vars.insert(key.into(), value);
        }
    }
    // Only individual variables explicitly provided by a trusted adapter may
    // survive. Never forward login-shell setup, loader injection or RPC credentials.
    let mut path = env::var_os("PATH").unwrap_or_default();
    for (key, value) in c.get_envs() {
        let Some(value) = value else {
            vars.remove(key);
            continue;
        };
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name == "PATH" {
            path = value.into();
            continue;
        }
        if matches!(
            name.as_str(),
            "ENV"
                | "BASH_ENV"
                | "ZDOTDIR"
                | "NODE_OPTIONS"
                | "NODE_PATH"
                | "PYTHONPATH"
                | "PYTHONSTARTUP"
                | "RUBYOPT"
                | "PERL5OPT"
                | "SSH_AUTH_SOCK"
                | "CLAUDE_CODE_TMPDIR"
                | "HTTP_PROXY"
                | "HTTPS_PROXY"
                | "ALL_PROXY"
                | "NO_PROXY"
                | "WORLDBASE_HOME"
                | "WORLDBASE_AUTH_TOKEN"
        ) || name.starts_with("DYLD_")
            || name.starts_with("LD_")
        {
            continue;
        }
        vars.insert(key.into(), value.to_owned());
    }
    let dirs: Vec<_> = env::split_paths(&path)
        .filter(|p| p.is_absolute())
        .collect();
    for dir in &dirs {
        if dir
            .file_name()
            .is_some_and(|s| s.to_string_lossy().starts_with("worldbase-runtime-v2-"))
            && dir.parent() == Some(env::temp_dir().as_path())
            && !dir.is_symlink()
        {
            read.push(dir.canonicalize()?);
        }
    }
    // Bypass Apple's /usr/bin shims which invoke Xcode and GUI services.
    #[cfg(target_os = "macos")]
    let dirs = {
        let mut dirs = dirs;
        if let Some(dev) = [
            "/Library/Developer/CommandLineTools",
            "/Applications/Xcode.app/Contents/Developer",
        ]
        .into_iter()
        .map(Path::new)
        .find(|dir| dir.join("usr/bin/python3").is_file())
        {
            let i = dirs
                .iter()
                .position(|p| p == Path::new("/usr/bin"))
                .unwrap_or(dirs.len());
            dirs.insert(i, dev.join("usr/bin"));
            vars.insert("DEVELOPER_DIR".into(), dev.as_os_str().to_owned());
            // Calling the toolchain directly also skips xcrun's SDK
            // selection. Native dependencies (Cgo, Python extensions,
            // node-gyp, Rust build scripts) still need system headers.
            if let Some(sdk) = [
                "SDKs/MacOSX.sdk",
                "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
            ]
            .into_iter()
            .map(|rel| dev.join(rel))
            .find(|sdk| sdk.join("usr/include/stdlib.h").is_file())
            {
                vars.insert("SDKROOT".into(), sdk.into_os_string());
            }
        }
        dirs
    };
    let mut dirs = dirs;
    let local_task = profile.local() && sequence_git.is_none();
    let mut aliases = Vec::new();
    if local_task {
        aliases = development::configure(&root, &tmp, &mut dirs, &mut read, &mut vars)?;
        #[cfg(target_os = "macos")]
        mac::build_tools(&tmp, &mut dirs, &mut read)?;
    }
    vars.insert("PATH".into(), env::join_paths(dirs)?);
    // Only trusted host runtime locations, never a directory supplied by the model.
    for key in ["WORLDBASE_RUNTIME_NODE", "WORLDBASE_RUNTIME_PNPM"] {
        if let Some(p) = env::var_os(key)
            .and_then(|p| std::fs::canonicalize(p).ok())
            .filter(|p| p.is_file())
        {
            if key == "WORLDBASE_RUNTIME_PNPM" {
                if let Some(package) = p
                    .ancestors()
                    .find(|dir| dir.file_name() == Some(OsStr::new("pnpm")))
                {
                    read.push(package.to_owned());
                }
            }
            #[cfg(target_os = "macos")]
            if key == "WORLDBASE_RUNTIME_NODE"
                && env::var_os("WORLDBASE_RUNTIME_NODE_IS_ELECTRON").as_deref()
                    == Some(OsStr::new("1"))
            {
                mac::electron_runtime(&p, &mut read);
            }
            read.push(p);
        }
    }
    if let Ok(current) = env::current_exe() {
        let package = current
            .ancestors()
            .skip(1)
            .flat_map(|dir| {
                [
                    "node_modules/pnpm",
                    "app.asar.unpacked/node_modules/pnpm",
                    "resources/app.asar.unpacked/node_modules/pnpm",
                    "apps/electron/node_modules/pnpm",
                ]
                .map(|suffix| dir.join(suffix))
            })
            .find(|dir| dir.join("bin/pnpm.cjs").is_file() || dir.join("dist/pnpm.cjs").is_file());
        if let Some(dir) = package {
            let resolved = dir.canonicalize()?;
            ensure!(
                resolved.file_name() == Some(OsStr::new("pnpm")) && !sensitive_path(&resolved),
                "invalid bundled package directory"
            );
            read.push(resolved);
        }
        if let Some(bundle) = current
            .ancestors()
            .find(|p| p.file_name() == Some(OsStr::new("Contents")))
        {
            read.push(bundle.to_owned());
        }
    }
    let mut home = tmp.clone();
    if let Profile::Agent { .. } = profile {
        if let Some(cli) = env::var_os("WORLD_BASE_CLI_HOME") {
            home = validate_root(Path::new(&cli))?;
            ensure!(
                !home.starts_with(&root) && !root.starts_with(&home),
                "CLI state must be separate from the workspace"
            );
            write.push(home.clone());
        }
    }
    for key in [
        "HOME",
        "USERPROFILE",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        vars.insert(key.into(), home.clone().into_os_string());
    }
    for key in [
        "TMPDIR",
        "TEMP",
        "TMP",
        "NPM_CONFIG_CACHE",
        "YARN_CACHE_FOLDER",
        "PNPM_HOME",
    ] {
        vars.insert(key.into(), tmp.clone().into_os_string());
    }
    let cache_guard = local_task
        .then(|| cache::acquire(&root, profile))
        .transpose()?;
    #[cfg(target_os = "macos")]
    let cache = cache_guard.as_ref().map(|dir| dir.path.clone());
    if let Some(lease) = &cache_guard {
        let dir = &lease.path;
        ensure!(
            !dir.starts_with(&root) && !root.starts_with(dir),
            "build cache overlaps workspace"
        );
        write.push(dir.clone());
        stores::configure(&root, &cwd, &tmp, lease, profile, &mut read, &mut vars)?;
    }
    // A build script, linter or nested interpreter can invoke Git even
    // when its parent command never mentions it. Use the private view for
    // local jobs, while fixed inspection plans keep their exact inputs.
    let shell_git = program
        .file_stem()
        .is_some_and(|p| p == "sh" || p.eq_ignore_ascii_case("cmd"))
        && args
            .last()
            .and_then(|s| s.to_str())
            .is_some_and(shell_uses_git);
    let direct_git = shell_git
        || program
            .file_stem()
            .is_some_and(|p| p.eq_ignore_ascii_case("git"));
    let source = cache::source(&root).unwrap_or_else(|| root.clone());
    if sequence_git
        .unwrap_or_else(|| local_task && (direct_git || source.join(".git/HEAD").is_file()))
    {
        git::project_metadata(&source, &tmp, &mut vars, &args, &mut read)?;
        vars.insert("GIT_WORK_TREE".into(), root.as_os_str().to_owned());
    }
    vars.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    vars.insert("GIT_CONFIG_NOSYSTEM".into(), "1".into());
    vars.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
    vars.insert("NO_COLOR".into(), "1".into());
    if profile == Profile::Install {
        for key in [
            "npm_config_ignore_scripts",
            "NPM_CONFIG_IGNORE_SCRIPTS",
            "YARN_IGNORE_SCRIPTS",
        ] {
            vars.insert(key.into(), "true".into());
        }
        vars.insert("YARN_ENABLE_SCRIPTS".into(), "false".into());
    }
    // Claude defaults to a shared /tmp/claude-<uid> on macOS, regardless
    // of TMPDIR. Never allow a worker to read another session's scratch.
    let mut relay = None;
    if matches!(profile, Profile::Agent { .. })
        && vars.contains_key(OsStr::new("CLAUDE_CONFIG_DIR"))
    {
        vars.insert("CLAUDE_CODE_TMPDIR".into(), tmp.clone().into_os_string());
        if let Some(ticket) = vars.remove(OsStr::new("WORLD_BASE_CLAUDE_RELAY")) {
            ensure!(
                profile == Profile::Agent { writable: false }
                    && args.iter().any(|a| a == "--safe-mode")
                    && args
                        .windows(2)
                        .any(|pair| pair[0] == "--tools" && pair[1].is_empty()),
                "model relay requires an isolated text worker"
            );
            let port = proxy::verify_relay(&ticket)?;
            relay = Some(port);
            vars.insert(
                "ANTHROPIC_BASE_URL".into(),
                format!("http://127.0.0.1:{port}").into(),
            );
            vars.insert(
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
                "1".into(),
            );
            vars.insert("NO_PROXY".into(), "127.0.0.1".into());
        }
    }
    // A local model relay replaces the usual egress proxy. Its one port
    // is the worker's entire network grant, never a second network path.
    let proxy = if relay.is_none() {
        proxy::Proxy::start(profile)?
    } else {
        None
    };
    let port = relay.or_else(|| proxy.as_ref().map(|p| p.port));
    if let Some(port) = proxy.as_ref().map(|p| p.port) {
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "http_proxy",
            "https_proxy",
            "YARN_HTTPS_PROXY",
        ] {
            vars.insert(key.into(), format!("http://127.0.0.1:{port}").into());
        }
        vars.insert("NODE_USE_ENV_PROXY".into(), "1".into());
        if let Profile::Dependencies(registry) = profile {
            registry.configure(&mut vars, port);
        }
    }
    // Finish all host writes before linking any custom directory into HOME.
    development::aliases(&tmp, aliases)?;
    read.sort();
    read.dedup();
    let plan = Plan {
        root,
        cwd,
        program,
        args,
        vars,
        read,
        write,
        #[cfg(target_os = "macos")]
        cache,
        #[cfg(target_os = "macos")]
        sockets: Vec::new(),
        #[cfg(any(windows, target_os = "linux", all(test, target_os = "macos")))]
        extra_dependencies: Vec::new(),
        profile,
        proxy: port,
    };
    Ok((
        plan,
        Guard {
            _scratch: scratch,
            _cache: cache_guard,
            _proxy: proxy,
            #[cfg(any(windows, target_os = "linux", all(test, target_os = "macos")))]
            descriptor: None,
        },
    ))
}

/// Call after setting args/cwd/explicit environment and BEFORE configuring IO.
/// The launch target is always a trusted sandbox program, never the workload.
pub fn confine(cmd: &mut Command, root: &Path, profile: Profile) -> Result<Guard> {
    confine_with_dependencies(cmd, root, profile, &[])
}

/// Extra read locations must come from the revalidated, one-shot shell
/// authorization. They cannot be combined with network access or inspection.
pub fn confine_with_dependencies(
    cmd: &mut Command,
    root: &Path,
    profile: Profile,
    dependencies: &[LocalDependency],
) -> Result<Guard> {
    ensure!(
        dependencies.is_empty() || profile == Profile::Workspace,
        "invalid local dependency profile"
    );
    let (mut plan, guard) = prepare(cmd, root, profile)?;
    for dep in dependencies {
        dep.apply(&mut plan)?;
    }
    launch_prepared(cmd, plan, guard)
}

/// Only the managed preview launcher can supply this compiled-in adapter.
/// Inherited NODE_OPTIONS and project-supplied paths remain filtered out.
/// No host process, socket or additional filesystem grant is involved.
pub fn confine_node_preview(
    cmd: &mut Command,
    root: &Path,
    port: u16,
    preload: &'static str,
    config: &serde_json::Value,
) -> Result<Guard> {
    let (mut plan, guard) = prepare(cmd, root, Profile::Preview(port))?;
    let tmp = guard._scratch.path().canonicalize()?;
    let hook = tmp.join("wb-preview.cjs");
    std::fs::write(&hook, preload)?;
    std::fs::write(tmp.join("wb-preview.json"), serde_json::to_vec(config)?)?;
    plan.vars.insert(
        "NODE_OPTIONS".into(),
        format!("--require={}", serde_json::to_string(&hook)?).into(),
    );
    launch_prepared(cmd, plan, guard)
}

fn launch_prepared(cmd: &mut Command, plan: Plan, guard: Guard) -> Result<Guard> {
    #[cfg(any(windows, target_os = "linux"))]
    let mut guard = guard;
    #[cfg(any(windows, target_os = "linux"))]
    {
        *cmd = mxc::launcher(&plan, &mut guard)?;
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        *cmd = backend(&plan)?;
        cmd.env_clear().envs(plan.vars).current_dir(&plan.cwd);
    }
    cmd.kill_on_drop(true);
    #[cfg(unix)]
    unsafe {
        // Only libc operations that do not allocate or take process locks.
        cmd.pre_exec(|| {
            for (resource, ceiling) in [
                (libc::RLIMIT_CORE, 0),
                (libc::RLIMIT_FSIZE, 2 * 1024 * 1024 * 1024u64),
                (libc::RLIMIT_CPU, 3600),
            ] {
                let mut lim = libc::rlimit {
                    rlim_cur: 0,
                    rlim_max: 0,
                };
                if libc::getrlimit(resource, &mut lim) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                lim.rlim_max = lim.rlim_max.min(ceiling as libc::rlim_t);
                lim.rlim_cur = lim.rlim_cur.min(lim.rlim_max);
                if libc::setrlimit(resource, &lim) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok(guard)
}

#[cfg(target_os = "macos")]
fn backend(plan: &Plan) -> Result<Command> {
    mac::launch(plan)
}
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn backend(_: &Plan) -> Result<Command> {
    bail!("subprocess isolation unavailable on this device")
}

/// Desktop host/CLI entry point. No database or agent initialization occurs here.
pub fn run_helper() -> Result<Option<i32>> {
    #[cfg(target_os = "macos")]
    if env::args_os()
        .next()
        .is_some_and(|arg| Path::new(&arg).file_name() == Some(OsStr::new("ps")))
    {
        return mac::process_names().map(Some);
    }
    let mut args = env::args_os().skip(1);
    let mode = args.next();
    if mode.as_deref() == Some(OsStr::new("sandbox-version")) {
        println!("worldbase-sandbox-v1");
        return Ok(Some(0));
    }
    #[cfg(any(windows, target_os = "linux"))]
    if mode.as_deref() == Some(OsStr::new("sandbox-child")) {
        return Ok(Some(mxc::run(args)?));
    }
    if mode.as_deref() != Some(OsStr::new("sandbox-run")) {
        return Ok(None);
    }
    ensure!(
        args.next().as_deref() == Some(OsStr::new("--root")),
        "missing sandbox root"
    );
    let root = PathBuf::from(args.next().context("missing root")?);
    ensure!(root.is_absolute(), "absolute workspace required");
    ensure!(
        args.next().as_deref() == Some(OsStr::new("--profile")),
        "missing profile"
    );
    let profile = Profile::parse(&args.next().context("missing profile")?.to_string_lossy())?;
    ensure!(
        args.next().as_deref() == Some(OsStr::new("--")),
        "missing program separator"
    );
    let mut cmd = Command::new(args.next().context("missing program")?);
    cmd.args(args).current_dir(env::current_dir()?);
    if matches!(profile, Profile::Agent { .. }) {
        for (k, v) in env::vars_os() {
            let key = k.to_string_lossy();
            if matches!(
                &*key,
                "OPENAI_API_KEY"
                    | "CODEX_API_KEY"
                    | "ANTHROPIC_API_KEY"
                    | "CLAUDE_CODE_OAUTH_TOKEN"
                    | "CODEX_HOME"
                    | "CLAUDE_CONFIG_DIR"
                    | "WORLD_BASE_CLAUDE_RELAY"
                    | "OPENCODE_CONFIG_CONTENT"
                    | "OPENCODE_PERMISSION"
                    | "OPENCODE_CONFIG"
                    | "ANTHROPIC_AUTH_TOKEN"
                    | "OPENCODE_DISABLE_AUTOUPDATE"
                    | "OPENCODE_DISABLE_PROJECT_CONFIG"
                    | "OPENCODE_DISABLE_CLAUDE_CODE"
                    | "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"
                    | "OPENCODE_DISABLE_EXTERNAL_SKILLS"
                    | "OPENCODE_DISABLE_DEFAULT_PLUGINS"
                    | "CI"
            ) {
                cmd.env(k, v);
            }
        }
    }
    let _lease = confine(&mut cmd, &root, profile)?;
    let mut child = cmd.into_std().spawn().context("cannot start sandbox")?;
    Ok(Some(child.wait()?.code().unwrap_or(1)))
}

/// Only use for commands explicitly started in a new Unix process group.
/// Reap on future cancellation as well as normal completion.
#[cfg_attr(not(unix), allow(dead_code))]
pub struct ProcessTree(Option<u32>);
impl ProcessTree {
    pub fn new(pid: Option<u32>) -> Self {
        Self(pid)
    }
}
impl Drop for ProcessTree {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.0.filter(|pid| *pid > 1 && *pid <= i32::MAX as u32) {
            // SAFETY: the negative pid targets the child's dedicated group.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
}
