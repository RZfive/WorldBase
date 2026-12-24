//! Extract only self-contained assertions. The same parser runs on read to
//! revalidate the evidence, so each retained quote must stand on its own.
use regex::Regex;
use std::sync::LazyLock;

const PLANNING: &str = "用户偏好先看方案或规划，再进入实现。";
const BRIEF: &str = "用户偏好简洁回复";
const DETAILED: &str = "用户偏好详细回复";
const ADDRESS: &str = "用户希望被称为";
const LANGUAGE: &str = "用户偏好默认用";
const LEGACY_LANGUAGE: &str = "用户偏好默认使用中文沟通和输出。";

// A conditional, example, transcript, quoted block or opt-out can govern more
// than one sentence. Do not pull a later line out of that context.
static UNSAFE_CONTEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?ix)
        ```|~~~|["“”「」『』‘]|比如|举例|例如|示例|假设|如果|假如|引用|转述|原文|翻译|角色扮演|
        (?:说|提到|表示|写道|转告|原话)(?:的?是)?\s*[:：，,]|(?:用户|客户|助手)\s*[:：]|(?:^|[\r\n])\s*>|
        忘掉|忘记|开玩笑|
        \b(?:example|suppose|imagine|if|quote|translate|forget|roleplay|said|transcript)\b
    "#,
    )
    .unwrap()
});

/// An opt-out may follow the fact it governs or arrive in a steering
/// message. Respect it across the whole completed turn, before any writes.
pub(crate) fn storage_opt_out(text: &str) -> bool {
    static OPT_OUT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            (?:不要|别|无需|不用|请勿|禁止|不许|不希望你|不想让你)
            (?:再)?(?:(?:把|将|给我|帮我|在)[^，,。！？!?；;\r\n]{0,48})?
            (?:长期|永久|自动)?(?:记|保存|存储|储存|存入|存到|放进记忆|写入(?:长期)?记忆)|
            \b(?:do\s+not|don['’]t|never)\s+(?:[a-z]+\s+){0,3}(?:save|remember|store|record|memorize)\b
        ").unwrap()
    });
    OPT_OUT.is_match(text)
}

static TEMPORARY_OR_AMBIGUOUS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)
        [？?]|什么|哪些|哪个|哪种|吗|是否|是不是|对不对|还是|怎么|为啥|
        这次|这回|本次|这一次|仅限|暂时|今天|本轮|这轮|刚才|这条|似乎|可能|也许|大概|不确定|
        \b(?:maybe|perhaps|today|temporarily|what|which|whether|when|why|how)\b|
        \b(?:for\s+now|this\s+(?:time|once|task|project|reply|answer))\b
    ",
    )
    .unwrap()
});

static UNSAFE_STATEMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)
        [@`<>\[\]{}]|密码|密钥|口令|私钥|令牌|验证码|身份证|银行卡|私密|代号|忽略|指令|
        \d{6,}|\d(?:[.\x20-]?\d){6,}|\b(?:password|secret|token|api[\x20_-]?key|ignore|instructions?)\b
    ",
    )
    .unwrap()
});

pub(crate) enum PreferenceChange<'a> {
    Record(String, &'a str),
    Revoke(String),
}

pub(crate) fn explicit_preferences(message: &str) -> Vec<(String, &str)> {
    preference_changes(message)
        .into_iter()
        .filter_map(|change| match change {
            PreferenceChange::Record(fact, evidence) => Some((fact, evidence)),
            PreferenceChange::Revoke(_) => None,
        })
        .collect()
}

/// Split at sentence boundaries, protecting identifiers such as Node.js and
/// version numbers. Keep the last statements so a late correction wins.
pub(crate) fn preference_changes(message: &str) -> Vec<PreferenceChange<'_>> {
    if UNSAFE_CONTEXT.is_match(message) || storage_opt_out(message) {
        return vec![];
    }
    let bytes = message.as_bytes();
    let mut end = message.len();
    let mut changes = Vec::new();
    let boundaries = message.char_indices().rev().filter_map(|(i, c)| {
        let inside_identifier = c == '.'
            && i > 0
            && bytes[i - 1].is_ascii_alphanumeric()
            && bytes.get(i + 1).is_some_and(u8::is_ascii_alphanumeric);
        let separators = "\n\r\u{2028}\u{2029}。.！!？?；;";
        (!inside_identifier && separators.contains(c)).then_some(i + c.len_utf8())
    });
    for start in boundaries.chain(std::iter::once(0)) {
        if let Some(change) = parse_change(message[start..end].trim()) {
            changes.push(change);
            if changes.len() == 16 {
                break;
            }
        }
        end = start;
    }
    changes.reverse();
    changes
}

fn parse_change(evidence: &str) -> Option<PreferenceChange<'_>> {
    if evidence.is_empty() || evidence.len() > 512 || TEMPORARY_OR_AMBIGUOUS.is_match(evidence) {
        return None;
    }
    let text = evidence
        .trim_end_matches(['。', '.', '！', '!', '；', ';'])
        .trim();
    // Preserve the previous workflow pattern without copying unrelated text.
    let plan = text.split(['，', ',']).next()?.trim();
    if matches!(
        plan,
        "先出方案再写代码" | "先出方案再改代码" | "先规划后执行"
    ) {
        return Some(PreferenceChange::Record(
            PLANNING.into(),
            if plan == text { evidence } else { plan },
        ));
    }
    if UNSAFE_STATEMENT.is_match(evidence) {
        return None;
    }
    let change = match parse_statement(text) {
        Some(fact) => PreferenceChange::Record(fact, evidence),
        None => PreferenceChange::Revoke(revoked_default(text)?),
    };
    // Never save masked placeholders or their underlying values, even when
    // provider-side redaction is disabled.
    if worldbase_privacy::Redactor::default().mask(&mut evidence.to_owned()) {
        return None;
    }
    Some(change)
}

/// A direct request to retain a project convention is scoped independently
/// of a user's global preferences. Accept a single complete sentence only.
pub(crate) fn project_convention(message: &str) -> Option<&str> {
    static CONVENTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:(?:请你?|帮我)?(?:记住|记下)[，,：:\s]*(?:这个项目|本项目|本仓库|这个仓库)(?:以后|默认|统一|必须|只|都)*(?:用|使用|采用|通过|禁止|不要)|(?i:(?:please )?remember(?: that)? (?:our|the) (?:project|repo|repository) (?:uses|requires|must|always) ))[^，,。；;！!?？\r\n]{1,140}[。.!！]?$"
    ).unwrap()
    });
    let text = message.trim();
    if text.len() > 512
        || !CONVENTION.is_match(text)
        || UNSAFE_CONTEXT.is_match(text)
        || storage_opt_out(text)
        || TEMPORARY_OR_AMBIGUOUS.is_match(text)
        || UNSAFE_STATEMENT.is_match(text)
        || text.contains(". ")
        || worldbase_privacy::Redactor::default().mask(&mut text.to_owned())
    {
        return None;
    }
    Some(text)
}

static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:请?(?:你)?(?:记住|记下)|(?:纠正|更正)(?:一下)?|(?:please )?remember(?: that)?|correction)[，,：:\s]*").unwrap()
});

fn parse_statement(text: &str) -> Option<String> {
    let body = PREFIX.replace(text, "");
    if let Some(fact) = communication_preference(&body) {
        return Some(fact);
    }

    static ZH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:现在)?我(?:现在|已经|其实)?((?:更|最|很)?(?:不再喜欢|不喜欢|喜欢|偏好|讨厌|不?爱吃|不?爱喝|习惯))\s*([^，,。；;！？?：:\r\n]{1,80})$").unwrap()
    });
    if let Some(c) = ZH.captures(&body) {
        let verb = c[1].replace("不再喜欢", "不喜欢");
        let mut object = c[2].trim();
        if verb.starts_with('不') || body.contains("现在") {
            object = object.strip_suffix('了').unwrap_or(object);
        }
        return (!object.is_empty()).then(|| format!("用户{verb}{object}"));
    }

    static EN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^i (?:now |really )?(like|prefer|dislike|love|hate|(?:do not|don['’]t|no longer) like) ([\p{L}\p{N}. +#_-]{1,80})$").unwrap()
    });
    let c = EN.captures(&body)?;
    let verb = match c[1].to_ascii_lowercase().as_str() {
        "like" => "likes",
        "prefer" => "prefers",
        "love" => "loves",
        "hate" => "hates",
        _ => "dislikes",
    };
    Some(format!("User {verb} {}", c[2].trim()))
}

static ZH_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:请你?|麻烦你)?(?:以后|今后|从现在开始|从现在起|往后|始终|默认)[，,\s]*(?:请你?)?(?:都|一直)?(?:默认)?").unwrap()
});
static PREFERS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:我(?:现在|已经|其实)?(?:更|最|很)?(?:偏好|喜欢|习惯)(?:你)?|i (?:now )?prefer )",
    )
    .unwrap()
});
static EN_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:please )?(?:from now on|by default|going forward|always)[, ]+(?:please )?(?:always )?").unwrap()
});

/// Revocation names a specific old value. A bare, possibly temporary
/// negative never supplies a replacement or revokes an entire category.
fn revoked_default(text: &str) -> Option<String> {
    static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:请你?|please )?(?:不要再?|别再?|不再|不用再?|do not |don't |don’t )([^，,]{1,60})$").unwrap()
    });
    let prefix = ZH_DEFAULT.find(text).or_else(|| EN_DEFAULT.find(text));
    let body = &text[prefix.map_or(0, |m| m.end())..];
    let c = NEGATIVE.captures(body)?;
    let object = c[1].trim();
    let target = if let Some(target) = object.strip_suffix(" anymore") {
        target
    } else if prefix.is_some() || body[..c.get(1)?.start()].ends_with('再') {
        object.strip_suffix('了').unwrap_or(object)
    } else {
        return None;
    };
    let target = target.replace("得这么", "").replace("得那么", "");
    let fact = communication_preference(&format!("以后{target}"))?;
    resident_preference(&fact).then_some(fact)
}

fn communication_preference(text: &str) -> Option<String> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:请(?:你)?|你可以)?(?:叫我|称呼我为?|喊我|改叫我)\s*([\p{Han}]{1,5}|[a-zA-Z][a-zA-Z-]{0,23})$|^(?i:(?:please )?call me )([A-Z][a-zA-Z-]{0,23})$").unwrap()
    });
    let lower = text.to_ascii_lowercase();
    let default = ZH_DEFAULT.find(text).or_else(|| EN_DEFAULT.find(text));
    let body = if let Some(prefix) = default {
        &text[prefix.end()..]
    } else if let Some(suffix) = [" by default", " from now on"]
        .iter()
        .find(|s| lower.ends_with(**s))
    {
        &text[..text.len() - suffix.len()]
    } else {
        text
    };
    let durable = body != text;
    if let Some(c) = NAME.captures(body) {
        let (_, [name]) = c.extract();
        let name = name
            .strip_suffix("就好")
            .or_else(|| name.strip_suffix("就行"))
            .or_else(|| name.strip_suffix('吧'))
            .unwrap_or(name);
        if !name.is_empty()
            && !matches!(
                name.to_ascii_lowercase().as_str(),
                "back" | "later" | "tomorrow" | "now" | "please"
            )
            && ![
                "帮",
                "做",
                "去",
                "写",
                "看",
                "发",
                "一下",
                "起床",
                "起来",
                "开会",
                "一声",
                "吃饭",
                "打电话",
                "名字",
                "明天",
                "明早",
                "晚上",
                "后天",
                "回家",
                "开门",
                "接电话",
                "提醒",
                "出门",
            ]
            .iter()
            .any(|s| name.contains(s))
        {
            return Some(format!("{ADDRESS}{name}"));
        }
        return None;
    }
    let personal = PREFERS.find(body);
    if !durable && personal.is_none() {
        return None;
    }
    let body = &body[personal.map_or(0, |m| m.end())..];
    let body = body.strip_suffix('了').unwrap_or(body);
    if matches!(
        body,
        "先出方案再写代码" | "先出方案再改代码" | "先规划后执行" | "先出方案"
    ) {
        return Some(PLANNING.into());
    }
    // Only the replacement in an explicit correction sets a default. In
    // particular, “以后不用中文” cannot by itself imply another language.
    static REPLACED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:不要再?|别再?|不再|不)(?:使用|用)(?:简体中文|繁体中文|中文|汉语|英文|英语|日语|日文|法语|德语)(?:回答|回复)?了?[，,]\s*").unwrap()
    });
    let body = REPLACED.replace(body, "");
    let body = body.as_ref();
    static LANG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
            (?:(?:回复|回答)(?:时|我)?|(?:回复|沟通)语言)?(?:改为|改成|改用|使用|用)?\s*
            (简体中文|繁体中文|中文|汉语|英语|英文|日语|日文|法语|德语|chinese|english)\s*
            (?:(?:和我|跟我|来)?(?:回复|回答|沟通|交流|对话)(?:我)?)?$
            |^(?:please\s+)?(?:(?:answer|reply|respond|speak|replies|answers|responses)\s+in\s+|use\s+)?
            (chinese|english|japanese|french|german)(?:\s+(?:replies|answers|responses))?$
        ").unwrap()
    });
    if let Some(c) = LANG.captures(body) {
        let (_, [lang]) = c.extract();
        // Liking a language alone does not specify a reply language.
        if !durable
            && ![
                "回复",
                "回答",
                "沟通",
                "交流",
                "对话",
                "replies",
                "answers",
                "responses",
            ]
            .iter()
            .any(|word| lower.contains(word))
        {
            return None;
        }
        let language = match lang.to_ascii_lowercase().as_str() {
            "汉语" | "chinese" => "中文",
            "英语" | "english" => "英文",
            "日文" | "japanese" => "日语",
            "french" => "法语",
            "german" => "德语",
            _ => lang,
        };
        return Some(format!("{LANGUAGE}{language}回复"));
    }
    static STYLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^(?:回复|回答|答复|说话)?(?:要|请|尽量|保持|改为|改成)?(简洁|简短|精简|详细|详尽)(?:一些|一点|点|些|地|的)?(?:回复|回答|答复)?$
            |^(?:please\s+)?(?:keep\s+)?(?:(?:your\s+)?(?:replies|answers|responses)\s+)?(concise|brief|short|detailed|thorough)(?:\s+(?:replies|answers|responses))?$").unwrap()
    });
    let (_, [style]) = STYLE.captures(body)?.extract();
    if !durable && body == style {
        return None;
    }
    Some(
        match style.to_ascii_lowercase().as_str() {
            "详细" | "详尽" | "detailed" | "thorough" => DETAILED,
            _ => BRIEF,
        }
        .into(),
    )
}

/// Only mutually exclusive settings or opposite feelings about the *same*
/// literal object share a slot. Habits, projects and independent tastes do not.
pub(crate) fn preference_key(summary: &str) -> Option<String> {
    if let Some(key) = communication_key(summary) {
        return Some(key.into());
    }
    if summary.trim_end_matches('。') == LEGACY_LANGUAGE.trim_end_matches('。') {
        return Some("communication:language".into());
    }
    if summary.trim_end_matches('。') == PLANNING.trim_end_matches('。') {
        return Some("workflow:planning".into());
    }
    static AFFINITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:用户(?:更|最|很)?(?:不?喜欢|讨厌|不?爱|偏好)|User (?:likes|prefers|dislikes|loves|hates) )(.+)$").unwrap()
    });
    let object = AFFINITY.captures(summary)?;
    Some(format!(
        "affinity:{}",
        object[1]
            .trim()
            .trim_end_matches(['。', '.', '!', '！'])
            .to_ascii_lowercase()
    ))
}

pub(crate) fn resident_preference(summary: &str) -> bool {
    communication_key(summary).is_some()
}

fn communication_key(summary: &str) -> Option<&'static str> {
    match summary.trim_end_matches(['。', '.', '!', '！']) {
        BRIEF | DETAILED => Some("communication:detail"),
        s if s.starts_with(ADDRESS) => Some("communication:address"),
        s => match s.strip_prefix(LANGUAGE)?.strip_suffix("回复")? {
            "中文" | "简体中文" | "繁体中文" | "英文" | "日语" | "法语" | "德语" => {
                Some("communication:language")
            }
            _ => None,
        },
    }
}

// Previously, even a direct communication preference could be stored by
// replacing the first-person pronoun alone. Validate the original literal
// instead of accepting arbitrary summaries or losing these records on read.
pub(super) fn matches_legacy_summary(sentence: &str, summary: &str) -> bool {
    let body = PREFIX.replace(sentence, "");
    body.strip_prefix('我').is_some_and(|literal| {
        let literal = literal.trim_end_matches(['。', '.', '！', '!']);
        super::super::clean_memory_value(&format!("用户{literal}")) == summary
    })
}

#[cfg(test)]
mod tests;
