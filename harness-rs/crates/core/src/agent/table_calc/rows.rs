//! A consistency check for integer series, never a choice of business logic.
//! Compare all but one row before suggesting review. Never substitute computed
//! values, run source expressions or put user-controlled labels in advice.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const MAX_ROWS: usize = 256;
type Op = fn(i64, i64) -> Option<i64>;

struct Audit {
    saved: Vec<i64>,
    mismatch: Option<Value>,
}

impl Audit {
    // None stops inference: a fully consistent or a second plausible rule
    // rules out a unique discrepancy. Overflow disqualifies only that rule.
    fn try_rule(
        &mut self,
        values: impl Iterator<Item = Option<i64>>,
        explain: impl FnOnce() -> Value,
    ) -> Option<()> {
        let mut outlier = None;
        for (index, (candidate, &actual)) in values.zip(&self.saved).enumerate() {
            let Some(candidate) = candidate else {
                return Some(());
            };
            if candidate != actual {
                if outlier.is_some() {
                    return Some(());
                }
                outlier = Some((index, candidate, actual));
            }
        }
        let (index, predicted, actual) = outlier?;
        if self.mismatch.is_some() {
            return None;
        }
        self.mismatch = Some(json!({
            "rule": explain(), "supporting_rows": self.saved.len() - 1,
            "row_with_header": index + 2, "output_index_zero_based": index,
            "by_rule": predicted, "saved": actual
        }));
        Some(())
    }
}

fn matrix(path: &str, original: &str, numbered: &str, n: usize) -> Option<Vec<Vec<Value>>> {
    if original.len() > 32768 {
        return None;
    }
    if !path.to_ascii_lowercase().ends_with(".json") {
        let table = super::parse(path, numbered)?;
        if table.rows.len() != n {
            return None;
        }
        return Some(
            table
                .rows
                .into_iter()
                .map(|row| {
                    row.into_iter()
                        .map(|s| {
                            // Preserve identifiers such as 01, +1 and -0 as distinct strings.
                            match s.parse::<i64>() {
                                Ok(v) if v.to_string() == s => Value::from(v),
                                _ => Value::from(s.into_owned()),
                            }
                        })
                        .collect()
                })
                .collect(),
        );
    }
    let rows: Vec<Vec<Value>> = serde_json::from_str(original).ok()?;
    let (header, data) = rows.split_first()?;
    if data.len() != n
        || !(2..=10).contains(&header.len())
        || data.iter().any(|row| row.len() != header.len())
        || !header
            .iter()
            .all(|h| h.as_str().is_some_and(|s| !s.trim().is_empty()))
        || header
            .iter()
            .map(Value::as_str)
            .collect::<HashSet<_>>()
            .len()
            != header.len()
    {
        return None;
    }
    Some(rows.into_iter().skip(1).collect())
}

pub(in crate::agent) fn discrepancy(
    path: &str,
    original: &str,
    numbered: &str,
    output: &[Value],
) -> Option<Value> {
    if !(8..=MAX_ROWS).contains(&output.len()) {
        return None;
    }
    let saved: Vec<i64> = output.iter().map(Value::as_i64).collect::<Option<_>>()?;
    if saved.iter().collect::<HashSet<_>>().len() < 4 {
        return None;
    }
    let rows = matrix(path, original, numbered, saved.len())?;
    let mut audit = Audit {
        saved,
        mismatch: None,
    };
    let mut measures = Vec::new();
    let mut groups = Vec::new();
    for col in 0..rows[0].len() {
        if let Some(numbers) = rows
            .iter()
            .map(|r| r[col].as_i64())
            .collect::<Option<Vec<_>>>()
        {
            // An exact projection of a source column is a plausible result,
            // even if two other columns follow a near-perfect relationship.
            if numbers == audit.saved {
                return None;
            }
            measures.push((col, numbers));
        }
        let mut ids = HashMap::new();
        let mut index = Vec::new();
        for row in &rows {
            let value = &row[col];
            if !value.is_i64()
                && !value
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.len() <= 96)
            {
                break;
            }
            let next = ids.len();
            index.push(*ids.entry(value.to_string()).or_insert(next));
        }
        if index.len() == rows.len() && (2..=rows.len() - 2).contains(&ids.len()) {
            groups.push((col, index, ids.len()));
        }
    }
    let operations: [(&str, Op); 3] = [
        ("+", i64::checked_add),
        ("-", i64::checked_sub),
        ("*", i64::checked_mul),
    ];
    for (a, left) in &measures {
        for (b, right) in &measures {
            if a == b {
                continue;
            }
            for (symbol, op) in operations {
                if a < b || symbol == "-" {
                    audit.try_rule(left.iter().zip(right).map(|(&x, &y)| op(x, y)), || {
                        json!({
                            "columns_1_based": [a+1,b+1], "operation": symbol
                        })
                    })?;
                }
                if symbol == "*" {
                    continue;
                }
                for (key, ids, count) in &groups {
                    if key == a || key == b {
                        continue;
                    }
                    let mut balances = vec![None; *count];
                    let values = ids.iter().enumerate().map(|(i, &id)| {
                        let balance = balances[id].get_or_insert(left[i]);
                        *balance = op(*balance, right[i])?;
                        Some(*balance)
                    });
                    audit.try_rule(values, || {
                        json!({
                            "group_by_column":key+1, "first_value_column":a+1,
                            "operation":symbol, "running_sum_column":b+1, "columns_1_based":true
                        })
                    })?;
                }
            }
        }
    }
    audit.mismatch
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locates_one_outlier_in_interleaved_running_sums_with_returns() {
        let data = r#"[["key","opening","delta"],["01",40,1],["1",30,2],["X",70,-4],
          ["1",10,6],["01",6,3],["X",70,8],["Y",23,10],["1",30,-12]]"#;
        let check =
            |values: &[i64]| discrepancy("input.json", data, "", json!(values).as_array().unwrap());
        assert!(check(&[41, 32, 66, 38, 44, 74, 33, 26]).is_none());
        let issue = check(&[41, 32, 66, 38, 45, 74, 33, 26]).unwrap();
        assert_eq!(issue["row_with_header"], 6);
        assert_eq!(issue["by_rule"], 44);
        assert_eq!(issue["saved"], 45);
        assert_eq!(issue["rule"]["operation"], "+");
        assert!(!issue.to_string().contains("01"));
        assert!(check(&[41, 32, 66, 38, 45, 74, 34, 26]).is_none());
        assert!(check(&[41, 32, 66, 38, 45, 74, 33]).is_none());
        assert!(check(&[3; 8]).is_none());
        let issue = check(&[39, 28, 74, 22, 36, 66, 12, 34]).unwrap();
        assert_eq!(issue["by_rule"], 13);
    }

    #[test]
    fn supports_plain_column_arithmetic_and_rejects_ambiguous_or_lossy_inputs() {
        let output = json!([3, 6, 9, 12, 14, 18, 21, 24]);
        let test = |csv: &str| {
            let numbered = csv
                .lines()
                .enumerate()
                .map(|(i, line)| format!("{}\t{line}", i + 1))
                .collect::<Vec<_>>()
                .join("\n");
            discrepancy("input.csv", csv, &numbered, output.as_array().unwrap())
        };
        let rows = "a,b\n1,3\n2,3\n3,3\n4,3\n5,3\n6,3\n7,3\n8,3";
        assert_eq!(test(rows).unwrap()["by_rule"], 15);
        assert!(test(&rows.replace("5,3", "05,3")).is_none());
        assert!(test(&rows.replace("5,3", "9223372036854775807,3")).is_none());
        let ambiguous = "a,b,c\n1,3,3\n2,3,3\n3,3,3\n4,3,3\n5,3,3\n6,3,3\n7,3,3\n8,3,3";
        assert!(test(ambiguous).is_none());
        let copied = "a,b,c\n1,3,3\n2,3,6\n3,3,9\n4,3,12\n5,3,14\n6,3,18\n7,3,21\n8,3,24";
        assert!(test(copied).is_none());
    }
}
