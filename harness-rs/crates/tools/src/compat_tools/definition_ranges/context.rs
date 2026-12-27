//! Optional complete, contiguous function bodies. These extend the existing
//! match rows, so transports can still share lines between overlapping hits.
use serde_json::{json, Value};
use worldbase_search::GrepHit;

// Leave room for inspection guidance and later tool annotations. Never cut a
// function to fit, or displace ordinary matches and their fallback read ranges.
const MAX_OUTPUT: usize = 26_000;
const MAX_BODY_BYTES: usize = 14_000;
pub(super) const MAX_BODIES: usize = 32;

#[derive(Default)]
pub(super) struct Context(Vec<Body>);

struct Body {
    file: String,
    line: u64,
    start: usize,
    lines: Vec<String>,
}

impl Context {
    pub(super) fn full(&self) -> bool {
        self.0.len() >= MAX_BODIES
    }

    pub(super) fn capture(&mut self, source: &str, hit: &GrepHit, start: usize, size: usize) {
        if self.full()
            || self.0.iter().any(|body| {
                body.file == hit.path && body.start == start && body.lines.len() == size
            })
        {
            return;
        }
        let lines: Vec<_> = source.lines().skip(start - 1).take(size).collect();
        if lines.len() != size || lines.iter().map(|s| s.len()).sum::<usize>() > MAX_BODY_BYTES {
            return;
        }
        self.0.push(Body {
            file: hit.path.clone(),
            line: hit.line,
            start,
            lines: lines.into_iter().map(str::to_owned).collect(),
        });
    }

    pub(super) fn attach(mut self, receipt: &mut Value) {
        if self.0.is_empty() {
            return;
        }
        // Prefer definitions over callers. Shorter bodies first allow a
        // single response to cover more distinct call sites.
        self.0.sort_by_cached_key(|body| {
            (
                body.line != body.start as u64,
                body.lines.iter().map(String::len).sum::<usize>(),
            )
        });
        let mut remaining = MAX_OUTPUT.saturating_sub(receipt.to_string().len() + 64);
        let Some(rows) = receipt["matches"].as_array_mut() else {
            return;
        };
        let mut ranges = Vec::new();
        for body in self.0 {
            let Some(row) = rows
                .iter_mut()
                .find(|r| r["file"] == body.file && r["line"] == body.line)
            else {
                continue;
            };
            let Some(expanded) = body.extend(row) else {
                continue;
            };
            let range = json!({"file":body.file,"matched_line":body.line,
                "start_line":body.start,"end_line":body.start+body.lines.len()-1});
            let cost = expanded
                .to_string()
                .len()
                .saturating_sub(row.to_string().len())
                + range.to_string().len()
                + 1;
            if cost > remaining {
                continue;
            }
            remaining -= cost;
            *row = expanded;
            ranges.push(range);
        }
        if !ranges.is_empty() {
            receipt["expanded_functions"] = json!(ranges);
        }
    }
}

impl Body {
    fn extend(&self, row: &Value) -> Option<Value> {
        let matched = (self.line as usize).checked_sub(self.start)?;
        let mut expanded = row.clone();
        let before = row["context_before"].as_array()?;
        let after = row["context_after"].as_array()?;
        let prefix = &before[..before.len().saturating_sub(matched)];
        let suffix = after
            .get(self.lines.len().checked_sub(matched + 1)?..)
            .unwrap_or_default();
        expanded["content"] = json!(self.lines.get(matched)?);
        expanded["context_before"] = Value::Array(
            prefix
                .iter()
                .cloned()
                .chain(self.lines[..matched].iter().map(|s| json!(s)))
                .collect(),
        );
        expanded["context_after"] = Value::Array(
            self.lines[matched + 1..]
                .iter()
                .map(|s| json!(s))
                .chain(suffix.iter().cloned())
                .collect(),
        );
        Some(expanded)
    }
}
