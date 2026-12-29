//! Reports use the same private Git view as status and diff. Build literal
//! argv for a time-window log or a single commit. The caller never supplies
//! revision expressions, pathspecs or pipelines.
use super::*;

// Permit --since="yesterday 18:00" and --pretty=format:'%h|%s', but
// never concatenate fragments or treat an unquoted pipe as literal data.
fn option(line: &str) -> Option<(String, &str)> {
    let i = line.find([' ', '\'', '"']).unwrap_or(line.len());
    let (prefix, rest) = line.split_at(i);
    if prefix.contains(['|', '<', '>']) {
        return None;
    }
    if !rest.starts_with(['\'', '"']) {
        return Some((prefix.to_owned(), rest));
    }
    if !prefix.ends_with('=') && !matches!(prefix, "--pretty=format:" | "--date=format:") {
        return None;
    }
    let (value, tail) = rest[1..].split_once(rest.chars().next()?)?;
    if !tail.is_empty() && !tail.starts_with(' ') {
        return None;
    }
    Some((format!("{prefix}{value}"), tail))
}

fn format_fields(value: &str) -> bool {
    // Commit metadata and message fields only. In particular, no signature
    // verification, mailmap, decoration, terminal escapes or padding codes.
    let plain = |s: &str| {
        s.chars()
            .all(|c| c.is_alphanumeric() || " .,|:_-[]<>".contains(c))
    };
    let mut fields = value.split('%');
    value.contains('%')
        && fields.next().is_some_and(plain)
        && fields.all(|field| {
            [
                "H", "h", "s", "b", "B", "an", "ae", "ad", "ai", "aI", "at", "as", "cn", "ce",
                "cd", "ci", "cI", "ct", "cs", "n", "x09",
            ]
            .iter()
            .any(|code| field.strip_prefix(code).is_some_and(plain))
        })
}

fn presentation(arg: &str) -> bool {
    if matches!(arg, "--oneline" | "--no-color" | "--no-patch") || diff_summary(arg) {
        return true;
    }
    match arg.split_once('=') {
        Some(("--date", "short" | "iso" | "iso-strict" | "local" | "relative")) => true,
        Some(("--date", value)) => value.strip_prefix("format:").is_some_and(|fmt| {
            let mut text = fmt.chars();
            if fmt.len() > 80 || !fmt.contains('%') {
                return false;
            }
            while let Some(c) = text.next() {
                if c == '%' {
                    if !text.next().is_some_and(|code| "YymdHMSzFT".contains(code)) {
                        return false;
                    }
                } else if !" -/:.T".contains(c) {
                    return false;
                }
            }
            true
        }),
        Some(("--pretty", "oneline" | "short" | "medium")) => true,
        Some(("--pretty", value)) => format_fields(value.strip_prefix("format:").unwrap_or(value)),
        Some(("--format", value)) => format_fields(value),
        _ => false,
    }
}

fn arguments<'a>(line: &'a str, verb: &str) -> Option<&'a str> {
    if line.len() > 4096 || line.chars().any(char::is_control) {
        return None;
    }
    let mut rest = line
        .trim_matches(' ')
        .strip_prefix("git ")?
        .trim_start_matches(' ');
    rest = rest
        .strip_prefix("--no-pager ")
        .unwrap_or(rest)
        .trim_start_matches(' ');
    Some(
        rest.strip_prefix(verb)?
            .strip_prefix(' ')?
            .trim_start_matches(' '),
    )
}

fn log_args(line: &str) -> Option<Vec<String>> {
    let mut rest = arguments(line, "log")?;
    let mut args = Vec::new();
    let mut since = false;
    while !rest.is_empty() {
        let (arg, tail) = option(rest)?;
        rest = tail.trim_start_matches(' ');
        let valid = presentation(&arg)
            || match arg.split_once('=') {
                None => {
                    matches!(
                        arg.as_str(),
                        "--all" | "--no-merges" | "--first-parent" | "--reverse"
                    ) || arg.strip_prefix('-').is_some_and(bounded_count)
                }
                Some((_, value)) if value.trim().is_empty() || value.starts_with('-') => false,
                Some((key @ ("--since" | "--after" | "--until" | "--before"), value)) => {
                    since |= matches!(key, "--since" | "--after");
                    value.len() <= 64
                        && value
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b" .:+-".contains(&b))
                }
                Some(("--author", value)) => {
                    value.len() <= 256
                        && value
                            .chars()
                            .all(|c| c.is_alphanumeric() || " ._@+-".contains(c))
                }
                Some(("--max-count", value)) => bounded_count(value),
                _ => false,
            };
        if !valid {
            return None;
        }
        args.push(arg);
    }
    since.then_some(args)
}

pub(super) fn log(line: &str) -> Option<Command> {
    let args = log_args(line)?;
    let mut cmd = inspection_command("log", &[], true);
    cmd.args(args).arg("--");
    Some(cmd)
}

/// Repeat the same selection without any user-controlled output fields.
/// A commit message can contain a convincing list of unrelated hashes.
pub fn report_log_ids_command(line: &str) -> Option<String> {
    let mut out = String::from("git log --format=%H");
    for arg in log_args(line)? {
        if presentation(&arg) {
            continue;
        }
        out.push(' ');
        if let Some((key, value)) = arg.split_once('=') {
            // log_args accepts no quotes or expansions in filter values.
            out.push_str(&format!("{key}='{value}'"));
        } else {
            out.push_str(&arg);
        }
    }
    (out.len() <= 4096).then_some(out)
}

fn show_args(line: &str) -> Option<(&str, Vec<String>)> {
    let mut rest = arguments(line, "show")?;
    let mut commit = None;
    let mut args = Vec::new();
    while !rest.is_empty() {
        let word = rest.split(' ').next()?;
        if (7..=40).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_hexdigit()) {
            if commit.replace(word).is_some() {
                return None;
            }
            rest = rest[word.len()..].trim_start_matches(' ');
            continue;
        }
        let (arg, tail) = option(rest)?;
        if !presentation(&arg)
            && !matches!(
                arg.as_str(),
                "-p" | "--patch" | "-s" | "--format=" | "--pretty=format:"
            )
        {
            return None;
        }
        args.push(arg);
        rest = tail.trim_start_matches(' ');
    }
    Some((commit?, args))
}

/// Return the single validated hash, never a matching substring of an option.
pub fn report_show_commit(line: &str) -> Option<&str> {
    Some(show_args(line)?.0)
}

pub(super) fn show(line: &str) -> Option<Command> {
    let (commit, args) = show_args(line)?;
    let mut cmd = inspection_command("show", &[], true);
    // A bare object ID could be a blob. Require a commit and never let Git
    // pair a protected path with an ordinary one during rename detection.
    cmd.arg("--no-renames")
        .args(args)
        .arg(format!("{commit}^{{commit}}"))
        .arg("--");
    // Objects live in packfiles, so filesystem policies alone cannot hide
    // a tracked secret. Exclude both files and descendants at any depth.
    let mut exclude = |pattern: &str| {
        for tail in ["", "/**"] {
            cmd.arg(format!(":(top,glob,icase,exclude)**/{pattern}{tail}"));
        }
    };
    for name in SENSITIVE_NAMES
        .iter()
        .copied()
        .chain([".env.*", ".git", "*[ .]"])
    {
        exclude(name);
    }
    for suffix in SENSITIVE_SUFFIXES {
        exclude(&format!("*{suffix}"));
    }
    Some(cmd)
}
