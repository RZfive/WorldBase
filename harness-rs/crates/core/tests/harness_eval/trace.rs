//! Trace only allowlisted classifications and numbers, never provider prose,
//! user data, tool arguments, paths, or opaque identifiers.
use super::*;
use std::sync::Mutex;
use worldbase_providers::{ContentBlock, StreamChunk};
pub type Trace = Arc<Mutex<Vec<Value>>>;

fn tool(name: &str) -> &'static str {
    match name {
        "read_workspace_file" => "read",
        "write_workspace_file" => "write",
        "edit_workspace_file" => "edit",
        "search_tools" => "discover",
        "finish_task" => "finish",
        _ => "other",
    }
}

pub fn begin(
    trace: &Trace,
    system: Option<&str>,
    messages: &[LlmMessage],
    tools: &[LlmTool],
) -> usize {
    let kind = if tools.is_empty() {
        if system
            .unwrap_or_default()
            .contains("Extract run-state evidence")
        {
            "extract"
        } else if system == Some(worldbase_core::context::engine::SUMMARY_SYSTEM_PROMPT) {
            "checkpoint"
        } else {
            "helper"
        }
    } else if messages.iter().any(|m| {
        m.content.iter().any(
            |c| matches!(c,ContentBlock::Text{text} if text.starts_with("[FINISH_TASK_NUDGE]")),
        )
    }) {
        "completion_check"
    } else {
        "main"
    };
    let mut rows = trace.lock().unwrap();
    let index = rows.len();
    let mut entry = json!({"kind":kind,"messages":messages.len()});
    // Store counts only. Never retain a customer path, input row or amount.
    for block in messages.iter().flat_map(|m| &m.content) {
        let raw = match block {
            ContentBlock::Text { text } if text.starts_with("[LOCAL_SOURCE_CHECK]") => {
                text.find('{').map(|at| &text[at..])
            }
            ContentBlock::ToolResult { content, .. }
                if [
                    "\"local_sums\"",
                    "\"local_links\"",
                    "\"related_source_rows\"",
                ]
                .iter()
                .any(|k| content.contains(k)) =>
            {
                Some(content.as_str())
            }
            _ => None,
        };
        if let Some(value) = raw.and_then(|s| serde_json::from_str::<Value>(s).ok()) {
            for key in [
                "unchanged",
                "refresh",
                "matches",
                "local_links",
                "related_source_rows",
            ] {
                if let Some(items) = value[key].as_array() {
                    entry[key] = json!(items.len());
                }
            }
            if let Some(groups) = value["local_sums"]["rows"].as_array() {
                entry["local_groups"] = json!(groups.len());
                if value["local_sums"]["balance_checks"].is_object() {
                    entry["balance_checks"] = json!(true);
                }
            }
        }
    }
    rows.push(entry);
    index
}

pub fn chunk(trace: &Trace, index: usize, chunk: &StreamChunk, fixtures: &[&str]) {
    let StreamChunk::Completed {
        assistant, usage, ..
    } = chunk
    else {
        return;
    };
    let mut rows = trace.lock().unwrap();
    let row = &mut rows[index];
    row["input"] = json!(usage.total_input_tokens());
    row["output"] = json!(usage.output_tokens);
    row["cached_input"] = json!(usage.cache_read_tokens);
    let mut actions = Vec::new();
    for block in &assistant.content {
        if let ContentBlock::ToolUse {
            name,
            input,
            input_error,
            ..
        } = block
        {
            let mut action = json!({"op":tool(name)});
            if input_error.is_some() {
                action["invalid"] = json!(true);
            }
            if TOOLS.contains(&name.as_str()) {
                let target = input["file_path"]
                    .as_str()
                    .unwrap_or_default()
                    .trim_start_matches("./");
                action["file"] = json!(fixtures.iter().position(|v| *v == target));
            }
            if name == "read_workspace_file" {
                for k in ["start_line", "max_lines"] {
                    if let Some(v) = input[k].as_u64() {
                        action[k] = json!(v);
                    }
                }
            }
            if name == "finish_task" {
                action["claim"] = json!(match input["status"].as_str() {
                    Some("completed") => "completed",
                    Some("blocked") => "blocked",
                    Some("partial") => "partial",
                    _ => "unspecified",
                });
            }
            actions.push(action)
        }
    }
    row["calls"] = json!(actions);
}

pub fn result(name: &str, content: &str, error: bool) -> Value {
    let mut entry = json!({"op":tool(name)});
    if error {
        let text = content.to_lowercase();
        let label = [
            ("you must read", "read_first"),
            ("not unique", "ambiguous_edit"),
            ("old_string was not found", "unmatched_edit"),
            ("identical", "unchanged"),
            ("no such file", "missing"),
            ("not found", "missing"),
            ("does not exist", "missing"),
            ("required", "missing_field"),
            ("invalid", "invalid"),
            ("permission", "permission"),
            ("not allowed", "denied"),
            ("unknown tool", "unknown_tool"),
            ("expected", "invalid_type"),
            ("not available", "unavailable"),
            ("outside", "outside_workspace"),
            ("steer", "superseded"),
        ]
        .into_iter()
        .find(|(needle, _)| text.contains(needle))
        .map(|(_, reason)| reason)
        .unwrap_or("other");
        entry["error"] = json!(label);
    } else if matches!(name, "write_workspace_file" | "edit_workspace_file") {
        if let Ok(value) = serde_json::from_str::<Value>(content) {
            entry["verified"] = json!(value["verified"] == true);
        }
    } else if name == "read_workspace_file" {
        if let Ok(v) = serde_json::from_str::<Value>(content) {
            for key in ["start_line", "end_line", "truncated", "has_more"] {
                if v[key].is_boolean() || v[key].is_u64() {
                    entry[key] = v[key].clone();
                }
            }
        }
    }
    entry
}

// The start offset is trial-relative. Each timestamp inside a provider
// request is relative to that request, including any HTTP retries.
pub struct Timer {
    trace: Trace,
    index: usize,
    start: Instant,
    ended: bool,
}

impl Timer {
    pub fn start(trace: Trace, index: usize, origin: Instant) -> Self {
        let start = Instant::now();
        {
            let mut rows = trace.lock().unwrap();
            rows[index]["start_ms"] = json!(start.duration_since(origin).as_millis());
            rows[index]["http"] = json!([]);
        }
        Self {
            trace,
            index,
            start,
            ended: false,
        }
    }

    pub fn observer(&self) -> impl Fn(worldbase_providers::latency::Event) + Send + Sync + 'static {
        use worldbase_providers::latency::Event;
        let (trace, index, start) = (self.trace.clone(), self.index, self.start);
        move |event| {
            let mut rows = trace.lock().unwrap();
            let row = &mut rows[index];
            match event {
                Event::Attempt {
                    started,
                    status,
                    outcome,
                } => {
                    row["http"].as_array_mut().unwrap().push(json!({
                        "start_ms":started.duration_since(start).as_millis(),
                        "end_ms":start.elapsed().as_millis(), "status":status, "outcome":outcome
                    }));
                }
                Event::FirstByte => row["first_byte_ms"] = json!(start.elapsed().as_millis()),
            }
        }
    }

    pub fn finish(&mut self, outcome: &'static str) {
        if self.ended {
            return;
        }
        let mut rows = self.trace.lock().unwrap();
        rows[self.index]["elapsed_ms"] = json!(self.start.elapsed().as_millis());
        rows[self.index]["status"] = json!(outcome);
        self.ended = true;
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        self.finish("incomplete");
    }
}

// Only fixture-owned names leave the grader. Never include unexpected model
// keys, raw output, paths, amounts or user data in the trace.
pub fn differences(expected: &Value, actual: Option<&Value>) -> Vec<String> {
    let Some(actual) = actual else {
        return vec!["invalid_json".into()];
    };
    let (Some(want), Some(got)) = (expected.as_object(), actual.as_object()) else {
        return vec!["type".into()];
    };
    let mut fields: Vec<_> = want
        .iter()
        .filter(|(key, value)| got.get(*key) != Some(value))
        .map(|(key, _)| key.to_owned())
        .collect();
    if got.keys().any(|key| !want.contains_key(key)) {
        fields.push("extra_field".into());
    }
    fields.extend(super::long_task::line_differences(expected, actual));
    fields
}

#[test]
fn classify_mismatch_without_retaining_model_values() {
    let expected = json!({"items":[1],"ready":true});
    assert_eq!(
        differences(
            &expected,
            Some(&json!({"items":[2],"ready":true,"untrusted":"private"}))
        ),
        ["items", "extra_field"]
    );
    assert_eq!(differences(&expected, None), ["invalid_json"]);
}
