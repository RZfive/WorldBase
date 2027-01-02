//! When choosing something new, match the subject of the choice to a
//! self-declared interest. An incidental FTS prefix, "I", "great" or
//! "usually" in both sentences is not evidence of the same subject.
mod subjects;
mod vocabulary;

pub(super) use vocabulary::{history_topic, single_topic, supplement};

use super::{guidance, is_cjk, ranking::stem, IdentityQuery};
use crate::{ingest, local_model::LocalModel, reranker::Reranker};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use vocabulary::choice_topic;
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

struct Choice<'a> {
    target: &'a str,
    terms: HashSet<String>,
    literal_terms: HashSet<String>,
    other: bool,
}

// A circumstance can contain an exact keyword for a different choice.
// "Books to read on my commute" is about books, not how to commute.
fn target(query: &str) -> &str {
    static CIRCUMSTANCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        \b(?:read|watch|listen\s+to|play|wear|eat|drink|use)\s+(?P<extra>
            (?:while|during|as\s+i|(?:on|in)\s+(?:the|my|an?))\b)
    ",
        )
        .unwrap()
    });
    static SCENE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^.{2,32}?(?:期间|途中|路上|上时|的时候|时)[，, ]*(?:请|能否|帮忙)?(?:给我|帮我)?(?P<task>(?:推荐|挑选|挑|选|找).{2,})$").unwrap()
    });
    if let Some(m) = CIRCUMSTANCE.captures(query).and_then(|c| c.name("extra")) {
        return query[..m.start()].trim();
    }
    SCENE
        .captures(query)
        .and_then(|c| c.name("task"))
        .map_or(query, |m| m.as_str())
}

// A long option sheet can mention unrelated perks, e.g. a gym and a
// restaurant included with a hotel. Only narrow if there is a complete
// personal choice in the heading. The entire message is still checked for
// other recipients, quotes, identifiers and prior-conversation questions.
fn decision_header(text: &str) -> &str {
    static ROW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^[\t ]*(?:[-*•]|(?:\d{1,2}|[A-Za-z甲乙丙丁])[、.．)）:：])[\t ]*\S")
            .unwrap()
    });
    if !text.contains('\n') || text.len() > 8192 {
        return text;
    }
    let mut rows = ROW.find_iter(text);
    let Some(first) = rows.next() else {
        return text;
    };
    let heading = text[..first.start()].trim();
    if rows.next().is_none()
        || heading.is_empty()
        || heading.chars().count() > 380
        || choice_topic(heading).is_none()
        || !(guidance::advice(heading) || heading.contains("帮我选") || heading.contains("帮我挑"))
    {
        return text;
    }
    heading
}

// Focus only a separate, explicit request. Do not cut away a competing
// request, an opt-out, or one operand of "which of these two?". Recipient
// and history exclusions still use the complete, original user message.
fn subject_clause(text: &str) -> &str {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)(?:^|[.。！!,，;；]\s*)(?P<ask>
          (?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:recommend|suggest|help\s+me\s+(?:choose|pick|find))\b|
          (?:what|which)\s+(?:are|is|can|should|would)\b|
          (?:能否|可以|请你?|麻烦你)?(?:帮我|给我|为我)?(?:推荐|挑选|选个?|找一)
        )").unwrap()
    });
    static SCENE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)(?:\b(?:to\s+(?:pack|take|carry|bring|prepare|read|watch|wear)|suitable)?\s+(?:for|on|during|while)\s+(?:(?:my|a|an|this|the)\s+)?(?:(?:next|upcoming|summer|family|business|long|road|beach|skiing|work)\s+)*(?:trip|flight|vacation|holiday|commute|journey|travel|travelling|traveling|visiting)\b|(?:用于|适合在)(?:旅行|旅游|开会|通勤|搭乘飞机|火车上))").unwrap()
    });
    let mut focus = text;
    if let Some(m) = ASK.captures(text).and_then(|c| c.name("ask")) {
        let before = &text[..m.start()];
        let after = &text[m.start()..];
        if !before.contains(['?', '？'])
            && !guidance::advice(before)
            && choice_topic(after).is_some()
        {
            focus = after;
        }
    }
    if let Some(scene) = SCENE.find(focus) {
        let prefix = focus[..scene.start()].trim();
        let rest = &focus[scene.end()..];
        if choice_topic(prefix).is_some()
            && choice_topic(rest).is_none()
            && !guidance::advice(rest)
            && !rest.contains([',', '，', ';', '；', '.', '。', '、', '和', '或', '及'])
            && !rest
                .split_whitespace()
                .any(|word| matches!(word, "and" | "or"))
        {
            return prefix;
        }
    }
    // Do not discard a second request. A subordinate feature of a
    // concrete target, however, isn't a separate subject.
    if !focus.contains(['\n', ';', '；'])
        && focus
            .trim_end_matches(['?', '？'])
            .find(['?', '？'])
            .is_none()
    {
        return vocabulary::head(focus);
    }
    focus
}

impl<'a> Choice<'a> {
    fn parse(query: &'a str) -> Option<Self> {
        static QUESTION: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?ix)
            \b(?:what\s+(?:(?:are|is)\s+(?:some|a|the|good|great|best|other)|would|can|should)|where\s+(?:can|should|could)|
                (?:what|which)\s+(?:[\w-]+\s+){1,3}(?:can|could|would|should)\s+(?:i|we|you)|
                how\s+(?:should|can|could)\s+i|looking\s+for|i\s+(?:plan|want|need)\s+to|
                ideas?\s+for|options?\s+for|help\s+me\s+(?:choose|pick|find|plan))\b|
            有没有合适|有什么好|我想找|我该选|我想选|怎么选|去哪玩|帮我选|帮我挑|我想买
        ").unwrap()
        });
        static PRIOR: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?ix)
            \b(?:mentioned|earlier|previous(?:ly)?|last\s+time|remember|asked|
                (?:have|did)\s+(?:i|we|you)|my\s+(?:favorite|favourite|interests?|hobbies|likes|dislikes|habits|preferences?|usual))\b|
            上次|以前|之前|历史|记得|提到|说过|提过|推荐过|建议过|偏好|我喜欢|我平时
        ").unwrap()
        });
        static OTHER: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?ix)
            \b(?:for|to|buy|giving)\s+(?:(?:my|a|the|our|an)\s+)?(?:someone|somebody|them|him|her|
                friends?|colleagues?|coworkers?|clients?|customers?|parents?|mother|father|mom|dad|wife|husband|daughter|son|partner|kids?|children|relatives?|siblings?|brothers?|sisters?|guests?)\b|
            \b(?:my|our)\s+(?:friend|colleague|sister|brother|partner|wife|husband|mother|father)\s+(?:needs?|wants?|is\s+looking)\b|
            (?:给|帮|替|为|送)(?:我的?)?(?:朋友|同事|客户|父母|妈妈|爸爸|儿子|女儿|爱人|家人|对象|孩子|客人|姐姐|弟弟|妹妹|哥哥|兄弟|姐妹|他|她|别人)
        ").unwrap()
        });
        if PRIOR.is_match(query)
            || (!guidance::advice(query)
                && !QUESTION.is_match(query)
                && vocabulary::service(query).is_none())
        {
            return None;
        }
        // For an unfamiliar named recipient, err on the side of leaving
        // personal tastes out. Avoid treating every "for <noun>" as a name.
        static RECIPIENT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?x)
             \b(?:[Ff]or|[Gg]ive\s+to)\s+(?:[A-Z][a-z]{2,}|[A-Z][a-z]+['’]s)\b|
             \b(?:a|the|my|our)\s+(?:customer|friend|teacher|student|team|audience|coach|neighbor|neighbour|boss|relative|classmate|partner|spouse|guest|manager|manager['’]s)\b|
             \b(?:gift|gifts|presents)\s+for\b|
             (?:给|帮|替|为|送)(?:[\p{Han}A-Za-z&&[^我]]{1,10})(?:推荐|挑选|买一|选一|挑个)|
             (?:朋友|同事|家人|同学|老师|客户|妹妹|姐姐|哥哥|弟弟|小孩|孩子|爷爷|奶奶)(?:最近)?(?:想|要|需要|打算)|作为礼物
            ").unwrap()
        });
        let target = subject_clause(target(decision_header(query)));
        let mut terms = HashSet::new();
        let literal_terms = guidance::topic_terms(target)
            .into_iter()
            .filter(|t| {
                t.chars().count() >= 2
                    && !matches!(
                        t.as_str(),
                        "suggest"
                            | "suggestions"
                            | "recommend"
                            | "ideas"
                            | "recommendation"
                            | "recommendations"
                            | "tips"
                            | "advice"
                            | "need"
                            | "new"
                            | "good"
                            | "great"
                            | "best"
                            | "high"
                            | "interesting"
                            | "quality"
                            | "looking"
                            | "interested"
                            | "suitable"
                            | "really"
                            | "enjoy"
                            | "prefer"
                            | "like"
                            | "love"
                            | "usually"
                            | "want"
                            | "strongly"
                            | "avoid"
                            | "think"
                            | "options"
                            | "better"
                            | "make"
                            | "try"
                            | "ways"
                            | "things"
                            | "use"
                            | "建议"
                            | "推荐"
                            | "我想"
                            | "怎么"
                            | "怎样"
                            | "适合"
                            | "一般"
                            | "可以"
                            | "合适"
                            | "帮忙"
                            | "平时"
                            | "通常"
                    )
            })
            .inspect(|s| {
                terms.insert(stem(s).to_owned());
            })
            // Broad descriptors can help a semantic match, but are
            // insufficient on their own to bring in a private preference.
            .filter(|t| {
                !matches!(
                    t.as_str(),
                    "modern"
                        | "watching"
                        | "activities"
                        | "activity"
                        | "experience"
                        | "experiences"
                        | "resources"
                        | "things"
                        | "places"
                        | "home"
                        | "place"
                        | "场所"
                        | "地方"
                        | "东西"
                        | "活动"
                        | "体验"
                )
            })
            .map(|s| stem(&s).to_owned())
            .collect();
        Some(Self {
            target,
            terms,
            literal_terms,
            other: OTHER.is_match(query)
                || RECIPIENT.is_match(query)
                || ingest::supplied_text(query),
        })
    }

    fn literal(&self, object: &str) -> bool {
        self.literal_terms
            .iter()
            .any(|t| t.chars().any(is_cjk) && object.contains(t))
            || object
                .split(|ch: char| !ch.is_alphanumeric())
                .any(|word| self.literal_terms.contains(stem(word)))
    }
}

fn subject(entry: &Entry) -> Option<String> {
    if entry.scope_type != "user" || entry.memory_type != "user_trait" {
        return None;
    }
    let key = ingest::preference_key(&ingest::preference_value(entry))?;
    let (kind, subject) = key.split_once(':')?;
    matches!(kind, "affinity" | "avoidance" | "habit").then(|| subject.to_owned())
}

/// A repair request mentioning a playlist, or a request to translate a
/// restaurant review, is not asking about the reader's tastes. Run after
/// merging external suggestions too. Direct searches still work.
fn incidental(query: &str) -> bool {
    static PERSONAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)我(?:喜欢|爱|厌恶|讨厌|偏好|平时|的偏好|上次|之前)|我说过|按我的|结合我的|记忆里|
            \b(?:my\s+(?:usual|favo[u]?rite|preferred|preferences?|tastes?|likes?|dislikes?|interests?)|did\s+i|do\s+i\s+(?:like|prefer)|i\s+mentioned)\b").unwrap()
    });
    static TASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)排查|解决报错|修复|修好|调试|构建失败|重构|编译|代码审查|审查代码|代码评审|崩溃|闪退|
            ^(?:请你?|帮我|请帮我)?(?:翻译|改写|润色|转写|转录|总结|概括|校对|摘录|复述|统计)|
            \b(?:debug|refactor|troubleshoot|compilation|crash(?:es|ed)?|stack\s+trace|code\s+review|failing\s+tests?)\b|
            ^(?:(?:please|can\s+you|could\s+you)\s+)?(?:fix|translate|rewrite|proofread|summari[sz]e|transcribe|paraphrase|rephrase)\b").unwrap()
    });
    TASK.is_match(query.trim()) && !PERSONAL.is_match(query)
}

pub(super) fn filter_incidental(query: &str, entries: &mut Vec<Entry>) {
    if !entries.is_empty() && incidental(query) {
        entries.retain(|e| e.pinned || subject(e).is_none());
    }
}

/// Pinned and externally embedded interests can enter the prompt through
/// independent channels. Apply the recipient boundary after combining them.
pub(super) fn filter_recipient(query: &str, entries: &mut Vec<Entry>) {
    if !entries.is_empty() && Choice::parse(query).is_some_and(|choice| choice.other) {
        entries.retain(|entry| subject(entry).is_none());
    }
}

/// Additional semantic matches are confined to two previously stated
/// interests. Never expand an identifier, a different recipient, or a scope.
pub(super) fn focus(
    query: &str,
    hits: &mut Vec<Entry>,
    pool: &mut Vec<Entry>,
    model: Option<&LocalModel>,
) -> HashMap<String, f32> {
    let mut selected = HashMap::new();
    let Some(choice) = Choice::parse(query) else {
        return selected;
    };
    let relevant = |entry: &Entry| {
        subject(entry)
            .is_none_or(|s| !choice.other && (entry.pinned || choice.literal(vocabulary::head(&s))))
    };
    hits.retain(relevant);
    let Some(model) = model.filter(|_| !choice.other && !choice.terms.is_empty()) else {
        pool.retain(relevant);
        return selected;
    };
    // Stable ordering matters for both truncation and reproducible scores.
    let mut terms: Vec<_> = choice.terms.iter().map(|s| s.as_str()).collect();
    terms.sort_unstable();
    let query = choice.target;
    let topic = model.encode(&terms.join(" "));
    let whole = model.encode(query);
    let mut candidates = Vec::new();
    for e in pool.iter() {
        let Some(object) = subject(e) else { continue };
        if e.pinned || IdentityQuery::contains_identifier(e) {
            continue;
        }
        let object = model.encode(vocabulary::head(&object));
        let score = 0.55 * topic.similarity(&object) + 0.45 * whole.similarity(&object);
        if score > 0.10 {
            candidates.push((e, score, object));
        }
    }
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
    let reranker = model
        .reranker
        .as_ref()
        .filter(|_| Reranker::applicable(query));
    // Larger profiles have more chances for an accidental match. Keep
    // a bounded shortlist and require stronger evidence as it grows.
    let threshold = 0.225 + 0.025 * (candidates.len() as f32 / 8.).max(1.).log2();
    candidates.truncate(8);
    if candidates.is_empty() {
        pool.retain(relevant);
        return selected;
    }
    let subjects = subjects::Subjects::new(model, &topic, &whole);
    for (entry, score, object) in &mut candidates {
        *score += subjects.agreement(object);
        if let Some(ranker) = reranker {
            let relevance = ranker.related(query, &entry.summary);
            // Both models must contribute. A reranker alone cannot admit
            // a new topic, nor can it remove an exact keyword match.
            *score += 0.035 * (relevance + 9.0).clamp(-2., 4.);
        }
    }
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
    for (entry, score, _) in candidates.into_iter().take(2) {
        if score >= threshold {
            selected.insert(entry.id.clone(), score);
        }
    }
    pool.retain(|e| selected.contains_key(&e.id) || relevant(e));
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incidental_context_is_not_the_object_of_a_recommendation() {
        let a = Choice::parse("What books can I read on the train?").unwrap();
        assert!(a.literal("adventure books"));
        assert!(!a.literal("train travel"));
        let b = Choice::parse("出差路上，给我推荐一部喜剧").unwrap();
        assert!(b.literal("喜剧电影"));
        assert!(!b.literal("出差"));
        let c = Choice::parse("Can you recommend a modern chair?").unwrap();
        assert!(c.literal("office chairs"));
        assert!(!c.literal("modern jazz"));
    }

    #[test]
    fn bind_subject_terms_to_the_recipient() {
        let choice = Choice::parse("Can you recommend a high-quality coffee maker?").unwrap();
        assert!(choice.literal("drip coffee makers"));
        assert!(!choice.literal("high quality coffeehouses"));
        assert!(Choice::parse("给我推荐一个露营地")
            .unwrap()
            .literal("冬季露营"));
        assert!(!Choice::parse("给我推荐一个露营地").unwrap().other);
        for q in [
            "Could you recommend a headset for my colleague?",
            "帮我给朋友推荐茶具",
            "My colleague needs a new desk, what would you recommend?",
            "给妹妹推荐哪种咖啡豆？",
            "给小林推荐几本读物。",
            "同学最近想去旅游，推荐几个好地方。",
            "Suggest a good movie for Alice.",
            "Recommend a book for my teacher.",
        ] {
            assert!(Choice::parse(q).unwrap().other);
        }
        for q in [
            "What did you recommend last time?",
            "记得你推荐过哪个牌子吗？",
            "列出我的偏好",
        ] {
            assert!(Choice::parse(q).is_none());
        }
    }
}
