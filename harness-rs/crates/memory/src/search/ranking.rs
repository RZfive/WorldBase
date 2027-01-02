//! Local reranking on the already scoped shortlist. Do not use global term
//! statistics: records in unrelated projects must not affect the order.
use super::{facets::Facet, is_cjk, is_personal_memory_query, search_terms, IdentityQuery, Store};
use crate::reranker::Reranker;
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

mod dialogue;
pub(super) use dialogue::inflection;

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
pub(super) fn speaker(e: &Entry) -> Option<&str> {
    quoted(e).map(|(name, _)| name)
}
pub(super) fn quoted(e: &Entry) -> Option<(&str, &str)> {
    if e.memory_type != "knowledge"
        || e.summary.contains(['\n', '\r'])
        || e.source_conversation_id
            .as_ref()
            .is_none_or(|v| v.trim().is_empty())
    {
        return None;
    }
    let (name, rest) = e.summary.split_at(e.summary.find([':', '：'])?);
    let body = rest
        .strip_prefix(": ")
        .or_else(|| rest.strip_prefix('：'))?
        .trim_start();
    let name = name.trim();
    (name.len() <= 40
        && !name.is_empty()
        && !body.is_empty()
        && name.chars().all(|c| c.is_alphabetic() || c == ' '))
    .then_some((name, body))
}

/// A question and the reply to it can contain different halves of the
/// evidence. Use insertion proximity only as a weak scoring signal. Never
/// include the previous speaker's text as a quote from the current speaker.
fn dialogue_edges(
    store: &Store,
    entries: &mut Vec<Entry>,
    both: bool,
) -> Result<Vec<(usize, usize)>> {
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
        "SELECT seed.key AS position,b.rowid<a.rowid AS earlier, b.* FROM json_each(?1) seed
         JOIN memory_entries a ON a.id=json_extract(seed.value,'$[0]')
         JOIN memory_entries b ON b.rowid IN (a.rowid+1,CASE WHEN ?2 THEN a.rowid-1 END)
         AND b.scope_type=a.scope_type AND b.scope_id=a.scope_id
         AND b.source_conversation_id=a.source_conversation_id AND b.source_session_id IS a.source_session_id
         AND b.memory_type=a.memory_type
         WHERE a.updated_at=json_extract(seed.value,'$[1]') AND a.scope_type=json_extract(seed.value,'$[2]')
         AND a.scope_id=json_extract(seed.value,'$[3]') AND a.source_conversation_id=json_extract(seed.value,'$[4]')
         AND a.memory_type='knowledge' AND a.status='active' AND b.status='active'
         AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday('now'))
         AND (b.expires_at IS NULL OR julianday(b.expires_at)>julianday('now')) ORDER BY seed.key,earlier")?;
    let rows = stmt.query_map(
        rusqlite::params![serde_json::to_string(&json)?, both],
        |row| {
            Ok((
                row.get::<_, usize>("position")?,
                row.get::<_, bool>("earlier")?,
                Store::row_to_workspace_memory(row)?,
            ))
        },
    )?;
    let ceiling = entries.len() + 128;
    for row in rows {
        let (position, earlier, b) = row?;
        let i = seeds[position];
        let Some(b) = super::super::ingest::for_recall(b) else {
            continue;
        };
        // A shared transcript is not itself a reason to bring a
        // neighbouring contact into the result. Identifier queries take
        // the exact path and do not create dialogue edges at all.
        if speaker(&b).is_none()
            || speaker(&b) == speaker(&entries[i])
            || IdentityQuery::contains_identifier(&b)
            || IdentityQuery::contains_identifier(&entries[i])
        {
            continue;
        }
        if entries.len() >= ceiling && !ids.contains_key(&b.id) {
            continue;
        }
        let next = *ids.entry(b.id.clone()).or_insert_with(|| {
            entries.push(b);
            entries.len() - 1
        });
        edges.push(if earlier { (next, i) } else { (i, next) });
    }
    if both {
        edges.sort_unstable();
        edges.dedup();
    }
    Ok(edges)
}

pub(super) fn rerank(
    store: &Store,
    entries: &mut Vec<Entry>,
    query: &str,
    exact_identity: bool,
    reference: chrono::NaiveDate,
    semantic: &HashMap<String, crate::local_model::Similarity>,
    ranker: Option<&Reranker>,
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
        let both = semantic.is_empty()
            && entries
                .iter()
                .filter_map(speaker)
                .any(|s| dialogue::mentioned(&query, &s.to_lowercase()));
        dialogue_edges(store, entries, both)?
    };
    let names: HashSet<_> = entries
        .iter()
        .filter_map(speaker)
        .map(str::to_lowercase)
        .filter(|name| dialogue::mentioned(&query, name))
        .collect();
    let named = !names.is_empty() && !exact_identity && semantic.is_empty() && !edges.is_empty();
    let mut normal = HashMap::new();
    if named {
        for (i, t) in terms.iter().enumerate() {
            let root = dialogue::inflection(t);
            if root != t {
                normal.insert(stem(root), i);
            }
        }
    }
    let mut frequency = vec![0.; terms.len()];
    let mut statement_frequency = vec![0.; terms.len()];
    let mut features = Vec::with_capacity(entries.len());
    let mut total_length = 0;
    let first_person = query
        .split(|c: char| !c.is_alphabetic())
        .any(|w| matches!(w, "i" | "my" | "me"));
    for entry in entries.iter() {
        let fold = named && speaker(entry).is_some();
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
                        && line
                            .split(|c: char| !c.is_alphabetic())
                            .filter(|w| !w.is_empty())
                            .take(36)
                            .any(|word| matches!(word, "i" | "my"));
                    let boost = if line.ends_with('?') { 0.40 } else { 1.0 };
                    for (position, token) in line
                        .split(|c: char| !c.is_alphanumeric() && c != '_' || is_cjk(c))
                        .filter(|s| !s.is_empty())
                        .enumerate()
                    {
                        let mut hit = words.get(stem(token));
                        if hit.is_none() && fold {
                            let lemma = stem(dialogue::inflection(token));
                            hit = normal.get(lemma).or_else(|| words.get(lemma));
                        }
                        if let Some(&i) = hit {
                            counts[i] += weight;
                            if direct {
                                stated[i] +=
                                    boost * weight * if position < 60 { 1.0 } else { 0.35 };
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
            if stated[i] > 0. {
                statement_frequency[i] += 1.;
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
    let assertion: Vec<_> = terms
        .iter()
        .enumerate()
        .map(|(i, term)| {
            let specificity = match term.as_str() {
                "order" | "earliest" | "latest" | "starting" | "new" | "old" | "time" | "days"
                | "weeks" | "months" | "years" | "year" | "week" | "month" | "today" | "day"
                | "most" | "two" | "three" | "four" | "five" | "six" | "since" | "took"
                | "current" | "someone" | "something" | "things" | "think" | "would" | "long"
                | "type" | "types" | "going" | "take" | "use" | "used" | "using" => 0.34,
                _ => 1.0,
            };
            let df = statement_frequency[i];
            (specificity, ((n + 1.) / (df + 0.5)).ln())
        })
        .collect();
    let term_salience = if named {
        terms
            .iter()
            .map(|term| dialogue::salience(term, &names))
            .collect()
    } else {
        Vec::new()
    };
    let mut scores: Vec<f64> = features
        .iter()
        .zip(entries.iter())
        .map(|((counts, stated, len, exact), e)| {
            let labelled = named && speaker(e).is_some();
            let norm = 1.2 * (0.45 + 0.55 * *len as f64 / avg_len);
            counts
                .iter()
                .zip(&idf)
                .zip(stated)
                .enumerate()
                .map(|(i, ((&tf, &weight), &personal_tf))| {
                    let literal = weight * tf * 2.2 / (tf + norm);
                    if !first_person {
                        return literal * if labelled { term_salience[i] } else { 1. };
                    }
                    let (specificity, personal_idf) = assertion[i];
                    specificity
                        * (literal
                            + 3.0 * (weight * 0.50 + personal_idf * 0.50) * personal_tf
                                / (personal_tf + 0.45))
                })
                .sum::<f64>()
                + exact * 0.6
        })
        .collect();
    // Speaker labels are common across short replies and can dominate a
    // sentence vector. Give the text a smaller vote here and propagate it
    // through the same question/reply edges as the literal terms.
    let peak = scores.iter().copied().fold(0.0f64, f64::max).max(0.1);
    for (entry, score) in entries.iter().zip(&mut scores) {
        if let Some(similarity) = semantic.get(&entry.id) {
            let weight = if speaker(entry).is_some() { 1.20 } else { 1.25 };
            if *score > 0. || similarity.eligible() {
                *score += peak
                    * (weight * f64::from(similarity.score.max(0.0))
                        + 1.2 * f64::from(similarity.support));
            }
        }
    }
    let facet = (!exact_identity).then(|| Facet::parse(&query)).flatten();
    if let Some(facet) = facet {
        for (entry, score) in entries.iter().zip(&mut scores) {
            if facet.accepts(entry) {
                *score += 0.5 * peak
            }
        }
    }
    if !exact_identity {
        if let Some(window) = super::temporal::Window::parse(&query, reference) {
            // Boost matching evidence, never admit an unrelated item solely
            // for its date or confuse "last accessed" with "last stated".
            let peak = scores.iter().copied().fold(0.0f64, f64::max);
            let event = names.is_empty()
                && crate::local_model::first_person(&query)
                && !super::temporal::about_speech(&query);
            for (e, score) in entries.iter().zip(&mut scores) {
                if *score > 0. && e.memory_type == "knowledge" {
                    let source = e
                        .lifecycle
                        .last_confirmed_at
                        .as_ref()
                        .unwrap_or(&e.created_at);
                    let date = super::temporal::local_date(source);
                    let support =
                        if event && e.scope_type == "user" && e.source_conversation_id.is_some() {
                            window.account_weight(date, &e.summary)
                        } else {
                            window.weight(date)
                        };
                    *score += 0.58 * peak * f64::from(support * window.precision());
                }
            }
        }
    }
    let direct = scores.clone();
    let mut indirect = Vec::new();
    if named {
        indirect.resize(entries.len(), 0.);
        dialogue::topic(&query, entries, &edges, &names, &direct, &mut indirect);
    }
    let mut prompts = HashMap::new();
    for (prev, next) in edges {
        let question = entries[prev].summary.contains(['?', '？']);
        if question && ranker.is_some() {
            prompts.insert(
                entries[next].id.clone(),
                entries[prev].summary.chars().take(360).collect::<String>(),
            );
        }
        scores[next] += direct[prev] * if question { 0.78 } else { 0.32 };
        scores[prev] += direct[next] * 0.15;
    }
    if !exact_identity && semantic.is_empty() {
        dialogue::weigh(&query, entries, &names, &mut scores);
    }
    let mut additions = Vec::with_capacity(indirect.len());
    let mut ranked: Vec<_> = entries
        .drain(..)
        .zip(scores)
        .enumerate()
        .filter_map(|(i, (entry, mut score))| {
            let before = score;
            if let Some((name, body)) = quoted(&entry) {
                let asked_about = !names.is_empty() && names.contains(&name.to_lowercase());
                let identified = IdentityQuery::contains_identifier(&entry);
                if !exact_identity
                    && !names.is_empty()
                    && identified
                    && !dialogue::asks_for_contact(&query)
                    && !dialogue::separate_hit(&entry, &terms, &names)
                {
                    return None;
                }
                if i >= original && !asked_about && direct[i] <= 0. {
                    return None;
                }
                // A named speaker can report an event and ask a follow-up
                // in the same quote. Test the sentences independently.
                let ends_in_question = entry.summary.trim_end().ends_with(['?', '？']);
                let can_compare = semantic.is_empty()
                    && !exact_identity
                    && (asked_about || ends_in_question)
                    && entry.summary.len() <= 4096
                    && !identified;
                let reported = can_compare && {
                    crate::local_model::statement_spans(body)
                        .into_iter()
                        .any(|(_, fact)| fact)
                };
                if asked_about {
                    if reported {
                        score *= 1.20;
                    }
                    // A semantic comparison strips the name and therefore
                    // needs a stronger speaker prior. Keep the literal score
                    // balanced when there is no model vote.
                    score *= if semantic.is_empty() { 1.85 } else { 2.2 };
                    if !semantic.is_empty()
                        && body
                            .split(|c: char| !c.is_alphabetic())
                            .any(|token| matches!(token, "I" | "my" | "My" | "we" | "our" | "We"))
                    {
                        score *= 1.11;
                    }
                }
                if ends_in_question && !reported {
                    score *= if can_compare {
                        0.68
                    } else if semantic.is_empty() {
                        0.80
                    } else {
                        0.76
                    };
                }
            }
            // Prefix FTS expansion also finds unrelated longer tokens. Keep
            // only actual token/inflection matches or original literal hits.
            if i >= original && (score <= 0. || names.is_empty()) {
                return None;
            }
            if !exact_identity
                && score == 0.
                && !words.is_empty()
                && !semantic.get(&entry.id).is_some_and(|v| v.eligible())
            {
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
            if named {
                let scale = if before > 0. { score / before } else { 1. };
                additions.push(indirect[i] * scale);
            }
            Some((entry, score))
        })
        .collect();
    // A hint that depends on context cannot replace the strongest
    // independently supported quotation. It can help fill the remainder.
    if !additions.is_empty() {
        let best = ranked.iter().map(|(_, score)| *score).fold(0f64, f64::max);
        for ((_, score), extra) in ranked.iter_mut().zip(additions) {
            let cap = (best - *score).max(0.) * 0.95;
            *score += extra.min(cap);
        }
    }
    ranked.sort_by(|(a, x), (b, y)| {
        (personal && b.scope_type == "user")
            .cmp(&(personal && a.scope_type == "user"))
            .then_with(|| y.total_cmp(x))
    });
    let mut refined = Vec::new();
    if let Some(ranker) = ranker.filter(|_| !exact_identity && !ranked.is_empty()) {
        // A ranker cannot override the user-first partition, join unrelated
        // records, or invent a passage for an exact identifier lookup.
        let user_first = personal && ranked[0].0.scope_type == "user";
        let count = ranked
            .iter()
            .take_while(|(e, _)| !user_first || e.scope_type == "user")
            .count();
        let dialogue = !names.is_empty();
        if dialogue
            || ranked
                .iter()
                .take(count.min(8))
                .any(|(e, _)| e.summary.len() > 400)
        {
            refined = ranker.refine(
                &query,
                &mut ranked[..count],
                if dialogue {
                    1.2
                } else if first_person {
                    1.8
                } else {
                    0.9
                },
                |(_, score)| *score as f32,
                |(entry, _), include_context| {
                    let context = || passage(&entry.summary, &words, first_person);
                    if let Some(prior) = prompts.get(&entry.id) {
                        (format!("{prior}\n{}", entry.summary), None)
                    } else if let Some(focused) =
                        semantic.get(&entry.id).and_then(|s| s.focus(entry))
                    {
                        (
                            focused,
                            (include_context && first_person && !dialogue).then(context),
                        )
                    } else {
                        (context(), None)
                    }
                },
            );
        }
    }
    if !exact_identity && names.is_empty() && crate::local_model::first_person(&query) {
        super::corroboration::reorder(&query, &mut ranked, &refined, semantic);
    }
    // Preserve the strongest primary answer when the second leg of a
    // comparison is described using a different vocabulary. One extra
    // statement is sufficient and may not displace a different scope.
    if let Some(facet @ (Facet::Age | Facet::Siblings | Facet::Parents)) = facet {
        if let Some(pos) = ranked.iter().position(|(e, _)| facet.accepts(e)) {
            if pos > 1 {
                let scope = &ranked[pos].0.scope_id;
                if let Some(place) = (1..pos).find(|&idx| {
                    let e = &ranked[idx].0;
                    e.scope_type == "user" && &e.scope_id == scope && !e.pinned
                }) {
                    let item = ranked.remove(pos);
                    ranked.insert(place, item);
                }
            }
        }
    }
    entries.extend(ranked.into_iter().map(|(e, _)| e));
    Ok(())
}

// A first-person statement may be buried after a long response. Preserve
// chronological order in the short window presented to the cross-encoder.
fn passage(text: &str, words: &HashMap<&str, usize>, personal: bool) -> String {
    if text.len() <= 560 || !text.contains('\n') {
        return text.chars().take(1200).collect();
    }
    let mut lines = Vec::new();
    for (pos, line) in text
        .lines()
        .enumerate()
        .filter(|(_, s)| !s.trim().is_empty())
    {
        let lower = line.to_lowercase();
        let mut seen = HashSet::new();
        let mut score = 0.0f32;
        let mut count = 0;
        for token in lower
            .split(|c: char| !c.is_alphanumeric())
            .filter(|s| !s.is_empty())
        {
            count += 1;
            if let Some(i) = words.get(stem(token)) {
                if seen.insert(i) {
                    score += if count <= 150 { 1.0 } else { 0.4 };
                }
            }
        }
        score /= 1. + count as f32 / 350.;
        if personal && crate::local_model::first_person(line) {
            score = 2. * score + 1.
        }
        lines.push((score, pos, line));
    }
    lines.sort_by(|a, b| b.0.total_cmp(&a.0));
    lines.truncate(3);
    lines.sort_by_key(|x| x.1);
    lines
        .iter()
        .map(|x| x.2.chars().take(570).collect::<String>())
        .collect::<Vec<_>>()
        .join("\n")
}
