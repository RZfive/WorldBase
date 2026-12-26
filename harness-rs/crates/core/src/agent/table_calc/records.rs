//! Cross-check copied fields in a keyed list. The evidence contains row
//! numbers only. It never proposes a replacement or executes file contents.
use super::parse;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
struct Evidence {
    cells: HashSet<String>,
    lines: Vec<[usize; 2]>,
}

fn index_source(
    file: usize,
    path: &str,
    numbered: &str,
    keys: &HashMap<&str, usize>,
    evidence: &mut [Evidence],
) -> Option<()> {
    let mut matched = false;
    let mut record = |id: &str, fields: &[&str], line| {
        if let Some(&row) = keys.get(id) {
            matched = true;
            if fields.iter().any(|s| *s != id && keys.contains_key(*s)) {
                // A relationship between two listed keys can intentionally
                // transfer a field, so there is no unambiguous owner.
                return None;
            }
            let item = &mut evidence[row];
            item.cells
                .extend(fields.iter().filter(|s| **s != id).map(|s| s.to_string()));
            item.lines.push([file, line]);
        }
        Some(())
    };
    let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
    match ext.as_str() {
        "csv" | "tsv" => {
            let table = parse(path, numbered)?;
            let mut ids = table.headers.iter().enumerate().filter_map(|(i, h)| {
                ["id", "key", "code", "ref", "sku", "编号", "代码", "标识"]
                    .iter()
                    .any(|name| h.eq_ignore_ascii_case(name))
                    .then_some(i)
            });
            let key = ids.next()?;
            if ids.next().is_some() {
                return None;
            }
            for (i, row) in table.rows.iter().enumerate() {
                let fields = row.iter().map(|s| s.as_ref()).collect::<Vec<_>>();
                record(fields[key], &fields, i + 2)?;
            }
        }
        "txt" | "md" => {
            // Only plain, uniform, key-first lines. Never guess which
            // identifier owns a mention embedded in prose.
            let mut width = None;
            for (i, raw) in numbered.lines().enumerate() {
                let (number, raw) = raw.split_once('\t')?;
                if number.trim().parse::<usize>().ok()? != i + 1 || i >= 512 {
                    return None;
                }
                let fields = raw.split_whitespace().collect::<Vec<_>>();
                let Some(&key) = fields.first() else { continue };
                if !keys.contains_key(key) {
                    if fields.iter().any(|s| keys.contains_key(*s)) {
                        return None;
                    }
                    continue;
                }
                if !(2..=10).contains(&fields.len())
                    || *width.get_or_insert(fields.len()) != fields.len()
                {
                    return None;
                }
                record(key, &fields, i + 1)?;
            }
        }
        _ => return None,
    }
    matched.then_some(())
}

/// Match the first column as exact string keys. At least two other output
/// rows must support the same copying convention in the suspect column.
/// An unseen value may be derived. Multiple anomalies may indicate a
/// transformation. Neither is a reason to delay completion.
pub(in crate::agent) fn discrepancy(sources: &[(&str, &str)], rows: &[Value]) -> Option<Value> {
    if !(1..=5).contains(&sources.len()) || !(3..=128).contains(&rows.len()) {
        return None;
    }
    let width = rows.first()?.as_array()?.len();
    if !(2..=10).contains(&width) {
        return None;
    }
    let mut keys = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        let key = row[0].as_str()?;
        if row.as_array()?.len() != width
            || key.is_empty()
            || key.len() > 64
            || !key
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
            || keys.insert(key, i).is_some()
        {
            return None;
        }
    }
    let mut evidence = (0..rows.len())
        .map(|_| Evidence::default())
        .collect::<Vec<_>>();
    for (i, &(path, content)) in sources.iter().enumerate() {
        index_source(i + 1, path, content, &keys, &mut evidence)?;
    }
    if evidence.iter().any(|e| e.lines.is_empty()) {
        return None;
    }
    let mut result = None;
    for column in 1..width {
        let Some(values) = rows
            .iter()
            .map(|row| row[column].as_str())
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        let mut missing = values
            .iter()
            .enumerate()
            .filter(|(i, cell)| !evidence[*i].cells.contains(**cell));
        let Some((index, &value)) = missing.next() else {
            continue;
        };
        if missing.next().is_some()
            || value.chars().count() < 2
            || value.len() > 96
            || value.parse::<f64>().is_ok()
            || value.trim() != value
        {
            continue;
        }
        let mut owners = evidence
            .iter()
            .enumerate()
            .filter(|(_, e)| e.cells.contains(value));
        let Some((other, _)) = owners.next() else {
            continue;
        };
        if owners.next().is_some() || evidence[index].lines.len() > 12 {
            continue;
        }
        if result.is_some() {
            return None;
        }
        result = Some(json!({
            "one_based_output_row":index+1, "column":column+1,
            "value_seen_only_with_key_of_output_row":other+1,
            "sources_for_this_key_file_number_and_line":evidence[index].lines
        }));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "1\tOriginal list\n2\t007 Iris EU\n3\t7 Cora CA\n4\t70 Sam US";
    const CHANGES: &str = "1\tstatus,id,person\n2\tactive,70,Nina\n3\tactive,007,Rita";

    #[test]
    fn exact_key_evidence_distinguishes_leading_zeroes_and_superseded_values() {
        let rows = json!([
            ["70", "Nina", "US"],
            ["7", "Iris", "CA"],
            ["007", "Rita", "EU"]
        ]);
        let inputs = [("a.md", BASE), ("b.csv", CHANGES)];
        let comparison = discrepancy(&inputs, rows.as_array().unwrap()).unwrap();
        assert_eq!(comparison["one_based_output_row"], 2);
        assert_eq!(comparison["column"], 2);
        assert_eq!(comparison["value_seen_only_with_key_of_output_row"], 3);
        assert_eq!(
            comparison["sources_for_this_key_file_number_and_line"],
            json!([[1, 3]])
        );
        assert!(!comparison.to_string().contains("Iris"));
        for corrected in ["Cora", "New hire"] {
            let mut valid = rows.clone();
            valid[1][1] = json!(corrected);
            assert!(discrepancy(&inputs, valid.as_array().unwrap()).is_none());
        }
        let updated = format!("{CHANGES}\n4\tactive,7,Iris");
        assert!(discrepancy(
            &[("a.md", BASE), ("b.csv", &updated)],
            rows.as_array().unwrap()
        )
        .is_none());
    }

    #[test]
    fn skip_ambiguous_or_derived_copies() {
        let inputs = [("a.txt", BASE), ("b.csv", CHANGES)];
        for rows in [
            json!([["70", "Nina"], ["7", "Iris"], ["7", "Cora"]]),
            json!([["70", "Iris"], ["7", "Iris"], ["007", "Rita"]]),
            json!([["70", "Nina"], ["7", "Cora"], ["new", "Rita"]]),
            json!([["70", "Nina"], ["7", "Iris"], ["007"]]),
            json!([
                ["70", "Nina", "US"],
                ["7", "Iris", "US"],
                ["007", "Rita", "EU"]
            ]),
        ] {
            assert!(discrepancy(&inputs, rows.as_array().unwrap()).is_none());
        }
        let rows = json!([["70", "Nina"], ["7", "Iris"], ["007", "Rita"]]);
        for extra in [
            "\n4\tactive,70,Iris",
            "\n4\tactive,7,007",
            "\n5\tactive,7,Iris",
        ] {
            let bad = format!("{CHANGES}{extra}");
            assert!(discrepancy(
                &[("a.txt", BASE), ("b.csv", &bad)],
                rows.as_array().unwrap()
            )
            .is_none());
        }
    }
}
