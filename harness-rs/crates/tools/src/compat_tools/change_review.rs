//! Bounded follow-up reads for edits whose full diff cannot be sent.
//! Never open files here. The arguments describe an intended save, not an
//! independent read, a permission check, or proof of a successful repair.
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};
use worldbase_coding::smart_editor::parse_file;

const MAX_BYTES: usize = 512 * 1024;
const MAX_LINES: usize = 32_768;
const MAX_READS: usize = 5;
const MAX_WINDOW: usize = 96;
const MARGIN: usize = 3;

fn unique<'a>(lines: &[&'a str]) -> HashMap<&'a str, usize> {
    let mut indices = HashMap::new();
    for (index, line) in lines.iter().copied().enumerate() {
        if !line.trim().is_empty() {
            indices
                .entry(line)
                .and_modify(|old| *old = usize::MAX)
                .or_insert(index);
        }
    }
    indices
}

// Keep a monotone sequence of lines that occur exactly once on each side.
// Skipping an ambiguous anchor can widen a suggested read, but cannot hide
// intervening changes. Equality includes the original line ending.
fn regions(old: &[&str], new: &[&str]) -> Vec<(usize, usize)> {
    let original = unique(old);
    let updated = unique(new);
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let (mut a, mut b) = (0, 0);
    let anchors = new.iter().enumerate().filter_map(|(j, &line)| {
        let &i = original.get(line)?;
        (i < old.len() && updated.get(line) == Some(&j)).then_some((i, j))
    });
    for (i, j) in anchors.chain(std::iter::once((old.len(), new.len()))) {
        if i < a {
            continue;
        }
        let (mut end_a, mut end_b) = (i, j);
        while a < end_a && b < end_b && old[a] == new[b] {
            a += 1;
            b += 1;
        }
        while a < end_a && b < end_b && old[end_a - 1] == new[end_b - 1] {
            end_a -= 1;
            end_b -= 1;
        }
        if a < end_a || b < end_b {
            // For a deletion include both sides of the new boundary.
            let start = b.saturating_sub(MARGIN);
            let end = (end_b + MARGIN).min(new.len());
            if let Some(last) = spans.last_mut().filter(|last| last.1 >= start) {
                last.1 = last.1.max(end);
            } else {
                spans.push((start, end));
            }
        }
        a = i + 1;
        b = j + 1;
    }
    spans
}

fn new_parse_error(path: &Path, before: &str, after: &str) -> Option<usize> {
    if before.len().max(after.len()) > 192 * 1024 {
        return None;
    }
    let parsed = parse_file(path, after).ok()?;
    if !parsed.has_syntax_errors() || parse_file(path, before).ok()?.has_syntax_errors() {
        return None;
    }
    let mut node = parsed.tree.root_node();
    for _ in 0..96 {
        if node.is_error() || node.is_missing() {
            return Some(node.start_position().row + 1);
        }
        let mut cursor = node.walk();
        let next = node.children(&mut cursor).find(|n| n.has_error())?;
        node = next;
    }
    None
}

/// Suggest read_workspace_file ranges in the updated line coordinates.
/// Only numbers and fixed text enter the receipt. No file text is copied.
pub fn workspace_change_review(path: &str, before: &str, after: &str) -> Option<Value> {
    if before.len().max(after.len()) > MAX_BYTES
        || before.is_empty()
        || after.is_empty()
        || before == after
        || before.contains('\0')
        || after.contains('\0')
        || !crate::work_file_guard::is_generic_diff_path(path)
    {
        return None;
    }
    let old: Vec<_> = before.split_inclusive('\n').take(MAX_LINES + 1).collect();
    let new: Vec<_> = after.split_inclusive('\n').take(MAX_LINES + 1).collect();
    if old.len().max(new.len()) > MAX_LINES {
        return None;
    }
    let mut reads = Vec::new();
    let mut limited = false;
    for (start, end) in regions(&old, &new) {
        let mut add = |a, b| {
            let range = json!({"start_line": a + 1, "max_lines": b - a});
            if reads.len() < MAX_READS {
                reads.push(range);
            } else {
                limited = true;
                reads[MAX_READS - 1] = range;
            }
        };
        if end - start > MAX_WINDOW {
            add(start, start + MAX_WINDOW);
            let tail = (end - MAX_WINDOW).max(start + MAX_WINDOW);
            add(tail, end);
            limited |= tail > start + MAX_WINDOW;
        } else {
            add(start, end);
        }
    }
    if reads.is_empty() {
        return None;
    }
    let mut note = json!({
        "read_ranges": reads,
        "partial": limited,
        "scope": "Locations in the proposed text only. If after_content is omitted, use read_workspace_file to verify the saved changes. Never repeat a write just to verify it."
    });
    if let Some(line) = new_parse_error(Path::new(path), before, after) {
        note["new_parse_error_near_line"] = json!(line);
        note["review"] = json!("The proposed text has a new syntax error according to tree-sitter. Recheck the saved region and dialect. No tests ran.");
    }
    Some(note)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn change_review_reports_post_edit_coordinates_and_only_metadata() {
        let anchor = (0..500)
            .map(|n| format!("value_{n} = {n}\r\n"))
            .collect::<Vec<_>>();
        let old = anchor.join("");
        let new = old
            .replace("value_5 = 5", "value_5 = 1\r\nextra = 2")
            .replace("value_401 = 401\r\n", "")
            .replace("value_499 = 499", "value_499 = '非公开'");
        let note = workspace_change_review("sensitive.py", &old, &new).unwrap();
        assert_eq!(note["partial"], false);
        assert_eq!(
            note["read_ranges"],
            json!([
                {"start_line":3,"max_lines":8}, {"start_line":400,"max_lines":6},
                {"start_line":497,"max_lines":4}
            ])
        );
        assert!(note.get("new_parse_error_near_line").is_none());
        for s in ["value_", "sensitive", "非公开"] {
            assert!(!note.to_string().contains(s));
        }
    }

    #[test]
    fn change_review_handles_duplicates_empty_boundaries_and_caps() {
        for (before, after) in [
            ("same\nsame\n", "same\n"),
            ("a\nb\n", "b\n"),
            ("a", "a\n"),
            ("x\nz", "x\nz\nq"),
        ] {
            let note = workspace_change_review("a.txt", before, after).unwrap();
            let first = &note["read_ranges"][0];
            assert_eq!(first["start_line"], 1);
            assert_eq!(first["max_lines"], after.lines().count());
        }
        let many = (1..=15)
            .map(|i| format!("mark{i}\n{}duplicate\n", "shared\n".repeat(9)))
            .collect::<String>();
        let note =
            workspace_change_review("a.txt", &many, &many.replace("duplicate", "revised")).unwrap();
        assert_eq!(note["partial"], true);
        assert_eq!(note["read_ranges"].as_array().unwrap().len(), MAX_READS);
        let end = &note["read_ranges"][MAX_READS - 1];
        assert_eq!(
            end["start_line"].as_u64().unwrap() + end["max_lines"].as_u64().unwrap(),
            166
        );
        let wide = workspace_change_review("a.txt", "original", &"row\n".repeat(250)).unwrap();
        assert_eq!(wide["partial"], true);
        assert_eq!(
            wide["read_ranges"][1],
            json!({"start_line":155,"max_lines":96})
        );
        for (name, a, b) in [
            ("a.txt", "x", "x"),
            ("a.txt", "", "b"),
            ("a.txt", "a", ""),
            ("a.txt", "a", "\0"),
            ("a.docx", "a", "b"),
            ("a.bin", "a", "b"),
        ] {
            assert!(workspace_change_review(name, a, b).is_none());
        }
        assert!(workspace_change_review("a.txt", "a", &"\n".repeat(MAX_LINES + 1)).is_none());
        assert!(workspace_change_review("a.txt", "a", &"z".repeat(MAX_BYTES + 1)).is_none());
    }

    #[test]
    fn change_review_only_warns_on_new_errors() {
        let old = "# old\nx = 2\ny = 3\n";
        let broken = "# old\nx = 2\ny = )\n";
        let note = workspace_change_review("x.py", old, broken).unwrap();
        assert_eq!(note["new_parse_error_near_line"], 3);
        let still_bad = workspace_change_review("x.py", "x= )", broken).unwrap();
        assert!(still_bad.get("new_parse_error_near_line").is_none());
    }
}
