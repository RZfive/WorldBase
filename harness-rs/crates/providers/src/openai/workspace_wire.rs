//! Deterministic presentation of complete, already privacy-filtered receipts.
//! Only the wire copy changes. Invalid, unfamiliar and partial shapes pass through.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// Only a single adjacent call with the exact same bytes can substitute for
/// disk readback on the wire. Keep the original before image and all review
/// fields. Never chain this reference with an inverse diff.
pub(super) fn reference_verified_write(
    input: &Value,
    raw: &str,
    previous: Option<String>,
) -> Option<String> {
    let reference = || -> Option<String> {
        let text = input["content"].as_str()?;
        let path = input["file_path"].as_str()?;
        if text.len() < 192 || path.is_empty() {
            return None;
        }
        let mut receipt: Value = serde_json::from_str(raw).ok()?;
        if receipt["success"] != true
            || receipt["verified"] != true
            || receipt["content_truncated"] != false
            || receipt["bytes_written"].as_u64()? != text.len() as u64
            || receipt["file_path"] != path
            || receipt["after_content"] != text
            || receipt.get("before_from_after").is_some()
        {
            return None;
        }
        receipt["after_content"] = json!({"exact_copy_of_this_call_argument":"content"});
        let packed = receipt.to_string();
        (packed.len() < previous.as_deref().unwrap_or(raw).len()).then_some(packed)
    };
    reference().or(previous)
}

pub(super) fn compact(name: &str, raw: &str) -> Option<String> {
    if raw.len() < 512
        || !matches!(
            name,
            "read_workspace_file"
                | "grep_workspace"
                | "list_workspace_files"
                | "write_workspace_file"
                | "edit_workspace_file"
                | "patch_workspace_file"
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
        "write_workspace_file" | "edit_workspace_file" | "patch_workspace_file" => {
            if name == "patch_workspace_file"
                && (v["success"] != true
                    || v["file_path"].as_str()?.is_empty()
                    || v["patches_applied"].as_u64()? == 0)
            {
                return None;
            }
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
            if let Some(source) = body.strip_prefix("1\t") {
                if let Some(groups) = equal_numeric_columns(&v, source) {
                    let key = "equal_numeric_cols_by_row";
                    let added = key.len() + 4 + groups.to_string().len();
                    if v.get(key).is_none()
                        && added <= 300.min(source.len() / 2)
                        && v.to_string().len() + 1 + body.len() + added < raw.len()
                    {
                        v[key] = groups;
                    }
                }
            }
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
            let mut definitions = BTreeMap::new();
            let mut path = None;
            let flush = |files: &mut Vec<Value>,
                         file: &str,
                         lines: &mut BTreeMap<u64, &str>,
                         markers: &mut Vec<[u64; 3]>,
                         definitions: &mut BTreeMap<u64, Value>| {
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
                let mut group =
                    json!({"file":file,"matches_line_before_after":markers,"ranges":ranges});
                if !definitions.is_empty() {
                    group["read_definition_by_line"] = json!(std::mem::take(definitions));
                }
                files.push(group);
                markers.clear();
            };
            for hit in hits.as_array()? {
                let definition = hit.get("read_definition");
                if hit.as_object()?.len() != 5 + usize::from(definition.is_some()) {
                    return None;
                }
                let file = hit["file"].as_str()?;
                if let Some(prev) = path {
                    if prev != file {
                        flush(&mut files, prev, &mut spans, &mut markers, &mut definitions);
                    }
                }
                path = Some(file);
                let line = hit["line"].as_u64()?;
                // Preserve optional follow-up bounds, keyed by the matched
                // line within this file. Unknown extensions fall back intact.
                if let Some(hint) = definition {
                    let start = hint["start_line"].as_u64()?;
                    let size = hint["max_lines"].as_u64()?;
                    if hint.as_object()?.len() != 2
                        || start == 0
                        || !(1..=240).contains(&size)
                        || line.checked_sub(start)? >= size
                        || definitions.insert(line, hint.clone()).is_some()
                    {
                        return None;
                    }
                }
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
            flush(
                &mut files,
                path?,
                &mut spans,
                &mut markers,
                &mut definitions,
            );
            v["files_with_context"] = Value::Array(files);
        }
        _ => return None,
    }
    let out = v.to_string();
    (out.len() < raw.len()).then_some(out)
}

// Wide sparse rows are easy to misalign. Group identical numeric literals
// by column, in source order, without rewriting any part of the source.
fn equal_numeric_columns(meta: &Value, source: &str) -> Option<Value> {
    if !meta["file_path"].as_str()?.ends_with(".json")
        || meta["start_line"] != 1
        || meta["end_line"] != 1
        || meta["total_lines"] != 1
        || meta["truncated"] != false
        || meta["has_more"] != false
        || !meta["next_start_line"].is_null()
        || !(source.len()..=source.len() + 1).contains(&(meta["total_chars"].as_u64()? as usize))
        || source.contains('\n')
        || source.len() > 32 * 1024
    {
        return None;
    }
    let table: Vec<Vec<Value>> = serde_json::from_str(source).ok()?;
    let (header, rows) = table.split_first()?;
    if !(8..=64).contains(&header.len()) || !(1..=64).contains(&rows.len()) {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut labels = Vec::new();
    for (i, cell) in header.iter().enumerate() {
        let name = cell.as_str()?.trim();
        if name.is_empty() || !seen.insert(name) {
            return None;
        }
        // Never repeat paths, markup, formulas or free text in the hint.
        labels.push(
            if name.len() <= 16 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                name.to_owned()
            } else {
                format!("#{}", i + 1)
            },
        );
    }
    // Compare the original spelling rather than rounded f64 values. Only
    // split the validated matrix if every comma separates scalar cells.
    if source.bytes().filter(|&b| b == b',').count() + 1 != table.len() * header.len() {
        return None;
    }
    let mut fields = source.split(',').skip(header.len());
    let mut blanks = 0;
    let mut groups = Vec::new();
    for row in rows {
        if row.len() != header.len() {
            return None;
        }
        let mut columns: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for (cell, label) in row.iter().zip(&labels) {
            let raw = fields.next()?;
            match cell {
                Value::Null => blanks += 1,
                Value::String(s) if s.trim().is_empty() => blanks += 1,
                Value::Number(_) => {
                    let literal = raw.trim_matches(['[', ']', ' ', '\t', '\r']);
                    columns.entry(literal).or_default().push(label);
                }
                Value::Bool(_) | Value::String(_) => {}
                _ => return None,
            }
        }
        groups.push(
            columns
                .values()
                .filter(|v| v.len() > 1)
                .map(|v| v.join("="))
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    (blanks * 2 >= rows.len() * header.len() && groups.iter().any(|g| !g.is_empty()))
        .then(|| json!(groups))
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
    fn verified_write_reference_requires_identical_complete_bytes_and_keeps_review() {
        let text = "行🙂\r\n\"\\\t".repeat(50);
        let args = json!({"file_path":"d/a","content":text});
        let receipt = json!({
            "success":true,"verified":true,"content_truncated":false,"file_path":"d/a",
            "bytes_written":text.len(),"before_content":"old","after_content":text,
            "output_review":"Check the delimiters.","next_step":"Read the requirements."
        });
        let raw = receipt.to_string();
        let packed = reference_verified_write(&args, &raw, None).unwrap();
        assert!(packed.len() < raw.len());
        let mut restored: Value = serde_json::from_str(&packed).unwrap();
        let key = restored["after_content"]["exact_copy_of_this_call_argument"]
            .as_str()
            .unwrap();
        restored["after_content"] = args[key].clone();
        assert_eq!(restored, receipt);
        for (key, value) in [
            ("after_content", json!(text.replace('行', "列"))),
            ("after_content", json!(text.trim_end())),
            ("file_path", json!("./d/a")),
            ("verified", json!(false)),
            ("bytes_written", json!(text.chars().count())),
            ("success", json!(false)),
            ("content_truncated", json!(true)),
            ("before_from_after", json!({})),
        ] {
            let mut changed = receipt.clone();
            changed[key] = value;
            assert!(
                reference_verified_write(&args, &changed.to_string(), None).is_none(),
                "{key}"
            );
        }
        assert!(reference_verified_write(&args, "{", None).is_none());
        assert_eq!(
            reference_verified_write(&args, &raw, Some("shorter".into())).as_deref(),
            Some("shorter")
        );
    }

    fn matrix_receipt(source: &str) -> Value {
        json!({
            "file_path":"tables/records.json", "start_line":1, "end_line":1,
            "total_lines":1, "total_chars":source.len(), "content":format!("     1\t{source}"),
            "truncated":false, "has_more":false, "next_start_line":null
        })
    }

    #[test]
    fn sparse_hints_match_exact_numbers_and_preserve_literal_source() {
        let header = r#"["kind","AA","BB","CC","DD","EE","FF","GG","HH","II","JJ","KK","LL","MM","NN","the /private/path"]"#;
        let row = r#"["ref", 3.00, "", null, "", "", "", "", "", "", "", "", "", 0, "", 3.00]"#;
        let other = row.replace("3.00", "1.235E+9").replace(" 0,", " 1.235E+9,");
        let distinct = row
            .replace("3.00", "9007199254740993.0")
            .replacen("93.0", "92.0", 1);
        let source = format!("[{header},{row},{other},{distinct},{row},{row},{row},{row}]");
        let raw = matrix_receipt(&source).to_string();
        let packed = compact("read_workspace_file", &raw).unwrap();
        assert!(packed.len() < raw.len());
        let (meta, body) = packed.split_once('\n').unwrap();
        assert_eq!(body, format!("1\t{source}"));
        assert!(!meta.contains("/private/path"));
        let mut v: Value = serde_json::from_str(meta).unwrap();
        assert_eq!(v["file_path"], "tables/records.json");
        assert_eq!(
            v["equal_numeric_cols_by_row"],
            json!([
                "AA=#16",
                "AA=MM=#16",
                "",
                "AA=#16",
                "AA=#16",
                "AA=#16",
                "AA=#16"
            ])
        );
        v.as_object_mut()
            .unwrap()
            .remove("equal_numeric_cols_by_row");
        assert!(meta.len() - v.to_string().len() <= 300.min(source.len() / 2));
    }

    #[test]
    fn no_sparse_hints_for_incomplete_or_ambiguous_inputs() {
        let source = r#"[["id","a","b","c","d","e","f","g"],["X",0,"",null," ",null,0,""]]"#;
        let receipt = matrix_receipt(source);
        assert_eq!(
            equal_numeric_columns(&receipt, source),
            Some(json!(["a=f"]))
        );
        for (key, value) in [
            ("file_path", json!("a.py")),
            ("has_more", json!(true)),
            ("truncated", json!(true)),
            ("next_start_line", json!(2)),
            ("total_chars", json!(source.len() + 2)),
            ("start_line", json!(2)),
            ("end_line", json!(2)),
            ("total_lines", json!(2)),
        ] {
            let mut invalid = receipt.clone();
            invalid[key] = value;
            assert!(equal_numeric_columns(&invalid, source).is_none(), "{key}");
        }
        for invalid in [
            source.replace("\"b\"", "\"a\""),
            source.replace("\"b\"", "\" \""),
            source.replace("\"b\"", "false"),
            source.replacen("null", "[]", 1),
            source.replacen("null", "{}", 1),
            source.replacen("null,", "", 1),
            source.replace("null", "5"),
            source.replace("\"X\"", "\"X,Y\""),
            source.replace("0,\"\"", "1.0,\"\"").replacen("1.0", "1", 1),
            source.replace("],[", "],\n["),
            "[[\"a\",\"b\"],[9,9]]".into(),
        ] {
            assert!(
                equal_numeric_columns(&matrix_receipt(&invalid), &invalid).is_none(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn large_or_conflicting_hints_are_omitted_without_affecting_the_text() {
        let header =
            r#"["kind","North","South","a","b","c","d","e","f","g","h","i","j","k","l","m"]"#;
        let row = r#",["ref",7,7,"","","","","","","","","","","","",""]"#;
        for n in [8, 32] {
            let source = format!("[{header}{}]", row.repeat(n));
            let mut receipt = matrix_receipt(&source);
            if n == 8 {
                receipt["equal_numeric_cols_by_row"] = json!("existing");
            }
            let packed = compact("read_workspace_file", &receipt.to_string()).unwrap();
            let (meta, body) = packed.split_once('\n').unwrap();
            let v: Value = serde_json::from_str(meta).unwrap();
            assert_eq!(body, format!("1\t{source}"));
            assert_eq!(
                v["equal_numeric_cols_by_row"],
                receipt["equal_numeric_cols_by_row"]
            );
        }
    }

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
    fn grep_ranges_survive_context_packing_and_stay_local_to_the_file() {
        let mut rows = Vec::new();
        for file in ["a.py", "b.py"] {
            for i in 10..25 {
                rows.push(json!({"file":file,"line":i,"content":format!("{i}"),"context_before":[],"context_after":[]}));
            }
        }
        let mut v = json!({"output_mode":"content","matches":rows,"total_matches":30,"omitted_context_lines":90});
        v["matches"][0]["read_definition"] = json!({"start_line":9,"max_lines":8});
        let wire = compact("grep_workspace", &v.to_string()).unwrap();
        assert!(wire.len() < v.to_string().len());
        let result: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(result["omitted_context_lines"], 90);
        let groups = &result["files_with_context"];
        assert_eq!(
            groups[0]["read_definition_by_line"]["10"],
            v["matches"][0]["read_definition"]
        );
        assert!(groups[1].get("read_definition_by_line").is_none());
        for bad in [
            json!({"start_line":11,"max_lines":10}),
            json!({"start_line":9,"max_lines":1}),
            json!({"start_line":9,"max_lines":10,"extra":true}),
            json!({"start_line":9}),
            Value::Null,
        ] {
            v["matches"][0]["read_definition"] = bad;
            assert!(compact("grep_workspace", &v.to_string()).is_none());
        }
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
    fn patch_receipts_keep_verified_contents_and_all_review_metadata() {
        let common = "\u{feff}備考\r\n".repeat(80);
        let before = format!("{common}🌘\r\n{common}");
        let after = format!("{common}🌗\r\n{common}");
        let raw = json!({
            "file_path":"report.csv", "patches_applied":2, "verified":true, "success":true,
            "original_lines":161, "new_lines":161, "content_truncated":false,
            "before_content":before, "after_content":after, "extra":{"status":"review"}
        });
        let name = "patch_workspace_file";
        let packed = compact(name, &raw.to_string()).unwrap();
        assert!(packed.len() < raw.to_string().len());
        let mut restored: Value = serde_json::from_str(&packed).unwrap();
        assert!(restored.get("before_content").is_none());
        let delta = restored
            .as_object_mut()
            .unwrap()
            .remove("before_from_after")
            .unwrap();
        let prefix = delta["keep_prefix_bytes"].as_u64().unwrap() as usize;
        let suffix = delta["keep_suffix_bytes"].as_u64().unwrap() as usize;
        restored["before_content"] = json!(format!(
            "{}{}{}",
            &after[..prefix],
            delta["insert"].as_str().unwrap(),
            &after[after.len() - suffix..]
        ));
        assert_eq!(restored, raw);
        assert!(compact(name, &packed).is_none());
        for (key, value) in [
            ("success", json!(false)),
            ("verified", json!(false)),
            ("patches_applied", json!(0)),
            ("file_path", json!("")),
            ("content_truncated", json!(true)),
            ("before_from_after", json!(null)),
            (
                "after_content",
                json!({"exact_copy_of_this_call_argument":"content"}),
            ),
        ] {
            let mut other = raw.clone();
            other[key] = value;
            assert!(compact(name, &other.to_string()).is_none(), "{key}");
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
