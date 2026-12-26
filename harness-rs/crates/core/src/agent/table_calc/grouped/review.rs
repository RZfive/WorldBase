//! Cross-check a saved, whole-table consolidation. When several independent
//! inputs have identical keys, report only arithmetic shared by every
//! compatible input. Never choose a source by the order of tool calls.
use super::{by_position, decimal, exact_json, Label};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

pub(in crate::agent) fn requested(text: &str) -> bool {
    static GROUP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:group(?:ed|ing)?|(?:per|by) (?:id|key|product|item)|duplicates?|",
            r"aggregat(?:e|ed|ing|ion)|consolidat(?:e|ed|ing|ion)|repeated)\b)",
            r"|合并|汇总|分组|同名|重复"
        ))
        .unwrap()
    });
    static SUM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i:\b(?:sum(?:s|med|ming)?|add up|totals?)\b)|加总|合计|求和|汇总|相加")
            .unwrap()
    });
    static OTHER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:average|median|weighted|rolling|running|subtotal|filtered|exclude|",
            r"without summing|do not sum|don't sum|never sum)\b)",
            r"|移动平均|平均值|中位数|加权|筛选|剔除|不(?:要|得)?(?:汇总|求和)"
        ))
        .unwrap()
    });
    text.len() <= 16_384 && GROUP.is_match(text) && SUM.is_match(text) && !OTHER.is_match(text)
}

// Narrower than a request for sums. The default leaves missing values
// alone. Never infer an imputation rule from an input file or a total of 0.
pub(in crate::agent) fn missing_as_zero(text: &str) -> bool {
    static ZERO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:nulls?|blanks?|(?:empty|missing)(?: values?| cells?)?|n/?a)\s+",
            r"(?:as|with|counts? as|treated as|is|are|equal(?:s)?(?: to)?)\s+(?:0|zero)(?:[\s,;:)]|\.(?:\s|$)|$))",
            r"|(?:空值|空白(?:单元格)?|缺失值?|空单元格|null)\s*(?:按|视为|作为|当作|计为|填充为|替换为)\s*(?:0|零)(?:[^\d.零一二三四五六七八九点]|$)"
        )).unwrap()
    });
    static EXCEPTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:not|never|cannot|don't|can't|except|unless|without)\b",
            r"[^.;\n]{0,70}\b(?:blanks?|nulls?|missing|empty|zero|0)\b|",
            r"\b(?:all|entirely|wholly)\s+(?:blank|empty|missing|null)\b)",
            r"|(?:不|别|禁止|不可|无需|除非|全部|全为|均为)[^。；\n]{0,18}(?:空|缺失|null|0|零)"
        ))
        .unwrap()
    });
    text.len() <= 16_384 && ZERO.is_match(text) && !EXCEPTION.is_match(text)
}

fn exact(units: i64, scale: u32) -> Option<i128> {
    Some(i128::from(units) * 10_i128.pow(6u32.checked_sub(scale)?))
}

type Cells = BTreeMap<(usize, usize), (i128, Value)>;

pub(in crate::agent) fn differences(inputs: &[&str], saved: &str, zero: bool) -> Option<Value> {
    if !(1..=4).contains(&inputs.len()) {
        return None;
    }
    let output = exact_json(saved)?;
    let rows = output.as_array()?;
    let width = rows.first()?.as_array()?.len();
    if !(3..=32).contains(&rows.len()) || !(2..=16).contains(&width) {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut keys = Vec::new();
    for row in rows {
        let key: Label = serde_json::from_value(row[0].clone()).ok()?;
        if row.as_array()?.len() != width || !ids.insert(key.clone()) {
            return None;
        }
        keys.push(key);
    }
    let mut count = 0;
    let mut agreed: Option<Cells> = None;
    for input in inputs {
        let (positions, groups) = by_position(input)?;
        if positions.0.len() != ids.len() || !keys.iter().all(|k| positions.0.contains_key(k)) {
            continue;
        }
        if groups.width? + 1 != width || groups.rows <= keys.len() {
            return None;
        }
        let mut proposal = Cells::new();
        for (i, key) in keys.iter().enumerate() {
            let pos = Label::Number((*positions.0.get(key)?).try_into().ok()?);
            let (observations, totals) = groups.entries.get(&pos)?;
            for (j, total) in totals.iter().enumerate() {
                // A copied single observation is not a reduction. Only
                // consider all-blank columns for an actual aggregation.
                if total.count > 0 {
                    proposal.insert(
                        (i, j + 1),
                        (exact(total.units, total.scale)?, total.value()?),
                    );
                } else if zero && *observations > 1 {
                    proposal.insert((i, j + 1), (0, Value::Null));
                }
            }
        }
        count += 1;
        if let Some(common) = &mut agreed {
            common.retain(|pos, (expected, sum)| {
                proposal
                    .get(pos)
                    .is_some_and(|(n, other)| n == expected && sum.is_null() == other.is_null())
            });
        } else {
            agreed = Some(proposal);
        }
    }
    let mut mismatches = Vec::new();
    let mut empty = BTreeMap::<usize, Vec<usize>>::new();
    let mut missing = 0;
    let mut matching_rows = BTreeSet::new();
    let mut matches = 0;
    for ((i, j), (expected, sum)) in agreed? {
        let current = &rows[i][j];
        let equal = if current.is_null() {
            false
        } else {
            let (units, scale) = decimal(&current.as_number()?.to_string())?;
            exact(units, scale)? == expected
        };
        if sum.is_null() {
            if !equal {
                missing += 1;
                if missing > 48 {
                    return None;
                }
                empty.entry(i + 1).or_default().push(j + 1);
            }
        } else if equal {
            matches += 1;
            if expected != 0 {
                matching_rows.insert(i);
            }
        } else {
            if mismatches.len() == 3 {
                return None;
            }
            mismatches.push(json!({"row":i+1, "column":j+1, "sum":sum}));
        }
    }
    if (mismatches.is_empty() && missing == 0)
        || matching_rows.len() < 2
        || matches < (mismatches.len() * 3).max(3)
    {
        return None;
    }
    let mut report =
        json!({"matching_tables":count, "matching_cells":matches, "differences":mismatches});
    if missing > 0 {
        report["empty_sums"] = json!({"expected":0,"columns_by_output_row":empty});
    }
    Some(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn differences(inputs: &[&str], saved: &str) -> Option<Value> {
        super::differences(inputs, saved, false)
    }

    const A: &str = r#"[["K A",1,0.1],["04",2,5],[4,1,null],["K A",1,0.2],["04",3,2],[4,-1,null]]"#;
    const BAD: &str = r#"[["04",5,7],[4,0,null],["K A",2,3]]"#;

    #[test]
    fn missing_policy_requires_a_clear_user_rule() {
        for t in [
            "Sum by key, treating null as zero. Copy single rows.",
            "Count blanks as 0, then add up by product.",
            "Sum duplicates. Fill missing values with zero.",
            "分组求和，空值按0处理。",
            "按客户合并求和，缺失值视为零。",
        ] {
            assert!(requested(t) && missing_as_zero(t), "{t}");
        }
        for t in [
            "Sum by key, keep blank.",
            "Treat null as 0.5",
            "Never treat null as zero.",
            "Treat null as zero except for all blank columns.",
            "合并，空白按0.1处理。",
            "不要将空值当作0",
            "分组加总，空值保留。",
        ] {
            assert!(!missing_as_zero(t), "{t}");
        }
        assert!(!requested(
            "Group duplicates. Fill missing values with zero."
        ));
        assert!(!requested("按客户合并，缺失值视为零。"));
    }

    #[test]
    fn all_missing_sum_is_distinct_from_copied_missing_cells_and_real_zero() {
        let source = r#"[["a",1,null,null,null,null],["b",2,0,null,null,null],["c",4,7,null,1,0],["a",2,null,null,null,null]]"#;
        let written =
            r#"[["b",2,0,null,null,null],["a",3,null,null,null,null],["c",4,7,null,1,0]]"#;
        assert!(differences(&[source], written).is_none());
        let data = super::differences(&[source], written, true).unwrap();
        assert_eq!(
            data["empty_sums"],
            json!({"expected":0,"columns_by_output_row":{"2":[3,4,5,6]}})
        );
        let corrected = written.replace("3,null,null,null,null", "3,0,0,0,0");
        assert!(super::differences(&[source], &corrected, true).is_none());
        let other = source.replace("2,null,null,null,null", "2,0,1,2,3");
        for inputs in [[source, other.as_str()], [other.as_str(), source]] {
            assert!(super::differences(&inputs, written, true).is_none());
        }
    }

    #[test]
    fn compare_by_exact_key_with_reordered_rows_and_decimal_sums() {
        let result = differences(&[A], BAD).unwrap();
        assert_eq!(
            result,
            json!({"matching_tables":1,"matching_cells":4,
            "differences":[{"row":3,"column":3,"sum":"0.3"}]})
        );
        assert!(!result.to_string().contains("K A"));
        let fixed = BAD.replace(",3]", ",0.3]");
        assert!(differences(&[A], &fixed).is_none());
        assert!(differences(&[A], &fixed.replace("null", "0")).is_none());
    }

    #[test]
    fn independent_inputs_need_consensus_and_support_from_other_rows() {
        let changed = A.replace("0.2", "2.9");
        assert!(differences(&[A, &changed], BAD).is_none());
        assert!(differences(&[&changed, A], BAD).is_none());
        let other = A.replace(",5]", ",20]");
        for inputs in [[A, other.as_str()], [other.as_str(), A]] {
            let result = differences(&inputs, BAD).unwrap();
            assert_eq!(result["matching_tables"], 2);
            assert_eq!(result["matching_cells"], 3);
        }
        for bad in [
            BAD.replace("\"04\"", "4"),
            BAD.replace(",5,", ",6,"),
            BAD.replace(",5,", ",\"5\","),
            BAD.replace("[4,0,null]", "[4,0]"),
            BAD.replace("K A", "k a"),
        ] {
            assert!(differences(&[A], &bad).is_none());
        }
        assert!(differences(&[A, "[1,2,3]"], BAD).is_none());
        assert!(differences(&[A; 5], BAD).is_none());
    }

    #[test]
    fn require_an_aggregation_request_and_skip_alternative_formulas() {
        for text in [
            "Group by SKU and sum amounts",
            "Total per product",
            "按编号分组求和",
            "汇总同名门店",
        ] {
            assert!(requested(text));
        }
        for text in [
            "Sum columns",
            "Do not sum repeated entries",
            "仅按客户分组",
            "Group and calculate rolling totals",
            "不要汇总金额",
        ] {
            assert!(!requested(text));
        }
    }
}
