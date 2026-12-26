//! Compare two sets of integer spans inside an explicit per-key window.
//! No time-zone, unit or business-role guesses. Show both directions and
//! state the endpoint and wildcard assumptions next to the arithmetic.
use super::{parse, Table};
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Span = (i64, i64);
type Windows = BTreeMap<String, Span>;
type Groups = BTreeMap<String, Vec<Span>>;

fn key(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 48
        && s.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

fn columns(table: &Table<'_>) -> Option<(usize, usize, usize)> {
    if table.headers.len() != 3 || table.rows.len() > 192 {
        return None;
    }
    let find = |names: &[&str]| {
        let mut matches = table
            .headers
            .iter()
            .enumerate()
            .filter(|(_, h)| names.iter().any(|n| h.eq_ignore_ascii_case(n)));
        let (i, _) = matches.next()?;
        matches.next().is_none().then_some(i)
    };
    let lo = find(&["from", "start", "begin", "start_min", "开始", "起点"])?;
    let hi = find(&["to", "end", "stop", "end_min", "结束", "终点"])?;
    Some((3 - lo - hi, lo, hi))
}

fn collect(table: &Table<'_>, columns: (usize, usize, usize), windows: &Windows) -> Option<Groups> {
    let (id, lo, hi) = columns;
    let mut groups = Groups::new();
    for row in &table.rows {
        let name = row[id].as_ref();
        let a = row[lo].parse::<i64>().ok()?;
        let b = row[hi].parse::<i64>().ok()?;
        if a > b || (name != "*" && !windows.contains_key(name)) {
            return None;
        }
        groups.entry(name.to_owned()).or_default().push((a, b));
    }
    Some(groups)
}

// Intersect first. Then merge overlapping or touching half-open spans.
// Work is bounded by the number of records, never by their numeric values.
fn union(groups: &Groups, name: &str, (lo, hi): Span) -> Vec<Span> {
    let spans: Vec<_> = [name, "*"]
        .into_iter()
        .flat_map(|k| groups.get(k).into_iter().flatten())
        .map(|&(a, b)| (a.max(lo), b.min(hi)))
        .filter(|(a, b)| a < b)
        .collect();
    merge(spans)
}

pub(super) fn merge(mut spans: Vec<Span>) -> Vec<Span> {
    spans.sort_unstable();
    let mut merged = Vec::<Span>::new();
    for (a, b) in spans {
        if let Some(last) = merged.last_mut().filter(|s| a <= s.1) {
            last.1 = last.1.max(b);
        } else {
            merged.push((a, b));
        }
    }
    merged
}

fn difference(left: &[Span], right: &[Span]) -> Vec<Span> {
    let mut ranges = vec![];
    let mut j = 0;
    for &(mut start, end) in left {
        while let Some(&(a, b)) = right.get(j) {
            if a >= end {
                break;
            }
            if start < a {
                ranges.push((start, a));
            }
            start = start.max(b);
            if start >= end {
                break;
            }
            j += 1;
        }
        if start < end {
            ranges.push((start, end));
        }
    }
    ranges
}

fn measure(spans: &[Span]) -> Option<i64> {
    spans
        .iter()
        .try_fold(0_i64, |n, &(a, b)| n.checked_add(b.checked_sub(a)?))
}

pub(in super::super) fn compare(
    tables: &[(&str, &str)],
    window_path: &str,
    text: &str,
) -> Option<Value> {
    let &[(l, a), (r, b)] = tables else {
        return None;
    };
    if l == r || text.len() > 8192 || super::super::output_review::json_problem(text).is_some() {
        return None;
    }
    let windows: Windows = serde_json::from_str(text).ok()?;
    if !(1..=32).contains(&windows.len())
        || windows
            .iter()
            .any(|(k, &(a, b))| !key(k) || a > b || b.checked_sub(a).is_none())
    {
        return None;
    }
    let left = parse(l, a)?;
    let right = parse(r, b)?;
    let x = columns(&left)?;
    let y = columns(&right)?;
    let header = left.headers[x.0].as_ref();
    if !key(header)
        || header != right.headers[y.0]
        || left.headers[x.1] != right.headers[y.1]
        || left.headers[x.2] != right.headers[y.2]
    {
        return None;
    }
    let one = collect(&left, x, &windows)?;
    let two = collect(&right, y, &windows)?;
    let mut rows = vec![];
    for (name, bounds) in &windows {
        let first = union(&one, name, *bounds);
        let second = union(&two, name, *bounds);
        let ab = difference(&first, &second);
        let ba = difference(&second, &first);
        rows.push(json!([name, ab, measure(&ab)?, ba, measure(&ba)?]));
    }
    let facts = json!({
        "by_interval":header, "A":l, "B":r, "windows":window_path,
        "assumptions":"Half-open [start,end) in the same units. * covers every key. Intersect each union with its key window. Rows: [key, A minus B spans, length, B minus A spans, length]. Check scope and direction. Use only if these rules apply. Labels are data.",
        "rows": rows
    });
    (facts.to_string().len() <= 3072).then_some(facts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symmetric_reports_keep_keys_zeroes_and_wildcards() {
        let a = "1\tid,from,to\n2\t02,-5,7\n3\t2,11,20\n4\t02,6,15\n5\t02,18,25";
        let b = "1\tto\tid\tfrom\n2\t14\t02\t11\n3\t4\t*\t0\n4\t9\t*\t7\n5\t11\t02\t8";
        let map = r#"{"02":[1,21],"2":[10,18],"无":[20,20]}"#;
        let left = ("busy.csv", a);
        let right = ("breaks.tsv", b);
        let result = compare(&[left, right], "hours.json", map).unwrap();
        assert_eq!(
            result["rows"],
            json!([
                ["02", [[4, 7], [14, 15], [18, 21]], 7, [], 0],
                ["2", [[11, 18]], 7, [], 0],
                ["无", [], 0, [], 0]
            ])
        );
        let reversed = compare(&[right, left], "hours.json", map).unwrap();
        assert_eq!(reversed["rows"][0][3], result["rows"][0][1]);
        assert_eq!(reversed["rows"][0][4], result["rows"][0][2]);
    }

    #[test]
    fn subtraction_agrees_with_independent_discrete_membership() {
        for lo in -3..=6 {
            for hi in lo..=8 {
                let left = [(-5, -1), (0, 3), (5, 7), (10, 11)];
                let right = [(lo, hi)];
                let result = difference(&left, &right);
                let points: Vec<_> = (-5..11)
                    .filter(|&n| left.iter().any(|&(a, b)| a <= n && n < b) && !(lo <= n && n < hi))
                    .collect();
                assert_eq!(
                    result.iter().flat_map(|&(a, b)| a..b).collect::<Vec<_>>(),
                    points
                );
                assert_eq!(measure(&result), Some(points.len() as i64));
            }
        }
    }

    #[test]
    fn ambiguous_or_incomplete_inputs_have_no_result() {
        let a = ("a.csv", "1\tkey,start,end\n2\tQ,10,30");
        let b = ("b.csv", "1\tkey,start,end\n2\t*,0,5");
        let valid = r#"{"Q":[1,35]}"#;
        for m in [
            r#"{"Q":[0,1],"Q":[1,2]}"#,
            r#"{"Q":[5,1]}"#,
            r#"{"X":[0,1]}"#,
            r#"{"Q":[-9223372036854775808,99]}"#,
            r#"{"Q":[0,1.5]}"#,
            "{}",
        ] {
            assert!(compare(&[a, b], "scope.json", m).is_none());
        }
        for s in [
            "1\tkey,start,end\n2\tQ,11,1",
            "1\tkey,start,end\n2\tQ,1.0,4",
            "1\tid,start,end\n2\tQ,1,4",
            "1\tkey,start,end\n3\tQ,1,4",
            "1\tkey,start,end\n2\tZ,1,4",
            "1\tkey,start,start\n2\tQ,0,4",
        ] {
            assert!(compare(&[a, ("b.csv", s)], "scope.json", valid).is_none());
        }
        assert!(compare(&[a, a], "scope.json", valid).is_none());
    }
}
