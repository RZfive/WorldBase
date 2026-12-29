//! Permit Git inspection without disclosing .git/config or invoking its
//! fsmonitor, filters, aliases, credential helpers or user-defined hooks.
use super::*;
use std::fs;

mod report;
pub use report::{report_log_ids_command, report_show_commit};
#[cfg(unix)]
mod upstream;

fn system_git() -> &'static Path {
    #[cfg(target_os = "macos")]
    for program in [
        "/Library/Developer/CommandLineTools/usr/bin/git",
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    ] {
        if Path::new(program).is_file() {
            return Path::new(program);
        }
    }
    if cfg!(windows) {
        Path::new(r"C:\Program Files\Git\cmd\git.exe")
    } else {
        Path::new("/usr/bin/git")
    }
}

/// A time-window report is one fixed, literal Git invocation on a checked
/// repository. It does not grant arbitrary queries or access to the config.
pub fn report_log_query(command: &str, cwd: &Path, root: &Path) -> bool {
    report::log(command).is_some() && trusted_inspection(cwd, root, None)
}

/// For unattended reports, the caller must additionally bind this revision
/// to a verified log result from the same repository and run.
pub fn report_show_query(command: &str, cwd: &Path, root: &Path) -> bool {
    report_show_commit(command).is_some() && trusted_inspection(cwd, root, None)
}

/// Only compact status, without user-supplied paths or ignored-file scans.
pub fn report_status_query(command: &str, cwd: &Path, root: &Path) -> bool {
    let Some(("status", args)) = tokens(command) else {
        return false;
    };
    args.iter().any(|arg| {
        matches!(
            *arg,
            "--short" | "-s" | "-sb" | "-bs" | "--porcelain" | "--porcelain=v1" | "--porcelain=v2"
        )
    }) && local_arguments("status", &args) == Some(None)
        && trusted_inspection(cwd, root, None)
}

/// Only a fixed Git binary with a private Git directory may use this route.
/// The ordinary review shortcut excludes commit patches. A report uses the
/// narrower grant above and binds its hash to prior log output.
pub(super) fn local_inspection(command: &str, cwd: &Path, root: &Path) -> bool {
    if report_log_query(command, cwd, root) {
        return true;
    }
    let Some((verb, args)) = tokens(command) else {
        return false;
    };
    let Some(file) = local_arguments(verb, &args) else {
        return false;
    };
    trusted_inspection(cwd, root, file)
}

fn diff_summary(value: &str) -> bool {
    matches!(
        value,
        "--stat" | "--shortstat" | "--numstat" | "--name-only" | "--name-status"
    )
}

fn bounded_count(v: &str) -> bool {
    !v.is_empty()
        && v.bytes().all(|b| b.is_ascii_digit())
        && v.parse::<u16>().is_ok_and(|n| (1..=100).contains(&n))
}

#[cfg(unix)]
fn ref_name(value: &str) -> bool {
    value.len() <= 1024
        && !value.starts_with('-')
        && !value.contains("..")
        && value.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with('.')
                && !part.ends_with(".lock")
                && part
                    .chars()
                    .all(|c| c.is_alphanumeric() || "_.-+".contains(c))
        })
}

#[cfg(unix)]
fn revision_range(value: &str) -> bool {
    let endpoint = |name: &str| matches!(name, "@{u}" | "@{upstream}") || ref_name(name);
    value
        .split_once("...")
        .or_else(|| value.split_once(".."))
        .is_some_and(|(a, b)| endpoint(a) && endpoint(b))
}

// Ranges always need a reviewer. They are neither paths nor an implicit
// grant of arbitrary revision expressions, output formats or Git flags.
#[cfg(unix)]
pub(super) fn review_summary(command: &str) -> bool {
    tokens(command).is_some_and(|(verb, args)| summary(verb, &args))
}

#[cfg(unix)]
fn summary(verb: &str, args: &[&str]) -> bool {
    if !matches!(verb, "log" | "diff") {
        return false;
    }
    let mut range = false;
    let mut options = Vec::new();
    for arg in args {
        if arg.contains("..") {
            if range || options.last() == Some(&"-n") || !revision_range(arg) {
                return false;
            }
            range = true;
        } else {
            options.push(*arg);
        }
    }
    if verb == "diff" {
        return range
            && options.iter().any(|v| diff_summary(v))
            && options.iter().all(|v| {
                diff_summary(v) || matches!(*v, "--no-ext-diff" | "--no-textconv" | "--no-color")
            });
    }
    match options.as_slice() {
        ["--oneline"] => range,
        ["--oneline", n] | [n, "--oneline"] => n
            .strip_prefix("--max-count=")
            .or_else(|| n.strip_prefix('-'))
            .is_some_and(bounded_count),
        ["--oneline", "-n", n] | ["-n", n, "--oneline"] => bounded_count(n),
        _ => false,
    }
}

#[cfg(unix)]
pub(super) fn sequence_step(
    command: &str,
    cwd: &Path,
    root: &Path,
    check_files: bool,
) -> Option<Command> {
    let (verb, args) = tokens(command)?;
    let file = if summary(verb, &args) {
        None
    } else {
        local_arguments(verb, &args)?
    };
    if check_files && !trusted_inspection(cwd, root, file) {
        return None;
    }
    Some(inspection_command(verb, &args, true))
}

fn trusted_inspection(cwd: &Path, root: &Path, file: Option<&str>) -> bool {
    let (Ok(root), Ok(cwd)) = (validate_root(root), cwd.canonicalize()) else {
        return false;
    };
    let head = root.join(".git/HEAD");
    system_git().is_file()
        && !system_git().starts_with(&root)
        && cwd.starts_with(&root)
        && !sensitive_path(&cwd)
        && head.is_file()
        && head.canonicalize().is_ok_and(|path| path == head)
        && file.is_none_or(|file| super::query::trusted_target(&cwd, &root, file, false))
}

fn local_arguments<'a>(verb: &str, args: &[&'a str]) -> Option<Option<&'a str>> {
    let (options, file) = match args.iter().position(|v| *v == "--") {
        None => (args, None),
        Some(i) if i + 2 == args.len() && !args[i + 1].starts_with(['-', '/']) => {
            (&args[..i], Some(args[i + 1]))
        }
        _ => return None,
    };
    let allowed = match verb {
        "status" => options.iter().all(|v| {
            matches!(
                *v,
                "--short"
                    | "--branch"
                    | "--porcelain"
                    | "--porcelain=v1"
                    | "--porcelain=v2"
                    | "--untracked-files=no"
                    | "-uno"
                    | "-s"
                    | "-b"
                    | "-sb"
                    | "-bs"
            )
        }),
        "branch" => file.is_none() && matches!(options, [] | ["--show-current"] | ["--list"]),
        "rev-parse" => {
            file.is_none()
                && matches!(
                    options,
                    ["--show-toplevel"]
                        | ["HEAD"]
                        | ["--abbrev-ref" | "--short" | "--verify", "HEAD"]
                )
        }
        "ls-files" => options
            .iter()
            .all(|v| matches!(*v, "--cached" | "--deleted" | "--modified" | "-m" | "-d")),
        "diff" => {
            (file.is_some() || options.iter().any(|v| diff_summary(v)))
                && options.iter().all(|v| {
                    diff_summary(v)
                        || matches!(
                            *v,
                            "--cached"
                                | "--staged"
                                | "--no-ext-diff"
                                | "--no-textconv"
                                | "--no-color"
                                | "HEAD"
                        )
                })
        }
        _ => false,
    };
    allowed.then_some(file)
}

fn tokens(command: &str) -> Option<(&str, Vec<&str>)> {
    if command.len() > 4096 || command.chars().any(char::is_control) {
        return None;
    }
    let mut args = command.split_ascii_whitespace();
    if args.next()? != "git" {
        return None;
    }
    let mut args = args.peekable();
    if args.peek() == Some(&"--no-pager") {
        args.next();
    }
    let verb = args.next()?;
    if !matches!(
        verb,
        "status" | "diff" | "show" | "log" | "ls-files" | "rev-parse" | "branch"
    ) {
        return None;
    }
    let args: Vec<_> = args.collect();
    let ordinary = command
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || b" _./-=".contains(&c));
    #[cfg(unix)]
    let ordinary = ordinary || summary(verb, &args);
    if !ordinary {
        return None;
    }
    if args.iter().any(|v| {
        v.starts_with("--output")
            || v.starts_with("--exec")
            || v.starts_with("--config")
            || v.starts_with("--ext-diff")
            || v.starts_with("--textconv")
    }) {
        return None;
    }
    if verb == "branch" && !matches!(args.as_slice(), [] | ["--show-current"] | ["--list"]) {
        return None;
    }
    Some((verb, args))
}

pub(super) fn inspection(command: &str) -> Option<Command> {
    if let Some(query) = report::log(command).or_else(|| report::show(command)) {
        return Some(query);
    }
    let (verb, args) = tokens(command)?;
    let local = local_arguments(verb, &args).is_some();
    #[cfg(unix)]
    let local = local || summary(verb, &args);
    Some(inspection_command(verb, &args, local))
}

fn inspection_command(verb: &str, args: &[&str], local: bool) -> Command {
    let mut cmd = Command::new(if local {
        system_git()
    } else {
        Path::new("git")
    });
    cmd.args([
        "--no-optional-locks",
        "--no-pager",
        "-c",
        "core.fsmonitor=false",
    ]);
    if local {
        // No recursive Git when the repo contains untrusted submodules.
        // Only the report show plan supplies Git pathspecs. Every one of
        // those is generated by the host to exclude protected files.
        if verb != "show" {
            cmd.arg("--literal-pathspecs");
        }
        if matches!(verb, "log" | "show") {
            cmd.arg("--no-replace-objects");
        }
        cmd.args(["-c", "submodule.recurse=false"]);
    }
    cmd.arg(verb);
    if local && matches!(verb, "status" | "diff" | "show") {
        cmd.arg("--ignore-submodules=all");
    }
    if matches!(verb, "show" | "diff" | "log") {
        cmd.args(["--no-ext-diff", "--no-textconv"]);
    }
    cmd.args(args);
    #[cfg(unix)]
    if local && summary(verb, args) {
        // A missing remote must fail so || runs. It must never be treated
        // as a same-named file filter returning a misleading empty result.
        cmd.arg("--");
    }
    cmd
}

pub(super) fn project_metadata(
    root: &Path,
    scratch: &Path,
    vars: &mut BTreeMap<OsString, OsString>,
    args: &[OsString],
    read: &mut Vec<PathBuf>,
) -> Result<()> {
    let git = root.join(".git");
    if !git.is_dir() {
        // Do not let Git discover an unfiltered repository under cwd or
        // follow a worktree pointer if .git changed after the approval.
        vars.insert("GIT_DIR".into(), scratch.join("no-repo").into_os_string());
        return Ok(());
    }
    ensure!(
        git.canonicalize()? == git,
        "linked Git directory is outside this workspace"
    );
    let view = scratch.join("git-view");
    fs::create_dir(&view)?;
    for member in ["HEAD", "refs", "packed-refs", "shallow", "index", "objects"] {
        let source = git.join(member);
        if !source.try_exists()? {
            continue;
        }
        ensure!(
            source.canonicalize()? == source,
            "linked Git metadata is not supported"
        );
        // Git interprets a symlink at HEAD as a symbolic reference and
        // rejects an absolute link. Copy the small value as a regular file.
        if member == "HEAD" {
            use std::io::Read;
            let mut input = super::snapshot::open_source(&source)?.take(4097);
            let mut output = fs::File::create_new(view.join("HEAD"))?;
            ensure!(
                std::io::copy(&mut input, &mut output)? <= 4096,
                "oversized Git HEAD"
            );
            continue;
        }
        // For an isolated verification the working tree is a disposable
        // copy. Grant only these data paths in the original repository.
        read.push(source.clone());
        let key = match member {
            "index" => Some("GIT_INDEX_FILE"),
            "objects" => Some("GIT_OBJECT_DIRECTORY"),
            _ => None,
        };
        if let Some(key) = key {
            vars.insert(key.into(), source.into_os_string());
        } else {
            #[cfg(unix)]
            std::os::unix::fs::symlink(source, view.join(member))?;
            #[cfg(windows)]
            copy_refs(&source, &view.join(member))?;
        }
    }
    #[cfg(unix)]
    upstream::project(args, &git, &view, vars);
    #[cfg(not(unix))]
    let _ = args;
    vars.insert("GIT_DIR".into(), view.into_os_string());
    Ok(())
}

// Windows cannot assume symlink privileges. Never copy or parse repository
// configuration and keep refs small, even if supplied by an untrusted repo.
#[cfg(windows)]
fn copy_refs(source: &Path, dest: &Path) -> Result<()> {
    use std::io::Read;
    let mut available = 16 * 1024 * 1024u64;
    let mut count = 0;
    let mut stack = vec![(source.to_owned(), dest.to_owned())];
    while let Some((from, to)) = stack.pop() {
        count += 1;
        ensure!(
            count < 32768 && from.canonicalize()? == from && !sensitive_path(&from),
            "unsupported Git reference"
        );
        if from.is_dir() {
            fs::create_dir(&to)?;
            for entry in fs::read_dir(from)? {
                let entry = entry?;
                stack.push((entry.path(), to.join(entry.file_name())));
            }
        } else {
            let mut file = super::snapshot::open_source(&from)?.take(available + 1);
            let mut out = fs::File::create_new(to)?;
            let n = std::io::copy(&mut file, &mut out)?;
            available = available.checked_sub(n).context("oversized Git metadata")?;
        }
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn ranges_require_review_and_only_allow_summary_formats() {
    for line in [
        "git log --oneline origin/HEAD..HEAD",
        "git log --oneline @{u}..HEAD",
        "git log --oneline -15 @{upstream}..HEAD",
        "git --no-pager log --oneline 010abc12..topic/release-2",
        "git diff --stat upstream/v1.0...feature/topic",
        "git diff remote/中文..HEAD --name-only",
    ] {
        assert!(review_summary(line), "{line}");
        let (name, args) = tokens(line).unwrap();
        assert!(local_arguments(name, &args).is_none(), "{line}");
    }
    for line in [
        "git log --oneline --all",
        "git log --oneline origin/main..HEAD --output=out",
        "git log --oneline @{0}..HEAD",
        "git log --oneline -n origin/main..HEAD 5",
        "git log --oneline ../main..HEAD",
        "git log --oneline --help..HEAD",
        "git log --oneline /tmp/file..HEAD",
        "git log --oneline refs/heads/main..HEAD:path",
        "git diff --stat HEAD..topic --ext-diff",
        "git diff --stat HEAD..topic -- .env",
        "git diff origin/main..HEAD",
        "git diff --stat HEAD..topic..other",
    ] {
        assert!(!review_summary(line), "{line}");
    }
}
