//! Keep assignment and review receipts usable even when a worker returns a
//! very large report. Never truncate a task ID or turn JSON into plain text.
use super::{take_chars, take_last_chars, TOOL_RESULT_INLINE_THRESHOLD_CHARS};
use serde_json::{json, Value};
use std::path::PathBuf;

pub(super) fn compact(
    serialized: &str,
    saved: Option<&std::io::Result<PathBuf>>,
) -> Option<String> {
    let mut record: Value = serde_json::from_str(serialized).ok()?;
    let results = record.get("results")?.as_array()?;
    let managed = results.iter().any(|r| r["requires_review"] == true);
    record["outputTruncated"] = json!(true);
    record["guidance"] = if managed {
        json!("Some reports are excerpts. For full evidence, call spawn_subagents with read_result={task_id, offset:0} alone. Follow next_offset until null. Only review verified work as accepted.")
    } else {
        json!("Some reports are excerpts. Check the underlying evidence before reporting success.")
    };
    match saved {
        Some(Ok(path)) => record["resultFile"] = json!(path.display().to_string()),
        Some(Err(error)) => record["resultFileError"] = json!(error.to_string()),
        None => {}
    }

    // Shrink the largest text fields first, including the review evidence
    // echoed by retry calls. Measure the serialized size after JSON escaping.
    for limit in [8192, 4096, 2048, 1024, 512, 256, 128, 64, 32, 0] {
        for key in ["results", "reviews"] {
            let Some(rows) = record.get_mut(key).and_then(Value::as_array_mut) else {
                continue;
            };
            for row in rows {
                let fields = row.as_object_mut()?;
                // A review only echoes the material selection from its call.
                // Do not shorten individual paths into different filenames.
                fields.remove("materials");
                if limit == 0 {
                    fields.retain(|key, _| {
                        matches!(
                            key.as_str(),
                            "task_id" | "status" | "requires_review" | "decision"
                        )
                    });
                    continue;
                }
                if limit < 256 {
                    fields.remove("token_usage");
                }
                for key in ["description", "result", "error", "evidence"] {
                    let Some(Value::String(text)) = fields.get_mut(key) else {
                        continue;
                    };
                    if text.chars().count() > limit {
                        let start = take_chars(text, limit / 2);
                        let end = take_last_chars(text, limit / 2);
                        *text = format!("{start}…[TRUNCATED]…{end}");
                    }
                }
            }
        }
        let encoded = record.to_string();
        if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            return Some(encoded);
        }
    }
    // Very wide batches can exceed the budget even with only IDs and
    // statuses. Keep complete rows and report the exact number omitted.
    // The parent still owns the remaining submissions and will be reminded
    // about pending IDs in bounded batches before it can claim completion.
    let rows = record["results"].as_array_mut()?;
    let omitted = rows.len().checked_sub(24)?;
    rows.truncate(24);
    record["omitted_results"] = json!(omitted);
    let encoded = record.to_string();
    (encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS).then_some(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::bound_tool_result;

    #[tokio::test]
    async fn subagent_results_keep_every_receipt_and_the_original_storage_policy() {
        let dir = tempfile::tempdir().unwrap();
        let mut results = (0..24)
            .map(|i| {
                json!({
                    "description": format!("worker {i}"),
                    "task_id": format!("owner:subagent:1:{i}"),
                    "requires_review": true,
                    "status": "completed",
                    "result": "short"
                })
            })
            .collect::<Vec<_>>();
        results[11]["status"] = json!("failed");
        results[11]["error"] = json!(format!("first{}last", "界\n\"".repeat(8000)));
        results[23] = json!({"description":"internal","status":"cancelled","result":""});
        let mut batch = json!({"results": results, "completed_count":22, "failed_count":1});
        for persist in [false, true] {
            if persist {
                batch["results"][0]["result"] = json!("\u{1b}".repeat(20_000));
            }
            let original = batch.to_string();
            for storage in [None, Some(dir.path())] {
                let encoded =
                    bound_tool_result(original.clone(), "spawn_subagents", "batch", storage).await;
                assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
                let receipt: Value = serde_json::from_str(&encoded).unwrap();
                assert_eq!(receipt["outputTruncated"], true);
                assert_eq!(receipt["results"].as_array().unwrap().len(), results.len());
                for (i, original) in results.iter().enumerate() {
                    for key in ["task_id", "status", "requires_review"] {
                        assert_eq!(receipt["results"][i].get(key), original.get(key));
                    }
                }
                assert_eq!(receipt["results"][12]["result"], "short");
                let failure = receipt["results"][11]["error"].as_str().unwrap();
                assert!(failure.starts_with("first") && failure.ends_with("last"));
                assert_eq!(failure.matches("[TRUNCATED]").count(), 1);
                if persist && storage.is_some() {
                    let path = receipt["resultFile"].as_str().unwrap();
                    assert_eq!(std::fs::read_to_string(path).unwrap(), original);
                } else {
                    assert!(receipt.get("resultFile").is_none());
                    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
                }
            }
        }
    }

    #[tokio::test]
    async fn subagent_reviews_preserve_retry_ids_and_decisions() {
        let reviews = (0..24).map(|i| json!({
            "task_id":format!("old-{i}"), "decision":"retry", "evidence":"failure".repeat(1000),
            "materials":["long-file-name".repeat(100)]
        })).collect::<Vec<_>>();
        let payload = json!({
            "status":"reviewed", "reviews":reviews,
            "results":[{"task_id":"new","status":"completed","requires_review":true,"result":"fixed"}]
        });
        let encoded =
            bound_tool_result(payload.to_string(), "spawn_subagents", "retry", None).await;
        let result: Value = serde_json::from_str(&encoded).unwrap();
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        assert_eq!(result["results"], payload["results"]);
        assert_eq!(result["reviews"][12]["task_id"], "old-12");
        assert_eq!(result["reviews"][12]["decision"], "retry");
        assert!(result["reviews"][12].get("materials").is_none());
    }

    #[test]
    fn even_an_oversized_id_list_keeps_whole_receipts() {
        let row =
            json!({"task_id":"task".repeat(30), "requires_review":true, "status":"completed"});
        let batch = json!({"results":vec![row.clone(); 400]});
        let encoded = compact(&batch.to_string(), None).unwrap();
        let result: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(result["omitted_results"], 376);
        assert_eq!(result["results"][23], row);
    }
}
