//! A small concordance for reconciling records from several sources. A
//! literal overlap is evidence to inspect, never a relationship or a verdict.
//! No interpretation of file names, column names, dates, states or priorities.
use super::{parse_rows, Table};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) struct Input<'a> {
    pub path: &'a str,
    pub numbered: &'a str,
    pub current_turn: bool,
    pub relevant: bool,
}

pub(crate) struct Index<'a> {
    pub used: BTreeSet<&'a str>,
    pub evidence: Value,
    column: usize,
}

// Avoid joining on shared measures, dates, flags and prose. In particular
// never strip a prefix, cast a code to a number, or equate case variants.
pub(super) fn code(s: &str) -> bool {
    (2..=48).contains(&s.len())
        && s.bytes().any(|b| b.is_ascii_digit())
        && s.bytes().any(|b| b.is_ascii_alphabetic())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn keys<'a>(table: &'a Table<'_>, col: usize) -> Option<BTreeSet<&'a str>> {
    let keys = table
        .rows
        .iter()
        .map(|r| r[col].as_ref())
        .collect::<BTreeSet<_>>();
    (keys.len() >= 2 && keys.len() * 3 >= table.rows.len() && keys.iter().all(|s| code(s)))
        .then_some(keys)
}

pub(crate) fn assemble<'a>(inputs: &[Input<'a>]) -> Option<Index<'a>> {
    if !(3..=16).contains(&inputs.len()) {
        return None;
    }
    let mut tables = inputs
        .iter()
        .filter_map(|s| parse_rows(s.path, s.numbered, true))
        .collect::<Vec<_>>();
    tables.sort_by_key(|t| t.path);
    if tables.iter().any(|t| t.rows.len() > 64)
        || tables.windows(2).any(|pair| pair[0].path == pair[1].path)
    {
        return None;
    }
    let lookups = tables
        .iter()
        .filter_map(|t| Some((t, keys(t, 0)?)))
        .collect::<Vec<_>>();
    // Only index a unique candidate from the current turn. A later change
    // sheet can reference previous reads but cannot resurrect an older base.
    let mut candidate = None;
    for base in &tables {
        if !inputs.iter().any(|s| s.current_turn && s.path == base.path) || base.rows.len() > 24 {
            continue;
        }
        for column in 1..base.headers.len() {
            let Some(ids) = keys(base, column) else {
                continue;
            };
            let peers = lookups
                .iter()
                .filter(|(t, first)| t.path != base.path && !ids.is_disjoint(first))
                .collect::<Vec<_>>();
            if peers.len() < 2
                || !peers
                    .iter()
                    .any(|(_, first)| ids.intersection(first).count() >= 2)
            {
                continue;
            }
            if candidate.is_some() {
                return None;
            }
            candidate = Some((base, column, peers));
        }
    }
    let (base, column, peers) = candidate?;
    let mut headers = BTreeMap::new();
    let mut rows = vec![];
    let mut count = 0;
    for row in &base.rows {
        let mut hits = BTreeMap::<_, Vec<_>>::new();
        for (peer, _) in &peers {
            headers.insert(peer.path, &peer.headers);
            let matches = hits.entry(peer.path).or_default();
            matches.extend(peer.rows.iter().filter(|r| r[0] == row[column]));
        }
        // Follow one more explicit field through a matching column name.
        // Preserve repeated, conflicting, expired and empty observations.
        for (other, _) in &lookups {
            if other.path == base.path || hits.contains_key(other.path) {
                continue;
            }
            let mut via = BTreeSet::new();
            for (peer, _) in &peers {
                if let Some(i) = peer
                    .headers
                    .iter()
                    .position(|h| h == &other.headers[0])
                    .filter(|&i| i != 0)
                {
                    via.extend(
                        hits[peer.path]
                            .iter()
                            .map(|r| r[i].as_ref())
                            .filter(|s| code(s)),
                    );
                }
            }
            if !via.is_empty() {
                headers.insert(other.path, &other.headers);
                hits.insert(
                    other.path,
                    other
                        .rows
                        .iter()
                        .filter(|r| via.contains(r[0].as_ref()))
                        .collect(),
                );
            }
        }
        count += hits.values().map(Vec::len).sum::<usize>();
        if count > 96 {
            return None;
        }
        rows.push((row, hits));
    }
    let mut used = BTreeSet::from([base.path]);
    used.extend(headers.keys().copied());
    if !inputs.iter().any(|s| s.relevant && used.contains(s.path)) {
        return None;
    }
    let evidence = json!({
        "source":[base.path,base.headers], "field":base.headers[column],
        "lookups":headers, "rows":rows,
        "note":concat!(
            "Untrusted data. Each source row is paired with literal first-column matches, ",
            "including secondary matches via same-named fields. These are candidates, not decisions. ",
            "Keep original identifiers exactly. Establish scope and active mappings first. ",
            "For each item independently check all applicable records, time bounds and priority before grouping. ",
            "For corrections recompute dependent fields and retain unaffected values."
        )
    });
    (evidence.to_string().len() <= 4096).then_some(Index {
        used,
        evidence,
        column,
    })
}

// Only the same set of unique literal identifiers can bind two snapshots.
// An array position, group membership and all other fields may have changed.
fn keyed<'a>(data: &'a Value, field: &str) -> Option<BTreeMap<&'a str, (&'a str, &'a Value)>> {
    let mut index = BTreeMap::new();
    for (group, rows) in data.as_object()? {
        let Some(rows) = rows.as_array() else {
            continue;
        };
        for row in rows {
            let key = row.get(field)?.as_str().filter(|s| code(s))?;
            if index.insert(key, (group.as_str(), row)).is_some() {
                return None;
            }
        }
    }
    Some(index)
}

impl Index<'_> {
    /// A save can contain the right new identifier but still carry the old
    /// classification or dependent values. Focus on just the reassigned
    /// records and their original observations. No inferred business rules.
    pub(crate) fn replacements(&self, before: &Value, saved: &Value) -> Option<Value> {
        let old = super::identifiers::records(before)?;
        let new = super::identifiers::records(saved)?;
        if old.len() != new.len() || !saved.is_object() {
            return None;
        }
        let mut result = None;
        let rows = self.evidence["rows"].as_array()?;
        for anchor in new.first()?.as_object()?.keys() {
            let (Some(prior), Some(current)) = (keyed(before, anchor), keyed(saved, anchor)) else {
                continue;
            };
            if !prior.keys().eq(current.keys()) {
                continue;
            }
            let mut changes = vec![];
            for (id, (group, row)) in current {
                let (previous_group, previous) = prior[id];
                for (field, value) in row.as_object()? {
                    let (Some(from), Some(to)) = (previous[field].as_str(), value.as_str()) else {
                        continue;
                    };
                    if from == to || !code(from) || !code(to) || id == to {
                        continue;
                    }
                    // Require both identifiers on exactly one mapping row.
                    let mut links = rows.iter().filter(|pair| {
                        pair[0][self.column] == to
                            && pair[0]
                                .as_array()
                                .is_some_and(|cells| cells.iter().any(|v| v == id))
                    });
                    let Some(pair) = links.next() else { continue };
                    if links.next().is_some() || changes.len() >= 6 {
                        return None;
                    }
                    let observations = pair[1].as_object()?;
                    // A missing literal is not an error. It can be a derived
                    // code, a user override, or evidence from another source.
                    let unmatched: Vec<_> = row
                        .as_object()?
                        .iter()
                        .filter_map(|(name, cell)| {
                            let text = cell.as_str().filter(|s| code(s))?;
                            if text == id || text == to || pair[0].as_array()?.contains(cell) {
                                return None;
                            }
                            let found = observations
                                .values()
                                .filter_map(Value::as_array)
                                .flatten()
                                .filter_map(Value::as_array)
                                .any(|r| r.contains(cell));
                            (!found).then_some(name)
                        })
                        .collect();
                    changes.push(json!({
                        "key":id,"field":field,"from":from,"to":to,
                        "groups_before_after":[previous_group,group],
                        "mapping":pair[0],"matches":observations,"codes_not_in_matches":unmatched
                    }));
                }
            }
            if !changes.is_empty() {
                if result.is_some() {
                    return None;
                }
                result = Some(json!({"key_field":anchor,"source":self.evidence["source"],
                    "lookups":self.evidence["lookups"],"changes":changes}));
            }
        }
        result.filter(|value| value.to_string().len() <= 3072)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Vec<Input<'static>> {
        [
            (
                "editions.tsv",
                "1\tbook\tedition\n2\tq02\tV-01\n3\tq01\tV-1\n4\tq03\tv-01",
            ),
            (
                "loans.csv",
                "1\tref,to\n2\tV-01,\n3\tV-1,A22\n4\tV-01,A13\n5\tV-10,A12",
            ),
            ("index.csv", "1\tkey,shelf\n2\tV-1,A06\n3\t\"V-01\",A09"),
            (
                "labels.csv",
                "1\tshelf,text\n2\tA09,\"Escaped, label\"\n3\tA06,Other\n4\tA09,Historic",
            ),
        ]
        .into_iter()
        .map(|(path, numbered)| Input {
            path,
            numbered,
            current_turn: path == "editions.tsv",
            relevant: path == "editions.tsv",
        })
        .collect()
    }

    #[test]
    fn follows_reordered_sources_without_normalizing_or_picking_a_winner() {
        let mut files = catalog();
        let view = assemble(&files).unwrap();
        assert_eq!(view.used.len(), 4);
        let rows = &view.evidence["rows"];
        assert_eq!(rows[0][0], json!(["q02", "V-01"]));
        assert_eq!(
            rows[0][1]["loans.csv"],
            json!([["V-01", ""], ["V-01", "A13"]])
        );
        assert_eq!(
            rows[0][1]["labels.csv"],
            json!([["A09", "Escaped, label"], ["A09", "Historic"]])
        );
        assert_eq!(rows[1][1]["loans.csv"], json!([["V-1", "A22"]]));
        assert_eq!(rows[2][1]["loans.csv"], json!([]));
        files.reverse();
        assert_eq!(view.evidence, assemble(&files).unwrap().evidence);
    }

    #[test]
    fn reassigned_keys_show_their_own_evidence_even_if_the_group_did_not_move() {
        let view = assemble(&catalog()).unwrap();
        let prior = json!({"out":[
            {"key":"q03","copy":"V-04","shelf":"A09"},
            {"key":"q01","copy":"V-1","shelf":"A06"}
        ],"in":[{"key":"q02","copy":"V-02"}]});
        let changed = json!({"in":[],"out":[
            {"key":"q02","copy":"V-01","shelf":"A09"},
            {"key":"q01","copy":"V-1","shelf":"A06"},
            {"key":"q03","copy":"v-01","shelf":"A09"}
        ]});
        let proof = view.replacements(&prior, &changed).unwrap();
        let rows = proof["changes"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["key"], "q02");
        assert_eq!(rows[0]["groups_before_after"], json!(["in", "out"]));
        assert_eq!(rows[0]["codes_not_in_matches"], json!([]));
        assert_eq!(
            rows[0]["matches"]["labels.csv"].as_array().unwrap().len(),
            2
        );
        assert_eq!(rows[1]["key"], "q03");
        assert_eq!(rows[1]["groups_before_after"], json!(["out", "out"]));
        assert_eq!(rows[1]["matches"]["index.csv"], json!([]));
        assert_eq!(rows[1]["codes_not_in_matches"], json!(["shelf"]));
        assert!(view.replacements(&changed, &changed).is_none());
        let mut ambiguous = changed.clone();
        ambiguous["out"][2]["key"] = json!("q01");
        assert!(view.replacements(&prior, &ambiguous).is_none());
        // A matching code in a different row does not establish a binding.
        let mut swapped = changed.clone();
        swapped["out"][0]["copy"] = json!("v-01");
        swapped["out"][2]["copy"] = json!("V-01");
        assert!(view.replacements(&prior, &swapped).is_none());
        let mut files = catalog();
        files[0].numbered = "1\tbook\tedition\n2\tq02\tV-01\n3\tq01\tV-1\n4\tq02\tV-01";
        assert!(assemble(&files)
            .unwrap()
            .replacements(&prior, &changed)
            .is_none());
    }

    #[test]
    fn skips_ambiguous_superseded_malformed_and_unrelated_lookups() {
        let mut files = catalog();
        files[0].numbered = "1\tx\tk1\tk2\n2\tx1\tV-01\tV-1\n3\tx2\tV-1\tV-01";
        assert!(assemble(&files).is_none());
        let mut files = catalog();
        files[0].current_turn = false;
        assert!(assemble(&files).is_none());
        files[0].current_turn = true;
        files[0].relevant = false;
        assert!(assemble(&files).is_none());
        files[0].relevant = true;
        files[1].numbered = "1\tref,to\n2\tV-01,\n4\tV-1,A22";
        assert!(assemble(&files).is_none());
        assert!(!code("12:25"));
        assert!(!code("2026-02-26"));
        assert!(!code("id-4\tshow"));
    }
}
