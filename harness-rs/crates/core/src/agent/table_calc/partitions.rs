//! Reconcile an explicitly requested grouped count with a separate export
//! of excluded IDs. Check agreement only. Never decide which IDs qualify,
//! copy identifiers into the hint or modify a saved value.
use super::{parse, BTreeMap, HashSet, Value};
use regex::Regex;
use serde_json::json;
use std::sync::LazyLock;

#[derive(Clone)]
pub(in super::super) struct Schema {
    column: String,
    width: usize,
}

impl Schema {
    pub(in super::super) fn requested(prompt: &str) -> Option<Self> {
        let prompt = prompt.split("<attachment").next()?;
        static EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i:\b(?:all|every)\s+(?:the\s+)?(?:excluded|rejected|omitted|skipped)\s+(?:[a-z]+\s+)?ids?\b)",
                r"|(?:所有|全部|每个)(?:被)?(?:排除|剔除|拒绝|未通过|淘汰)(?:的)?\s*(?:编号|标识|(?i:id))"
            )).unwrap()
        });
        static COUNTS: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r#"\[\s*["']?([A-Za-z_\p{Han}][\w-]{0,39})["']?\s*[,，]\s*"#,
                r#"["']?(?i:count|headcount|人数|件数|个数|条数|记录数|笔数)["']?\s*"#,
                r"((?:[,，][^\[\]\r\n,，]{1,40}){0,6})\]"
            ))
            .unwrap()
        });
        if prompt.len() > 16_384 || !EXCLUDED.is_match(prompt) {
            return None;
        }
        let mut found = COUNTS.captures_iter(prompt);
        let first = found.next()?;
        found.next().is_none().then(|| Self {
            column: first[1].to_owned(),
            width: 2 + first[2].matches([',', '，']).count(),
        })
    }

    /// Some(null) denotes matching counts. None means insufficient evidence.
    pub(in super::super) fn compare(
        &self,
        tables: &[(&str, &str)],
        products: [&str; 2],
    ) -> Option<Value> {
        let [mut counts, mut exceptions] = products.map(|text| {
            if super::super::output_review::json_problem(text).is_some() {
                return Value::Null;
            }
            serde_json::from_str(text).unwrap_or_default()
        });
        if counts.is_object() {
            std::mem::swap(&mut counts, &mut exceptions);
        }
        let rows = counts.as_array()?;
        let excluded = exceptions.as_object()?;
        if !(1..=128).contains(&rows.len())
            || !(1..=512).contains(&excluded.len())
            || !excluded
                .values()
                .all(|v| v.as_str().is_some_and(|reason| !reason.trim().is_empty()))
        {
            return None;
        }
        let mut candidates = tables.iter().filter_map(|(path, text)| {
            let table = parse(path, text)?;
            let group = table.headers.iter().position(|h| h == &self.column)?;
            Some((table, group))
        });
        let (table, group) = candidates.next()?;
        if candidates.next().is_some() {
            return None;
        }
        let mut keys = table.headers.iter().enumerate().filter(|(_, h)| {
            h.eq_ignore_ascii_case("id")
                || h.as_ref() == "编号"
                || h.to_ascii_lowercase().ends_with("_id")
        });
        let (key, _) = keys.next()?;
        if keys.next().is_some() || key == group {
            return None;
        }
        let mut ids = HashSet::new();
        let mut remaining = BTreeMap::new();
        for row in &table.rows {
            let id = row[key].as_ref();
            if !ids.insert(id) {
                return None;
            }
            let n = remaining.entry(row[group].as_ref()).or_insert(0u64);
            if !excluded.contains_key(id) {
                *n += 1;
            }
        }
        if excluded.keys().any(|id| !ids.contains(id.as_str())) {
            return None;
        }
        let mut differences = vec![];
        let mut total = 0u64;
        for (i, row) in rows.iter().enumerate() {
            if row.as_array()?.len() != self.width {
                return None;
            }
            let actual = row[1].as_u64().filter(|&n| n <= 1_000_000)?;
            let n = remaining.remove(row[0].as_str()?)?;
            total += actual;
            if n != actual {
                differences.push(json!({"one_based_output_row":i+1,"saved":actual,"remaining":n}));
            }
        }
        // A subset of groups or many divergences can indicate an intentional
        // secondary filter. Do not enforce a guessed partition in either case.
        if remaining.values().any(|&v| v > 0) || differences.len() > 2 {
            return None;
        }
        if differences.is_empty() {
            return Some(Value::Null);
        }
        Some(
            json!({"input_rows":ids.len(),"excluded":excluded.len(),"saved_count":total,"differences":differences}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INPUT: (&str, &str) = (
        "requests.csv",
        "1\tid,dept\n2\t8,x\n3\t08,x\n4\tz,y\n5\tZ,y\n6\tT,t",
    );
    const REASONS: &str = r#"{"08":"late","Z":"closed","T":"void"}"#;
    const RIGHT: &str = r#"[["y",1],["x",1]]"#;
    const WRONG: &str = r#"[["x",2],["y",0]]"#;

    #[test]
    fn honors_explicit_counts_and_detects_even_offsetting_errors() {
        for prompt in [
            "List all excluded IDs and [dept, count].",
            "列出所有被排除的 id 到理由的映射，另报 [dept,人数]。",
            "Save every rejected ticket id. Group by [\"dept\", \"count\"].",
        ] {
            let schema = Schema::requested(prompt).unwrap();
            assert_eq!(
                schema.compare(&[INPUT], [RIGHT, REASONS]),
                Some(Value::Null)
            );
            let diff = schema.compare(&[INPUT], [REASONS, WRONG]).unwrap();
            assert_eq!(diff["saved_count"], 2);
            assert_eq!(
                diff["differences"],
                json!([
                    {"one_based_output_row":1,"saved":2,"remaining":1},
                    {"one_based_output_row":2,"saved":0,"remaining":1}
                ])
            );
            assert!(!diff.to_string().contains("08"));
        }
        for prompt in [
            "all excluded IDs [dept, fees]",
            "first 10 excluded IDs [dept, count]",
            "Active IDs [dept, count]",
            "[dept,count] [team,count] all rejected IDs",
            "all excluded IDs [dept, count_paid]",
        ] {
            assert!(Schema::requested(prompt).is_none());
        }
    }

    #[test]
    fn declines_ambiguous_or_malformed_partitions() {
        let schema = Schema::requested("Report [dept,count] and all excluded ids").unwrap();
        for sources in [
            vec![INPUT, INPUT],
            vec![],
            vec![("a.csv", "1\tid,dept\n2\t08,x\n3\t08,y\n4\tZ,y\n5\tT,t")],
            vec![("a.csv", "1\tid,dept,app_id\n2\t08,x,4\n3\tZ,y,2\n4\tT,t,1")],
        ] {
            assert_eq!(schema.compare(&sources, [REASONS, WRONG]), None);
        }
        for bad in [
            r#"{"08":1}"#,
            r#"{"08":"a","\u00308":"b"}"#,
            r#"{"outside":"test"}"#,
            "{}",
            "[]",
        ] {
            assert_eq!(schema.compare(&[INPUT], [bad, WRONG]), None);
        }
        for bad in [
            r#"[["x",0],["x",2]]"#,
            r#"[["x",1.2],["y",0]]"#,
            r#"[["X",2],["y",0]]"#,
            r#"[["x",2]]"#,
            r#"[["x",2,3],["y",3,4]]"#,
            r#"[["x",-1],["y",5]]"#,
        ] {
            assert_eq!(schema.compare(&[INPUT], [REASONS, bad]), None);
        }
    }
}
