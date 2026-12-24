//! Local reranking on the already scoped shortlist. Do not use global term
//! statistics: records in unrelated projects must not affect the order.
use super::{is_cjk, is_personal_memory_query, search_terms, Store};
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

pub(super) fn stem(word: &str) -> &str {
    if word.len() > 3 && word.bytes().all(|b| b.is_ascii_alphabetic()) {
        for suffix in ["ing", "ed", "s"] {
            if let Some(base) = word.strip_suffix(suffix) {
                if base.len() >= 3 && !word.ends_with("ss") {
                    return base
                        .strip_suffix('e')
                        .filter(|s| s.len() >= 3)
                        .unwrap_or(base);
                }
            }
        }
        if word.ends_with('e') && !word.ends_with("ee") {
            return &word[..word.len() - 1];
        }
    }
    word
}

/// Short speaker-prefixed quotations. Multi-line notes, URLs and user
/// preferences must not participate in dialogue expansion.
fn speaker(e: &Entry) -> Option<&str> {
    if e.memory_type != "knowledge"
        || e.summary.contains('\n')
        || e.source_conversation_id.is_none()
    {
        return None;
    }
    let (name, _) = e.summary.split_once(": ")?;
    (name.len() <= 40 && !name.is_empty() && name.chars().all(|c| c.is_alphabetic() || c == ' '))
        .then_some(name)
}

/// A question and the reply to it can contain different halves of the
/// evidence. Use insertion proximity only as a weak scoring signal. Never
/// include the previous speaker's text as a quote from the current speaker.
fn dialogue_edges(store: &Store, entries: &mut Vec<Entry>) -> Result<Vec<(usize, usize)>> {
    let seeds: Vec<_> = entries
        .iter()
        .enumerate()
        .filter_map(|(i, e)| speaker(e).map(|_| i))
        .take(128)
        .collect();
    if seeds.is_empty() {
        return Ok(vec![]);
    }
    let mut ids: HashMap<_, _> = entries
        .iter()
        .enumerate()
        .map(|(i, e)| (e.id.clone(), i))
        .collect();
    let mut edges = vec![];
    let conn = store.memory_conn.lock().unwrap();
    // Join a bounded set in one read. Verify revisions and authorization
    // again, in case a record changed between the two reads.
    let json: Vec<_> = seeds
        .iter()
        .map(|&i| {
            let e = &entries[i];
            serde_json::json!([
                e.id,
                e.updated_at,
                e.scope_type,
                e.scope_id,
                e.source_conversation_id
            ])
        })
        .collect();
    let mut stmt = conn.prepare_cached(
        "SELECT seed.key AS position, b.* FROM json_each(?1) seed
         JOIN memory_entries a ON a.id=json_extract(seed.value,'$[0]')
         JOIN memory_entries b ON b.rowid=a.rowid+1
         AND b.scope_type=a.scope_type AND b.scope_id=a.scope_id
         AND b.source_conversation_id=a.source_conversation_id AND b.source_session_id IS a.source_session_id
         AND b.memory_type=a.memory_type
         WHERE a.updated_at=json_extract(seed.value,'$[1]') AND a.scope_type=json_extract(seed.value,'$[2]')
         AND a.scope_id=json_extract(seed.value,'$[3]') AND a.source_conversation_id=json_extract(seed.value,'$[4]')
         AND a.memory_type='knowledge' AND a.status='active' AND b.status='active'
         AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday('now'))
         AND (b.expires_at IS NULL OR julianday(b.expires_at)>julianday('now')) ORDER BY seed.key")?;
    let rows = stmt.query_map([serde_json::to_string(&json)?], |row| {
        Ok((
            row.get::<_, usize>("position")?,
            Store::row_to_workspace_memory(row)?,
        ))
    })?;
    for row in rows {
        let (position, b) = row?;
        let i = seeds[position];
        let Some(b) = super::super::ingest::for_recall(b) else {
            continue;
        };
        if speaker(&b).is_none() || speaker(&b) == speaker(&entries[i]) {
            continue;
        }
        let next = *ids.entry(b.id.clone()).or_insert_with(|| {
            entries.push(b);
            entries.len() - 1
        });
        edges.push((i, next));
    }
    Ok(edges)
}

pub(super) fn rerank(
    store: &Store,
    entries: &mut Vec<Entry>,
    query: &str,
    exact_identity: bool,
) -> Result<()> {
    let query = query.trim().to_lowercase();
    let terms = search_terms(&query);
    if entries.is_empty() || terms.is_empty() {
        return Ok(());
    }
    let mut words = HashMap::new();
    let mut cjk = Vec::new();
    for (i, term) in terms.iter().enumerate() {
        if term.chars().any(is_cjk) {
            cjk.push((i, term.as_str()));
        } else {
            words.insert(stem(term), i);
        }
    }
    let original = entries.len();
    // An exact identifier is already verified on every row. Never expand
    // that set to another speaker or remove a formatted phone as a weak stem.
    let edges = if exact_identity {
        Vec::new()
    } else {
        dialogue_edges(store, entries)?
    };
    let names: HashSet<_> = entries
        .iter()
        .filter_map(speaker)
        .map(str::to_lowercase)
        .filter(|name| words.contains_key(stem(name)))
        .collect();
    let mut frequency = vec![0.; terms.len()];
    let mut features = Vec::with_capacity(entries.len());
    let mut total_length = 0;
    let first_person = query
        .split(|c: char| !c.is_alphabetic())
        .any(|w| matches!(w, "i" | "my" | "me"));
    for entry in entries.iter() {
        let mut counts = vec![0.; terms.len()];
        let mut stated = vec![0.; terms.len()];
        let mut exact = 0.0_f64;
        let mut length = 0;
        let tags = entry.tags.join(" ");
        let evidence = if entry.memory_type == "user_trait" {
            None
        } else {
            entry.source_text.as_deref()
        };
        for (field, weight) in [
            (entry.summary.as_str(), 1.0),
            (entry.title.as_str(), 1.5),
            (tags.as_str(), 1.1),
            (entry.details.as_deref().unwrap_or(""), 0.7),
            (evidence.unwrap_or(""), 0.7),
        ] {
            if field.is_empty() {
                continue;
            }
            let text = field.to_lowercase();
            length += text.len();
            if text.contains(&query) {
                exact = exact.max(weight);
            }
            for (i, term) in &cjk {
                counts[*i] += weight * text.matches(term).take(8).count() as f64;
            }
            if !words.is_empty() {
                for line in text.lines() {
                    // In a dialogue, prefer what a person says about themselves
                    // over repetitions in long answers or instructions.
                    let direct = first_person
                        && line.split_ascii_whitespace().take(32).any(|word| {
                            matches!(word, "i" | "my" | "i'm" | "i've" | "i’ll" | "i’ve" | "i’m")
                        });
                    let boost = if line.ends_with('?') { 0.35 } else { 1.0 };
                    for token in line.split(|c: char| !c.is_alphanumeric() && c != '_' || is_cjk(c))
                    {
                        if let Some(&i) = words.get(stem(token)) {
                            counts[i] += weight;
                            if direct {
                                stated[i] += boost * weight;
                            }
                        }
                    }
                }
            }
        }
        for (i, &tf) in counts.iter().enumerate() {
            if tf > 0. {
                frequency[i] += 1.;
            }
        }
        total_length += length;
        features.push((counts, stated, length, exact));
    }
    let n = entries.len() as f64;
    let avg_len = (total_length as f64 / n).max(1.);
    let idf: Vec<_> = frequency
        .iter()
        .map(|df| ((n + 1.) / (df + 0.5)).ln())
        .collect();
    let personal = is_personal_memory_query(&query);
    let mut scores: Vec<f64> = features
        .iter()
        .map(|(counts, stated, len, exact)| {
            let norm = 1.2 * (0.45 + 0.55 * *len as f64 / avg_len);
            counts
                .iter()
                .zip(&idf)
                .zip(stated)
                .map(|((&tf, &weight), &personal_tf)| {
                    weight * (tf * 2.2 / (tf + norm) + 2.4 * personal_tf / (personal_tf + 0.65))
                })
                .sum::<f64>()
                + exact * 0.6
        })
        .collect();
    let direct = scores.clone();
    for (prev, next) in edges {
        let question = entries[prev].summary.contains('?');
        scores[next] += direct[prev] * if question { 0.78 } else { 0.32 };
        scores[prev] += direct[next] * 0.15;
    }
    let mut ranked: Vec<_> = entries
        .drain(..)
        .zip(scores)
        .enumerate()
        .filter_map(|(i, (entry, mut score))| {
            if let Some(name) = speaker(&entry) {
                if !names.is_empty() && names.contains(&name.to_lowercase()) {
                    score *= 1.85;
                }
                if entry.summary.ends_with('?') {
                    score *= 0.8;
                }
            }
            // Prefix FTS expansion also finds unrelated longer tokens. Keep
            // only actual token/inflection matches or original literal hits.
            if i >= original && (score <= 0. || names.is_empty()) {
                return None;
            }
            if !exact_identity && score == 0. && !words.is_empty() {
                let text = format!(
                    "{} {} {} {} {}",
                    entry.title,
                    entry.summary,
                    entry.details.as_deref().unwrap_or(""),
                    entry.tags.join(" "),
                    entry.source_text.as_deref().unwrap_or("")
                )
                .to_lowercase();
                if !terms.iter().any(|term| text.contains(term)) {
                    return None;
                }
            }
            score *=
                1.0 + 0.035 * f64::from(entry.lifecycle.evidence_count.min(5).saturating_sub(1));
            Some((entry, score))
        })
        .collect();
    ranked.sort_by(|(a, x), (b, y)| {
        (personal && b.scope_type == "user")
            .cmp(&(personal && a.scope_type == "user"))
            .then_with(|| y.total_cmp(x))
    });
    entries.extend(ranked.into_iter().map(|(e, _)| e));
    Ok(())
}
