//! One coordinate space for all line-based tools. Validate before any write.
use anyhow::{ensure, Result};
use serde_json::Value;

struct Change<'a> {
    at: usize,
    end: usize,
    text: &'a str,
}

pub(crate) struct Applied {
    pub text: String,
    pub count: usize,
    pub original_lines: usize,
    pub new_lines: usize,
}

fn number(v: &Value, key: &str) -> Result<usize> {
    let n = v[key]
        .as_u64()
        .or_else(|| v[key].as_str()?.trim().parse().ok());
    n.and_then(|x| usize::try_from(x).ok())
        .ok_or_else(|| anyhow::anyhow!("patch.{key} must be a nonnegative integer"))
}

// Existing project and sandbox callers use an overlong end as "through EOF".
// Only clamp a replacement that starts on an existing line, never its start.
pub(crate) fn apply_through_eof(original: &str, input: &Value) -> Result<Applied> {
    apply_ranges(original, input, true)
}

pub(crate) fn apply(original: &str, input: &Value) -> Result<Applied> {
    apply_ranges(original, input, false)
}

fn anchor_hint(lines: &[&str], at: usize, patch: &Value) -> String {
    let Some(anchor) = patch["expected_line"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    else {
        return String::new();
    };
    // Keep nearby matches when the same line occurs throughout a large file.
    // Search outwards, earlier row first on ties. Only the bounded hint is sorted.
    let center = at.min(lines.len().saturating_sub(1));
    let nearby = (0..lines.len())
        .flat_map(|d| [center.checked_sub(d), (d > 0).then_some(center + d)])
        .flatten()
        .filter_map(|i| (lines.get(i)?.lines().next() == Some(anchor)).then_some(i + 1));
    crate::edit_match::line_hint(nearby)
}

fn apply_ranges(original: &str, input: &Value, through_eof: bool) -> Result<Applied> {
    let decoded;
    let raw = if let Some(s) = input["patches"].as_str() {
        decoded = serde_json::from_str::<Value>(s)?;
        &decoded
    } else {
        &input["patches"]
    };
    let items = raw
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("patches must be an array"))?;
    ensure!(!items.is_empty(), "patches must contain at least one entry");
    let bom = original.starts_with('\u{feff}');
    let body = original.strip_prefix('\u{feff}').unwrap_or(original);
    let lines: Vec<_> = body.split_inclusive('\n').collect();
    let n = lines.len();
    let mut changes = Vec::new();
    for p in items {
        let start = number(p, "start_line")?;
        let end = number(p, "end_line")?;
        ensure!(start >= 1, "patch.start_line must be >= 1");
        let at = start - 1;
        let end = if through_eof && at < n {
            end.min(n)
        } else {
            end
        }
        .max(at);
        ensure!(
            at <= n && end <= n,
            "patch out of range for {n} lines. Re-read the file. Append with start_line={}, end_line={n}.{}",
            n + 1,
            anchor_hint(&lines, at, p)
        );
        if let Some(anchor) = p.get("expected_line") {
            ensure!(
                anchor.is_string()
                    && lines.get(at).map(|s| s.lines().next().unwrap_or("")) == anchor.as_str(),
                "patch anchor mismatch at line {start}.{} Re-read before editing.",
                anchor_hint(&lines, at, p)
            );
        }
        let text = p["content"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("patch.content must be a string"))?;
        changes.push(Change { at, end, text });
    }
    // Stable: insertions precede a simultaneous replacement of that line.
    changes.sort_by_key(|c| (c.at, c.end));
    let default_eol = if lines.first().is_some_and(|s| s.ends_with("\r\n")) {
        "\r\n"
    } else {
        "\n"
    };
    let mut text = String::with_capacity(original.len());
    let mut cursor = 0;
    let mut prev = 0;
    for c in &changes {
        ensure!(
            cursor <= c.at,
            "Patches overlap: lines {}-{} and {}-{}. Split into non-overlapping ranges.",
            prev + 1,
            cursor,
            c.at + 1,
            c.end
        );
        for line in &lines[cursor..c.at] {
            text.push_str(line);
        }
        let eol = match lines.get(c.at) {
            Some(line) if line.ends_with("\r\n") => "\r\n",
            Some(line) if line.ends_with('\n') => "\n",
            _ => default_eol,
        };
        if !c.text.is_empty() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push_str(eol);
            }
            for line in c.text.lines() {
                text.push_str(line);
                text.push_str(eol);
            }
        }
        prev = c.at;
        cursor = c.end;
    }
    for line in &lines[cursor..] {
        text.push_str(line);
    }
    // Keep the original final newline convention, including CRLF.
    if !body.is_empty() && !body.ends_with('\n') && text.ends_with('\n') {
        let len = text.len() - if text.ends_with("\r\n") { 2 } else { 1 };
        if len > 0 && !text[..len].ends_with('\n') {
            text.truncate(len);
        }
    }
    if body.is_empty()
        && changes.last().is_some_and(|c| !c.text.ends_with('\n'))
        && text.ends_with('\n')
        && !text.ends_with("\n\n")
        && text.len() > 1
    {
        text.pop();
    }
    let new_lines = text.lines().count();
    if bom {
        text.insert(0, '\u{feff}');
    }
    Ok(Applied {
        text,
        count: items.len(),
        original_lines: n,
        new_lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn p(a: usize, b: usize, t: &str) -> Value {
        json!({"start_line":a,"end_line":b,"content":t})
    }
    fn check(s: &str, v: Vec<Value>, expected: &str) {
        let r = apply(s, &json!({"patches":v})).unwrap();
        assert_eq!(r.text, expected);
        assert_eq!(r.new_lines, expected.lines().count());
    }
    #[test]
    fn stale_anchors_suggest_only_exact_rows_and_still_reject_the_batch() {
        let source = "\u{feff}  東京\r\n東京\r\nprivate\r\n  東京";
        let err = |row: usize, expected: Value| {
            let mut change = p(row, row, "unsafe");
            change["expected_line"] = expected;
            let batch = json!({"patches":[p(1, 1, "first"), change]});
            apply(source, &batch)
                .err()
                .expect("must reject")
                .to_string()
        };
        for row in [3, 5, 999] {
            let s = err(row, json!("  東京"));
            assert!(s.contains("Exact match lines: [1, 4]."), "{s}");
            assert!(!s.contains("東京") && !s.contains("private"));
        }
        let single = err(4, json!("東京"));
        assert!(single.contains("Exact match lines: [2]."));
        for input in [
            json!(1),
            json!(""),
            json!("  "),
            json!("東京 "),
            json!("東京\n"),
        ] {
            assert!(!err(3, input).contains("Exact match"));
        }
    }

    #[test]
    fn repeated_anchor_hints_stay_near_the_stale_row() {
        let mut lines = vec!["end\n"; 400];
        lines[200] = "moved\n";
        let anchor = json!({"expected_line": "end"});
        assert_eq!(
            anchor_hint(&lines, 200, &anchor),
            " Exact match lines: [195, 196, 197, 198, 199, 200, 202, 203, 204, 205, 206, 207] (more omitted)."
        );
        assert_eq!(
            anchor_hint(&lines, usize::MAX, &anchor),
            " Exact match lines: [389, 390, 391, 392, 393, 394, 395, 396, 397, 398, 399, 400] (more omitted)."
        );
        assert!(anchor_hint(&[], 0, &anchor).is_empty());
    }

    #[test]
    fn same_position_and_original_coordinates() {
        check(
            "a\nb\nc",
            vec![
                p(3, 3, "C"),
                p(2, 1, "x"),
                p(2, 2, "B"),
                p(2, 1, "y\n"),
                p(1, 0, "first"),
            ],
            "first\na\nx\ny\nB\nC",
        );
    }
    #[test]
    fn append_delete_and_eols() {
        check("a\nb\n", vec![p(3, 2, "c\n")], "a\nb\nc\n");
        check("a\nb", vec![p(3, 2, "c")], "a\nb\nc");
        check("a\nb", vec![p(2, 2, "")], "a");
        check("a\n", vec![p(1, 1, "")], "");
        check("", vec![p(1, 0, "一")], "一");
        check("", vec![p(1, 0, "一\n")], "一\n");
        check(
            "\u{feff}一\r\n二\r\n",
            vec![p(1, 0, "头\n"), p(2, 2, "末\r\n")],
            "\u{feff}头\r\n一\r\n末\r\n",
        );
        check("a\nb\n", vec![p(2, 1, "\n")], "a\n\nb\n");
    }
    #[test]
    fn reject_stale_ambiguous_and_invalid() {
        for v in [
            json!([p(5, 4, "bad")]),
            json!([p(1, 5, "bad")]),
            json!([p(1, 2, "x"), p(2, 1, "y")]),
            json!([{"start_line":1.5,"end_line":1,"content":"x"}]),
            json!([{"start_line":2,"end_line":1,"content":"x","expected_line":"stale"}]),
        ] {
            assert!(apply("a\nb\n", &json!({"patches":v})).is_err());
        }
    }
}
