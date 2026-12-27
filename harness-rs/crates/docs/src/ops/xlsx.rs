//! Patch worksheet XML by byte range. A cell's coordinates refer to its sheet
//! name and A1 address, independent of hidden tabs and worksheet part numbers.

use super::{OfficeOp, ZipPackage};
use crate::edit::{column_name, xml_escape};
use anyhow::{bail, ensure, Context, Result};
use roxmltree::{Document, Node};
use std::collections::BTreeMap;
use std::ops::Range;

const BOOK: &str = "xl/workbook.xml";
const RELS: &str = "xl/_rels/workbook.xml.rels";
const TYPES: &str = "[Content_Types].xml";

#[derive(Debug, Clone, PartialEq)]
pub enum CellValue {
    Empty,
    Text(String),
    Number(serde_json::Number),
    Boolean(bool),
    /// An explicit formula, without the leading '='. Text is always literal.
    Formula(String),
}

impl CellValue {
    /// Write a new cell at a one-based position in the default namespace.
    pub(crate) fn new_cell_xml(&self, row: u32, col: u32) -> Result<String> {
        ensure!(
            (1..=1_048_576).contains(&row) && (1..=16_384).contains(&col),
            "Excel 单元格位置超出范围"
        );
        cell_xml((row, col), self, None, "")
    }
}

impl std::fmt::Display for CellValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => Ok(()),
            Self::Text(text) => f.write_str(text),
            Self::Number(number) => write!(f, "{number}"),
            Self::Boolean(value) => f.write_str(if *value { "TRUE" } else { "FALSE" }),
            Self::Formula(formula) => write!(f, "={formula}"),
        }
    }
}

type Coord = (u32, u32); // One-based (row, column)
type Edits<'a> = BTreeMap<Coord, &'a CellValue>;

/// Return the one-based (row, column) for an A1 address.
pub fn coordinate(address: &str) -> Result<Coord> {
    let split = address.bytes().take_while(u8::is_ascii_alphabetic).count();
    let (letters, digits) = address.split_at(split);
    ensure!(
        (1..=3).contains(&split)
            && !digits.is_empty()
            && !digits.starts_with('0')
            && digits.bytes().all(|b| b.is_ascii_digit()),
        "无效的 Excel 单元格地址: {address}"
    );
    let col = letters.bytes().fold(0, |n, b| {
        n * 26 + u32::from(b.to_ascii_uppercase() - b'A' + 1)
    });
    let row: u32 = digits.parse().context("Excel 行号超出范围")?;
    ensure!(
        row <= 1_048_576 && col <= 16_384,
        "Excel 地址超出范围: {address}"
    );
    Ok((row, col))
}

fn a1((row, col): Coord) -> Result<String> {
    Ok(format!("{}{row}", column_name((col - 1) as usize)?))
}

fn bounds(reference: &str) -> Result<(Coord, Coord)> {
    let (start, end) = reference.split_once(':').unwrap_or((reference, reference));
    Ok((coordinate(start)?, coordinate(end)?))
}

fn part<'a>(package: &'a ZipPackage, name: &str) -> Result<&'a str> {
    std::str::from_utf8(
        package
            .get(name)
            .with_context(|| format!("XLSX 缺少 {name}"))?,
    )
    .with_context(|| format!("XLSX 部件 {name} 不是 UTF-8"))
}

fn sheets(package: &ZipPackage) -> Result<BTreeMap<String, String>> {
    worksheet_parts(part(package, BOOK)?, part(package, RELS)?)
}

/// Resolve worksheet names through the workbook's internal relationships.
/// Both reading and patching must agree on hidden or reordered sheet parts.
pub(crate) fn worksheet_parts(book: &str, rels: &str) -> Result<BTreeMap<String, String>> {
    let book = Document::parse(book)?;
    let rels = Document::parse(rels)?;
    let mut result = BTreeMap::new();
    for sheet in book
        .root_element()
        .children()
        .filter(|n| n.has_tag_name("sheets"))
        .flat_map(|s| s.children())
        .filter(|s| s.has_tag_name("sheet"))
    {
        let name = sheet.attribute("name").context("XLSX 工作表名称缺失")?;
        let id = sheet
            .attributes()
            .find(|a| a.name() == "id")
            .context("XLSX 工作表关系缺失")?
            .value();
        let rel = rels
            .root_element()
            .children()
            .find(|n| n.attribute("Id") == Some(id))
            .context("XLSX 工作表关系无效")?;
        if !rel
            .attribute("Type")
            .unwrap_or_default()
            .ends_with("/worksheet")
        {
            continue; // chartsheet and other non-grid tabs
        }
        let target = rel.attribute("Target").context("XLSX 工作表路径缺失")?;
        let path = match target.strip_prefix('/') {
            Some(absolute) => absolute.to_string(),
            None => format!("xl/{}", target.trim_start_matches("./")),
        };
        ensure!(
            rel.attribute("TargetMode") != Some("External")
                && path.starts_with("xl/")
                && path.ends_with(".xml")
                && !path.contains("..")
                && result.insert(name.to_owned(), path).is_none(),
            "XLSX 工作表关系无效: {name}"
        );
    }
    Ok(result)
}

pub(super) fn verify(package: &ZipPackage) -> Result<()> {
    for (name, path) in sheets(package)? {
        let xml = Document::parse(part(package, &path)?)?;
        ensure!(
            xml.root_element().has_tag_name("worksheet"),
            "无效工作表: {name}"
        );
    }
    Ok(())
}

// Non-overlapping edits, collected before writing. Stable order preserves
// row/column order when several new cells are inserted at the same offset.
#[derive(Default)]
struct Patches(Vec<(Range<usize>, String)>);

impl Patches {
    fn insert(&mut self, offset: usize, value: String) {
        self.0.push((offset..offset, value));
    }

    fn remove(&mut self, element: Node) {
        self.0.push((element.range(), String::new()));
    }

    fn finish(mut self, xml: &str) -> Result<String> {
        self.0.sort_by_key(|(r, _)| (r.start, r.end));
        let mut cursor = 0;
        let mut result = String::with_capacity(xml.len());
        for (range, content) in self.0 {
            ensure!(cursor <= range.start, "XLSX 变更范围重叠");
            result.push_str(&xml[cursor..range.start]);
            result.push_str(&content);
            cursor = range.end;
        }
        result.push_str(&xml[cursor..]);
        Ok(result)
    }

    fn append_children(&mut self, parent: Node, content: String) -> Result<()> {
        if content.is_empty() {
            return Ok(());
        }
        let range = parent.range();
        let raw = &parent.document().input_text()[range.clone()];
        if raw.ends_with("/>") {
            let tag = raw[1..]
                .split([' ', '\n', '\r', '\t', '/'])
                .next()
                .unwrap_or_default();
            self.0
                .push((range.end - 2..range.end, format!(">{content}</{tag}>")));
        } else {
            let end = raw.rfind("</").context("XLSX 缺少结束标签")?;
            self.insert(range.start + end, content);
        }
        Ok(())
    }
}

fn prefix(node: Node) -> String {
    node.tag_name()
        .namespace()
        .and_then(|ns| node.lookup_prefix(ns))
        .map(|p| format!("{p}:"))
        .unwrap_or_default()
}

fn cell_xml(position: Coord, value: &CellValue, old: Option<Node>, p: &str) -> Result<String> {
    let address = a1(position)?;
    if let CellValue::Text(text) | CellValue::Formula(text) = value {
        ensure!(text.chars().all(|c| matches!(c, '\t' | '\n' | '\r' | ' '..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..)),
            "{address} 包含无法写入 Excel 的控制字符");
    }
    let mut attributes = format!(r#" r="{address}""#);
    if let Some(cell) = old {
        ensure!(
            cell.attributes()
                .all(|a| matches!(a.name(), "r" | "s" | "t" | "ph"))
                && cell
                    .children()
                    .filter(|n| n.is_element())
                    .all(|n| matches!(n.tag_name().name(), "f" | "v" | "is")),
            "{address} 含特殊数据，无法直接编辑"
        );
        if let Some(formula) = cell.children().find(|n| n.has_tag_name("f")) {
            ensure!(
                formula.attribute("t").unwrap_or("normal") == "normal",
                "{address} 为共享、数组或模拟运算表公式，无法单独编辑"
            );
        }
        for key in ["s", "ph"] {
            if let Some(attr) = cell.attribute(key) {
                attributes.push_str(&format!(r#" {key}="{}""#, xml_escape(attr)));
            }
        }
    }
    let content = match value {
        CellValue::Empty => return Ok(format!("<{p}c{attributes}/>")),
        CellValue::Text(text) => {
            ensure!(
                text.encode_utf16().count() <= 32767,
                "{address} 文本超过 32767 个字符"
            );
            attributes.push_str(" t=\"inlineStr\"");
            format!(
                r#"<{p}is><{p}t xml:space="preserve">{}</{p}t></{p}is>"#,
                xml_escape(text).replace('\r', "&#13;")
            )
        }
        CellValue::Number(number) => format!("<{p}v>{number}</{p}v>"),
        CellValue::Boolean(value) => {
            attributes.push_str(" t=\"b\"");
            format!("<{p}v>{}</{p}v>", u8::from(*value))
        }
        CellValue::Formula(formula) => {
            ensure!(
                !formula.trim().is_empty()
                    && !formula.trim_start().starts_with('=')
                    && formula.encode_utf16().count() <= 8192,
                "{address} 公式应为不含开头等号的表达式，最长 8192 个字符"
            );
            format!("<{p}f>{}</{p}f>", xml_escape(formula))
        }
    };
    Ok(format!("<{p}c{attributes}>{content}</{p}c>"))
}

fn protect_ranges(sheet: Node, edits: &Edits) -> Result<()> {
    if edits.is_empty() {
        return Ok(());
    }
    ensure!(
        !sheet.children().any(|n| n.has_tag_name("sheetProtection")
            && matches!(n.attribute("sheet"), Some("true" | "1"))),
        "无法编辑受保护工作表"
    );
    for node in sheet
        .descendants()
        .filter(|n| n.has_tag_name("mergeCell") || n.has_tag_name("f"))
    {
        let Some(reference) = node.attribute("ref") else {
            continue;
        };
        let (start, end) = bounds(reference)?;
        ensure!(
            start.0 <= end.0 && start.1 <= end.1,
            "无效的单元格范围: {reference}"
        );
        for (&pos, _) in edits.range(start..=end) {
            if pos.1 < start.1 || pos.1 > end.1 {
                continue;
            }
            ensure!(
                node.has_tag_name("mergeCell") && pos == start,
                "{} 是合并单元格的非首格或多单元格公式的一部分，无法单独编辑",
                a1(pos)?
            );
        }
    }
    Ok(())
}

fn patch_sheet(xml: &str, edits: Edits) -> Result<Option<String>> {
    let doc = Document::parse(xml)?;
    let sheet = doc.root_element();
    let data = sheet
        .children()
        .find(|n| n.has_tag_name("sheetData"))
        .context("XLSX 缺少 sheetData")?;
    let p = prefix(data);
    protect_ranges(sheet, &edits)?;
    let mut patch = Patches::default();

    if let Some(attr) = sheet
        .children()
        .find(|n| n.has_tag_name("dimension"))
        .and_then(|n| n.attribute_node("ref"))
    {
        let (mut first, mut last) = bounds(attr.value())?;
        for &(row, col) in edits.keys() {
            first = (first.0.min(row), first.1.min(col));
            last = (last.0.max(row), last.1.max(col));
        }
        if !edits.is_empty() {
            patch
                .0
                .push((attr.range_value(), format!("{}:{}", a1(first)?, a1(last)?)));
        }
    }

    // Formula dependencies may cross worksheets. Keep the expressions,
    // discard stale cached results even in other tabs and ask Excel to recalc.
    let mut pending = edits.into_iter().peekable();
    let mut previous_row = 0;
    for row in data.children().filter(|n| n.has_tag_name("row")) {
        let number = row
            .attribute("r")
            .context("XLSX 行缺少行号")?
            .parse::<u32>()?;
        ensure!(number > previous_row, "XLSX 工作表行顺序无效");
        previous_row = number;
        while let Some(&((r, _), _)) = pending.peek() {
            if r >= number {
                break;
            }
            patch.insert(row.range().start, new_row(&mut pending, r, &p)?);
        }
        let mut previous_col = 0;
        for cell in row.children().filter(|n| n.has_tag_name("c")) {
            let pos = coordinate(cell.attribute("r").context("XLSX 单元格缺少地址")?)?;
            ensure!(
                pos.0 == number && pos.1 > previous_col,
                "XLSX 单元格顺序无效"
            );
            previous_col = pos.1;
            while let Some((addr, value)) =
                pending.next_if(|(addr, _)| addr.0 == number && *addr < pos)
            {
                patch.insert(cell.range().start, cell_xml(addr, value, None, &p)?);
            }
            if let Some((_, value)) = pending.next_if(|(addr, _)| *addr == pos) {
                patch
                    .0
                    .push((cell.range(), cell_xml(pos, value, Some(cell), &p)?));
            } else if cell.children().any(|n| n.has_tag_name("f")) {
                if let Some(cached) = cell.children().find(|n| n.has_tag_name("v")) {
                    patch.remove(cached);
                }
            }
        }
        let mut tail = String::new();
        while let Some((addr, value)) = pending.next_if(|(addr, _)| addr.0 == number) {
            tail.push_str(&cell_xml(addr, value, None, &p)?);
        }
        if let Some(ext) = row.children().find(|n| n.has_tag_name("extLst")) {
            patch.insert(ext.range().start, tail);
        } else {
            patch.append_children(row, tail)?;
        }
    }
    let mut tail = String::new();
    while let Some(&((r, _), _)) = pending.peek() {
        tail.push_str(&new_row(&mut pending, r, &p)?);
    }
    patch.append_children(data, tail)?;
    if patch.0.is_empty() {
        Ok(None)
    } else {
        Ok(Some(patch.finish(xml)?))
    }
}

fn new_row<'a>(
    pending: &mut std::iter::Peekable<impl Iterator<Item = (Coord, &'a CellValue)>>,
    number: u32,
    p: &str,
) -> Result<String> {
    let mut row = format!(r#"<{p}row r="{number}">"#);
    while let Some((addr, value)) = pending.next_if(|(addr, _)| addr.0 == number) {
        row.push_str(&cell_xml(addr, value, None, p)?);
    }
    row.push_str(&format!("</{p}row>"));
    Ok(row)
}

fn recalculate(package: &mut ZipPackage) -> Result<()> {
    let xml = part(package, BOOK)?;
    let doc = Document::parse(xml)?;
    let root = doc.root_element();
    let mut patch = Patches::default();
    if let Some(calc) = root.children().find(|n| n.has_tag_name("calcPr")) {
        for key in ["fullCalcOnLoad", "forceFullCalc"] {
            if let Some(attr) = calc.attribute_node(key) {
                patch.0.push((attr.range_value(), "1".into()));
            } else {
                let raw = &xml[calc.range()];
                let end = raw
                    .find([' ', '\n', '\r', '\t', '>', '/'])
                    .context("无效的 calcPr")?;
                patch.insert(calc.range().start + end, format!(r#" {key}="1""#));
            }
        }
    } else {
        let previous = root
            .children()
            .filter(|n| {
                matches!(
                    n.tag_name().name(),
                    "sheets" | "functionGroups" | "externalReferences" | "definedNames"
                )
            })
            .last()
            .context("XLSX 缺少 sheets")?;
        patch.insert(
            previous.range().end,
            format!(
                r#"<{}calcPr fullCalcOnLoad="1" forceFullCalc="1"/>"#,
                prefix(root)
            ),
        );
    }
    package.set(BOOK, patch.finish(xml)?.into_bytes());

    // A changed or removed formula invalidates the optional calculation chain.
    if package.remove("xl/calcChain.xml") {
        for (name, key, value) in [
            (RELS, "Type", "/calcChain"),
            (TYPES, "PartName", "/xl/calcChain.xml"),
        ] {
            let xml = part(package, name)?;
            let doc = Document::parse(xml)?;
            let mut patch = Patches::default();
            for node in doc
                .root_element()
                .children()
                .filter(|n| n.attribute(key).is_some_and(|v| v.ends_with(value)))
            {
                patch.remove(node);
            }
            package.set(name, patch.finish(xml)?.into_bytes());
        }
    }
    Ok(())
}

pub(super) fn apply(package: &mut ZipPackage, ops: &[OfficeOp]) -> Result<()> {
    let tabs = sheets(package)?;
    let mut by_sheet: BTreeMap<&str, Edits> = BTreeMap::new();
    for op in ops {
        let OfficeOp::XlsxSetCell {
            sheet,
            address,
            value,
        } = op
        else {
            bail!("只能对工作簿执行 xlsx_set_cell 操作")
        };
        ensure!(tabs.contains_key(sheet), "工作表不存在: {sheet}");
        by_sheet
            .entry(sheet)
            .or_default()
            .insert(coordinate(address)?, value);
    }
    for (name, path) in tabs {
        let edits = by_sheet.remove(name.as_str()).unwrap_or_default();
        let xml = part(package, &path)?;
        if edits.is_empty() && !xml.contains("<f") && !xml.contains(":f") {
            continue;
        }
        if let Some(updated) =
            patch_sheet(xml, edits).with_context(|| format!("编辑工作表 {name} 失败"))?
        {
            Document::parse(&updated)?;
            package.set(&path, updated.into_bytes());
        }
    }
    recalculate(package)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::{write_xlsx, Sheet};
    use crate::ops::apply_ops;
    use serde_json::json;

    fn set(sheet: &str, address: &str, value: CellValue) -> OfficeOp {
        OfficeOp::XlsxSetCell {
            sheet: sheet.into(),
            address: address.into(),
            value,
        }
    }

    #[test]
    fn patches_real_sheet_relationships_and_invalidates_cross_tab_caches() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("data.xlsx");
        let draft = dir.path().join("draft.xlsx");
        write_xlsx(
            &source,
            &[
                Sheet {
                    name: "汇总".into(),
                    rows: vec![],
                },
                Sheet {
                    name: "Q&A".into(),
                    rows: vec![],
                },
            ],
        )?;
        let mut package = ZipPackage::load(&source)?;
        let rels = part(&package, RELS)?.replace("worksheets/sheet2.xml", "/xl/worksheets/sheet9.xml")
            .replace("</Relationships>", r#"<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/></Relationships>"#);
        let types = part(&package, TYPES)?.replace("sheet2.xml", "sheet9.xml")
            .replace("</Types>", r#"<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>"#);
        package.set(RELS, rels.into_bytes());
        package.set(TYPES, types.into_bytes());
        package.set("xl/calcChain.xml", b"<calcChain/>".to_vec());
        let book = part(&package, BOOK)?.replace(
            "</workbook>",
            r#"<calcPr calcId="100" fullCalcOnLoad="0"/></workbook>"#,
        );
        package.set(BOOK, book.into_bytes());
        package.remove("xl/worksheets/sheet2.xml");
        package.set(
            "xl/worksheets/sheet9.xml",
            br#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<dimension ref="B2:D5"/><sheetData>
<row r="2"><c r="B2" s="2" t="s"><v>0</v></c><c r="D2"><f>B2*3</f><v>36</v></c></row>
<row r="3" ht="30"/><row r="5"><c r="D5" s="5"><v>8</v></c></row>
</sheetData><mergeCells count="1"><mergeCell ref="B5:C5"/></mergeCells></worksheet>"#
                .to_vec(),
        );
        package.set(
            "xl/worksheets/sheet1.xml",
            br#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData><row r="1"><c r="B1"><f>'Q&amp;A'!B2</f><v>12</v></c></row></sheetData></worksheet>"#
                .to_vec(),
        );
        let sst = br#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>12</t></si></sst>"#;
        package.set("xl/sharedStrings.xml", sst.to_vec());
        package.set("xl/media/image1.png", b"original-image".to_vec());
        package.save(&source)?;
        let original = std::fs::read(&source)?;

        apply_ops(
            &source,
            &draft,
            &[
                set("Q&A", "B2", CellValue::Number(42.into())),
                set("Q&A", "D5", CellValue::Empty),
                set("Q&A", "B3", CellValue::Boolean(false)),
                set("Q&A", "A2", CellValue::Text(" =1+2 <文字> & ".into())),
                set("Q&A", "C2", CellValue::Formula("IF(B2<50,1,2)".into())),
                set("Q&A", "A1", CellValue::Text("标题".into())),
                set("Q&A", "B5", CellValue::Text("合并首格".into())),
                set("Q&A", "E6", CellValue::Number(11.into())),
            ],
        )?;
        assert_eq!(std::fs::read(&source)?, original);
        let draft_pkg = ZipPackage::load(&draft)?;
        assert_eq!(draft_pkg.get("xl/sharedStrings.xml"), Some(sst.as_slice()));
        assert_eq!(
            draft_pkg.get("xl/media/image1.png"),
            Some(b"original-image".as_slice())
        );
        for path in [RELS, TYPES] {
            assert!(!part(&draft_pkg, path)?.contains("calcChain"));
        }
        assert!(draft_pkg.get("xl/calcChain.xml").is_none());
        let book = part(&draft_pkg, BOOK)?;
        assert!(
            book.contains(r#"forceFullCalc="1""#)
                && book.contains(r#"fullCalcOnLoad="1""#)
                && book.contains(r#"calcId="100""#)
        );
        let xml = part(&draft_pkg, "xl/worksheets/sheet9.xml")?;
        assert!(xml.contains(r#"<dimension ref="A1:E6"/>"#));
        assert!(xml.contains(r#"<c r="B2" s="2"><v>42</v></c>"#));
        assert!(xml.contains(r#"<c r="D5" s="5"/>"#));
        assert!(xml.contains(r#"<row r="3" ht="30"><c r="B3" t="b"><v>0</v></c></row>"#));
        assert!(!xml.contains("<v>36</v>"));
        assert!(!part(&draft_pkg, "xl/worksheets/sheet1.xml")?.contains("<v>12</v>"));
        let parsed = crate::parse_file(&draft)?;
        assert_eq!(parsed["sheets"][0]["rows"][0][0], "='Q&A'!B2");
        let sheet = &parsed["sheets"][1];
        assert_eq!(
            sheet["rows"][1],
            json!([" =1+2 <文字> & ", 42, "=IF(B2<50,1,2)", "=B2*3", null])
        );
        assert_eq!(sheet["rows"][2][1], false);
        assert_eq!(sheet["rows"][5][4], 11);
        assert_eq!(sheet["formulas"]["D2"], "B2*3");
        Ok(())
    }

    #[test]
    fn rejects_invalid_targets_and_multi_cell_formulas() {
        for address in [
            "", "A", "A0", "A-1", "A01", "A1:B2", "A1048577", "XFE1", "💡1", "A1!",
        ] {
            assert!(coordinate(address).is_err(), "{address}");
        }
        for fragment in [
            r#"<sheetData/><sheetProtection sheet="1"/>"#,
            r#"<sheetData/><mergeCells><mergeCell ref="A1:C1"/></mergeCells>"#,
            r#"<sheetData><row r="1"><c r="A1"><f t="array" ref="A1:C1">SUM(D1:D3)</f></c></row></sheetData>"#,
            r#"<sheetData><row r="1"><c r="B1"><f t="shared" si="0"/></c></row></sheetData>"#,
        ] {
            let sheet = format!("<worksheet>{fragment}</worksheet>");
            assert!(patch_sheet(&sheet, BTreeMap::from([((1, 2), &CellValue::Empty)])).is_err());
        }
        assert!(cell_xml((1, 1), &CellValue::Formula("=B3".into()), None, "").is_err());
    }

    #[test]
    fn supports_blank_prefixed_and_extremely_sparse_worksheets() -> Result<()> {
        let xml = r#"<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData/></x:worksheet>"#;
        let updated =
            patch_sheet(xml, BTreeMap::from([((2, 2), &CellValue::Boolean(true))]))?.unwrap();
        assert!(updated.contains(r#"<x:sheetData><x:row r="2"><x:c r="B2" t="b"><x:v>1</x:v></x:c></x:row></x:sheetData>"#));

        let dir = tempfile::tempdir()?;
        let source = dir.path().join("blank.xlsx");
        let draft = dir.path().join("sparse.xlsx");
        write_xlsx(
            &source,
            &[Sheet {
                name: "Sheet1".into(),
                rows: vec![],
            }],
        )?;
        apply_ops(
            &source,
            &draft,
            &[
                set("Sheet1", "A1", CellValue::Text("a".into())),
                set("Sheet1", "XFD1048576", CellValue::Text("z".into())),
            ],
        )?;
        let parsed = crate::parse_file(&draft)?;
        assert_eq!(
            parsed["sheets"][0]["rows"],
            json!([["A1", "a"], ["XFD1048576", "z"]])
        );
        assert_eq!(parsed["sheets"][0]["sparse"], true);
        Ok(())
    }
}
