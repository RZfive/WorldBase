//! Use the same grammar for approval and execution. A matched command is given
//! literal arguments and a read-only profile even if an input disappears.
use super::*;

fn simple(line: &str) -> bool {
    line.len() <= 2048
        && line
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" /_-.".contains(&b))
}

pub(super) fn trusted_target(cwd: &Path, root: &Path, file: &str, directory: bool) -> bool {
    if file.starts_with(['/', '-']) || file.split('/').any(|p| p.starts_with('.') || p.is_empty()) {
        return false;
    }
    let full = cwd.join(file);
    let Ok(target) = full.canonicalize() else {
        return false;
    };
    if full != target || sensitive_path(&target) || !target.starts_with(root) {
        return false;
    }
    let Ok(metadata) = target.metadata() else {
        return false;
    };
    if directory && metadata.is_dir() {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return false;
        }
    }
    metadata.is_file() && metadata.len() <= 2 * 1024 * 1024
}

pub(super) fn lines(count: &str) -> bool {
    count.parse::<u32>().is_ok_and(|n| (1..=1000).contains(&n))
}

pub(super) fn sed_range(script: &str) -> bool {
    let Some(range) = script.strip_suffix('p') else {
        return false;
    };
    let number = |value: &str| value.parse::<u32>().ok().filter(|n| *n > 0);
    match range.split_once(',') {
        None => number(range).is_some(),
        Some((a, b)) => {
            matches!((number(a), number(b)), (Some(a), Some(b)) if b >= a && b - a < 1000)
        }
    }
}

// A token can be a plain literal or one single/double-quoted literal. No
// expansion, escapes, concatenation of quote styles, operators or comments.
fn literal(word: &str) -> Option<&str> {
    let value = if word.starts_with(['\'', '"']) {
        let quote = word.chars().next()?;
        word.strip_prefix(quote)?.strip_suffix(quote)?
    } else {
        word
    };
    (!value.is_empty()
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || "/_-., ".contains(c)))
    .then_some(value)
}

pub(super) fn words(line: &str) -> Option<Vec<&str>> {
    let mut rest = line;
    let mut words = Vec::new();
    while !rest.is_empty() {
        rest = rest.trim_start_matches(' ');
        if rest.is_empty() {
            break;
        }
        let end = if rest.starts_with(['\'', '"']) {
            rest[1..].find(rest.chars().next()?)? + 2
        } else {
            rest.find(' ').unwrap_or(rest.len())
        };
        words.push(literal(&rest[..end])?);
        rest = &rest[end..];
        if !rest.is_empty() && !rest.starts_with(' ') {
            return None;
        }
    }
    Some(words)
}

pub(super) fn flags(option: &str, allowed: &str) -> bool {
    option
        .strip_prefix('-')
        .is_some_and(|v| !v.is_empty() && v.len() <= 8 && v.chars().all(|c| allowed.contains(c)))
}

pub(super) fn parse<'a>(
    line: &'a str,
    cwd: &Path,
    root: &Path,
    review: bool,
    check_files: bool,
) -> Option<(&'a str, Vec<&'a str>)> {
    if !cfg!(any(unix, windows)) || line.len() > 2048 {
        return None;
    }
    let (name, rest) = line
        .trim_matches(' ')
        .split_once(' ')
        .unwrap_or((line.trim_matches(' '), ""));
    let args: Vec<_> = if simple(line) {
        rest.split_ascii_whitespace().collect()
    } else if review && cfg!(unix) {
        words(rest)?
    } else {
        return None;
    };
    let files: &[&str] = match (name, args.as_slice()) {
        ("echo", [word]) if word.bytes().all(|b| b.is_ascii_alphanumeric()) => &[],
        ("type", [file]) if cfg!(windows) => std::slice::from_ref(file),
        ("dir", [] | ["/b"]) if cfg!(windows) && review => &[],
        ("dir", [file] | ["/b", file]) if cfg!(windows) && review => std::slice::from_ref(file),
        _ if cfg!(windows) => return None,
        ("pwd", []) | ("ls", [] | ["-l"] | ["-1"]) => &[],
        ("ls", [opt] | [opt, _]) if review && flags(opt, "1lahAtSr") => &args[1..],
        ("ls", [file] | ["-l" | "-1", file]) | ("cat", [file]) | ("wc", ["-l" | "-c", file]) => {
            std::slice::from_ref(file)
        }
        ("head" | "tail", ["-n", count, file]) if lines(count) => std::slice::from_ref(file),
        _ if !review => return None,
        ("head" | "tail", [file]) => std::slice::from_ref(file),
        ("head" | "tail", [n, file]) if n.strip_prefix('-').is_some_and(lines) => {
            std::slice::from_ref(file)
        }
        ("cat", ["-n", files @ ..]) | ("wc", ["-l" | "-c" | "-w", files @ ..]) => files,
        ("cat" | "wc", files) => files,
        ("sed", ["-n", script, file]) if sed_range(script) => std::slice::from_ref(file),
        ("rg", ["--files"] | ["--files", _]) => &args[1..],
        ("grep" | "rg", [prefix @ .., pattern, file])
            if !pattern.starts_with('-')
                && pattern.len() <= 256
                && prefix.iter().all(|arg| flags(arg, "inFHlwc")) =>
        {
            std::slice::from_ref(file)
        }
        _ => return None,
    };
    if files.iter().any(|arg| arg.starts_with('-')) {
        return None;
    }
    if !check_files {
        return Some((name, args));
    }
    let root = validate_root(root).ok()?;
    let cwd = cwd.canonicalize().ok()?;
    if !cwd.starts_with(&root)
        || sensitive_path(&cwd)
        || files.len() > 8
        || (files.is_empty() && matches!(name, "cat" | "wc"))
    {
        return None;
    }
    let directory =
        matches!(name, "ls" | "dir") || (name == "rg" && args.first() == Some(&"--files"));
    for file in files {
        let path = if review {
            if directory && *file == "." {
                continue;
            }
            let plain = file.strip_prefix("./").unwrap_or(file);
            if directory {
                plain.strip_suffix('/').unwrap_or(plain)
            } else {
                plain
            }
        } else {
            file
        };
        if !trusted_target(&cwd, &root, path, directory) {
            return None;
        }
    }
    #[cfg(unix)]
    if name == "rg" && (!ripgrep().is_file() || ripgrep().starts_with(&root)) {
        return None;
    }
    Some((name, args))
}

/// Preserve strict-mode grants. The review grammar below is intentionally
/// separate so enabling a new managed-review shortcut cannot widen them.
pub fn read_only_query(command: &str, cwd: &Path, root: &Path) -> bool {
    parse(command, cwd, root, false, true).is_some()
}
pub fn review_only_query(command: &str, cwd: &Path, root: &Path) -> bool {
    parse(command, cwd, root, true, true).is_some()
        || super::git::local_inspection(command, cwd, root)
}

#[cfg(not(windows))]
fn ripgrep() -> &'static Path {
    // Pin a single host installation for the lifetime of the reviewer and
    // executor. Never search the task's PATH or fall back to a shell.
    static RG: std::sync::LazyLock<PathBuf> = std::sync::LazyLock::new(|| {
        for path in ["/usr/bin/rg", "/opt/homebrew/bin/rg", "/usr/local/bin/rg"] {
            if let Ok(target) = Path::new(path).canonicalize() {
                if target.is_file()
                    && (target == Path::new(path)
                        || target.starts_with("/opt/homebrew/Cellar/ripgrep")
                        || target.starts_with("/usr/local/Cellar/ripgrep"))
                {
                    return target;
                }
            }
        }
        #[cfg(target_os = "macos")]
        for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
            let Ok(relative) = dir.strip_prefix("/Applications") else {
                continue;
            };
            let mut parts = relative.iter();
            if parts
                .next()
                .is_some_and(|app| Path::new(app).extension() == Some(OsStr::new("app")))
                && parts.next() == Some(OsStr::new("Contents"))
                && parts.next() == Some(OsStr::new("Resources"))
                && trusted_tool_dir(&dir)
            {
                let path = dir.join("rg");
                if path.is_file() && path.canonicalize().is_ok_and(|target| target == path) {
                    return path;
                }
            }
        }
        PathBuf::from("/usr/bin/rg")
    });
    &RG
}

pub fn query_command(command: &str, cwd: &Path, root: &Path) -> Option<Command> {
    #[cfg(unix)]
    if let Some(plan) = super::sequence::compile(command, cwd, root, false) {
        return Some(plan.command);
    }
    if let Some(cmd) = super::git::inspection(command) {
        return Some(cmd);
    }
    let (name, args) = parse(command, cwd, root, true, false)?;
    #[cfg(windows)]
    {
        let system = PathBuf::from(env::var_os("SystemRoot")?);
        if !system.is_absolute() {
            return None;
        }
        let mut cmd = Command::new(system.join("System32/cmd.exe"));
        cmd.args(["/D", "/V:OFF", "/C", name]).args(args);
        Some(cmd)
    }
    #[cfg(not(windows))]
    Some(literal_command(name, &args))
}

#[cfg(not(windows))]
pub(super) fn literal_command(name: &str, args: &[&str]) -> Command {
    let program = match name {
        "cat" | "ls" | "pwd" | "echo" => Path::new("/bin").join(name),
        "rg" => ripgrep().to_owned(),
        _ => Path::new("/usr/bin").join(name),
    };
    let mut cmd = Command::new(program);
    if name == "rg" {
        cmd.arg("--no-config");
    }
    cmd.args(args);
    cmd
}
