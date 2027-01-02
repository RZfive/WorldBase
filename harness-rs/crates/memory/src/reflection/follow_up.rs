//! Many needs surface as "what about the risks?" after the first answer.
//! The request for more information is evidence, the assistant's answer
//! can only disqualify it. There is no free-text lesson or saved response.
use super::{intent, verification, Advice};
use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Copy)]
pub(super) struct Request {
    subject: Advice,
    objection: bool,
}

/// Recognize a whole, short follow-up. An object, a pasted conversation,
/// a conditional, or a second action in the sentence is a different request.
pub(super) fn parse(text: &str) -> Option<Request> {
    if text.len() > 200 || text.lines().count() != 1 {
        return None;
    }
    static QUESTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)^(?:
        (?:那|还有|所以|那你|请|请问|再|还想问|刚才那个)?
        (?:能不能|能否|能|可以|有没有|有|会有|具体|主要|怎么|如何|给我|说说|给|举|举个|来个|给个|能举个|可以举个|能不能举个|能给个|给我一个|补充一下|告诉我|说一下)?
        (?:具体的?|实际的?|简单的?|主要的?|最大的?|一个|什么|哪些)?(?:具体的?|主要的?)?
        |(?:(?:and|please)\s+)?(?:could\s+you\s+|can\s+you\s+)?(?:give\s+me\s+|share\s+|show\s+me\s+|provide\s+|what\s+about\s+|what\s+are\s+|what's\s+|any\s+)?(?:a\s+|an\s+|the\s+)?(?:main\s+|practical\s+|concrete\s+|simple\s+|possible\s+)?
        )?(?:
        (?P<example>例子|实例|示例|案例|举个例子|举例说明|examples?)|
        (?P<sources>来源|出处|依据|参考资料|数据来源|资料来源|sources?|references?|citations?)|
        (?P<risk>风险|风险点|隐患|问题要注意|局限性?|注意事项|risks?|pitfalls?|caveats?|limitations?)|
        (?P<next>下一步|后续安排|接下来|后面|next\s+steps?|what\s+(?:comes\s+)?next|what\s+should\s+we\s+do\s+next)|
        (?P<rollback>回滚|退回原版|恢复原状|回退方案|还原|rollback(?:\s+plan)?|how\s+(?:can|do)\s+we\s+(?:roll\s+back|undo)\s+(?:it|this))
        )(?:是什么|在哪里|在哪|从哪来的|有哪些|怎么做|该做什么|要做什么|做什么|怎么办|怎么安排|怎么处理|是啥|呢|吗|嘛|一下|可以吗|再说一下|\s+please)?[?？。.!！]*$"
    ).unwrap()
    });
    static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)^(?:请)?(?:不要|不用|别|不必|不需要)(?:再)?(?:给我|加|补充|补|写|列出|多说|讲|列|写上|提|给|提醒|说|举)?(?:这些|额外的?)?(例子|示例|案例|风险|风险点|局限|注意事项|下一步|出处|来源|参考资料|回滚|回退方案)(?:了)?[。.!！]*$|^(?:please )?(?:stop (?:adding|including)|no more|skip) (?:the )?(examples?|sources?|risks?|next steps?|rollback plan)[.!]*$"
    ).unwrap()
    });
    let text = text.trim();
    if let Some((subject, objection)) = verification::question(text) {
        return Some(Request { subject, objection });
    }
    let neg = NEGATIVE.captures(text);
    let subject = neg
        .as_ref()
        .and_then(|m| m.get(1).or_else(|| m.get(2)))
        .map_or(text, |m| m.as_str());
    let found = QUESTION.captures(subject)?;
    // A command such as "rollback" or "next" asks to act. Never convert
    // that into a preference for how future answers should be written.
    if neg.is_none() {
        let bare = subject
            .trim_end_matches(['。', '.', '!', '！'])
            .to_ascii_lowercase();
        if matches!(
            bare.as_str(),
            "回滚"
                | "还原"
                | "退回原版"
                | "恢复原状"
                | "下一步"
                | "接下来"
                | "后面"
                | "next"
                | "rollback"
        ) {
            return None;
        }
    }
    let kind = if found.name("example").is_some() {
        Advice::Example
    } else if found.name("sources").is_some() {
        Advice::Sources
    } else if found.name("risk").is_some() {
        Advice::Risk
    } else if found.name("next").is_some() {
        Advice::NextAction
    } else {
        Advice::Rollback
    };
    Some(Request {
        subject: kind,
        objection: neg.is_some(),
    })
}

impl Request {
    pub(super) fn is_verification(self) -> bool {
        verification::evidence(self.subject)
    }

    pub(super) fn observation(self, task: &str, prior: &str, reply: &str) -> Option<Advice> {
        let fits = match self.subject {
            Advice::Example => matches!(
                task,
                "review" | "plan" | "compare" | "explain" | "research" | "summary"
            ),
            Advice::Sources => matches!(
                task,
                "review" | "compare" | "explain" | "research" | "summary"
            ),
            Advice::Risk | Advice::NextAction => matches!(
                task,
                "review"
                    | "plan"
                    | "compare"
                    | "handoff"
                    | "repair"
                    | "research"
                    | "summary"
                    | "implement"
                    | "refactor"
                    | "optimize"
            ),
            Advice::Rollback => matches!(
                task,
                "plan" | "review" | "handoff" | "repair" | "implement" | "refactor" | "optimize"
            ),
            Advice::Checks | Advice::BeforeAfter | Advice::RealUse => matches!(
                task,
                "implement"
                    | "optimize"
                    | "repair"
                    | "refactor"
                    | "handoff"
                    | "review"
                    | "compare"
                    | "research"
            ),
            _ => false,
        };
        if !fits || reply.trim().is_empty() || worldbase_privacy::has_unresolved_mask(reply) {
            return None;
        }
        if self.objection {
            return mentions(reply, self.subject).then_some(Advice::Hold);
        }
        if intent::explicit_format(prior)
            || mentions(prior, self.subject)
            || mentions(reply, self.subject)
            || reply.contains(['?', '？'])
            || reply.trim().chars().take(10).count() < 10
        {
            return None;
        }
        Some(self.subject)
    }
}

fn mentions(text: &str, kind: Advice) -> bool {
    macro_rules! has {
        ($re:expr) => {{
            static RE: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(concat!("(?i)", $re)).unwrap());
            RE.is_match(text)
        }};
    }
    match kind {
        Advice::Example => {
            has!(r"例子|案例|例[如子]|比如|举例|示例|类比|\b(?:e\.g\.|examples?\b|for instance\b)")
        }
        Advice::Sources => has!(
            r"依据|来源|出处|参考|引用|https?://|\[[0-9]+\]|\b(?:sources?|references?|citations?)\b"
        ),
        Advice::Risk => has!(
            r"风险|局限|弊端|注意事项|副作用|不确定|隐患|不足|缺点|代价|\b(?:risks?|pitfalls?|caveats?|limitations?|downsides?|uncertaint\w+)\b"
        ),
        Advice::NextAction => has!(
            r"下一步|接下来|后续|建议|待办|接着|下一项|\b(?:next|follow.up|to.do|recommend\w+)\b"
        ),
        Advice::Rollback => {
            has!(r"回滚|撤销|回退|恢复原状|还原|退回原版|\b(?:roll\s?back|undo|revert)\b")
        }
        _ => verification::mentions(text, kind),
    }
}

/// A stated choice or a narrow brief takes precedence over the extra detail.
pub(super) fn requested(text: &str, advice: Advice) -> bool {
    static RESTRICTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:不要|不用|禁止|不需要|不必).{0,6}(?:额外|其他|补充|展开|多余)|别加|按原文|忠实原文|\b(?:no extras?|no additions?|nothing else|as[- ]is|stick to the original)\b").unwrap()
    });
    mentions(text, advice)
        || RESTRICTED.is_match(text)
        || intent::signals(text)
            .iter()
            .any(|(axis, _)| *axis == super::Axis::Depth)
}
