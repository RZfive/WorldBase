//! Durable, explicitly named rules. The slot is the subject, never a guessed
//! synonym from embedding similarity. Keep the complete sentence as evidence.
pub(crate) mod amend;
use super::selected_statement;
use crate::clean_memory_value;
use regex::Regex;
use std::sync::LazyLock;
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Default,
    Workflow,
    Checkpoint,
}

pub(crate) const CHECKPOINT: &str = "project:checkpoint";

pub(crate) struct Rule<'a> {
    pub scope: &'static str,
    pub subject: String,
    pub value: String,
    pub kind: Kind,
    pub quote: &'a str,
}

impl Rule<'_> {
    pub fn key(&self) -> String {
        if self.kind == Kind::Checkpoint {
            return CHECKPOINT.into();
        }
        key(self.scope, &self.subject, self.kind == Kind::Workflow)
    }

    pub fn title(&self) -> String {
        match self.kind {
            Kind::Checkpoint => "项目进度".into(),
            Kind::Workflow => format!("{}流程", self.subject),
            Kind::Default => format!("默认{}", self.subject),
        }
    }

    pub fn tag(&self) -> &'static str {
        match self.kind {
            Kind::Checkpoint => "checkpoint",
            Kind::Workflow => "workflow",
            Kind::Default => "default",
        }
    }

    pub fn summary(&self) -> String {
        if self.scope == "agent" && self.key().starts_with("communication:") {
            return format!("仅此助手 · {} · {}", self.subject, self.value);
        }
        format!("{} · {}", self.title(), self.value)
    }
}

// A checkpoint records the user's own description, not a claim that we
// independently verified a result. It has a short, separate lifetime and
// may only surface on a project continuation or progress question.
static PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)^
    (?:(?:请你?|帮我)?(?:记住|记下|更新|更正)(?:一下)?[，,:：\s]*)?
    (?:本项目|这个项目|本仓库|这个仓库|当前项目|此项目)(?:的)?\s*(?:当前|最新)?(?:进度|进展|续接点)
    \s*(?:改为|更新为|是|为|到|[:：])\s*(.{3,140})$|
    ^(?:please\s+)?(?:remember\s+)?(?:our|this|the)\s+(?:project|repo|repository)(?:'s)?\s+
    (?:current\s+)?(?:progress|checkpoint|status)\s*(?:is\s+|:\s*)(.{3,140})$",
    )
    .unwrap()
});

/// Identify a standalone progress report in the original user draft.
/// Keep ambiguous future plans and requests for immediate work on the
/// normal execution path. This signal never grants or revokes tools.
pub fn progress_report_only(text: &str) -> bool {
    static DONE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)(?:已(?:经)?|完成了|做完了|做到|进展到|还没|尚未|待处理|卡在|正在)|
        \b(?:done|completed|finished|shipped|merged|passed|blocked|in\s+progress)\b",
        )
        .unwrap()
    });
    static NEXT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)^(?:下一步|下次|待处理|后续|之后|接下来|还剩|剩余|尚未|仍然|目前|
        (?:next|later|pending|remaining|still)\b)",
        )
        .unwrap()
    });
    static ACTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)[?？。；;！!\n\r]|请|帮|麻烦|你|立即|马上|立刻|现在|赶快|开始吧|一下|接着做|继续|务必|
        \b(?:please|now|you|immediately|continue|resume|proceed|go\s+ahead|can\s+we)\b"
    ).unwrap()
    });
    // Even an update the privacy policy forbids storing is still a status
    // report. Read only its form here. Ingestion independently checks the
    // original draft and may reject the entire record.
    if text.len() > 480 || text.contains(['\n', '\r']) {
        return false;
    }
    let text = text.trim().trim_end_matches(['。', '.', '!', '！']);
    let Some(status) = PROGRESS
        .captures(text)
        .and_then(|c| c.get(1).or_else(|| c.get(2)))
    else {
        return false;
    };
    let status = status.as_str();
    if ACTION.is_match(status) || status.contains(". ") {
        return false;
    }
    let mut clauses = status.split(['，', ',']).map(str::trim);
    clauses.next().is_some_and(|s| DONE.is_match(s)) && clauses.all(|s| NEXT.is_match(s))
}

pub(crate) fn checkpoint(e: &Entry) -> bool {
    e.scope_type == "project"
        && e.memory_type == "knowledge"
        && e.lifecycle.origin == "automatic"
        && e.tags.iter().any(|tag| tag == "checkpoint")
}

// A declaration concerns one named process or one *default* value. Multiple
// independent rules about a subject (e.g. two release checks) are additive.
// Don't treat "改一下", a quoted procedure, or an arbitrary key/value as one.
static ZH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)^
        (?:(?:请你?|帮我)?(?:记住|记下|纠正|更正)(?:一下)?[，,:：\s]*)?
        (?:把|将)?(本项目|这个项目|本仓库|这个仓库|当前项目|此项目|我的)(?:的)?\s*
        (默认|首选|主力)?([\p{Han}a-zA-Z0-9_+.-]{1,24}?)(工作流程|工作流|流程|步骤)?
        (?:现在|以后|统一)?(?:改成|改为|改用|更新为|调整为|是|为|[:：])\s*
        (.{1,140})$",
    )
    .unwrap()
});

static EN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)^
        (?:(?:please\s+)?(?:remember(?:\s+that)?|correction)[,:\x20]*\s*)?
        (my|(?:our|this|the)\s+(?:project|repo|repository)(?:'s)?)\s+
        ((?:default|primary|preferred)\s+)?([a-z][a-z0-9+._\x20-]{0,32}?)(?:\s+(workflow|procedure|process))?\s*
        (?:\s+(?:is(?:\s+now)?|has\s+changed\s+to)\s+|\s*:\s*)(.{1,140})$").unwrap()
});

// A recurring instruction does not have to be written like a form. Require
// both a recurrence marker and an ordered list. "Review this, then ..." or
// an unscoped suggestion is not evidence of an enduring preference.
fn recurring(body: &str) -> Option<(&'static str, String, &str)> {
    static CHINESE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?x)^
        (?:(?:请你?|帮我)?(?:记住|记下|更正)(?:一下)?[，,:：\s]*)?
        (?:在)?(本项目|这个项目|本仓库|这个仓库|当前项目|此项目)?(?:里|中)?
        (?:我)?(?:以后(?:每次)?|今后(?:每次)?|每次|每逢|通常|一直|习惯)
        [，,\s]*(?:请你?|帮我|给我)?(?:做|写|整理|准备|生成|处理|开展)?
        (日报|周报|月报|汇报|对账|交付|发版|发布|代码评审|代码审查|审查代码|重构|修复|性能优化|功能开发|构建|测试|提交)
        (前|后|时|的时候)?[，,\s]*(?:都|一律)?(?:要|会|需要|请|应该)?
        (先.{2,139})$").unwrap()
    });
    static ENGLISH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:please\s+)?(?:remember[,:\s]+)?(?:(?:in|for)\s+((?:our|the|this)\s+(?:project|repo|repository))[,:\s]+)?
        (?:for\s+)?every\s+(release|build|code\s+review|weekly\s+report|daily\s+report|handover|review)
        [,:]\s*(?:please\s+)?(first\s+.{2,134})$").unwrap()
    });
    if let Some(c) = CHINESE.captures(body) {
        let mut name = canonical(c[2].to_owned());
        if let Some(phase @ ("前" | "后")) = c.get(3).map(|m| m.as_str()) {
            name.push_str(phase);
        }
        let scope = if c.get(1).is_some() {
            "project"
        } else {
            "user"
        };
        return Some((scope, name, c.get(4)?.as_str()));
    }
    let c = ENGLISH.captures(body)?;
    let scope = if c.get(1).is_some() {
        "project"
    } else {
        "user"
    };
    Some((scope, canonical(c[2].to_owned()), c.get(3)?.as_str()))
}

/// A named tool is exclusive only when the person actually names it as
/// their default. "Use npm to build this" does not change the package
/// manager. Keep a qualified project rule separate from a personal one.
fn tool_default(body: &str) -> Option<(&'static str, String, String)> {
    static CHOICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:(?:请你?|帮我)?(?:记住|记下|更正)[，,：:\s]*)?
        (本项目|这个项目|这个仓库|本仓库|此项目|当前项目|我|我的)(?:的)?
        \s*(?:
             (?:以后|今后|平时)?(?:默认|统一)(?:改用|使用|用|采用)\s*
             (pnpm|npm|yarn|bun)\s*(?:作为包管理器|管理依赖|安装依赖)?
            |(编辑器|代码编辑器|包管理工具|包管理器|运行时|浏览器|终端)
             (?:以后|今后)?(?:默认|统一)(?:改用|使用|用|采用)\s*([\p{L}\d][\p{L}\d._+\x20\x23-]{0,32})
        )$").unwrap()
    });
    static MAIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:我(?:以后|今后)?(?:默认|首选|主要)?(?:用|使用)\s*([\p{L}\d][\p{L}\d._+\x20\x23-]{0,32})
          \s*(?:作为|当作)(?:我的)?(?:默认|首选|主力)(编辑器|代码编辑器|包管理器|运行时|浏览器|终端|编程语言|操作系统)
        |i\s+use\s+([\p{L}\d][\p{L}\d._+\x20\x23-]{0,32})\s+as\s+my\s+(?:primary|default|preferred)\s+
          (editor|code\s+editor|package\s+manager|runtime|browser|terminal|programming\s+language|operating\s+system))$").unwrap()
    });
    if let Some(c) = MAIN.captures(body) {
        let field = |a, b| {
            c.get(a)
                .or_else(|| c.get(b))
                .map(|v| clean_memory_value(v.as_str()))
        };
        return Some(("user", canonical(field(2, 4)?), field(1, 3)?));
    }
    let c = CHOICE.captures(body)?;
    let scope = if matches!(&c[1], "我" | "我的") {
        "user"
    } else {
        "project"
    };
    if let Some(name) = c.get(2) {
        return Some((scope, "包管理器".into(), name.as_str().into()));
    }
    Some((scope, clean_memory_value(&c[3]), clean_memory_value(&c[4])))
}

// The host binds the role id. Reuse the declaration grammar for the
// fields following an explicit role marker. Validation and evidence use
// the original unmodified quotation, never the normalized subject.
fn role_body(text: &str) -> Option<&str> {
    static INTRO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)^
        (?:(?:请你?|帮我)?(?:记住|记下|更正|纠正)(?:一下)?[，,:：\s]*)?(?:把|将)?
        $|^(?:please\s+)?remember(?:\s+that)?[,\x20:]*$",
        )
        .unwrap()
    });
    let marker = super::preferences::AGENT.find(text)?;
    if !INTRO.is_match(&text[..marker.start()]) {
        return None;
    }
    let rest = text[marker.end()..].trim_start();
    let rest = rest
        .strip_prefix('的')
        .or_else(|| rest.strip_prefix("'s"))
        .unwrap_or(rest);
    Some(rest.trim_start_matches([' ', '，', ',', ':', '：']))
}

fn role_communication(body: &str) -> Option<(String, String)> {
    let fact = super::preferences::communication_preference(body)?;
    let label = match super::preferences::communication_key(&fact)? {
        "communication:language" => "回复语言",
        "communication:detail" => "回复详略",
        "communication:address" => "称呼",
        _ => return None,
    };
    let value = fact
        .strip_prefix("用户偏好")
        .or_else(|| fact.strip_prefix("用户希望被称为"))?;
    Some((label.into(), value.into()))
}

fn role_subject(text: &str) -> String {
    if text.starts_with(|c: char| c.is_ascii_alphabetic()) {
        format!("my {text}")
    } else {
        format!("我的{text}")
    }
}

/// A single, declarative default is already parsed by the host on commit.
/// Don't send the reader to find and delete a previous value. This signal
/// cannot cause a write and must not swallow a separate instruction.
pub fn standalone_default_scope(text: &str) -> Option<&'static str> {
    static TASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)[，,、。;；!?！？\n\r]|\.\s|请|帮我|麻烦|现在|立刻|马上|顺便|然后|同时|并且|接着|执行|打开|安装|修改|替换|启动|切换|删除|继续|处理|检查|试试|运行|\b(?:then|please|and|also|now|start|open|install|execute|update|change|run|check|remove|delete|switch)\b").unwrap()
    });
    let r = rule(text)?;
    (r.kind == Kind::Default && !TASK.is_match(&r.value)).then_some(r.scope)
}

/// Suppress the model's generic save/delete prompt only for one clearly
/// scoped process description or one precise amendment. A request to act
/// now must still reach the regular agent, even if it mentions a procedure.
pub fn standalone_workflow_scope(text: &str) -> Option<&'static str> {
    if let Some(edit) = amend::parse(text) {
        return Some(edit.scope);
    }
    let r = rule(text)?;
    if r.kind != Kind::Workflow || mixed_workflow_request(&r.value) {
        return None;
    }
    amend::steps(&r.value).map(|_| r.scope)
}

/// Reject task tails in both the turn classifier and the amend parser.
/// Leading "please" before a standalone amendment is handled by its grammar.
fn mixed_workflow_request(value: &str) -> bool {
    static TASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        [。；;!！?？\r\n]|\.\s|(?:(?:^|[,，、]|再|然后|最后)请|麻烦|顺便|另外|帮我|现在|马上|立刻|立即|这次|本次|同时|并且|并执行|并运行|并把|然后你|也帮|帮忙)|
        \b(?:please|also|now|today|immediately|asap|you|could\s+we|can\s+we)\b").unwrap()
    });
    TASK.is_match(value)
}

pub(crate) fn rule(text: &str) -> Option<Rule<'_>> {
    let quote = text.trim();
    if quote.len() > 480 || quote.contains(['\n', '\r']) {
        return None;
    }
    let body = quote.trim_end_matches(['。', '.', '！', '!', '；', ';']);
    if let Some(parts) = PROGRESS.captures(body) {
        selected_statement(quote, quote, "project")?;
        let value = clean_memory_value(parts.get(1).or_else(|| parts.get(2))?.as_str());
        if value.is_empty() {
            return None;
        }
        return Some(Rule {
            scope: "project",
            subject: "进度".into(),
            value,
            kind: Kind::Checkpoint,
            quote,
        });
    }
    let role = role_body(body);
    if let Some((subject, value)) = role.and_then(role_communication) {
        selected_statement(quote, quote, "agent")?;
        return Some(Rule {
            scope: "agent",
            subject,
            value,
            kind: Kind::Default,
            quote,
        });
    }
    let normalized = role.map(role_subject);
    let grammar = normalized.as_deref().unwrap_or(body);
    let (mut scope, subject, value, workflow) =
        if let Some((scope, subject, steps)) = recurring(role.unwrap_or(body)) {
            (scope, subject, clean_memory_value(steps), true)
        } else if let Some((scope, subject, value)) = tool_default(grammar) {
            (scope, subject, value, false)
        } else {
            let parts = ZH.captures(grammar).or_else(|| EN.captures(grammar))?;
            let workflow = parts.get(4).is_some();
            if !workflow && parts.get(2).is_none() {
                return None;
            }
            let scope = if matches!(&parts[1], "我的") || parts[1].eq_ignore_ascii_case("my") {
                "user"
            } else {
                "project"
            };
            (
                scope,
                clean_memory_value(&parts[3]),
                clean_memory_value(&parts[5]),
                workflow,
            )
        };
    if role.is_some() {
        scope = "agent"
    }
    selected_statement(quote, quote, scope)?;
    static UNCLEAR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)本周|本月|这次|临时|暂用|可以吗|不再|取消|除非|之后再说|按之前|按上次|照旧|待定|暂定|先不|或者|…|取决于|不确定|的话|(?:有|没|若|如|当).{0,20}(?:就|则)|\b(?:unless|temporary|until|or|maybe|instead of|previous|above|below|later|provided|except|sometimes)\b").unwrap()
    });
    static NEGATED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)^(?:不再|不是|不用|不要|不能|并非|可能|未定|待定|(?:not|never|no\s+longer|neither|possibly|sometimes|undecided)\b)").unwrap()
    });
    if subject.is_empty()
        || value.is_empty()
        || UNCLEAR.is_match(body)
        || subject.ends_with(['不', '没'])
        || NEGATED.is_match(&value)
        || (!workflow && value.contains(['，', ',', '、']))
        || (!workflow && value.chars().count() > 60)
    {
        return None;
    }
    if workflow {
        static NEXT: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)[，,、→]|然后|再|接着|最后|\bthen\b").unwrap());
        if NEXT.split(&value).filter(|s| !s.trim().is_empty()).count() < 2 {
            return None;
        }
    }
    // Common alternate spellings name one activity. Preserve every other
    // subject (including product-specific workflows) without fuzzy merging.
    let subject = canonical(subject);
    Some(Rule {
        scope,
        subject,
        kind: if workflow {
            Kind::Workflow
        } else {
            Kind::Default
        },
        value,
        quote,
    })
}

fn canonical(subject: String) -> String {
    match subject.to_ascii_lowercase().as_str() {
        "发版" | "release" => "发布".into(),
        "测试" | "test" | "testing" => "测试".into(),
        "build" => "构建".into(),
        "feature development" => crate::workflow::IMPLEMENT.into(),
        "performance optimization" | "performance optimisation" => crate::workflow::OPTIMIZE.into(),
        "review" | "code review" | "代码审查" | "审查代码" => "代码评审".into(),
        "weekly report" => "周报".into(),
        "daily report" => "日报".into(),
        "handover" => "交付".into(),
        "editor" | "code editor" | "代码编辑器" => "编辑器".into(),
        "terminal" => "终端".into(),
        "browser" => "浏览器".into(),
        "programming language" => "编程语言".into(),
        "operating system" => "操作系统".into(),
        "包管理工具" | "package manager" => "包管理器".into(),
        "runtime" => "运行时".into(),
        "reply language" | "response language" | "回答语言" => "回复语言".into(),
        "verbosity" | "回复长度" => "回复详略".into(),
        "output format" | "答复格式" | "回答格式" | "回复格式" => "输出格式".into(),
        _ => subject,
    }
}

/// Preserve quotes verbatim but avoid creating revisions for presentation
/// differences between repeated statements of the same sequence.
pub(crate) fn same_sequence(a: &Entry, b: &Entry) -> bool {
    if a.memory_type != "step" || b.memory_type != "step" {
        return false;
    }
    let (Some(a), Some(b)) = (supported_rule(a), supported_rule(b)) else {
        return false;
    };
    if a.key() != b.key() || a.kind != Kind::Workflow || b.kind != Kind::Workflow {
        return false;
    }
    static PAUSE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[,，]\s*(再|然后|最后|接着)").unwrap());
    PAUSE.replace_all(&a.value, "$1") == PAUSE.replace_all(&b.value, "$1")
}

fn key(scope: &str, subject: &str, workflow: bool) -> String {
    if !workflow && scope == "agent" {
        match subject {
            "称呼" => return "communication:address".into(),
            "回复语言" => return "communication:language".into(),
            "回复详略" => return "communication:detail".into(),
            _ => {}
        }
    }
    if !workflow && scope == "project" && subject == "包管理器" {
        return "project:package-manager".into();
    }
    let kind = if workflow { "procedure" } else { "default" };
    format!("{kind}:{}", subject.to_ascii_lowercase())
}

/// Do not split up a quote, a conditional, or a dependent paragraph.
/// A list is eligible only when *every* line is independently supported.
pub(crate) fn declarations(text: &str) -> Vec<Rule<'_>> {
    if let Some(r) = rule(text) {
        return vec![r];
    }
    if text.len() > 4096 {
        return vec![];
    }
    let mut rules = vec![];
    for sentence in text
        .split_inclusive(['。', '！', '；', '\n', '\r'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let Some(r) = rule(sentence) else {
            return vec![];
        };
        if rules.len() >= 8 || selected_statement(text, sentence, r.scope).is_none() {
            return vec![];
        }
        rules.push(r);
    }
    rules
}

/// Require an explicit scope, a single named subject and a durable intent.
/// "Cancel this release" alone is an action, never an instruction to forget.
pub(crate) fn revocation(text: &str) -> Option<(&'static str, String)> {
    static CLEAR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)^
        (?:(?:请你?|帮我)?(?:忘掉|忘记|清除|清空)(?:本项目|这个项目|本仓库|这个仓库|此项目|当前项目)
        (?:的)?(?:当前|最新)?(?:进度|进展|续接点)(?:记录|记忆)?|
        (?:please\s+)?forget\s+(?:our|this|the)\s+(?:project|repo|repository)(?:'s)?\s+
        (?:current\s+)?(?:progress|checkpoint|status))[。！!.]*$",
        )
        .unwrap()
    });
    if CLEAR.is_match(text.trim()) {
        return Some(("project", CHECKPOINT.into()));
    }
    static REVOKE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?x)^
        (?:请你?|帮我)?(?:忘掉|忘记|撤销|取消|以后不再沿用|今后不再使用)
        (我的|本项目|这个项目|本仓库|这个仓库|此项目|当前项目)(?:的)?(默认|首选|主力)?
        ([\p{Han}a-zA-Z0-9_+.-]{1,24}?)(工作流程|工作流|步骤|流程)?
        (?:这条记忆|的记忆|记忆)?[。！!]*$",
        )
        .unwrap()
    });
    static FORGET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:please\s+)?forget\s+(my|(?:our|this|the)\s+(?:project|repo|repository)(?:'s)?)\s+
        ((?:default|primary|preferred)\s+)?([a-z][a-z0-9+._\x20-]{0,32}?)(?:\s+(workflow|procedure|process))?[.!]?$").unwrap()
    });
    let t = text.trim();
    static CLEAR_ROLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:请你?|帮我)?(?:忘掉|忘记|清除|撤销|取消)|(?:please )?forget )")
            .unwrap()
    });
    let role = CLEAR_ROLE.find(t).and_then(|m| role_body(&t[m.end()..]));
    let normalized = role.map(|s| {
        let name = role_subject(s);
        if name.starts_with("my ") {
            format!("forget {name}")
        } else {
            format!("忘记{name}")
        }
    });
    let t = normalized.as_deref().unwrap_or(t);
    let parts = REVOKE.captures(t).or_else(|| FORGET.captures(t))?;
    let workflow = parts.get(4).is_some();
    let subject = canonical(clean_memory_value(&parts[3]));
    if !workflow
        && parts.get(2).is_none()
        && !(role.is_some()
            && matches!(
                subject.as_str(),
                "称呼" | "回复语言" | "回复详略" | "输出格式"
            ))
    {
        return None;
    }
    let scope = if role.is_some() {
        "agent"
    } else if &parts[1] == "我的" || parts[1].eq_ignore_ascii_case("my") {
        "user"
    } else {
        "project"
    };
    Some((scope, key(scope, &subject, workflow)))
}

pub(crate) fn supported_rule(e: &Entry) -> Option<Rule<'_>> {
    if let Some(change) = amend::from_entry(e) {
        return change.supported(e);
    }
    let r = rule(e.source_text.as_deref()?)?;
    if e.scope_type != r.scope
        || (e.summary != r.summary() && e.summary != clean_memory_value(r.quote))
    {
        return None;
    }
    Some(r)
}

pub(crate) fn slot(entry: &Entry) -> Option<String> {
    if !matches!(entry.scope_type.as_str(), "user" | "project" | "agent") {
        return None;
    }
    if let Some(change) = amend::from_entry(entry) {
        return Some(change.key());
    }
    supported_rule(entry)
        .or_else(|| rule(&entry.summary))
        .filter(|r| r.scope == entry.scope_type)
        .map(|r| r.key())
}

pub(crate) enum Change<'a> {
    Set(Rule<'a>),
    Amend(amend::Amendment<'a>),
    Project(&'a str),
    Revoke(&'static str, String),
}

/// A user can correct the same subject more than once during a single
/// run. Resolve these before issuing a single delete or upsert per slot.
pub(crate) fn changes(messages: &[String]) -> Vec<Change<'_>> {
    let mut seen = std::collections::HashSet::new();
    let mut actions = Vec::new();
    for message in messages.iter().rev() {
        if let Some(edit) = amend::parse(message) {
            // Do not guess which earlier draft an amendment refers to
            // when the same run contains multiple instructions.
            if messages.len() == 1 {
                actions.push(Change::Amend(edit));
            }
            continue;
        }
        if let Some((scope, key)) = revocation(message) {
            if seen.insert((scope, key.clone())) {
                actions.push(Change::Revoke(scope, key));
            }
            continue;
        }
        if let Some(evidence) = super::project_convention(message) {
            if super::project_preference_key(evidence).is_none_or(|k| seen.insert(("project", k))) {
                actions.push(Change::Project(evidence));
            }
            continue;
        }
        for r in declarations(message).into_iter().rev() {
            if seen.insert((r.scope, r.key())) {
                actions.push(Change::Set(r));
            }
        }
    }
    actions.reverse();
    actions
}

#[cfg(test)]
mod report_tests {
    use super::*;

    #[test]
    fn workflow_edit_is_not_permission_to_perform_the_process() {
        for (text, scope) in [
            (
                "本项目的发布流程是先检查单测，再构建，最后验收。",
                "project",
            ),
            ("请把这个项目发布流程里的验收换成复核。", "project"),
            ("我的交付流程去掉验收。", "user"),
            ("本角色的发布流程在构建前插入复核。", "agent"),
            ("In my weekly report workflow, remove present.", "user"),
            (
                "This project release workflow: replace build with verify.",
                "project",
            ),
        ] {
            assert_eq!(standalone_workflow_scope(text), Some(scope), "{text}");
        }
        for text in [
            "我的默认编辑器是 Zed。",
            "本项目发布流程怎么走？",
            "忘记我的交付流程。",
            "本项目发布流程是先检查，再打包。请看一下日志。",
            "本项目发布流程是先检查，再打包，请现在发版。",
            "本项目发布流程在构建后加一步验收并执行。",
            "把本项目发布流程里的验收换成复核。另请帮忙发一版。",
            "本项目发布流程去掉验收，临时不用。",
            "In my weekly report workflow, remove present and run it now.",
            "This project release workflow: replace build with verify. Please deploy.",
        ] {
            assert_eq!(standalone_workflow_scope(text), None, "{text}");
        }
    }

    #[test]
    fn standalone_defaults_do_not_classify_tasks_or_retractions_as_updates() {
        for (text, scope) in [
            ("更正一下，我的默认编辑器是 Helix。", "user"),
            ("My preferred browser is Firefox.", "user"),
            ("本项目默认包管理器是 pnpm。", "project"),
            ("仅此助手的默认终端是 Alacritty。", "agent"),
        ] {
            assert_eq!(standalone_default_scope(text), Some(scope), "{text}");
        }
        for text in [
            "更正一下，我的默认编辑器是 Helix。请把项目配置改掉。",
            "我的默认编辑器是 Vim，请打开配置。",
            "我的默认编辑器是 Vim 帮我安装插件",
            "My default editor is Vim and please install it.",
            "我的默认终端是什么？",
            "忘记我的默认终端。",
            "我的默认终端是 X，这次不要记。",
            "本项目的发布流程是先检查，再测试。",
        ] {
            assert_eq!(standalone_default_scope(text), None, "{text}");
        }
    }

    #[test]
    fn separate_project_reports_from_current_requests() {
        assert!(rule("本项目当前进度是已经迁完登录页，下一步验证支付模块。").is_none());
        for text in [
            "本项目当前进度是已经迁完登录页，下一步验证支付模块。",
            "请记住本仓库的进度：测试已经通过，后续补文档。",
            "本项目当前进度是已经完成仪表盘模块，下一步验证制图模块。",
            "This project status is migration completed, next check the docs.",
        ] {
            assert!(progress_report_only(text), "{text}");
        }
        for text in [
            "本项目当前进度是已经迁完登录页，现在验证支付模块。",
            "本项目当前进度是已完成迁移，请继续验证。",
            "本项目当前进度是已经迁完登录页，下一步请验证支付模块。",
            "本项目当前进度是已完成迁移，修复另一个问题。",
            "本项目进度是什么？",
            "这个项目的进度是已完成开发。请开始部署。",
            "This project status is migration completed, please test now.",
            "My last task is done.",
        ] {
            assert!(!progress_report_only(text), "{text}");
        }
    }
}
