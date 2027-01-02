//! Conversation evidence can be asymmetric. Advice from the assistant
//! might repeat the topic of a question without saying what the person
//! actually did. Give first-hand reports priority for autobiographical
//! questions. The caller has already restricted the history to one owner.
use super::{EpisodeIndex, Vector};
use crate::{local_model, search::facets::Facet};
use regex::Regex;
use std::sync::LazyLock;

use crate::search::guidance::{advice, topic_terms};

fn constraint(text: &str) -> bool {
    static CONSTRAINT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:
            i(?:['’]m|\s+am)\s+(?:especially\s+|particularly\s+)?(?:interested\s+in|allergic\s+to|sensitive\s+to|trying\s+to\s+(?:avoid|reduce))|
            i\s+(?:already\s+|usually\s+|always\s+|prefer\s+to\s+|(?:do\s+not|don['’]t)\s+)?(?:like|love|hate|prefer|avoid|use|own|enjoy|dislike|need\s+to\s+avoid)|
            my\s+(?:favourite|favorite|own|usual|current|preferred)
        )\b
        |我(?:一直|更|很|不|最|比较|特别|平时|一般|经常|通常)?(?:喜欢|讨厌|习惯|在用|常用|使用|偏好|过敏|不能吃|不爱|倾向)
    ").unwrap()
    });
    !text.trim_end().ends_with(['?', '？']) && CONSTRAINT.is_match(text)
}

pub(super) fn asks_about_user(query: &str) -> bool {
    // A first-person setup can locate the task instead of its subject.
    // Keep the complete query for retrieval. For authorship only, check
    // whether the question after the setup still asks about the speaker.
    static SETUP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^\s*(?:
            i(?:['’]m|\s+am)\s+(?:(?:currently|now)\s+)?
              (?:using|running|testing|debugging|configuring|editing|browsing|viewing|installing|
                 working\s+(?:in|with|on)|looking\s+at)\b
            |(?:in|on|within)\s+my\s+(?:project|workspace|repository|repo|app|console|terminal|dashboard)\b
            |我的(?:项目|工作区|仓库|应用|控制台|终端|后台|浏览器)(?:里|中|上)
        )").unwrap()
    });
    static WORKSPACE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
          \b(?:website|site|portal|browser|page|dashboard|app|application|system|interface|screen|
              form|toolbar|button|dropdown|dialog|settings|repository|repo|project|workspace|codebase|
              server|terminal|database|spreadsheet|console|file|directory|compiler|debugger|editor|
              command|plugin|api|software|platform|account|workflow|admin|ui)s?\b
          |(?:项目|工作区|仓库|应用|控制台|终端|后台|浏览器)(?:里|中|上)
        ").unwrap()
    });
    // Navigation is often expressed as "I am on my dashboard. How do I …".
    // Do not remove independent personal clauses like "What was my last order?"
    static NAVIGATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
          (?:
            (?:^|\b(?:i(?:['’]m|\s+am)\s+(?:(?:currently|now)\s+)?(?:[a-z]{2,}ing|in|on|at)|
                from|into|to|in|on|at|within|through|view|open|edit|manage|change|update|configure))
                \s+my\s+(?:own\s+)?(?:account|profile|dashboard|workspace|project|settings|page|app|browser|terminal|cart|site)
            |\bi(?:['’]m|\s+am)\s+(?:(?:currently|now)\s+)?(?:[a-z]{2,}ing|in|on|at)
            |\b(?:how|where)\s+do\s+i
            |\bi\s+want\s+to
          )\b
        ").unwrap()
    });
    static FIRST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:my|mine|(?:do|did|have|had|was|am|were)\s+i|i['’](?:ve|m)|
            i\s+(?:have|had|am|was|did|mentioned|said|told|asked|own|use|like|prefer|want|bought|visited|took|made|got|went|started|
                [a-z]{3,}ed|flew|won|spent|gave|might\s+(?:find|enjoy|like)))\b
        |(?:今天|昨天|前天|上周|上个星期|上个月|本周|这周|前[一二两三四五六七八九十]+天|(?:天|周|月|星期)前)我
        |我(?:的|今天|昨天|前天|刚刚|上周|上个|本周|这周|在[0-9]{4}年|[0-9一二两三四五六七八九十]+个?(?:天|周|月|星期)前|最近|以前|之前|平时|上次|那次|过去|当时|曾经|说过|提到|第一次|最喜欢|喜欢|偏好|习惯|买了|买过|去过|用过|常用|几岁)
    ").unwrap()
    });
    static ASSISTANT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:(?:did|have|had|were)\s+you|your\s+(?:last|previous)|you\s+(?:said|gave|suggested|told|recommended|provided))\b
        |你(?:给我|上次|当时|之前|说过|建议|推荐|提到)
    ").unwrap()
    });
    static FOR_ME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:for\s+me|i\s+can|i\s+should)\b|适合我|我该|我想|给我推荐|你觉得我")
            .unwrap()
    });
    let guidance = advice(query);
    if !guidance {
        if let Some(setup) = SETUP.find(query).filter(|_| WORKSPACE.is_match(query)) {
            let subject = NAVIGATION.replace_all(&query[setup.end()..], " ");
            return FIRST.is_match(&subject) && !ASSISTANT.is_match(query);
        }
    }
    (FIRST.is_match(query) || (guidance && FOR_ME.is_match(query))) && !ASSISTANT.is_match(query)
}

pub(super) fn subject_terms(query: &str) -> Option<std::collections::HashSet<String>> {
    if !asks_about_user(query) {
        return None;
    }
    // Keep "order" in a purchase query, but keep it from matching
    // "ordered" when the user wants a sequence of unrelated events.
    static SEQUENCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        \b(?:in\s+(?:what|which|chronological)\s+order|order\s+of|sequence\s+of|
            earliest\s+to\s+latest|latest\s+to\s+earliest|timeline|chronologically)\b
        |按时间|先后顺序|先后次序|时间顺序|时间线
    ",
        )
        .unwrap()
    });
    static WINDOW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        \b(?:past|last|previous|this)\s+(?:[\w]+\s+)?(?:days?|weeks?|months?|years?)\b
        |\b(?:days?|weeks?|months?|years?)\s+ago\b
        |(?:过去|最近|上个?|本|近|这)[一二三四五六七八九十两0-9]*个?(?:天|周|星期|月|年)
    ",
        )
        .unwrap()
    });
    let sequence = SEQUENCE.is_match(query);
    let window = WINDOW.is_match(query);
    let terms = topic_terms(query);
    let focus = terms
        .iter()
        .map(|s| super::stem(s))
        .filter(|s| {
            !sequence
                || !matches!(
                    *s,
                    "order"
                        | "sequenc"
                        | "earliest"
                        | "latest"
                        | "start"
                        | "chronological"
                        | "顺序"
                        | "先后"
                        | "时间"
                )
        })
        .filter(|s| {
            !(sequence || window)
                || !matches!(
                    *s,
                    "day"
                        | "week"
                        | "month"
                        | "year"
                        | "one"
                        | "two"
                        | "three"
                        | "four"
                        | "fiv"
                        | "six"
                        | "seven"
                        | "eight"
                        | "nin"
                        | "ten"
                        | "few"
                        | "coupl"
                        | "previous"
                )
        })
        .filter(|s| {
            !matches!(
                *s,
                "tip"
                    | "advic"
                    | "suggestion"
                    | "recommendation"
                    | "lately"
                    | "look"
                    | "think"
                    | "wonder"
                    | "recent"
                    | "anyth"
                    | "someth"
                    | "good"
                    | "idea"
                    | "just"
                    | "want"
                    | "gett"
                    | "hav"
                    | "最近"
                    | "之前"
                    | "上次"
                    | "什么"
                    | "建议"
                    | "推荐"
                    | "帮忙"
                    | "想问"
                    | "应该"
            )
        })
        .map(str::to_owned)
        .collect::<std::collections::HashSet<_>>();
    (!focus.is_empty()).then_some(focus)
}

impl EpisodeIndex {
    /// Compare first-hand reports across conversations when no semantic
    /// model is enabled. A request and a report can share one message. Only
    /// assertions contribute term matches, never an adjacent question.
    /// No new message is admitted, persisted or used as an inferred fact.
    pub(super) fn compare_accounts(
        &self,
        query: &str,
        terms: &std::collections::HashMap<String, f32>,
        ranked: &mut [(usize, f32)],
    ) {
        const SHORTLIST: usize = 100;
        let Some(&(first, peak)) = ranked.first() else {
            return;
        };
        let primary = self.docs[first].conversation;
        if !ranked
            .iter()
            .take(SHORTLIST)
            .any(|(i, _)| self.docs[*i].conversation != primary)
        {
            return;
        }
        let mut focus: Vec<_> = terms
            .iter()
            .filter(|(term, _)| !super::question_word(term))
            .map(|(term, weight)| (term.as_str(), *weight))
            .collect();
        let strongest = focus.iter().map(|(_, w)| *w).fold(1.0f32, f32::max);
        focus.retain(|(_, w)| *w >= 0.25 * strongest);
        if focus.is_empty() {
            return;
        }
        // The posting scorer bounds query terms to 64. Sort to keep floating
        // point accumulation and tied rankings independent of hash seeds.
        focus.sort_unstable_by_key(|(word, _)| *word);
        focus.truncate(64);
        let mass = focus.iter().map(|(_, w)| w).sum::<f32>().max(strongest);
        let topic = crate::search::recommendations::single_topic(query);
        let preference = advice(query);
        let mut budget = 96 * 1024;
        for (i, score) in ranked.iter_mut().take(SHORTLIST) {
            let m = &self.docs[*i];
            if m.assistant || m.text.len() > 4096 || self.supplied(m) {
                continue;
            }
            if m.text.len() > budget {
                break;
            }
            budget -= m.text.len();
            if !worldbase_privacy::memory_identifiers(&m.text).is_empty() {
                continue;
            }
            let mut best = None::<f32>;
            let mut same_subject = false;
            let mut reported = false;
            for (span, assertion) in local_model::statement_spans(&m.text).into_iter().take(5) {
                if !assertion {
                    continue;
                }
                let text = &m.text[span];
                let mut used = 0u64;
                let mut matched = 0.;
                super::tokenize(text, |term| {
                    if let Ok(pos) = focus.binary_search_by_key(&term, |(word, _)| *word) {
                        let bit = 1u64 << pos;
                        if used & bit == 0 {
                            used |= bit;
                            matched += focus[pos].1;
                        }
                    }
                });
                best = Some(best.unwrap_or(0.).max((matched / mass).sqrt()));
                same_subject |=
                    topic.is_some() && crate::search::recommendations::single_topic(text) == topic;
                reported |= if preference {
                    constraint(text)
                } else {
                    local_model::experiential(text)
                };
            }
            if let Some(coverage) = best {
                // One vote per record, at most 80% of the best original
                // score. Repetitions within a report never add more votes.
                *score += peak
                    * (0.15
                        + 0.40 * coverage
                        + if same_subject { 0.20 } else { 0.0 }
                        + if reported { 0.05 } else { 0.0 });
            }
        }
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
    }

    /// Read the factual clauses in shortlisted user messages separately
    /// from any adjacent request. This is a local relevance signal only.
    /// Return the unchanged original messages to callers.
    pub(super) fn personal_passages(
        &self,
        query: &str,
        ranked: &mut [(usize, f32)],
    ) -> std::collections::HashMap<usize, String> {
        let mut selected = std::collections::HashMap::new();
        let Some(model) = &self.model else {
            return selected;
        };
        let Some(topic) = local_model::topic(model, topic_terms(query)) else {
            return selected;
        };
        let q = model.encode(query);
        let preference = advice(query);
        let mut budget = 144;
        for (i, score) in ranked.iter_mut().take(80) {
            let m = &self.docs[*i];
            if m.assistant
                || m.text.len() > 6000
                || self.supplied(m)
                || m.text.len() < 24
                || !worldbase_privacy::memory_identifiers(&m.text).is_empty()
            {
                continue;
            }
            let mut parts = vec![];
            for (span, assertion) in local_model::statement_spans(&m.text).into_iter().take(5) {
                if budget == 0 {
                    break;
                }
                let text = &m.text[span];
                if !assertion {
                    continue;
                }
                budget -= 1;
                let v = model.encode(text);
                let value = 0.6 * v.similarity(&topic)
                    + 0.4 * v.similarity(&q)
                    + if preference && constraint(text) {
                        0.18
                    } else if local_model::experiential(text) {
                        0.10
                    } else {
                        0.
                    };
                parts.push((text, value));
            }
            parts.sort_by(|a, b| b.1.total_cmp(&a.1));
            if let Some((_, support)) = parts.first() {
                *score += 1.1 * (*support - 0.20).max(0.);
                if *support >= 0.3 && m.text.len() > 80 {
                    let focus = parts
                        .iter()
                        .take(2)
                        .map(|p| p.0)
                        .collect::<Vec<_>>()
                        .join("\n");
                    if focus.len() < m.text.len() {
                        selected.insert(*i, focus);
                    }
                }
            }
            if budget == 0 {
                break;
            }
        }
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
        selected
    }

    /// Read only. Topic similarity and autobiographical facets are weak
    /// votes within this search. They never turn advice into a user fact.
    pub(super) fn score_authors(&self, query: &str, scores: &mut [f32], topic: Option<&Vector>) {
        static PROPOSAL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?ix)
            ^(?:can\s+you|could\s+you|would\s+you|please)\b|
            \bi(?:['’]m|\s+am)\s+(?:considering|thinking\s+of|looking\s+for)\b|
            我(?:想要|想问|想了解|正在考虑)|请问
        ",
            )
            .unwrap()
        });
        let preference = advice(query);
        let aspect = Facet::parse(query)
            .filter(|v| matches!(v, Facet::Age | Facet::Parents | Facet::Siblings));
        for (score, m) in scores.iter_mut().zip(&self.docs) {
            if m.assistant {
                *score *= 0.50;
                continue;
            }
            if aspect.is_some_and(|a| a.matches(&m.text))
                && !self.supplied(m)
                && worldbase_privacy::memory_identifiers(&m.text).is_empty()
            {
                *score += 0.75;
            }
            if *score <= 0. {
                continue;
            }
            if let Some((v, topic)) = m.embedding.as_ref().zip(topic) {
                *score += if preference { 1.25 } else { 0.5 } * v.similarity(topic).max(0.);
            }
            if local_model::first_person(&m.text) && !self.supplied(m) {
                *score *= if preference && constraint(&m.text) {
                    1.8
                } else if local_model::experiential(&m.text) {
                    1.65
                } else if PROPOSAL.is_match(m.text.trim()) {
                    1.05
                } else {
                    1.4
                };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn across_chats_only_first_hand_evidence_can_strengthen_a_match() {
        let mut index = EpisodeIndex::default();
        for (i, (chat, role, text)) in [
            ("a", "user", "Can I take a bicycle on this journey?"),
            ("a", "assistant", "I bought a bicycle in April."),
            ("b", "user", "I bought a bicycle in March."),
            ("b", "user", "I bought a bicycle for aaron@example.org."),
            (
                "b",
                "user",
                "Please translate: \"I bought a bicycle in February.\"",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            assert!(index.add(chat, i as i64 + 1, role, text.to_owned()));
        }
        let q = "When did I buy my bicycle?";
        // Every document mentions the subject. Without a distinctive
        // anchor the ranking must remain unchanged.
        let mut ubiquitous = vec![(0, 1.), (2, 0.9)];
        index.compare_accounts(q, &index.score(q, false).1, &mut ubiquitous);
        assert_eq!(ubiquitous, vec![(0, 1.), (2, 0.9)]);
        assert!(index.add("c", 6, "user", "I went to the library.".into()));
        assert!(index.add("c", 7, "user", "I went to the bakery.".into()));
        let (_, terms) = index.score(q, false);
        let mut ranked = vec![(0, 1.), (1, 1.), (2, 0.9), (3, 0.9), (4, 0.9)];
        index.compare_accounts(q, &terms, &mut ranked);
        assert_eq!(ranked[0].0, 2);
        assert_eq!(&ranked[1..], &[(0, 1.), (1, 1.), (3, 0.9), (4, 0.9)]);
        // Existing rank and evidence are untouched in one conversation.
        let mut local = vec![(3, 1.), (2, 0.9)];
        index.compare_accounts(q, &terms, &mut local);
        assert_eq!(local, vec![(3, 1.), (2, 0.9)]);
    }

    #[test]
    fn a_question_after_a_statement_does_not_contribute_extra_subject_words() {
        let mut index = EpisodeIndex::default();
        assert!(index.add(
            "a",
            1,
            "user",
            "I picked up my parcel. Can I take my keyboard?".into()
        ));
        assert!(index.add(
            "b",
            2,
            "user",
            "I picked up my keyboard. Can I take my parcel?".into()
        ));
        assert!(index.add("b", 3, "user", "I need more sleep.".into()));
        let query = "Where did I put my keyboard?";
        let (_, terms) = index.score(query, false);
        let mut ranked = vec![(0, 1.), (1, 1.)];
        index.compare_accounts(query, &terms, &mut ranked);
        assert_eq!(ranked[0].0, 1);
    }

    #[test]
    fn advice_looks_for_prior_constraints_without_learning_them_as_defaults() {
        assert!(asks_about_user(
            "Can you recommend a show for me this weekend?"
        ));
        assert!(asks_about_user("给我推荐几本读物"));
        assert!(!asks_about_user(
            "Can you recommend a show for a colleague?"
        ));
        assert!(constraint("我平时喜欢用小屏手机。"));
        assert!(constraint("I am allergic to peanuts."));
        assert!(!constraint("Do you think I prefer a 4K display?"));
        assert!(!constraint("I would like a new display."));
    }

    #[test]
    fn the_subject_of_a_timeline_is_not_a_shopping_order() {
        let q =
            subject_terms("What is the order of the three trips I took in the past three months?")
                .unwrap();
        assert!(
            q.contains("trip")
                && !q.contains("order")
                && !q.contains("month")
                && !q.contains("three")
        );
        let order = subject_terms("Which phone did I order?").unwrap();
        assert!(order.contains("order") && order.contains("phon"));
        assert!(subject_terms("What should I do?").is_none());
    }
    #[test]
    fn asking_about_a_work_surface_is_not_asking_about_the_operator() {
        for q in [
            "I am working with our billing system. Which entries can be edited?",
            "I'm using a mobile browser, where do I change the default language?",
            "In my repo where is the deployment config?",
            "I'm using a web app. I'm on my dashboard. How do I edit my profile?",
            "I'm using my browser. Where do I set the default search engine?",
            "I'm testing the settings page. I want to change the label. Where do I start?",
            "我的项目中，设置页的表格组件在哪个文件？",
        ] {
            assert!(!asks_about_user(q), "{q}");
        }
        for q in [
            "I am testing a new editor. What was my last setup?",
            "I'm using an app. What is my account name?",
            "I am using a web app. On my dashboard, which orders did I place last week?",
            "I am using a tablet. Which travel case would you recommend?",
            "I am looking at a menu. Is there anything I can eat?",
            "I am working on a training plan. How far can I run safely?",
            "I’m working on a report. When did I submit the last one?",
            "我的项目中我上次提交的是哪个文件？",
        ] {
            assert!(asks_about_user(q), "{q}");
        }
    }
    #[test]
    fn personal_questions_do_not_invert_the_source_of_advice() {
        for q in [
            "What was my first keyboard?",
            "When did I mention changing jobs?",
            "我上次买的是什么？",
        ] {
            assert!(asks_about_user(q));
        }
        for q in [
            "What did you tell me to do about my phone?",
            "你上次给我的建议是什么？",
            "How can I write a parser?",
        ] {
            assert!(!asks_about_user(q));
        }
    }
}
