//! Cross-check related identifiers in a saved record set. This is advisory:
//! a user can explicitly ask for a projection, renumbering or reassignment.
//! Only an exact *different* field can locate a source row. Never resolve a
//! record by normalizing its key, trusting array positions, or fuzzy matching.
use super::{cross_refs::code, parse_rows};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) fn records(saved: &Value) -> Option<Vec<&Value>> {
    let rows: Vec<_> = match saved {
        Value::Array(rows) => rows.iter().collect(),
        Value::Object(groups) => groups
            .values()
            .filter_map(Value::as_array)
            .flatten()
            .collect(),
        _ => return None,
    };
    ((3..=64).contains(&rows.len())
        && rows
            .iter()
            .all(|row| row.as_object().is_some_and(|o| (2..=12).contains(&o.len()))))
    .then_some(rows)
}

fn spelling_change(original: &str, saved: &Value) -> bool {
    let text = match saved {
        Value::String(s) if s.len() <= 48 => s.clone(),
        Value::Number(n) if n.is_u64() => n.to_string(),
        _ => return false,
    };
    let plain = |s: &str| {
        s.chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_lowercase())
            .collect::<String>()
    };
    let suffix = original.trim_start_matches(|c: char| !c.is_ascii_digit());
    plain(&text) == plain(original)
        || (!text.is_empty()
            && text.bytes().all(|c| c.is_ascii_digit())
            && suffix.trim_start_matches('0') == text.trim_start_matches('0'))
}

/// Return just one unambiguous comparison. A repeated key, a tie between
/// sources, or an unexplained transformation must never become a verdict.
pub(crate) fn compare<'a>(
    sources: &[(&'a str, &str)],
    rows: &[&Value],
) -> Option<(&'a str, Value)> {
    let fields = rows
        .first()?
        .as_object()?
        .keys()
        .filter(|field| field.len() <= 64 && rows.iter().all(|r| r.get(*field).is_some()))
        .collect::<Vec<_>>();
    let mut found = None;
    for &(path, numbered) in sources {
        let Some(t) = parse_rows(path, numbered, true) else {
            continue;
        };
        for anchor in &fields {
            let Some(keys) = rows
                .iter()
                .map(|r| r[*anchor].as_str().filter(|s| code(s)))
                .collect::<Option<BTreeSet<_>>>()
            else {
                continue;
            };
            if keys.len() != rows.len() {
                continue;
            }
            for k in 0..t.headers.len() {
                let mut matches = BTreeMap::new();
                let unique = t
                    .rows
                    .iter()
                    .filter(|r| keys.contains(r[k].as_ref()))
                    .all(|r| matches.insert(r[k].as_ref(), r).is_none());
                if !unique || matches.len() < 3 {
                    continue;
                }
                for field in fields.iter().filter(|f| *f != anchor) {
                    for j in 0..t.headers.len() {
                        if k == j {
                            continue;
                        }
                        let pairs: Vec<_> = rows
                            .iter()
                            .filter_map(|r| {
                                let key = r[*anchor].as_str()?;
                                let original = matches.get(key)?[j].as_ref();
                                Some((key, original, &r[*field]))
                            })
                            .collect();
                        let originals = pairs.iter().map(|p| p.1).collect::<BTreeSet<_>>();
                        if originals.len() != pairs.len() || !originals.iter().all(|s| code(s)) {
                            continue;
                        }
                        let differences: Vec<_> = pairs
                            .iter()
                            .filter(|(_, s, v)| v.as_str() != Some(*s))
                            .collect();
                        if differences.is_empty() {
                            continue;
                        }
                        let permutation = pairs
                            .iter()
                            .filter_map(|p| p.2.as_str())
                            .collect::<BTreeSet<_>>()
                            == originals;
                        if !permutation
                            && !differences.iter().all(|(_, s, v)| spelling_change(s, v))
                        {
                            continue;
                        }
                        // A permutation can be described in either direction.
                        // Count the symmetric observation only once.
                        if permutation && *anchor > *field {
                            continue;
                        }
                        if found.is_some() {
                            return None;
                        }
                        found = Some((
                            path,
                            json!({
                                "file":path, "matched_by":[anchor,t.headers[k]], "compare":[field,t.headers[j]],
                                "columns":["matched key","source code","saved value"],
                                "differences":differences
                            }),
                        ));
                    }
                }
            }
        }
    }
    found.filter(|(_, note)| note.to_string().len() <= 2048)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_empty_preserving_csv_across_groups_in_any_order() {
        let table = "1\tstudent,desk,note\n2\tS01,B-007,\n3\tS02,B-008,ok\n4\tS03,B-009,";
        let saved = json!({"a":[{"uid":"S03","place":9},{"uid":"S01","place":"007"}],
                           "b":[{"uid":"S02","place":"B-008"}],"other":true});
        let compare_saved = |v: &Value| compare(&[("a.csv", table)], &records(v).unwrap());
        let (_, note) = compare_saved(&saved).unwrap();
        assert_eq!(
            note["differences"],
            json!([["S03", "B-009", 9], ["S01", "B-007", "007"]])
        );
        let mut literal = saved;
        literal["a"][0]["place"] = json!("B-009");
        literal["a"][1]["place"] = json!("B-007");
        assert!(compare_saved(&literal).is_none());
        literal["a"][0]["place"] = json!("B-007");
        literal["a"][1]["place"] = json!("B-009");
        assert!(compare_saved(&literal).is_some());
        literal["a"][0]["place"] = json!("unknown");
        assert!(compare_saved(&literal).is_none());
    }

    #[test]
    fn declines_ties_conflicting_source_rows_and_derived_numbers() {
        let table = "1\tx,y\n2\tQ1,G1\n3\tQ2,G2\n4\tQ3,G3";
        let saved = json!([{"id":"Q2","v":"2"},{"id":"Q1","v":"1"},{"id":"Q3","v":"3"}]);
        let rows = records(&saved).unwrap();
        assert!(compare(&[("a.csv", table), ("b.csv", table)], &rows).is_none());
        let duplicate = format!("{table}\n5\tQ2,G9");
        assert!(compare(&[("a.csv", &duplicate)], &rows).is_none());
        assert!(compare(
            &[("a.csv", "1\tx,y\n2\tQ1,100\n3\tQ2,200\n4\tQ3,300")],
            &rows
        )
        .is_none());
    }
}
