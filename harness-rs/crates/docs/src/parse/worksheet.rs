//! Read one rectangular selection without building a dense sheet or
//! importing the workbook. Rows are indivisible and coordinates are absolute.
mod cell;
mod layout;
use super::{excel_address, xlsx_value};
use crate::ops::cell_position;
use anyhow::{ensure, Context, Result};
use calamine::{Reader, Xlsx};
use serde_json::{json, Map, Value};
use std::path::Path;

const MAX_CELLS: usize = 4096;
const MAX_COLUMNS: usize = 256;
// Reserve space for address metadata, including the escaped sheet name.
const CONTENT_BYTES: usize = 28_000;

type Position = (u32, u32); // Zero-based like calamine.

#[derive(Debug)]
struct Selection {
    first: Position,
    last: Position,
}

impl Selection {
    fn parse(address: &str) -> Result<Self> {
        ensure!(address.len() <= 21, "Use A1 or a rectangle such as B4:H32.");
        let (start, end) = address.split_once(':').unwrap_or((address, address));
        let zero_based = |s: &str| -> Result<Position> {
            let (r, c) = cell_position(s)?;
            Ok((r - 1, c - 1))
        };
        let first = zero_based(start)?;
        let last = zero_based(end)?;
        ensure!(
            first.0 <= last.0 && first.1 <= last.1,
            "Use top-left:bottom-right."
        );
        ensure!(
            (last.1 - first.1) < MAX_COLUMNS as u32,
            "Read up to {MAX_COLUMNS} columns at a time. Split this range by columns."
        );
        Ok(Self { first, last })
    }

    fn address(&self, first: u32, last: u32) -> Result<String> {
        let start = excel_address((first, self.first.1))?;
        let end = excel_address((last, self.last.1))?;
        Ok(if start == end {
            start
        } else {
            format!("{start}:{end}")
        })
    }
}

// A shared reference rectangle can start above or to the left of the
// cell containing its template. Offsets are relative to the actual template
// cell. Only anchors carry array formulas; their result cells store values.
struct Anchor {
    position: Position,
    area: Option<calamine::Dimensions>,
    text: String,
}

#[derive(Default)]
pub(super) struct Formulas(std::collections::HashMap<usize, Anchor>);

impl Formulas {
    pub(super) fn resolve(
        &mut self,
        position: Position,
        formula: Option<calamine::XlsxFormulaMetadata>,
        selected: bool,
    ) -> Result<Option<String>> {
        use calamine::XlsxFormulaMetadata::{Normal, Shared, SharedDerived};
        let text = match formula {
            Some(Shared {
                shared_index,
                formula,
                range,
            }) => {
                let text = selected.then(|| formula.clone());
                self.0.insert(
                    shared_index,
                    Anchor {
                        position,
                        area: range,
                        text: formula,
                    },
                );
                text
            }
            Some(SharedDerived { shared_index }) if selected => {
                let anchor = self
                    .0
                    .get(&shared_index)
                    .filter(|a| {
                        !a.text.is_empty()
                            && a.area.as_ref().is_none_or(|area| {
                                area.contains(a.position.0, a.position.1)
                                    && area.contains(position.0, position.1)
                            })
                    })
                    .with_context(|| {
                        format!(
                            "Missing or inconsistent shared formula at row {}, column {}",
                            position.0 + 1,
                            position.1 + 1
                        )
                    })?;
                Some(calamine::expand_shared_formula(
                    &anchor.text,
                    anchor.position,
                    position,
                )?)
            }
            Some(Normal { formula }) if selected => Some(formula),
            _ => None,
        };
        Ok(text.filter(|s| !s.is_empty()))
    }
}

struct Row {
    values: Vec<Value>,
    formulas: Map<String, Value>,
    date_serials: Map<String, Value>,
    bytes: usize,
}

struct Page {
    area: Selection,
    rows: Vec<Row>,
    bytes: usize,
}

impl Page {
    fn new(area: Selection) -> Self {
        let width = (area.last.1 - area.first.1 + 1) as usize;
        let count = (area.last.0 - area.first.0 + 1) as usize;
        // Count nulls and separators even in sparse regions. A request for
        // all one million rows must never allocate a one-million-row matrix.
        let each = width * 5 + 2;
        let count = count.min(MAX_CELLS / width).min(CONTENT_BYTES / each);
        let rows = (0..count)
            .map(|_| Row {
                values: vec![Value::Null; width],
                formulas: Map::new(),
                date_serials: Map::new(),
                bytes: each,
            })
            .collect();
        Self {
            area,
            rows,
            bytes: each * count,
        }
    }

    fn index(&self, (row, column): Position) -> Option<(usize, usize)> {
        if column > self.area.last.1 {
            return None;
        }
        let r = row.checked_sub(self.area.first.0)? as usize;
        let c = column.checked_sub(self.area.first.1)? as usize;
        (r < self.rows.len()).then_some((r, c))
    }

    // Shrink only at the end, even if cells arrive out of order.
    // Never drop a middle row.
    fn store(
        &mut self,
        r: usize,
        c: usize,
        value: Value,
        formula: Option<(String, Value)>,
        serial: Option<f64>,
    ) -> Result<()> {
        let row = &mut self.rows[r];
        let previous = serde_json::to_vec(&row.values[c])?.len().max(4);
        let mut cost = serde_json::to_vec(&value)?.len().saturating_sub(previous);
        if let Some((address, text)) = formula {
            cost += address.len() + serde_json::to_vec(&text)?.len() + 4;
            row.formulas.insert(address, text);
        }
        if let Some(raw) = serial {
            let pos = (self.area.first.0 + r as u32, self.area.first.1 + c as u32);
            let address = excel_address(pos)?;
            let number = json!(raw);
            cost += address.len() + serde_json::to_vec(&number)?.len() + 4;
            row.date_serials.insert(address, number);
        }
        row.values[c] = value;
        row.bytes += cost;
        self.bytes += cost;
        // A single exact address may need several text windows. Never
        // discard this cell or show its first fragment as a complete row.
        if self.area.first == self.area.last {
            return Ok(());
        }
        while self.bytes > CONTENT_BYTES {
            let removed = self.rows.pop().context("Range too large")?;
            self.bytes -= removed.bytes;
        }
        ensure!(!self.rows.is_empty(),
            "The first row exceeds the response limit. Read fewer columns. For a long cell, request just its address and follow next.");
        Ok(())
    }

    fn finish(self, sheet: &str) -> Result<Value> {
        let (start, left) = self.area.first;
        let last = start + self.rows.len() as u32 - 1;
        let end = self.area.last.0;
        let mut cells = Vec::with_capacity(self.rows.len());
        let mut formulas = Map::new();
        let mut date_serials = Map::new();
        for row in self.rows {
            cells.push(Value::Array(row.values));
            formulas.extend(row.formulas);
            date_serials.extend(row.date_serials);
        }
        let mut result = json!({
            "kind": "xlsx", "requested_range": self.area.address(start,end)?,
            "range": self.area.address(start,last)?, "complete": last == end,
            "next_range": if last < end { Some(self.area.address(last+1,end)?) } else { None },
            "sheets": [{"name":sheet, "sparse":false, "startRow":start + 1, "startColumn":left + 1}]
        });
        result["sheets"][0]["rows"] = Value::Array(cells);
        result["sheets"][0]["formulas"] = Value::Object(formulas);
        if !date_serials.is_empty() {
            result["sheets"][0]["date_serials"] = Value::Object(date_serials);
        }
        ensure!(
            serde_json::to_vec(&result)?.len() <= 30_000,
            "Read a smaller range."
        );
        Ok(result)
    }
}

/// Read current values (including cached results) and formulas separately.
/// There is no spreadsheet calculation engine here. Uncached formulas are
/// presented as =expression, as in the full workbook parser.
pub fn read_range(path: &Path, sheet: &str, address: &str) -> Result<Value> {
    read_range_page(path, sheet, address, None, false)
}

/// For a single oversized cell, follow the zero-based character offset
/// from the previous response. Ordinary rectangles still page by row.
pub fn read_range_page(
    path: &Path,
    sheet: &str,
    address: &str,
    cell_start: Option<usize>,
    include_layout: bool,
) -> Result<Value> {
    ensure!(
        !sheet.is_empty() && sheet.len() <= 128,
        "Provide the exact sheet name."
    );
    let mut page = Page::new(Selection::parse(address)?);
    ensure!(
        cell_start.is_none() || page.area.first == page.area.last,
        "cell_start requires a single cell address."
    );
    let mut book: Xlsx<_> = calamine::open_workbook(path)?;
    ensure!(
        book.sheet_names().iter().any(|name| name == sheet),
        "Unknown worksheet. Check the exact name using doc_parse with path only."
    );
    let state = visibility(book.sheets_metadata(), sheet);
    let mut reader = book.worksheet_cells_reader(sheet)?;
    let mut shared = Formulas::default();
    let spaces = super::spaces::InlineSpaces::new(path, sheet);
    while let Some(cell) = reader.next_cell_with_formula_metadata()? {
        let index = page.index(cell.pos);
        let formula = shared.resolve(cell.pos, cell.formula, index.is_some())?;
        if let Some((r, c)) = index {
            // A local date format can turn a numeric ID into a date string.
            // Preserve its exact serial as separate evidence, including
            // negative time results that cannot be displayed as clock times.
            let serial = match &cell.value {
                calamine::DataRef::DateTime(t) if t.as_f64().is_finite() => Some(t.as_f64()),
                _ => None,
            };
            let value = xlsx_value(cell.value, formula.as_deref());
            let value = spaces.restore(cell.pos, value, formula.is_some());
            if !value.is_null() {
                let entry = match formula {
                    Some(text) => Some((excel_address(cell.pos)?, Value::String(text))),
                    None => None,
                };
                page.store(r, c, value, entry, serial)?;
            }
        }
    }

    ensure!(
        cell_start.is_none() || page.bytes > CONTENT_BYTES,
        "cell_start requires an oversized cell. Restart at the original address."
    );
    let mut result = if page.bytes > CONTENT_BYTES {
        cell::render(page, sheet, cell_start.unwrap_or_default())?
    } else {
        page.finish(sheet)?
    };
    result["sheets"][0]["visibility"] = state;
    if include_layout {
        attach_layout(path, sheet, &mut result)?;
    }
    Ok(result)
}

pub(super) fn visibility(sheets: &[calamine::Sheet], name: &str) -> Value {
    use calamine::SheetVisible;
    match sheets.iter().find(|s| s.name == name).map(|s| &s.visible) {
        Some(SheetVisible::Hidden) => json!("hidden"),
        Some(SheetVisible::VeryHidden) => json!("veryHidden"),
        Some(SheetVisible::Visible) => json!("visible"),
        None => Value::Null,
    }
}

/// Also inspect layout information for the returned page only. Keep all
/// stored cell values, including those on hidden rows and covered cells.
pub fn read_range_with_layout(path: &Path, sheet: &str, address: &str) -> Result<Value> {
    read_range_page(path, sheet, address, None, true)
}

fn attach_layout(path: &Path, sheet: &str, result: &mut Value) -> Result<()> {
    let page = Selection::parse(result["range"].as_str().context("Missing range")?)?;
    let metadata = layout::describe(path, sheet, &page).unwrap_or_else(|_| {
        json!({
            "available": false,
            "complete": false,
            "reason": "Could not confirm worksheet layout within the XML limits."
        })
    });
    result["sheets"][0]["layout"] = metadata;
    ensure!(
        serde_json::to_vec(result)?.len() <= 30_000,
        "Read a smaller range for layout details."
    );
    Ok(())
}

/// Describe the value/formula bounds used by the parser, excluding empty
/// styled cells. Addresses in a sparse sheet are not rectangular row data.
pub fn describe(sheet: &Value) -> Result<Value> {
    let rows = sheet["rows"].as_array().context("Missing worksheet data")?;
    let formulas = sheet["formulas"].as_object().map_or(0, Map::len);
    let mut result = json!({"name":sheet["name"], "formula_count":formulas,
        "sparse":sheet["sparse"] == true, "used_range":null});
    if let Some(state) = sheet.get("visibility") {
        result["visibility"] = state.clone();
    }
    if rows.is_empty() {
        return Ok(result);
    }
    let start = |key: &str| -> Result<u32> {
        let value = sheet[key].as_u64().context("Missing worksheet origin")?;
        u32::try_from(value)?
            .checked_sub(1)
            .context("Invalid worksheet origin")
    };
    let first = (start("startRow")?, start("startColumn")?);
    let mut last = first;
    if sheet["sparse"] == true {
        for item in rows {
            let (r, c) = cell_position(item[0].as_str().context("Missing address")?)?;
            last.0 = last.0.max(r - 1);
            last.1 = last.1.max(c - 1);
        }
    } else {
        let cols = rows[0].as_array().context("Missing worksheet row")?.len();
        if cols == 0 {
            return Ok(result);
        }
        last = (first.0 + rows.len() as u32 - 1, first.1 + cols as u32 - 1);
    }
    ensure!(
        last.0 < 1_048_576 && last.1 < 16_384,
        "Invalid worksheet size."
    );
    result["used_range"] = json!(Selection { first, last }.address(first.0, last.0)?);
    let last = (last.0.min(first.0 + 19), last.1.min(first.1 + 15));
    result["first_range"] = json!(Selection { first, last }.address(first.0, last.0)?);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::{write_xlsx, Sheet};
    use crate::ops::{apply_ops, CellValue, OfficeOp};

    #[test]
    fn shared_formulas_use_the_anchor_even_if_only_a_follower_is_selected() -> Result<()> {
        use calamine::{
            Dimensions,
            XlsxFormulaMetadata::{Shared, SharedDerived},
        };
        let mut tab = Formulas::default();
        let expression = r#"IF(F8=0,"A1",LOG10($B8)+G$5+$E$3)"#;
        let template = Shared {
            shared_index: 5,
            range: Some(Dimensions::new((4, 8), (14, 12))),
            formula: expression.to_owned(),
        };
        assert_eq!(tab.resolve((7, 8), Some(template), false)?, None);
        let compute = |tab: &mut Formulas, pos| {
            tab.resolve(pos, Some(SharedDerived { shared_index: 5 }), true)
        };
        assert_eq!(
            compute(&mut tab, (11, 9))?.as_deref(),
            Some(r#"IF(G12=0,"A1",LOG10($B12)+H$5+$E$3)"#)
        );
        assert_eq!(
            compute(&mut tab, (8, 8))?.as_deref(),
            Some(r#"IF(F9=0,"A1",LOG10($B9)+G$5+$E$3)"#)
        );
        assert!(compute(&mut tab, (30, 8)).is_err());
        assert!(compute(&mut Formulas::default(), (11, 9)).is_err());
        Ok(())
    }

    #[test]
    fn rects_are_bounded_even_with_sparse_extremes() -> Result<()> {
        for invalid in [
            "",
            "12",
            "A0",
            "A01",
            "XFE1",
            "A1048577",
            "B3:A9",
            "A3:A2",
            "A1:XFD1",
            "A:C",
            "A1:A1:A1",
            "=B1",
            "Sheet1!A1",
            " A1",
            "A1;$F$2",
            "A1,B2",
        ] {
            assert!(Selection::parse(invalid).is_err(), "{invalid}");
        }
        let page = Page::new(Selection::parse("a1:a1048576")?).finish("One")?;
        assert_eq!(page["range"], "A1:A4000"); // 28,000 bytes reserved for values.
        assert_eq!(page["next_range"], "A4001:A1048576");
        assert_eq!(page["complete"], false);
        assert!(page["sheets"][0]["rows"].as_array().unwrap().len() <= MAX_CELLS);
        let one = Page::new(Selection::parse("xfd1048576")?).finish("Last")?;
        assert_eq!(one["range"], "XFD1048576");
        assert_eq!(one["sheets"][0]["rows"], json!([[null]]));
        assert_eq!(one["complete"], true);
        let sparse = describe(&json!({"name":"Wide","sparse":true,"rows":[
            ["C5",1],["XFD6",false],["C1048576","x"]],"startRow":5,"startColumn":3}))?;
        assert_eq!(sparse["used_range"], "C5:XFD1048576");
        assert_eq!(sparse["first_range"], "C5:R24");
        Ok(())
    }

    #[test]
    fn worksheet_date_serials_follow_the_same_page_and_keep_absolute_addresses() -> Result<()> {
        let mut page = Page::new(Selection::parse("Y100:AB102")?);
        page.store(
            2,
            3,
            json!("a date outside the first page"),
            None,
            Some(41_015.0),
        )?;
        page.store(
            0,
            2,
            json!("-0.5"),
            Some(("AA100".to_string(), json!("Y100-Z100"))),
            Some(-0.5),
        )?;
        page.store(1, 1, json!("x".repeat(CONTENT_BYTES)), None, None)?;
        let result = page.finish("Serial")?;
        assert_eq!(result["next_range"], "Y101:AB102");
        assert_eq!(
            result["sheets"][0]["formulas"],
            json!({"AA100":"Y100-Z100"})
        );
        assert_eq!(result["sheets"][0]["date_serials"], json!({"AA100":-0.5}));
        Ok(())
    }

    #[test]
    fn formula_size_preserves_whole_rows_and_exact_resume_point() -> Result<()> {
        let mut page = Page::new(Selection::parse("B8:E10")?);
        page.store(2, 1, json!("later"), None, None)?;
        let text = "\n🦀".repeat(2000);
        page.store(0, 1, json!(text), None, None)?;
        page.store(1, 2, json!(text), None, None)?;
        page.store(
            1,
            2,
            json!(text),
            Some(("D9".into(), json!("x".repeat(6000)))),
            None,
        )?;
        let result = page.finish("North")?;
        assert!(result.to_string().len() < 30_000);
        assert_eq!(result["range"], "B8:E8");
        assert_eq!(result["next_range"], "B9:E10");
        assert_eq!(
            result["sheets"][0]["rows"],
            json!([[null, text, null, null]])
        );
        assert_eq!(result["sheets"][0]["formulas"], json!({}));
        let mut huge = Page::new(Selection::parse("J8")?);
        huge.store(0, 0, json!("a".repeat(CONTENT_BYTES)), None, None)?;
        let first = cell::render(huge, "North", 0)?;
        assert_eq!(first["range"], "J8");
        assert_eq!(first["sheets"][0]["cell"]["value_chars"], CONTENT_BYTES);
        assert!(first["next_cell_start"].as_u64().is_some_and(|n| n > 0));
        let mut wide = Page::new(Selection::parse("A1:B1")?);
        assert!(wide
            .store(0, 0, json!("a".repeat(CONTENT_BYTES)), None, None)
            .is_err());
        Ok(())
    }

    #[test]
    fn range_reads_preserve_types_literals_and_uncached_formulas() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let original = dir.path().join("empty.xlsx");
        let target = dir.path().join("filled.xlsx");
        write_xlsx(
            &original,
            &[
                Sheet {
                    name: "Unrelated".into(),
                    rows: vec![vec!["other-tab".into()]],
                },
                Sheet {
                    name: "May 五月".into(),
                    rows: vec![],
                },
            ],
        )?;
        let edits = [
            ("A1", CellValue::Text("other-cell".into())),
            ("C6", CellValue::Text("00047".into())),
            (
                "D6",
                CellValue::Number(serde_json::Number::from_f64(2.5).unwrap()),
            ),
            ("E6", CellValue::Boolean(false)),
            ("C7", CellValue::Text("=D6*2".into())),
            ("D7", CellValue::Formula("D6*2".into())),
            ("XFD1048576", CellValue::Text("last-cell".into())),
        ]
        .into_iter()
        .map(|(address, value)| OfficeOp::XlsxSetCell {
            address: address.into(),
            sheet: "May 五月".into(),
            value,
        })
        .collect::<Vec<_>>();
        apply_ops(&original, &target, &edits)?;
        let before = std::fs::read(&target)?;
        let result = read_range(&target, "May 五月", "b6:e7")?;
        let tab = &result["sheets"][0];
        assert_eq!(
            tab["rows"],
            json!([[null, "00047", 2.5, false], [null, "=D6*2", "=D6*2", null]])
        );
        assert_eq!(tab["formulas"], json!({"D7":"D6*2"}));
        assert_eq!(tab["startRow"], 6);
        assert_eq!(tab["startColumn"], 2);
        assert!(result["next_range"].is_null());
        assert_eq!(result["complete"], true);
        for secret in ["other-cell", "other-tab", "Unrelated", "last-cell"] {
            assert!(!result.to_string().contains(secret));
        }
        let last = read_range(&target, "May 五月", "XFD1048576")?;
        assert_eq!(last["sheets"][0]["rows"], json!([["last-cell"]]));
        assert!(read_range(&target, "missing", "A1").is_err());
        assert_eq!(std::fs::read(&target)?, before);
        Ok(())
    }
}
