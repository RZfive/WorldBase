//! An outcome can have different value in an interactive request and a batch
//! job. The category only scopes the observation. No category implies that
//! a particular option is preferable. Keep the proofs independent per use.
use super::decision::LABEL;
use regex::Regex;
use std::sync::LazyLock;

// Only fixed, non-identifying labels enter a group id or reach the UI.
pub(super) const USES: &[&str] = &[
    "交互请求",
    "批量作业",
    "移动设备",
    "服务端",
    "生产环境",
    "测试环境",
];

static USE_PATTERNS: LazyLock<[Regex; 6]> = LazyLock::new(|| {
    [
    r"(?ix)交互式|交互请求|交互操作|前台请求|实时(?:请求|交互|预览|查询|检索|对话|推送|响应|服务|应用|业务|处理|场景)|在线(?:查询|检索|交互|请求|预览)|即点即用|即时(?:预览|检索|查询|请求|响应)|(?-u:\b)(?:interactive(?:ly)?|user[-\s]facing|foreground\s+requests?|real[-\s]time|live\s+(?:preview|search|queries|requests))(?-u:\b)",
    r"(?ix)批处理|批量(?:作业|任务|计算|处理|导[入出]|汇总|生成|转换|同步|归档)|离线(?:计算|作业|处理|任务|汇总|分析|统计|跑数)|定时(?:任务|作业|跑数|汇总)|夜间(?:任务|作业|批次|跑批)|跑批|(?-u:\b)(?:batch(?:ed)?\s+(?:workloads?|processing|jobs?|imports?|exports?|runs?|requests?)|overnight\s+(?:processing|runs?|jobs?)|scheduled\s+(?:processing|jobs?|tasks?)|offline\s+(?:processing|jobs?|analysis))(?-u:\b)",
    r"(?ix)移动(?:设备|端|应用)|手持设备|手机(?:端|应用|客户端|设备)|安卓(?:端|应用|客户端)|(?-u:\b)(?:mobile\s+(?:app(?:lication)?s?|devices?|clients?)|handhelds?|smartphones?|(?:android|ios)\s+(?:apps?|clients?|devices?))(?-u:\b)",
    r"(?ix)服务器(?:端|上|环境|部署|应用)|服务端|后端(?:服务|节点|部署)|(?-u:\b)(?:server[-\s]side|back[-\s]?end\s+(?:services?|servers?|deployments?))(?-u:\b)",
    r"(?ix)生产(?:环境|部署|实例|集群|站点|节点)|正式环境|线上(?:环境|部署|集群|实例)|(?-u:\b)(?:prod(?:uction)?\s+(?:environments?|deployments?|clusters?|instances?|workloads?)|in\s+production)(?-u:\b)",
    r"(?ix)测试(?:环境|部署|实例|集群|站点|节点)|沙盒(?:环境|部署)|预发布(?:环境|部署|实例|集群)|(?-u:\b)(?:(?:test(?:ing)?|staging|sandbox|pre[-\s]production)\s+(?:environments?|deployments?|clusters?|instances?)|in\s+staging)(?-u:\b)",
].map(|pattern|Regex::new(pattern).unwrap())
});

/// Consider only the user's goal before the alternatives. A scenario in a
/// product name or feature list cannot label the user's task. A negation,
/// multiple scenarios or a missing preamble with scenario words is unsafe.
/// Some("") indicates an ordinary comparison without an identified use.
pub(super) fn identify(text: &str) -> Option<&'static str> {
    static NEGATED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        不是|不像|不为|不拿|不要|不在|不用|不供|不再|不适合|不涉及|并非|不针对|除外|除了|不含|非(?:交互|实时|批量|生产|测试|移动)|而非|无需|假设|假如|
        (?-u:\b)(?:not|no|never|without|except|excluding|neither|non|instead|suppose|hypothetical|imagine|[a-z]+n['’]t)(?-u:\b)
    ").unwrap()
    });
    let first = LABEL.find(text)?;
    let subject = &text[..first.start()];
    let choices = &text[first.start()..];
    let mut matches = USE_PATTERNS
        .iter()
        .enumerate()
        .filter_map(|(i, p)| p.is_match(subject).then_some(i));
    let tag = matches.next();
    if matches.next().is_some()
        || USE_PATTERNS.iter().any(|p| p.is_match(choices))
        || NEGATED.is_match(subject)
    {
        return None;
    }
    Some(tag.map_or("", |i| USES[i]))
}

// A narrowly worded objection suspends an inference. It is not evidence
// for the opposite preference and must not change a verified procedure,
// a teammate's settings, or the user's explicitly recorded defaults.
pub(super) struct Objection {
    pub use_case: Option<&'static str>,
    pub factor: super::Advice,
}

pub(super) fn objection(text: &str) -> Option<Objection> {
    use super::Advice::*;
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        ^\s*(?:(?:请|以后|今后|从现在起|不对|你(?:猜错|误会|理解错)了|please|from\s+now\s+on)[\s,，。]*){0,2}
        (?:(?:对于|针对|用在|for\s+)(?P<case>[^,，。.!！?？\n]{2,32})[,，]\s*)?
        (?:请|please\s+)?(?:
            (?:不要|别|不用)(?:再)?(?:默认|认为|假设|以为|推断|猜测)我(?:会|更|只|最|总是|一直|肯定|一定|都|就是|一味|总|还是){0,3}(?:优先考虑|优先选|偏好|看重|关心|在意|在乎|喜欢|要|看)
           |(?:我(?:已经)?(?:不再|不太|不|并不|从不|不是|并不是))(?:更|只|总是|一直|特别|那么|一味){0,2}(?:优先考虑|优先选|看重|偏好|关心|在意|在乎)
           |(?:stop\s+(?:assuming|thinking|inferring)|(?:do\s+not|don['’]t)\s+(?:assume|think|infer))\s+(?:that\s+)?i\s+(?:(?:always|only)\s+)?(?:want|prefer|prioriti[sz]e|care\s+about)\s+
           |i\s+(?:do\s+not|don['’]t|no\s+longer)\s+(?:prioriti[sz]e|care\s+about|prefer)\s+
        )\s*(?:更|很|最|较|特别|尽量|the\s+)?(?:低|小|短|快|高|少|省|便宜|低廉|lower|low|shorter|cheaper|higher|high|lowest|highest|less|smaller)?(?:的|\s+)?(?P<metric>
             月费|每月费用|月租|成本|费用|价格|开销|延迟|时延|响应速度|响应时间|磁盘占用|安装体积|包体积|内存占用|内存消耗|峰值内存|吞吐量?|
             monthly\s+(?:fees?|costs?|price)|costs?|price|latency|response\s+time|disk\s+(?:usage|footprint)|package\s+size|memory\s+(?:use|usage|footprint)|peak\s+memory|throughput
        )(?:比较)?(?:更低|最低|更短|更快|最高|更高|更小|最小|小|低|高)?(?:的方案|的服务|的选项)?(?:了)?[。.！!\s]*$
    ").unwrap()
    });
    let m = COMMAND.captures(text)?;
    let use_case = if let Some(label) = m.name("case") {
        let name = label.as_str().trim();
        // A reference to a deployment inside a longer description of a
        // client or another project isn't a veto in this scope.
        Some(
            USES[USE_PATTERNS
                .iter()
                .position(|p| p.find(name).is_some_and(|s| s.as_str() == name))?],
        )
    } else {
        None
    };
    let metric = m.name("metric")?.as_str().to_ascii_lowercase();
    let factor = if metric.contains("吞吐") || metric == "throughput" {
        Throughput
    } else if metric.contains("内存") || metric.contains("memory") {
        Memory
    } else if ["磁盘占用", "安装体积", "包体积"].contains(&metric.as_str())
        || metric.starts_with("disk")
        || metric.starts_with("package")
    {
        Disk
    } else if ["延迟", "时延", "响应速度", "响应时间", "latency"].contains(&metric.as_str())
        || metric.starts_with("response")
    {
        Latency
    } else {
        RunningCost
    };
    Some(Objection { use_case, factor })
}
