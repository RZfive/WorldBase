//! Edits to one exact, named step of a user-stated workflow. Resolve the
//! reference inside the write transaction. Never compose across scopes,
//! guess by similarity, edit a pin, or treat old execution as user intent.
use super::{canonical, key, selected_statement, Entry, Kind, LazyLock, Regex, Rule};

pub(crate) const TAG: &str = "workflow-edit";

#[derive(Clone, Copy)]
enum Operation {
    Replace,
    Before,
    After,
    Remove,
}

pub(crate) struct Amendment<'a> {
    pub scope: &'static str,
    pub subject: String,
    pub quote: &'a str,
    anchor: &'a str,
    operation: Operation,
    new: &'a str,
}

fn step(text: &str) -> bool {
    static STEP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\d][\p{L}\d._\x20+#-]{0,47}$").unwrap());
    static UNCLEAR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)暂时|临时|本周|这次|先不|不再|然后|最后|另外|或者|的话|还要|改成|改为|可以吗|再加|改用|多加|如果|之前的|上次|重复|以及|\b(?:and|or|then|if|maybe|instead|except|unless|until|previous|replace|remove|add|insert|temporary|today)\b"
    ).unwrap()
    });
    STEP.is_match(text) && !UNCLEAR.is_match(text) && text.trim() == text
}

// Parse an unambiguous ordered sequence only. If a list has repeated
// elements or an unknown separator require the full replacement instead.
pub(crate) fn steps(value: &str) -> Option<Vec<&str>> {
    static SEP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)\s*(?:→|->|[、，,]\s*(?:然后|接着|最后|再|then\s+|finally\s+)?|然后|接着|最后|\s+then\s+)\s*").unwrap()
    });
    let parts = if let Some(body) = value.strip_prefix('先') {
        if !SEP.is_match(body) {
            body.split('再').map(str::trim).collect()
        } else {
            SEP.split(body).collect::<Vec<_>>()
        }
    } else {
        SEP.split(
            value
                .strip_prefix("first ")
                .or_else(|| value.strip_prefix("First "))
                .unwrap_or(value),
        )
        .collect()
    };
    ((2..=10).contains(&parts.len())
        && parts
            .iter()
            .enumerate()
            .all(|(i, s)| step(s) && !parts[..i].contains(s)))
    .then_some(parts)
}

pub(crate) fn parse(quote: &str) -> Option<Amendment<'_>> {
    static ZH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?x)^
        (?:请你?|帮我)?(?:把|将)?(我的|本项目|这个项目|这个仓库|本仓库|当前项目|此项目|本角色|这个角色|这个助手|仅此助手)(?:的)?
        ([\p{Han}a-zA-Z0-9_+.-]{1,24}?)(?:工作流程|工作流|流程)(?:里|中)?(?:的)?[，,:：\s]*
        (?:(?:把|将)?(.+?)\s*(?:改成|改为|换成|替换为)\s*(.+)|
           在\s*(.+?)\s*(前|后)(?:面)?\s*(?:新增|加入|插入|增加|加上|加)(?:一步)?\s*(.+)|
           (?:去掉|移除)\s*(.+))$").unwrap()
    });
    static EN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:please\s+)?(?:in\s+)?(my|(?:our|this|the)\s+(?:project|repo|repository)(?:'s)?|this\s+(?:assistant|agent|role)(?:'s)?)\s+
        ([a-z][a-z0-9+._\x20-]{0,32}?)\s+(?:workflow|procedure|process)[,:]\s*
        (?:replace\s+(.+?)\s+with\s+(.+)|(?:insert|add)\s+(.+?)\s+(before|after)\s+(.+)|remove\s+(.+))$").unwrap()
    });
    let quote = quote.trim();
    if quote.len() > 480 || quote.contains(['\r', '\n', ';', '；', '?', '？']) {
        return None;
    }
    let text = quote.trim_end_matches(['。', '!', '！', '.']);
    let (c, zh) = ZH
        .captures(text)
        .map(|c| (c, true))
        .or_else(|| EN.captures(text).map(|c| (c, false)))?;
    let scope = match c[1].to_ascii_lowercase().as_str() {
        "我的" | "my" => "user",
        "本角色" | "这个角色" | "这个助手" | "仅此助手" => "agent",
        s if s.starts_with("this assistant")
            || s.starts_with("this agent")
            || s.starts_with("this role") =>
        {
            "agent"
        }
        _ => "project",
    };
    selected_statement(quote, quote, scope)?;
    let field = |n| c.get(n).map(|s| s.as_str().trim());
    let (operation, anchor, new) = if let Some(anchor) = field(3) {
        (Operation::Replace, anchor, field(4)?)
    } else if let Some(at) = field(6) {
        let op = if at == "前" || at.eq_ignore_ascii_case("before") {
            Operation::Before
        } else {
            Operation::After
        };
        if zh {
            (op, field(5)?, field(7)?)
        } else {
            (op, field(7)?, field(5)?)
        }
    } else {
        (Operation::Remove, field(8)?, "")
    };
    if !step(anchor)
        || (!new.is_empty() && !step(new))
        || new == anchor
        || super::mixed_workflow_request(anchor)
        || super::mixed_workflow_request(new)
    {
        return None;
    }
    Some(Amendment {
        scope,
        subject: canonical(c[2].to_owned()),
        quote,
        operation,
        anchor,
        new,
    })
}

impl<'a> Amendment<'a> {
    pub(crate) fn key(&self) -> String {
        key(self.scope, &self.subject, true)
    }
    pub(crate) fn title(&self) -> String {
        format!("{}流程", self.subject)
    }

    fn result(&self, value: &str) -> Option<Rule<'a>> {
        if value.chars().count() > 200 {
            return None;
        }
        let items = steps(value)?;
        if items.join(" → ") != value {
            return None;
        }
        let position = |name: &str| items.iter().position(|&s| s == name);
        match self.operation {
            Operation::Replace => {
                position(self.new)?;
                if position(self.anchor).is_some() {
                    return None;
                }
            }
            Operation::Remove => {
                if position(self.anchor).is_some() {
                    return None;
                }
            }
            Operation::After => {
                if position(self.anchor)? + 1 != position(self.new)? {
                    return None;
                }
            }
            Operation::Before => {
                if position(self.new)? + 1 != position(self.anchor)? {
                    return None;
                }
            }
        }
        Some(Rule {
            scope: self.scope,
            subject: self.subject.clone(),
            value: value.into(),
            kind: Kind::Workflow,
            quote: self.quote,
        })
    }

    // Compose exactly once from the current row. No old summaries are
    // stored. The source is the latest edit, never a fabricated full quote.
    pub(crate) fn apply(&self, old: &Entry) -> Option<String> {
        if old.pinned
            || old.lifecycle.origin != "automatic"
            || old.memory_type != "step"
            || !old.tags.iter().any(|t| t == "standing-rule")
            || old.scope_type != self.scope
        {
            return None;
        }
        let current = super::supported_rule(old)?;
        if current.kind != Kind::Workflow || current.key() != self.key() {
            return None;
        }
        let mut items = steps(&current.value)?;
        let pos = items.iter().position(|&s| s == self.anchor)?;
        if items.contains(&self.new) {
            return None;
        }
        match self.operation {
            Operation::Replace => items[pos] = self.new,
            Operation::Remove => {
                items.remove(pos);
            }
            Operation::Before => items.insert(pos, self.new),
            Operation::After => items.insert(pos + 1, self.new),
        }
        Some(self.result(&items.join(" → "))?.summary())
    }

    pub(crate) fn supported(&self, entry: &Entry) -> Option<Rule<'a>> {
        if entry.scope_type != self.scope
            || entry.memory_type != "step"
            || entry.title != self.title()
            || entry.lifecycle.revision < 2
        {
            return None;
        }
        self.result(entry.summary.strip_prefix(&format!("{} · ", entry.title))?)
    }
}

pub(crate) fn from_entry(entry: &Entry) -> Option<Amendment<'_>> {
    if entry.memory_type != "step" || !entry.tags.iter().any(|tag| tag == TAG) {
        return None;
    }
    parse(entry.source_text.as_deref()?)
        .filter(|change| change.scope == entry.scope_type && change.title() == entry.title)
}
