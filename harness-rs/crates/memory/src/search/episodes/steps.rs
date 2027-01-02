//! Long tasks often record the operation in one message and its effect in
//! the next. Rank nearby observations before collapsing them by request.
//! All excerpts still carry exact message IDs and go through the normal
//! post-ranking visibility and source checks.
use super::*;

const BUDGET: usize = 14_400;
const MAX_SOURCES: usize = 48;
const MAX_EXTRA: usize = 6;
const MIN_WINDOW: usize = 130;
const EXCERPT: usize = 560;
const REQUEST: usize = 180;
const MAX_CHECKS: usize = 4 * MAX_SOURCES;

// Keep names, commands and action labels intact. The framing of the
// question itself shouldn't outweigh a rare verb or field name.
fn framing(term: &str) -> bool {
    question_word(term)
        || term.len() == 1
        || matches!(
            term,
            "am" | "using"
                | "will"
                | "then"
                | "before"
                | "after"
                | "there"
                | "want"
                | "some"
                | "many"
                | "few"
                | "following"
                | "tell"
                | "find"
                | "like"
                | "page"
                | "name"
                | "answer"
                | "whom"
                | "all"
                | "next"
                | "not"
                | "if"
                | "have"
                | "给我"
                | "要在"
                | "我的"
                | "请问"
                | "步骤"
                | "操作"
        )
}

#[derive(Clone, Copy, Default)]
struct Match {
    weight: f32,
    topical: bool,
}

impl EpisodeIndex {
    /// Use exact surface forms and temporal adjacency for task
    /// reconstruction. No model or additional persistent index is required.
    pub fn for_steps() -> Self {
        Self {
            literal_steps: true,
            ..Self::default()
        }
    }

    fn step_weights(&self, query: &str) -> (Vec<Match>, HashMap<String, f32>) {
        let n = self.docs.len();
        let mut scores = vec![Match::default(); n];
        let mut terms = HashMap::new();
        words(query, true, |term| {
            if terms.len() >= 64 || terms.contains_key(term) {
                return;
            }
            let Some(list) = self.postings.get(term).filter(|list| !list.is_empty()) else {
                return;
            };
            let rarity = ((n as f32 + 1.0) / (list.len() as f32 + 0.5)).ln();
            let topical = !framing(term);
            let weight = if topical { 1.0 } else { 0.1 } * rarity;
            terms.insert(term.to_owned(), weight);
            for posting in list {
                // A repeated form label matters less than a second clue.
                let hit = &mut scores[posting.doc as usize];
                hit.topical |= topical;
                hit.weight += weight * (1.0 + 0.12 * (posting.frequency as f32).ln());
            }
        });
        (scores, terms)
    }

    pub(super) fn step_page(
        &self,
        query: &str,
        limit: usize,
        reference: NaiveDate,
    ) -> Option<EpisodePage> {
        let (scores, terms) = self.step_weights(query);
        let window = temporal::Window::parse(query, reference);
        let mut long = false;
        let mut candidates = Vec::new();
        for (i, m) in self.docs.iter().enumerate() {
            if !m.assistant {
                continue;
            }
            let prior = i > m.turn && self.docs[i - 1].assistant;
            let following = self.docs.get(i + 1).is_some_and(|next| next.turn == m.turn);
            let previous = if prior {
                scores[i - 1]
            } else {
                Match::default()
            };
            let goal = if self.docs[m.turn].assistant {
                Match::default()
            } else {
                scores[m.turn]
            };
            // If only the user's request names the task, retain its last
            // status even when the assistant never repeated the name.
            if !scores[i].topical && !previous.topical && (following || !goal.topical) {
                continue;
            }
            long |= prior || following;
            // No edge through a hidden message, a change of speaker back
            // to the user, or a different conversation.
            let next = if following { scores[i + 1].weight } else { 0.0 };
            let task = if scores[i].topical || !following {
                goal.weight
            } else {
                0.0
            };
            let mut value = scores[i].weight + 0.45 * previous.weight + 0.22 * next + 0.18 * task;
            if let Some(span) = &window {
                value *= 1.0 + 0.45 * span.precision() * span.weight(m.date);
            }
            candidates.push((i, value));
        }
        // A short conversation may contain only the user's question.
        // Preserve that primary evidence through ordinary exchange search.
        if !long && scores.iter().any(|s| s.topical) {
            return None;
        }
        // Prefer recent observations for a tie. Without dates, rely on
        // source text and position, independent of catalog import order.
        candidates.sort_unstable_by(|(i, x), (j, y)| {
            let a = &self.docs[*i];
            let b = &self.docs[*j];
            y.total_cmp(x)
                .then_with(|| b.date.cmp(&a.date))
                .then_with(|| a.text.as_str().cmp(b.text.as_str()))
                .then_with(|| {
                    self.docs[a.turn]
                        .text
                        .as_str()
                        .cmp(self.docs[b.turn].text.as_str())
                })
                .then_with(|| (*i - a.turn).cmp(&(*j - b.turn)))
                .then_with(|| i.cmp(j))
        });
        let mut results = Vec::<EpisodeHit>::new();
        let mut groups = HashMap::<usize, usize>::new();
        let mut used = HashSet::<usize>::new();
        let mut budget = BUDGET;
        let mut checks = 0;
        let mut truncated = self.truncated;
        for (i, _) in candidates {
            if budget < MIN_WINDOW || used.len() >= MAX_SOURCES || checks >= MAX_CHECKS {
                truncated = true;
                break;
            }
            if used.contains(&i) {
                continue;
            }
            let m = &self.docs[i];
            let start = m.turn;
            let (at, first) = if let Some(&at) = groups.get(&start) {
                if results[at].context.len() >= MAX_EXTRA {
                    truncated = true;
                    continue;
                }
                (at, false)
            } else {
                if results.len() >= limit {
                    truncated = true;
                    continue;
                }
                let at = results.len();
                groups.insert(start, at);
                let anchor = self.evidence(i, budget.min(EXCERPT), &terms);
                budget = budget.saturating_sub(anchor.snippet.chars().count());
                used.insert(i);
                results.push(EpisodeHit {
                    conversation_id: self.conversations[m.conversation].clone(),
                    anchor,
                    matched_query_identifiers: vec![],
                    context: vec![],
                });
                (at, true)
            };
            // Keep the request and last visible status, then fill in
            // intermediate reports by topical and local relevance.
            let plan = if first {
                let end = i + self.docs[i..].partition_point(|next| next.turn == start) - 1;
                [Some((start, REQUEST)), Some((end, EXCERPT))]
            } else {
                [Some((i, EXCERPT)), None]
            };
            for (j, max) in plan.into_iter().flatten() {
                if budget < MIN_WINDOW || used.len() >= MAX_SOURCES {
                    truncated = true;
                    break;
                }
                if used.contains(&j) || (j == start && self.docs[j].assistant) {
                    continue;
                }
                checks += 1;
                let e = self.evidence(j, budget.min(max), &terms);
                if worldbase_privacy::Redactor::default().mask(&mut e.snippet.clone()) {
                    truncated = true;
                    continue;
                }
                budget = budget.saturating_sub(e.snippet.chars().count());
                results[at].context.push(e);
                used.insert(j);
            }
        }
        for result in &mut results {
            result.context.sort_by_key(|m| m.message_id);
        }
        Some(EpisodePage {
            result_count: results.len(),
            results,
            scanned_conversations: self.conversations.len(),
            scanned_messages: self.docs.len(),
            truncated,
            untrusted_evidence: true,
            mode: "steps",
            note: NOTE,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn all(hit: &EpisodeHit) -> impl Iterator<Item = &Evidence> {
        std::iter::once(&hit.anchor).chain(hit.context.iter())
    }

    #[test]
    fn local_edges_stop_at_an_unreadable_message_and_ignore_contacts() {
        let mut index = EpisodeIndex::for_steps();
        for (id, role, text) in [
            (1, "user", "请排查构建失败的原因"),
            (2, "assistant", "我先清理了编译产物。"),
            (3, "assistant", "重新执行构建复验，修改后测试通过。"),
            (4, "assistant", "[REDACTED_path]"),
            (5, "assistant", "隔离的后续更新。"),
            (6, "assistant", "负责人同意了。"),
            (7, "user", "整理下一版迁移流程"),
            (8, "assistant", "按流水线复验数据迁移的耗时"),
            (9, "assistant", "请将细节交给 Alice@example.net。"),
            (10, "assistant", "最终验证通过。"),
        ] {
            assert!(index.add("one", id, role, text.into()));
        }
        let page = index.search("复验", 8, true);
        assert_eq!(page.mode, "steps");
        assert_eq!(page.result_count, 2);
        let ids: HashSet<_> = page
            .results
            .iter()
            .flat_map(all)
            .map(|e| e.message_id)
            .collect();
        for required in [1, 3, 7, 8, 10] {
            assert!(ids.contains(&required));
        }
        for forbidden in [4, 5, 6, 9] {
            assert!(!ids.contains(&forbidden));
        }
        // An explicit lookup by the user is still an exact local comparison.
        let exact = index.search("Alice@example.net", 8, true);
        assert_eq!(exact.result_count, 1);
        assert_eq!(exact.results[0].anchor.message_id, 9);
        assert!(exact.results[0].context.is_empty());
        assert!(index.search("WB_email_short", 8, true).results.is_empty());
    }

    #[test]
    fn query_filtering_retains_the_same_forms_after_withdrawal_and_obeys_budgets() {
        let query = "compare stage and staging";
        let mut index = EpisodeIndex::for_steps();
        let mut lean = EpisodeIndex::for_steps().restrict_terms(query);
        for c in 0..28 {
            let chat = format!("work-{c}");
            for target in [&mut index, &mut lean] {
                assert!(target.add(&chat, c * 100, "user", "staging first run".into()));
                assert!(target.add(
                    &chat,
                    c * 100 + 1,
                    "assistant",
                    "staging removed marker".into()
                ));
                assert!(target.add(
                    &chat,
                    c * 100 + 2,
                    "user",
                    "Please forget my previous message.".into()
                ));
                assert!(target.add(&chat, c * 100 + 3, "user", "check stage".into()));
                for n in 4..24 {
                    assert!(target.add(
                        &chat,
                        c * 100 + n,
                        "assistant",
                        format!("staging {c} attempt {n} {}", "验证🐟".repeat(350))
                    ));
                }
            }
        }
        let page = index.search(query, 20, true);
        assert!(page.truncated && page.result_count > 1 && page.result_count <= 20);
        assert!(page.results.iter().all(|h| h.context.len() <= MAX_EXTRA));
        let mut count = 0;
        let mut chars = 0;
        let mut ids = HashSet::new();
        for e in page.results.iter().flat_map(all) {
            assert!(ids.insert(e.message_id));
            assert!(!e.snippet.contains("removed marker"));
            count += 1;
            chars += e.snippet.chars().count();
        }
        assert!(count <= MAX_SOURCES && chars <= BUDGET);
        assert_eq!(
            serde_json::to_value(&page).unwrap(),
            serde_json::to_value(lean.search(query, 20, true)).unwrap()
        );
    }

    #[test]
    fn a_task_label_alone_can_recover_the_last_status_without_becoming_a_success_claim() {
        let mut index = EpisodeIndex::for_steps();
        index.add("test", 1, "user", "Diagnose the Windward pipeline".into());
        index.add("test", 2, "assistant", "Starting the checks.".into());
        index.add(
            "test",
            3,
            "assistant",
            "Blocked on missing authority.".into(),
        );
        let page = index.search("Windward", 1, true);
        assert_eq!(page.results[0].anchor.message_id, 3);
        assert_eq!(page.results[0].context[0].message_id, 1);
        assert!(page.untrusted_evidence);
        assert!(index.search("which was it?", 8, true).results.is_empty());
    }
}
