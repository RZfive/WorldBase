//! Validate a single deviation from an explicit rate and rounding rule.
//! This is an exact integer comparison. Never infer a rate from amounts,
//! guess missing IDs, choose between competing rules or edit the output.
use super::{decimal, parse, BTreeMap, HashSet, Value};
use regex::Regex;
use serde_json::json;
use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in super::super) enum Unit {
    BasisPoints,
    Percent,
}

impl Unit {
    pub(in super::super) fn requested(text: &str) -> Option<Self> {
        let text = text.split("<attachment").next()?;
        if text.is_empty() || text.len() > 32_768 {
            return None;
        }
        static HALF: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i:round(?:ed|ing)?[ -]half[ -]up|ties? (?:round(?:ed)? )?up|halfway (?:rounds? )?up)|四舍五入|一半向上").unwrap()
        });
        static OTHER: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i:to even|half[ -](?:even|down)|banker|decimal places?|",
                r"do not round|(?:don't|never) round|do not (?:use|apply) (?:round )?half[ -]up)",
                r"|舍入到偶|不(?:做|用|要|能)?四舍五入|五成双|银行家|位小数|小数点后"
            ))
            .unwrap()
        });
        if !HALF.is_match(text) || OTHER.is_match(text) {
            return None;
        }
        static BP: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i:(?:^|[^a-z])(?:bps|basis[ _-]points?)(?:$|[^a-z]))|基点|万分比")
                .unwrap()
        });
        static PCT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i:(?:^|[^a-z])(?:pct|percent(?:age)?)(?:$|[^a-z]))|百分比|百分率")
                .unwrap()
        });
        match (BP.is_match(text), PCT.is_match(text)) {
            (true, false) => Some(Self::BasisPoints),
            (false, true) => Some(Self::Percent),
            _ => None,
        }
    }

    fn header(self, name: &str) -> bool {
        let name = name.to_ascii_lowercase();
        let suffix = name.rsplit(['_', ' ', '-']).next().unwrap_or_default();
        match self {
            Self::BasisPoints => {
                matches!(suffix, "bps" | "基点" | "万分比")
                    || matches!(name.as_str(), "basis points" | "basis_points")
            }
            Self::Percent => matches!(
                suffix,
                "pct" | "percent" | "percentage" | "百分率" | "百分比"
            ),
        }
    }

    fn scale(self) -> i64 {
        match self {
            Self::BasisPoints => 10_000,
            Self::Percent => 100,
        }
    }

    pub(in super::super) fn discrepancy(
        self,
        tables: &[(&str, &str)],
        saved: &Value,
    ) -> Option<Value> {
        let rows = saved.as_array()?;
        let width = rows.first()?.as_array()?.len();
        if !(3..=128).contains(&rows.len()) || !(3..=10).contains(&width) {
            return None;
        }
        let mut ids = HashSet::new();
        for row in rows {
            if row.as_array()?.len() != width || !ids.insert(row[0].as_str()?) {
                return None;
            }
        }
        let mut source = None;
        for (path, text) in tables {
            let Some(table) = parse(path, text) else {
                continue;
            };
            if table.rows.len() != rows.len() {
                continue;
            }
            let mut rates = table
                .headers
                .iter()
                .enumerate()
                .filter(|(_, h)| self.header(h));
            let Some((r, _)) = rates.next() else { continue };
            if rates.next().is_some() {
                return None;
            }
            for k in 0..table.headers.len() {
                if k == r || !table.rows.iter().all(|row| ids.contains(row[k].as_ref())) {
                    continue;
                }
                let mut values = BTreeMap::new();
                for (i, row) in table.rows.iter().enumerate() {
                    let (n, places) = decimal(&row[r])?;
                    let scale = self.scale() * 10_i64.pow(places);
                    if n < 0
                        || n > scale
                        || values
                            .insert(row[k].to_string(), (i + 2, n, scale))
                            .is_some()
                    {
                        return None;
                    }
                }
                if source.replace((r, values)).is_some() {
                    return None;
                }
            }
        }
        let (col, by_id) = source?;
        let mut result = None;
        for base in 1..width {
            'pair: for computed in 1..width {
                if base == computed {
                    continue;
                }
                let mut issue = None;
                let mut support = 0;
                for (i, row) in rows.iter().enumerate() {
                    let (Some(a), Some(b)) = (row[base].as_i64(), row[computed].as_i64()) else {
                        continue 'pair;
                    };
                    if a < 0 || b < 0 {
                        continue 'pair;
                    }
                    let &(line, n, den) = by_id.get(row[0].as_str()?)?;
                    let product = i128::from(a) * i128::from(n);
                    let rounded =
                        i64::try_from((product + i128::from(den / 2)) / i128::from(den)).ok()?;
                    if b != rounded {
                        if issue.is_some() {
                            continue 'pair;
                        }
                        issue = Some((line, i + 1, b, rounded));
                    } else if b > 0 && n < den {
                        support += 1;
                    }
                }
                if support < 2 {
                    continue;
                }
                if let Some((line, i, b, rounded)) = issue {
                    if result.is_some() {
                        return None;
                    }
                    result = Some(json!({"input_line":line,"rate_column":col+1,"output_row":i,
                        "amount_column":base+1,"rounded_column":computed+1,"saved":b,"rounded":rounded,
                        "scale":self.scale(),"supporting_rows":support}));
                }
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_unambiguous_explicit_units_and_rounding() {
        for text in [
            "BPS. Round half up.",
            "按费率基点计算，四舍五入到整数。",
            "Use basis points, ties round up.",
        ] {
            assert_eq!(Unit::requested(text), Some(Unit::BasisPoints));
        }
        assert_eq!(
            Unit::requested("使用百分比，四舍五入。"),
            Some(Unit::Percent)
        );
        for text in [
            "bps",
            "四舍五入",
            "convert bps to percent, round half up",
            "bps，不能四舍五入",
            "No bps. Round half to even.",
            "Use half-up on signed years.",
        ] {
            assert_eq!(Unit::requested(text), None, "{text}");
        }
    }

    #[test]
    fn supports_decimal_rates_and_large_exact_amounts() {
        let inputs = [(
            "s.csv",
            "1\tfee_pct,id\n2\t0.125,z\n3\t50,A\n4\t8.5,a\n5\t25,00",
        )];
        let mut rows = json!([
            ["00", 22, 6],
            ["A", 9007199254740993_i64, 4503599627370497_i64],
            ["z", 400, 0],
            ["a", 100, 9]
        ]);
        let check = Unit::Percent.discrepancy(&inputs, &rows).unwrap();
        assert_eq!(check["input_line"], 2);
        assert_eq!(check["output_row"], 3);
        assert_eq!(check["rounded"], 1);
        assert_eq!(check["supporting_rows"], 3);
        rows[2][2] = json!(1);
        assert!(Unit::Percent.discrepancy(&inputs, &rows).is_none());
    }

    #[test]
    fn ambiguous_keys_formulas_or_sparse_support_are_inconclusive() {
        let txt = "1\tkey,bps\n2\t007,1500\n3\t7,100\n4\tABC,700";
        let rows = json!([["7", 200, 2], ["007", 50, 8], ["ABC", 150, 110]]);
        let inspect = |s: &str, v: &Value| Unit::BasisPoints.discrepancy(&[("x.csv", s)], v);
        assert_eq!(inspect(txt, &rows).unwrap()["rounded"], 11);
        for source in [
            txt.replace("007", "7"),
            txt.replace("ABC", "abc"),
            txt.replace("bps", "percent"),
            txt.replace("700", "-500"),
            txt.replace("1500", "123"),
        ] {
            assert!(inspect(&source, &rows).is_none());
        }
        for variant in [
            json!([["7", 200, 2], ["007", 50, 8], ["ABC", 150.5, 110]]),
            json!([["7", 200, 2, 2], ["007", 50, 8, 8], ["ABC", 150, 3, 4]]),
            json!([["7", 200, 2], ["007", 50, 8], ["ABC", -1, 110]]),
            json!([["7", 0, 0], ["007", 50, 8], ["ABC", 150, 110]]),
            json!([[7, 200, 2], ["007", 50, 8], ["ABC", 150, 110]]),
        ] {
            assert!(inspect(txt, &variant).is_none());
        }
        assert!(Unit::BasisPoints
            .discrepancy(&[("x.csv", txt), ("y.csv", txt)], &rows)
            .is_none());
    }
}
