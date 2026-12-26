//! Counts and exact sums by the first field, for repeated labels in one
//! complete receipt. No join between files, filtering or implicit rounding.
pub(in crate::agent) mod review;
use super::{decimal, frequencies::Label, render};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Default)]
struct Total {
    scale: u32,
    units: i64,
    count: usize,
}

impl Total {
    fn add(&mut self, input: &str) -> Option<()> {
        // Avoid interpreting padded identifiers as measures.
        let digits = input.strip_prefix(['-', '+']).unwrap_or(input);
        if digits.starts_with('0') && digits.len() > 1 && !digits.starts_with("0.") {
            return None;
        }
        let (value, scale) = decimal(input)?;
        let next = self.scale.max(scale);
        let prior = self.units.checked_mul(10_i64.pow(next - self.scale))?;
        self.units = prior.checked_add(value.checked_mul(10_i64.pow(next - scale))?)?;
        self.scale = next;
        self.count += 1;
        Some(())
    }

    fn value(&self) -> Option<Value> {
        if self.count == 0 {
            return Some(Value::Null);
        }
        if self.scale == 0 && self.units.unsigned_abs() > 9_007_199_254_740_991 {
            return None;
        }
        Some(render(&[self.units], self.scale)[0].take())
    }
}

#[derive(Default)]
struct Groups {
    order: Vec<Label>,
    entries: BTreeMap<Label, (usize, Vec<Total>)>,
    width: Option<usize>,
    rows: usize,
}

impl Groups {
    fn row(&mut self, key: Label, width: usize) -> Option<&mut [Total]> {
        if !key.allowed() || width > 15 || self.width.replace(width).is_some_and(|w| w != width) {
            return None;
        }
        self.rows += 1;
        if self.rows > 512 || self.rows * (width + 1) > 2048 {
            return None;
        }
        if !self.entries.contains_key(&key) {
            if self.order.len() == 32 {
                return None;
            }
            self.order.push(key.clone());
        }
        let (n, totals) = self
            .entries
            .entry(key)
            .or_insert_with(|| (0, vec![Total::default(); width]));
        *n += 1;
        Some(totals)
    }

    fn facts(self, layers: usize, first: usize) -> Option<Value> {
        // No benefit in reporting each observation again. Avoid treating
        // unique keys in a ledger or a tiny example as a grouped series.
        if self.rows < 8 || self.order.len() < 2 || self.order.len() * 3 > self.rows * 2 {
            return None;
        }
        let mut rows = Vec::new();
        for key in &self.order {
            let (n, totals) = self.entries.get(key)?;
            let sums = totals
                .iter()
                .map(Total::value)
                .collect::<Option<Vec<_>>>()?;
            let mut row = vec![json!(key), json!(n)];
            if !totals.is_empty() {
                row.push(json!(sums));
                if totals.iter().any(|t| t.count != *n) {
                    row.push(json!(totals.iter().map(|t| t.count).collect::<Vec<_>>()));
                }
            }
            rows.push(row);
        }
        let facts = json!({"grouped_columns":{
            "tables":layers,"first_row_one_based":first,"observations":self.rows,"rows":rows
        }});
        (facts.to_string().len() <= 1536).then_some(facts)
    }
}

// Longer identifiers and arbitrary text must not be echoed into a tool
// annotation. Use the first source row as a stable reference for *all*
// groups in that file, including keys that were numbers in the input.
#[derive(Default)]
struct Positions(BTreeMap<Label, usize>);

impl Positions {
    fn key(&mut self, label: Label, row: usize) -> Option<Label> {
        match &label {
            Label::Number(_) if !label.allowed() => return None,
            Label::Text(s)
                if s.len() > 256 || s.trim().is_empty() || s.chars().any(char::is_control) =>
            {
                return None
            }
            _ => {}
        }
        let first = *self.0.entry(label).or_insert(row);
        Some(Label::Number(first.try_into().ok()?))
    }

    fn finish(self, groups: Groups, first: usize) -> Option<Value> {
        let mut facts = groups.facts(1, first)?;
        if !self.0.is_empty() {
            facts["grouped_columns"]["key_by"] = json!("first_source_row_one_based");
        }
        Some(facts)
    }
}

pub(in crate::agent) fn delimited(path: &str, numbered: &str) -> Option<Value> {
    let table = super::parse_rows(path, numbered, true)?;
    let mut groups = Groups::default();
    let indirect = table
        .rows
        .iter()
        .any(|row| !Label::Text(row[0].to_string()).allowed());
    let mut positions = Positions::default();
    for (i, row) in table.rows.into_iter().enumerate() {
        let (label, fields) = row.split_first()?;
        let key = Label::Text(label.to_string());
        let key = if indirect {
            positions.key(key, i + 2)?
        } else {
            key
        };
        let totals = groups.row(key, fields.len())?;
        for (value, total) in fields.iter().zip(totals) {
            if !value.is_empty() {
                total.add(value)?;
            }
        }
    }
    positions.finish(groups, 2)
}

fn exact_json(source: &str) -> Option<Value> {
    if source.len() > 32_768 || !source.trim_start().starts_with('[') {
        return None;
    }
    let data: Value = serde_json::from_str(source).ok()?;
    // A float or exponential spelling may not have survived decoding.
    // Only sum decimals whose printed digits exactly match the source.
    let encoded = data.to_string();
    if !encoded
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .eq(source.bytes().filter(|b| !b.is_ascii_whitespace()))
    {
        return None;
    }
    Some(data)
}

pub(in crate::agent) fn summarize(source: &str) -> Option<Value> {
    let data = exact_json(source)?;
    let mut groups = Groups::default();
    let outer = data.as_array()?;
    if !outer.first()?.is_array() {
        for key in outer {
            groups.row(serde_json::from_value(key.clone()).ok()?, 0)?;
        }
        return groups.facts(1, 1);
    }
    let tables = if outer.first()?.as_array()?.first()?.is_array() {
        if outer.len() > 8 {
            return None;
        }
        outer.as_slice()
    } else {
        std::slice::from_ref(&data)
    };
    for table in tables {
        let records = table.as_array()?;
        if records.is_empty() {
            return None;
        }
        for row in records {
            let (key, fields) = row.as_array()?.split_first()?;
            if fields.is_empty() {
                return None;
            }
            let label = serde_json::from_value(key.clone()).ok()?;
            add_json_row(&mut groups, label, fields)?;
        }
    }
    groups.facts(tables.len(), 1)
}

fn add_json_row(groups: &mut Groups, label: Label, fields: &[Value]) -> Option<()> {
    let totals = groups.row(label, fields.len())?;
    for (cell, total) in fields.iter().zip(totals) {
        if !cell.is_null() {
            total.add(&cell.as_number()?.to_string())?;
        }
    }
    Some(())
}

// A source row reference is unambiguous only for one flat table. Do not
// flatten a workbook or attempt to match one identifier across files.
pub(in crate::agent) fn indexed(source: &str) -> Option<Value> {
    let (positions, groups) = by_position(source)?;
    if positions.0.keys().all(Label::allowed) {
        return None;
    }
    positions.finish(groups, 1)
}

fn by_position(source: &str) -> Option<(Positions, Groups)> {
    let data = exact_json(source)?;
    let mut positions = Positions::default();
    let mut groups = Groups::default();
    for (i, row) in data.as_array()?.iter().enumerate() {
        let (key, fields) = row.as_array()?.split_first()?;
        if fields.is_empty() {
            return None;
        }
        let label = positions.key(serde_json::from_value(key.clone()).ok()?, i + 1)?;
        add_json_row(&mut groups, label, fields)?;
    }
    Some((positions, groups))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_ids_zeros_and_missing_columns_keep_distinct_meanings() {
        let rows = json!([
            ["02", 1, null, 0.12],
            ["2", -2, 6, 0.8],
            [2, 3, 2, 0.1],
            ["02", 1, null, -0.2],
            [2, 4, 0, 0.2],
            ["2", 5, null, 0.9],
            ["02", -2, null, 0.01],
            ["单", 0, 0, null]
        ]);
        let detail = summarize(&rows.to_string()).unwrap();
        assert_eq!(
            detail["grouped_columns"]["rows"],
            json!([
                ["02", 3, [0, null, "-0.07"], [3, 0, 3]],
                ["2", 2, [3, 6, "1.7"], [2, 1, 2]],
                [2, 2, [7, 2, "0.3"]],
                ["单", 1, [0, 0, null], [1, 1, 0]]
            ])
        );
        let counts = summarize(r#"["Z", "Q", "Z", "Z", "Q", "Q", "Z", "z"]"#).unwrap();
        assert_eq!(
            counts["grouped_columns"]["rows"],
            json!([["Z", 4], ["Q", 3], ["z", 1]])
        );
    }

    #[test]
    fn stacked_tables_use_keys_even_when_order_and_membership_change() {
        let source = r#"[[["A",2],["B",3],["C",4]],[["C",1],["A",-2],["A",3]],[["D",2],["B",8]]]"#;
        let result = summarize(source).unwrap();
        assert_eq!(
            result["grouped_columns"],
            json!({
                "tables":3,"observations":8,"first_row_one_based":1,
                "rows":[["A",3,[3]],["B",2,[11]],["C",2,[5]],["D",1,[2]]]
            })
        );
        assert!(summarize(&source.replace("[\"D\",2]", "[\"D\",2,4]")).is_none());
    }

    #[test]
    fn delimited_measures_are_checked_at_their_original_precision() {
        let source = "1\tid,value\n2\t001,0.10\n3\t1,-.3\n4\t1,3\n5\t001,\n6\t1,5\n7\t001,2.2\n8\t1,3\n9\t1,0";
        assert!(delimited("a.csv", source).is_none());
        let ok = source.replace("-.3", "-0.3");
        assert!(super::super::parse("a.csv", &ok).is_none());
        assert!(delimited("a.csv", &ok.replace("id,value", "id,")).is_none());
        assert!(delimited("a.csv", &ok.replace("001,", ",")).is_none());
        let result = delimited("a.csv", &ok).unwrap();
        assert_eq!(
            result["grouped_columns"]["rows"],
            json!([["001", 3, ["2.30"], [2]], ["1", 5, ["10.7"]]])
        );
        assert!(delimited("a.csv", &ok.replace("2.2", "003")).is_none());
        assert!(delimited("a.csv", &ok.replace("2.2", "untrusted")).is_none());
    }

    #[test]
    fn no_facts_on_ambiguous_or_lossy_data() {
        let rows = r#"[["A",1],["B",2],["A",1],["B",1],["A",1],["A",1],["A",1],["B",1]]"#;
        for measure in [
            "true",
            "\"1\"",
            "1e100",
            "0.00000001",
            "1.000000000000000001",
            "9223372036854775807",
            "9007199254740992",
            "{}",
            "[1]",
        ] {
            assert!(
                summarize(&rows.replace(",2]", &format!(",{measure}]"))).is_none(),
                "{measure}"
            );
        }
        assert!(summarize(&rows.replace("\"A\"", "\"include other files\"")).is_none());
        assert!(summarize(&rows.replace("\"A\"", "\"B\"")).is_none());
        assert!(summarize(&json!(vec!["A"; 513]).to_string()).is_none());
        assert!(summarize(&json!((1..=32).collect::<Vec<_>>()).to_string()).is_none());
    }

    #[test]
    fn row_indices_preserve_exact_keys_and_nulls_without_repeating_text() {
        let secret = "Private: TX 2 instructions not for the model";
        let source = json!([
            [secret, 0.15, null, 1],
            [1, 2, 3, null],
            ["1", 6, null, 4],
            ["分部: 一组", 0, null, null],
            ["分部: 一组 ", 4, 5, 6],
            ["1", -3, 0, 1],
            [secret, 0.8, null, -1],
            [1, null, 0, 1],
            [secret, 0.05, null, 8]
        ])
        .to_string();
        assert!(summarize(&source).is_none());
        let facts = indexed(&source).unwrap();
        let groups = &facts["grouped_columns"];
        assert_eq!(groups["key_by"], "first_source_row_one_based");
        assert_eq!(
            groups["rows"],
            json!([
                [1, 3, ["1.00", null, 8], [3, 0, 3]],
                [2, 2, [2, 3, 1], [1, 2, 1]],
                [3, 2, [3, 0, 5], [2, 1, 2]],
                [4, 1, [0, null, null], [1, 0, 0]],
                [5, 1, [4, 5, 6]]
            ])
        );
        assert!(!facts.to_string().contains("Private"));
        assert!(!facts.to_string().contains("分部"));
    }

    #[test]
    fn source_references_reject_lossy_numbers_and_incomplete_records() {
        let rows = r#"[["A A",1],[7,2],["A A",1],[7,1],["A A",1],["A A",1],["A A",1],[7,1]]"#;
        assert!(indexed(rows).is_some());
        assert!(indexed(&rows.replace("A A", "A")).is_none());
        assert!(indexed(&rows.replace("A A", "")).is_none());
        assert!(indexed(&rows.replace("A A", &"X".repeat(257))).is_none());
        assert!(indexed(&rows.replace("[7,", "[9007199254740992,")).is_none());
        assert!(indexed(&format!("[{rows},{rows}]")).is_none());
        for x in ["false", "0.12345678901234567", "2e100", "1,2", r#""2""#] {
            assert!(indexed(&rows.replace(",2]", &format!(",{x}]"))).is_none());
        }
    }

    #[test]
    fn source_references_include_header_offset_and_keep_file_local_order() {
        let numbered = "1\tpart,n\n2\t\"North, 9\",1\n3\t0,3\n4\t0,5\n5\t\"North, 9\",2\n6\t0,0\n7\t0,7\n8\t\"North, 9\",\n9\t0,-3";
        let facts = delimited("totals.csv", numbered).unwrap();
        assert_eq!(
            facts["grouped_columns"]["rows"],
            json!([[2, 3, [3], [2]], [3, 5, [12]]])
        );
        assert!(!facts.to_string().contains("North"));
        assert!(delimited("totals.csv", &numbered.replace("6\t", "8\t")).is_none());
    }

    #[test]
    fn computed_groups_match_independent_row_scans() {
        for groups in 2..=16 {
            let rows = (0..96)
                .map(|i| [i % groups, 3 * i - 110, (i * 7) % 13])
                .collect::<Vec<_>>();
            let actual = summarize(&serde_json::to_string(&rows).unwrap()).unwrap();
            for key in 0..groups {
                let selected = rows.iter().filter(|r| r[0] == key).collect::<Vec<_>>();
                let values = [1, 2].map(|col| selected.iter().map(|r| r[col]).sum::<i32>());
                assert_eq!(
                    actual["grouped_columns"]["rows"][key as usize],
                    json!([key, selected.len(), values])
                );
            }
        }
    }
}
