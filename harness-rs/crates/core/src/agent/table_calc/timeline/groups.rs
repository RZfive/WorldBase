//! Two common ways for a chronological table to hide nonadjacent rows.
//! Work only with exact, unambiguous keys. Refer to source lines, never
//! send user-provided labels or decide the treatment of boundary events.
use super::{json, parse, BTreeMap, Moment, Table, Value};
use std::collections::BTreeSet;

const START: &[&str] = &[
    "start",
    "start_at",
    "start_day",
    "start_date",
    "start_month",
    "from",
    "active_from",
    "开始",
    "起点",
    "开始日期",
    "开始时间",
    "生效日期",
];
const END: &[&str] = &[
    "end",
    "end_at",
    "end_day",
    "end_date",
    "end_month",
    "to",
    "结束",
    "终点",
    "结束日期",
    "结束时间",
];
fn one(table: &Table<'_>, names: &[&str]) -> Option<usize> {
    let mut matches = table
        .headers
        .iter()
        .enumerate()
        .filter(|(_, h)| names.iter().any(|n| h.eq_ignore_ascii_case(n)));
    let (i, _) = matches.next()?;
    matches.next().is_none().then_some(i)
}

fn unit(header: &str) -> Option<&'static str> {
    match header.to_ascii_lowercase().as_str() {
        "month" | "start_month" | "end_month" | "月份" => Some("month"),
        "day" | "start_day" | "end_day" => Some("day"),
        "date" | "start_date" | "end_date" | "日期" | "开始日期" | "结束日期" | "生效日期" => {
            Some("date")
        }
        "time" | "timestamp" | "event_time" | "时间" | "开始时间" | "结束时间" | "生效时间" => {
            Some("time")
        }
        _ => None,
    }
}

fn compatible(a: &str, b: &str) -> bool {
    unit(a)
        .zip(unit(b))
        .is_none_or(|(left, right)| left == right)
}

// Compare spellings after the exact join, never as part of that join.
// Keep original row indexes and omit the key values. Do not parse IDs as
// numbers: a padded identifier may be longer than any machine integer.
fn variants(base: &Table<'_>, id: usize) -> Option<Value> {
    let mut digits = BTreeMap::new();
    let mut letters = BTreeMap::new();
    for (i, row) in base.rows.iter().enumerate() {
        let value = row[id].as_ref();
        if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
            digits
                .entry(value.trim_start_matches('0'))
                .or_insert_with(Vec::new)
                .push(i + 2);
        } else if value.is_ascii() && value.bytes().any(|b| b.is_ascii_alphabetic()) {
            letters
                .entry(value.to_ascii_lowercase())
                .or_insert_with(Vec::new)
                .push(i + 2);
        }
    }
    let collisions = |mut rows: Vec<Vec<usize>>| {
        rows.retain(|r| r.len() > 1);
        rows.sort_unstable_by_key(|r| r[0]);
        rows
    };
    let zeros = collisions(digits.into_values().collect());
    let case = collisions(letters.into_values().collect());
    (!zeros.is_empty() || !case.is_empty()).then(|| json!({
        "leading_zeros":zeros, "ascii_case":case,
        "check":"These groups of base rows have different exact keys. Removing leading zeros or ignoring case would merge histories. Respect the requested key rules. Check intermediate events for each row separately, including changes within one period."
    }))
}

fn changes(base: &Table<'_>, events: &Table<'_>) -> Option<Value> {
    if !(2..=64).contains(&base.rows.len())
        || !(3..=160).contains(&events.rows.len())
        || one(base, END).is_some()
    {
        return None;
    }
    let start = one(base, START)?;
    let time = one(
        events,
        &[
            "month",
            "date",
            "day",
            "time",
            "timestamp",
            "period",
            "effective_at",
            "event_time",
            "月份",
            "日期",
            "时间",
            "期间",
            "生效时间",
        ],
    )?;
    let seq = one(
        events,
        &["seq", "sequence", "sequence_number", "序号", "顺序"],
    )?;
    if !compatible(&base.headers[start], &events.headers[time]) {
        return None;
    }
    let mut shared = base.headers.iter().enumerate().filter_map(|(i, h)| {
        events
            .headers
            .iter()
            .position(|key| key == h)
            .map(|j| (i, j))
    });
    let (id, fk) = shared.next()?;
    if shared.next().is_some() || id == start || fk == time || fk == seq {
        return None;
    }
    let mut keys = BTreeMap::new();
    for (i, row) in base.rows.iter().enumerate() {
        if keys
            .insert(row[id].as_ref(), (i, Moment::parse(&row[start])?))
            .is_some()
        {
            return None;
        }
    }
    let mut ordered = BTreeMap::new();
    let mut buckets = vec![[vec![], vec![], vec![]]; base.rows.len()];
    let mut same = false;
    for (line, row) in events.rows.iter().enumerate() {
        let (i, lo) = keys.get(row[fk].as_ref())?;
        let when = Moment::parse(&row[time])?;
        if std::mem::discriminant(lo) != std::mem::discriminant(&when) {
            return None;
        }
        let order = row[seq].parse::<u64>().ok()?;
        let slot = match when.cmp(lo) {
            std::cmp::Ordering::Less => 0,
            std::cmp::Ordering::Equal => {
                same = true;
                1
            }
            std::cmp::Ordering::Greater => 2,
        };
        if ordered
            .insert((*i, when, order), (slot, line + 2))
            .is_some()
        {
            return None;
        }
    }
    if !same {
        return None;
    }
    for ((i, _, _), (slot, line)) in ordered {
        buckets[i][slot].push(line);
    }
    let groups = buckets
        .into_iter()
        .enumerate()
        .map(|(i, [before, at, after])| (i + 2, before, at, after))
        .collect::<Vec<_>>();
    let mut result = json!({
        "files":[base.path,events.path],"key_columns":[id+1,fk+1],"time_columns":[start+1,time+1],
        "sequence_column":seq+1,"relative_to_start":groups,
        "note":"Data only. One-based [base line, event lines before, exactly at, after start], per exact key, sorted by time then sequence in the given units. Check whether initialization precedes events at the start. Apply the requested cutoff and carry rules."
    });
    if let Some(candidates) = variants(base, id) {
        result["distinct_base_rows"] = candidates;
        // Do not lose the primary timeline when a supplemental note cannot fit.
        if result.to_string().len() > 2048 {
            result.as_object_mut()?.remove("distinct_base_rows");
        }
    }
    Some(result)
}

fn spans(t: &Table<'_>) -> Option<Value> {
    if t.headers.len() != 4 || !(3..=128).contains(&t.rows.len()) {
        return None;
    }
    let lo = one(t, START)?;
    let hi = one(t, END)?;
    if !compatible(&t.headers[lo], &t.headers[hi]) {
        return None;
    }
    let mut key = (0..4).filter(|i| *i != lo && *i != hi);
    let (a, b) = (key.next()?, key.next()?);
    let mut groups = BTreeMap::new();
    let mut merged = vec![];
    let mut keys = [BTreeSet::new(), BTreeSet::new()];
    for (i, row) in t.rows.iter().enumerate() {
        let pair = (row[a].as_ref(), row[b].as_ref());
        keys[0].insert(pair.0);
        keys[1].insert(pair.1);
        let (start, end) = (row[lo].parse::<i64>().ok()?, row[hi].parse::<i64>().ok()?);
        if start >= end
            || start.unsigned_abs() > 9_007_199_254_740_991
            || end.unsigned_abs() > 9_007_199_254_740_991
        {
            return None;
        }
        let (lines, ranges) = groups.entry(pair).or_insert_with(|| (vec![], vec![]));
        lines.push(i + 2);
        ranges.push((start, end));
    }
    if groups.len() == t.rows.len() || groups.len() > 48 || keys.iter().any(|k| k.len() < 2) {
        return None;
    }
    for (lines, ranges) in groups.into_values() {
        merged.push((lines, super::super::coverage::merge(ranges)));
    }
    merged.sort_by_key(|(lines, _)| lines[0]);
    Some(json!({
        "file":t.path,"key_columns":[a+1,b+1],"range_columns":[lo+1,hi+1],"span_groups":merged,
        "note":"One-based [source lines, union of half-open integer ranges] by both other columns. Nonadjacent exact matches included. This file only, before any limits or exceptions. Check keys and endpoint conventions against the request."
    }))
}

pub(super) fn index(sources: &[(&str, &str)]) -> Option<Value> {
    if !(1..=4).contains(&sources.len()) {
        return None;
    }
    let mut names = BTreeSet::new();
    let mut tables = vec![];
    for &(path, data) in sources {
        if !names.insert(path) {
            return None;
        }
        tables.push(parse(path, data)?);
    }
    let facts = if let [a, b] = tables.as_slice() {
        changes(a, b).or_else(|| changes(b, a))
    } else {
        None
    };
    let found = facts.or_else(|| {
        let mut candidates = tables.iter().filter_map(spans);
        let item = candidates.next()?;
        candidates.next().is_none().then_some(item)
    })?;
    (found.to_string().len() <= 2048).then_some(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn order_by_actual_instant_then_numeric_sequence() {
        let base = (
            "d.csv",
            "1\tcode,start_at\n2\tDD,2028-01-01T10:00:00Z\n3\tdd,2028-01-01T11:00:00Z",
        );
        let log="1\tcode,time,seq\n2\tDD,2028-01-01T11:00:00+01:00,12\n3\tdd,2028-01-01T10:15:00Z,1\n4\tDD,2028-01-01T10:00:00Z,2";
        let history = ("h.csv", log);
        let f = index(&[base, history]).unwrap();
        assert_eq!(index(&[history, base]), Some(f.clone()));
        assert_eq!(
            f["relative_to_start"],
            json!([[2, [], [4, 2], []], [3, [3], [], []]])
        );
        assert!(!f.to_string().contains("DD"));
        for data in [
            log.replace(",12", ",2"),
            log.replace("dd", "unlinked"),
            log.replace("10:15:00Z", "10:15:00"),
            log.replace(",2", ",-1,2"),
        ] {
            assert!(index(&[base, ("h.csv", &data)]).is_none());
        }
        assert!(index(&[base, ("d.csv", log)]).is_none());
    }

    #[test]
    fn warn_about_distinct_exact_keys_without_reprinting_or_normalizing_them() {
        let base = ("roster.tsv", "1\tref\tstart\n2\tA07\t1\n3\t0009\t1\n4\t9\t3\n5\ta07\t2\n6\t00\t3\n7\t0\t4\n8\t09\t3\n9\tA7\t2");
        let changes = (
            "deltas.csv",
            "1\tref,day,seq\n2\tA07,1,1\n3\t9,1,1\n4\t0009,1,1\n5\t09,3,1\n6\ta07,5,8",
        );
        let info = index(&[changes, base]).unwrap();
        assert_eq!(info["distinct_base_rows"]["ascii_case"], json!([[2, 5]]));
        assert_eq!(
            info["distinct_base_rows"]["leading_zeros"],
            json!([[3, 4, 8], [6, 7]])
        );
        assert_eq!(info["relative_to_start"][1], json!([3, [], [4], []]));
        assert_eq!(info["relative_to_start"][2], json!([4, [3], [], []]));
        assert!(!info.to_string().contains("A07"));
        assert!(!info.to_string().contains("0009"));
        let other = (
            "different.csv",
            "1\tid,start\n2\tA7,1\n3\tA07,3\n4\t0001x,2",
        );
        let log = (
            "orders.csv",
            "1\tday,id,seq\n2\t1,A7,2\n3\t1,A07,2\n4\t2,0001x,3",
        );
        let separate = index(&[other, log]).unwrap();
        assert!(separate.get("distinct_base_rows").is_none());
    }

    #[test]
    fn explicitly_different_periods_never_share_an_index() {
        let base = ("items.csv", "1\tid,start_month\n2\ta,4\n3\tb,2");
        let events = ("events.csv", "1\tid,day,seq\n2\ta,4,1\n3\tb,2,1\n4\ta,3,1");
        assert!(index(&[base, events]).is_none());
        let spans = (
            "a.csv",
            "1\tk,id,start_month,end_day\n2\t1,A,2,3\n3\t1,A,1,5\n4\t2,B,1,3",
        );
        assert!(index(&[spans]).is_none());
    }

    #[test]
    fn repeated_keys_keep_disjoint_spans_and_touching_edges() {
        let t = "1\tend,c1,c2,start\n2\t4,01,B,1\n3\t2,1,b,0\n4\t8,01,B,4\n5\t20,01,B,10";
        let a = ("a.csv", t);
        let f = index(&[a]).unwrap();
        assert_eq!(
            f["span_groups"],
            json!([[[2, 4, 5], [[1, 8], [10, 20]]], [[3], [[0, 2]]]])
        );
        assert_eq!(index(&[a, ("b.csv", t)]), None);
        for changed in [
            t.replace(",10", ",20"),
            t.replace(",10", ",21"),
            t.replace("20,01", "9223372036854775807,01"),
            t.replace("end", "later"),
        ] {
            assert!(index(&[("t.csv", &changed)]).is_none());
        }
    }
}
