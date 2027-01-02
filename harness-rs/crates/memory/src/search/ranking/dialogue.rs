//! Disambiguate named speakers on short dialogue records. Work exclusively
//! on the scoped candidates. Questions and first-hand accounts are separate
//! evidence even when they occur in the same message.
use super::{speaker, Entry, HashSet, IdentityQuery};
use regex::Regex;
use std::sync::LazyLock;

fn date_question(text: &str) -> bool {
    static WHEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)\b(?:when|how\s+long|what\s+(?:date|year|day|month|time))\b|哪一?[天年月日]|几[年月日号]|什么时候|何时|多久|多长时间"
    ).unwrap()
    });
    WHEN.is_match(text)
}

fn dated(text: &str) -> bool {
    static DATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)
        \b(?:today|yesterday|tomorrow|tonight|ago|yesterday's|recently|since|
          (?:this|last|next|past|previous|coming)\s+(?:spring|summer|fall|autumn|winter|morning|evening|night|weekend)|
          (?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:19|20)\d\d|\d{1,2}(?:st|nd|rd|th)|
          january|february|march|april|june|july|august|september|october|november|december|
          days?|weeks?|months?|years?|hours?|minutes?)\b|
        上周|上个|去年|昨天|前天|今天|今年|明年|本周|明天|[一二三四五六七八九十两\d][年日号月周天]"
    ).unwrap()
    });
    DATE.is_match(text)
}

/// Prefer an account with a time expression over a repeat of the question
/// when the requested fact is a date. A timestamp on the container is not
/// a date asserted by the speaker.
pub(super) fn weigh(query: &str, rows: &[Entry], names: &HashSet<String>, scores: &mut [f64]) {
    if names.is_empty() {
        return;
    }
    if !date_question(query) {
        return;
    }
    for (entry, score) in rows.iter().zip(scores) {
        let Some((name, text)) = super::quoted(entry) else {
            continue;
        };
        if !names.contains(&name.to_lowercase())
            || entry.summary.len() > 4096
            || IdentityQuery::contains_identifier(entry)
        {
            continue;
        }
        let Some(report) = text
            .split_inclusive(['.', '!', '?', '？', '。', '！'])
            .find(|t| !t.contains(['?', '？']) && dated(t))
        else {
            continue;
        };
        if !report.trim().is_empty() {
            *score *= 1.55;
        }
    }
}

/// Map irregular inflections before normal suffix matching. Never rewrite
/// the text, expand the authorized set or apply this to identifiers.
pub(in crate::search) fn inflection(word: &str) -> &str {
    match word {
        "was" | "were" | "been" => "be",
        "bought" => "buy",
        "brought" => "bring",
        "built" => "build",
        "became" => "become",
        "began" | "begun" => "begin",
        "chose" | "chosen" => "choose",
        "came" => "come",
        "did" | "done" => "do",
        "drew" | "drawn" => "draw",
        "drove" | "driven" => "drive",
        "drank" | "drunk" => "drink",
        "ate" | "eaten" => "eat",
        "fell" | "fallen" => "fall",
        "felt" => "feel",
        "found" => "find",
        "flew" | "flown" => "fly",
        "got" | "gotten" => "get",
        "gave" | "given" => "give",
        "went" | "gone" => "go",
        "grew" | "grown" => "grow",
        "held" => "hold",
        "heard" => "hear",
        "kept" => "keep",
        "knew" | "known" => "know",
        "led" => "lead",
        "left" => "leave",
        "lost" => "lose",
        "made" => "make",
        "met" => "meet",
        "paid" => "pay",
        "ran" => "run",
        "rode" | "ridden" => "ride",
        "said" => "say",
        "saw" | "seen" => "see",
        "sent" => "send",
        "sold" => "sell",
        "spoke" | "spoken" => "speak",
        "spent" => "spend",
        "swam" | "swum" => "swim",
        "taught" => "teach",
        "thought" => "think",
        "told" => "tell",
        "took" | "taken" => "take",
        "wore" | "worn" => "wear",
        "won" => "win",
        "wrote" | "written" => "write",
        _ => word,
    }
}

/// A participant can introduce a subject, field a question, and finish their
/// statement. Only share weight across one intervening question by another
/// speaker, inside the same verified dialogue.
pub(super) fn topic(
    query: &str,
    rows: &[Entry],
    edges: &[(usize, usize)],
    names: &HashSet<String>,
    direct: &[f64],
    scores: &mut [f64],
) {
    let mut next = vec![None; rows.len()];
    for &(i, j) in edges {
        next[i] = Some(j);
    }
    let when = date_question(query);
    for &(a, b) in edges {
        let Some(c) = next[b] else {
            continue;
        };
        let Some(name) = speaker(&rows[a]) else {
            continue;
        };
        if !names.contains(&name.to_lowercase())
            || speaker(&rows[c]) != Some(name)
            || !rows[b].summary.contains(['?', '？'])
        {
            continue;
        }
        for (from, to) in [(a, c), (c, a)] {
            let Some((_, body)) = super::quoted(&rows[to]) else {
                continue;
            };
            if body.trim().ends_with(['?', '？']) || body.len() > 2048 {
                continue;
            }
            let timed = when && dated(body);
            if timed || crate::local_model::first_person(body) {
                scores[to] += direct[from] * if timed { 0.50 } else { 0.30 };
            }
        }
    }
}

pub(super) fn mentioned(query: &str, name: &str) -> bool {
    if name.chars().all(super::is_cjk) {
        return name.chars().count() >= 2 && query.contains(name);
    }
    query.match_indices(name).any(|(i, _)| {
        !query[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_alphanumeric() && !super::is_cjk(c))
            && !query[i + name.len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_alphanumeric() && !super::is_cjk(c))
    })
}

pub(super) fn asks_for_contact(query: &str) -> bool {
    static WANTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:contacts?|e-?mail|phone|mobile\s+number|reach|get\s+in\s+touch)\b|联系|电话|手机|邮箱|电邮|邮件|号码").unwrap()
    });
    WANTED.is_match(query)
}

pub(super) fn separate_hit(e: &Entry, terms: &[String], names: &HashSet<String>) -> bool {
    let Some((_, text)) = super::quoted(e) else {
        return false;
    };
    // Check the lexical evidence *outside* all occurrences of identifiers.
    // An email local part such as bicycle must not match a bicycle question.
    if text.len() > 4096 {
        return false;
    }
    let mut ids = worldbase_privacy::memory_identifiers(text);
    if ids.len() > 16 {
        return false;
    }
    ids.sort_unstable_by_key(|id| std::cmp::Reverse(id.len()));
    let mut body = text.to_owned();
    for id in ids {
        body = body.replace(&id, " ");
    }
    let body = body.to_lowercase();
    terms.iter().any(|t| {
        if names.iter().any(|s| s.contains(t.as_str())) || salience(t, names) < 1. {
            return false;
        }
        if t.chars().any(super::is_cjk) {
            t.chars().count() > 1 && body.contains(t)
        } else {
            t.len() > 2
                && body
                    .split(|c: char| !c.is_alphanumeric())
                    .any(|w| super::stem(w) == super::stem(t))
        }
    })
}

// The name is present on every line, and interrogative scaffolding is
// rare in answers. Neither is as distinctive as the object of the question.
pub(super) fn salience(t: &str, names: &HashSet<String>) -> f64 {
    if names.iter().any(|s| s.split_whitespace().any(|w| w == t)) {
        0.30
    } else if matches!(
        t,
        "什么" | "么时" | "时候" | "什么时候" | "何时" | "哪天" | "几月" | "几号"
    ) {
        0.15
    } else if matches!(
        t,
        "went"
            | "go"
            | "going"
            | "goes"
            | "take"
            | "took"
            | "thing"
            | "things"
            | "types"
            | "type"
            | "kind"
            | "kinds"
            | "new"
            | "last"
            | "recent"
            | "number"
            | "receive"
            | "time"
            | "day"
            | "month"
            | "year"
            | "think"
            | "part"
            | "said"
            | "got"
            | "say"
            | "done"
            | "doing"
            | "also"
            | "share"
            | "wants"
            | "want"
            | "wanted"
            | "plans"
            | "plan"
            | "both"
            | "start"
            | "started"
            | "made"
            | "make"
            | "likes"
            | "like"
            | "feel"
    ) {
        0.58
    } else {
        1.0
    }
}
