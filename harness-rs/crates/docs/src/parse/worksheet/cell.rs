//! A long text cell cannot safely be represented by a shortened grid row.
//! Page its displayed value and formula in parallel, using one scalar offset.
//! Shorter fields return empty fragments after their own end.
use super::{excel_address, Page, Row};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};

// Reserve room for the page metadata, layout, and workbook continuation.
const BODY: usize = 24_000;

fn bytes(c: char) -> usize {
    match c {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}' => 2,
        '\0'..='\u{1f}' => 6,
        _ => c.len_utf8(),
    }
}

fn fragments(value: &str, formula: &str, start: usize) -> Result<(String, String, usize)> {
    let mut a = value.chars().skip(start);
    let mut b = formula.chars().skip(start);
    let (mut text, mut expression) = (String::new(), String::new());
    let mut available = BODY;
    let mut end = start;
    loop {
        let (x, y) = (a.next(), b.next());
        if x.is_none() && y.is_none() {
            break;
        }
        let cost = x.map_or(0, bytes) + y.map_or(0, bytes);
        if cost > available {
            break;
        }
        available -= cost;
        text.extend(x);
        expression.extend(y);
        end += 1;
    }
    ensure!(
        end > start,
        "cell_start exceeds the text in this cell. Restart at the original cell address."
    );
    Ok((text, expression, end))
}

pub(super) fn render(mut page: Page, sheet: &str, start: usize) -> Result<Value> {
    ensure!(
        page.area.first == page.area.last,
        "Read one cell at a time for cell_start."
    );
    let (r, c) = page.area.first;
    let address = excel_address((r, c))?;
    let Row {
        mut values,
        formulas,
        date_serials,
        ..
    } = page.rows.pop().context("Missing row.")?;
    let raw = values.pop().context("Missing cell.")?;
    let formula = formulas.get(&address).and_then(Value::as_str);
    let text = raw.as_str().unwrap_or_default();
    let (v, f, end) = fragments(text, formula.unwrap_or_default(), start)?;
    let text_len = text.chars().count();
    let formula_len = formula.map_or(0, |s| s.chars().count());
    let complete = end == text_len.max(formula_len);
    let mut cell = json!({ "address":address });
    if raw.is_string() {
        cell["value_fragment"] = json!(v);
        cell["value_chars"] = json!(text_len);
    } else {
        cell["value"] = raw;
    }
    if formula.is_some() {
        cell["formula_fragment"] = json!(f);
        cell["formula_chars"] = json!(formula_len);
    }

    let mut result = json!({
        "kind":"xlsx","view":"cell_text","requested_range":address,"range":address,
        "partial":true,"cell_start":start,"cell_end":end,"complete":complete,
        "next_range":null,"next_cell_start":(!complete).then_some(end),
        "sheets":[{"name":sheet,"startRow":r+1,"startColumn":c+1,"cell":cell}],
        "guidance":"Single-cell fragments. Append value_fragment and formula_fragment separately in order. Continue with the same path and next. Never overwrite the cell with a fragment.",
    });
    if !date_serials.is_empty() {
        result["sheets"][0]["date_serials"] = Value::Object(date_serials);
    }
    ensure!(
        serde_json::to_vec(&result)?.len() <= 30_000,
        "Cell metadata too large."
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scalar_windows_reassemble_both_fields_without_split_utf8_or_escaped_overflow() -> Result<()>
    {
        for (raw, expr) in [
            ("界".repeat(32767), String::new()),
            ("🍀\u{301}\t\n\"\\".repeat(4200), "REPT(A1,2)".to_owned()),
            (String::new(), "\u{1}😀".repeat(8000)),
            ("tiny".to_owned(), "台账".repeat(7800)),
        ] {
            let (mut a, mut b) = (String::new(), String::new());
            let mut offset = 0;
            while offset < raw.chars().count().max(expr.chars().count()) {
                let (left, right, next) = fragments(&raw, &expr, offset)?;
                assert!(next > offset);
                assert!(serde_json::to_vec(&(&left, &right))?.len() <= BODY + 7);
                a.push_str(&left);
                b.push_str(&right);
                offset = next;
            }
            assert!(fragments(&raw, &expr, offset).is_err());
            assert_eq!(a, raw);
            assert_eq!(b, expr);
        }
        Ok(())
    }

    #[test]
    fn huge_offset_cannot_wrap_into_the_first_fragment() {
        assert!(fragments("a", "", usize::MAX).is_err());
        assert!(fragments("", "", 0).is_err());
    }
}
