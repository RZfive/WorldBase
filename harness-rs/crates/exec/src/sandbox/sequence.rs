//! A bounded sequence needs one model decision for the complete action. No
//! segment can claim the independent, local shortcut. The dispatcher contains
//! quoted positionals and host-selected control operators. No original input
//! is ever parsed by the shell.
use super::*;

pub fn reviewable_sequence(command: &str, cwd: &Path, root: &Path) -> bool {
    command.contains("&&")
        && !command.contains([';', '|', '$', '>'])
        && reviewable_inspection(command, cwd, root)
}

pub fn reviewable_inspection(command: &str, cwd: &Path, root: &Path) -> bool {
    #[cfg(unix)]
    {
        compile(command, cwd, root, true).is_some()
    }
    #[cfg(not(unix))]
    {
        let _ = (command, cwd, root);
        false
    }
}

#[cfg(unix)]
const MARKER: &str = "worldbase-read-sequence-v1";

#[cfg(unix)]
fn separator(part: &str) -> Option<Command> {
    // The decoration is data. Accept one literal label, irrespective of the
    // choice of punctuation, without extending the grammar for file names.
    let raw = part.strip_prefix("echo ")?.trim_start_matches(' ');
    let label = if raw.starts_with(['\'', '"']) {
        let quote = raw.chars().next()?;
        raw.strip_prefix(quote)?.strip_suffix(quote)?
    } else {
        if raw.contains(' ') {
            return None;
        }
        raw
    };
    if !(1..=100).contains(&label.len())
        || (label.starts_with('-') && !label.starts_with("--"))
        || !label
            .chars()
            .all(|c| c.is_alphanumeric() || "-_=.:/+ ".contains(c))
    {
        return None;
    }
    Some(query::literal_command("echo", &[label]))
}

#[cfg(unix)]
pub(super) struct Plan {
    pub command: Command,
    git_view: bool,
    inputs: inspection::Inputs,
}

#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Join {
    Start,
    And,
    Or,
    Next,
    Pipe,
}

#[cfg(unix)]
fn clauses(line: &str) -> Option<Vec<(Join, &str)>> {
    let mut next = Join::Start;
    let mut start = 0;
    let mut quote = None;
    let mut parts = Vec::new();
    let mut bytes = line.bytes().enumerate().peekable();
    while let Some((i, c)) = bytes.next() {
        if let Some(q) = quote {
            if q == c {
                quote = None;
            }
            continue;
        }
        let op = match c {
            b'\'' | b'"' => {
                quote = Some(c);
                continue;
            }
            b';' => Join::Next,
            b'|' if bytes.peek().is_some_and(|(_, b)| *b == b'|') => {
                bytes.next();
                Join::Or
            }
            b'|' => Join::Pipe,
            b'&' if bytes.peek().is_some_and(|(_, b)| *b == b'&') => {
                bytes.next();
                Join::And
            }
            _ => continue,
        };
        parts.push((next, line[start..i].trim_matches(' ')));
        if parts.len() >= 20 {
            return None;
        }
        start = i + if matches!(op, Join::And | Join::Or) {
            2
        } else {
            1
        };
        next = op;
    }
    if quote.is_some() {
        return None;
    }
    parts.push((next, line[start..].trim_matches(' ')));
    if parts.iter().any(|(_, p)| p.is_empty())
        || (parts.len() > 8
            && parts
                .iter()
                .all(|(op, _)| matches!(op, Join::Start | Join::And | Join::Or)))
    {
        return None;
    }
    Some(parts)
}

#[cfg(unix)]
#[derive(Default)]
struct Dispatcher {
    template: String,
    argv: Vec<OsString>,
}

#[cfg(unix)]
impl Dispatcher {
    fn literal(&mut self, arg: &OsStr) {
        // $0 identifies this dispatcher, $1 holds the inert proposal used
        // for revalidation. All remaining parameters are literal argv.
        self.argv.push(arg.to_owned());
        self.template
            .push_str(&format!("\"${{{}}}\"", self.argv.len() + 1));
    }

    fn append(&mut self, cmd: &Command, root: &Path, check_files: bool) -> Option<()> {
        let cmd = cmd.as_std();
        let binary = Path::new(cmd.get_program());
        if !binary.is_absolute() {
            return None;
        }
        if check_files {
            let resolved = binary.canonicalize().ok()?;
            if !resolved.is_file() || sensitive_path(&resolved) || resolved.starts_with(root) {
                return None;
            }
        }
        self.literal(cmd.get_program());
        for arg in cmd.get_args() {
            if self.argv.len() >= 160 {
                return None;
            }
            self.template.push(' ');
            self.literal(arg);
        }
        Some(())
    }
}

#[cfg(unix)]
pub(super) fn compile(line: &str, cwd: &Path, root: &Path, check_files: bool) -> Option<Plan> {
    if line.len() > 4096
        || line.chars().any(char::is_control)
        || !(line.contains("&&")
            || line.contains([';', '|'])
            || line.contains(".git")
            || line.trim_start_matches(' ').starts_with("git ")
            || line.contains("2>")
            || line.contains("$("))
    {
        return None;
    }
    let clauses = clauses(line)?;
    let canonical;
    let root = if check_files {
        canonical = validate_root(root).ok()?;
        canonical.as_path()
    } else {
        root
    };
    let actual;
    let cwd = if check_files {
        actual = cwd.canonicalize().ok()?;
        if !actual.starts_with(root) || !actual.is_dir() || sensitive_path(&actual) {
            return None;
        }
        actual.as_path()
    } else {
        cwd
    };
    let mut git_view = false;
    let mut inputs = inspection::Inputs::new();
    let mut dispatch = Dispatcher::default();
    let mut divider = false;
    let mut piped = 0;
    for (index, (join, part)) in clauses.iter().copied().enumerate() {
        if join == Join::Pipe {
            piped += 1;
            if piped > 3 || divider {
                return None;
            }
        } else {
            piped = 0;
        }
        dispatch.template.push_str(match join {
            Join::Start => "",
            Join::And => " && ",
            Join::Or => " || ",
            Join::Next => "; ",
            Join::Pipe => " | ",
        });
        let label = inspection::labelled_cat(part);
        // Accept only a fixed stderr sink. Never put a proposed destination
        // in the dispatcher's script and never discard the exit status.
        let discard = part
            .strip_suffix(" 2>/dev/null")
            .or_else(|| part.strip_suffix(" 2> /dev/null"));
        let (part, merge) = if let Some(cmd) = discard {
            (cmd.trim_end_matches(' '), false)
        } else {
            inspection::merge_stderr(label.map_or(part, |(_, inner)| inner))
        };
        if part.contains('&') || part.contains(['<', '>']) {
            return None;
        }
        let mut metadata = false;
        let command = if join == Join::Pipe {
            inspection::filter(part)?
        } else if part.starts_with("echo ") {
            if divider || merge || discard.is_some() || index + 1 == clauses.len() {
                return None;
            }
            divider = true;
            dispatch.append(&separator(part)?, root, check_files)?;
            continue;
        } else if part.starts_with("git ") {
            git_view = true;
            git::sequence_step(part, cwd, root, check_files)?
        } else if part.contains(".git") {
            let (cmd, git) =
                inspection::file_query(part, cwd, root, check_files, false, &mut inputs)?;
            metadata = git;
            cmd
        } else if let Some((program, args)) = query::parse(part, cwd, root, true, check_files) {
            query::literal_command(program, &args)
        } else {
            let has_fallback = matches!(clauses.get(index + 1), Some((Join::Or, _)));
            inspection::file_query(part, cwd, root, check_files, has_fallback, &mut inputs)?.0
        };
        divider = false;
        if clauses.len() == 1
            && !metadata
            && !merge
            && discard.is_none()
            && label.is_none()
            && !git::review_summary(part)
        {
            return None;
        }
        if let Some((name, _)) = label {
            dispatch.append(&query::literal_command("echo", &[]), root, check_files)?;
            dispatch.template.push(' ');
            dispatch.literal(OsStr::new(name));
            dispatch.template.push_str("\"=$( ");
        }
        if metadata {
            dispatch.template.push_str("(cd \"$TMPDIR/inspection\" && ");
        }
        dispatch.append(&command, root, check_files)?;
        if metadata {
            dispatch.template.push(')');
        }
        if merge {
            dispatch.template.push_str(" 2>&1");
        } else if discard.is_some() {
            dispatch.template.push_str(" 2>/dev/null");
        }
        if label.is_some() {
            dispatch.template.push_str(")\"");
        }
    }
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(dispatch.template)
        .arg(MARKER)
        .arg(line)
        .args(dispatch.argv);
    Some(Plan {
        command,
        git_view,
        inputs,
    })
}

// Recompute under the launch root. A file can disappear, or be replaced by a
// link, while the reviewer is running. Reject the launch rather than returning
// None from query_command and retrying the original input in a general shell.
pub(super) fn verify(
    program: &Path,
    args: &[OsString],
    cwd: &Path,
    root: &Path,
    profile: Profile,
    tmp: &Path,
) -> Result<Option<bool>> {
    #[cfg(unix)]
    if program == Path::new("/bin/sh") && args.get(2).is_some_and(|arg| arg == MARKER) {
        ensure!(
            profile == Profile::ReadOnly,
            "read-only sequence requires a read-only sandbox"
        );
        let expected = args
            .get(3)
            .and_then(|arg| arg.to_str())
            .and_then(|line| compile(line, cwd, root, true))
            .context("read-only sequence or target is no longer valid")?;
        ensure!(
            expected.command.as_std().get_args().eq(args.iter()),
            "read-only sequence was modified"
        );
        inspection::stage(&expected.inputs, root, tmp)?;
        return Ok(Some(expected.git_view));
    }
    #[cfg(not(unix))]
    let _ = (program, args, cwd, root, profile, tmp);
    Ok(None)
}
