//! Local SDKs, package stores and user-installed tools. Resolve all inputs
//! from the *host* environment before creating the child's private HOME.
//! Never import login scripts, credentials, general config or loader flags.
use super::*;
use std::fs;

pub(super) fn home() -> Option<PathBuf> {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

pub(super) fn host_dir(key: &str, default: PathBuf) -> PathBuf {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(default)
}

/// Reject a broad root *after* resolving symlinks. A dependency path must
/// never let another project, home or application directory ride along.
pub(super) fn dependency_dir(path: &Path, workspace: &Path) -> Option<PathBuf> {
    if !path.is_absolute() || sensitive_path(path) || path.to_str()?.chars().any(char::is_control) {
        return None;
    }
    let path = validate_root(path).ok()?;
    if path.parent()?.parent().is_none()
        || path.starts_with(workspace)
        || workspace.starts_with(&path)
        || path
            .components()
            .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
        || env::temp_dir().canonicalize().ok()?.starts_with(&path)
        || matches!(
            path.to_str(),
            Some("/private/tmp" | "/private/etc" | "/private/var" | "/var/tmp" | "/usr/local")
        )
        || [
            "/proc",
            "/dev",
            "/sys",
            "/etc",
            "/private/etc",
            "/private/var/run",
            "/run",
            "/var/run",
        ]
        .iter()
        .any(|base| path.starts_with(base))
    {
        return None;
    }
    if let Some(user) = home().and_then(|p| p.canonicalize().ok()) {
        for item in [
            "Documents",
            "Desktop",
            "Downloads",
            "Library",
            "Library/Application Support",
            "Library/Caches",
            ".config",
            ".local",
            ".local/share",
            ".cache",
            ".cargo",
            ".gradle",
            ".m2",
            ".npm",
            "AppData",
            "AppData/Local",
            "AppData/Roaming",
        ] {
            if path == user.join(item) {
                return None;
            }
        }
        for item in [
            "Library/Keychains",
            "Library/Mail",
            "Library/Messages",
            "Library/Application Support",
            "Library/Containers",
            "Library/Group Containers",
            "Library/Safari",
            "Library/Cookies",
            ".config",
            ".local/share/keyrings",
            ".worldbase",
            ".mozilla",
            ".password-store",
            "AppData/Local/Google/Chrome",
            "AppData/Roaming/Mozilla",
            "AppData/Roaming/Microsoft/Credentials",
        ] {
            if path.starts_with(user.join(item)) {
                return None;
            }
        }
    }
    for key in ["WORLDBASE_HOME", "WORLD_BASE_CLI_HOME"] {
        if let Some(state) = env::var_os(key).and_then(|p| PathBuf::from(p).canonicalize().ok()) {
            if path.starts_with(&state) || state.starts_with(&path) {
                return None;
            }
        }
    }
    Some(path)
}

/// Pin the resolved location for the duration of an approval. Neither the
/// path spelling nor a directory replaced during the prompt is sufficient.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalDependency {
    path: PathBuf,
    #[cfg(unix)]
    identity: (u64, u64),
    socket: bool,
}

impl LocalDependency {
    pub fn resolve(path: &Path, workspace: &Path) -> Option<Self> {
        if !path.is_absolute()
            || sensitive_path(path)
            || path.to_str()?.chars().any(char::is_control)
        {
            return None;
        }
        let canonical = path.canonicalize().ok()?;
        let metadata = fs::metadata(&canonical).ok()?;
        let socket = !metadata.is_dir();
        if socket {
            if !test_database_socket(&canonical, &metadata) {
                return None;
            }
        } else if dependency_dir(&canonical, workspace).is_none() {
            return None;
        }
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino())
        };
        Some(Self {
            path: canonical,
            #[cfg(unix)]
            identity,
            socket,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn is_socket(&self) -> bool {
        self.socket
    }

    pub(super) fn apply(&self, plan: &mut Plan) -> Result<()> {
        ensure!(
            Self::resolve(&self.path, &plan.root).as_ref() == Some(self),
            "dependency changed after approval"
        );
        #[cfg(target_os = "macos")]
        if self.socket {
            plan.sockets.push(self.path.clone());
            return Ok(());
        }
        ensure!(!self.socket, "unsupported dependency socket");
        plan.read.push(self.path.clone());
        #[cfg(any(windows, target_os = "linux", all(test, target_os = "macos")))]
        plan.extra_dependencies.push(self.path.clone());
        #[cfg(unix)]
        home_alias(Path::new(&plan.vars[OsStr::new("HOME")]), &self.path)?;
        Ok(())
    }
}

/// Also support tools that build paths relative to HOME. Never create a
/// file through a link installed by another view, including a parent alias.
#[cfg(unix)]
fn home_alias(tmp: &Path, source: &Path) -> Result<()> {
    let Some(home) = home().and_then(|p| p.canonicalize().ok()) else {
        return Ok(());
    };
    let Ok(rel) = source.strip_prefix(home) else {
        return Ok(());
    };
    let mut target = tmp.to_owned();
    let mut components = rel.components().peekable();
    while let Some(part) = components.next() {
        target.push(part.as_os_str());
        match fs::symlink_metadata(&target) {
            Ok(existing) if existing.is_dir() => continue,
            Ok(_) => break,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if components.peek().is_some() {
                    fs::create_dir(&target)?;
                } else {
                    std::os::unix::fs::symlink(source, &target)?;
                }
            }
            Err(err) => return Err(err.into()),
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn test_database_socket(path: &Path, meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    // Authorize a specific, existing local test database. Never a directory
    // of sockets, an agent/control socket, or every service on localhost.
    if !meta.file_type().is_socket()
        || sensitive_path(path)
        || meta.uid() != unsafe { libc::geteuid() }
    {
        return false;
    }
    let name = path.file_name().and_then(OsStr::to_str).unwrap_or_default();
    name.strip_prefix(".s.PGSQL.")
        .is_some_and(|p| p.parse::<u16>().is_ok_and(|n| n > 0))
        || matches!(name, "mysql.sock" | "redis.sock")
}

#[cfg(not(target_os = "macos"))]
fn test_database_socket(_: &Path, _: &fs::Metadata) -> bool {
    false
}

fn dependency_variable(key: &str) -> bool {
    // An unknown package manager can use its own absolute cache/SDK paths.
    // Values must consist entirely of existing directories; do not pass
    // arbitrary variables just because they happen to mention a path.
    key.len() <= 96
        && key
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && ![
            "TOKEN",
            "SECRET",
            "CREDENTIAL",
            "PASSWORD",
            "AUTH",
            "PRIVATE",
            "WORLDBASE",
            "CODEX",
            "SSH",
            "DOCKER",
            "AWS",
            "KEYCHAIN",
            "COOKIE",
            "SESSION",
            "BROWSER",
            "API_KEY",
        ]
        .iter()
        .any(|s| key.contains(s))
        && !["XDG_", "LD_", "DYLD_", "WORLD_BASE_"]
            .iter()
            .any(|s| key.starts_with(s))
        && (key == "PKG_CONFIG_PATH" || !key.contains("CONFIG"))
        && !matches!(
            key,
            "PYTHONPATH"
                | "NODE_PATH"
                | "RUBYLIB"
                | "PERL5LIB"
                | "PIP_CACHE_DIR"
                | "UV_CACHE_DIR"
                | "GRADLE_USER_HOME"
                | "PUB_CACHE"
                | "YARN_CACHE_FOLDER"
                | "NUGET_PACKAGES"
        )
        && (matches!(
            key,
            "JAVA_HOME"
                | "GOROOT"
                | "VIRTUAL_ENV"
                | "CONDA_PREFIX"
                | "GEM_HOME"
                | "GEM_PATH"
                | "ANDROID_HOME"
                | "FLUTTER_ROOT"
                | "DOTNET_ROOT"
                | "JULIA_DEPOT_PATH"
                | "CMAKE_PREFIX_PATH"
                | "PKG_CONFIG_PATH"
                | "SWIFT_EXEC"
                | "CUDA_HOME"
        ) || [
            "_CACHE",
            "_CACHE_DIR",
            "_CACHE_HOME",
            "_SDK",
            "_SDK_ROOT",
            "_SDK_HOME",
            "_SDKROOT",
            "_DEPS",
            "_DEPS_DIR",
            "_STORE_DIR",
            "_PACKAGES",
            "_PACKAGE_DIR",
            "_MODULE_PATH",
            "_TOOLCHAIN",
            "_TOOLCHAIN_DIR",
        ]
        .iter()
        .any(|s| key.ends_with(s)))
}

pub(super) fn configure(
    root: &Path,
    tmp: &Path,
    dirs: &mut Vec<PathBuf>,
    read: &mut Vec<PathBuf>,
    vars: &mut BTreeMap<OsString, OsString>,
) -> Result<Vec<PathBuf>> {
    let mut aliases = Vec::new();
    for (key, value) in env::vars_os() {
        let Some(name) = key.to_str() else { continue };
        let explicit = name == "WORLDBASE_DEPENDENCY_PATHS";
        if !explicit && !dependency_variable(name) {
            continue;
        }
        let Some(paths) = env::split_paths(&value)
            .take(65)
            .map(|p| dependency_dir(&p, root))
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        if paths.is_empty() || paths.len() > 64 {
            continue;
        }
        if !explicit {
            vars.insert(key, env::join_paths(&paths)?);
        }
        read.extend(paths.iter().cloned());
        aliases.extend(paths);
    }
    let Some(home) = home() else {
        return Ok(aliases);
    };
    // A path entry must come from the host login PATH. Never grant
    // arbitrary directories from an adapter's command-specific PATH.
    for path in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
        if !trusted_tool_dir(&path)
            || !matches!(
                path.file_name().and_then(OsStr::to_str),
                Some("bin" | "sbin" | "shims" | "Scripts")
            )
        {
            continue;
        }
        if let Some(dir) = dependency_dir(&path, root) {
            read.push(dir);
        }
    }
    let gopath = env::var_os("GOPATH")
        .and_then(|p| env::split_paths(&p).find(|p| p.is_absolute()))
        .unwrap_or_else(|| home.join("go"));
    for bin in [
        home.join(".local/bin"),
        host_dir("CARGO_HOME", home.join(".cargo")).join("bin"),
        host_dir("GOBIN", gopath.join("bin")),
        home.join(".bun/bin"),
        host_dir("PUB_CACHE", home.join(".pub-cache")).join("bin"),
        home.join(".dotnet/tools"),
    ] {
        if let Some(dir) = dependency_dir(&bin, root) {
            if !dirs.contains(&dir) {
                dirs.push(dir.clone());
            }
            read.push(dir);
        }
    }
    for lib in [
        ".local/lib",
        "Library/Python",
        ".local/share/uv/python",
        ".pyenv/versions",
        ".nvm/versions",
        ".volta/tools/image",
        ".sdkman/candidates",
        ".rbenv/versions",
        ".rustup/toolchains",
        ".gem/ruby",
        ".julia/packages",
        ".julia/artifacts",
        ".dotnet/sdk",
        ".dotnet/shared",
        ".fvm/versions",
        "fvm/versions",
    ] {
        if let Some(path) = dependency_dir(&home.join(lib), root) {
            read.push(path);
        }
    }
    if cfg!(target_os = "macos") {
        for path in [
            "/Library/Java/JavaVirtualMachines",
            "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
            "/Library/Ruby/Gems",
            "/Library/Perl",
            "/Library/Python",
            "/Library/Frameworks/Python.framework",
            "/opt/homebrew/share/flutter",
            "/usr/local/share/flutter",
            "/usr/local/go",
        ] {
            if let Some(dir) = dependency_dir(Path::new(path), root) {
                read.push(dir);
            }
        }
        let jbr = Path::new("/Applications/Android Studio.app/Contents/jbr/Contents/Home");
        if !vars.contains_key(OsStr::new("JAVA_HOME")) && jbr.join("bin/java").is_file() {
            vars.insert("JAVA_HOME".into(), jbr.as_os_str().to_owned());
        }
    }
    // Flutter's dart wrapper takes an exclusive lock in the installed
    // Flutter SDK even for an offline Dart project. Use its actual Dart SDK.
    if let Ok(dart) = executable(OsStr::new("dart"), root).and_then(|p| Ok(p.canonicalize()?)) {
        if let Some(bin) = dart.parent() {
            let sdk = bin.join("cache/dart-sdk/bin");
            if sdk
                .join(format!("dart{}", env::consts::EXE_SUFFIX))
                .is_file()
            {
                if let Some(flutter) = bin.parent().and_then(|dir| dependency_dir(dir, root)) {
                    read.push(flutter.clone());
                    dirs.insert(0, sdk.clone());
                    vars.entry("FLUTTER_ROOT".into())
                        .or_insert(flutter.into_os_string());
                    #[cfg(unix)]
                    if bin.join("cache/flutter_tools.snapshot").is_file() {
                        use std::os::unix::fs::PermissionsExt;
                        let helpers = tmp.join("dart-tools");
                        fs::create_dir(&helpers)?;
                        let script = helpers.join("dart");
                        fs::write(&script, include_str!("dart-tools.sh"))?;
                        fs::set_permissions(&script, fs::Permissions::from_mode(0o700))?;
                        std::os::unix::fs::symlink(&script, helpers.join("flutter"))?;
                        fs::write(helpers.join("paths.dart"), include_str!("paths.dart"))?;
                        vars.insert("WORLDBASE_DART".into(), sdk.join("dart").into_os_string());
                        dirs.insert(0, helpers);
                    }
                }
            }
        }
    }
    if let Some(java) = vars.get(OsStr::new("JAVA_HOME")) {
        let dir = Path::new(java).join("bin");
        let position = dirs
            .iter()
            .position(|p| p == Path::new("/usr/bin"))
            .unwrap_or(dirs.len());
        if dir.is_dir() && !dirs.contains(&dir) {
            dirs.insert(position, dir);
        }
    }
    if !vars.contains_key(OsStr::new("ANDROID_HOME")) {
        let sub = if cfg!(target_os = "macos") {
            "Library/Android/sdk"
        } else if cfg!(windows) {
            "AppData/Local/Android/Sdk"
        } else {
            "Android/Sdk"
        };
        if let Some(dir) = dependency_dir(&home.join(sub), root) {
            vars.insert("ANDROID_HOME".into(), dir.as_os_str().to_owned());
            read.push(dir);
        }
    }
    // Python uses the user base derived from HOME. Preserve the normal
    // package lookup but keep its bytecode writes inside this job.
    #[cfg(unix)]
    for rel in [
        ".local/lib",
        "Library/Python",
        ".gem/ruby",
        ".local/share/uv/python",
    ] {
        if let Some(source) = dependency_dir(&home.join(rel), root) {
            let view = tmp.join(rel);
            fs::create_dir_all(view.parent().unwrap())?;
            std::os::unix::fs::symlink(source, view)?;
        }
    }
    if let Some(dir) = dependency_dir(
        &host_dir("UV_PYTHON_INSTALL_DIR", home.join(".local/share/uv/python")),
        root,
    ) {
        read.push(dir.clone());
        vars.insert("UV_PYTHON_INSTALL_DIR".into(), dir.into_os_string());
    }
    vars.insert(
        "PYTHONPYCACHEPREFIX".into(),
        tmp.join("pycache").into_os_string(),
    );
    let rustup = host_dir("RUSTUP_HOME", home.join(".rustup"));
    if let Some(tools) = dependency_dir(&rustup.join("toolchains"), root) {
        let settings = rustup.join("settings.toml");
        if settings.is_file() && settings.canonicalize().is_ok_and(|s| s == settings) {
            read.push(settings);
        }
        read.push(tools);
        vars.insert("RUSTUP_HOME".into(), rustup.into_os_string());
    }
    Ok(aliases)
}

pub(super) fn aliases(tmp: &Path, paths: Vec<PathBuf>) -> Result<()> {
    #[cfg(unix)]
    for path in paths {
        home_alias(tmp, &path)?;
    }
    #[cfg(not(unix))]
    let _ = (tmp, paths);
    Ok(())
}
