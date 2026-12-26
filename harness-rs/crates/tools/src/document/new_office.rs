//! Publish a new native Office file only after reopening the generated package.
//! Never import the candidate, read existing documents, or replace an existing
//! destination. Draft/edit flows keep their own review and approval process.
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::path::Path;
use worldbase_docs::{
    edit::{self, DocBlock, Sheet, Slide},
    ops::{cell_position, CellValue},
};

pub(crate) enum NewOffice<'a> {
    Word(&'a [DocBlock]),
    Excel(&'a [Sheet<CellValue>]),
    PowerPoint(&'a [Slide]),
}

pub fn check_extension(path: &Path, kind: &str) -> Result<()> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(kind, "xlsx" | "pptx" | "docx")
        || matches!(
            ext.as_str(),
            "xlsx" | "pptx" | "docx" | "doc" | "xls" | "ppt" | "pdf"
        )
    {
        ensure!(kind == ext && matches!(kind, "docx" | "xlsx" | "pptx"),
            "Use a matching Office format and extension (.docx, .xlsx or .pptx). Plain text cannot create this file.");
    }
    Ok(())
}

impl NewOffice<'_> {
    pub(crate) fn save(&self, path: &Path) -> Result<()> {
        let kind = match self {
            Self::Word(_) => "docx",
            Self::Excel(_) => "xlsx",
            Self::PowerPoint(_) => "pptx",
        };
        check_extension(path, kind)?;
        let parent = path
            .parent()
            .context("Missing Office destination directory")?;
        let candidate = tempfile::Builder::new()
            .prefix(".worldbase-")
            .suffix(&format!(".{kind}"))
            .tempfile_in(parent)?
            .into_temp_path();
        match self {
            Self::Word(blocks) => edit::write_docx(&candidate, blocks)?,
            Self::Excel(sheets) => edit::write_typed_xlsx(&candidate, sheets)?,
            Self::PowerPoint(slides) => edit::write_pptx(&candidate, slides)?,
        }
        edit::check_generated_xml(&candidate)?;
        let parsed = worldbase_docs::parse_file(&candidate)
            .context("Cannot reopen generated Office document")?;
        ensure!(
            parsed["kind"] == kind,
            "Unexpected document type after save"
        );
        match self {
            Self::Word(blocks) => {
                let expected = blocks
                    .iter()
                    .map(|b| match b {
                        DocBlock::Heading(s, _)
                        | DocBlock::Bold(s)
                        | DocBlock::Bullet(s)
                        | DocBlock::Paragraph(s) => s.as_str(),
                    })
                    .filter(|s| !s.trim().is_empty());
                ensure!(
                    same_text(&parsed["paragraphs"], expected),
                    "Word paragraphs changed on readback"
                );
            }
            Self::PowerPoint(slides) => {
                let items = parsed["items"]
                    .as_array()
                    .context("Missing PowerPoint slides")?;
                ensure!(
                    slides.len() == items.len(),
                    "PowerPoint slide count changed on readback"
                );
                for (slide, item) in slides.iter().zip(items) {
                    let expected = std::iter::once(&slide.title)
                        .chain(&slide.content)
                        .flat_map(|s| s.lines())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    ensure!(
                        same_text(&item["paragraphs"], expected),
                        "PowerPoint text changed on readback"
                    );
                }
            }
            Self::Excel(sheets) => {
                let items = parsed["sheets"]
                    .as_array()
                    .context("Missing Excel worksheets")?;
                ensure!(
                    items.len() == sheets.len(),
                    "Excel sheet count changed on readback"
                );
                for (sheet, item) in sheets.iter().zip(items) {
                    verify_sheet(sheet, item)?;
                }
            }
        }
        candidate.persist_noclobber(path).context(
            "Could not publish the verified Office document without replacing another file",
        )?;
        Ok(())
    }
}

fn same_text<'a>(parsed: &'a Value, expected: impl Iterator<Item = &'a str>) -> bool {
    parsed
        .as_array()
        .is_some_and(|rows| rows.iter().map(Value::as_str).eq(expected.map(Some)))
}

fn verify_sheet(sheet: &Sheet<CellValue>, item: &Value) -> Result<()> {
    ensure!(
        item["name"] == sheet.name,
        "Excel sheet name or order changed on readback"
    );
    ensure!(
        item["formulas"].as_object().is_some_and(|f| f.is_empty()),
        "Unexpected formula in literal data"
    );
    // Count every nonempty source cell and consume its exact coordinate.
    // A sparse sheet may have leading blanks or completely empty rows.
    let expected = sheet
        .rows
        .iter()
        .flatten()
        .filter(|cell| {
            !matches!(cell, CellValue::Empty) && !matches!(cell, CellValue::Text(s) if s.is_empty())
        })
        .count();
    let mut seen = 0;
    let mut check = |r: usize, c: usize, value: &Value| -> Result<()> {
        if value.is_null() || value == "" {
            return Ok(());
        }
        let original = sheet.rows.get(r).and_then(|row| row.get(c));
        let matches = match original {
            Some(CellValue::Text(text)) => value.as_str() == Some(text.as_str()),
            Some(CellValue::Boolean(b)) => value.as_bool() == Some(*b),
            Some(CellValue::Number(n)) if n.is_f64() => value.as_f64() == n.as_f64(),
            Some(CellValue::Number(n)) => value.as_number() == Some(n),
            _ => false,
        };
        ensure!(
            matches,
            "Excel cell changed at row {}, column {}. Use strings for long identifiers.",
            r + 1,
            c + 1
        );
        seen += 1;
        Ok(())
    };
    let rows = item["rows"].as_array().context("Missing worksheet rows")?;
    if item["sparse"] == true {
        for pair in rows {
            let (r, c) = cell_position(pair[0].as_str().context("Missing cell address")?)?;
            check((r - 1) as usize, (c - 1) as usize, &pair[1])?;
        }
    } else {
        let offset = |field: &str| {
            item[field]
                .as_u64()
                .and_then(|p| p.checked_sub(1))
                .map(|p| p as usize)
                .context("Missing worksheet origin")
        };
        let (top, left) = (offset("startRow")?, offset("startColumn")?);
        for (r, row) in rows.iter().enumerate() {
            for (c, cell) in row
                .as_array()
                .context("Invalid Excel row")?
                .iter()
                .enumerate()
            {
                check(top + r, left + c, cell)?;
            }
        }
    }
    ensure!(seen == expected, "Excel cell count changed on readback");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn invalid_xml_and_conflicting_destinations_never_publish_or_leave_a_partial_file() {
        let temp = tempfile::tempdir().unwrap();
        let bad = temp.path().join("broken.docx");
        let broken = [DocBlock::Paragraph("invalid \u{7} text".into())];
        assert!(NewOffice::Word(&broken).save(&bad).is_err());
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        std::fs::write(&bad, b"concurrent change").unwrap();
        let good = [DocBlock::Paragraph("replacement".into())];
        assert!(NewOffice::Word(&good).save(&bad).is_err());
        assert_eq!(std::fs::read(&bad).unwrap(), b"concurrent change");
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn format_mismatch_never_turns_an_office_extension_into_plain_text() {
        for (name, kind) in [
            ("a.xls", "xlsx"),
            ("x.pdf", "text"),
            ("a.XLSX", "docx"),
            ("a.pptx", "text"),
            ("invoice.txt", "docx"),
        ] {
            assert!(check_extension(Path::new(name), kind).is_err());
        }
        assert!(check_extension(Path::new("a.XLSX"), "xlsx").is_ok());
        assert!(check_extension(Path::new("plain.md"), "markdown").is_ok());
    }

    #[test]
    fn readback_checks_types_offsets_sparse_positions_and_literal_strings() {
        let sheet = Sheet {
            name: "Test".into(),
            rows: vec![
                vec![],
                vec![
                    CellValue::Empty,
                    CellValue::Text("001".into()),
                    CellValue::Number(3.into()),
                ],
                vec![
                    CellValue::Empty,
                    CellValue::Boolean(true),
                    CellValue::Text("=1+2".into()),
                ],
            ],
        };
        let temp = tempfile::tempdir().unwrap();
        NewOffice::Excel(std::slice::from_ref(&sheet))
            .save(&temp.path().join("book.xlsx"))
            .unwrap();
        let mut sparse = json!({"name":"Test","sparse":true,"formulas":{},"rows":[
            ["B2","001"],["C2",3],["B3",true],["C3","=1+2"]
        ]});
        verify_sheet(&sheet, &sparse).unwrap();
        sparse["rows"][1][1] = json!("3");
        assert!(verify_sheet(&sheet, &sparse).is_err());
        sparse["rows"][1][1] = json!(3);
        sparse["formulas"]["C3"] = json!("1+2");
        assert!(verify_sheet(&sheet, &sparse).is_err());
    }
}
