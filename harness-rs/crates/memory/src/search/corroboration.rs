//! One-hop pseudo-relevance feedback on a small, already authorized pool.
//! For example, a project may be named only in the first and third reports.
//! Shared rare terms from several independent sources can connect these
//! reports even when the user asks about "projects" in the aggregate.
//! This is a temporary ordering signal. It never writes an inferred fact.
use super::{is_cjk, IdentityQuery};
use crate::local_model::Similarity;
use std::collections::{BTreeSet, HashMap, HashSet};
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

type Terms = BTreeSet<String>;
const LIMIT: usize = 32;

fn terms(text: &str) -> Terms {
    let mut found = Terms::new();
    let lower = text.to_lowercase();
    for word in lower.split(|ch: char| !ch.is_alphabetic() || is_cjk(ch)) {
        if word.len() >= 4
            && word.len() <= 64
            && !matches!(
                word,
                "this"
                    | "that"
                    | "have"
                    | "been"
                    | "there"
                    | "with"
                    | "from"
                    | "what"
                    | "where"
                    | "want"
                    | "thinking"
                    | "recently"
                    | "looking"
                    | "would"
                    | "about"
                    | "when"
                    | "while"
                    | "into"
                    | "they"
                    | "these"
                    | "also"
                    | "just"
                    | "some"
                    | "trying"
                    | "still"
                    | "could"
                    | "really"
                    | "need"
                    | "advice"
                    | "something"
                    | "should"
                    | "help"
                    | "getting"
                    | "tips"
                    | "ideas"
                    | "make"
                    | "time"
                    | "good"
                    | "like"
                    | "last"
                    | "since"
                    | "weeks"
                    | "recommendations"
                    | "started"
                    | "after"
                    | "interested"
                    | "their"
                    | "your"
                    | "because"
                    | "more"
                    | "than"
            )
        {
            found.insert(word.to_owned());
        }
    }
    let mut prev = None;
    for ch in lower.chars() {
        if is_cjk(ch) {
            if let Some(last) = prev {
                found.insert(format!("{last}{ch}"));
            }
            prev = Some(ch);
        } else {
            prev = None;
        }
    }
    found
}

struct Source<'a> {
    pos: usize,
    thread: &'a str,
    terms: Terms,
    value: f32,
}

/// Compare different threads, using at most one vote per result. A rare
/// name that only occurs in the query is covered by the base ranker.
fn link(group: &[Source<'_>], query: &Terms) -> Vec<(usize, f32)> {
    let mut frequency = HashMap::new();
    let mut anchors = Vec::new();
    let mut seen = HashSet::new();
    for doc in group {
        if seen.insert(doc.thread) && anchors.len() < 3 {
            anchors.push(doc)
        }
        for word in &doc.terms {
            *frequency.entry(word).or_insert(0usize) += 1
        }
    }
    let n = group.len() as f32;
    group
        .iter()
        .skip(1)
        .map(|doc| {
            let mut bonus = 0.0f32;
            for anchor in &anchors {
                if anchor.thread == doc.thread {
                    continue;
                }
                let mut shared = 0.;
                for word in anchor.terms.intersection(&doc.terms) {
                    if query.contains(word) {
                        continue;
                    }
                    let count = frequency[word] as f32;
                    if count < n * 0.35 {
                        shared += ((n + 1.) / (count + 1.)).ln().powi(2);
                    }
                }
                let norm = (doc.terms.len() * anchor.terms.len()).max(4) as f32;
                bonus = bonus.max((0.5 * shared / norm.sqrt()).min(1.0));
            }
            (doc.pos, doc.value + bonus * 0.7)
        })
        .collect()
}

/// Support cross-session questions without treating a repeated reply in
/// one thread as another independent report. Only inspect user words
/// inside the current, already authorized shortlist. No inferred text
/// crosses the evidence boundary.
pub(super) fn correlate_history<'a>(
    query: &str,
    ranked: &mut [(usize, f32)],
    refined: &[f32],
    statement: impl Fn(usize) -> Option<(&'a str, &'a str)>,
) {
    if ranked.len() < 6 {
        return;
    }
    let n = if refined.is_empty() {
        ranked.len()
    } else {
        refined.len()
    }
    .min(LIMIT);
    let peak = ranked[0].1.max(1e-6);
    let mut threads = HashSet::new();
    let mut direct = Vec::new();
    for (pos, &(index, base)) in ranked.iter().take(n).enumerate() {
        let Some((thread, text)) = statement(index) else {
            continue;
        };
        if !threads.insert(thread)
            || text.len() > 4096
            || !worldbase_privacy::memory_identifiers(text).is_empty()
        {
            continue;
        }
        let words = terms(text);
        if !words.is_empty() {
            direct.push(Source {
                pos,
                thread,
                terms: words,
                value: refined.get(pos).copied().unwrap_or(base / peak),
            });
        }
    }
    if direct.len() < 6 {
        return;
    }
    let mut order = link(&direct, &terms(query));
    order.sort_by(|a, b| b.1.total_cmp(&a.1));
    let old = ranked[..n].to_vec();
    for (target, (winner, _)) in direct.iter().skip(1).zip(order) {
        ranked[target.pos] = old[winner];
    }
}

pub(super) fn reorder(
    query: &str,
    ranked: &mut [(Entry, f64)],
    scores: &[f32],
    semantic: &HashMap<String, Similarity>,
) {
    if ranked.len() < 6 || semantic.is_empty() {
        return;
    }
    let peak = ranked[0].1.max(1e-6) as f32;
    let max = if scores.is_empty() {
        LIMIT
    } else {
        scores.len().min(LIMIT)
    };
    let query = terms(query);
    // Only exchange positions inside a scope. Keep the best direct hit
    // for each scope, all pins and the positions of other note types.
    let order = {
        let mut groups: HashMap<(&str, &str), Vec<_>> = HashMap::new();
        for (pos, (e, score)) in ranked.iter().take(max).enumerate() {
            if e.memory_type != "knowledge" || e.pinned || *score <= 0.0 {
                continue;
            }
            let Some(thread) = e
                .source_conversation_id
                .as_deref()
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            let Some(focus) = semantic.get(&e.id).and_then(|v| v.focus(e)) else {
                continue;
            };
            if IdentityQuery::contains_identifier(e) {
                continue;
            }
            let words = terms(&focus);
            if words.is_empty() {
                continue;
            }
            groups
                .entry((&e.scope_type, &e.scope_id))
                .or_default()
                .push(Source {
                    pos,
                    thread,
                    terms: words,
                    value: scores.get(pos).copied().unwrap_or(*score as f32 / peak),
                });
        }
        let mut order: Vec<_> = (0..max.min(ranked.len())).collect();
        for docs in groups.values().filter(|docs| docs.len() >= 6) {
            let mut results = link(docs, &query);
            results.sort_by(|a, b| b.1.total_cmp(&a.1));
            for (doc, (winner, _)) in docs.iter().skip(1).zip(results) {
                order[doc.pos] = winner
            }
        }
        order
    };
    let mut positions: Vec<_> = (0..order.len()).collect();
    for (target, original) in order.into_iter().enumerate() {
        let at = positions.iter().position(|&p| p == original).unwrap();
        positions.swap(at, target);
        ranked.swap(at, target);
    }
}

/// A follow-up about a particular event can need its beginning too.
/// E.g. "what did I ship yesterday?" may find the name of a project,
/// while an earlier first-hand report about the same release omits
/// "ship". Give one of the existing candidates a chance on this page.
/// Keep four direct hits and never change which evidence is accessible.
pub(super) fn trace_named_event<'a, T>(
    query: &str,
    ranked: &mut [T],
    statement: impl Fn(&T) -> Option<(&'a str, &'a str)>,
) {
    use regex::Regex;
    use std::sync::LazyLock;
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?:"([^"\n]{3,56})"|“([^”\n]{3,56})”|《([^》\n]{3,56})》|「([^」\n]{3,56})」|`([^`\n]{3,56})`)"#
    ).unwrap()
    });
    if ranked.len() <= 5 {
        return;
    }
    let Some((thread, text)) = statement(&ranked[0]) else {
        return;
    };
    if text.len() > 2200
        || !crate::local_model::experiential(text)
        || !worldbase_privacy::memory_identifiers(text).is_empty()
    {
        return;
    }
    let mut name = None;
    for c in NAME.captures_iter(text) {
        let title = c.iter().skip(1).flatten().next().unwrap().as_str();
        let letters = title.chars().filter(|c| c.is_alphabetic()).count();
        if letters < if title.chars().any(is_cjk) { 3 } else { 6 }
            || !title
                .chars()
                .all(|c| c.is_alphanumeric() || " .-_".contains(c))
            || title.trim() != title
            || query.contains(title)
        {
            continue;
        }
        if name.is_some_and(|already| already != title) {
            return;
        }
        name = Some(title);
    }
    let Some(title) = name else { return };
    let mut matched = None;
    for (pos, entry) in ranked.iter().enumerate().take(96).skip(1) {
        let Some((other, text)) = statement(entry) else {
            continue;
        };
        if other == thread
            || text.len() > 2200
            || !text.contains(title)
            || !crate::local_model::experiential(text)
            || !worldbase_privacy::memory_identifiers(text).is_empty()
            || !NAME
                .captures_iter(text)
                .any(|c| c.iter().skip(1).flatten().any(|m| m.as_str() == title))
        {
            continue;
        }
        if pos < 5 {
            return;
        }
        // A common label shared by many conversations is a poor link.
        if matched.is_some_and(|(_, prev)| other != prev) {
            return;
        }
        matched.get_or_insert((pos, other));
    }
    if let Some((pos, _)) = matched {
        ranked[4..=pos].rotate_right(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_unique_title_can_reconnect_an_event_to_an_earlier_report() {
        let first = ("one", "今天我完成了《海上星光》的校订。");
        let earlier = ("two", "我上个月投了《海上星光》的初稿。");
        let docs = [
            first,
            ("one", "我今天完成了其他工作。"),
            ("3", "工作"),
            ("4", "记录"),
            ("5", "一条"),
            ("6", "两条"),
            earlier,
        ];
        let mut ranked = docs;
        trace_named_event("我昨天校订了什么", &mut ranked, |a| Some(*a));
        assert_eq!(&ranked[..4], &docs[..4]);
        assert_eq!(ranked[4], earlier);
        for blocked in [
            ("one", earlier.1),
            ("two", "我上个月投了《海上星光二》的初稿。"),
            ("two", "我明天想再看看《海上星光》"),
            ("two", "我修订了《海上星光》，联系 a@example.org"),
        ] {
            let mut ranked = docs;
            ranked[6] = blocked;
            let old = ranked;
            trace_named_event("我昨天校订了什么", &mut ranked, |a| Some(*a));
            assert_eq!(ranked, old);
        }
        let mut frequent = docs.to_vec();
        frequent.push(("other", earlier.1));
        trace_named_event("我昨天校订了什么", &mut frequent, |a| Some(*a));
        assert_eq!(frequent[..7], docs);
    }

    #[test]
    fn only_cross_thread_nonquery_clues_contribute() {
        let docs = [
            ("a", "Orchid release 验收清单"),
            ("b", "editor theme"),
            ("c", "local application"),
            ("d", "release 验收清单"),
            ("a", "Orchid"),
            ("e", "release"),
            ("f", "mobile notes"),
        ]
        .into_iter()
        .enumerate()
        .map(|(pos, (thread, s))| Source {
            pos,
            thread,
            terms: terms(s),
            value: 0.5,
        })
        .collect::<Vec<_>>();
        let changes = link(&docs, &terms("release"));
        assert!(changes.iter().all(|(pos, score)| if *pos == 3 {
            *score > 0.5
        } else {
            *score == 0.5
        }));
    }
}
