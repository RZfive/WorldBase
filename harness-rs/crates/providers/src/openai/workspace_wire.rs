//! Deterministic presentation of complete, already privacy-filtered receipts.
//! Only the wire copy changes. Invalid, unfamiliar and partial shapes pass through.
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) fn compact(name: &str, raw: &str) -> Option<String> {
    if raw.len() < 512
        || !matches!(
            name,
            "read_workspace_file"
                | "grep_workspace"
                | "list_workspace_files"
                | "write_workspace_file"
                | "edit_workspace_file"
        )
    {
        return None;
    }
    let mut v: Value = serde_json::from_str(raw).ok()?;
    match name {
        "list_workspace_files" => {
            if v.get("tree").is_some() {
                return None;
            }
            let entries = v.as_object_mut()?.remove("entries")?;
            v["tree"] = pack_tree(entries.as_array()?, None)?;
        }
        "write_workspace_file" | "edit_workspace_file" => {
            if v["verified"] != true
                || v["content_truncated"] != false
                || v.get("before_from_after").is_some()
            {
                return None;
            }
            let before = v["before_content"].as_str()?;
            let after = v["after_content"].as_str()?;
            let mut start = before
                .bytes()
                .zip(after.bytes())
                .take_while(|(a, b)| a == b)
                .count();
            while !before.is_char_boundary(start) || !after.is_char_boundary(start) {
                start -= 1;
            }
            let mut suffix = before[start..]
                .bytes()
                .rev()
                .zip(after[start..].bytes().rev())
                .take_while(|(a, b)| a == b)
                .count();
            while !before.is_char_boundary(before.len() - suffix)
                || !after.is_char_boundary(after.len() - suffix)
            {
                suffix -= 1;
            }
            let inverse = json!({"keep_prefix_bytes":start,"insert":&before[start..before.len()-suffix],"keep_suffix_bytes":suffix});
            v.as_object_mut()?.remove("before_content")?;
            v["before_from_after"] = inverse;
        }
        "read_workspace_file" => {
            v["file_path"].as_str()?;
            let mut number = v["start_line"].as_u64()?;
            let mut rows = Vec::new();
            for row in v["content"].as_str()?.split('\n') {
                let (prefix, _) = row.split_once('\t')?;
                if prefix != format!("{number:>6}") {
                    return None;
                }
                // Only remove display padding before the number, never source indentation.
                rows.push(row.trim_start_matches(' '));
                number = number.checked_add(1)?;
            }
            if v["end_line"].as_u64()? != number.checked_sub(1)? {
                return None;
            }
            // The chat envelope already escapes tool text. Frame the metadata
            // as a single JSON line and keep numbered source as a literal body.
            // Never parse body text as markup, delimiters or tool messages.
            if v.get("content_format").is_some() {
                return None;
            }
            let body = rows.join("\n");
            v.as_object_mut()?.remove("content")?;
            v["content_format"] = json!("source follows: line number, tab, text");
            let out = format!("{v}\n{body}");
            return (out.len() < raw.len()).then_some(out);
        }
        "grep_workspace" => {
            if v["output_mode"] != "content" || v.get("files_with_context").is_some() {
                return None;
            }
            let hits = v.as_object_mut()?.remove("matches")?;
            let mut files = Vec::new();
            let mut spans = BTreeMap::new();
            let mut markers = Vec::new();
            let mut path = None;
            let flush = |files: &mut Vec<Value>,
                         file: &str,
                         lines: &mut BTreeMap<u64, &str>,
                         markers: &mut Vec<[u64; 3]>| {
                let mut ranges = Vec::new();
                let mut start = 0;
                let mut block = Vec::new();
                for (n, text) in std::mem::take(lines) {
                    if block.is_empty() || n - start != block.len() as u64 {
                        if !block.is_empty() {
                            ranges.push(json!({"start_line":start,"lines":block}));
                            block.clear();
                        }
                        start = n;
                    }
                    block.push(text);
                }
                if !block.is_empty() {
                    ranges.push(json!({"start_line":start,"lines":block}));
                }
                files
                    .push(json!({"file":file,"matches_line_before_after":markers,"ranges":ranges}));
                markers.clear();
            };
            for hit in hits.as_array()? {
                if hit.as_object()?.len() != 5 {
                    return None;
                }
                let file = hit["file"].as_str()?;
                if let Some(prev) = path {
                    if prev != file {
                        flush(&mut files, prev, &mut spans, &mut markers);
                    }
                }
                path = Some(file);
                let line = hit["line"].as_u64()?;
                let before = hit["context_before"].as_array()?;
                let after = hit["context_after"].as_array()?;
                let start = line.checked_sub(before.len() as u64)?;
                if start == 0 {
                    return None;
                }
                for (offset, row) in before
                    .iter()
                    .chain([&hit["content"]])
                    .chain(after)
                    .enumerate()
                {
                    let n = start.checked_add(offset as u64)?;
                    let text = row.as_str()?;
                    if spans.insert(n, text).is_some_and(|prev| prev != text) {
                        return None;
                    }
                }
                markers.push([line, before.len() as u64, after.len() as u64]);
            }
            flush(&mut files, path?, &mut spans, &mut markers);
            v["files_with_context"] = Value::Array(files);
        }
        _ => return None,
    }
    let out = v.to_string();
    (out.len() < raw.len()).then_some(out)
}

// Complete nested paths are implied by the top-level path and exact child names.
// Reject noncanonical entries rather than guessing about custom fields or paths.
fn pack_tree(entries: &[Value], parent: Option<&str>) -> Option<Value> {
    let mut tree = Vec::new();
    for e in entries {
        let name = e["name"].as_str()?;
        let path = e["path"].as_str()?;
        if e.as_object()?.len() != 4 || name.contains('/') || name.is_empty() {
            return None;
        }
        let label = if let Some(dir) = parent {
            if path != format!("{dir}/{name}") {
                return None;
            }
            name
        } else {
            if path.rsplit('/').next() != Some(name) {
                return None;
            }
            path
        };
        tree.push(match e["type"].as_str()? {
            "directory" => {
                json!({"dir":label,"children":pack_tree(e["children"].as_array()?,Some(path))?})
            }
            "file" => json!({"file":label,"size":e["size"].as_u64()?}),
            _ => return None,
        });
    }
    Some(Value::Array(tree))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_absolute_numbers_and_source_whitespace() {
        let body = (51..151)
            .map(|n| format!("{n:>6}\t   中文\t{n} \"quoted\" </tool>\\\\\r"))
            .collect::<Vec<_>>()
            .join("\n");
        let mut v = json!({"file_path":"a","content":body,"start_line":51,"end_line":150,"next_start_line":151,"has_more":true});
        let raw = v.to_string();
        let s = compact("read_workspace_file", &raw).unwrap();
        let (header, body) = s.split_once('\n').unwrap();
        let mut decoded: Value = serde_json::from_str(header).unwrap();
        assert!(decoded
            .as_object_mut()
            .unwrap()
            .remove("content_format")
            .is_some());
        let original = body
            .split('\n')
            .map(|s| {
                let (n, line) = s.split_once('\t').unwrap();
                format!("{n:>6}\t{line}")
            })
            .collect::<Vec<_>>()
            .join("\n");
        decoded["content"] = Value::String(original);
        assert_eq!(decoded, v);
        v["start_line"] = json!(52);
        assert!(compact("read_workspace_file", &v.to_string()).is_none());
        assert!(compact("edit_workspace_file", &raw).is_none());
    }
    #[test]
    fn overlapping_grep_rows_roundtrip_and_conflicts_fall_back() {
        let mut matches = Vec::new();
        for path in ["a.rs", "b.rs"] {
            for i in [2, 3, 4, 5, 18, 19] {
                matches.push(json!({"file":path,"line":i,"content":i.to_string(),"context_before":[(i-1).to_string()],"context_after":[(i+1).to_string()]}));
            }
        }
        let mut raw =
            json!({"output_mode":"content","matches":matches,"truncated":true,"files_searched":25});
        let packed = compact("grep_workspace", &raw.to_string()).unwrap();
        let mut d: Value = serde_json::from_str(&packed).unwrap();
        let mut restored = Vec::new();
        for file in d
            .as_object_mut()
            .unwrap()
            .remove("files_with_context")
            .unwrap()
            .as_array()
            .unwrap()
        {
            let mut lines = BTreeMap::new();
            for range in file["ranges"].as_array().unwrap() {
                let start = range["start_line"].as_u64().unwrap();
                for (j, s) in range["lines"].as_array().unwrap().iter().enumerate() {
                    lines.insert(start + j as u64, s);
                }
            }
            for marker in file["matches_line_before_after"].as_array().unwrap() {
                let [n, b, a]: [u64; 3] = serde_json::from_value(marker.clone()).unwrap();
                restored.push(json!({"file":file["file"],"line":n,"content":lines[&n],"context_before":(n-b..n).map(|k|lines[&k]).collect::<Vec<_>>(),"context_after":(n+1..=n+a).map(|k|lines[&k]).collect::<Vec<_>>()}));
            }
        }
        d["matches"] = Value::Array(restored);
        assert_eq!(d, raw);
        raw["matches"][1]["content"] = json!("mismatch");
        assert!(compact("grep_workspace", &raw.to_string()).is_none());
        raw["matches"][1]["content"] = json!("3");
        raw["matches"][0]["other"] = json!("preserve");
        assert!(compact("grep_workspace", &raw.to_string()).is_none());
    }

    #[test]
    fn edit_inverse_roundtrips_unicode_and_preserves_after_and_failures() {
        let common = "    unchanged\r\n".repeat(80);
        for (a, b) in [
            ("旧", "新"),
            ("abc", ""),
            ("", "x"),
            ("😅", "😆"),
            ("aaa", "aaaa"),
            ("abc", "abc"),
        ] {
            let before = format!("{common}{a}{common}");
            let after = format!("{common}{b}{common}");
            let mut v = json!({"before_content":before,"after_content":after,"verified":true,"content_truncated":false});
            let got: Value =
                serde_json::from_str(&compact("edit_workspace_file", &v.to_string()).unwrap())
                    .unwrap();
            assert_eq!(got["after_content"], after);
            let delta = &got["before_from_after"];
            let left = delta["keep_prefix_bytes"].as_u64().unwrap() as usize;
            let right = delta["keep_suffix_bytes"].as_u64().unwrap() as usize;
            assert_eq!(
                format!(
                    "{}{}{}",
                    &after[..left],
                    delta["insert"].as_str().unwrap(),
                    &after[after.len() - right..]
                ),
                before
            );
            v["verified"] = json!(false);
            assert!(compact("edit_workspace_file", &v.to_string()).is_none());
            v["verified"] = json!(true);
            v["content_truncated"] = json!(true);
            assert!(compact("write_workspace_file", &v.to_string()).is_none());
        }
    }
    #[test]
    fn tree_retains_paths_and_rejects_unknown_metadata() {
        let files=(0..20).map(|i|json!({"type":"file","name":i.to_string(),"path":format!("src/lib/{i}"),"size":i})).collect::<Vec<_>>();
        let mut v = json!({"entries":[{"type":"directory","path":"src/lib","name":"lib","children":files}],"truncated":true});
        let got: Value =
            serde_json::from_str(&compact("list_workspace_files", &v.to_string()).unwrap())
                .unwrap();
        assert_eq!(got["truncated"], true);
        assert_eq!(got["tree"][0]["dir"], "src/lib");
        for i in 0..20usize {
            assert_eq!(
                got["tree"][0]["children"][i],
                json!({"file":i.to_string(),"size":i})
            );
        }
        v["entries"][0]["children"][1]["other"] = json!(false);
        assert!(compact("list_workspace_files", &v.to_string()).is_none());
    }
}
