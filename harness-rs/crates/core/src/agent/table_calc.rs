//! Small, lossless fixed-point groupings for complete, numbered table receipts.
//! No expressions, file access, or assumptions about the sign or meaning of a
//! column. The caller owns permission checks and read freshness.
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};

pub(super) mod coverage;
pub(super) mod cross_refs;
pub(super) mod frequencies;
pub(super) mod grouped;
pub(super) mod identifiers;
mod intervals;
pub(super) mod partitions;
pub(super) mod rates;
pub(super) mod records;
pub(super) mod revisions;
pub(super) mod rows;
pub(super) mod sparse;
pub(super) mod timeline;

struct Table<'a> {
    path: &'a str,
    headers: Vec<Cow<'a, str>>,
    rows: Vec<Vec<Cow<'a, str>>>,
}

// A record must fit one numbered line. Decode doubled quotes only inside
// a quoted cell. Never trim, concatenate lines, or repair a malformed field.
fn fields(mut line: &str, separator: char, empty_measures: bool) -> Option<Vec<Cow<'_, str>>> {
    let mut cells = Vec::new();
    loop {
        if cells.len() == 10 {
            return None;
        }
        let (cell, rest) = if let Some(body) = line.strip_prefix('"') {
            let mut end = 0;
            loop {
                end += body[end..].find('"')?;
                if end > 192 {
                    return None;
                }
                if body.as_bytes().get(end + 1) != Some(&b'"') {
                    break;
                }
                end += 2;
            }
            let raw = &body[..end];
            let cell = if raw.contains('"') {
                Cow::Owned(raw.replace("\"\"", "\""))
            } else {
                Cow::Borrowed(raw)
            };
            (cell, &body[end + 1..])
        } else {
            let (raw, rest) = line.split_at(line.find(separator).unwrap_or(line.len()));
            if raw.contains('"') {
                return None;
            }
            (Cow::Borrowed(raw), rest)
        };
        if (cell.is_empty() && (!empty_measures || cells.is_empty()))
            || cell.len() > 96
            || cell.trim() != cell
            || cell.chars().any(|c| c.is_control() && c != separator)
        {
            return None;
        }
        cells.push(cell);
        if rest.is_empty() {
            return Some(cells);
        }
        line = rest.strip_prefix(separator)?;
    }
}

fn parse<'a>(path: &'a str, content: &'a str) -> Option<Table<'a>> {
    parse_rows(path, content, false)
}

// Only the per-column summary tracks the count of nonblank measurements.
// Existing joins, balances and links require every field to be present.
fn parse_rows<'a>(path: &'a str, content: &'a str, empty_measures: bool) -> Option<Table<'a>> {
    if content.len() > 32_768 || path.len() > 256 {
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
        let data = if i == 0 {
            data.strip_prefix('\u{feff}').unwrap_or(data)
        } else {
            data
        };
        fields(data, separator, empty_measures && i > 0)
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
        .filter(|&c| c != measure && other.rows.iter().all(|r| keys.contains_key(r[c].as_ref())))
        .collect();
    (1..=2).contains(&columns.len()).then_some(columns)
}

fn group<'a>(row: &'a [Cow<'_, str>], fields: &[usize]) -> Vec<&'a str> {
    fields.iter().map(|&i| row[i].as_ref()).collect()
}

// Parse decimal digits exactly. Keep a common scale per measure across
// tables, so 1, 1.2 and 1.03 can be added without rounding or guessing units.
fn decimal(text: &str) -> Option<(i64, u32)> {
    let Some((whole, fraction)) = text.split_once('.') else {
        return Some((text.parse().ok()?, 0));
    };
    if !(1..=6).contains(&fraction.len()) || !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let scale = fraction.len() as u32;
    let frac = fraction.parse::<i64>().ok()?;
    let units = whole.parse::<i64>().ok()?.checked_mul(10_i64.pow(scale))?;
    let signed = if whole.starts_with('-') { -frac } else { frac };
    Some((units.checked_add(signed)?, scale))
}

struct Measure {
    index: usize,
    units: Vec<i64>,
}

fn measures(tables: &[Table<'_>], name: &str) -> Option<(Vec<Measure>, u32)> {
    let mut scale = 0;
    let mut columns = Vec::new();
    for table in tables {
        let index = table.headers.iter().position(|h| h == name)?;
        let mut values = Vec::with_capacity(table.rows.len());
        for row in &table.rows {
            let (units, digits) = decimal(&row[index])?;
            scale = scale.max(digits);
            values.push((units, digits));
        }
        columns.push((index, values));
    }
    let mut measures = Vec::new();
    for (index, values) in columns {
        let units = values
            .into_iter()
            .map(|(n, digits)| n.checked_mul(10_i64.pow(scale - digits)))
            .collect::<Option<_>>()?;
        measures.push(Measure { index, units });
    }
    Some((measures, scale))
}

// JSON numbers may lose decimal precision when read as doubles. Emit fixed
// decimal strings for fractional measures, leaving integer receipts unchanged.
fn render(values: &[i64], scale: u32) -> Value {
    if scale == 0 {
        return json!(values);
    }
    let factor = 10_u64.pow(scale);
    let width = scale as usize;
    Value::Array(
        values
            .iter()
            .map(|&n| {
                let sign = if n < 0 { "-" } else { "" };
                let magnitude = n.unsigned_abs();
                Value::String(format!(
                    "{sign}{}.{:0width$}",
                    magnitude / factor,
                    magnitude % factor
                ))
            })
            .collect(),
    )
}

// For a parent with two independent child measures, expose *all* four
// possible sign combinations. Do not infer financial semantics from names
// or execute expressions. Compute rollups before narrowing back to i64.
fn balances(
    dimensions: &[&str],
    groups: &BTreeMap<Vec<&str>, Vec<i64>>,
    scale: u32,
) -> Option<Value> {
    if dimensions.len() != 2 || groups.len() > 12 {
        return None;
    }
    let mut detail = Vec::new();
    let mut totals = BTreeMap::<&str, [i128; 4]>::new();
    let narrow = |values: [i128; 4]| -> Option<Value> {
        let units = values
            .into_iter()
            .map(|n| i64::try_from(n).ok())
            .collect::<Option<Vec<_>>>()?;
        Some(render(&units, scale))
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

fn aggregate(
    tables: &[Table<'_>],
    amounts: &[Measure],
    scale: u32,
    base: usize,
    key: usize,
) -> Option<Value> {
    let primary = &tables[base];
    let mut dimensions: Vec<_> = (0..primary.headers.len())
        .filter(|&c| c != amounts[base].index && c != key)
        .collect();
    if dimensions.is_empty() {
        dimensions.push(key);
    }
    let mut keys = BTreeMap::new();
    let mut totals = BTreeMap::new();
    for (row, &amount) in primary.rows.iter().zip(&amounts[base].units) {
        let bucket = group(row, &dimensions);
        if keys.insert(row[key].as_ref(), bucket.clone()).is_some() {
            return None;
        }
        let sum = totals.entry(bucket).or_insert_with(|| vec![0_i64]);
        sum[0] = sum[0].checked_add(amount)?;
        if totals.len() > 32 {
            return None;
        }
    }

    // Sum each child independently. A conventional join before aggregation
    // multiplies amounts when multiple tables have multiple rows per key.
    let mut columns = vec![json!([primary.path, primary.headers[key]])];
    for (i, table) in tables.iter().enumerate().filter(|(i, _)| *i != base) {
        let joins = matched_columns(table, amounts[i].index, &keys)?;
        let filters: Vec<_> = (0..table.headers.len())
            .filter(|&c| c != amounts[i].index && !joins.contains(&c))
            .collect();
        let mut indices = BTreeMap::new();
        for (row, &amount) in table.rows.iter().zip(&amounts[i].units) {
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
                let sums = totals.get_mut(keys.get(row[join].as_ref())?)?;
                sums.resize(columns.len(), 0);
                sums[idx] = sums[idx].checked_add(amount)?;
            }
        }
    }
    let group_headers = group(&primary.headers, &dimensions);
    let checks = if tables.len() == 3 && columns.len() == 3 {
        balances(&group_headers, &totals, scale)
    } else {
        None
    };
    let rows: Vec<_> = totals
        .into_iter()
        .map(|(bucket, mut sums)| {
            sums.resize(columns.len(), 0);
            json!([bucket, render(&sums, scale)])
        })
        .collect();
    let mut facts = json!({
        "measure":primary.headers[amounts[base].index],
        "group_by":group_headers,
        "sum_columns":columns,
        "rows":rows,
        "note":"Computed from complete tables by exact key. Columns: [file,key,optional filters]. Rows: [group,independent sums]. Verify join, scope, units and signs. If they match, use these sums directly."
    });
    if let Some(checks) = checks {
        facts["balance_checks"] = checks;
        if facts.to_string().len() > 3072 {
            facts.as_object_mut()?.remove("balance_checks");
        }
    }
    Some(facts)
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
    if let Some(intervals) = intervals::summarize(&tables) {
        return Some(intervals);
    }
    let mut answer = None;
    for name in &tables[0].headers {
        let Some((amounts, scale)) = measures(&tables, name) else {
            continue;
        };
        for (i, table) in tables.iter().enumerate() {
            for k in 0..table.headers.len() {
                if k == amounts[i].index {
                    continue;
                }
                if let Some(facts) = aggregate(&tables, &amounts, scale, i, k) {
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
    // A verbose alternative is still ambiguous. Check the output budget
    // only after eliminating competing interpretations.
    answer.filter(|facts| facts.to_string().len() <= 3072)
}

// A comparison is evidence, never a choice of business rules. Report only a
// unique projection with the exact same set of keys. Allow at most one outlier
// supported by at least two other nonzero groups. Do not round or use floats.
pub(super) fn compare(facts: &Value, saved: &Value) -> Option<Value> {
    let actual = saved.as_object()?;
    if !(3..=32).contains(&actual.len()) || !actual.values().all(Value::is_i64) {
        return None;
    }
    let dimensions = facts["group_by"].as_array()?;
    if !(1..=2).contains(&dimensions.len()) {
        return None;
    }
    let checks = &facts["balance_checks"];
    let mut matches = Vec::new();
    for (data, labels) in [
        (&facts["rows"], &facts["sum_columns"]),
        (&checks["detail"], &checks["formulas_in_sum_columns_order"]),
        (
            &checks["all_rows"],
            &checks["formulas_in_sum_columns_order"],
        ),
    ] {
        let Some(records) = data.as_array() else {
            continue;
        };
        // Consider every displayed dimension and scope, without guessing a
        // join, interpreting column names, or summing an unseen subtotal.
        let mut scopes = BTreeMap::new();
        for record in records {
            let group = &record[0];
            let values = record[1].as_array()?;
            let mut add = |by, filter, key| {
                scopes
                    .entry((by, filter))
                    .or_insert_with(BTreeMap::new)
                    .insert(key, values)
            };
            let conflict = if let Some(total) = group.as_str() {
                add(0, None, total).is_some()
            } else {
                match group.as_array()?.as_slice() {
                    [a] => add(0, None, a.as_str()?).is_some(),
                    [a, b] => {
                        add(0, Some(b.as_str()?), a.as_str()?).is_some()
                            || add(1, Some(a.as_str()?), b.as_str()?).is_some()
                    }
                    _ => return None,
                }
            };
            if conflict {
                return None;
            }
        }
        for ((by, filter), rows) in scopes {
            if rows.len() != actual.len() || rows.keys().any(|k| !actual.contains_key(*k)) {
                continue;
            }
            for (index, formula) in labels.as_array()?.iter().enumerate() {
                let mut numbers = Vec::new();
                let mut digits = None;
                for (&key, values) in &rows {
                    let value = values.get(index)?;
                    let (n, d) = match value.as_str() {
                        Some(text) => decimal(text)?,
                        None => (value.as_i64()?, 0),
                    };
                    if digits.replace(d).is_some_and(|prior| prior != d) {
                        return None;
                    }
                    numbers.push((key, n, actual.get(key)?.as_i64()?));
                }
                let unit = 10_i64.pow(digits?);
                // Whole source units or the exact fixed-point scale shown in
                // the table, never speculative exchange rates or rounding.
                for factor in [1, unit].into_iter().take(if unit == 1 { 1 } else { 2 }) {
                    let divisor = unit / factor;
                    if numbers.iter().any(|(_, n, _)| n % divisor != 0) {
                        continue;
                    }
                    let mut different = Vec::new();
                    let mut support = 0;
                    for &(key, n, observed) in &numbers {
                        let computed = n / divisor;
                        if computed != observed {
                            different
                                .push(json!({"key":key, "computed":computed, "saved":observed}));
                        } else if computed != 0 {
                            support += 1;
                        }
                    }
                    if different.len() <= 1 && support >= 2 {
                        let mut comparison = json!({
                            "by": dimensions[by], "formula": formula, "multiplier":factor,
                            "keys":actual.len(), "differences": different,
                        });
                        if let Some(label) = filter {
                            comparison["filter"] = json!([dimensions[1 - by], label]);
                        }
                        if formula.is_string() {
                            comparison["operands"] = facts["sum_columns"].clone();
                        }
                        matches.push(comparison);
                    }
                }
            }
        }
    }
    (matches.len() == 1 && matches[0].to_string().len() <= 768).then(|| matches.remove(0))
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
        let id = row[key].as_ref();
        if id.len() < 2 || !id.bytes().any(|b| b.is_ascii_digit()) || index.insert(id, n).is_some()
        {
            return None;
        }
    }
    let mut groups = vec![Vec::new(); l.rows.len()];
    for row in &r.rows {
        groups[*index.get(row[0].as_ref())?].push(row);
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
        let checks = balances(&["type", "state"], &groups, 0).unwrap();
        assert_eq!(checks["detail"][0][1], json!([25, 15, 19, 9]));
        assert_eq!(
            checks["all_rows"],
            json!([["X", [32, 22, 28, 18]], ["Y", [7, 7, 7, 7]]])
        );
        assert!(balances(
            &["type", "state"],
            &BTreeMap::from([(vec!["X", "a"], vec![i64::MAX, 1])]),
            0
        )
        .is_none());
    }

    #[test]
    fn compare_only_when_evidence_identifies_one_grouping_formula_and_unit() {
        let facts = calculate(&[
            ("a.csv", "1\tdept,item,state,n\n2\tA,01,live,4.50\n3\tB,1,live,2.47\n4\tC,2,live,3.17\n5\tA,0,old,0.12\n6\tB,3,old,0.56"),
            ("b.csv", "1\tref,n\n2\t01,-0.03\n3\t01,0.01\n4\t1,0.04\n5\t2,0.07"),
            ("c.csv", "1\tref,n\n2\t01,0.23\n3\t1,0.02\n4\t2,0.01"),
        ]).unwrap();
        let consistent = compare(&facts, &json!({"C":323,"A":425,"B":249})).unwrap();
        assert_eq!(consistent["differences"], json!([]));
        let mismatch = compare(&facts, &json!({"A":435,"B":249,"C":323})).unwrap();
        assert_eq!(mismatch["by"], "dept");
        assert_eq!(mismatch["filter"], json!(["state", "live"]));
        assert_eq!(mismatch["formula"], "A+B-C");
        assert_eq!(mismatch["multiplier"], 100);
        assert_eq!(
            mismatch["differences"],
            json!([{"key":"A","computed":425,"saved":435}])
        );
        for saved in [
            json!({"A":425,"B":249}),
            json!({"A":425,"B":249,"X":323}),
            json!({"A":435,"B":248,"C":323}),
            json!({"A":"425","B":249,"C":323}),
            json!({"A":4.25,"B":2.49,"C":3.23}),
        ] {
            assert!(compare(&facts, &saved).is_none(), "{saved}");
        }
        assert!(calculate(&[
            ("d.csv", "1\tgroup,id,q\n2\tA,x,4\n3\tB,y,3\n4\tC,z,9"),
            ("e.csv", "1\tref,q\n2\tx,4\n3\ty,3\n4\tz,1"),
        ])
        .is_none()); // Either table could be the parent.
        let ambiguous = calculate(&[
            ("d.csv", "1\tgroup,id,q\n2\tA,x,4\n3\tB,y,3\n4\tC,z,9"),
            ("e.csv", "1\tref,q\n2\tx,2\n3\ty,3\n4\tz,1\n5\tx,2"),
        ])
        .unwrap();
        assert!(compare(&ambiguous, &json!({"A":4,"B":3,"C":8})).is_none());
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
    fn quoted_decimal_ledgers_keep_exact_keys_and_roll_up_all_states() {
        let facts = calculate(&[
            (
                "base.csv",
                concat!(
                    "1\t\u{feff}\"team\",id,phase,\"amount\"\r\n",
                    "2\t\"东,分部\",\"001\",posted,\"10.10\"\r\n",
                    "3\t\"东,分部\",1,draft,0.2\r\n",
                    "4\t\"东,分部\",02,posted,2\r\n",
                    "5\t\"北\"\"方\",03,posted,0.01\r\n"
                ),
            ),
            (
                "adjust.tsv",
                "1\tline\tamount\n2\t001\t-0.01\n3\t001\t-0.02\n4\t1\t+1.1\n5\t02\t-1",
            ),
            (
                "fees.csv",
                "1\titem,amount\n2\t001,0.10\n3\t001,0.20\n4\t1,0.09",
            ),
        ])
        .unwrap();
        assert_eq!(
            facts["rows"],
            json!([
                [["东,分部", "draft"], ["0.20", "1.10", "0.09"]],
                [["东,分部", "posted"], ["12.10", "-1.03", "0.30"]],
                [["北\"方", "posted"], ["0.01", "0.00", "0.00"]]
            ])
        );
        assert_eq!(
            facts["balance_checks"]["all_rows"][0],
            json!(["东,分部", ["12.76", "11.98", "12.62", "11.84"]])
        );
    }

    #[test]
    fn quoted_links_decode_once_and_reject_malformed_records() {
        let left = ("base.tsv", "1\titem\ttag\n2\t\"one\ttwo\"\t\"Z\"\"1\"");
        let right = (
            "events.csv",
            "1\t\"tag\",state\n2\t\"Z\"\"1\",\"new,active\"",
        );
        let facts = link(left, right).unwrap();
        assert_eq!(
            facts["pairs"][0],
            json!([["one\ttwo", "Z\"1"], [["Z\"1", "new,active"]]])
        );
        for bad in [
            "1\tid,\"id\"\n2\tA,B",
            "1\tid,n\n2\tA,\"\"",
            "1\tid,n\n2\tA,\"x",
            "1\tid,n\n2\tA,x\"",
            "1\tid,n\n2\tA,\"x\"tail",
            "1\tid,n\n2\tA,\"x\"\"",
            "1\tid,n\n2\tA,\"x\n3\ty\"",
            "1\tid,n\n2\tA,\" x\"",
            "1\tid,n\n2\tA,\"x\tz\"",
            "1\ta,b,c,d,e,f,g,h,i,j,k\n2\t1,2,3,4,5,6,7,8,9,10,11",
        ] {
            assert!(parse("bad.csv", bad).is_none(), "{bad}");
        }
        let oversized = format!("1\tid,n\n2\tA,\"{}\"", "\"\"".repeat(97));
        assert!(parse("bad.csv", &oversized).is_none());
    }

    #[test]
    fn fractional_units_are_exact_or_rejected_without_rounding() {
        assert_eq!(decimal("-0.000001"), Some((-1, 6)));
        for n in [i64::MIN, -10, -1, 0, 1, i64::MAX] {
            let encoded = render(&[n], 6);
            assert_eq!(decimal(encoded[0].as_str().unwrap()), Some((n, 6)));
        }
        for bad in [
            "1.",
            ".1",
            "1.2.3",
            "1e2",
            "1.+2",
            "-.1",
            "0.0000001",
            "1,000.00",
            "NaN",
            "922337203685477580.8",
            "-922337203685477580.9",
        ] {
            assert!(decimal(bad).is_none(), "{bad}");
        }
        let base = ("b.csv", "1\tid,n\n2\tA,1.0\n3\tB,2");
        for bad in [
            "1\tk,n\n2\tA,9223372036854775807\n3\tA,0",    // rescaling
            "1\tk,n\n2\tA,922337203685477580.7\n3\tA,0.1", // addition
            "1\tk,n\n2\tA,-922337203685477580.8\n3\tA,-0.1",
            "1\tk,n\n2\tA,\"1,000.00\"\n3\tA,1",
        ] {
            assert!(calculate(&[base, ("x.csv", bad)]).is_none(), "{bad}");
        }
    }

    #[test]
    fn size_limits_do_not_break_ties_between_two_possible_parents() {
        // Grouping by a long label fits; repeating its long header as a
        // filter for each column would exceed the prompt budget.
        let mut left = format!("1\t{},id,n", "label".repeat(18));
        let mut right = String::from("1\titem,n");
        for i in 2..=15 {
            left.push_str(&format!("\n{i}\t\"{},{i}\",A{i},0.1", "x".repeat(90)));
            right.push_str(&format!("\n{i}\tA{i},1"));
        }
        let tables = [
            parse("a.csv", &left).unwrap(),
            parse("b.csv", &right).unwrap(),
        ];
        let (amounts, scale) = measures(&tables, "n").unwrap();
        let size = |base, key| {
            aggregate(&tables, &amounts, scale, base, key)
                .unwrap()
                .to_string()
                .len()
        };
        assert!(size(0, 1) <= 3072 && size(1, 0) > 3072);
        assert!(calculate(&[("a.csv", &left), ("b.csv", &right)]).is_none());
    }

    #[test]
    fn refuse_ambiguous_partial_unsupported_and_unsafe_calculations() {
        let base = ("b.csv", "1\tgroup,key,n\n2\tg,01,5\n3\tg,02,6");
        for text in [
            "1\tk,n\n2\t01,1\n3\t02,2", // either side could be the parent
            "1\tk,n\n2\t01,1\n3\t2,2",  // 2 != 02
            "1\tk,n\n2\t01,1\n4\t01,2",
            "1\tk,n\n2\t01,1\n3\t01,2.5e1",
            "1\tk,n\n2\t01,1\n3\t01,",
            "1\tk,n\n2\t01,1\n3\t01,2,x",
            "1\tk,n\n2\t01,1\n3\t01,\"2\" ",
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
