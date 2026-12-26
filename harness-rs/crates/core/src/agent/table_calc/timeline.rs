//! Locate exact coincidences across two complete event logs. Keep the
//! original row numbers, including repeats. The index never picks a business
//! key, tie-breaker or inclusive/exclusive policy.
mod groups;
use super::{parse, Table};
use chrono::{DateTime, NaiveDate, NaiveTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Moment {
    Tick(i64),
    Day(NaiveDate),
    Clock(NaiveTime),
    Instant(DateTime<Utc>),
}

impl Moment {
    fn parse(s: &str) -> Option<Self> {
        if !s.is_ascii() || s.len() > 35 {
            return None;
        }
        if let Ok(n) = s.parse::<i64>() {
            // Never coerce padded identifiers into timestamps.
            return (n.to_string() == s).then_some(Self::Tick(n));
        }
        if matches!(s.len(), 5 | 8) {
            let format = if s.len() == 5 { "%H:%M" } else { "%H:%M:%S" };
            let t = NaiveTime::parse_from_str(s, format).ok()?;
            return (t.format(format).to_string() == s).then_some(Self::Clock(t));
        }
        if s.len() == 10 {
            let d = NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()?;
            return (d.to_string() == s && !s.starts_with("0000")).then_some(Self::Day(d));
        }
        // Require an explicit offset and keep all fractional digits.
        if s.as_bytes().get(10) != Some(&b'T')
            || s.ends_with("-00:00")
            || s.starts_with("0000")
            || s.split_once('.')
                .is_some_and(|(_, tail)| tail.bytes().take_while(u8::is_ascii_digit).count() > 9)
        {
            return None;
        }
        let utc = DateTime::parse_from_rfc3339(s).ok()?.with_timezone(&Utc);
        (1..=9999)
            .contains(&chrono::Datelike::year(&utc))
            .then_some(Self::Instant(utc))
    }

    fn label(&self) -> String {
        match self {
            Self::Tick(n) => n.to_string(),
            Self::Day(d) => d.to_string(),
            Self::Clock(t) => t.to_string(),
            Self::Instant(t) => t.to_rfc3339_opts(SecondsFormat::AutoSi, true),
        }
    }
}

fn column(table: &Table<'_>) -> Option<usize> {
    let mut found = table.headers.iter().enumerate().filter(|(_, header)| {
        matches!(
            header.to_ascii_lowercase().as_str(),
            "time"
                | "timestamp"
                | "event_time"
                | "date"
                | "day"
                | "effective_at"
                | "时间"
                | "时刻"
                | "时间戳"
                | "日期"
                | "发生时间"
                | "生效时间"
        )
    });
    let first = found.next()?.0;
    found.next().is_none().then_some(first)
}

pub(in crate::agent) fn summarize(sources: &[(&str, &str)]) -> Option<Value> {
    coincidence(sources).or_else(|| groups::index(sources))
}

fn coincidence(sources: &[(&str, &str)]) -> Option<Value> {
    let &[a, b] = sources else { return None };
    if a.0 == b.0 {
        return None;
    }
    let [(p, left), (q, right)] = if a.0 < b.0 { [a, b] } else { [b, a] };
    let (a, b) = (parse(p, left)?, parse(q, right)?);
    if a.rows.len() + b.rows.len() > 96 {
        return None;
    }
    let (i, j) = (column(&a)?, column(&b)?);
    if !a.headers[i].eq_ignore_ascii_case(&b.headers[j]) {
        return None;
    }

    let mut index = BTreeMap::<Moment, [Vec<usize>; 2]>::new();
    let mut kind = None;
    for (side, table, col) in [(0, &a, i), (1, &b, j)] {
        for (row, record) in table.rows.iter().enumerate() {
            let time = Moment::parse(&record[col])?;
            let observed = std::mem::discriminant(&time);
            if kind
                .replace(observed)
                .is_some_and(|prior| prior != observed)
            {
                return None;
            }
            index.entry(time).or_default()[side].push(row + 2);
        }
    }
    let mut same = Vec::new();
    let mut by_time = Vec::new();
    for (time, [left, right]) in index {
        let label = time.label();
        if !left.is_empty() && !right.is_empty() {
            same.push(label.clone());
        }
        by_time.push((label, left, right));
    }
    if same.is_empty() {
        return None;
    }
    let result = json!({
        "files":[p,q], "columns":[i+1,j+1],
        "by_time":by_time, "same_time":same,
        "note":concat!(
            "Data only. [time, lines in first file, lines in second file]. One-based; line 1 is the header. ",
            "Check same_time carefully: at or before includes ties, strictly before excludes them. ",
            "Match keys and apply the requested tie order before updating state. Source order need not be priority."
        )
    });
    (result.to_string().len() <= 2048).then_some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn facts(a: &str, b: &str) -> Option<Value> {
        summarize(&[("a.csv", a), ("b.csv", b)])
    }

    #[test]
    fn integer_time_order_and_coincident_rows_do_not_choose_a_priority() {
        let a = "1\tmessage,time\n2\tprivate,11\n3\tb,-4\n4\ta,11";
        let b = "1\tTime,person\n2\t11,J\n3\t3,V\n4\t11,Q";
        let out = facts(a, b).unwrap();
        assert_eq!(
            out["by_time"],
            json!([["-4", [3], []], ["3", [], [3]], ["11", [2, 4], [2, 4]]])
        );
        assert_eq!(out["same_time"], json!(["11"]));
        assert_eq!(out["columns"], json!([2, 1]));
        assert!(!out.to_string().contains("private"));
        assert_eq!(summarize(&[("b.csv", b), ("a.csv", a)]), Some(out));
    }

    #[test]
    fn explicit_offsets_match_exactly_without_rounding_or_inventing_time_zones() {
        for (x, y, expected) in [
            (
                "2024-02-29T00:45:00.000000001+01:00",
                "2024-02-28T23:45:00.000000001Z",
                "2024-02-28T23:45:00.000000001Z",
            ),
            ("2024-02-29", "2024-02-29", "2024-02-29"),
            ("07:00:00", "07:00", "07:00:00"),
        ] {
            let a = format!("1\t时间,名\n2\t{x},a");
            let b = format!("1\t人,时间\n2\tb,{y}");
            assert_eq!(facts(&a, &b).unwrap()["same_time"], json!([expected]));
        }
        for invalid in [
            "001",
            "2.5",
            "5:09",
            "25:41",
            "2024-02-30",
            "2025-01-01T00:00:00",
            "2025-01-01T00:00:00-00:00",
            "2024-01-01T01:02:03.1234567890Z",
        ] {
            assert!(Moment::parse(invalid).is_none(), "{invalid}");
        }
    }

    #[test]
    fn skip_unaligned_or_ambiguous_logs_and_oversized_indexes() {
        let a = "1\ttime,ticket\n2\t4,A";
        for b in [
            "1\ttime,user\n2\t5,B",
            "1\tid,user\n2\t4,B",
            "1\ttime,user,date\n2\t4,B,4",
            "1\ttime,user\n2\t4,B\n3\t07:30,U",
            "1\tday,user\n2\t4,B",
            "1\ttime,user\n3\t4,B",
        ] {
            assert!(facts(a, b).is_none(), "{b}");
        }
        assert!(summarize(&[("same.csv", a), ("same.csv", a)]).is_none());
        let mut long = String::from(a);
        for n in 3..=97 {
            long.push_str(&format!("\n{n}\t4,T"));
        }
        assert!(facts(a, &long).is_none());
    }
}
