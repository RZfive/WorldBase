//! Condition expression choices on recurring terminology in the user's own
//! tasks. Learn the discriminators from the current votes, not a topic list.
//! All terms are temporary. Only the two actions and counts reach the UI.
use super::{intent, Advice, Vote};
use regex::Regex;
use serde::Serialize;
use std::{collections::HashSet, sync::LazyLock};

#[derive(Serialize)]
pub(super) struct Alternative {
    pub choice: Advice,
    pub support: usize,
}

pub(super) struct Contrast {
    pub choice: Advice,
    pub support: usize,
    pub other: Alternative,
    pub matched: bool,
}

struct Subject {
    distinct: String,
    words: HashSet<String>,
}

fn subject(text: &str) -> Option<Subject> {
    static WORDS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\p{Han}{4,}|\b[\p{Latin}]{4,32}\b").unwrap());
    static GENERIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?x)
        对比|比较|解释|分析|调查|调研|汇报|总结|修复|审查|评审|计划|方案|哪种|两个|两种|帮我|请你|请把|详细|简单|主要|之间|差异|不同|区别|优劣|优缺点|分别|以下|新的|这次|一份|这个|这些|
        \b(?:compare|versus|comparison|explain|review|audit|please|summari[sz]e|repair|investigate|research|plan|report|weekly|progress|update|status|check|between|both|details|option[s]?|pros|cons|these|those|that|with|have|what|which|would|could|should|from|this|about|their|your|against|help|first|then|last|different|using|does|work|show|give|make|tell|write|alternatives?|advantages?|disadvantages?|differences?)\b").unwrap()
    });
    let mut words = HashSet::new();
    let mut distinct = String::new();
    for clause in text.split(['，', ',', '。', '.', ';', '；', '!', '！', '?', '？', '\n']) {
        // Never use target formatting, numbers, output labels or the text
        // of the feedback itself as evidence of the original task subject.
        if intent::task(clause).is_none()
            || intent::correction(clause)
            || intent::explicit_format(clause)
            || !intent::signals(clause).is_empty()
        {
            continue;
        }
        let lower = clause.to_lowercase();
        let core = GENERIC.replace_all(&lower, " ");
        distinct.extend(core.chars().filter(|c| c.is_alphabetic()));
        for part in WORDS.find_iter(&core) {
            let word = part.as_str();
            if word.is_ascii()
                || !word
                    .chars()
                    .next()
                    .is_some_and(|c| ('\u{3400}'..='\u{9fff}').contains(&c))
            {
                words.insert(word.to_owned());
            } else {
                let chars: Vec<_> = word.chars().collect();
                for slice in chars.windows(4) {
                    words.insert(slice.iter().collect());
                }
            }
            if words.len() > 96 {
                return None;
            }
        }
    }
    (!words.is_empty()).then_some(Subject { words, distinct })
}

#[derive(Default)]
struct Side {
    seen: HashSet<String>,
    shared: HashSet<String>,
    any: HashSet<String>,
}

impl Side {
    fn add(&mut self, task: Subject) {
        if self.seen.is_empty() {
            self.shared.clone_from(&task.words);
        } else {
            self.shared.retain(|word| task.words.contains(word));
        }
        self.seen.insert(task.distinct);
        self.any.extend(task.words);
    }

    fn marks<'a>(&'a self, other: &'a Self) -> HashSet<&'a String> {
        self.shared.difference(&other.any).collect()
    }
}

/// A single chronological change is better explained by a new preference.
/// Require interleaving, three genuinely distinct tasks per style and a
/// recurring cue for each side that *never* accompanied the other style.
/// A mixed query, unrecognized subject or any negative feedback abstains.
pub(super) fn infer(votes: &[&Vote], query: Option<&str>) -> Option<Contrast> {
    if votes.len() < 6
        || votes
            .windows(2)
            .filter(|p| p[0].advice != p[1].advice)
            .count()
            < 2
    {
        return None;
    }
    let first = votes[0].advice;
    let second = votes.iter().find(|v| v.advice != first)?.advice;
    if !first.portable()
        || !second.portable()
        || votes
            .iter()
            .any(|v| v.advice != first && v.advice != second)
    {
        return None;
    }
    let mut left = Side::default();
    let mut right = Side::default();
    for v in votes {
        let task = subject(v.task_text.as_deref()?)?;
        if v.advice == first {
            left.add(task)
        } else {
            right.add(task)
        }
    }
    if left.seen.len() < 3 || right.seen.len() < 3 {
        return None;
    }
    let a = left.marks(&right);
    let b = right.marks(&left);
    if a.is_empty() || b.is_empty() {
        return None;
    }
    let match_cue = |s: &Subject, cues: &HashSet<&String>| s.words.iter().any(|w| cues.contains(w));
    let matches = query
        .and_then(subject)
        .map(|q| (match_cue(&q, &a), match_cue(&q, &b)));
    let (choice, support, other, n) = if matches == Some((false, true)) {
        (second, right.seen.len(), first, left.seen.len())
    } else {
        (first, left.seen.len(), second, right.seen.len())
    };
    Some(Contrast {
        choice,
        support,
        other: Alternative {
            choice: other,
            support: n,
        },
        matched: query.is_none() || matches.is_some_and(|(a, b)| a != b),
    })
}
