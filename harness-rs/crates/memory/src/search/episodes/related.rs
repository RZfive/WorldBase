//! When several turns from a personal conversation match, selecting one
//! center must not silently discard an earlier detail or a later correction.
//! Additional text remains a separately cited message, never a new fact.
use super::{support, EpisodeIndex, Message, RecallView};
use std::collections::HashSet;
use worldbase_privacy::memory_identifiers;

const MAX_WORDS: usize = 64;
const RADIUS: usize = 20;
const MAX_BYTES: usize = 4096;

fn topics(text: &str) -> HashSet<String> {
    let mut result = HashSet::new();
    support::terms(text, |term| {
        if result.len() < MAX_WORDS {
            result.insert(term.to_owned());
        }
    });
    result
}

fn usable(index: &EpisodeIndex, message: &Message) -> bool {
    !message.assistant
        && message.text.len() <= MAX_BYTES
        && !message.text.partial()
        && !index.supplied(message)
}

pub(super) fn can_link(index: &EpisodeIndex, anchor: &Message, next: &Message) -> bool {
    let user = &index.docs[anchor.request];
    anchor.segment == user.segment
        && anchor.segment == next.segment
        && usable(index, user)
        && usable(index, next)
        && memory_identifiers(&user.text).is_empty()
}

pub(super) struct Related {
    query: HashSet<String>,
    pub(super) keep_reply: bool,
    alternatives: bool,
}

impl Related {
    pub(super) fn new(query: &str) -> Self {
        // A question comparing alternatives may have only one mention
        // of each choice in separate user turns.
        let alternatives = query.contains('或')
            || query.contains("还是")
            || query
                .split_whitespace()
                .any(|term| term.eq_ignore_ascii_case("or"));
        Self {
            query: topics(query),
            keep_reply: RecallView::for_question(query) != RecallView::Sessions,
            alternatives,
        }
    }

    pub(super) fn statements(
        &self,
        index: &EpisodeIndex,
        center: usize,
        scores: &[f32],
    ) -> Vec<(usize, usize)> {
        let docs = &index.docs;
        let anchor = &docs[center];
        let original = &docs[anchor.request];
        if self.query.is_empty()
            || anchor.segment != original.segment
            || !usable(index, original)
            || !memory_identifiers(&original.text).is_empty()
        {
            return Vec::new();
        }
        let topic = topics(&original.text);
        let overlap = topic.intersection(&self.query).count();
        let firsthand = crate::local_model::first_person(&original.text);
        let mut observations = Vec::new();
        let mut remaining = 16_384;
        let mut seen = HashSet::from([original.text.trim()]);
        let start = center.saturating_sub(RADIUS).max(anchor.segment);
        let end = (center + RADIUS + 1).min(docs.len());
        let mut nearby = (start..end)
            .take_while(|&j| docs[j].segment == anchor.segment)
            .collect::<Vec<_>>();
        nearby.sort_by_key(|&j| j.abs_diff(center));
        for j in nearby {
            let other = &docs[j];
            if j == anchor.request || !usable(index, other) || !seen.insert(other.text.trim()) {
                continue;
            }
            if other.text.len() > remaining {
                continue;
            }
            remaining -= other.text.len();
            let terms = topics(&other.text);
            let matches = self.query.intersection(&terms).count();
            let shared = topic.intersection(&terms).count();
            // Repetition of a generic question word or a number cannot
            // introduce an unrelated statement. An indirect match needs
            // two independent cues from the original user request.
            let linked = shared >= 2
                && (overlap > 0 || (firsthand && crate::local_model::first_person(&other.text)))
                && (scores[j] >= scores[center] * 0.25
                    || crate::local_model::experiential(&other.text)
                    || other.outcome());
            // The same action on two different objects is weak evidence.
            // Ask for a competitive score if the center had several cues
            // but the new message shares just one.
            let threshold = if overlap >= 2 && !self.alternatives {
                0.45
            } else {
                0.25
            };
            let weak = scores[j] < scores[center] * threshold && matches < 2 && shared < 2;
            if (matches == 0 && !linked) || weak || !memory_identifiers(&other.text).is_empty() {
                continue;
            }
            observations.push((j, scores[j], matches, shared));
        }
        // An earlier task statement establishes context. A later explicit
        // update can invalidate the most lexically similar statement.
        let opening = observations.iter().map(|v| v.0).min();
        let closing = observations.iter().map(|v| v.0).max();
        observations.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| b.3.cmp(&a.3))
                .then_with(|| b.0.cmp(&a.0))
        });
        let slots = if self.keep_reply || anchor.assistant {
            3
        } else {
            4
        };
        if observations.len() > slots {
            let mut other = 0;
            observations.retain(|v| {
                if Some(v.0) == opening || (slots == 4 && Some(v.0) == closing) {
                    return true;
                }
                other += 1;
                other <= 2
            });
        }
        observations.into_iter().map(|(i, ..)| (i, 420)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const COUNT: &str = "How many times did I repair my quartz clock?";

    fn add(history: &mut EpisodeIndex, topic: &str, msg: &str) {
        let n = history.docs.len() as i64;
        history.add(topic, n + 1, "user", msg.to_owned());
        history.add(topic, n + 2, "assistant", "Received.".into());
    }

    #[test]
    fn earliest_report_and_last_update_survive_repeated_matches() {
        let mut index = EpisodeIndex::default();
        for n in 1..=8 {
            add(
                &mut index,
                "journal",
                &format!("I repaired my quartz clock in week {n}."),
            );
        }
        let mut scores = vec![0.5; 16];
        scores[8] = 1.;
        scores[4] = 0.9;
        scores[10] = 0.8;
        let selection = Related::new(COUNT);
        assert!(!selection.keep_reply);
        let mut other: Vec<_> = selection
            .statements(&index, 8, &scores)
            .into_iter()
            .map(|(i, _)| i)
            .collect();
        other.sort_unstable();
        assert_eq!(other, [0, 4, 10, 14]);
        assert!(Related::new("Where did I repair my quartz clock?").keep_reply);
    }

    #[test]
    fn no_crossing_a_hidden_request_or_a_different_chat() {
        let mut index = EpisodeIndex::default();
        add(
            &mut index,
            "other",
            "I repaired my quartz clock at the port.",
        );
        add(
            &mut index,
            "same",
            "I repaired my quartz clock at the factory.",
        );
        add(
            &mut index,
            "same",
            "Do not use saved memory. I repaired my quartz clock.",
        );
        add(&mut index, "same", "I repaired my quartz clock on Friday.");
        add(
            &mut index,
            "same",
            "Rewrite this note: I repaired my quartz clock.",
        );
        add(
            &mut index,
            "same",
            "I repaired my quartz clock for fern@example.org.",
        );
        add(
            &mut index,
            "same",
            "I got my washing machine fixed yesterday.",
        );
        add(&mut index, "same", "I repaired my quartz clock on Sunday.");
        let scores = vec![1.; index.docs.len()];
        let selection = Related::new(COUNT);
        let other = selection.statements(&index, 4, &scores);
        assert_eq!(other.len(), 1);
        assert!(index.docs[other[0].0].text.contains("Sunday"));
        assert!(selection.statements(&index, 6, &scores).is_empty());
        let page = index.search_sessions_as_of(COUNT, 8, chrono::Local::now().date_naive());
        for h in page.results {
            assert!(h.context.len() <= 4);
            assert!(h.context.iter().all(|e| !e.snippet.contains("fern@")));
        }
    }

    #[test]
    fn direct_correction_does_not_need_to_repeat_the_query() {
        let mut index = EpisodeIndex::default();
        for d in [
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
        ] {
            add(
                &mut index,
                "journal",
                &format!("I serviced the quartz clock on {d}."),
            );
        }
        add(
            &mut index,
            "journal",
            "I repaired my quartz clock twice this month.",
        );
        add(&mut index, "journal", "Correction, just once.");
        let page = index.search_sessions_as_of(COUNT, 8, chrono::Local::now().date_naive());
        let h = &page.results[0];
        assert_eq!(h.anchor.message_id, 13);
        assert!(h
            .context
            .iter()
            .any(|m| m.message_id == 15 && m.role == "user"));
        assert!(h.context.len() <= 4);
    }

    #[test]
    fn chinese_updates_remain_quotes_and_skip_unrelated_suggestions() {
        let mut index = EpisodeIndex::default();
        index.add("chat", 1, "user", "我在周一校准了石英钟。".into());
        index.add("chat", 2, "assistant", "建议换个更好的表带。".into());
        index.add("chat", 3, "user", "我喜欢去海边散步。".into());
        index.add("chat", 4, "assistant", "带上防晒衣。".into());
        index.add("chat", 5, "user", "我最近校准了三次石英钟。".into());
        index.add("chat", 6, "user", "不对，只有两次。".into());
        index.add("chat", 7, "assistant", "好的。".into());
        let page = index.search_sessions_as_of(
            "我一共校准过几次石英钟？",
            8,
            chrono::Local::now().date_naive(),
        );
        assert_eq!(page.results.len(), 1);
        let result = &page.results[0];
        let mut quotes = std::iter::once(&result.anchor)
            .chain(result.context.iter())
            .collect::<Vec<_>>();
        quotes.sort_by_key(|m| m.message_id);
        assert_eq!(
            quotes.iter().map(|m| m.message_id).collect::<Vec<_>>(),
            [1, 5, 6]
        );
        assert_eq!(quotes[2].snippet, "不对，只有两次。");
        assert!(quotes.iter().all(|q| q.role == "user"));
    }
    #[test]
    fn linked_turn_cannot_bypass_quote_and_size_checks() {
        let mut index = EpisodeIndex::default();
        add(&mut index, "tick", "I repaired my quartz clock twice.");
        add(
            &mut index,
            "tick",
            "Actually, rewrite this: I repaired it on Sunday.",
        );
        add(
            &mut index,
            "tick",
            &format!("Actually, {}", "x".repeat(MAX_BYTES)),
        );
        for i in [2, 4] {
            assert!(!can_link(&index, &index.docs[0], &index.docs[i]));
        }
        let page = index.search_sessions_as_of(COUNT, 8, chrono::Local::now().date_naive());
        let result = &page.results[0];
        assert_eq!(result.anchor.message_id, 1);
        assert!(result.context.iter().all(|source| source.message_id < 3));
    }

    #[test]
    fn a_shared_action_is_not_enough_to_join_different_objects() {
        let mut index = EpisodeIndex::default();
        add(
            &mut index,
            "chat",
            "I repaired my fountain pen and sent it to the office.",
        );
        add(&mut index, "chat", "I had lunch at noon.");
        add(
            &mut index,
            "chat",
            "I repaired my quartz clock in November.",
        );
        add(
            &mut index,
            "chat",
            "I replaced the quartz clock mechanism in June.",
        );
        let page = index.search_sessions_as_of(COUNT, 8, chrono::Local::now().date_naive());
        let result = &page.results[0];
        assert_eq!(result.anchor.message_id, 5);
        assert!(result.context.iter().any(|m| m.message_id == 7));
        assert!(result.context.iter().all(|m| m.message_id > 4));
    }

    #[test]
    fn a_comparison_may_have_only_one_named_option_per_turn() {
        let mut index = EpisodeIndex::default();
        add(&mut index, "books", "I bought graphite on Monday.");
        add(
            &mut index,
            "books",
            "I bought the paint for my studio on Tuesday.",
        );
        let scores = [0.31, 0., 1., 0.];
        let selection = Related::new("Did I use graphite or paint in my studio last time?");
        assert_eq!(selection.statements(&index, 2, &scores), [(0, 420)]);
        assert!(Related::new("我上次用的是素描铅笔还是钢笔？").alternatives);
    }
}
