//! Bounded XLSX tool responses. Keep full imports available to doc_draft.
//! A range read never creates a second document artifact or returns other tabs.
mod version;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::path::Path;
pub(super) use version::Version;
use worldbase_docs::parse::worksheet::{describe, read_range_page};

use super::{fits, LIMIT};

pub(super) fn selection(path: &Path, input: &Value) -> Result<Option<Value>> {
    let selection = input.get("sheet").is_some() || input.get("range").is_some();
    let offset = input
        .get("cell_start")
        .map(|v| {
            ensure!(
                selection && input.get("workbook_version").is_some(),
                "Use cell_start with the exact version, sheet and range in next."
            );
            v.as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .filter(|n| *n > 0)
                .context("cell_start must be a positive character offset from next.")
        })
        .transpose()?;
    let index = input.get("sheet_start");
    let layout = match input.get("include_layout") {
        Some(v) => v.as_bool().context("include_layout must be a boolean.")?,
        None => false,
    };
    ensure!(
        !layout || selection,
        "include_layout requires an exact sheet and range."
    );
    if !selection && index.is_none() {
        return Ok(None);
    }
    ensure!(
        path.extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx")),
        "sheet, range and sheet_start require an .xlsx file."
    );
    if selection {
        ensure!(
            index.is_none(),
            "Use sheet_start or a sheet and range, not both."
        );
        let sheet = super::strict_required_string(input, "sheet")?;
        let range = super::strict_required_string(input, "range")?;
        return read_range_page(path, sheet, range, offset, layout).map(Some);
    }
    let start = index
        .and_then(Value::as_u64)
        .filter(|n| *n > 0)
        .context("sheet_start is a positive one-based index")?;
    directory(&worldbase_docs::parse_file(path)?, usize::try_from(start)?).map(Some)
}

pub(super) fn compact(mut parsed: Value) -> Result<Value> {
    if fits(&parsed) {
        return Ok(parsed);
    }

    // One tab-separated copy can double the response. Prefer all structured
    // rows, including coordinates and formulas, if that alone fits.
    parsed
        .as_object_mut()
        .context("Missing Office result")?
        .remove("text");
    parsed["text_omitted"] = json!(true);
    if fits(&parsed) {
        return Ok(parsed);
    }
    let mut result = directory(&parsed, 1)?;
    result["artifact_id"] = parsed["artifact_id"].take();
    result["artifactId"] = parsed["artifactId"].take();
    Ok(result)
}

fn directory(parsed: &Value, start: usize) -> Result<Value> {
    let tabs = parsed["sheets"].as_array().context("No worksheets")?;
    ensure!(
        start > 0 && start <= tabs.len().max(1),
        "sheet_start out of range."
    );
    let mut descriptions = Vec::new();
    let mut bytes = 0;
    for tab in tabs.iter().skip(start - 1).take(64) {
        let item = describe(tab)?;
        bytes += serde_json::to_vec(&item)?.len() + 1;
        if bytes > LIMIT - 1_000 {
            break;
        }
        descriptions.push(item);
    }
    ensure!(
        !descriptions.is_empty() || tabs.is_empty(),
        "Worksheet name too long."
    );
    let next = start + descriptions.len();
    Ok(json!({
        "kind":"xlsx", "truncated":true, "sheet_count":tabs.len(), "sheet_start":start,
        "sheets":descriptions, "next_sheet_start":(next <= tabs.len()).then_some(next),
        "guidance":"Worksheet directory only. Call doc_parse with the same path, sheet (exact name) and range (A1, e.g. first_range). Use next with the same path to continue. Pass workbook_version when selecting a range from the directory. Workbook values can be cached. Formulas are not recalculated."
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cell_start_requires_one_address_a_version_and_a_positive_integer() {
        let path = Path::new("unused.xlsx");
        for input in [
            json!({"cell_start":2}),
            json!({"sheet_start":1,"cell_start":2,"workbook_version":"00".repeat(32)}),
            json!({"sheet":"a","range":"A1","cell_start":2}),
            json!({"sheet":"a","range":"A1:B1","cell_start":2,"workbook_version":"00".repeat(32)}),
        ] {
            assert!(selection(path, &input)
                .unwrap_err()
                .to_string()
                .contains("cell_start"));
        }
        for offset in [
            json!(0),
            json!(-1),
            json!(true),
            json!(1.5),
            json!("3"),
            json!(null),
        ] {
            let input = json!({"sheet":"a","range":"A1","cell_start":offset,"workbook_version":"00".repeat(32)});
            assert!(selection(path, &input)
                .unwrap_err()
                .to_string()
                .contains("positive character"));
        }
    }

    #[test]
    fn directory_pages_are_one_based_and_do_not_report_data_rows() -> Result<()> {
        let sheets: Vec<_> = (1..=70)
            .map(|i| {
                json!({
                    "name":format!("部门 {i}"),"startRow":88,"startColumn":31,
                    "rows":[["private",false,null],["0009","value","=B1"]],
                    "formulas":{"AG89":"B1"}
                })
            })
            .collect();
        let parsed = json!({"kind":"xlsx","sheets":sheets});
        let first = directory(&parsed, 1)?;
        assert_eq!(first["next_sheet_start"], 65);
        assert_eq!(first["sheet_count"], 70);
        assert_eq!(first["sheets"][0]["used_range"], "AE88:AG89");
        assert_eq!(first["sheets"][0]["formula_count"], 1);
        assert!(!first.to_string().contains("private"));
        let last = directory(&parsed, 65)?;
        assert_eq!(last["sheets"][0]["name"], "部门 65");
        assert_eq!(last["sheets"].as_array().unwrap().len(), 6);
        assert!(last["next_sheet_start"].is_null());
        assert!(directory(&parsed, 71).is_err());
        assert!(directory(&parsed, 0).is_err());
        Ok(())
    }

    #[test]
    fn prefer_an_intact_matrix_to_a_duplicate_text_rendering() -> Result<()> {
        let small =
            json!({"kind":"xlsx","artifact_id":"id","artifactId":"id","text":"A","sheets":[]});
        assert_eq!(compact(small.clone())?, small);
        let mut medium = small.clone();
        let tab = json!({"name":"Tab","startRow":1,"startColumn":1,
            "rows":[["清".repeat(16_000)]],"formulas":{}});
        medium["sheets"] = json!([tab]);
        medium["text"] = json!("清".repeat(16_000));
        let result = compact(medium.clone())?;
        assert_eq!(result["sheets"], medium["sheets"]);
        assert_eq!(result["text_omitted"], true);
        assert!(result.get("text").is_none());
        assert!(fits(&result));
        medium["sheets"][0]["rows"][0][0] = json!("\"".repeat(16_000));
        let directory = compact(medium)?;
        assert!(fits(&directory));
        assert_eq!(directory["truncated"], true);
        assert_eq!(directory["artifact_id"], "id");
        assert_eq!(directory["artifactId"], "id");
        assert_eq!(directory["sheets"][0]["used_range"], "A1");
        Ok(())
    }
}
