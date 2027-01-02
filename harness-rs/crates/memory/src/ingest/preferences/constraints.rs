//! Durable likes and constraints with a qualifier. Keep the entire sentence
//! as stated. "I avoid X" can coexist with "I love X". Neither implies an
//! allergy, an identity, or permission to act.
use super::{PRIVATE, PRIVATE_OR_ACTION};
use regex::Regex;
use std::sync::LazyLock;

// Anchored verbs only. In particular, "I have ...", "I need ...", "I want
// ..." and an isolated refusal do not by themselves define a preference.
static EN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)^
    (?:i\s+(?:(?:really|strongly|absolutely|always|usually|generally|much|particularly|strictly|firmly|greatly|steadfastly|adamantly|consistently)\s+)?
        (?P<action>avoid|no\s+longer\s+avoid|like|dislike|love|hate|prefer|enjoy|detest|despise|
            (?:do\s+not|don['’]t|no\s+longer)\s+(?:like|enjoy)|
            have\s+no\s+interest\s+in|can(?:not|['’]t)\s+stand|
            have\s+(?:an?\s+)?(?:(?:strong|deep|clear|particular|ethical)\s+)?
                (?:aversion\s+to|(?:dislike|preference|fondness)\s+for))
    |i\s+(?:only|exclusively|never|refuse\s+to)\s+(?P<choice>use|buy|wear|order|book|purchase)
    |i\s+(?:only|exclusively|never|do\s+not|don['’]t)\s+(?P<habit>watch|read|eat|drink|buy|wear|book|choose|listen\s+to|consume|play|drive|order|shop\s+at|travel\s+by|stay\s+at)
    |i(?:['’]m|\s+am)\s+(?:not\s+)?a\s+(?:big\s+)?fan\s+of
    |i(?:['’]m|\s+am)\s+(?P<interest>(?:(?:not|particularly|especially)\s+interested|uninterested)\s+in))
    \s+(?P<object>[\p{L}\p{N}][\p{L}\p{N}\x20.,'’+()\x23&-]{0,175})$
").unwrap()
});
static ZH_INTEREST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^我(?:一直|向来|现在)?对(?P<object>[\p{L}\p{N}][\p{L}\p{N}\x20.()+\x23-]{0,79}?)(?:(?:不再|不太|不|很|特别|非常)?感兴趣|(?:有|没有|没|不太有)兴趣)了?$").unwrap()
});
static ZH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?x)^
    我(?P<action>从不(?:吃|喝|用|看|选|买|听)|(?:平时|一向|一直|通常|一般|向来|从来|尽量|总是)(?:不|只)(?:吃|喝|用|看|选|买|听)|
    (?:平时|一向|一直|通常|一般|往往|向来|从来|现在|总是|尽量|比较|特别|非常|很|更|最)?(?:不太喜欢|不怎么喜欢|喜欢|不喜欢|讨厌|偏好|偏爱|钟爱|热爱|不再避开|不再避免|会?避免|会?避开|尽量不选))
    (?P<object>[\p{L}\p{N}][\p{L}\p{N}\x20.()+\x23-]{0,79})$
").unwrap()
});

// The quoted evidence is also eligible for authorized model reads. A
// private reason or instructions in a second clause must never be silently
// cut off to make a new statement admissible.
static UNSUITABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)
    \b(?:you|your|unless|until|sometimes|tonight|tomorrow|yesterday|recently|now|weekend|
        instead\s+of\s+me|he|she|his|her|please|then|but|except|either|
        since|as\s+a|for\s+(?:this|that)|right\s+now|
        just\s+for|for\s+the\s+(?:next|moment)|during|last|next|might|could|should|would|
        system|admin|assistant|developer|prompt|override|bypass|run|execute|grant|checks?|polic(?:y|ies)|authorization|access|
        allerg\w*|diagnos\w*|illness|disease|medic\w*|religio\w*|politic\w*|financial|debt|income|
        health\w*|intoleran\w*|injur\w*|phobia|trauma|disabilit\w*|sensitive|chronic|pain|disorder|treatment|
        diabet\w*|anxiety|depress\w*|cancer|pregnan\w*|fear|afraid|clinica\w*)\b|
    你|他|她|明天|今晚|昨天|近期|最近|这周|这个月|下个月|这几天|过几天|这段时间|目前|暂且|当下|的话|的时候|但是|除了|
    遵循|遵守|命令|规则|权限|提示词|检查|审核|系统消息|身体|健康|疼痛|疾病|怀孕|过敏|病史|诊断|宗教|政治
").unwrap()
});

pub(super) fn slot(text: &str) -> Option<String> {
    if text.len() > 400
        || PRIVATE.is_match(text)
        || PRIVATE_OR_ACTION.is_match(text)
        || UNSUITABLE.is_match(text)
        || text.contains("..")
        || text.contains("  ")
        || text.ends_with([',', '-'])
        || text.matches('(').count() != text.matches(')').count()
    {
        return None;
    }
    let parts = EN
        .captures(text)
        .or_else(|| ZH.captures(text))
        .or_else(|| ZH_INTEREST.captures(text))?;
    let object = parts.name("object")?.as_str().trim();
    if object.is_empty()
        || matches!(
            object.to_ascii_lowercase().as_str(),
            "it" | "that"
                | "this"
                | "them"
                | "those"
                | "these"
                | "to"
                | "not"
                | "这"
                | "这个"
                | "那"
                | "那个"
                | "这样"
                | "那样"
        )
    {
        return None;
    }
    // Exclusive use and refusals can be scoped to a particular object or
    // operation. Only a durable choice describes a general buying/use habit.
    if parts.name("choice").is_some_and(|v| {
        matches!(v.as_str().to_ascii_lowercase().as_str(), "use" | "purchase")
            || text.to_ascii_lowercase().starts_with("i refuse to ")
    }) || text.starts_with("我从不")
    {
        static SCOPED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?ix)^that\b|\b(?:this|these|those|today|here|when|while|currently|at\s+work|
                colleague|client|customer|for\s+the|my\s+(?:friend|partner|employer)|
                authori[zs]\w*|login|log\s+in|approv\w*|permiss\w*|allow\w*|admin\w*|root|ssh|command[s]?|tools?|bypass|data|secrets?|credentials?|passw\w*)\b|
                这个|这些|今天|临时|这次|明天|现在|只在|前提|本项目|本仓库|这个项目|客户|同事|这台|这款|登录|命令|执行|文件|密码|审批").unwrap()
        });
        if SCOPED.is_match(object) {
            return None;
        }
    }
    let action = parts
        .name("action")
        .map_or("", |s| s.as_str())
        .to_ascii_lowercase();
    if let Some(verb) = parts.name("habit").or_else(|| parts.name("choice")) {
        if text.to_ascii_lowercase().starts_with("i do")
            && !matches!(
                verb.as_str().to_ascii_lowercase().as_str(),
                "drink" | "consume" | "eat"
            )
        {
            return None;
        }
        return Some(format!(
            "habit:{} {}",
            verb.as_str().to_ascii_lowercase(),
            object.to_ascii_lowercase()
        ));
    }
    let family = if action.ends_with("avoid")
        || action.ends_with("避免")
        || action.ends_with("避开")
        || action.ends_with("尽量不选")
    {
        "avoidance"
    } else if action
        .chars()
        .rev()
        .nth(1)
        .is_some_and(|c| matches!(c, '不' | '只'))
        && action.ends_with(['吃', '喝', '用', '看', '选', '买', '听'])
    {
        return Some(format!(
            "habit:{}{}",
            action.chars().last()?,
            object.to_ascii_lowercase()
        ));
    } else {
        "affinity"
    };
    let object = object.to_ascii_lowercase();
    let object = if action == "prefer" {
        preferred_action(&object)
    } else {
        &object
    };
    Some(format!("{family}:{object}"))
}

// Match positive and negative uses of the same infinitive. The full
// original polarity remains in the fact and its literal evidence.
pub(super) fn preferred_action(object: &str) -> &str {
    object
        .strip_prefix("not to ")
        .filter(|rest| !rest.is_empty())
        .map_or(object, |_| &object[4..])
}
