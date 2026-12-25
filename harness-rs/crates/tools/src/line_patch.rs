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
        ensure!(at<=n && end<=n,"patch out of range for {n} lines. Re-read the file. Append with start_line={}, end_line={n}.",n+1);
        if let Some(anchor) = p.get("expected_line") {
            ensure!(
                anchor.is_string()
                    && lines.get(at).map(|s| s.lines().next().unwrap_or("")) == anchor.as_str(),
                "patch anchor mismatch at line {start}. Re-read before editing."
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
