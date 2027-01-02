//! An aggregate question need not repeat the noun used in each fact.
//! A user's environment can include their editor and runtime. A comparison
//! can need a second statement in which only the user's own age appears.
//! These selectors are for reading evidence only. They never infer or save
//! demographic facts and do not expand personal lookups to other identities.
use super::IdentityQuery;
use regex::Regex;
use std::sync::LazyLock;
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Facet {
    Environment,
    Procedures,
    Age,
    Siblings,
    Parents,
}

static AGE_QUERY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)
    \b(?:how\s+old\s+(?:was|am|will|would)\s+i|my\s+(?:age|year\s+of\s+birth|birth\s+year)|(?:when|what\s+year)\s+was\s+i\s+born|
        (?:older|younger)\s+(?:than\s+me|am\s+i|was\s+i|(?:is|was|are|were)\s+[^.?!\n]{1,48}\s+than\s+(?:me|i))|
        how\s+many\s+years\s+(?:will|would)\s+i\s+be\b(?:\s+when|\s+in\s+[12][0-9]{3})|
        (?:my\s+)?age\s+(?:gap|difference)\b.{0,40}\b(?:me|i))\b
    |(?:我|本人)(?:那时|当时|今年|现在|那年|的)?(?:年龄|几岁|多大了)
    |我(?:是)?哪(?:一)?年(?:生的|出生)|我的出生年|比我(?:年长|年幼|大|小)(?:多少|几)岁|我比.{1,20}(?:大|小)(?:多少|几)岁").unwrap()
});
static AGE_STATEMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)
    \b(?:(?:i(?:'m|’m|\s+am|\s+was)|i\s+(?:just\s+)?turned|my\s+age\s+is)\s+(?:now\s+)?
        [0-9]{1,3}(?:[,.!?]|$|[-\s]years?[-\s]old\b|\s+(?:today|yesterday|this\s+year|last\s+(?:year|month|week))\b)
        |(?:as\s+a[n]?|i(?:'m|’m|\s+am)\s+a[n]?)\s+\d{1,3}[-\s]years?[-\s]old\b
        |(?:i\s+was\s+born\s+(?:in|on)|my\s+(?:birth\s+year|year\s+of\s+birth)\s+(?:is|was))
            \s+(?:[a-z]+\s+)?(?:\d{1,2}(?:st|nd|rd|th)?,?\s+)?[12][0-9]{3}\b
        |my\s+[0-9]{1,3}(?:st|nd|rd|th)\s+birthday\b)
    |我(?:今年|的年龄是|现在|已经|刚满|刚过|满)?[0-9一二三四五六七八九十百零]{1,5}岁
    |我(?:是)?[12][0-9]{3}年.{0,8}出生|我(?:出生于|的出生年是)[12][0-9]{3}年").unwrap()
});
static SIBLINGS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)
    \b(?:my|our|i\s+have|i\s+had|family\s+(?:with|of)|grew\s+up\s+with)
       (?:\s+(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|\d+|older|younger|big|little|only|twin)){0,3}\s+(?:brothers?|sisters?|siblings?)\b
    |(?:我|家里)(?:有|的|还有|家有)?(?:[一二三四五六七八九十两0-9]+个)?(?:哥哥|姐姐|弟弟|妹妹|兄弟|姐妹)").unwrap()
});

impl Facet {
    pub(super) fn parse(query: &str) -> Option<Self> {
        let text = query.to_ascii_lowercase();
        let has = |words: &[&str]| words.iter().any(|s| text.contains(s));
        if has(&[
            "开发环境",
            "开发工具链",
            "常用工具",
            "常用软件",
            "我的工具链",
            "我的开发栈",
            "my development environment",
            "my dev setup",
            "my development setup",
            "our toolchain",
            "my usual tools",
            "my toolchain",
            "my tech stack",
        ]) {
            Some(Self::Environment)
        } else if has(&[
            "我的工作流",
            "我的工作方式",
            "有哪些工作流",
            "项目的工作流",
            "常用流程",
            "my workflows",
            "project workflows",
            "my usual workflow",
        ]) {
            Some(Self::Procedures)
        } else if AGE_QUERY.is_match(query) {
            Some(Self::Age)
        } else if has(&[
            "兄弟姐妹",
            "兄弟姊妹",
            "手足",
            "my siblings",
            "siblings do i",
            "siblings i have",
        ]) {
            Some(Self::Siblings)
        } else if has(&["我的父母", "我爸妈", "我的双亲", "my parents"]) {
            Some(Self::Parents)
        } else {
            None
        }
    }

    pub(super) fn matches(self, summary: &str) -> bool {
        match self {
            Self::Age => AGE_STATEMENT.is_match(summary),
            Self::Siblings => SIBLINGS.is_match(summary),
            Self::Parents => {
                let lower = summary.to_ascii_lowercase();
                [
                    "我爸",
                    "我妈",
                    "我的爸爸",
                    "我的妈妈",
                    "我的父亲",
                    "我的母亲",
                    "my father",
                    "my mother",
                    "my dad",
                    "my mom",
                    "my mum",
                ]
                .iter()
                .any(|term| lower.contains(term))
            }
            Self::Environment => {
                let lower = summary.to_ascii_lowercase();
                [
                    "运行时",
                    "包管理器",
                    "编辑器",
                    "终端",
                    "浏览器",
                    "编程语言",
                    "操作系统",
                    "programming language",
                    "operating system",
                    "editor",
                    "package manager",
                    "runtime",
                    "terminal",
                    "browser",
                ]
                .iter()
                .any(|word| lower.contains(word))
                    || crate::ingest::project_preference_key(summary).is_some()
            }
            Self::Procedures => false, // requires structured evidence, checked below
        }
    }

    pub(super) fn accepts(self, e: &Entry) -> bool {
        let allowed = match self {
            Self::Environment => {
                matches!(e.scope_type.as_str(), "project" | "user")
                    && matches!(e.memory_type.as_str(), "user_trait" | "knowledge")
            }
            Self::Procedures => {
                return crate::workflow::is_procedure_evidence(e)
                    && !IdentityQuery::contains_identifier(e)
            }
            _ => {
                e.scope_type == "user"
                    && matches!(e.memory_type.as_str(), "user_trait" | "knowledge")
            }
        };
        allowed && self.matches(&e.summary) && !IdentityQuery::contains_identifier(e)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_questions_require_direct_statements() {
        for q in [
            "小时候我们搬家时我几岁？",
            "我比她大几岁",
            "How old am I?",
            "when I joined, how old was I?",
            "How much younger is my aunt than me?",
            "What year was I born?",
            "我是哪一年出生的？",
        ] {
            assert_eq!(Facet::parse(q), Some(Facet::Age));
        }
        for q in [
            "How old was my project?",
            "How much older is the building than my office?",
            "How many years will I be working?",
            "我的项目几岁了",
            "今天生日聚会在哪",
        ] {
            assert_ne!(Facet::parse(q), Some(Facet::Age));
        }
        for unrelated in [
            "I'm 26 weeks into this project",
            "This is a 34-year-old agreement",
            "我女儿三岁了",
            "She is 30 years old.",
        ] {
            assert!(!Facet::Age.matches(unrelated));
        }
        for record in [
            "我已经二十七岁了",
            "I turned 45 yesterday.",
            "My birth year is 1987.",
            "I was born on May 12, 1987.",
            "我出生于1987年。",
            "Earlier I was born in 1980.",
            "I'm 29, what do you think?",
        ] {
            assert!(Facet::Age.matches(record), "{record}");
        }
        assert!(Facet::Siblings.matches("我家有两个妹妹。"));
        assert!(Facet::Siblings.matches("I have an older brother."));
        assert!(!Facet::Siblings.matches("My colleague saw her brother near work."));
    }
}
