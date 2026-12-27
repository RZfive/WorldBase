//! Optional geometry for one returned page. Report intersecting merges as
//! whole addresses so the caller can locate an off-page anchor. Return no
//! extra cell contents and never expand a merged area into individual cells.
use super::{cell_position, excel_address, Selection, MAX_CELLS, MAX_COLUMNS};
use crate::edit::column_name;
use crate::parse::worksheet_xml::{with_sheet, PART_BYTES};
use anyhow::{ensure, Context, Result};
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use serde_json::{json, Value};
use std::{io::BufRead, path::Path};

const MAX_MERGES: usize = 32;
const MAX_SPANS: usize = 16;

pub(super) fn describe(path: &Path, sheet: &str, page: &Selection) -> Result<Value> {
    with_sheet(path, sheet, |reader| scan(reader, page))
}

fn number(tag: &BytesStart<'_>, key: &str) -> Result<u32> {
    let n = tag
        .try_get_attribute(key)?
        .context("missing position")?
        .value
        .parse::<u32>()?;
    ensure!(n > 0, "invalid position");
    Ok(n - 1)
}

fn flag(tag: &BytesStart<'_>, key: &str) -> Result<Option<bool>> {
    let Some(attr) = tag.try_get_attribute(key)? else {
        return Ok(None);
    };
    match attr.value.as_ref() {
        "1" | "true" => Ok(Some(true)),
        "0" | "false" => Ok(Some(false)),
        _ => anyhow::bail!("invalid hidden flag"),
    }
}

fn spans(flags: &[bool], start: u32, columns: bool) -> Result<(Vec<String>, usize)> {
    let label = |i: usize| {
        if columns {
            column_name(start as usize + i)
        } else {
            Ok((start as usize + i + 1).to_string())
        }
    };
    let (mut first, mut all) = (None, 0);
    let mut out = vec![];
    for (i, selected) in flags.iter().copied().chain([false]).enumerate() {
        match (first, selected) {
            (None, true) => first = Some(i),
            (Some(a), false) => {
                all += 1;
                if out.len() < MAX_SPANS {
                    out.push(format!("{}:{}", label(a)?, label(i - 1)?));
                }
                first = None;
            }
            _ => {}
        }
    }
    Ok((out, all))
}

fn merge(reference: &str, page: &Selection) -> Result<Option<String>> {
    ensure!(reference.len() <= 21, "oversized merge reference");
    let (a, b) = reference.split_once(':').unwrap_or((reference, reference));
    let (y, x) = cell_position(a)?;
    let (r, c) = cell_position(b)?;
    ensure!(r >= y && c >= x, "inverted merge");
    if y - 1 > page.last.0 || x - 1 > page.last.1 || r - 1 < page.first.0 || c - 1 < page.first.1 {
        return Ok(None);
    }
    Ok(Some(format!(
        "{}:{}",
        excel_address((y - 1, x - 1))?,
        excel_address((r - 1, c - 1))?
    )))
}

fn scan(input: &mut dyn BufRead, page: &Selection) -> Result<Value> {
    let (top, left) = page.first;
    let (bottom, right) = page.last;
    ensure!(
        (bottom - top) < MAX_CELLS as u32 && (right - left) < MAX_COLUMNS as u32,
        "oversized page"
    );
    let mut rows = vec![false; (bottom - top + 1) as usize];
    let mut columns = vec![false; (right - left + 1) as usize];
    let mut merged = vec![];
    let mut count = 0;
    let mut xml = Reader::from_reader(input);
    xml.config_mut().expand_empty_elements = true;
    let mut buf = vec![];
    let mut depth = 0usize;
    let mut root = false;
    let mut section = "";
    let mut defaults_hidden = false;
    let mut rows_started = false;
    loop {
        match xml.read_event_into(&mut buf)? {
            Event::Start(tag) => {
                depth += 1;
                ensure!(depth <= 128, "worksheet nesting too deep");
                let key = tag.local_name();
                match (depth, section, key.as_ref()) {
                    (1, _, k) => {
                        ensure!(!root && k == "worksheet", "not a worksheet");
                        root = true;
                    }
                    (2, _, k) => {
                        section = match k {
                            "sheetFormatPr" => {
                                ensure!(!rows_started, "late worksheet defaults");
                                defaults_hidden = flag(&tag, "zeroHeight")?.unwrap_or(false);
                                rows.fill(defaults_hidden);
                                ""
                            }
                            "sheetData" => {
                                rows_started = true;
                                "rows"
                            }
                            "cols" => "cols",
                            "mergeCells" => "merged",
                            _ => "",
                        }
                    }
                    (3, "rows", "row") => {
                        // With zeroHeight, omitted rows are hidden but a row
                        // element without a hidden flag uses the row default (false).
                        let hidden = flag(&tag, "hidden")?;
                        if defaults_hidden || hidden.is_some() {
                            let row = number(&tag, "r")?;
                            if (top..=bottom).contains(&row) {
                                rows[(row - top) as usize] = hidden.unwrap_or(false);
                            }
                        }
                    }
                    (3, "cols", "col") => {
                        if let Some(flag) = flag(&tag, "hidden")? {
                            let a = number(&tag, "min")?;
                            let b = number(&tag, "max")?;
                            ensure!(a <= b, "inverted columns");
                            for i in a.max(left)..=b.min(right) {
                                columns[(i - left) as usize] = flag;
                            }
                        }
                    }
                    (3, "merged", "mergeCell") => {
                        let area = tag
                            .try_get_attribute("ref")?
                            .context("missing merge reference")?;
                        if let Some(address) = merge(&area.value, page)? {
                            count += 1;
                            if merged.len() < MAX_MERGES {
                                merged.push(address);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Event::End(_) => depth = depth.checked_sub(1).context("unbalanced sheet")?,
            Event::Eof => break,
            Event::DocType(_) => anyhow::bail!("unexpected document type"),
            _ => {}
        }
        buf.clear();
    }
    ensure!(
        root && depth == 0 && xml.buffer_position() <= PART_BYTES,
        "truncated sheet"
    );
    let (hidden_rows, rs) = spans(&rows, top, false)?;
    let (hidden_columns, cs) = spans(&columns, left, true)?;
    let complete = count == merged.len() && rs == hidden_rows.len() && cs == hidden_columns.len();
    Ok(
        json!({"available":true,"complete":complete,"merged_ranges":merged,"merge_count":count,
        "hidden_rows":hidden_rows,"hidden_columns":hidden_columns,
        "hidden_row_count":rows.iter().filter(|b|**b).count(),
        "hidden_column_count":columns.iter().filter(|b|**b).count()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn read(text: &str, range: &str) -> Result<Value> {
        let xml = format!("<x:worksheet xmlns:x=\"urn:x\">{text}</x:worksheet>");
        scan(&mut xml.as_bytes(), &Selection::parse(range)?)
    }
    #[test]
    fn intersection_keeps_the_full_merge_but_clips_hidden_rows_and_columns() -> Result<()> {
        let xml = r#"<x:cols><x:col min="1" max="4" hidden="true"/><x:col min="7" max="8" hidden="1"/></x:cols>
        <x:sheetData><x:row r="2" hidden="1"/><x:row r="3" hidden="1"/>
        <x:row r="4" hidden="true"/><x:row r="5" hidden="0"/><x:row r="7" hidden="1"/></x:sheetData>
        <x:mergeCells><x:mergeCell ref="A1:C3"/><x:mergeCell ref="E6:XFD1048576"/>
        <x:mergeCell ref="A4:B5"/><x:mergeCell ref="D7:E8"/></x:mergeCells>
        <x:extLst><x:row hidden="1" r="6"/><x:mergeCell ref="C4:F4"/></x:extLst>"#;
        assert_eq!(
            read(xml, "C3:F6")?,
            json!({
                "available":true,"complete":true,"merged_ranges":["A1:C3","E6:XFD1048576"],
                "merge_count":2,"hidden_columns":["C:D"],"hidden_rows":["3:4"],
                "hidden_row_count":2,"hidden_column_count":2
            })
        );
        let last = read(xml, "XFD1048576")?;
        assert_eq!(last["merged_ranges"], json!(["E6:XFD1048576"]));
        assert_eq!(last["hidden_row_count"], 0);
        Ok(())
    }
    #[test]
    fn limits_the_preview_keeps_counts_and_never_expands_a_whole_sheet() -> Result<()> {
        let rows = (1..=100)
            .step_by(2)
            .map(|i| format!("<row r=\"{i}\" hidden=\"1\"/>"))
            .collect::<String>();
        let cells = (1..=100)
            .map(|i| format!("<mergeCell ref=\"A{i}:B{i}\"/>"))
            .collect::<String>();
        let xml = format!("<cols><col min=\"1\" max=\"16384\" hidden=\"1\"/></cols><sheetData>{rows}</sheetData><mergeCells>{cells}</mergeCells>");
        let result = read(&xml, "A1:Z100")?;
        assert_eq!(result["merge_count"], 100);
        assert_eq!(
            result["merged_ranges"].as_array().unwrap().len(),
            MAX_MERGES
        );
        assert_eq!(result["hidden_rows"].as_array().unwrap().len(), MAX_SPANS);
        assert_eq!(result["hidden_row_count"], 50);
        assert_eq!(result["hidden_columns"], json!(["A:Z"]));
        assert_eq!(result["complete"], false);
        assert!(result.to_string().len() < 1400);
        let small = read(&xml, "A97:B100")?;
        assert_eq!(small["merge_count"], 4);
        assert_eq!(small["complete"], true);
        assert_eq!(small["hidden_rows"], json!(["97:97", "99:99"]));
        Ok(())
    }

    #[test]
    fn default_hidden_rows_include_gaps_and_respect_explicit_rows() -> Result<()> {
        let xml = r#"<sheetFormatPr zeroHeight="1"/><sheetData><row r="2"/>
            <row r="4" hidden="1"/><row r="6" hidden="false"/></sheetData>"#;
        let page = read(xml, "A2:F7")?;
        assert_eq!(page["hidden_rows"], json!(["3:5", "7:7"]));
        assert_eq!(page["hidden_row_count"], 4);
        assert_eq!(read(xml, "XFD1048576")?["hidden_row_count"], 1);
        Ok(())
    }

    #[test]
    fn unknown_visibility_or_bad_geometry_does_not_claim_a_complete_layout() {
        for malformed in [
            r#"<sheetFormatPr zeroHeight="unknown"/>"#,
            r#"<sheetData/><sheetFormatPr zeroHeight="true"/>"#,
            r#"<cols><col min="0" max="2" hidden="1"/></cols>"#,
            r#"<sheetData><row hidden="1"/></sheetData>"#,
            r#"<sheetData><row r="5" hidden="maybe"/></sheetData>"#,
            r#"<mergeCells><mergeCell ref="Z8:B4"/></mergeCells>"#,
            r#"<mergeCells><mergeCell ref="A1:XFE3"/></mergeCells>"#,
            "<sheetData>",
        ] {
            assert!(read(malformed, "A1:F10").is_err(), "{malformed}");
        }
        assert!(read("", "A1:A1048576").is_err());
    }
}
