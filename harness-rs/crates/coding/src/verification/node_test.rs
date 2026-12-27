//! Plan one explicit Node test run for small, dependency-free projects.
//! Discovery parses source only. Nothing is imported or executed here.
use crate::model::{
    CommandOutcome, ProjectKind, VerificationCheckKind, VerificationCommand, VerificationProfile,
};
use crate::smart_editor::parse_file;
use std::{collections::BTreeSet, fs, io::Read, path::Path};
use tree_sitter::Node;

const FLAGS: [&str; 2] = ["--test", "--test-reporter=tap"];
const MAX_FILES: usize = 24;
const MAX_FILE_BYTES: u64 = 128 * 1024;

fn builtin(value: &str) -> bool {
    matches!(value, "'node:test'" | "\"node:test\"")
}

fn register(name: &str) -> bool {
    matches!(name, "test" | "it" | "describe" | "suite")
}

#[derive(Default)]
struct Bindings<'a> {
    calls: BTreeSet<&'a str>,
    namespaces: BTreeSet<&'a str>,
}

impl<'a> Bindings<'a> {
    fn collect(&mut self, source: &'a str, node: Node<'_>) -> Option<()> {
        let text = |n: Node<'_>| source.get(n.byte_range());
        match node.kind() {
            "identifier" => {
                self.calls.insert(text(node)?);
                self.namespaces.insert(text(node)?);
            }
            "namespace_import" => {
                self.namespaces.insert(text(node.named_child(0)?)?);
            }
            "import_specifier" | "pair_pattern" => {
                let (key, alias) = if node.kind() == "import_specifier" {
                    ("name", "alias")
                } else {
                    ("key", "value")
                };
                let name = node.child_by_field_name(key)?;
                if register(text(name)?) {
                    self.calls
                        .insert(text(node.child_by_field_name(alias).unwrap_or(name))?);
                }
            }
            "shorthand_property_identifier_pattern" if register(text(node)?) => {
                self.calls.insert(text(node)?);
            }
            "import_clause" | "named_imports" | "object_pattern" => {
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    self.collect(source, child)?;
                }
            }
            _ => {}
        }
        Some(())
    }

    fn invocation(&self, callee: &str) -> bool {
        let name = callee
            .strip_suffix(".skip")
            .or_else(|| callee.strip_suffix(".todo"))
            .or_else(|| callee.strip_suffix(".only"))
            .unwrap_or(callee);
        self.calls.contains(name)
            || name
                .split_once('.')
                .is_some_and(|(base, member)| self.namespaces.contains(base) && register(member))
    }
}

fn test_module(path: &Path, remaining: &mut u64) -> Option<()> {
    let mut text = String::new();
    let limit = (*remaining).min(MAX_FILE_BYTES);
    let n = fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_string(&mut text)
        .ok()? as u64;
    if n > limit {
        return None;
    }
    *remaining -= n;
    let parsed = parse_file(path, &text).ok()?;
    if parsed.has_syntax_errors() {
        return None;
    }
    let value = |node: Node<'_>| text.get(node.byte_range());
    let mut names = Bindings::default();
    let root = parsed.tree.root_node();
    let mut cursor = root.walk();
    for node in root.named_children(&mut cursor) {
        match node.kind() {
            "import_statement" if builtin(value(node.child_by_field_name("source")?)?) => {
                names.collect(&text, node.named_child(0)?)?;
            }
            "lexical_declaration" | "variable_declaration" => {
                let mut c = node.walk();
                for d in node.named_children(&mut c) {
                    let Some(call) = d
                        .child_by_field_name("value")
                        .filter(|v| v.kind() == "call_expression")
                    else {
                        continue;
                    };
                    if value(call.child_by_field_name("function")?)? != "require" {
                        continue;
                    }
                    let args = call.child_by_field_name("arguments")?;
                    if args.named_child_count() == 1 && builtin(value(args.named_child(0)?)?) {
                        names.collect(&text, d.child_by_field_name("name")?)?;
                    }
                }
            }
            "expression_statement" => {
                let mut call = node.named_child(0)?;
                if call.kind() == "await_expression" {
                    call = call.named_child(0)?;
                }
                if call.kind() == "call_expression"
                    && names.invocation(value(call.child_by_field_name("function")?)?)
                {
                    return Some(());
                }
            }
            _ => {}
        }
    }
    None
}

fn suite_name(stem: &str) -> bool {
    stem == "test"
        || stem.starts_with("test-")
        || stem.starts_with("test_")
        || [".test", ".spec", "_test", "-test"]
            .iter()
            .any(|suffix| stem.ends_with(suffix))
}

// Paths enter the existing managed command as separate unquoted tokens.
// Don't infer a partial pass by silently filtering unfamiliar test files.
fn modules(root: &Path, sub: &str, paths: &mut Vec<String>, budget: &mut u64) -> Option<()> {
    let dir = root.join(sub);
    if !sub.is_empty() {
        match fs::symlink_metadata(&dir) {
            Ok(info) if info.is_dir() => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(()),
            _ => return None,
        }
    }
    for (i, entry) in fs::read_dir(&dir).ok()?.enumerate() {
        if i >= 2048 {
            return None;
        }
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        let kind = entry.file_type().ok()?;
        if !sub.is_empty() && (kind.is_dir() || kind.is_symlink() || name == "package.json") {
            return None;
        }
        let Some((stem, ext)) = name.rsplit_once('.') else {
            continue;
        };
        if !suite_name(stem) {
            if !sub.is_empty()
                && matches!(
                    ext,
                    "mjs" | "cjs" | "js" | "jsx" | "ts" | "tsx" | "mts" | "cts"
                )
            {
                return None;
            }
            continue;
        }
        if !matches!(ext, "js" | "cjs" | "mjs") {
            if matches!(ext, "ts" | "mts" | "cts" | "tsx" | "jsx" | "py") {
                return None;
            }
            continue;
        }
        if paths.len() >= MAX_FILES
            || !kind.is_file()
            || name.len() > 96
            || name.contains("..")
            || !name.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_')
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return None;
        }
        test_module(&entry.path(), budget)?;
        paths.push(if sub.is_empty() {
            name
        } else {
            format!("{sub}/{name}")
        });
    }
    Some(())
}

pub(super) fn detect(root: &Path) -> Option<VerificationProfile> {
    let mut paths = Vec::new();
    let mut budget = 384 * 1024;
    for sub in ["", "test", "tests"] {
        modules(root, sub, &mut paths, &mut budget)?;
    }
    if paths.is_empty() {
        return None;
    }
    paths.sort();
    let count = paths.len();
    let args = FLAGS.into_iter().map(String::from).chain(paths).collect();
    Some(VerificationProfile {
        project_kind: ProjectKind::FrontendNode,
        package_manager: None,
        root: root.to_path_buf(),
        commands: vec![VerificationCommand {
            kind: VerificationCheckKind::Test,
            program: "node".into(),
            args,
            required: true,
            description: "Run the detected node:test files and check their TAP summary.".into(),
        }],
        source: format!("Detected {count} local node:test file(s) without a project test script."),
    })
}

// The Node runner emits a passing file-shaped subtest for a file that
// registered no cases. A zero exit and even "# pass 1" are insufficient.
fn ran_cases(stdout: &str, files: &[String]) -> bool {
    // Match the private log limit of the managed Node runner. A partial
    // report, even if it ends in a convincing summary, is never sufficient.
    if stdout.len() > 1024 * 1024 {
        return false;
    }
    let mut lines = stdout
        .lines()
        .rev()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if stdout.lines().next() != Some("TAP version 13")
        || !lines
            .next()
            .and_then(|s| s.strip_prefix("# duration_ms "))
            .and_then(|s| s.parse::<f64>().ok())
            .is_some_and(|n| n.is_finite() && n >= 0.0)
    {
        return false;
    }
    let mut take = |prefix: &str| lines.next()?.strip_prefix(prefix)?.parse::<u32>().ok();
    let (Some(todo), Some(skipped), Some(0), Some(0), Some(passed), Some(suites), Some(tests)) = (
        take("# todo "),
        take("# skipped "),
        take("# cancelled "),
        take("# fail "),
        take("# pass "),
        take("# suites "),
        take("# tests "),
    ) else {
        return false;
    };
    if passed == 0
        || passed
            .checked_add(todo)
            .and_then(|n| n.checked_add(skipped))
            != Some(tests)
    {
        return false;
    }
    let Some(plan) = lines
        .next()
        .and_then(|s| s.strip_prefix("1.."))
        .and_then(|s| s.parse::<usize>().ok())
    else {
        return false;
    };
    if plan == 0 || plan > tests.saturating_add(suites) as usize {
        return false;
    }
    let mut seen = 0;
    let mut pending = 0;
    for line in stdout.lines() {
        let verdict = if let Some(failure) = line.strip_prefix("not ok ") {
            pending += 1;
            if !failure.contains(" # TODO") || pending > todo {
                return false;
            }
            failure
        } else if let Some(pass) = line.strip_prefix("ok ") {
            pass
        } else {
            continue;
        };
        let Some((number, label)) = verdict.split_once(" - ") else {
            return false;
        };
        seen += 1;
        // Large suites can have thousands of titles. Avoid allocating a
        // path per title and per file on each validation pass.
        let normalized;
        let title = if label.contains('\\') {
            normalized = label.replace('\\', "/");
            normalized.as_str()
        } else {
            label
        };
        if title.trim().is_empty()
            || number.parse::<usize>().ok() != Some(seen)
            || files.iter().any(|p| {
                title
                    .strip_suffix(p.as_str())
                    .is_some_and(|base| base.is_empty() || base.ends_with('/'))
            })
        {
            return false;
        }
    }
    seen == plan
}

pub(crate) fn files(cmd: &VerificationCommand) -> Option<&[String]> {
    (cmd.kind == VerificationCheckKind::Test
        && cmd.program == "node"
        && cmd.args.len() > FLAGS.len()
        && cmd
            .args
            .iter()
            .take(FLAGS.len())
            .map(String::as_str)
            .eq(FLAGS))
    .then(|| &cmd.args[FLAGS.len()..])
}

// Preserve the real top-level verdicts, plan and all final counts when
// omitting timings, nested TAP and console noise. The verification gate
// receives this evidence before the agent shortens its display copy.
fn passing_receipt<'a>(stdout: &'a str, files: &[String]) -> Option<std::borrow::Cow<'a, str>> {
    if !ran_cases(stdout, files) {
        return None;
    }
    if stdout.len() <= 4096 {
        return Some(stdout.into());
    }
    let mut out = String::from("TAP version 13\n# Top-level results only\n");
    for line in stdout
        .lines()
        .filter(|s| s.starts_with("ok ") || s.starts_with("not ok "))
    {
        out.push_str(line);
        out.push('\n');
    }
    let tail = stdout
        .lines()
        .rev()
        .filter(|s| !s.trim().is_empty())
        .take(9)
        .collect::<Vec<_>>();
    for line in tail.into_iter().rev() {
        out.push_str(line);
        out.push('\n');
    }
    if out.len() >= stdout.len() {
        return Some(stdout.into());
    }
    ran_cases(&out, files).then(|| out.into())
}

pub(crate) fn missing_run(outcome: &CommandOutcome) -> bool {
    outcome.exit_code == Some(0)
        && !outcome.timed_out
        && !outcome.cancelled
        && files(&outcome.command).is_some_and(|files| !ran_cases(&outcome.stdout, files))
}

/// Keep the verification receipt small. Failure details are provided as
/// structured diagnostics, extracted from the complete run before clipping.
pub fn verification_stdout(outcome: &CommandOutcome) -> std::borrow::Cow<'_, str> {
    let text = outcome.stdout.as_str();
    let Some(paths) = files(&outcome.command) else {
        return text.into();
    };
    if text.len() <= 4096 {
        return text.into();
    }
    if outcome.exit_code == Some(0) {
        if let Some(pass) = passing_receipt(text, paths) {
            return pass;
        }
    }
    let mut end = 2400;
    let mut start = text.len() - 1200;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!(
        "# Incomplete excerpt — see verification diagnostics\n{}\n# ...\n{}",
        &text[..end],
        &text[start..]
    )
    .into()
}
