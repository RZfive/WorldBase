//! Keep the SDK process supervisor out of the JSON-RPC and credential process.
//! Inherited stdio here belongs exclusively to the tool. No shell fallback.
#![cfg_attr(target_os = "macos", allow(dead_code))]
use super::*;
use mxc_sdk::v1::{
    self, ContainerRequest, FilesystemPolicy, NetworkAction, NetworkEgressPolicy,
    NetworkIngressPolicy, NetworkPolicy, NetworkRuntimeConfig, SpawnExtendedOptions, SpawnStdio,
    WaitResult,
};

#[derive(serde::Serialize, serde::Deserialize)]
struct Launch {
    cwd: String,
    environment: Vec<(String, String)>,
    read: Vec<String>,
    write: Vec<String>,
    denied: Vec<String>,
    proxy: Option<u16>,
    program: String,
    args: Vec<String>,
}
fn utf8(s: &OsStr) -> Result<String> {
    Ok(s.to_str()
        .context("non-Unicode sandbox argument")?
        .to_owned())
}

fn collect_denials(
    root: &Path,
    denied: &mut Vec<String>,
    git_view: bool,
    templates: bool,
) -> Result<()> {
    let mut stack = vec![root.to_owned()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            let git = entry.file_name().eq_ignore_ascii_case(".git");
            if git_view && path == root.join(".git") && kind.is_dir() {
                // Only data needed by Git inspection. The root is read-only.
                for item in std::fs::read_dir(&path)? {
                    let item = item?;
                    if !matches!(
                        item.file_name().to_str(),
                        Some("HEAD" | "index" | "packed-refs" | "refs" | "shallow" | "objects")
                    ) {
                        denied.push(utf8(item.path().as_os_str())?);
                    }
                }
                continue;
            }
            let template = templates && kind.is_file() && entry.file_name() == ".env.example";
            if (!template && sensitive_path(&path)) || git {
                ensure!(!kind.is_symlink(), "sensitive symlink in workspace");
                denied.push(utf8(path.as_os_str())?);
            } else if kind.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

pub(super) fn launcher(plan: &Plan, guard: &mut Guard) -> Result<Command> {
    // Unit/integration test binaries don't implement the supervisor entry
    // point. Use the workspace-built sibling only for Cargo's deps layout.
    let mut runner = env::current_exe()?.canonicalize()?;
    if cfg!(debug_assertions)
        && runner.parent().and_then(Path::file_name) == Some(OsStr::new("deps"))
    {
        runner = runner
            .parent()
            .unwrap()
            .parent()
            .context("missing test bin directory")?
            .join(format!("worldbase-app-server{}", env::consts::EXE_SUFFIX));
    }
    ensure!(
        runner.is_file(),
        "build the sandbox supervisor (worldbase-app-server) before running subprocess tests"
    );
    let mut denied = vec![];
    collect_denials(
        &plan.root,
        &mut denied,
        plan.profile.local() && plan.vars.contains_key(OsStr::new("GIT_DIR")),
        plan.profile.local(),
    )?;
    for directory in &plan.extra_dependencies {
        collect_denials(directory, &mut denied, false, false)?;
    }
    let paths = |paths: &[PathBuf]| {
        paths
            .iter()
            .map(|p| utf8(p.as_os_str()))
            .collect::<Result<Vec<_>>>()
    };
    let mut read = paths(&plan.read)?;
    let git = plan.root.join(".git");
    if plan.profile.local() && plan.vars.contains_key(OsStr::new("GIT_DIR")) && git.is_dir() {
        ensure!(git.canonicalize()? == git, "linked Git directory");
        // A writable worktree must not make repository metadata writable.
        // Non-data members are denied by collect_denials above.
        read.push(utf8(git.as_os_str())?);
    }
    let job = Launch {
        cwd: utf8(plan.cwd.as_os_str())?,
        environment: plan
            .vars
            .iter()
            .map(|(k, v)| Ok((utf8(k)?, utf8(v)?)))
            .collect::<Result<_>>()?,
        program: utf8(plan.program.as_os_str())?,
        args: plan.args.iter().map(|s| utf8(s)).collect::<Result<_>>()?,
        read,
        write: paths(&plan.write)?,
        denied,
        proxy: plan.proxy,
    };
    // Keep arguments, paths and credentials off the supervisor command line.
    // The descriptor is outside every guest mount and removed by the lease.
    let mut file = tempfile::NamedTempFile::new()?;
    ensure!(
        !file.path().canonicalize()?.starts_with(&plan.root),
        "job descriptor overlaps the workspace"
    );
    serde_json::to_writer(&mut file, &job)?;
    let mut cmd = Command::new(runner);
    cmd.arg("sandbox-child")
        .arg(file.path())
        .env_clear()
        .current_dir(guard._scratch.path());
    guard.descriptor = Some(file);
    // The unconfined supervisor must never search a repository's PATH,
    // current directory, or environment for its own runtime tools.
    for key in [
        "SystemRoot",
        "WINDIR",
        "PROGRAMDATA",
        "ProgramFiles",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOME",
        "LANG",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    #[cfg(windows)]
    cmd.env(
        "PATH",
        PathBuf::from(env::var_os("SystemRoot").context("missing SystemRoot")?).join("System32"),
    );
    #[cfg(not(windows))]
    cmd.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    Ok(cmd)
}

fn quote_win(arg: &str) -> String {
    let mut s = String::from("\"");
    let mut slash = 0;
    for c in arg.chars() {
        if c == '\\' {
            slash += 1;
            continue;
        }
        s.push_str(&"\\".repeat(if c == '"' { slash * 2 + 1 } else { slash }));
        slash = 0;
        s.push(c);
    }
    s.push_str(&"\\".repeat(2 * slash));
    s.push('"');
    s
}

fn command_line(job: &Launch) -> String {
    let all = std::iter::once(&job.program).chain(job.args.iter());
    if cfg!(windows) {
        if Path::new(&job.program)
            .file_name()
            .is_some_and(|p| p.eq_ignore_ascii_case("cmd.exe"))
            && job.args.len() == 2
            && job.args[0].eq_ignore_ascii_case("/C")
        {
            return format!("{} /D /S /C \"{}\"", quote_win(&job.program), job.args[1]);
        }
        all.map(|s| quote_win(s)).collect::<Vec<_>>().join(" ")
    } else {
        all.map(|s| format!("'{}'", s.replace('\'', "'\"'\"'")))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

fn request(job: Launch) -> Result<ContainerRequest> {
    let line = command_line(&job);
    let mut read = job.read;
    #[cfg(target_os = "linux")]
    for path in [
        "/usr",
        "/bin",
        "/lib",
        "/lib64",
        "/etc/ld.so.cache",
        "/etc/ssl/certs",
        "/etc/localtime",
    ] {
        if Path::new(path).exists() {
            read.push(path.to_owned());
        }
    }
    read.sort();
    read.dedup();
    Ok(ContainerRequest {
        filesystem: Some(FilesystemPolicy {
            readwrite_paths: job.write,
            readonly_paths: read,
            denied_paths: job.denied,
            clear_policy_on_exit: Some(true),
        }),
        network: Some(NetworkPolicy {
            egress: Some(NetworkEgressPolicy {
                default: Some(NetworkAction::Deny),
                ..Default::default()
            }),
            ingress: Some(NetworkIngressPolicy {
                default: Some(NetworkAction::Deny),
                host_loopback: Some(NetworkAction::Deny),
            }),
            runtime_config: job.proxy.map(|port| NetworkRuntimeConfig {
                network_proxy: Some(format!("http://127.0.0.1:{port}")),
            }),
        }),
        environment: Some(job.environment),
        inherit_default_environment: Some(false),
        ui: Some(Default::default()),
        working_directory: Some(job.cwd),
        ..ContainerRequest::new(line)
    })
}
pub(super) fn run(mut args: impl Iterator<Item = OsString>) -> Result<i32> {
    let file = std::fs::File::open(args.next().context("missing isolated command")?)?;
    let launch: Launch = serde_json::from_reader(std::io::BufReader::new(file))?;
    let request = request(launch)?;
    #[cfg(windows)]
    {
        let status = v1::probe(Some(&request))?;
        ensure!(
            status.tier.is_some() && status.warnings.is_empty(),
            "ProcessContainer requirements not met: {:?}",
            status.error
        );
    }
    let mut opts = SpawnExtendedOptions::default();
    opts.stdio = SpawnStdio::Inherit;
    let mut child = v1::spawn_with_extended_options(request, opts)
        .context("sandbox backend unavailable; command not run directly")?;
    if !child.warnings().is_empty() {
        let _ = child.kill();
        bail!("sandbox reported unsupported policy controls");
    }
    Ok(match child.wait_detailed()? {
        WaitResult::Exited(code) => code,
        WaitResult::TimedOut => 124,
    })
}

#[test]
fn reject_unintended_shell_and_network() {
    let job = Launch {
        cwd: "/work".into(),
        environment: vec![],
        read: vec![],
        write: vec![],
        denied: vec![],
        program: "echo".into(),
        args: vec!["a ' b".into(), "$hello".into()],
        proxy: None,
    };
    let r = request(job).unwrap();
    if !cfg!(windows) {
        assert_eq!(r.command, "'echo' 'a '\"'\"' b' '$hello'");
    }
    assert_eq!(
        r.network.unwrap().egress.unwrap().default,
        Some(NetworkAction::Deny)
    );
    assert_eq!(r.inherit_default_environment, Some(false));
    assert_eq!(quote_win("A B\\"), "\"A B\\\\\"");
}
