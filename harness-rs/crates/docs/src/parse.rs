//! 文档解析实现。

use anyhow::{Context, Result};
use calamine::Reader;
use serde_json::{json, Value};
use std::io::Read;

pub(crate) mod paragraph;
mod spaces;
pub mod worksheet;
mod worksheet_xml;

pub fn xlsx(path: &std::path::Path) -> Result<Value> {
    let mut workbook = calamine::open_workbook_auto(path)
        .with_context(|| format!("open xlsx {}", path.display()))?;
    let mut sheets = Vec::new();
    for name in workbook.sheet_names() {
        if let calamine::Sheets::Xlsx(book) = &mut workbook {
            let mut cells = std::collections::BTreeMap::new();
            let mut formulas = serde_json::Map::new();
            let visibility = worksheet::visibility(book.sheets_metadata(), &name);
            let mut reader = match book.worksheet_cells_reader(&name) {
                Ok(reader) => reader,
                Err(calamine::XlsxError::NotAWorksheet(_)) => continue,
                Err(error) => return Err(error.into()),
            };
            // Read both fields in the same pass. A shared formula can use
            // mixed references (fixed row, moving column or vice versa).
            let mut shared = worksheet::Formulas::default();
            let spaces = spaces::InlineSpaces::new(path, &name);
            while let Some(cell) = reader.next_cell_with_formula_metadata()? {
                let formula = shared.resolve(cell.pos, cell.formula, true)?;
                let value = xlsx_value(cell.value, formula.as_deref());
                let value = spaces.restore(cell.pos, value, formula.is_some());
                if !value.is_null() {
                    cells.insert(cell.pos, value);
                }
                if let Some(expression) = formula {
                    formulas.insert(excel_address(cell.pos)?, Value::String(expression));
                }
            }

            let first_row = cells.keys().next().map_or(0, |pos| pos.0);
            let first_col = cells.keys().map(|pos| pos.1).min().unwrap_or(0);
            let height = cells
                .keys()
                .last()
                .map_or(0, |pos| (pos.0 - first_row) as usize + 1);
            let width = cells
                .keys()
                .map(|pos| (pos.1 - first_col) as usize + 1)
                .max()
                .unwrap_or(0);
            // A1 and XFD1048576 are both legal. Never allocate the full 17B
            // cell rectangle for sparse data; retain explicit A1 coordinates.
            let sparse =
                height.saturating_mul(width) > cells.len().saturating_mul(16).max(1_000_000);
            let rows = if sparse {
                let mut rows = Vec::new();
                for (pos, value) in cells {
                    rows.push(json!([excel_address(pos)?, value]));
                }
                rows
            } else {
                let mut rows = vec![vec![Value::Null; width]; height];
                for ((r, c), value) in cells {
                    rows[(r - first_row) as usize][(c - first_col) as usize] = value;
                }
                rows.into_iter().map(Value::Array).collect()
            };
            let mut sheet = json!({ "name": name, "startRow": first_row+1, "startColumn": first_col+1, "sparse": sparse });
            sheet["visibility"] = visibility;
            sheet["rows"] = Value::Array(rows);
            sheet["formulas"] = Value::Object(formulas);
            sheets.push(sheet);
        } else if let Ok(range) = workbook.worksheet_range(&name) {
            let (r, c) = range.start().unwrap_or_default();
            let rows: Vec<Value> = range
                .rows()
                .map(|row| Value::Array(row.iter().map(excel_json).collect()))
                .collect();
            sheets.push(json!({ "name": name, "rows": rows, "startRow": r+1, "startColumn": c+1 }));
        }
    }
    Ok(json!({ "kind": "xlsx", "sheets": sheets, "text": sheets_text(&sheets) }))
}

// Keep cached formula values, including the empty string. A formula
// without a cached value must still be visible to document tools.
fn xlsx_value(value: calamine::DataRef<'_>, formula: Option<&str>) -> Value {
    if value == calamine::DataRef::Empty {
        return formula.map_or(Value::Null, |text| Value::String(format!("={text}")));
    }
    excel_json(&value.into())
}

fn excel_json(cell: &calamine::Data) -> Value {
    match cell {
        calamine::Data::Empty => Value::Null,
        calamine::Data::Float(f) if f.fract() == 0.0 && f.abs() <= (1u64 << 53) as f64 => {
            json!(*f as i64)
        }
        calamine::Data::Float(f) => json!(f),
        calamine::Data::Int(i) => json!(i),
        calamine::Data::Bool(b) => json!(b),
        // An elapsed duration may be negative or longer than a day.
        // Do not interpret it as a date or wrap it modulo 24 hours.
        calamine::Data::DateTime(date)
            if date.is_duration() && date.as_f64().abs() < 2_958_466.0 =>
        {
            let ms = (date.as_f64() * 86_400_000.0).round() as i64;
            let t = ms.unsigned_abs();
            let mut text = format!(
                "{}{:02}:{:02}:{:02}",
                if ms < 0 { "-" } else { "" },
                t / 3_600_000,
                (t / 60_000) % 60,
                (t / 1_000) % 60
            );
            let fraction = t % 1_000;
            if fraction != 0 {
                text.push_str(&format!(".{fraction:03}"));
            }
            json!(text)
        }
        calamine::Data::DateTime(date)
            if date.is_datetime() && (0.0..2_958_466.0).contains(&date.as_f64()) =>
        {
            match date.as_datetime() {
                Some(dt) if date.as_f64() < 1.0 => json!(dt.time().to_string()),
                Some(dt) if date.as_f64().fract() == 0.0 => json!(dt.date().to_string()),
                Some(dt) => json!(dt.to_string()),
                None => json!(date.to_string()),
            }
        }
        calamine::Data::String(s) => json!(s),
        other => json!(other.to_string()),
    }
}

fn excel_address((row, col): (u32, u32)) -> Result<String> {
    Ok(format!(
        "{}{}",
        crate::edit::column_name(col as usize)?,
        row + 1
    ))
}

#[cfg(test)]
#[test]
fn xlsx_worksheet_elapsed_duration_does_not_wrap_at_midnight() {
    use calamine::{Data, ExcelDateTime, ExcelDateTimeType};
    let elapsed = |days| {
        excel_json(&Data::DateTime(ExcelDateTime::new(
            days,
            ExcelDateTimeType::TimeDelta,
            false,
        )))
    };
    assert_eq!(elapsed(1.25), "30:00:00");
    assert_eq!(elapsed(-0.5), "-12:00:00");
    assert_eq!(elapsed(3661.045 / 86_400.0), "01:01:01.045");
    assert_eq!(elapsed(0.0), "00:00:00");
}

#[cfg(test)]
#[test]
fn xlsx_dates_use_the_workbook_epoch_and_preserve_times() {
    use calamine::{Data, ExcelDateTime, ExcelDateTimeType};
    let read = |value, mac_epoch| {
        excel_json(&Data::DateTime(ExcelDateTime::new(
            value,
            ExcelDateTimeType::DateTime,
            mac_epoch,
        )))
    };
    assert_eq!(read(46357.0, false), "2026-12-01");
    assert_eq!(read(44895.5, true), "2026-12-01 12:00:00");
    assert_eq!(read(0.25, false), "06:00:00");
}

fn sheets_text(sheets: &[Value]) -> String {
    let mut out = String::new();
    for sheet in sheets {
        out.push_str(&format!("## {}\n", sheet["name"].as_str().unwrap_or("")));
        if let Some(rows) = sheet["rows"].as_array() {
            for row in rows {
                if let Some(cells) = row.as_array() {
                    let line: Vec<String> = cells
                        .iter()
                        .map(|cell| match cell {
                            Value::String(value) => value.clone(),
                            Value::Null => String::new(),
                            value => value.to_string(),
                        })
                        .collect();
                    out.push_str(&line.join("\t"));
                    out.push('\n');
                }
            }
        }
    }
    out
}

pub fn pdf(path: &std::path::Path) -> Result<Value> {
    let doc =
        lopdf::Document::load(path).with_context(|| format!("load pdf {}", path.display()))?;
    let page_count = doc.get_pages().len();
    let mut page_items = Vec::with_capacity(page_count);
    let mut text = String::new();
    // Keep `pages` as the historical numeric count.  The richer per-page
    // payload lives in `items`, matching the existing PPTX parser contract
    // (`slides` count + `items` array) without breaking old callers.
    for page_number in doc.get_pages().keys() {
        let page_number = *page_number;
        let page_text = doc
            .extract_text(&[page_number])
            .unwrap_or_default()
            .trim()
            .to_string();
        text.push_str(&page_text);
        text.push('\n');
        page_items.push(json!({
            "number": page_number,
            "text": page_text,
        }));
    }
    Ok(json!({
        "kind": "pdf",
        "text": text.trim(),
        "pages": page_count,
        "items": page_items,
    }))
}

pub fn docx(path: &std::path::Path) -> Result<Value> {
    let file =
        std::fs::File::open(path).with_context(|| format!("open docx {}", path.display()))?;
    let mut archive = zip::ZipArchive::new(file)?;
    let document_xml = read_zip_entry(&mut archive, "word/document.xml")
        .context("docx missing word/document.xml")?;
    anyhow::ensure!(!document_xml.is_empty(), "docx missing word/document.xml");

    let paragraph_details = extract_docx_paragraph_details(&document_xml);
    let paragraphs: Vec<String> = paragraph_details
        .iter()
        .map(|paragraph| paragraph.text.clone())
        .collect();
    let paragraph_metadata: Vec<Value> = paragraph_details
        .iter()
        .map(|paragraph| {
            json!({
                "docxPart": "word/document.xml",
                "docxParagraphIndex": paragraph.source_index,
                // Keep the raw parser contract aligned with Electron's
                // Word parser, which always exposes a string (empty when a
                // paragraph has no explicit style) rather than JSON null.
                "paragraphStyle": paragraph.style.as_deref().unwrap_or_default(),
                "type": paragraph.node_type,
                "level": paragraph.level,
            })
        })
        .collect();
    let images = {
        let rels_xml =
            read_zip_entry(&mut archive, "word/_rels/document.xml.rels").unwrap_or_default();
        extract_office_images(&document_xml, &rels_xml, "word/media/")
    };
    let mut text = paragraphs.join("\n");
    for image in &images {
        text.push_str(&format!(
            "\n[图片 {}]",
            image["name"].as_str().unwrap_or("")
        ));
    }
    Ok(json!({
        "kind": "docx",
        "text": text,
        "paragraphs": paragraphs,
        "paragraphMetadata": paragraph_metadata,
        "images": images,
        "imageCount": images.len(),
    }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DocxParagraph {
    text: String,
    /// Zero-based index in `word/document.xml`, including empty paragraphs.
    /// This is useful for source-aware editing and matches the Electron node
    /// parser's `docxParagraphIndex` metadata.
    source_index: usize,
    style: Option<String>,
    node_type: &'static str,
    level: u8,
}

/// Extract paragraph text from OOXML while retaining source metadata.
///
/// A plain `str::split("<w:p")` is tempting here, but it also matches
/// `<w:pPr>` and mixes the remainder of the document into the first
/// paragraph.  This scanner recognizes only real `w:p` elements and finds
/// each matching closing tag before extracting its text runs.
fn extract_docx_paragraph_details(xml: &str) -> Vec<DocxParagraph> {
    let mut paragraphs = Vec::new();
    let spans = scan_ooxml_elements(xml, "<w:p", "</w:p>");
    for (source_index, &(start, end)) in spans.iter().enumerate() {
        // A text box can contain paragraphs nested inside a drawing run.
        // Count its parent for stable indices, but never duplicate the box text.
        if spans
            .get(source_index + 1)
            .is_some_and(|(next, _)| *next < end)
        {
            continue;
        }
        let paragraph_xml = &xml[start..end];
        let text = paragraph_text(paragraph_xml, "w");
        let style = find_xml_tag_fragment(paragraph_xml, "w:pStyle")
            .and_then(|tag| extract_xml_attribute(tag, &["w:val", "val"]));
        let level = style.as_deref().and_then(docx_heading_level).unwrap_or(0);
        let is_list = contains_xml_tag(paragraph_xml, "w:numPr");
        let node_type = if level > 0 {
            "heading"
        } else if is_list {
            "list_item"
        } else {
            "paragraph"
        };

        // Match the Electron parser: empty paragraphs are not exposed as
        // selectable nodes, but still advance the source paragraph index.
        if !text.trim().is_empty() {
            paragraphs.push(DocxParagraph {
                text,
                source_index,
                style,
                node_type,
                level,
            });
        }
    }

    paragraphs
}

/// Extract non-empty OOXML paragraph text.  Kept public for callers that only
/// need the backward-compatible string representation.
pub fn extract_docx_paragraphs(xml: &str) -> Vec<String> {
    extract_docx_paragraph_details(xml)
        .into_iter()
        .map(|paragraph| paragraph.text)
        .collect()
}

fn find_xml_tag_end(xml: &str, start: usize) -> Option<usize> {
    let bytes = xml.as_bytes();
    let mut quote = None;
    for (offset, byte) in bytes.iter().enumerate().skip(start + 1) {
        match quote {
            Some(delimiter) if *byte == delimiter => quote = None,
            Some(_) => {}
            None if *byte == b'\'' || *byte == b'"' => quote = Some(*byte),
            None if *byte == b'>' => return Some(offset),
            None => {}
        }
    }
    None
}

pub(crate) fn find_xml_tag_fragment<'a>(xml: &'a str, tag_name: &str) -> Option<&'a str> {
    let mut cursor = 0;
    while let Some(relative_start) = xml[cursor..].find(&format!("<{tag_name}")) {
        let start = cursor + relative_start;
        let after_name = xml.as_bytes().get(start + tag_name.len() + 1).copied();
        if !matches!(
            after_name,
            Some(b'>') | Some(b'/') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')
        ) {
            cursor = start + tag_name.len() + 1;
            continue;
        }
        let end = find_xml_tag_end(xml, start)?;
        return Some(&xml[start..=end]);
    }
    None
}

fn contains_xml_tag(xml: &str, tag_name: &str) -> bool {
    find_xml_tag_fragment(xml, tag_name).is_some()
}

pub(crate) fn extract_xml_attribute(tag: &str, names: &[&str]) -> Option<String> {
    for name in names {
        let mut cursor = 0;
        while let Some(relative_start) = tag[cursor..].find(name) {
            let start = cursor + relative_start;
            let has_boundary = start == 0
                || tag[..start]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_whitespace);
            if !has_boundary {
                cursor = start + name.len();
                continue;
            }
            let after_name = &tag[start + name.len()..];
            let after_name = after_name.trim_start_matches(char::is_whitespace);
            let Some(after_equals) = after_name.strip_prefix('=') else {
                cursor = start + name.len();
                continue;
            };
            let after_equals = after_equals.trim_start_matches(char::is_whitespace);
            let Some(delimiter) = after_equals.chars().next() else {
                return None;
            };
            if delimiter != '\'' && delimiter != '"' {
                return None;
            }
            let value = &after_equals[delimiter.len_utf8()..];
            let end = value.find(delimiter)?;
            return Some(decode_xml_text(&value[..end]));
        }
    }
    None
}

pub(crate) fn paragraph_text(xml: &str, ns: &str) -> String {
    let mut text = String::new();
    for (start, end) in paragraph::spans(xml, ns) {
        text.push_str(&text_element_value(&xml[start..end]));
    }
    text
}

pub(crate) fn text_element_value(element: &str) -> String {
    if let Some(ch) = paragraph::separator(element) {
        return ch.to_string();
    }
    if element.ends_with("/>") {
        return String::new();
    }
    let (Some(start), Some(end)) = (find_xml_tag_end(element, 0), element.rfind("</")) else {
        return String::new();
    };
    decode_xml_text(&element[start + 1..end])
}

fn docx_heading_level(style: &str) -> Option<u8> {
    let lower = style.to_ascii_lowercase();
    // Match Electron's `/heading\s*([1-6])/i` behavior rather than requiring
    // the style value to start with "Heading".  Word templates often prefix
    // built-in styles (for example, "My Heading 2").
    let mut cursor = 0;
    while let Some(relative_start) = lower[cursor..].find("heading") {
        let start = cursor + relative_start;
        let suffix = lower[start + "heading".len()..].trim_start();
        if let Some(level) = suffix.chars().next().and_then(|value| value.to_digit(10)) {
            let level = level as u8;
            if (1..=6).contains(&level) {
                return Some(level);
            }
        }
        cursor = start + "heading".len();
    }
    None
}

pub fn pptx(path: &std::path::Path) -> Result<Value> {
    let file =
        std::fs::File::open(path).with_context(|| format!("open pptx {}", path.display()))?;
    let mut archive = zip::ZipArchive::new(file)?;
    let presentation = read_zip_entry(&mut archive, "ppt/presentation.xml").unwrap_or_default();
    let rels = read_zip_entry(&mut archive, "ppt/_rels/presentation.xml.rels").unwrap_or_default();
    let slide_names = ordered_slide_parts(&presentation, &rels, archive.file_names());

    let mut slides = Vec::new();
    let mut text = String::new();
    let mut image_count = 0usize;
    for (index, name) in slide_names.iter().enumerate() {
        let xml = read_zip_entry(&mut archive, name)
            .with_context(|| format!("read slide part {name}"))?;
        let rels_name = slide_rels_name(name);
        let rels_xml = read_zip_entry(&mut archive, &rels_name).unwrap_or_default();
        // Keep the display summary trimmed. An edit needs the exact
        // source text, including significant edge spaces.
        let items = slide_items(&xml, false);
        let paragraphs: Vec<&str> = items.iter().map(|(_, text)| text.trim()).collect();
        let paragraph_items = items
            .iter()
            .map(|(paragraph_index, item_text)| {
                json!({ "paragraphIndex": paragraph_index, "text": item_text })
            })
            .collect::<Vec<_>>();
        let images = extract_office_images(&xml, &rels_xml, "ppt/media/");
        image_count += images.len();
        let slide = index + 1;
        text.push_str(&format!("## 幻灯片 {slide}\n"));
        for paragraph in &paragraphs {
            text.push_str(paragraph);
            text.push('\n');
        }
        for image in &images {
            text.push_str(&format!(
                "[图片 {}]\n",
                image["name"].as_str().unwrap_or("")
            ));
        }
        slides.push(json!({
            "number": slide,
            "paragraphs": paragraphs,
            "paragraphItems": paragraph_items,
            "images": images,
        }));
    }
    anyhow::ensure!(
        !slides.is_empty() || paragraph::empty_presentation(&presentation, &rels),
        "pptx contains no slides"
    );
    Ok(json!({
        "kind": "pptx",
        "text": text.trim(),
        "slides": slides.len(),
        "items": slides,
        "imageCount": image_count,
    }))
}

/// `ppt/slides/slide3.xml` → `ppt/slides/_rels/slide3.xml.rels`
fn slide_rels_name(slide_name: &str) -> String {
    match slide_name.rsplit_once('/') {
        Some((directory, file)) => format!("{directory}/_rels/{file}.rels"),
        None => format!("_rels/{slide_name}.rels"),
    }
}

/// Shared media/image extraction: resolve `r:embed`/`r:link` relationship ids
/// through a `.rels` document into zip part paths.  `media_prefix` is only
/// used to normalize `../media/x.png` style relative targets.
pub(crate) fn extract_office_images(xml: &str, rels_xml: &str, media_prefix: &str) -> Vec<Value> {
    let mut target_by_rid = std::collections::HashMap::new();
    let mut cursor = 0;
    while let Some(relative_start) = rels_xml[cursor..].find("<Relationship ") {
        let start = cursor + relative_start;
        let Some(end) = rels_xml[start..].find("/>") else {
            break;
        };
        let element = &rels_xml[start..start + end];
        if let (Some(id), Some(target)) = (
            extract_xml_attribute(element, &["Id", "id"]),
            extract_xml_attribute(element, &["Target", "target"]),
        ) {
            target_by_rid.insert(id, target);
        }
        cursor = start + end + 1;
    }

    let mut images = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for rid in collect_rid_references(xml, &["r:embed", "r:link"]) {
        if let Some(target) = target_by_rid.get(&rid) {
            let zip_path = normalize_media_target(target, media_prefix);
            if seen.insert(zip_path.clone()) {
                images.push(json!({
                    "name": zip_path.rsplit('/').next().unwrap_or(&zip_path),
                    "zipPath": zip_path,
                }));
            }
        }
    }
    images
}

/// Attribute-style relationship references (`r:embed="rId2"`) in document order.
fn collect_rid_references(xml: &str, rid_names: &[&str]) -> Vec<String> {
    let mut rids = Vec::new();
    for name in rid_names {
        let mut cursor = 0;
        while let Some(relative_start) = xml[cursor..].find(name) {
            let start = cursor + relative_start;
            let rest = &xml[start + name.len()..];
            let Some(rest) = rest.strip_prefix("=\"").or_else(|| rest.strip_prefix("='")) else {
                cursor = start + name.len();
                continue;
            };
            let Some(length) = rest.find(['"', '\'']) else {
                break;
            };
            rids.push(rest[..length].to_string());
            cursor = start + name.len() + 2 + length;
        }
    }
    rids
}

fn normalize_media_target(target: &str, media_prefix: &str) -> String {
    let trimmed = target.trim();
    if let Some(rest) = trimmed.strip_prefix("../") {
        return format!("{media_prefix}{rest}");
    }
    if let Some(rest) = trimmed.strip_prefix("/ppt/") {
        return format!("ppt/{rest}");
    }
    if let Some(rest) = trimmed.strip_prefix("/word/") {
        return format!("word/{rest}");
    }
    if trimmed.starts_with("media/") {
        return format!("{media_prefix}{}", trimmed.trim_start_matches("media/"));
    }
    trimmed.to_string()
}

fn read_zip_entry(archive: &mut zip::ZipArchive<std::fs::File>, name: &str) -> Option<String> {
    let mut entry = archive.by_name(name).ok()?;
    let mut value = String::new();
    entry.read_to_string(&mut value).ok()?;
    Some(value)
}

/// Both parsing and editing follow the file's presentation order. Looking at
/// slideN.xml alone targets a different page after a user reorders slides.
pub(crate) fn ordered_slide_parts<'a>(
    presentation: &str,
    rels: &str,
    names: impl Iterator<Item = &'a str>,
) -> Vec<String> {
    if let (Ok(doc), Ok(links)) = (
        roxmltree::Document::parse(presentation),
        roxmltree::Document::parse(rels),
    ) {
        let mut targets = std::collections::HashMap::new();
        for rel in links
            .root_element()
            .children()
            .filter(|n| n.has_tag_name("Relationship"))
        {
            if rel.attribute("TargetMode") == Some("External") {
                continue;
            }
            let (Some(id), Some(target)) = (rel.attribute("Id"), rel.attribute("Target")) else {
                continue;
            };
            let mut path = if target.starts_with('/') {
                vec![]
            } else {
                vec!["ppt"]
            };
            for segment in target.split('/') {
                match segment {
                    "." | "" => {}
                    ".." => {
                        path.pop();
                    }
                    segment => path.push(segment),
                }
            }
            targets.insert(id, path.join("/"));
        }
        if let Some(list) = doc
            .root_element()
            .children()
            .find(|n| n.has_tag_name("sldIdLst"))
        {
            let ordered: Vec<String> = list
                .children()
                .filter(|n| n.has_tag_name("sldId"))
                .filter_map(|n| {
                    n.attributes()
                        .find(|a| a.name() == "id" && a.namespace().is_some())
                })
                .filter_map(|rid| targets.get(rid.value()).cloned())
                .collect();
            if !ordered.is_empty() {
                return ordered;
            }
        }
    }
    // Nonstandard generators sometimes omit presentation relationships.
    let mut fallback: Vec<_> = names
        .filter_map(|name| {
            let number = name
                .strip_prefix("ppt/slides/slide")?
                .strip_suffix(".xml")?
                .parse::<u32>()
                .ok()?;
            Some((number, name.to_owned()))
        })
        .collect();
    fallback.sort_by_key(|(number, _)| *number);
    fallback.into_iter().map(|(_, name)| name).collect()
}

/// Byte spans (start, end-exclusive) of every `<prefix>…</close>` element in
/// document order, including self-closing ones.  `open_prefix` (e.g. `<w:p`)
/// must be followed by a name-boundary character so `<w:pPr` is not matched.
pub(crate) fn scan_ooxml_elements(
    xml: &str,
    open_prefix: &str,
    close_tag: &str,
) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut pending = Vec::new();
    let mut cursor = 0;
    while let Some(relative) = xml[cursor..].find('<') {
        let start = cursor + relative;
        let rest = &xml[start..];
        // Skip markup-like text in comments and CDATA, including fake end tags.
        if rest.starts_with("<!--") || rest.starts_with("<![CDATA[") {
            let terminator = if rest.starts_with("<!--") {
                "-->"
            } else {
                "]]>"
            };
            let Some(offset) = rest.find(terminator) else {
                break;
            };
            cursor = start + offset + terminator.len();
            continue;
        }
        let Some(end) = find_xml_tag_end(xml, start) else {
            break;
        };
        cursor = end + 1;
        if rest.starts_with(close_tag) {
            if let Some(index) = pending.pop() {
                let span: &mut (usize, usize) = &mut spans[index];
                span.1 = cursor;
            }
        } else if rest.starts_with(open_prefix)
            && matches!(
                rest.as_bytes().get(open_prefix.len()),
                Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
            )
        {
            if xml[start..cursor].ends_with("/>") {
                spans.push((start, cursor));
            } else {
                pending.push(spans.len());
                spans.push((start, 0));
            }
        }
    }
    spans.retain(|(_, end)| *end != 0);
    spans
}

/// (document-order `<a:p>` index, trimmed text) pairs.  Empty and self-closing
/// paragraphs consume an index but are not emitted, so the indices stay stable
/// for source-aware (surgical) editing.
pub fn extract_pptx_paragraph_items(xml: &str) -> Vec<(usize, String)> {
    slide_items(xml, true)
}

fn slide_items(xml: &str, trim: bool) -> Vec<(usize, String)> {
    let mut items = Vec::new();
    for (index, (start, end)) in scan_ooxml_elements(xml, "<a:p", "</a:p>")
        .into_iter()
        .enumerate()
    {
        let text = paragraph_text(&xml[start..end], "a");
        if !text.trim().is_empty() {
            items.push((index, if trim { text.trim().to_owned() } else { text }));
        }
    }
    items
}

pub fn extract_pptx_paragraphs(xml: &str) -> Vec<String> {
    extract_pptx_paragraph_items(xml)
        .into_iter()
        .map(|(_, text)| text)
        .collect()
}

fn decode_xml_text(value: &str) -> String {
    // OOXML text commonly contains the five XML named entities, but exported
    // files also use decimal/hex numeric entities.  Decode one entity at a
    // time so `&amp;lt;` becomes the literal `&lt;`, just like an XML parser,
    // rather than being decoded twice by chained string replacements.
    let mut decoded = String::with_capacity(value.len());
    let mut cursor = 0;
    while let Some(relative_start) = value[cursor..].find('&') {
        let start = cursor + relative_start;
        decoded.push_str(&value[cursor..start]);
        let Some(relative_end) = value[start..].find(';') else {
            decoded.push_str(&value[start..]);
            return decoded;
        };
        let end = start + relative_end;
        let entity = &value[start + 1..end];
        if let Some(character) = decode_xml_entity(entity) {
            decoded.push(character);
        } else {
            decoded.push_str(&value[start..=end]);
        }
        cursor = end + 1;
    }
    decoded.push_str(&value[cursor..]);
    decoded
}

fn decode_xml_entity(entity: &str) -> Option<char> {
    match entity {
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "amp" => Some('&'),
        value
            if value
                .strip_prefix("#x")
                .or_else(|| value.strip_prefix("#X"))
                .is_some() =>
        {
            let digits = value
                .strip_prefix("#x")
                .or_else(|| value.strip_prefix("#X"))?;
            u32::from_str_radix(digits, 16)
                .ok()
                .and_then(char::from_u32)
        }
        value if value.strip_prefix('#').is_some() => value
            .strip_prefix('#')?
            .parse::<u32>()
            .ok()
            .and_then(char::from_u32),
        _ => None,
    }
}

pub fn csv(path: &std::path::Path) -> Result<Value> {
    let content = std::fs::read_to_string(path)?;
    let mut rows = Vec::new();
    let mut header: Option<Vec<String>> = None;
    for (i, line) in content.lines().enumerate() {
        let cells: Vec<String> = line.split(',').map(|s| s.trim().to_string()).collect();
        if i == 0 {
            header = Some(cells);
        } else if !line.trim().is_empty() {
            rows.push(json!(cells));
        }
    }
    Ok(json!({
        "kind": "csv",
        "header": header.unwrap_or_default(),
        "rows": rows,
        "text": content,
    }))
}

pub fn json_file(path: &std::path::Path) -> Result<Value> {
    let content = std::fs::read_to_string(path)?;
    let value: Value = serde_json::from_str(&content).context("parse json")?;
    Ok(json!({ "kind": "json", "text": content, "data": value }))
}

pub fn markdown(path: &std::path::Path) -> Result<Value> {
    let content = std::fs::read_to_string(path)?;
    let headings: Vec<String> = content
        .lines()
        .filter(|l| l.starts_with('#'))
        .map(String::from)
        .collect();
    Ok(json!({
        "kind": "markdown",
        "text": content,
        "headings": headings,
    }))
}

pub fn plain(path: &std::path::Path) -> Result<Value> {
    let content = std::fs::read_to_string(path)?;
    Ok(json!({ "kind": "text", "text": content }))
}
