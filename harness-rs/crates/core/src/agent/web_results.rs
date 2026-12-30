//! Keep links, per-page status and browser fallback instructions usable when
//! extracted text exceeds the chat budget. Direct tool calls remain unabridged.

use super::{truncate_chars, TOOL_RESULT_INLINE_THRESHOLD_CHARS};
use serde_json::{json, Value};
use std::path::PathBuf;

pub(super) fn compact(
    serialized: &str,
    tool_name: &str,
    saved: Option<&std::io::Result<PathBuf>>,
) -> Option<String> {
    let browser = matches!(
        tool_name,
        "read_current_page" | "interact_current_page" | "fill_current_page_form"
    );
    if !browser
        && !matches!(
            tool_name,
            "web_search" | "fetch_webpage" | "web_fetch" | "call_project_api"
        )
    {
        return None;
    }
    let mut record: Value = serde_json::from_str(serialized).ok()?;
    record.as_object_mut()?;
    record["outputTruncated"] = json!(true);
    match saved {
        Some(Ok(path)) => record["resultFile"] = json!(path.display().to_string()),
        Some(Err(error)) => record["resultFileError"] = json!(error.to_string()),
        None => {}
    }
    if browser {
        // Never cut a selector, invent an incomplete action or lose a batch's
        // completed count. Reduce page lists first, then long text fields.
        let mut budget = TOOL_RESULT_INLINE_THRESHOLD_CHARS / 2;
        while budget >= 64 {
            // Download history is newest first and sits outside the page
            // envelope. Never deliver a half-cut filename, URL or path.
            if record.get("downloads").is_some() {
                trim_page_part(&mut record, budget);
            }
            for key in ["page", "action_result"] {
                if let Some(part) = record.get_mut(key) {
                    trim_page_part(part, budget);
                }
            }
            let encoded = record.to_string();
            if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
                return Some(encoded);
            }
            budget /= 2;
        }
        return None;
    }
    if tool_name == "call_project_api" {
        // Raw JSON truncation can cut the status and error after a large
        // body. Keep the envelope and clearly distinguish a partial body.
        let fields = record.as_object_mut()?;
        let body = fields.remove("body")?;
        let body = match body {
            Value::String(text) => text,
            other => other.to_string(),
        };
        let mut limit = TOOL_RESULT_INLINE_THRESHOLD_CHARS * 2 / 3;
        while limit >= 64 {
            record["bodyPreview"] = json!(truncate_chars(&body, limit));
            let encoded = record.to_string();
            if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
                return Some(encoded);
            }
            record.as_object_mut()?.remove("headers");
            limit /= 2;
        }
        return None;
    }

    // Snippets are already contained in the extracted text. Reduce large
    // fields fairly across pages, measuring the encoded JSON after escaping.
    let mut limit = TOOL_RESULT_INLINE_THRESHOLD_CHARS / 2;
    while limit >= 64 {
        trim_entry(&mut record, limit);
        for field in ["results", "fetched_results"] {
            if let Some(items) = record.get_mut(field).and_then(Value::as_array_mut) {
                for item in items {
                    trim_entry(item, limit);
                }
            }
        }
        let encoded = record.to_string();
        if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            return Some(encoded);
        }
        limit /= 2;
    }
    // Very long URLs may themselves consume the entire budget. Never cut a
    // URL in half or leave invalid JSON for the chat renderer. Prefer the
    // highest ranked links over duplicate metadata from automatic page reads.
    record.as_object_mut()?.remove("query_variants");
    for (field, counter) in [
        ("fetched_results", "omitted_fetched_results"),
        ("results", "omitted_results"),
    ] {
        let mut omitted = 0;
        while record
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .and_then(Vec::pop)
            .is_some()
        {
            omitted += 1;
            record[counter] = json!(omitted);
            let encoded = record.to_string();
            if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
                return Some(encoded);
            }
        }
    }
    None
}

fn trim_page_part(part: &mut Value, budget: usize) {
    let Some(fields) = part.as_object_mut() else {
        return;
    };
    let batch = fields.get("type").is_some_and(|t| t == "batch");
    for key in [
        "interactiveElements",
        "formFields",
        "matches",
        "results",
        "network",
        "console",
        "errors",
        "downloads",
    ] {
        let Some(Value::Array(items)) = fields.get_mut(key) else {
            continue;
        };
        if key == "results" && batch {
            for step in items {
                trim_page_part(step, budget);
            }
            continue;
        }
        let mut remaining = budget;
        let keep = items
            .iter()
            .take_while(|item| {
                let cost = item.to_string().chars().count() + 1;
                if cost > remaining {
                    return false;
                }
                remaining -= cost;
                true
            })
            .count();
        if keep < items.len() {
            let omitted = items.len() - keep;
            items.truncate(keep);
            let counter = fields.entry(format!("{key}Omitted")).or_insert(json!(0));
            *counter = json!(counter.as_u64().unwrap_or(0) + omitted as u64);
            if matches!(key, "interactiveElements" | "formFields" | "matches") {
                fields.insert("lookupHint".into(), json!("Only some targets are shown. Use find by name, role or text before assuming a control is missing."));
            }
        }
    }
    for key in ["textPreview", "text", "result"] {
        let Some(Value::String(text)) = fields.get_mut(key) else {
            continue;
        };
        // No truncation suffix: extract offsets refer to real page characters.
        let limit = budget * 3 / 2;
        if let Some((end, _)) = text.char_indices().nth(limit) {
            text.truncate(end);
            fields.insert("truncated".into(), json!(true));
            if key == "textPreview" {
                fields.insert("fullTextAvailable".into(), json!(false));
            }
        }
    }
}

fn trim_entry(entry: &mut Value, limit: usize) {
    let Some(fields) = entry.as_object_mut() else {
        return;
    };
    fields.remove("query_snippets");
    let mut shortened = false;
    for field in [
        "content",
        "text",
        "description",
        "title",
        "snippet",
        "query",
        "error",
    ] {
        if let Some(Value::String(text)) = fields.get_mut(field) {
            if text.chars().count() > limit {
                *text = truncate_chars(text, limit);
                shortened = true;
            }
        }
    }
    if shortened {
        fields.insert("truncated".into(), Value::Bool(true));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{bound_tool_result, tool_observation, RunToolExecution};

    #[tokio::test]
    async fn oversized_browser_snapshots_keep_the_page_and_action_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let preview = "网页内容".repeat(2000);
        let targets = (0..96).map(|i| json!({
            "ref":format!("e{i}"),"selector":format!("#item-{i}"),"text":"long ".repeat(300),
        })).collect::<Vec<_>>();
        let input = json!({
            "ok":false,"tab_id":"tab","error":"stopped",
            "action_result":{"ok":false,"type":"batch","completed":1,"results":[{"ok":true,"type":"click"}]},
            "page":{"textPreview":preview,"interactiveElements":targets,"capturedAt":12345,"fullTextAvailable":true}
        });
        let encoded = bound_tool_result(
            input.to_string(),
            "interact_current_page",
            "click",
            Some(dir.path()),
        )
        .await;
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        let receipt: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(receipt["action_result"], input["action_result"]);
        assert_eq!(receipt["page"]["textPreview"], preview);
        assert_eq!(receipt["page"]["interactiveElements"][0], targets[0]);
        let count = receipt["page"]["interactiveElements"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(receipt["page"]["interactiveElementsOmitted"], 96 - count);
        assert!(receipt["page"]["lookupHint"]
            .as_str()
            .unwrap()
            .contains("find"));
        let stored = std::fs::read_to_string(receipt["resultFile"].as_str().unwrap()).unwrap();
        assert_eq!(stored, input.to_string());
    }

    #[tokio::test]
    async fn long_download_history_retains_the_tab_and_whole_recent_files() {
        let history = (0..100)
            .map(|i| {
                json!({
                    "id":i, "filename":"report.pdf", "state":"completed",
                    "path":format!("/downloads/{}/report.pdf", "用户".repeat(200))
                })
            })
            .collect::<Vec<_>>();
        let input = json!({"ok":true,"tab_id":"b","mode":"downloads","downloads":history});
        let encoded =
            bound_tool_result(input.to_string(), "read_current_page", "downloads", None).await;
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        let result: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(result["tab_id"], "b");
        let kept = result["downloads"].as_array().unwrap();
        assert!(!kept.is_empty());
        assert_eq!(kept, &history[..kept.len()]);
        assert_eq!(result["downloadsOmitted"], history.len() - kept.len());
    }

    #[tokio::test]
    async fn long_batch_extracts_remain_valid_prefixes_with_all_steps() {
        let text = "中\n\"".repeat(15000);
        let input = json!({"action_result":{"type":"batch","completed":2,"results":[
            {"ok":true,"type":"extract","text":text,"offset":80,"totalLength":50000},
            {"ok":true,"type":"click","ref":"e3"}
        ]}});
        let encoded =
            bound_tool_result(input.to_string(), "interact_current_page", "extract", None).await;
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        let receipt: Value = serde_json::from_str(&encoded).unwrap();
        let steps = &receipt["action_result"]["results"];
        assert_eq!(steps[1], input["action_result"]["results"][1]);
        assert_eq!(steps[0]["truncated"], true);
        assert_eq!(steps[0]["offset"], 80);
        let prefix = steps[0]["text"].as_str().unwrap();
        assert!(!prefix.is_empty() && text.starts_with(prefix));
    }

    #[tokio::test]
    async fn long_auto_fetch_keeps_search_links_and_each_page_status() {
        let body = "中文\n\"".repeat(7000);
        let search = json!({
            "query": "中文",
            "results": [{"rank":1, "title":"Docs", "url":"https://example.com/guide", "snippet":"example"}],
            "fetched_results": [
                {"url":"https://example.com/guide", "ok":true, "content":body, "query_snippets":[body]},
                {"url":"https://example.com/error", "ok":false, "content":"", "status":429, "access":"blocked"}
            ]
        });
        let encoded = bound_tool_result(search.to_string(), "web_search", "web1", None).await;
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        let value: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(value["results"], search["results"]);
        assert_eq!(value["outputTruncated"], true);
        assert_eq!(value["fetched_results"][0]["truncated"], true);
        assert!(value["fetched_results"][0]["content"]
            .as_str()
            .unwrap()
            .starts_with("中文"));
        assert_eq!(value["fetched_results"][1]["status"], 429);
    }

    #[tokio::test]
    async fn oversized_links_are_omitted_whole_in_rank_order() {
        let rows = (1..=10)
            .map(|rank| {
                json!({
                    "url": format!("https://example.com/{rank}?s={}", "x".repeat(3900)), "rank":rank
                })
            })
            .collect::<Vec<_>>();
        let data = json!({"results":rows});
        let encoded = bound_tool_result(data.to_string(), "web_search", "web3", None).await;
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        let value: Value = serde_json::from_str(&encoded).unwrap();
        let kept = value["results"].as_array().unwrap();
        assert!(!kept.is_empty());
        assert_eq!(kept, &rows[..kept.len()]);
        assert_eq!(value["omitted_results"], rows.len() - kept.len());
    }

    #[tokio::test]
    async fn oversized_page_batches_preserve_the_full_saved_result() {
        let dir = tempfile::tempdir().unwrap();
        let data = json!({"results": vec![json!({"url":"https://example.com","ok":true,"content":"文".repeat(40_000)}); 3]});
        let encoded =
            bound_tool_result(data.to_string(), "fetch_webpage", "web2", Some(dir.path())).await;
        let value: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(value["results"].as_array().unwrap().len(), 3);
        assert_eq!(value["results"][2]["truncated"], true);
        assert_eq!(
            std::fs::read_to_string(value["resultFile"].as_str().unwrap()).unwrap(),
            data.to_string()
        );
    }

    #[test]
    fn repeated_search_is_not_new_evidence_just_because_a_timer_changed() {
        let fingerprint = |time: u64, title: &str| {
            let data = json!({
                "fetched_at": time, "results": [{"title":title}],
                "fetched_results": [{"fetched_at":time, "ok":true}],
                "source_errors": [{"source":"bing","reason":"cooldown","retry_after_seconds":time}]
            });
            tool_observation(
                "web_search",
                &json!({"query":"web"}),
                &RunToolExecution {
                    call_id: "id".into(),
                    name: "web_search".into(),
                    content: data.to_string(),
                    is_error: false,
                    original_fingerprint: None,
                    permission_denied: false,
                    images: vec![],
                },
            )
        };
        assert_eq!(fingerprint(1, "Docs"), fingerprint(2, "Docs"));
        assert_ne!(fingerprint(1, "Docs"), fingerprint(2, "News"));
    }
}
