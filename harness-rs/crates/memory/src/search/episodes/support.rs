//! Bounded pseudo-relevance feedback for a page of distinct personal
//! conversations. Only ranking changes, not the set of candidate anchors.
//! The usual excerpt budget then applies in page order. No links are stored.
use super::{question_word, stem, tokenize_lower, EpisodeIndex};
use crate::{local_model, search::recommendations::history_topic};
use chrono::NaiveDate;
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;
use worldbase_privacy::memory_identifiers;

// One result page is normally enough. If four full pages of distinct
// matches compete, check two extra pages locally. The fourth page is only
// a count threshold. Nothing beyond the requested page is disclosed.
pub(super) const PAGE: usize = 20;
const WINDOW: usize = 3 * PAGE;
pub(super) const LOOKAHEAD: usize = 4 * PAGE;
const MAX_WORDS: usize = 160;

// A shared question, boilerplate, or timing expression is not evidence
// that two sessions concern the same event.
pub(super) fn terms(text: &str, mut visit: impl FnMut(&str)) {
    static FILLER: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
        "mine have had own many much one two three all which other year day time duration long month week date total ago last this that
         january february march april may june july august september october november december different type event order after before part new old age most
         someone recent few number item kind first past thing like today value memory person the and for get from could please should you how was when with are
         his her any about can start what just down will into good great love than more there they them think help some look use take make having give these run
         need been tips thanks also lately lot out over interested sure know want since wondering actually now better next best really much such well might
         their read even another excited recommend recommendations find suggestions something questions trying idea need examples advice finally doing see
         currently yesterday back thank previous try too let those where would different does going possible feel still based found especially explain
         already often why who which again mention remind asked involved topic while example within certain whether say told
         那个 这个 哪个 之前 上次 上周 过去 最近 时间 我的 我们 已经 刚刚 当时 还有 那次 以前 请问 说过 使用 需要 记得 告诉 最近 如何 情况 问题"
            .split_whitespace().map(stem).collect()
    });
    tokenize_lower(&text.to_lowercase(), |word, _| {
        if !(3..=48).contains(&word.len())
            || (word.len() == 3 && word.chars().count() == 1)
            || !word.chars().all(char::is_alphabetic)
        {
            return;
        }
        let term = stem(crate::search::ranking::inflection(word));
        if !question_word(term) && !FILLER.contains(term) {
            visit(term);
        }
    })
}

fn flag(v: bool) -> f32 {
    f32::from(u8::from(v))
}

// A plan can locate the topic but an actual statement about an event
// carries more weight than a request or a possibility.
fn weight(clause: &str) -> (f32, f32) {
    static EVENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:recently|yesterday|last|ago|earlier|previously|since|bought|got|took|sold|used|saw|went|visited|attended|replaced|fixed|joined|started|flew|tried|during|found|came|gave|changed|received|installed|updated|had|been)\b|
        上次|昨天|前天|上周|最近|之前|当时|先前|以前|已经|月底|刚才|买了|参加了|用过|完成了"
    ).unwrap()
    });
    static PLAN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:would|want(?:s|ing)?|should|plan(?:ning)?|will|wondering|need|considering|recommend|interested|could|what|advice|can|how|help|looking)\b|
        准备|打算|想要|考虑|计划|推荐|帮忙|怎么|你觉得|请问"
    ).unwrap()
    });
    let personal = flag(local_model::first_person(clause));
    let event = flag(EVENT.is_match(clause) || local_model::experiential(clause));
    let request = flag(PLAN.is_match(clause));
    let question = flag(clause.contains(['?', '？']));
    (
        0.40 + 0.38 * personal + 0.52 * event - 0.18 * request - 0.20 * question,
        (0.24 + 0.32 * personal + 0.63 * event - 0.18 * request - 0.18 * question).max(0.),
    )
}

/// The author of an artifact can be the assistant even in a question with
/// a first-person preamble. User-only evidence would invert the roles.
fn about_reply(query: &str) -> bool {
    static REPLY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
    \b(?:you\s+(?:(?:last|previously|originally|once)\s+)?(?:made|generated|wrote|wrote\sup|created|drafted|composed|replied|implemented|designed|produced|prepared|built|explained|shared)|
        your\s+(?:answer|response|reply|code|example|solution|proposal|suggestion|plan|implementation|draft|message|summary)s?)\b
    |你(?:先前|以前|曾经|曾|刚|最初|原来|刚才|在这里)?(?:写|做|画|生成|起草|回复|发|创建|实现|设计|给出|总结|整理|提供)(?:给我|过|的|了)
    |你的(?:回复|方案|示例|答案|建议|代码|脚本|草稿|总结)
    ").unwrap()
    });
    REPLY.is_match(query)
}

pub(super) fn personal_question(query: &str) -> bool {
    // Some recollections introduce a time qualifier before the action.
    static REPORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \bi\s+(?:last|first|recently|previously|originally|initially|later|once|just)\s+
          (?:[a-z]{3,}ed|went|got|bought|made|took|met|won|read|spent|saw|gave|sent|wrote|ran|ate|chose|sold|flew|built)\b
        |我(?:共|一共|总共|总计|合计|最后一次|最近一次|上一次|最初|接着|后来|原先|原来|曾|近来)
    ").unwrap()
    });
    !about_reply(query) && (super::personal::asks_about_user(query) || REPORT.is_match(query))
}

/// Matching day and action is useful when the question uses a broader
/// category than an earlier report. Do not give calendar credit to a plan
/// or to the nearby date of an unrelated exchange.
struct DatedAction {
    window: crate::search::temporal::Window,
    reported: &'static Regex,
}

impl DatedAction {
    fn parse(query: &str, reference: NaiveDate) -> Option<Self> {
        use crate::search::temporal::{about_speech, Window};
        if about_speech(query) {
            return None;
        }
        let window = Window::parse(query, reference)?;
        if window.precision() < 1. {
            return None;
        }
        static ACTIONS: LazyLock<Vec<(Regex, Regex)>> = LazyLock::new(|| {
            [
            (r"\b(?:buy|bought|purchase|purchased|acquire|acquired|order|ordered)\b|买了|买过|购买|入手|下单",
            r"\b(?:bought|purchased|acquired|ordered|picked\s+up\s+(?:a|an|my|some)|got\s+(?:a|an|my|some|new))\b|买了|买到|买过|入手|下单"),
            (r"\b(?:visit|visited|went|travel|traveled|travelled|attend|attended)\b|参加|去过|去了|游览|参观",
            r"\b(?:visited|went\s+to|travelled|traveled|attended|flew\s+to)\b|参加了|去了|去过|游览了|参观了"),
            (r"\b(?:fix|fixed|repair|repaired|resolve|resolved|solve|solved)\b|解决|修复|修好|修理",
            r"\b(?:fixed|repaired|resolved|solved|patched)\b|解决了|修复了|修好了|修理了"),
            (r"\b(?:launch(?:ed)?|deploy(?:ed)?|ship(?:ped)?|publish(?:ed)?|release(?:d)?)\b|发布|上线|部署|推出",
            r"\b(?:launched|deployed|shipped|published|released)\b|上线了|发布了|部署了|推出了"),
            (r"\b(?:unsubscribe|cancel|cancelled|canceled|unsubscribed|end|ended|quit|drop|dropped)\b|退订|取消|解约|退出",
            r"\b(?:unsubscribed|cancelled|canceled|ended|quit|dropped)\b|退订了|取消了|解约了|退出了"),
        ].iter().map(|(a,b)| (Regex::new(&format!("(?i){a}")).unwrap(),Regex::new(&format!("(?i){b}")).unwrap())).collect()
        });
        let mut actions = ACTIONS.iter().filter(|(ask, _)| ask.is_match(query));
        let (_, reported) = actions.next()?;
        actions
            .next()
            .is_none()
            .then_some(Self { window, reported })
    }

    fn signal(&self, date: Option<NaiveDate>, clause: &str) -> f32 {
        static UNCERTAIN: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?ix)
            \b(?:if|never|without|not|would|could|may|might|will|wish|plan|[a-z]+n['’]t)\b
            |[?？]|打算|准备|想|可能|如果|没|不|从未
        ",
            )
            .unwrap()
        });
        if date.is_none()
            || !self.reported.is_match(clause)
            || !local_model::experiential(clause)
            || UNCERTAIN.is_match(clause)
        {
            return 0.;
        }
        self.window.account_weight(date, clause).min(1.3)
    }
}

#[derive(Default)]
struct Account {
    dated: f32,
    words: BTreeMap<String, f32>,
    literal: f32,
    focus: BTreeSet<String>,
    related: f32,
    mentions: u16,
}

impl Account {
    fn add(&mut self, clause: &str, keywords: &HashSet<String>, topic: Option<usize>) -> bool {
        let (confidence, direct) = weight(clause);
        terms(clause, |term| {
            if keywords.contains(term) {
                self.literal = self.literal.max(direct);
                self.focus.insert(term.to_owned());
            } else if let Some(w) = self.words.get_mut(term) {
                *w = w.max(confidence);
            } else if self.words.len() < MAX_WORDS {
                self.words.insert(term.to_owned(), confidence);
            }
        });
        let related = topic.is_some()
            && (history_topic(clause) == topic
                || clause
                    .split([',', '，', ';', '；'])
                    .take(6)
                    .any(|phrase| history_topic(phrase) == topic));
        if related {
            self.related = self.related.max(direct);
        }
        related
    }

    // Downweight words that are common even inside this shortlist.
    fn agreement(&self, other: &Self, frequency: &HashMap<&str, usize>) -> f32 {
        let mut dot = 0.;
        for (term, value) in &self.words {
            if let Some(peer) = other.words.get(term) {
                let frequency = frequency[term.as_str()];
                if frequency <= 4 {
                    dot += value * peer * if frequency == 2 { 1.8 } else { 1. };
                }
            }
        }
        let norm = (self.words.len().max(10) * other.words.len().max(10)) as f32;
        (dot / norm.sqrt() - 0.035).max(0.)
    }
}

impl EpisodeIndex {
    pub(super) fn corroborate_sessions(
        &self,
        query: &str,
        ranked: &mut [(usize, f32)],
        reference: NaiveDate,
    ) {
        if ranked.len() < 6 || query.len() > 4096 {
            return;
        }
        let crowded = ranked.len() >= LOOKAHEAD;
        let n = ranked.len().min(if crowded { WINDOW } else { PAGE });
        let ranked = &mut ranked[..n];
        let mut keywords = HashSet::new();
        terms(query, |w| {
            keywords.insert(w.to_owned());
        });
        if keywords.is_empty() {
            return;
        }
        let dated = DatedAction::parse(query, reference);
        let topic = history_topic(query);
        let advice = crate::search::guidance::advice(query);
        let mut accounts = Vec::with_capacity(ranked.len());
        for &(anchor, _) in ranked.iter() {
            let mut account = Account::default();
            let segment = self.docs[anchor].segment;
            let mut budget = 16_384;
            let mut seen = HashSet::new();
            let start = anchor.saturating_sub(20).max(segment);
            for m in self.docs[start..]
                .iter()
                .take(41)
                .take_while(|m| m.segment == segment)
            {
                if m.assistant
                    || self.supplied(m)
                    || m.text.partial()
                    || m.text.len() > 4096
                    || m.text.len() > budget
                {
                    continue;
                }
                budget -= m.text.len();
                if !seen.insert(m.text.trim()) || !memory_identifiers(&m.text).is_empty() {
                    continue;
                }
                let mut match_topic = false;
                for clause in m
                    .text
                    .split_inclusive(['!', '?', '.', '。', '！', '？', '\n'])
                    .take(16)
                {
                    match_topic |= account.add(clause, &keywords, topic);
                    if let Some(action) = &dated {
                        account.dated = account.dated.max(action.signal(m.date, clause));
                    }
                }
                account.mentions += u16::from(match_topic);
            }
            accounts.push(account);
        }
        let mut df = HashMap::new();
        for a in &accounts {
            for w in a.words.keys() {
                *df.entry(w.as_str()).or_default() += 1;
            }
        }
        let mut edges = vec![[0.; WINDOW]; n];
        for (i, a) in accounts.iter().enumerate() {
            for (j, b) in accounts.iter().take(i).enumerate() {
                edges[i][j] = a.agreement(b, &df);
                edges[j][i] = edges[i][j];
            }
        }
        // With a wider sample, fewer terms survive the four-account
        // frequency cutoff. Give the remaining rare links more influence
        // without raising their cap, and favor a match on two query terms.
        let link_scale = if crowded { 0.07 } else { 0.14 };
        // Two hops from the three leading matches. Only a bounded part of
        // a secondary result's mass can return through a neighbor.
        let mut prior = [0.; WINDOW];
        prior[..3].fill(1.);
        let mut signal = [0.; WINDOW];
        for _ in 0..2 {
            for (i, row) in edges.iter().take(ranked.len()).enumerate() {
                signal[i] = row.iter().zip(prior).map(|(a, b)| a * b).sum::<f32>();
            }
            for (i, p) in prior.iter_mut().enumerate() {
                *p = (0.7 * flag(i < 3) + 3. * signal[i]).min(1.);
            }
        }
        // When the question compares two subjects, evidence shared with
        // the leading subject must not crowd out the second. Prefer direct
        // matches for rarer parts of the question before following links.
        static MULTI: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
            r"(?i)\b(?:and|or|vs|versus|between|than|compared)\b|和|与|或者|还是|先后|相比|对比|之间"
        ).unwrap()
        });
        let separate = !advice && keywords.len() >= 2 && MULTI.is_match(query);
        let mut focus = HashMap::new();
        if separate {
            for a in &accounts {
                for w in &a.focus {
                    *focus.entry(w).or_insert(0usize) += 1;
                }
            }
        }
        let topics = accounts.iter().filter(|a| a.mentions > 0).count();
        let mut order: Vec<_> = (1..ranked.len())
            .map(|i| {
                let repeat = (1. + f32::from(accounts[i].mentions.min(4))).ln();
                let weight = if advice {
                    1.35
                } else if separate {
                    0.4
                } else {
                    0.9
                };
                let coverage = if separate {
                    accounts[i]
                        .focus
                        .iter()
                        .map(|term| 1. / (focus[term] as f32).sqrt())
                        .sum::<f32>()
                        .min(2.)
                } else {
                    0.
                };
                let narrow = if !separate
                    && topics <= 4
                    && accounts[i].mentions > 0
                    && (advice || accounts[i].mentions >= 2)
                {
                    0.6
                } else {
                    0.
                };
                let clues = if crowded {
                    0.5 * accounts[i].focus.len().min(2) as f32
                } else {
                    0.
                };
                let score = -(1. + i as f32).ln()
                    + narrow
                    + 0.8 * coverage
                    + 2.4 * accounts[i].dated
                    + weight * repeat
                    + clues
                    + (signal[i] / link_scale).min(2.6)
                    + 0.3 * (accounts[i].literal + accounts[i].related);
                (score, ranked[i])
            })
            .collect();
        order.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (target, (_, value)) in ranked[1..].iter_mut().zip(order) {
            *target = value;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUESTION: &str = "Which reports did I prepare this month?";
    const ACCOUNT: &str = "I finished the Amethyst oyster lighthouse migration yesterday.";

    fn replay(trailing: &[(&str, &str)]) -> Vec<usize> {
        let mut index = EpisodeIndex::default();
        index.add("root", 1, "user", ACCOUNT.into());
        for (i, noun) in [
            "Summer", "Skiing", "Fossils", "Recipes", "Bicycles", "Solar",
        ]
        .iter()
        .enumerate()
        {
            index.add(
                noun,
                10 + i as i64,
                "user",
                format!("I learned about {noun}."),
            );
        }
        for (i, (role, text)) in trailing.iter().enumerate() {
            index.add("Solar", 100 + i as i64, role, (*text).into());
        }
        let mut ranked = (0..7).map(|i| (i, 8. - i as f32)).collect::<Vec<_>>();
        index.corroborate_sessions(QUESTION, &mut ranked, NaiveDate::default());
        assert_eq!(ranked[0], (0, 8.));
        let mut ids = ranked.iter().map(|r| r.0).collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(ids, (0..7).collect::<Vec<_>>());
        ranked.into_iter().map(|r| r.0).collect()
    }

    #[test]
    fn crowded_history_rechecks_visible_accounts_within_the_bounded_pool() {
        let rank = |count: usize, extra: &str| {
            let mut index = EpisodeIndex::default();
            let mut ranked = Vec::new();
            for i in 0..count {
                let text = match i {
                    0 => ACCOUNT,
                    i if i == PAGE + 8 => extra,
                    WINDOW => ACCOUNT,
                    _ => "I checked a travel guide.",
                };
                assert!(index.add(&i.to_string(), 1 + i as i64, "user", text.into()));
                ranked.push((i, 1. / (1. + i as f32)));
            }
            index.corroborate_sessions(QUESTION, &mut ranked, NaiveDate::default());
            assert_eq!(ranked[0].0, 0);
            // Matches beyond the inspection budget never move or vote.
            assert_eq!(ranked[WINDOW].0, WINDOW);
            ranked.iter().position(|(i, _)| *i == PAGE + 8).unwrap()
        };
        assert_eq!(rank(LOOKAHEAD - 1, ACCOUNT), PAGE + 8);
        assert!(rank(LOOKAHEAD, ACCOUNT) < 5);
        assert_eq!(
            rank(LOOKAHEAD, &format!("{ACCOUNT} new@example.org")),
            PAGE + 8
        );
        assert_eq!(rank(LOOKAHEAD, &format!("Translate: {ACCOUNT}")), PAGE + 8);
    }

    #[test]
    fn many_distinct_sessions_share_one_order_across_result_limits() {
        let day = NaiveDate::from_ymd_opt(2025, 1, 23).unwrap();
        let read = |mut index: EpisodeIndex, n| {
            for i in 0..(LOOKAHEAD + 8) {
                let topic = if i % 31 == 0 { "lighthouse" } else { "garden" };
                assert!(index.add(
                    &i.to_string(),
                    i as i64 + 1,
                    "user",
                    format!("I prepared reports this month for my {topic} {i}.")
                ));
            }
            let page = index.search_sessions_as_of(QUESTION, n, day);
            assert!(page.truncated);
            page.results
                .into_iter()
                .map(|hit| hit.conversation_id)
                .collect::<Vec<_>>()
        };
        let full = read(EpisodeIndex::default(), PAGE);
        assert_eq!(full.iter().collect::<HashSet<_>>().len(), PAGE);
        for n in [1, 5, 8, PAGE] {
            assert_eq!(read(EpisodeIndex::for_query(None, QUESTION), n), full[..n]);
        }
    }

    #[test]
    fn co_mentions_require_visible_user_evidence_in_one_segment() {
        let plain = replay(&[]);
        let related = replay(&[("user", ACCOUNT)]);
        assert!(related.iter().position(|&i| i == 6).unwrap() < 4);
        assert_eq!(plain, replay(&[("assistant", ACCOUNT)]));
        assert_eq!(
            plain,
            replay(&[("user", &format!("{ACCOUNT} mail@work.example"))])
        );
        assert_eq!(
            plain,
            replay(&[
                ("user", "这次不要用记忆，分析一段文字。"),
                ("user", ACCOUNT)
            ])
        );
        assert_eq!(
            plain,
            replay(&[("user", &format!("Translate this text: {ACCOUNT}"))])
        );
    }

    #[test]
    fn shared_subject_in_chinese_does_not_require_a_repeated_query_term() {
        let mut ex = EpisodeIndex::default();
        let mut rank = Vec::new();
        for (i, s) in [
            "我昨天向团队汇报过观星平台预览版的缺陷归因。",
            "今天我们讨论了病虫害。",
            "我给自行车换了锁。",
            "我去了海边旅行。",
            "我回家写了诗。",
            "我完成了观星平台预览版的缺陷修复。",
        ]
        .into_iter()
        .enumerate()
        {
            ex.add(&format!("c{i}"), i as i64 + 1, "user", s.into());
            rank.push((i, 1.));
        }
        ex.corroborate_sessions(
            "最近我写了哪几份技术报告？",
            &mut rank,
            NaiveDate::default(),
        );
        assert!(rank.iter().position(|e| e.0 == 5).unwrap() < 4);
        assert_eq!(rank[0].0, 0);
    }

    #[test]
    fn actions_require_a_single_day_and_a_completed_report() {
        let today = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        let yday = today.pred_opt().unwrap();
        let action = DatedAction::parse("昨天我修复了什么？", today).unwrap();
        assert!(action.signal(Some(yday), "我修复了索引。") >= 1.);
        for clause in [
            "我本来想修复了再测试。",
            "我没修复过那个问题。",
            "我修复了什么？",
            "I never fixed it.",
            "I wish I had fixed it.",
            "I bought a keyboard.",
            "She fixed the index.",
            "My friend fixed the index.",
        ] {
            assert_eq!(action.signal(Some(yday), clause), 0., "{clause}");
        }
        assert_eq!(action.signal(None, "I fixed the index."), 0.);
        assert_eq!(action.signal(Some(today), "I fixed the index."), 0.);
        assert!(action.signal(Some(today), "I fixed the index yesterday.") > 1.);
        for query in [
            "What did I buy and fix yesterday?",
            "What did I mention I fixed yesterday?",
            "What did I fix last month?",
            "What will I fix tomorrow?",
        ] {
            assert!(DatedAction::parse(query, today).is_none(), "{query}");
        }
    }

    #[test]
    fn repeat_messages_and_previous_assistant_work_do_not_count_as_user_reports() {
        for query in [
            "I’m looking for the document you generated for me.",
            "What were your suggestions for my trip?",
            "我想找你写给我的测试报告。",
        ] {
            assert!(about_reply(query));
        }
        assert!(!about_reply("What did I write for the team?"));
        let s = "I just finished configuring a database.";
        assert_eq!(replay(&[("user", s)]), replay(&[("user", s); 9]));
        assert_eq!(history_topic("Power banks"), history_topic("手机电池"));
        assert!(history_topic("my batteries for both my phone and my laptop").is_none());
    }

    #[test]
    fn session_view_is_consistent_across_page_sizes_and_live_postings() {
        let date = NaiveDate::from_ymd_opt(2025, 1, 23).unwrap();
        let render = |mut index: EpisodeIndex, limit| {
            for (i, extra) in [
                "oyster garden",
                "other",
                "orange",
                "menu",
                "activity",
                "status",
                "oyster garden",
            ]
            .iter()
            .enumerate()
            {
                index.add(
                    &format!("C{i}"),
                    i as i64 + 1,
                    "user",
                    format!("I prepared reports this month for the {extra}."),
                );
            }
            index
                .search_sessions_as_of(QUESTION, limit, date)
                .results
                .into_iter()
                .map(|h| h.conversation_id)
                .collect::<Vec<_>>()
        };
        let full = render(EpisodeIndex::default(), 20);
        assert_eq!(full.len(), 7);
        for n in 1..=7 {
            assert_eq!(
                render(EpisodeIndex::for_query(None, QUESTION), n),
                full[..n]
            );
        }
    }
}
