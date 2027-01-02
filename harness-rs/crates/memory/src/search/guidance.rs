//! A plan for tomorrow may depend on a standing preference from last
//! year. Distinguish the request for advice from its subject. Keep the
//! full question for semantic scoring and for anything shown to the user.
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn advice(query: &str) -> bool {
    static ADVICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        \b(?:tips|advice|suggest|recommend|suggestions?|recommendations?|
             should\s+i|might\s+(?:like|enjoy|find)|do\s+you\s+think|
             would\s+you|would\s+be\s+(?:good|best|suitable))\b
        |建议|推荐|适合我|我该|该怎么选|你觉得我
    ",
        )
        .unwrap()
    });
    ADVICE.is_match(query)
}

/// Only strip common framing phrases, not the terms in isolation.
/// "trouble with my laptop" and "my trouble tickets" have different
/// subjects, as do "this weekend" and "the weekend schedule".
pub(super) fn topic_terms(query: &str) -> Vec<String> {
    if !advice(query) {
        return super::search_terms(query);
    }
    static PREFACE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:
            (?:having|have|had|experiencing)\s+(?:some\s+)?(?:trouble|problems?|issues?|difficulty)\s+with|
            (?:getting\s+)?(?:(?:really|very|so)\s+)?(?:excited|curious|worried|concerned)\s+about|
            (?:i['’]m\s+)?(?:looking\s+forward|planning|hoping|trying|going)\s+to|
            (?:what\s+to\s+)?look\s+for\s+in|
            (?:this|next|coming)\s+(?:weekend|week|month|year|evening|afternoon)|
            (?:later\s+)?(?:tomorrow|tonight|lately|soon)
        )\b
        |(?:这|下)(?:个)?(?:周末|星期|周|月)|明天|今晚|我(?:最近)?(?:有点|很)?(?:想要|计划|打算|正在考虑)
    ").unwrap()
    });
    let reduced = PREFACE.replace_all(query, " ");
    let terms = super::search_terms(&reduced);
    if terms.is_empty() {
        super::search_terms(query)
    } else {
        terms
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incidental_plans_do_not_override_the_topic() {
        let terms = topic_terms("Any tips? I'm having some trouble with my printer this week.");
        assert!(terms.iter().any(|s| s == "printer"));
        assert!(!terms.iter().any(|s| s == "trouble" || s == "week"));
        assert!(topic_terms("Suggestions for my trouble tickets?").contains(&"trouble".into()));
        assert!(topic_terms("What is on my calendar this week?").contains(&"week".into()));
        let terms = topic_terms("这个周末我打算学网球，有什么建议？");
        assert!(terms.contains(&"网球".into()) && !terms.contains(&"周末".into()));
    }
}
