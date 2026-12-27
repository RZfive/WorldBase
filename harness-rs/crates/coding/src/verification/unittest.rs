//! Small Python projects sometimes ship stdlib tests without a package
//! manifest. Plan one bounded test command only for an unambiguous layout.
//! No imports, subprocesses or execution during detection.
use crate::model::{
    CommandOutcome, ProjectKind, VerificationCheckKind, VerificationCommand, VerificationProfile,
};
use crate::smart_editor::parse_file;
use std::{collections::HashSet, fs, io::Read, path::Path};

const MAX_MODULES: usize = 24;
const MAX_BYTES: u64 = 128 * 1024;
const RUN: &[&str] = &["-B", "-m", "unittest"];

fn test_module(path: &Path, left: &mut u64) -> Option<()> {
    let mut text = String::new();
    let n = fs::File::open(path)
        .ok()?
        .take((*left).min(MAX_BYTES) + 1)
        .read_to_string(&mut text)
        .ok()? as u64;
    *left = left.checked_sub(n)?;
    if n > MAX_BYTES || !text.contains("unittest") || !text.contains("TestCase") {
        return None;
    }
    let file = parse_file(path, &text).ok()?;
    if file.has_syntax_errors() {
        return None;
    }
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    let (mut imported, mut direct) = (HashSet::new(), HashSet::new());
    let mut found = false;
    for stmt in root.named_children(&mut cursor) {
        let declaration = if stmt.kind() == "decorated_definition" {
            stmt.child_by_field_name("definition")?
        } else {
            stmt
        };
        match declaration.kind() {
            "import_statement" | "import_from_statement" => {
                let line = text.get(stmt.byte_range())?;
                if line.contains("pytest") {
                    return None;
                }
                let from = stmt
                    .child_by_field_name("module_name")
                    .and_then(|n| text.get(n.byte_range()));
                let mut names = stmt.walk();
                for entry in stmt.children_by_field_name("name", &mut names) {
                    let (original, alias) = if entry.kind() == "aliased_import" {
                        (
                            entry.child_by_field_name("name")?,
                            entry.child_by_field_name("alias")?,
                        )
                    } else {
                        (entry, entry)
                    };
                    let name = text.get(original.byte_range())?;
                    let binding = text.get(alias.byte_range())?.split('.').next()?;
                    // A later import can replace an earlier local binding.
                    imported.remove(binding);
                    direct.remove(binding);
                    match (stmt.kind(), from, name) {
                        ("import_statement", None, "unittest") => {
                            imported.insert(binding);
                        }
                        (
                            "import_from_statement",
                            Some("unittest"),
                            "TestCase" | "IsolatedAsyncioTestCase",
                        ) => {
                            direct.insert(binding);
                        }
                        _ => {}
                    }
                }
            }
            "function_definition" => {
                let name = text.get(declaration.child_by_field_name("name")?.byte_range())?;
                if name.starts_with("test") || name == "load_tests" {
                    return None;
                }
            }
            "class_definition" => {
                let body = declaration.child_by_field_name("body")?;
                let mut methods = body.walk();
                let has_tests = body.named_children(&mut methods).any(|n| {
                    let method = if n.kind() == "decorated_definition" {
                        n.child_by_field_name("definition")
                    } else {
                        Some(n)
                    };
                    method
                        .filter(|m| m.kind() == "function_definition")
                        .and_then(|m| m.child_by_field_name("name"))
                        .and_then(|name| text.get(name.byte_range()))
                        .is_some_and(|name| name.starts_with("test"))
                });
                if !has_tests {
                    continue;
                }
                let bases = declaration.child_by_field_name("superclasses")?;
                let base = text.get(bases.named_child(0)?.byte_range())?;
                let qualified = base.split_once('.').is_some_and(|(module, kind)| {
                    imported.contains(module)
                        && matches!(kind, "TestCase" | "IsolatedAsyncioTestCase")
                });
                if bases.named_child_count() != 1 || !(direct.contains(base) || qualified) {
                    return None;
                }
                found = true;
            }
            _ => {}
        }
    }
    found.then_some(())
}

// Only plain ASCII identifiers can become arguments. Decline mixed suites,
// symlinks, subpackages in tests/, and large or dynamic test layouts.
fn modules(dir: &Path, nested: bool, left: &mut u64) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for (i, item) in fs::read_dir(dir).ok()?.enumerate() {
        if i >= 512 {
            return None;
        }
        let entry = item.ok()?;
        let name = entry.file_name();
        let name = name.to_str()?;
        if nested {
            let kind = entry.file_type().ok()?;
            if kind.is_symlink() || kind.is_dir() && name != "__pycache__" {
                return None;
            }
        }
        if matches!(
            name,
            "conftest.py" | "pytest.ini" | "unittest.py" | "unittest"
        ) {
            return None;
        }
        let Some(stem) = name.strip_suffix(".py") else {
            continue;
        };
        if !stem.starts_with("test") && !stem.ends_with("_test") {
            continue;
        }
        if !entry.file_type().ok()?.is_file()
            || names.len() >= MAX_MODULES
            || stem.len() > 64
            || !stem.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            || !stem.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return None;
        }
        // A sibling package (e.g. tests/__init__.py next to tests.py)
        // could resolve to something other than the file we inspected.
        match fs::symlink_metadata(dir.join(stem)) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
        test_module(&entry.path(), left)?;
        names.push(stem.to_owned());
    }
    names.sort();
    Some(names)
}

pub(super) fn detect(root: &Path) -> Option<VerificationProfile> {
    let mut budget = 384 * 1024;
    let top = modules(root, false, &mut budget)?;
    let directory = root.join("tests");
    let sub = match fs::symlink_metadata(&directory) {
        Ok(meta) if meta.is_dir() => modules(&directory, true, &mut budget)?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        _ => return None,
    };
    let mut args: Vec<String> = RUN.iter().map(|s| s.to_string()).collect();
    let count = top.len() + sub.len();
    match (top.is_empty(), sub.is_empty()) {
        (false, true) => args.extend(top),
        (true, false) if directory.join("__init__.py").is_file() => {
            args.extend(sub.iter().map(|name| format!("tests.{name}")));
        }
        (true, false) if sub.iter().all(|name| name.starts_with("test")) => {
            args.extend(["discover".into(), "-s".into(), "tests".into()]);
        }
        _ => return None,
    }
    let program = if cfg!(windows) { "python" } else { "python3" };
    Some(VerificationProfile {
        project_kind: ProjectKind::Python,
        package_manager: None,
        root: root.to_path_buf(),
        commands: vec![VerificationCommand {
            kind: VerificationCheckKind::Test,
            program: program.into(),
            args,
            required: true,
            description: "Run the detected Python unittest suite and check the test summary."
                .into(),
        }],
        source: format!("Python unittest in {count} test module(s), no project manifest detected."),
    })
}

fn ran_cases(stream: &str) -> bool {
    let mut lines = stream
        .lines()
        .rev()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(status) = lines.next() else {
        return false;
    };
    let Some(summary) = lines.next() else {
        return false;
    };
    let mut words = summary.split_ascii_whitespace();
    if words.next() != Some("Ran") {
        return false;
    }
    let Some(n) = words.next().and_then(|s| s.parse::<usize>().ok()) else {
        return false;
    };
    if n == 0 || !matches!(words.next(), Some("test" | "tests")) || words.next() != Some("in") {
        return false;
    }
    let Some(duration) = words
        .next()
        .and_then(|s| s.strip_suffix('s'))
        .and_then(|s| s.parse::<f32>().ok())
    else {
        return false;
    };
    if !duration.is_finite() || duration < 0.0 || words.next().is_some() {
        return false;
    }
    if status == "OK" {
        return true;
    }
    let Some(details) = status
        .strip_prefix("OK (")
        .and_then(|s| s.strip_suffix(')'))
    else {
        return false;
    };
    let (mut skipped, mut expected) = (None, None);
    for field in details.split(", ") {
        let Some((key, value)) = field.split_once('=') else {
            return false;
        };
        let Ok(count) = value.parse::<usize>() else {
            return false;
        };
        match key {
            "skipped" if skipped.is_none() => skipped = Some(count),
            "expected failures" if expected.is_none() => expected = Some(count),
            _ => return false,
        }
    }
    let skipped = skipped.unwrap_or(0);
    skipped < n && expected.unwrap_or(0) < n - skipped
}

pub(crate) fn planned(cmd: &VerificationCommand) -> bool {
    cmd.kind == VerificationCheckKind::Test
        && matches!(cmd.program.as_str(), "python" | "python3")
        && cmd
            .args
            .iter()
            .take(RUN.len())
            .map(String::as_str)
            .eq(RUN.iter().copied())
}

/// Rebase traceback frame headers so the analyzer can distinguish project
/// code from library internals without access to the project directory.
pub fn project_stderr(cmd: &VerificationCommand, root: &Path, stderr: &str) -> String {
    let Some(root) = root.to_str().filter(|s| !s.is_empty() && planned(cmd)) else {
        return stderr.to_string();
    };
    let prefix = format!("  File \"{root}{}", std::path::MAIN_SEPARATOR);
    let mut report = String::with_capacity(stderr.len());
    for line in stderr.split_inclusive('\n') {
        if let Some(path) = line.strip_prefix(&prefix) {
            report.push_str("  File \"");
            report.push_str(path);
        } else {
            report.push_str(line);
        }
    }
    report
}

// Successful collection, skips or expected failures alone do not confirm
// an ordinary passing case. Re-check serialized evidence as well.
pub(crate) fn missing_run(outcome: &CommandOutcome) -> bool {
    planned(&outcome.command)
        && outcome.exit_code == Some(0)
        && !outcome.timed_out
        && !outcome.cancelled
        && !ran_cases(&outcome.stderr)
}
