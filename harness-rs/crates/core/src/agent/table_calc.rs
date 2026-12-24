//! Small, lossless integer groupings for complete, numbered table receipts.
//! No expressions, file access, or assumptions about the sign or meaning of a
//! column. The caller owns permission checks and read freshness.
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

struct Table<'a> {
    path: &'a str,
    headers: Vec<&'a str>,
    rows: Vec<Vec<&'a str>>,
}

fn parse<'a>(path: &'a str, content: &'a str) -> Option<Table<'a>> {
    // Restrict the fast path to rectangular, unquoted CSV/TSV. Never try
    // to recover a truncated line or silently drop an unsupported record.
    if content.len() > 32_768 || content.contains('"') || path.len() > 256 {
        return None;
    }
    let separator = match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "csv" => ',',
        "tsv" => '\t',
        _ => return None,
    };
    let mut rows = content.lines().enumerate().map(|(i, line)| {
        let (n, data) = line.split_once('\t')?;
        if n.trim().parse::<usize>().ok()? != i + 1 {
            return None;
        }
        let fields: Vec<_> = data.split(separator).take(11).collect();
        if fields.iter().any(|f| {
            f.is_empty() || f.len() > 96 || f.trim() != *f || f.chars().any(char::is_control)
        }) {
            return None;
        }
        Some(fields)
    });
    let headers = rows.next()??;
    if !(2..=10).contains(&headers.len())
        || headers.iter().collect::<HashSet<_>>().len() != headers.len()
    {
        return None;
    }
    let rows = rows.take(513).collect::<Option<Vec<_>>>()?;
    if !(1..=512).contains(&rows.len()) || rows.iter().any(|r| r.len() != headers.len()) {
        return None;
    }
    Some(Table {
        path,
        headers,
        rows,
    })
}

// Find candidate foreign keys by exact string equality only. Leading zeros
// in IDs are significant. Every child row must match one unique base row.
fn matched_columns(
    other: &Table<'_>,
    measure: usize,
    keys: &BTreeMap<&str, Vec<&str>>,
) -> Option<Vec<usize>> {
    let columns: Vec<_> = (0..other.headers.len())
        .filter(|&c| c != measure && other.rows.iter().all(|r| keys.contains_key(r[c])))
        .collect();
    (1..=2).contains(&columns.len()).then_some(columns)
}

fn group<'a>(row: &[&'a str], fields: &[usize]) -> Vec<&'a str> {
    fields.iter().map(|&i| row[i]).collect()
}

// For a parent with two independent child measures, expose *all* four
// possible sign combinations. Do not infer financial semantics from names
// or execute expressions. Compute rollups before narrowing back to i64.
fn balances(dimensions: &[&str], groups: &BTreeMap<Vec<&str>, Vec<i64>>) -> Option<Value> {
    if dimensions.len() != 2 || groups.len() > 12 {
        return None;
    }
    let mut detail = Vec::new();
    let mut totals = BTreeMap::<&str, [i128; 4]>::new();
    let narrow = |values: [i128; 4]| -> Option<Vec<i64>> {
        values.into_iter().map(|n| i64::try_from(n).ok()).collect()
    };
    for (group, sums) in groups {
        let a = i128::from(sums[0]);
        let b = i128::from(sums.get(1).copied().unwrap_or_default());
        let c = i128::from(sums.get(2).copied().unwrap_or_default());
        let values = [a + b + c, a + b - c, a - b + c, a - b - c];
        detail.push(json!([group, narrow(values)?]));
        for (total, value) in totals.entry(group[0]).or_default().iter_mut().zip(values) {
            *total += value;
        }
    }
    let mut rollup = Vec::new();
    for (label, values) in totals {
        rollup.push(json!([label, narrow(values)?]));
    }
    Some(json!({
        "formulas_in_sum_columns_order":["A+B+C","A+B-C","A-B+C","A-B-C"],
        "detail":detail, "all_rows_by":dimensions[0], "all_rows":rollup,
        "note":"These are alternatives. Select the formula and the scope per group from the user request. All_rows includes every state."
    }))
}

fn aggregate(tables: &[Table<'_>], amounts: &[usize], base: usize, key: usize) -> Option<Value> {
    let primary = &tables[base];
    let mut dimensions: Vec<_> = (0..primary.headers.len())
        .filter(|&c| c != amounts[base] && c != key)
        .collect();
    if dimensions.is_empty() {
        dimensions.push(key);
    }
    let mut keys = BTreeMap::new();
    let mut totals = BTreeMap::new();
    for row in &primary.rows {
        let bucket = group(row, &dimensions);
        if keys.insert(row[key], bucket.clone()).is_some() {
            return None;
        }
        let sum = totals.entry(bucket).or_insert_with(|| vec![0_i64]);
        sum[0] = sum[0].checked_add(row[amounts[base]].parse().ok()?)?;
        if totals.len() > 32 {
            return None;
        }
    }

    // Sum each child independently. A conventional join before aggregation
    // multiplies amounts when multiple tables have multiple rows per key.
    let mut columns = vec![json!([primary.path, primary.headers[key]])];
    for (i, table) in tables.iter().enumerate().filter(|(i, _)| *i != base) {
        let joins = matched_columns(table, amounts[i], &keys)?;
        let filters: Vec<_> = (0..table.headers.len())
            .filter(|&c| c != amounts[i] && !joins.contains(&c))
            .collect();
        let mut indices = BTreeMap::new();
        for row in &table.rows {
            let amount = row[amounts[i]].parse::<i64>().ok()?;
            let values = group(row, &filters);
            for &join in &joins {
                let idx = *indices.entry((join, values.clone())).or_insert_with(|| {
                    let mut label = vec![json!(table.path), json!(table.headers[join])];
                    if !filters.is_empty() {
                        let filter: BTreeMap<_, _> = group(&table.headers, &filters)
                            .into_iter()
                            .zip(&values)
                            .collect();
                        label.push(json!(filter));
                    }
                    columns.push(Value::Array(label));
                    columns.len() - 1
                });
                if columns.len() > 16 {
                    return None;
                }
                let sums = totals.get_mut(keys.get(row[join])?)?;
                sums.resize(columns.len(), 0);
                sums[idx] = sums[idx].checked_add(amount)?;
            }
        }
    }
    let group_headers = group(&primary.headers, &dimensions);
    let checks = if tables.len() == 3 && columns.len() == 3 {
        balances(&group_headers, &totals)
    } else {
        None
    };
    let rows: Vec<_> = totals
        .into_iter()
        .map(|(bucket, mut sums)| {
            sums.resize(columns.len(), 0);
            json!([bucket, sums])
        })
        .collect();
    let mut facts = json!({
        "measure":primary.headers[amounts[base]],
        "group_by":group_headers,
        "sum_columns":columns,
        "rows":rows,
        "note":"Candidate exact matches. Each column is [file,key,optional filters] matched to the first key. Rows are [group,independent sums]. Verify keys, filters and signs against the request."
    });
    if let Some(checks) = checks {
        facts["balance_checks"] = checks;
        if facts.to_string().len() > 3072 {
            facts.as_object_mut()?.remove("balance_checks");
        }
    }
    (facts.to_string().len() <= 3072).then_some(facts)
}

pub(super) fn calculate(sources: &[(&str, &str)]) -> Option<Value> {
    if !(2..=6).contains(&sources.len())
        || sources.iter().any(|(path, _)| path.len() > 256)
        || sources.iter().map(|s| s.0).collect::<HashSet<_>>().len() != sources.len()
    {
        return None;
    }
    let tables = sources
        .iter()
        .map(|&(p, s)| parse(p, s))
        .collect::<Option<Vec<_>>>()?;
    let mut answer = None;
    for name in &tables[0].headers {
        let Some(amounts) = tables
            .iter()
            .map(|t| {
                let m = t.headers.iter().position(|h| h == name)?;
                t.rows
                    .iter()
                    .all(|r| r[m].parse::<i64>().is_ok())
                    .then_some(m)
            })
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        for (i, table) in tables.iter().enumerate() {
            for k in 0..table.headers.len() {
                if k == amounts[i] {
                    continue;
                }
                if let Some(facts) = aggregate(&tables, &amounts, i, k) {
                    // Multiple orientations or measures could change which
                    // dimensions are collapsed. Leave those to the reader.
                    if answer.is_some() {
                        return None;
                    }
                    answer = Some(facts);
                }
            }
        }
    }
    answer
}

/// Exact foreign-key view of two small tables. The earlier key must be
/// unique, and every later first-cell value must match. Keep all matching
/// rows, including differing states, without choosing a winner.
pub(super) fn link(left: (&str, &str), right: (&str, &str)) -> Option<Value> {
    let l = parse(left.0, left.1)?;
    let r = parse(right.0, right.1)?;
    if l.rows.len() > 24 || r.rows.len() > 24 || l.path == r.path {
        return None;
    }
    let key = l.headers.iter().position(|name| name == &r.headers[0])?;
    if key == 0 {
        return None;
    }
    let mut index = BTreeMap::new();
    for (n, row) in l.rows.iter().enumerate() {
        let id = row[key];
        if id.len() < 2 || !id.bytes().any(|b| b.is_ascii_digit()) || index.insert(id, n).is_some()
        {
            return None;
        }
    }
    let mut groups = vec![Vec::new(); l.rows.len()];
    for row in &r.rows {
        groups[*index.get(row[0])?].push(row);
    }
    let pairs: Vec<_> = l.rows.iter().zip(groups).collect();
    let facts = json!({"left":[l.path,l.headers],"right":[r.path,r.headers],"key":r.headers[0],
        "pairs":pairs,"note":"Each left row and all right matches by exact key. Check states and exclusions before selecting a record."});
    (facts.to_string().len() <= 1536).then_some(facts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_choices_roll_up_each_subgroup_once_and_reject_overflow() {
        let groups = BTreeMap::from([
            (vec!["X", "a"], vec![17, 3, 5]),
            (vec!["X", "b"], vec![8, -1]),
            (vec!["Y", "b"], vec![7]),
        ]);
        let checks = balances(&["type", "state"], &groups).unwrap();
        assert_eq!(checks["detail"][0][1], json!([25, 15, 19, 9]));
        assert_eq!(
            checks["all_rows"],
            json!([["X", [32, 22, 28, 18]], ["Y", [7, 7, 7, 7]]])
        );
        assert!(balances(
            &["type", "state"],
            &BTreeMap::from([(vec!["X", "a"], vec![i64::MAX, 1])])
        )
        .is_none());
    }

    #[test]
    fn links_preserve_every_status_and_refuse_ambiguous_keys() {
        let left = ("base.csv", "1\titem,tag\n2\ta,Z1\n3\tb,Z2");
        let right = ("history.csv", "1\ttag,state\n2\tZ1,current\n3\tZ1,old");
        let v = link(left, right).unwrap();
        assert_eq!(v["pairs"][0][1], json!([["Z1", "current"], ["Z1", "old"]]));
        assert_eq!(v["pairs"][1][1], json!([]));
        assert!(link(("other.csv", "1\titem,tag\n2\ta,Z1\n3\tb,Z1"), right).is_none());
        assert!(link(left, ("other.csv", "1\ttag,state\n2\tZ3,extra")).is_none());
    }

    #[test]
    fn keep_parent_groups_and_sum_each_child_without_fanout() {
        let facts = calculate(&[
            ("plus.tsv", "1\tline\tcount\n2\t01\t7\n3\t01\t-2\n4\t1\t3"),
            ("items.CSV", "   1\tteam,id,phase,count\r\n   2\tA,01,open,40\r\n   3\tA,1,open,30\r\n   4\tB,2,open,15\r\n   5\tA,3,closed,-1\r\n"),
            ("minus.csv", "1\tcount,item\n2\t2,01\n3\t9,01\n4\t4,3"),
        ]).unwrap();
        assert_eq!(facts["group_by"], json!(["team", "phase"]));
        assert_eq!(facts["measure"], "count");
        assert_eq!(
            facts["sum_columns"],
            json!([
                ["items.CSV", "id"],
                ["plus.tsv", "line"],
                ["minus.csv", "item"]
            ])
        );
        assert_eq!(
            facts["rows"],
            json!([
                [["A", "closed"], [-1, 0, 4]],
                [["A", "open"], [70, 8, 11]],
                [["B", "open"], [15, 0, 0]]
            ])
        );
    }

    #[test]
    fn partition_incoming_and_outgoing_sums_by_observed_state() {
        let facts = calculate(&[
            ("seed.csv","1\tsite,units\n2\tA,20\n3\tB,30\n4\tC,15"),
            ("flow.csv","1\tfrom,to,units,state\n2\tA,B,6,posted\n3\tA,C,2,pending\n4\tA,C,1,posted\n5\tC,A,3,posted")
        ]).unwrap();
        assert_eq!(
            facts["sum_columns"],
            json!([
                ["seed.csv","site"],
                ["flow.csv","from",{"state":"posted"}],["flow.csv","to",{"state":"posted"}],
                ["flow.csv","from",{"state":"pending"}],["flow.csv","to",{"state":"pending"}]
            ])
        );
        assert_eq!(
            facts["rows"],
            json!([
                [["A"], [20, 7, 3, 2, 0]],
                [["B"], [30, 0, 6, 0, 0]],
                [["C"], [15, 3, 1, 0, 2]]
            ])
        );
    }

    #[test]
    fn refuse_ambiguous_partial_unsupported_and_unsafe_calculations() {
        let base = ("b.csv", "1\tgroup,key,n\n2\tg,01,5\n3\tg,02,6");
        for text in [
            "1\tk,n\n2\t01,1\n3\t02,2", // either side could be the parent
            "1\tk,n\n2\t01,1\n3\t2,2",  // 2 != 02
            "1\tk,n\n2\t01,1\n4\t01,2",
            "1\tk,n\n2\t01,1\n3\t01,2.5",
            "1\tk,n\n2\t01,1\n3\t01,",
            "1\tk,n\n2\t01,1\n3\t01,2,x",
            "1\tk,n\n2\t01,1\n3\t01,\"2\"",
            "1\tk,k,n\n2\t01,01,1\n3\t01,01,2",
            "1\tk,n\n2\t01,1\n3\t01,9223372036854775807",
            "1\tk,n\n2\t01,-1\n3\t01,-9223372036854775808",
        ] {
            assert!(calculate(&[base, ("x.csv", text)]).is_none(), "{text}");
        }
        let child = ("x.csv", "1\tk,n\n2\t01,3\n3\t01,2");
        assert!(calculate(&[child, ("y.csv", "1\tk,n\n2\t01,3\n3\t01,4")]).is_none());
        assert!(calculate(&[base, child, child]).is_none());
        assert!(calculate(&[base]).is_none());
        let mut many = "1\tk,n".to_string();
        for i in 2..=514 {
            many.push_str(&format!("\n{i}\t01,4"));
        }
        assert!(calculate(&[base, ("x.csv", &many)]).is_none());
    }
}
