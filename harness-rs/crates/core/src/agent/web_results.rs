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
    if !matches!(tool_name, "web_search" | "fetch_webpage" | "web_fetch") {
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
    use crate::agent::{bound_tool_result, tool_iteration_fingerprint, RunToolExecution};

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
            tool_iteration_fingerprint(
                &[("id".into(), "web_search".into(), json!({"query":"web"}))],
                &[RunToolExecution {
                    call_id: "id".into(),
                    name: "web_search".into(),
                    content: data.to_string(),
                    is_error: false,
                    permission_denied: false,
                    images: vec![],
                }],
            )
        };
        assert_eq!(fingerprint(1, "Docs"), fingerprint(2, "Docs"));
        assert_ne!(fingerprint(1, "Docs"), fingerprint(2, "News"));
    }
}
