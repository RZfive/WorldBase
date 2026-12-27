//! Fill an XLSX rectangle from literal data or a translated A1 formula.
//! The existing cell writer owns validation, styles, protected
//! ranges and invalidation of stale calculation caches.
use crate::edit::column_name;
use crate::ops::{cell_position, CellValue, OfficeOp};
use anyhow::{bail, ensure, Context, Result};
use serde_json::Value;

const MAX_CELLS: u64 = 2000;
const MAX_BYTES: usize = 2 * 1024 * 1024;

/// One budget per draft, including multiple disjoint fills.
#[derive(Default)]
pub struct RangeBatch {
    cells: u64,
    bytes: usize,
}

pub type FormulaBatch = RangeBatch;

struct Rectangle {
    r1: u32,
    c1: u32,
    r2: u32,
    c2: u32,
    count: u64,
}

impl RangeBatch {
    fn rectangle(&self, sheet: &str, range: &str) -> Result<Rectangle> {
        ensure!(
            !sheet.trim().is_empty() && sheet.encode_utf16().count() <= 31,
            "请指定有效的工作表名称"
        );
        let (start, end) = range
            .split_once(':')
            .context("按左上角:右下角指定填充区域，如 C2:C30")?;
        let (r1, c1) = cell_position(start)?;
        let (r2, c2) = cell_position(end)?;
        ensure!(r1 <= r2 && c1 <= c2, "填充区域必须从左上角到右下角");
        let count = u64::from(r2 - r1 + 1) * u64::from(c2 - c1 + 1);
        ensure!(
            count + self.cells <= MAX_CELLS,
            "每份草稿中数据和公式区域合计最多填充 {MAX_CELLS} 个单元格"
        );
        Ok(Rectangle {
            r1,
            c1,
            r2,
            c2,
            count,
        })
    }

    /// Every slot is explicit. Never infer a formula from text, silently
    /// pad a short row with blanks, or commit the budget of a failed edit.
    pub fn expand_values(
        &mut self,
        sheet: &str,
        range: &str,
        values: &Value,
    ) -> Result<Vec<OfficeOp>> {
        let Rectangle {
            r1,
            c1,
            r2,
            c2,
            count,
        } = self.rectangle(sheet, range)?;
        let rows = values.as_array().context("values 应为二维数组")?;
        let height = (r2 - r1 + 1) as usize;
        let width = (c2 - c1 + 1) as usize;
        ensure!(
            rows.len() == height,
            "{range} 需要 {height} 行数据，实际为 {} 行",
            rows.len()
        );
        let mut bytes = self.bytes;
        let mut edits = Vec::with_capacity(count as usize);
        for (row, data) in (r1..=r2).zip(rows) {
            let entries = data
                .as_array()
                .with_context(|| format!("工作表第 {row} 行需要数组"))?;
            ensure!(
                entries.len() == width,
                "{range} 第 {row} 行需要 {width} 列，实际为 {} 列",
                entries.len()
            );
            for (col, entry) in (c1..=c2).zip(entries) {
                let address = format!("{}{row}", column_name((col - 1) as usize)?);
                let value = match entry {
                    Value::String(s) => {
                        ensure!(
                            s.encode_utf16().count() <= 32767,
                            "{address} 文本超过 32767 个字符"
                        );
                        bytes += s.len();
                        CellValue::Text(s.clone())
                    }
                    Value::Number(n) => {
                        bytes += n.to_string().len();
                        CellValue::Number(n.clone())
                    }
                    Value::Bool(b) => {
                        bytes += if *b { 4 } else { 5 };
                        CellValue::Boolean(*b)
                    }
                    Value::Null => {
                        bytes += 4;
                        CellValue::Empty
                    }
                    _ => bail!("{address} 需要文字、数值、布尔值或 null"),
                };
                ensure!(
                    bytes <= MAX_BYTES,
                    "区域数据和展开后的公式总长超过 2 MiB，请缩小填充区域"
                );
                edits.push(OfficeOp::XlsxSetCell {
                    sheet: sheet.to_owned(),
                    address,
                    value,
                });
            }
        }
        self.cells += count;
        self.bytes = bytes;
        Ok(edits)
    }

    pub fn expand(&mut self, sheet: &str, range: &str, formula: &str) -> Result<Vec<OfficeOp>> {
        let Rectangle {
            r1,
            c1,
            r2,
            c2,
            count,
        } = self.rectangle(sheet, range)?;
        ensure!(
            !formula.trim().is_empty()
                && !formula.trim_start().starts_with('=')
                && formula.encode_utf16().count() <= 8192,
            "公式应为不含开头等号的表达式，最长 8192 个字符"
        );
        let mut bytes = self.bytes;
        let mut edits = Vec::with_capacity(count as usize);
        for row in r1..=r2 {
            for col in c1..=c2 {
                let expression = translate(formula, row - r1, col - c1)?;
                ensure!(
                    expression.encode_utf16().count() <= 8192,
                    "平移后的公式超过 8192 个字符"
                );
                bytes += expression.len();
                ensure!(
                    bytes <= MAX_BYTES,
                    "区域数据和展开后的公式总长超过 2 MiB，请缩小填充区域"
                );
                edits.push(OfficeOp::XlsxSetCell {
                    sheet: sheet.to_owned(),
                    address: format!("{}{row}", column_name((col - 1) as usize)?),
                    value: CellValue::Formula(expression),
                });
            }
        }
        self.cells += count;
        self.bytes = bytes;
        Ok(edits)
    }
}

fn identifier(ch: char) -> bool {
    ch.is_alphanumeric() || matches!(ch, '.' | '_' | '$' | '\\' | ':') || !ch.is_ascii()
}

// Skip escaped delimiters in Excel strings ("") and quoted tab names ('').
fn quoted(input: &str) -> Result<usize> {
    let quote = input.as_bytes()[0];
    let mut i = 1;
    while i < input.len() {
        if input.as_bytes()[i] != quote {
            i += 1;
            continue;
        }
        i += 1;
        if input.as_bytes().get(i) == Some(&quote) {
            i += 1;
            continue;
        }
        if quote == b'\'' {
            ensure!(
                input[i..].starts_with('!') && !input[..i].contains(['[', ']', ':']),
                "批量公式仅支持当前工作簿中的单表引用"
            );
        }
        return Ok(i);
    }
    bail!("公式内引号未闭合")
}

fn translate(formula: &str, down: u32, right: u32) -> Result<String> {
    let mut out = String::with_capacity(formula.len());
    let mut depth = 0usize;
    let mut rest = formula;
    while let Some(ch) = rest.chars().next() {
        if ch == '"' || ch == '\'' {
            let end = quoted(rest)?;
            out.push_str(&rest[..end]);
            rest = &rest[end..];
        } else if identifier(ch) {
            let n = rest.find(|c| !identifier(c)).unwrap_or(rest.len());
            let word = &rest[..n];
            rest = &rest[n..];
            if rest.starts_with('!') || rest.trim_start().starts_with('(') {
                // Q1!A2 and LOG10(A2) contain cell-shaped names.
                ensure!(!word.contains(':'), "请使用单表 A1 引用和固定的区域端点");
                out.push_str(word);
            } else if let Some((a, b)) = word.split_once(':') {
                let left = reference(a)?;
                let right_ref = reference(b)?;
                ensure!(
                    left == right_ref && left != Kind::Name,
                    "请用 A1:B2、A:A 或 1:2 形式的连续区域"
                );
                out.push_str(&shift(a, left, down, right)?);
                out.push(':');
                out.push_str(&shift(b, left, down, right)?);
            } else {
                let kind = reference(word)?;
                if kind == Kind::Cell {
                    out.push_str(&shift(word, kind, down, right)?);
                } else {
                    ensure!(!word.contains('$'), "无效的绝对引用 {word}");
                    out.push_str(word);
                }
            }
        } else {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth = depth
                        .checked_sub(1)
                        .context("公式的右括号没有对应的左括号")?
                }
                _ => {}
            }
            ensure!(
                !matches!(ch, '[' | ']' | '|' | '{' | '}' | '#'),
                "批量填充使用普通 A1 公式，不支持外部引用、表结构或数组语法"
            );
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    ensure!(depth == 0, "公式内括号未闭合");
    Ok(out)
}

#[derive(Copy, Clone, PartialEq)]
enum Kind {
    Cell,
    Column,
    Row,
    Name,
}

fn reference(token: &str) -> Result<Kind> {
    ensure!(!token.is_empty(), "请使用连续的 A1 区域，冒号两侧不要留空");
    let body = token.strip_prefix('$').unwrap_or(token);
    ensure!(!body.is_empty(), "无效引用 {token}");
    if body.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(Kind::Row);
    }
    let cols = body.bytes().take_while(u8::is_ascii_alphabetic).count();
    if (1..=3).contains(&cols) {
        let suffix = &body[cols..];
        if suffix.is_empty() {
            return Ok(Kind::Column);
        }
        let digits = suffix.strip_prefix('$').unwrap_or(suffix);
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return Ok(Kind::Cell);
        }
    }
    if let Some(r) = body.strip_prefix(['R', 'r']) {
        if let Some((row, col)) = r.split_once(['C', 'c']) {
            ensure!(
                !row.bytes().all(|v| v.is_ascii_digit())
                    || !col.bytes().all(|v| v.is_ascii_digit()),
                "请使用 A1 引用，不支持 R1C1"
            );
        }
    }
    Ok(Kind::Name)
}

fn shift(token: &str, kind: Kind, down: u32, right: u32) -> Result<String> {
    let first_fixed = token.starts_with('$');
    let second_fixed = token.trim_start_matches('$').contains('$');
    let plain = token.replace('$', "");
    let (row, col) = match kind {
        Kind::Column => cell_position(&format!("{plain}1"))?,
        Kind::Row => cell_position(&format!("A{plain}"))?,
        Kind::Cell => cell_position(&plain)?,
        Kind::Name => bail!("请使用 A1 单元格引用"),
    };
    let mut output = String::new();
    if first_fixed {
        output.push('$');
    }
    if kind != Kind::Row {
        let col = col + if first_fixed { 0 } else { right };
        ensure!(col <= 16384, "平移引用 {token} 后超出 Excel 最大列 XFD");
        output.push_str(&column_name((col - 1) as usize)?);
    }
    if kind != Kind::Column {
        if second_fixed {
            output.push('$');
        }
        let fixed = second_fixed || (kind == Kind::Row && first_fixed);
        let row = row + if fixed { 0 } else { down };
        ensure!(row <= 1048576, "平移引用 {token} 后超出 Excel 最大行");
        output.push_str(&row.to_string());
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rectangular_data_preserves_cell_types_and_row_order() -> Result<()> {
        let mut batch = RangeBatch::default();
        let values = serde_json::json!([["002", "=A1", -0.5], [true, null, ""]]);
        let ops = batch.expand_values("M", "xfdummy:B2", &values);
        assert!(ops.is_err());
        let ops = batch.expand_values("M", "xfb1048575:XFD1048576", &values)?;
        let expected = [
            ("XFB1048575", CellValue::Text("002".into())),
            ("XFC1048575", CellValue::Text("=A1".into())),
            (
                "XFD1048575",
                CellValue::Number(serde_json::Number::from_f64(-0.5).unwrap()),
            ),
            ("XFB1048576", CellValue::Boolean(true)),
            ("XFC1048576", CellValue::Empty),
            ("XFD1048576", CellValue::Text(String::new())),
        ];
        assert_eq!(ops.len(), expected.len());
        for (op, (cell, want)) in ops.iter().zip(expected) {
            let OfficeOp::XlsxSetCell {
                sheet,
                address,
                value,
            } = op
            else {
                panic!()
            };
            assert_eq!(sheet, "M");
            assert_eq!(address, cell);
            assert_eq!(value, &want);
        }
        assert_eq!(batch.cells, 6);
        Ok(())
    }

    #[test]
    fn rejects_bad_shapes_and_partial_or_ambiguous_values() {
        use serde_json::json;
        let mut batch = RangeBatch::default();
        for bad in [
            json!(null),
            json!([]),
            json!([1, 2]),
            json!([[1, 2]]),
            json!([[1, 2], [3]]),
            json!([[1, 2], [3, 4, 5]]),
            json!([[1, 2], [3, 4], [5, 6]]),
            json!([[1, 2], [3, []]]),
            json!([[1,2],[3,{"formula":"A1"}]]),
            json!([[1, 2], [3, "🌐".repeat(16384)]]),
        ] {
            assert!(batch.expand_values("X", "A1:B2", &bad).is_err());
            assert_eq!((batch.cells, batch.bytes), (0, 0));
        }
        for range in [
            "A1",
            "B2:A1",
            "A1:XFD1048576",
            "XFE1:XFE1",
            "A0:B1",
            "A1:B2:C3",
        ] {
            assert!(batch
                .expand_values("X", range, &json!([[1, 2], [3, 4]]))
                .is_err());
        }
    }

    #[test]
    fn one_atomic_cell_and_byte_budget_for_both_kinds_of_fill() -> Result<()> {
        let mut batch = RangeBatch::default();
        batch.expand("A", "B1:B1999", "A1+1")?;
        assert!(batch
            .expand_values("A", "A1:A2", &serde_json::json!([[1], [2]]))
            .is_err());
        batch.expand_values("A", "A1:A1", &serde_json::json!([[0]]))?;
        assert_eq!(batch.cells, 2000);
        assert!(batch.expand("B", "B1:B1", "A1").is_err());

        let mut batch = RangeBatch::default();
        let row = serde_json::json!([["x".repeat(32767)]]);
        batch.expand_values("A", "A1:A64", &Value::Array(vec![row[0].clone(); 64]))?;
        let used = (batch.cells, batch.bytes);
        assert!(batch.expand_values("B", "A1:A1", &row).is_err());
        assert!(batch.expand("C", "B1:B100", "A1").is_err());
        assert_eq!((batch.cells, batch.bytes), used);
        batch.expand("C", "A1:A1", "1")?;
        Ok(())
    }

    #[test]
    fn shifts_only_relative_axes_and_preserves_quoted_delimiters() -> Result<()> {
        let text =
            r#"IF(A2="x""A2""[z]",LOG10(B$1)+'O''Brien Q1'!$C2+Q1!$D$2,年表!AA4)+Rate_1+1.3E10"#;
        let want =
            r#"IF(C5="x""A2""[z]",LOG10(D$1)+'O''Brien Q1'!$C5+Q1!$D$2,年表!AC7)+Rate_1+1.3E10"#;
        assert_eq!(translate(text, 3, 2)?, want);
        assert_eq!(
            translate(r#"LOG10 (A1)&"(""[""#, 1, 1)?,
            r#"LOG10 (B2)&"(""[""#
        );
        assert_eq!(
            translate(r#"INDIRECT("A1")+SUM($A:Z,2:$9,A$1:$Z3)+@a2"#, 2, 1)?,
            r#"INDIRECT("A1")+SUM($A:AA,4:$9,B$1:$Z5)+@B4"#
        );
        assert_eq!(
            translate("SUM(表1!C1:E9)+B2*1E-6+_xlfn.LOG10(C3)", 1, 2)?,
            "SUM(表1!E2:G10)+D3*1E-6+_xlfn.LOG10(E4)"
        );
        Ok(())
    }

    #[test]
    fn rejects_ambiguous_or_unshiftable_input_without_charging_partial_work() -> Result<()> {
        let mut batch = FormulaBatch::default();
        for formula in [
            "",
            " =A1",
            "A1048576",
            "XFD1",
            "SUM(A1:XFD1)",
            "A0",
            "XFE2",
            "A$0",
            "SUM(A:B3)",
            "SUM(A1:B3",
            "A1)+SUM(A1",
            "SUM(1:)",
            "A:B:C",
            "[$A]B1",
            "R1C1",
            "'[book.xlsx]Q1'!B2",
            "Table1[Sales]",
            "Q1:Q2!$A$1",
            "A1#",
            "A1+\"x",
            "'Q1!B3",
            "$$1",
            "DDE|Bad",
        ] {
            assert!(
                batch.expand("Sales", "A1:B2", formula).is_err(),
                "{formula}"
            );
        }
        for area in [
            "",
            "A",
            "1:2",
            "A1",
            "$A1:B2",
            "B2:A1",
            "C7:C5",
            "A0:A1",
            "A1:XFD1048576",
        ] {
            assert!(batch.expand("Sales", area, "B1").is_err(), "{area}");
        }
        assert!(batch
            .expand("A", "A1:A2", &format!("{}A9", "1+".repeat(4095)))
            .is_err());
        assert_eq!(batch.cells, 0);
        assert_eq!(batch.bytes, 0);
        assert_eq!(batch.expand("A", "a1:b2", "$XFD$1048576")?.len(), 4);
        assert_eq!(batch.expand("A", "D1:D1996", "A2")?.len(), 1996);
        assert!(batch.expand("A", "E1:E1", "1").is_err());
        Ok(())
    }

    #[test]
    fn handles_the_last_legal_cell_and_compound_limits() -> Result<()> {
        let mut batch = FormulaBatch::default();
        let ops = batch.expand("末页", "XFC1048575:XFD1048576", "XFC1048575+$A1+B$2")?;
        let OfficeOp::XlsxSetCell { address, value, .. } = &ops[3] else {
            panic!()
        };
        assert_eq!(address, "XFD1048576");
        assert_eq!(*value, CellValue::Formula("XFD1048576+$A2+C$2".into()));
        let long = format!(r#"A2&"{}""#, "x".repeat(7000));
        batch.expand("A", "A1:A240", &long)?;
        assert!(batch.expand("B", "B1:B100", &long).is_err());
        assert_eq!(batch.cells, 244);
        Ok(())
    }
}
