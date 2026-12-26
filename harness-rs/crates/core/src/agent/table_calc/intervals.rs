//! Fixed-point date interval summaries on two already authenticated reads.
//! Show both upper-bound conventions. The user decides which one applies.
use super::{measures, render, Table};
use chrono::NaiveDate;
use serde_json::{json, Value};

fn column(table: &Table<'_>, names: &[&str]) -> Option<usize> {
    table
        .headers
        .iter()
        .position(|h| names.iter().any(|n| h.eq_ignore_ascii_case(n)))
}

fn day(s: &str) -> Option<NaiveDate> {
    // A local day and a timestamp cannot be mixed without a time zone.
    if s.len() != 10
        || s.starts_with("0000")
        || !s.is_ascii()
        || s.as_bytes()[4] != b'-'
        || s.as_bytes()[7] != b'-'
    {
        return None;
    }
    let date = NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()?;
    (date.to_string() == s).then_some(date)
}

#[derive(Default, PartialEq)]
struct Totals {
    counts: Vec<usize>,
    units: Vec<i64>,
}

impl Totals {
    fn finish(&self, scale: u32) -> Value {
        let mut facts = json!({"count":self.counts, "sum":render(&self.units, scale)});
        // The multiplier is mechanical. Do not guess the source currency
        // or automatically convert a financial value into a different unit.
        if scale > 0 {
            facts["sum_times"] = json!({"factor":10_i64.pow(scale), "values":self.units});
        }
        facts
    }
}

fn summarize_in_order(events: &Table<'_>, ranges: &Table<'_>) -> Option<Value> {
    if events.headers.len() != 2 || ranges.headers.len() != 2 || ranges.rows.len() > 32 {
        return None;
    }
    let date = column(
        events,
        &[
            "date",
            "day",
            "posted_date",
            "transaction_date",
            "日期",
            "交易日期",
        ],
    )?;
    let amount = column(
        events,
        &[
            "amount",
            "amount_cents",
            "quantity",
            "qty",
            "units",
            "value",
            "hours",
            "sales",
            "cost",
            "revenue",
            "金额",
            "费用",
            "数量",
            "工时",
            "收入",
            "销量",
        ],
    )?;
    let start = column(
        ranges,
        &[
            "start",
            "start_date",
            "from",
            "开始",
            "开始日期",
            "起始日期",
        ],
    )?;
    let end = column(
        ranges,
        &["end", "end_date", "to", "结束", "结束日期", "截止日期"],
    )?;
    let (columns, scale) = measures(std::slice::from_ref(events), &events.headers[amount])?;
    let observations = events
        .rows
        .iter()
        .map(|row| day(&row[date]))
        .collect::<Option<Vec<_>>>()?;
    let mut closed = Totals::default();
    let mut open_end = Totals::default();
    for range in &ranges.rows {
        let lo = day(&range[start])?;
        let hi = day(&range[end])?;
        if lo > hi {
            return None;
        }
        let (mut count, mut total) = (0usize, 0i64);
        let (mut last_count, mut last) = (0usize, 0i64);
        for (&when, &value) in observations.iter().zip(&columns.first()?.units) {
            if when == hi {
                last = last.checked_add(value)?;
                last_count += 1;
            } else if when >= lo && when < hi {
                total = total.checked_add(value)?;
                count += 1;
            }
        }
        open_end.counts.push(count);
        open_end.units.push(total);
        closed.counts.push(count + last_count);
        closed.units.push(total.checked_add(last)?);
    }
    let mut facts = json!({
        "by_date_interval": "in range table row order, counting duplicate observations separately",
        "measure":events.headers[amount],
        "inclusive_start_and_end":closed.finish(scale)
    });
    facts["inclusive_start_exclusive_end"] = if closed == open_end {
        json!("identical to inclusive_start_and_end")
    } else {
        open_end.finish(scale)
    };
    (facts.to_string().len() <= 2048).then_some(facts)
}

pub(super) fn summarize(tables: &[Table<'_>]) -> Option<Value> {
    let [a, b] = tables else { return None };
    summarize_in_order(a, b).or_else(|| summarize_in_order(b, a))
}

#[cfg(test)]
mod tests {
    use super::super::calculate;
    use serde_json::json;

    const DATA: &str = "1\tdate,amount\n2\t2024-03-01,1\n3\t2024-02-29,-0.05\n4\t2024-02-29,-0.05\n5\t2024-02-28,0.8";
    const RANGES: &str = "1\t结束日期\t开始日期\n2\t2024-03-01\t2024-02-29\n3\t2024-02-29\t2024-02-29\n4\t2024-01-02\t2024-01-01\n5\t2024-02-29\t2024-02-28";

    #[test]
    fn both_endpoint_policies_keep_duplicates_empty_days_and_overlaps() {
        for sources in [
            [("a.tsv", RANGES), ("b.csv", DATA)],
            [("b.csv", DATA), ("a.tsv", RANGES)],
        ] {
            let totals = calculate(&sources).unwrap();
            let closed = &totals["inclusive_start_and_end"];
            assert_eq!(closed["count"], json!([3, 2, 0, 3]));
            assert_eq!(closed["sum"], json!(["0.90", "-0.10", "0.00", "0.70"]));
            assert_eq!(
                closed["sum_times"],
                json!({"factor":100,"values":[90,-10,0,70]})
            );
            let open = &totals["inclusive_start_exclusive_end"];
            assert_eq!(open["count"], json!([2, 0, 0, 1]));
            assert_eq!(open["sum"], json!(["-0.10", "0.00", "0.00", "0.80"]));
        }
    }

    #[test]
    fn reject_missing_context_overflow_and_uncertain_dates() {
        for data in [
            DATA.replace("amount", "id"),
            DATA.replace("2024-02-29", "2023-02-29"),
            DATA.replace("2024-02-29", "2024-2-29"),
            DATA.replace("2024-02-29", "2024-02-29T00:00Z"),
            DATA.replace("1\n3", "9223372036854775807\n3"),
            DATA.replace("-0.05", "92233720368547758.07"),
            DATA.replace("0.8", "1e8"),
            "1\tdate,amount,currency\n2\t2024-02-29,3,JPY".into(),
        ] {
            assert!(
                calculate(&[("d.csv", &data), ("p.tsv", RANGES)]).is_none(),
                "{data}"
            );
        }
        assert!(calculate(&[
            ("d.csv", DATA),
            ("p.tsv", &RANGES.replace("2024-03-01", "2023-01-01"))
        ])
        .is_none());
    }

    #[test]
    fn accepts_reversed_columns_and_skips_duplicate_presentation() {
        let data = "1\tHours,Day\n2\t11,2025-08-01";
        let ranges = "1\tfrom,to\n2\t2025-08-01,2025-08-02";
        let v = calculate(&[("hours.csv", data), ("days.csv", ranges)]).unwrap();
        assert_eq!(
            v["inclusive_start_and_end"],
            json!({"count":[1],"sum":[11]})
        );
        assert!(v["inclusive_start_exclusive_end"].is_string());
    }
}
