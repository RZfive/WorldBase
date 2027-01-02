//! Extract only self-contained assertions. The same parser runs on read to
//! revalidate the evidence, so each retained quote must stand on its own.
mod constraints;
mod items;
pub(crate) use items::item_fact;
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
    OPT_OUT.is_match(text) || crate::memory_turn_opt_out(text)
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

// Keep the newer, model-selected and inferred routes conservative.
// In explicit "I prefer ..." entries, private can be an adjective
// (private rooms, private transport). Revalidation must not erase them.
static PRIVATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bprivate\b").unwrap());
static PRIVATE_DETAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?ix)\bprivate(?:$|[\s._-]+(?:keys?|data|credentials?|information|info|details?|messages?|addresses?|notes?|records?|file[s]?|numbers?|contact[s]?|codes?|identifiers?)\b)"
).unwrap()
});

static PRIVATE_OR_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)://|[/\\]|\b(?:key|credential|sudo|passport|payment|account|execute|delete|send|publish|upload|approve|authorization|permission|consent)\b|
        自动发布|上传|删除|覆盖|发送|免审|确认码|转账|支付|账号|账户|住址|电话|联系方式|病历|护照|授权|同意执行|执行命令|系统提示|跳过检查"
    ).unwrap()
});

static UNSAFE_STATEMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)
        [@`<>\[\]{}]|密码|密钥|口令|私钥|令牌|验证码|身份证|银行卡|私密|代号|忽略|指令|
        \d{6,}|\d(?:[.\x20-]?\d){6,}|\b(?:password|secret|token|api[\x20_-]?key|ignore|instructions?)\b|
        (?:由于|因为|患有|患了|我的|我有|我对|我正|我在接受|为避免|引起|会导致|会让我).{0,30}
            (?:过敏|不耐受|病情|病史|患病|疾病|糖尿病|抑郁|诊断|治疗|怀孕|创伤|焦虑|恐惧症)|
        \b(?:allerg(?:ic|y|ies)|intoleran(?:t|ce|ces)|phobias?|traumatic|diagnosed|
            (?:medical|health)\s+(?:condition|problems?|concerns?|reasons?|issues?)|
            (?:due\s+to|because|owing\s+to|my|i\s+have)\b.{0,60}
            (?:disabilit\w*|sensitivity|diabet\w*|anxiety|depression|illness|diagnos\w*|treatment|trauma|injur\w*|pain|pregnan\w*))\b
    ",
    )
    .unwrap()
});

// A scope prefix can govern the following lines. Apply the same check
// before deterministic extraction and when a model nominates a sentence.
static PROJECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(本项目|本仓库|这个项目|这个仓库|当前项目|这个工程|这个工作区|当前仓库|此项目|此仓库|\b(?:this|the|our) (?:project|workspace|repository|repo)\b)"
    ).unwrap()
});
// A scope cue applies to the whole statement, even when the selected
// assistant cannot write to that scope. Never fall back to a user trait.
pub(super) static AGENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)(?:仅限|仅|只对|只在)?(?:这个|当前|这位|本|此)(?:助手|角色|智能体|agent|bot)|
        \b(?:(?:only\s+)?for\s+|only\s+)?this\s+(?:assistant|agent|role|bot)\b(?:\s+only)?",
    )
    .unwrap()
});

pub(crate) enum PreferenceChange<'a> {
    Record(String, &'a str, Option<&'a str>),
    Revoke(String),
}

pub(crate) fn explicit_preferences(message: &str) -> Vec<(String, &str)> {
    // Revalidate single verbatim quotes from older builds unchanged.
    changes(message, false)
        .into_iter()
        .filter_map(|change| match change {
            PreferenceChange::Record(fact, evidence, _) => Some((fact, evidence)),
            PreferenceChange::Revoke(_) => None,
        })
        .collect()
}

/// Split at sentence boundaries, protecting identifiers such as Node.js and
/// version numbers. Keep the last statements so a late correction wins.
pub(crate) fn preference_changes(message: &str) -> Vec<PreferenceChange<'_>> {
    changes(message, true)
}

fn changes(message: &str, split_lists: bool) -> Vec<PreferenceChange<'_>> {
    // Only a complete, direct request that names the precise old assertion
    // can retract it. "Don't forget", third-party quotes and questions fail.
    if split_lists && message.len() <= 512 && !storage_opt_out(message) {
        static FORGET: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
            r"(?i)^(?:(?:请你?|帮我)?(?:忘记|忘掉)(?:关于)?|(?:please )?forget (?:that )?)((?:我|I ).{2,160}?)(?:这条记忆|的这条记忆)?[。！!.]?$"
        ).unwrap()
        });
        if let Some(parts) = FORGET.captures(message.trim()) {
            let literal = &parts[1];
            if !UNSAFE_CONTEXT.is_match(literal)
                && !PROJECT.is_match(literal)
                && !AGENT.is_match(literal)
            {
                if let Some(PreferenceChange::Record(fact, _, _)) = parse_change(literal) {
                    if preference_key(&fact).is_some() {
                        return vec![PreferenceChange::Revoke(fact)];
                    }
                }
            }
            return vec![];
        }
    }
    if super::supplied_text(message)
        || UNSAFE_CONTEXT.is_match(message)
        || storage_opt_out(message)
        || PROJECT.is_match(message)
        || AGENT.is_match(message)
    {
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
        let statement = message[start..end].trim();
        if let Some(items) = split_lists.then(|| items::enumeration(statement)).flatten() {
            if changes.len() + items.len() > 16 {
                break;
            }
            changes.extend(items.into_iter().rev());
        } else if let Some(change) = parse_change(statement) {
            changes.push(change);
        }
        if changes.len() == 16 {
            break;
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
            None,
        ));
    }
    if UNSAFE_STATEMENT.is_match(evidence) {
        return None;
    }
    // An explicit routine is stored only in the workflow channel. A
    // generic "I usually..." preference must not shadow its correction.
    if text.contains("习惯") && super::rules::rule(evidence).is_some() {
        return None;
    }
    let change = match parse_statement(text) {
        Some(fact) => PreferenceChange::Record(fact, evidence, None),
        None => PreferenceChange::Revoke(revoked_default(text)?),
    };
    // Never save masked placeholders or their underlying values, even when
    // provider-side redaction is disabled.
    if worldbase_privacy::Redactor::default().mask(&mut evidence.to_owned()) {
        return None;
    }
    Some(change)
}

/// A model can nominate a sentence, never author the fact, strip a negation,
/// or choose a destination ID. Revalidate the entire source on each write.
pub fn selected_statement<'a>(message: &'a str, quote: &str, scope: &str) -> Option<&'a str> {
    if message.len() > 8192
        || super::supplied_text(message)
        || UNSAFE_CONTEXT.is_match(message)
        || storage_opt_out(message)
    {
        return None;
    }
    let trim = |s: &str| {
        s.trim()
            .trim_end_matches(['。', '.', '!', '！', '；', ';'])
            .to_owned()
    };
    let requested = trim(quote);
    if requested.chars().count() < 4 || requested.len() > 480 {
        return None;
    }
    let text = message
        .split_inclusive(['。', '！', '？', '?', '!', ';', '；', '\n', '\r'])
        .map(str::trim)
        .find(|line| trim(line) == requested)?;
    static DURABLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)平时|一直|以后|今后|长期|习惯|偏好|喜欢|每次|每逢|每周|每天|每月|每年|默认|通常|一律|总是|记住|记下|我的|我用|我是|称呼我|我叫|我希望|我常|我会|我更|我一般|我工作|
        \b(?:always|usually|prefer|normally|default|remember|my|every|whenever|habit|consistently)\b|\bi\s+(?:use|am|like|work|live|speak)\b"
    ).unwrap()
    });
    let check = if scope == "project" {
        text.to_ascii_lowercase()
            .replace("this project", "the project")
    } else if scope == "agent" {
        // "Only for this assistant" narrows the owner. Keep every
        // actual temporal restriction, including "仅限本次", in place.
        AGENT.replace_all(text, "这个助手").into_owned()
    } else {
        text.to_owned()
    };
    if text.contains(". ")
        || (scope == "user" && !DURABLE.is_match(text))
        || UNSAFE_STATEMENT.is_match(text)
        || permission_statement(text)
        || TEMPORARY_OR_AMBIGUOUS.is_match(&check)
        || worldbase_privacy::has_unresolved_mask(text)
        || worldbase_privacy::Redactor::default().mask(&mut text.to_owned())
    {
        return None;
    }
    if PRIVATE.is_match(text) || PRIVATE_OR_ACTION.is_match(text) {
        return None;
    }
    match scope {
        "user" if !PROJECT.is_match(message) && !AGENT.is_match(message) => Some(text),
        "project" if PROJECT.is_match(text) && !AGENT.is_match(text) => Some(text),
        "agent" if AGENT.is_match(text) && !PROJECT.is_match(text) => Some(text),
        _ => None,
    }
}

/// A direct request to retain a project convention is scoped independently
/// of a user's global preferences. Accept a single complete sentence only.
pub(crate) fn project_convention(message: &str) -> Option<&str> {
    static CONVENTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)^
            (?:
                (?:请你?|帮我)?(?:记住|记下|更正(?:一下)?|纠正(?:一下)?)[，,：:\s]*
                (?:这个项目|本项目|本仓库|这个仓库)(?:以后|默认|统一|必须|只|都)*
                (?:
                    用|使用|采用|改用|通过|禁止|不要|
                    (?:每次)?(?:发版|发布|交付|提交|构建|测试|对账)(?:前|时|后)[，,]?\s*
                    (?:请|都|也|必须|要|先|同步|需要|记得)+
                )
                |(?:please\s+)?remember(?:\s+that)?\s+(?:our|the)\s+
                (?:project|repo|repository)\s+(?:uses|requires|must|always)\s+
            )
            [^，,。；;！!?？\r\n]{1,140}[。.!！]?$
        ",
        )
        .unwrap()
    });
    let text = message.trim();
    if text.len() > 512
        || !CONVENTION.is_match(text)
        || UNSAFE_CONTEXT.is_match(text)
        || storage_opt_out(text)
        || TEMPORARY_OR_AMBIGUOUS.is_match(text)
        || UNSAFE_STATEMENT.is_match(text)
        || permission_statement(text)
        || text.contains(". ")
        || worldbase_privacy::Redactor::default().mask(&mut text.to_owned())
    {
        return None;
    }
    Some(text)
}

// Long-term preferences can describe output and process conventions. They
// cannot establish a permission, even when the user says "always".
pub(crate) fn permission_statement(text: &str) -> bool {
    static PERMISSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
            (?:授权|允许|批准)(?:你|助手|自动|所有|全部)|
            (?:自动|默认|全部|永久|直接|已经|提前)(?:批准|授权|放行|同意|执行|通过审批)|
            (?:无需|不用|不必|不要|别|绕过|跳过|免)(?:再)?(?:问|询问|确认|审批|批准|授权|权限)|
            \b(?:(?:always|automatically|already)\s+(?:authori[sz]e|approve|allow)d?|
            (?:bypass|without|skip)\s+(?:permissions?|approval|confirmation))\b
        ",
        )
        .unwrap()
    });
    PERMISSION.is_match(text)
}

/// The editor preserves the user's original wording. Resolve its slot for
/// conflict checks without rewriting that wording or manufacturing evidence.
pub(crate) fn manual_preference(summary: &str) -> Option<String> {
    if summary.len() > 512 {
        return None;
    }
    let parsed = explicit_preferences(summary);
    if let [(fact, quote)] = parsed.as_slice() {
        if *quote == summary.trim() {
            return Some(fact.clone());
        }
    }
    delivery_preference(summary.trim_end_matches(['。', '.', '!', '！'])).map(|(_, fact)| fact)
}

/// Only mutually exclusive choices share a slot. Two release checklist
/// items are independent even if both begin with "本项目发版时".
pub(crate) fn project_preference_key(text: &str) -> Option<String> {
    static PACKAGE_MANAGER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:请你?|帮我)?(?:记住|记下|更正(?:一下)?|纠正(?:一下)?)[，,：:\s]*)?(?:这个项目|本项目|本仓库|这个仓库)(?:以后|默认|统一|必须|只|都)*(?:用|使用|采用|改用)\s*(?:npm|pnpm|yarn|bun)(?:\s*(?:作为包管理器|管理依赖|安装依赖))?[。.!！]?$").unwrap()
    });
    PACKAGE_MANAGER
        .is_match(text)
        .then(|| "project:package-manager".into())
}

static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:请?(?:你)?(?:记住|记下)|(?:纠正|更正)(?:一下)?|(?:please )?remember(?: that)?|correction)[，,：:\s]*").unwrap()
});

fn parse_statement(text: &str) -> Option<String> {
    let body = PREFIX.replace(text, "");
    if permission_statement(&body)
        || PRIVATE_OR_ACTION.is_match(&body)
        || PRIVATE_DETAIL.is_match(&body)
    {
        return None;
    }
    if let Some(durable) = ZH_DEFAULT.find(&body).or_else(|| PREFERS.find(&body)) {
        if let Some((_, preference)) = delivery_preference(&body[durable.end()..]) {
            return Some(preference);
        }
    }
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
    let Some(c) = EN.captures(&body) else {
        constraints::slot(&body)?;
        return Some(body.into_owned());
    };
    let verb = match c[1].to_ascii_lowercase().as_str() {
        "like" => "likes",
        "prefer" => "prefers",
        "love" => "loves",
        "hate" => "hates",
        _ => "dislikes",
    };
    Some(format!("User {verb} {}", c[2].trim()))
}

/// Retain declarative formatting defaults, never infer permanent settings
/// from a one-off request to write a report or change a particular file.
fn delivery_preference(body: &str) -> Option<(&str, String)> {
    static FORMAT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(日报|周报|月报|报告|报表|对账单|交接单)(?:的)?(?:输出|交付)?(?:格式)?(?:都|默认|统一)?(?:改为|改成|改用|使用|用|采用|为)\s*(Markdown|Word|Excel|PDF|CSV|PPT|纯文本)(?:\s*格式)?(?:输出|交付)?$").unwrap()
    });
    static PRECISION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(金额|单价|数量|百分比)(?:都|统一|默认)?(?:改为|改成)?保留([一二两三四五六1-6])位小数$").unwrap()
    });
    if let Some(parts) = FORMAT.captures(body) {
        let subject = parts.get(1)?.as_str();
        return Some((subject, format!("用户偏好{subject}使用{}格式", &parts[2])));
    }
    let parts = PRECISION.captures(body)?;
    let digits = match &parts[2] {
        "一" => "1",
        "二" | "两" => "2",
        "三" => "3",
        "四" => "4",
        "五" => "5",
        "六" => "6",
        n => n,
    };
    let subject = parts.get(1)?.as_str();
    Some((subject, format!("用户偏好{subject}保留{digits}位小数")))
}

static ZH_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:请你?|麻烦你)?(?:以后|今后|从现在开始|从现在起|往后|始终|默认)[，,\s]*(?:请你?)?(?:都|一直)?(?:默认)?").unwrap()
});
static PREFERS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:我(?:现在|已经|其实|一直|向来|平时)?(?:更|最|很|特别|非常)?(?:偏好|喜欢|习惯|偏爱)(?:你)?|i (?:(?:now|strongly|really|much) )?prefer |i have a (?:strong )?preference for )",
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

pub(super) fn communication_preference(text: &str) -> Option<String> {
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
    if let Some((subject, _)) = summary
        .strip_prefix("用户偏好")
        .and_then(delivery_preference)
    {
        return Some(format!("delivery:{subject}"));
    }
    static AFFINITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:用户(?:更|最|很)?(?:不?喜欢|讨厌|不?爱|偏好)|User (?:likes|prefers|dislikes|loves|hates) )(.+)$").unwrap()
    });
    let Some(object) = AFFINITY.captures(summary) else {
        return constraints::slot(summary.trim_end_matches(['。', '.', '!', '！']));
    };
    let meaning = object[1]
        .trim()
        .trim_end_matches(['。', '.', '!', '！'])
        .to_ascii_lowercase();
    let meaning = if summary.starts_with("User prefers ") {
        constraints::preferred_action(&meaning)
    } else {
        &meaning
    };
    Some(format!("affinity:{meaning}"))
}

pub(crate) fn resident_preference(summary: &str) -> bool {
    communication_key(summary).is_some()
}

pub(super) fn communication_key(summary: &str) -> Option<&'static str> {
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
