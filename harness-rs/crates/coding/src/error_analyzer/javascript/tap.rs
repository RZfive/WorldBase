//! Read only the bounded failure excerpt in the Node TAP reporter's format.
//! A nested failing assertion and its enclosing suite are a single failure.
use super::{dependency, frame, location, Diagnostic, DiagnosticSeverity, Frame};
use std::str::Lines;

fn unquote(v: &str) -> &str {
    v.strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .or_else(|| v.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
        .unwrap_or(v)
}

fn brief(v: &str) -> String {
    let mut text = v
        .chars()
        .filter(|c| !c.is_control())
        .take(161)
        .collect::<String>();
    if text.chars().count() > 160 {
        text.pop();
        text.push('…');
    }
    text
}

/// Read a Node failure block as one unit so YAML like `error: ...`
/// does not become an unrelated compiler error.
pub(in super::super) fn block(
    text: &str,
    raw: &str,
    lines: &mut Lines<'_>,
) -> Option<Option<Diagnostic>> {
    let mut tail = lines.clone();
    let (number, title) = text.strip_prefix("not ok ")?.split_once(" - ")?;
    if number.parse::<u32>().ok()? == 0 {
        return None;
    }
    let opening = tail.next()?;
    let indent = opening.strip_suffix("---")?;
    if indent.is_empty() || !indent.bytes().all(|b| b == b' ') || indent.len() > 96 {
        return None;
    }
    let mut kind = None;
    let mut failure = None;
    let mut stack = false;
    let mut start = None;
    let mut point = None;
    let mut name = None;
    let mut error = None;
    let mut expected = None;
    let mut actual = None;
    let mut consumed = tail.clone();
    for _ in 0..80 {
        let Some(row) = tail.next() else {
            break;
        };
        if row.len() > 4096 {
            break;
        }
        if row.is_empty() {
            continue;
        }
        let Some(line) = row.strip_prefix(indent) else {
            break;
        };
        consumed = tail.clone();
        if line == "..." {
            break;
        }
        if let Some(content) = line.strip_prefix("  ") {
            if stack && point.is_none() {
                if let Some(Frame::Source(pos)) = frame(&format!("at {}", content.trim())) {
                    if !dependency(&pos.file) {
                        point = Some(pos);
                    }
                }
            }
            continue;
        }
        let Some((key, value)) = line.split_once(": ") else {
            continue;
        };
        let value = value.trim();
        stack = key == "stack";
        if matches!(value, "|" | "|-" | ">" | ">-") {
            continue;
        }
        match key {
            "type" => kind = Some(unquote(value)),
            "failureType" => failure = Some(unquote(value)),
            "location" => start = location(unquote(value)),
            "name" => name = Some(brief(unquote(value))),
            "error" => error = Some(brief(unquote(value))),
            "expected" => expected = Some(brief(value)),
            "actual" => actual = Some(brief(value)),
            _ => {}
        }
    }
    let origin = start?;
    let category = failure?;
    let suite = kind == Some("suite") && category == "subtestsFailed";
    if !suite
        && (!(kind.is_none() || kind == Some("test"))
            || !matches!(category, "testCodeFailure" | "testTimeoutFailure"))
    {
        return None;
    }
    *lines = consumed;
    if suite || title.contains(" # TODO") || title.contains(" # SKIP") {
        return Some(None);
    }
    let mut message = format!("Node test failed — {}", brief(title));
    if let Some(kind) = name {
        message.push_str(&format!(" ({kind})"));
    }
    if let (Some(want), Some(got)) = (expected, actual) {
        message.push_str(&format!(". Expected {want}, received {got}"));
    } else if let Some(detail) = error {
        message.push_str(&format!(". {detail}"));
    }
    let pos = point.unwrap_or(origin);
    Some(Some(Diagnostic {
        severity: DiagnosticSeverity::Error,
        code: Some("NODE_TEST_FAILURE".into()),
        message,
        file: Some(pos.file),
        line: Some(pos.line),
        column: pos.column,
        raw: Some(brief(raw)),
        confidence: 0.9,
    }))
}

// A file that fails to load is reported at :1:1. Immediately above that
// file verdict, Node prefixes the real exception and source excerpt with "# ".
// Do not use arbitrary console output to override an ordinary test assertion.
fn startup(lines: &[&str], title: &str, failure: &mut Diagnostic) {
    if failure.line != Some(1)
        || failure.column != Some(1)
        || !failure.message.ends_with(". test failed")
    {
        return;
    }
    let [context @ .., version, label] = lines else {
        return;
    };
    if !version.starts_with("Node.js v") || label.strip_prefix("Subtest: ") != Some(title) {
        return;
    }
    let Some((i, message)) = context.iter().enumerate().rev().find(|(_, v)| {
        [
            "SyntaxError: ",
            "TypeError: ",
            "ReferenceError: ",
            "RangeError: ",
            "Error: ",
            "Error [ERR_MODULE_NOT_FOUND]: ",
            "Error [MODULE_NOT_FOUND]: ",
        ]
        .iter()
        .any(|prefix| v.starts_with(prefix))
    }) else {
        return;
    };
    let mut point = None;
    if let [.., header, source, marker] = &context[..i] {
        if let Some(mut pos) = location(header) {
            let carets = marker.trim_start_matches(' ');
            if !carets.is_empty() && carets.bytes().all(|b| b == b'^') && !dependency(&pos.file) {
                let offset = marker.len() - carets.len();
                if source.get(..offset).is_some_and(|s| s.is_ascii()) {
                    pos.column = Some(offset as u32 + 1);
                }
                point = Some(pos);
            }
        }
    }
    if point.is_none() {
        point = context[i + 1..]
            .iter()
            .find_map(|row| match frame(row.trim()) {
                Some(Frame::Source(pos)) if !dependency(&pos.file) => Some(pos),
                _ => None,
            });
    }
    if let Some(pos) = point {
        failure.file = Some(pos.file);
        failure.line = Some(pos.line);
        failure.column = pos.column;
    } else if message.starts_with("Error [") {
        // The loader names the missing dependency but didn't report its import line.
        failure.line = None;
        failure.column = None;
    } else {
        return;
    }
    failure.message = format!("Node test failed — {}. {}", brief(title), brief(message));
}

pub(in super::super) fn diagnostics(stdout: &str, files: &[String]) -> Vec<Diagnostic> {
    let mut errors = vec![];
    let mut comments = std::collections::VecDeque::with_capacity(32);
    let mut lines = stdout.lines();
    while let Some(line) = lines.next() {
        if let Some(comment) = line.strip_prefix("# ").filter(|row| row.len() <= 4096) {
            if comments.len() == 32 {
                comments.pop_front();
            }
            comments.push_back(comment);
            continue;
        }
        let mut evidence = lines.clone();
        if let Some(Some(mut error)) = block(line.trim(), line, &mut lines) {
            if let Some((_, title)) = line
                .strip_prefix("not ok ")
                .and_then(|s| s.split_once(" - "))
            {
                if files.iter().any(|p| p == &title.replace('\\', "/"))
                    && evidence
                        .by_ref()
                        .take(16)
                        .take_while(|l| l.starts_with("  ") && *l != "  ...")
                        .any(|row| row.starts_with("  exitCode: "))
                {
                    startup(comments.make_contiguous(), title, &mut error);
                }
            }
            errors.push(error);
            if errors.len() == 32 {
                break;
            }
        }
        comments.clear();
    }
    errors
}
