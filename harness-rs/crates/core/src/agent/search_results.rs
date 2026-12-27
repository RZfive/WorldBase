//! Oversized grep output needs to stay navigable. Preserve complete matching
//! lines, paths and range hints before spending space on surrounding context.
use super::TOOL_RESULT_INLINE_THRESHOLD_CHARS;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf};

pub(super) fn compact(
    serialized: &str,
    tool_name: &str,
    saved: Option<&std::io::Result<PathBuf>>,
) -> Option<String> {
    if tool_name != "grep_workspace" {
        return None;
    }
    let mut record: Value = serde_json::from_str(serialized).ok()?;
    if record["output_mode"] != "content"
        || record["truncated"].as_bool().is_none()
        || record["total_matches"].as_u64().is_none()
        || record.get("error").is_some()
    {
        return None;
    }
    let Value::Array(mut rows) = record.get_mut("matches")?.take() else {
        return None;
    };
    if !(1..=200).contains(&rows.len())
        || rows.iter().any(|r| {
            !r["file"].is_string()
                || !r["content"].is_string()
                || r["line"].as_u64().unwrap_or(0) == 0
                || !r["context_before"].is_array()
                || !r["context_after"].is_array()
        })
    {
        return None;
    }
    match saved {
        Some(Ok(path)) => record["resultFile"] = json!(path.display().to_string()),
        Some(Err(error)) => record["resultFileError"] = json!(error.to_string()),
        None => {}
    }
    record["outputTruncated"] = json!(true);
    record["matches"] = json!([]);
    let mut removed = 0usize;
    // First try to retain every match with one adjacent line on each side,
    // then without context. Measure encoded text, including escaped bytes.
    for radius in [1, 0] {
        for row in &mut rows {
            let before = row["context_before"].as_array_mut()?;
            let drop_count = before.len().saturating_sub(radius);
            removed += drop_count;
            before.drain(..drop_count);
            let after = row["context_after"].as_array_mut()?;
            removed += after.len().saturating_sub(radius);
            after.truncate(radius);
        }
        record["omitted_context_lines"] = json!(removed);
        record["matches"] = Value::Array(rows);
        let encoded = record.to_string();
        if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            return Some(encoded);
        }
        let Value::Array(recovered) = record["matches"].take() else {
            return None;
        };
        rows = recovered;
    }

    // One row per file before taking another from the same file. Return
    // chosen rows in original search order and never cut through a match.
    record["truncated"] = json!(true);
    record["guidance"] = json!("Some matches omitted. Narrow dir_path or include_pattern, or request files_with_matches. Use file and line for targeted reads.");
    record["matches"] = json!([]);
    record["omitted_match_rows"] = json!(rows.len());
    let mut remaining =
        TOOL_RESULT_INLINE_THRESHOLD_CHARS.checked_sub(record.to_string().chars().count())?;
    let mut seen = HashMap::new();
    let mut ranked = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        let rank = seen.entry(row["file"].as_str()?).or_insert(0usize);
        ranked.push((*rank, index));
        *rank += 1;
    }
    ranked.sort_unstable();
    let mut chosen = Vec::new();
    for (_, index) in ranked {
        let cost = rows[index].to_string().chars().count() + usize::from(!chosen.is_empty());
        if cost <= remaining {
            chosen.push(index);
            remaining -= cost;
        }
    }
    if chosen.is_empty() {
        return None;
    }
    chosen.sort_unstable();
    record["omitted_match_rows"] = json!(rows.len() - chosen.len());
    record["matches"] = Value::Array(chosen.into_iter().map(|i| rows[i].take()).collect());
    let encoded = record.to_string();
    (encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS).then_some(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(file: &str, line: u64, text: &str) -> Value {
        json!({"file":file,"line":line,"content":text,
            "context_before":["B".repeat(360),"one"],"context_after":["two","A".repeat(360)],
            "read_definition":{"start_line":line,"max_lines":10}})
    }

    fn input(rows: Vec<Value>) -> Value {
        json!({"pattern":"example","dir_path":"src","total_matches":rows.len(),"truncated":false,
            "example_read_paths":["src/main.py"], "output_mode":"content","matches":rows})
    }

    #[test]
    fn search_results_drop_distant_context_first_and_retain_range_and_file_receipts() {
        let source = input((1..=60).map(|n| row("main.py", n, "匹配")).collect());
        let saved = Ok(PathBuf::from("results.txt"));
        let value = compact(&source.to_string(), "grep_workspace", Some(&saved)).unwrap();
        let result: Value = serde_json::from_str(&value).unwrap();
        assert_eq!(result["resultFile"], "results.txt");
        assert_eq!(result["example_read_paths"], source["example_read_paths"]);
        assert_eq!(result["truncated"], false);
        assert_eq!(result["omitted_context_lines"], 120);
        let hits = result["matches"].as_array().unwrap();
        assert_eq!(hits.len(), 60);
        assert_eq!(
            hits[59]["read_definition"],
            source["matches"][59]["read_definition"]
        );
        assert_eq!(hits[59]["context_before"], json!(["one"]));
        assert_eq!(hits[59]["context_after"], json!(["two"]));
    }

    #[test]
    fn search_results_budget_whole_rows_across_files_including_escaped_and_unicode_matches() {
        let content = "界\"\\\t".repeat(125);
        let mut hits = (1..=80)
            .map(|n| row("main.py", n, &content))
            .collect::<Vec<_>>();
        hits.push(row("z.py", 99, &content));
        let original = input(hits);
        let encoded = compact(&original.to_string(), "grep_workspace", None).unwrap();
        assert!(encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS);
        let r: Value = serde_json::from_str(&encoded).unwrap();
        let rows = r["matches"].as_array().unwrap();
        assert_eq!(r["total_matches"], 81);
        assert_eq!(r["truncated"], true);
        assert_eq!(r["omitted_match_rows"], 81 - rows.len());
        assert_eq!(rows[0]["line"], 1);
        assert_eq!(rows.last().unwrap()["file"], "z.py");
        for row in rows {
            assert_eq!(row["content"], content);
            assert_eq!(row["context_before"], json!([]));
        }
        assert!(compact(&original.to_string(), "other_tool", None).is_none());
        for malformed in [
            json!({"error":"failed"}),
            json!({"output_mode":"count"}),
            json!({"matches":[{}]}),
        ] {
            let mut invalid = original.clone();
            invalid
                .as_object_mut()
                .unwrap()
                .extend(malformed.as_object().unwrap().clone());
            assert!(compact(&invalid.to_string(), "grep_workspace", None).is_none());
        }
    }
}
