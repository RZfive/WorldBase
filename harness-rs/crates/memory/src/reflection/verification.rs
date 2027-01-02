//! Repeated requests for missing verification facts. Only infer what a
//! future answer should disclose, never that a test ran or can be run.
use super::Advice;
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn evidence(advice: Advice) -> bool {
    matches!(
        advice,
        Advice::Checks | Advice::BeforeAfter | Advice::RealUse
    )
}

pub(super) fn question(text: &str) -> Option<(Advice, bool)> {
    // An imperative to run a command is not a question about a prior
    // answer. Require either a reporting object or a past-tense question.
    static QUERY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
            (?:那|还有|请问|所以)?(?:
              (?P<field>
                  (?:用|拿|在)?(?:真实|实际)(?:的)?(?:工程|项目|数据|场景|环境|用户数据)(?:里|上|中)?(?:来|做过|做了)?(?:测|测试|验证|跑|复测)(?:过|了|过了)?(?:吗|没有|么)|
                  (?:真实|实际)(?:工程|项目|数据|场景)(?:的)?(?:实测|验证|测试)?结果(?:呢|如何|怎么样)|
                  (?:did\s+you|have\s+you)\s+(?:test(?:ed)?|verif(?:y|ied)|tr(?:y|ied))\s+(?:(?:it|this)\s+)?(?:on|with|in|against)\s+(?:a\s+)?real(?:[-\s]world)?\s+(?:project|repo|data|dataset|workload|environment)
              )|(?P<delta>
                  (?:实测|改动|优化|修改|修复)?前后(?:的)?(?:数据|指标|数字|差异|变化|差值|对比)(?:呢|如何|是多少|有多少|怎么样|是什么)|
                  (?:效果)?(?:提升|改善|快|减少|降低)了多少|
                  (?:what\s+were\s+the\s+)?before\s+(?:and|vs\.?)\s+after\s+(?:numbers|metrics|results)|how\s+much\s+(?:faster|slower)\s+(?:is|was)\s+it
              )|(?P<checks>
                  (?:你)?(?:实际|真的)?(?:跑过|做过|跑了|执行过|做了|跑|做)?(?:回归)?(?:测试|验证|复测)(?:了没|过没|过了吗|了吗|了么|过吗|过么|没有|了没有|通过了吗)|
                  (?:实际|这轮)?(?:回归|测试|验证|复测)(?:的)?(?:结果|通过数|失败数)(?:呢|如何|怎么样|是什么)|
                  (?:did\s+you|have\s+you)\s+(?:run\s+(?:the\s+)?tests|test(?:ed)?\s+(?:it|this))|(?:what\s+were\s+the\s+)?test\s+results
              )
            )[?？。.!！]*$"
        ).unwrap()
    });
    static REJECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^(?:请)?(?:不要|别|不用|不必|不需要)(?:再)?(?:给我|列出|附上|写|补充|报告|提供|提|列|带上)
            (?:(?P<field>(?:实际|真实)(?:数据|工程|项目|场景)(?:的)?(?:测试|验证)?(?:结果)?)|
                (?P<delta>前后(?:数据|指标|对比|数字))|(?P<checks>(?:测试|验证)结果))(?:了)?[。.！!]*$"
        ).unwrap()
    });
    let (m, reject) = if let Some(m) = REJECT.captures(text) {
        (m, true)
    } else {
        (QUERY.captures(text)?, false)
    };
    let need = if m.name("field").is_some() {
        Advice::RealUse
    } else if m.name("delta").is_some() {
        Advice::BeforeAfter
    } else {
        Advice::Checks
    };
    Some((need, reject))
}

pub(super) fn mentions(text: &str, advice: Advice) -> bool {
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)(?:实际|真实|线上|生产)(?:的)?(?:工程|项目|数据|场景|环境|用户|流量)|实机|真机|实地验证|\breal(?:[- ]world)? (?:data\w*|workloads?|projects?|repos?|users?)\b|\bproduction (?:data|traffic|environment)\b"
    ).unwrap()
    });
    static CHECKS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)测试|单测|复测|验证|回归|跑过|通过了|已通过|未运行|未执行|\b(?:tests?|tested|verified|checks?|passed|pytest)\b"
    ).unwrap()
    });
    static DELTA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)前后(?:的)?(?:数据|指标|数字|差异|对比|变化)|基线|(?:从|由)\s*\d.{0,16}(?:到|至)\s*\d|(?:提升|降低|减少|增加|缩短|优化)了?\s*\d|\d\s*(?:→|->|=>)\s*\d|\b(?:baseline|before.{0,12}after|from\s+\d.{0,12}\bto\s+\d)\b"
    ).unwrap()
    });
    match advice {
        Advice::RealUse => FIELD.is_match(text),
        Advice::BeforeAfter => DELTA.is_match(text),
        Advice::Checks => CHECKS.is_match(text),
        _ => false,
    }
}
