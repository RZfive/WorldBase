//! Additional, narrowly typed read-only operations for model-reviewed
//! inspection. Never grant the guest broader access to the Git directory.
use super::*;
use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
};
mod attributes;
#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests;

const MAX_TEXT: u64 = 8 * 1024 * 1024;

fn metadata_name(name: &str, listing: bool) -> bool {
    if name.len() > 256 || sensitive_path(Path::new(name)) {
        return false;
    }
    match name.strip_prefix(".git/") {
        Some("index") => listing,
        Some("HEAD" | "ORIG_HEAD" | "MERGE_HEAD" | "packed-refs" | "logs/HEAD") => true,
        Some(path) => path
            .strip_prefix("refs/heads/")
            .or_else(|| path.strip_prefix("refs/remotes/"))
            .is_some_and(|tail| {
                tail.split('/').all(|item| {
                    !item.is_empty()
                        && !item.starts_with('.')
                        && !item.contains("..")
                        && !item.ends_with('.')
                        && !item.ends_with(".lock")
                        && item
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                })
            }),
        None => false,
    }
}

// Require original, regular files. Check every component, including dangling
// links, before accepting a file that legitimately does not exist.
fn metadata_input(root: &Path, name: &str, listing: bool) -> Result<Option<fs::File>> {
    ensure!(metadata_name(name, listing), "unsupported Git path");
    let mut current = root.to_owned();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        current.push(part);
        let info = match current.symlink_metadata() {
            Ok(m) => m,
            Err(e) if part != ".git" && e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(None)
            }
            Err(e) => return Err(e.into()),
        };
        if parts.peek().is_some() {
            ensure!(
                info.is_dir() && current.canonicalize()? == current,
                "untrusted Git directory"
            );
        } else {
            ensure!(info.is_file(), "untrusted Git file");
        }
    }
    let file = open_authorized_file(&current)?;
    let limit = if listing { 512 * 1024 * 1024 } else { MAX_TEXT };
    ensure!(
        file.metadata()?.len() <= limit,
        "Git inspection target too large"
    );
    Ok(Some(file))
}

#[derive(Default)]
pub(super) struct Inputs {
    files: BTreeMap<String, bool>,
    reports: BTreeSet<attributes::Report>,
}

impl Inputs {
    pub(super) fn new() -> Self {
        Self::default()
    }
}

// Feed the fixed programs only the requested metadata. Missing refs and
// absent merge markers remain absent so the program reports normal errors.
// ls gets a sparse placeholder with size and timestamp, never index bytes.
pub(super) fn stage(inputs: &Inputs, root: &Path, tmp: &Path) -> Result<()> {
    if inputs.files.is_empty() && inputs.reports.is_empty() {
        return Ok(());
    }
    let scratch = tmp.join("inspection");
    fs::DirBuilder::new().mode(0o700).create(&scratch)?;
    let mut remaining = 16 * 1024 * 1024u64;
    for report in &inputs.reports {
        report.stage(root, &scratch)?;
    }
    for (name, listing) in &inputs.files {
        let Some(input) = metadata_input(root, name, *listing)? else {
            continue;
        };
        let meta = input.metadata()?;
        let target = scratch.join(name);
        fs::create_dir_all(target.parent().context("invalid Git input")?)?;
        let mut out = fs::File::create_new(&target)?;
        if *listing {
            out.set_len(meta.len())?;
        } else {
            let n = std::io::copy(&mut input.take(remaining.min(MAX_TEXT) + 1), &mut out)?;
            ensure!(n <= MAX_TEXT, "oversized Git file");
            remaining = remaining.checked_sub(n).context("too many Git bytes")?;
        }
        out.set_modified(meta.modified()?)?;
        out.set_permissions(fs::Permissions::from_mode(
            meta.permissions().mode() & 0o777,
        ))?;
    }
    Ok(())
}

pub(super) fn merge_stderr(part: &str) -> (&str, bool) {
    match part.strip_suffix(" 2>&1") {
        Some(cmd) => (cmd.trim_end_matches(' '), true),
        None => (part, false),
    }
}

// Exactly one labelled cat, with one literal file. Output never becomes code.
pub(super) fn labelled_cat(part: &str) -> Option<(&str, &str)> {
    let (label, inner) = part
        .strip_prefix("echo \"")?
        .strip_suffix(")\"")?
        .split_once("=$(")?;
    if label.is_empty()
        || label.len() > 64
        || !label.starts_with(char::is_alphanumeric)
        || !label
            .chars()
            .all(|c| c.is_alphanumeric() || "/_-. ".contains(c))
    {
        return None;
    }
    if query::words(merge_stderr(inner).0.strip_prefix("cat ")?)?.len() != 1 {
        return None;
    }
    Some((label, inner))
}

fn bounded_count(args: &[&str]) -> bool {
    match args {
        [] => true,
        [n] => n.strip_prefix('-').is_some_and(query::lines),
        ["-n", n] => query::lines(n),
        _ => false,
    }
}

// Keep patterns literal argv, allowing a small extended-regexp vocabulary
// for refs/(heads|remotes)/ while excluding options, files and backreferences.
fn grep_args(input: &str) -> Option<Vec<&str>> {
    let (pattern, rest) = input.strip_prefix("-E '")?.split_once('\'')?;
    if pattern.is_empty()
        || pattern.len() > 128
        || pattern.starts_with('-')
        || !pattern
            .chars()
            .all(|c| c.is_alphanumeric() || "_/.()|- ".contains(c))
        || !(rest.is_empty() || rest.starts_with(' '))
    {
        return None;
    }
    let mut args = vec!["-E", pattern];
    args.extend(query::words(rest)?);
    Some(args)
}

fn args(part: &str) -> Option<(&str, Vec<&str>)> {
    let (name, rest) = part.split_once(' ').unwrap_or((part, ""));
    let args = if name == "grep" && rest.starts_with("-E '") {
        grep_args(rest)?
    } else {
        query::words(rest)?
    };
    Some((name, args))
}

fn grep_filter(args: &[&str]) -> bool {
    matches!(args,[prefix @ ..,pattern] if !pattern.starts_with('-') && pattern.len()<=256 &&
        prefix.iter().all(|flag| query::flags(flag,"EinFHwc")))
}

// Every pipe consumer reads only stdin, with no new file or program operands.
pub(super) fn filter(part: &str) -> Option<Command> {
    let (name, args) = args(part)?;
    let allowed = match (name, args.as_slice()) {
        ("head" | "tail", opts) => bounded_count(opts),
        ("wc", [] | ["-l" | "-c" | "-w"]) => true,
        ("grep", opts) => grep_filter(opts),
        ("sed", ["-n", range]) => query::sed_range(range),
        _ => false,
    };
    allowed.then(|| query::literal_command(name, &args))
}

// An absent input can be the condition of an explicit fallback. Keep it
// literal and confined. Errors other than a missing leaf, including a
// dangling symlink or an unresolved parent, must still fail preflight.
fn absent_input(cwd: &Path, root: &Path, file: &str) -> bool {
    let relative = file.strip_prefix("./").unwrap_or(file);
    if relative
        .split('/')
        .any(|p| p.is_empty() || p.starts_with('.'))
    {
        return false;
    }
    let target = cwd.join(relative);
    let Some(parent) = target.parent() else {
        return false;
    };
    target.starts_with(root)
        && !sensitive_path(&target)
        && parent
            .canonicalize()
            .is_ok_and(|p| p == parent && p.is_dir())
        && target
            .symlink_metadata()
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

pub(super) fn file_query(
    part: &str,
    cwd: &Path,
    root: &Path,
    check: bool,
    has_fallback: bool,
    inputs: &mut Inputs,
) -> Option<(Command, bool)> {
    if let Some(report) = attributes::Report::parse(part) {
        if check {
            if cwd != root {
                return None;
            }
            report.validate(root).ok()?;
        }
        inputs.reports.insert(report);
        return Some((query::literal_command("cat", &[report.filename()]), true));
    }
    let (name, args) = args(part)?;
    let files = match (name, args.as_slice()) {
        ("cat", files) => files,
        ("ls", [flag, files @ ..]) if query::flags(flag, "1lahAtSr") => files,
        ("ls", files) => files,
        ("head" | "tail", [opts @ .., file]) if bounded_count(opts) => std::slice::from_ref(file),
        ("grep", [opts @ .., file]) if grep_filter(opts) => std::slice::from_ref(file),
        ("sed", ["-n", range, file]) if query::sed_range(range) => std::slice::from_ref(file),
        ("wc", ["-l" | "-c" | "-w", file]) => std::slice::from_ref(file),
        _ => return None,
    };
    if !(1..=8).contains(&files.len()) {
        return None;
    }
    let git = files[0].starts_with(".git/");
    let listing = name == "ls";
    for file in files {
        if git {
            if !metadata_name(file, listing) {
                return None;
            }
            if check {
                if cwd != root {
                    return None;
                }
                metadata_input(root, file, listing).ok()?;
            }
            inputs
                .files
                .entry(file.to_string())
                .and_modify(|only_listing| *only_listing &= listing)
                .or_insert(listing);
        } else if file.starts_with('-')
            || file.starts_with(".git/")
            || (check
                && !query::trusted_target(cwd, root, file, listing)
                && !(has_fallback && absent_input(cwd, root, file)))
        {
            return None;
        }
    }
    Some((query::literal_command(name, &args), git))
}
