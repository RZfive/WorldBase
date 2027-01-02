//! Preserve ordered phrases in titles, issue numbers and package names.
//! A literal span from the original request and its final reply may each
//! contribute. Keep the adjustment inside the already ranked prefix.
use super::EpisodeIndex;
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

fn pairs<'a>(text: &'a str, mut accept: impl FnMut((&'a str, &'a str))) {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\p{Han}|[\p{L}&&[^\p{Han}]]+|\p{N}+").unwrap());
    let mut last: Option<(&str, usize)> = None;
    for m in WORD.find_iter(text) {
        if let Some((a, end)) = last {
            let gap = &text[end..m.start()];
            if gap.len() <= 6 && !gap.contains(['\r', '\n']) {
                accept((a, m.as_str()));
            }
        }
        last = Some((m.as_str(), m.end()));
    }
}

fn prefix(text: &str) -> String {
    text.chars().take(4600).collect::<String>().to_lowercase()
}

fn coverage(query: &[(&str, &str)], text: &str) -> f32 {
    let mut seen = 0u128;
    pairs(&prefix(text), |pair| {
        if let Ok(i) = query.binary_search(&pair) {
            seen |= 1u128 << i
        }
    });
    seen.count_ones() as f32 / query.len() as f32
}

fn terms(text: &str) -> Vec<(&str, &str)> {
    let mut set = HashSet::new();
    pairs(text, |pair| {
        if set.len() < 128 {
            set.insert(pair);
        }
    });
    let mut sorted: Vec<_> = set.into_iter().collect();
    sorted.sort_unstable();
    sorted
}

impl EpisodeIndex {
    pub(super) fn match_phrases(&self, query: &str, ranked: &mut [(usize, f32)], refined: &[f32]) {
        let n = if refined.is_empty() {
            ranked.len().min(32)
        } else {
            refined.len()
        };
        if n < 2 {
            return;
        }
        let text = query.to_lowercase();
        let terms = terms(&text);
        if terms.len() < 2 {
            return;
        }
        let peak = ranked[0].1.max(1e-6);
        let mut votes = Vec::with_capacity(n);
        for (pos, &(i, raw)) in ranked.iter().take(n).enumerate() {
            let start = self.docs[i].turn;
            let end = i + self.docs[i..].partition_point(|next| next.turn == start);
            let request = &self.docs[start];
            let last = &self.docs[end - 1];
            let asked = if !request.assistant {
                coverage(&terms, &request.text)
            } else {
                0.
            };
            let answer = if last.assistant {
                coverage(&terms, &last.text)
            } else {
                0.
            };
            // Long replies get many more opportunities for incidental
            // matches. Apply a small bounded length normalization.
            let length = last.text.chars().take(4600).count().max(20) as f32;
            let score = refined.get(pos).copied().unwrap_or(raw / peak)
                + 0.45 * asked
                + 0.25 * answer.max(asked)
                - 0.016 * length.ln();
            votes.push((score, ranked[pos]));
        }
        votes.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (slot, (_, entry)) in ranked.iter_mut().zip(votes) {
            *slot = entry
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn package_names_identifiers_and_word_order_are_preserved() {
        let wanted = terms("plugin-42 发布清单");
        assert_eq!(coverage(&wanted, "PLUGIN_42 发布清单"), 1.);
        assert!(coverage(&wanted, "42 plugin 清单发布") < 0.5);
        assert_eq!(coverage(&terms("météo du jour"), "météo\ndu jour"), 0.5);
        assert_eq!(
            coverage(&terms("release notes first"), "release notes release notes"),
            0.5
        );
    }
}
