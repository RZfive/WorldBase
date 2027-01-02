//! Conditional presentation for named audiences. Never learn an audience's
//! identity, copy a person's name, or assign stereotyped preferences. The
//! labels only separate otherwise contradictory user feedback.
use regex::Regex;
use std::sync::LazyLock;

struct Group {
    name: &'static str,
    terms: Regex,
}
static GROUPS: LazyLock<Vec<Group>> = LazyLock::new(|| {
    [
    ("管理层",r"管理层|高管|主管|老板|领导|决策者|决策层|高层|董事会|executives?|management|senior leadership|the board|managers?|decision.makers?"),
    ("技术团队",r"工程师|开发者|程序员|开发团队|研发团队|技术团队|工程团队|技术组|开发组|研发组|工程组|技术同事|开发同事|研发同事|工程同事|developers?|engineers?|engineering|technical (?:team|audience|reviewers?)"),
    ("产品团队",r"产品同事|产品组|产品经理|产品团队|产品负责人|product (?:team|managers?|owners?)"),
    ("初学者",r"初学者|入门者|新手|零基础(?:的)?同学|新人|新同事|新员工|新加入的同事|beginners?|new hires?|newcomers?|novices?"),
    ("客户",r"外部客户|客户|甲方|顾客|客户代表|clients?|customers?"),
].into_iter().map(|(name,words)|Group{name,terms:Regex::new(&format!(r"(?i)(?:{words})(?:\b|(?-u:\b)|[\p{{Han}}，。、；：！\s]|$)")).unwrap()}).collect()
});
static ADDRESSED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?:面向|交给|发给|转给|提供给|送给|给|向|供|通知|汇报给|告诉|同步给|让|读者是|受众是|写给|针对)(?:我们|咱们|我们的|本项目|项目|团队的|公司的|我的|各位|几位|部门|内部|新入职的)?\s*$|\b(?:for|present to|to|aimed at|addressed to|audience is) (?:an? |the |my |our |your )?(?:senior |new )?$").unwrap()
});
static SECOND: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:和|与|或|及|以及|、|同时|还有|,|，|\band\b|\bor\b|\bplus\b)\s*(?:the |our )?$",
    )
    .unwrap()
});

/// An empty label means unqualified. Ambiguity prevents an observation
/// from falling back into an unqualified bucket.
fn identify(text: &str) -> Result<&'static str, ()> {
    let mut candidates = Vec::new();
    for Group { name, terms } in GROUPS.iter() {
        for m in terms.find_iter(text) {
            let prefix = &text[..m.start()];
            let first = ADDRESSED.is_match(prefix);
            if first || SECOND.is_match(prefix) {
                candidates.push((m.start(), *name, first));
            }
        }
    }
    candidates.sort_unstable();
    let mut label = "";
    for (_, candidate, first) in candidates {
        if !label.is_empty() && candidate != label {
            return Err(());
        }
        if first {
            label = candidate;
        }
    }
    Ok(label)
}

pub(super) fn for_request(text: &str, previous: Option<&str>) -> Result<&'static str, ()> {
    let now = identify(text)?;
    let prior = previous.map(identify).transpose()?.unwrap_or_default();
    match (now, prior) {
        ("", _) => Ok(prior),
        (_, "") => Ok(now),
        _ if now == prior => Ok(now),
        _ => Err(()),
    }
}
