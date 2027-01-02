//! Recognize the work, separately from a trailing "then run tests".
//! Software-specific objects or measurements are required. A verb alone
//! (improve my résumé, add a paragraph) must not activate an old workflow.
use regex::Regex;
use std::sync::LazyLock;

pub(crate) const OPTIMIZE: &str = "性能优化";
pub(crate) const IMPLEMENT: &str = "功能开发";

/// Suppress automatic execution suggestions when the request explicitly
/// narrows this turn. This does not edit the stored routine. A permanent
/// correction has to satisfy its own evidence and scope checks.
pub(crate) fn blocks_execution(text: &str) -> bool {
    static SKIP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            (?:^|[，,；;。.!！\n]|请|仅限|本轮|这次|保持|进行)\s*(?:请|先)?只读(?:分析|排查|查看|检查|评审|模式)?|
            只(?:分析|诊断|给方案|读代码|给建议)|
            (?:不要|别|暂不|不必|无需|不用|禁止|不允许|不再|先不)
            (?:再|先|自动|继续|实际|直接|重复|重新|手动|帮我|去){0,3}
            (?:执行|运行|跑|重跑|复现|写入|动手|改(?:动|代码|文件)|修改|操作|测试|验证|做检查|(?:按|沿用|使用|走)(?:上次|之前|原来|以前|旧)(?:的)?(?:流程|步骤|做法))|
            跳过(?:本次|这次|自动|全部|所有)?(?:回归|检查|测试|验证)|
            (?:^|[,;.!]\s*|\b(?:please|keep\s+(?:it|this)|strictly)\s+)read[- ]only\b|
            \b(?:(?:skip|omit)\s+(?:the\s+)?(?:tests?|checks?|verification)|
            (?:without|do\s+not|don't|never|avoid|stop)\s+(?:actually\s+|automatically\s+)?
                (?:(?:re)?run(?:ning)?|reproduc(?:e|ing)|test(?:ing)?|edit(?:ing)?|execut(?:e|ing)|chang(?:e|ing))|
            no\s+(?:tests?|changes|edits|execution))\b"
        ).unwrap()
    });
    SKIP.is_match(text)
}

pub(crate) fn rejected_engineering(clause: &str) -> Option<&'static str> {
    static ACTIVITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:(?P<perf>optimi[sz]ing|speeding up|reducing|improving|tuning|accelerating|lowering)|(?:adding|developing|implementing|introducing|integrating))\b").unwrap()
    });
    let head = ACTIVITY.replace(clause, |capture: &regex::Captures<'_>| {
        if capture.name("perf").is_some() {
            "optimize"
        } else {
            "implement"
        }
    });
    engineering(&head)
}

pub(crate) fn engineering(text: &str) -> Option<&'static str> {
    static ACTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
            (?P<perf>优化|提速|提高|提升|降低|减少|压缩|加快|改进|
                \b(?:optimi[sz]e|reduce|cut|speed\s+up|increase|improve|accelerate|lower|tune)\b)
            |(?P<feature>实现|新增|增加|加入|添加|开发|接入|
                \b(?:implement|add|introduce|integrate|develop)\b)",
        )
        .unwrap()
    });
    static OTHER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)如何|怎么|为什么|解释|讲解|分析|调研|调查|评审|举例|对比|比较|只读|方案|计划|评估|别再|不要|无需|暂不|原理|文案|简历|文章|[?？]|
            \b(?:explain|how|why|should|review|compare|discuss|research|plan|would|avoid|don't|do\s+not|tutorial|article|paragraph|r[eé]sum[eé])\b"
        ).unwrap()
    });
    static METRIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            性能|内存|延迟|耗时|时延|吞吐|帧率|丢帧|磁盘占用|加载|冷启动|响应时间|渲染速度|卡顿|缓存命中|包体积|
            \b(?:performance|memory|latency|throughput|fps|jank|startup|loading|rendering|cache\s+hit|disk\s+usage|response\s+time|bundle\s+size)\b"
        ).unwrap()
    });
    static OBJECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            功能|接口|导入|导出|菜单|筛选器|导航栏|快捷键|按钮|命令|组件|插件|分页|路由|选项卡|自动保存|拖拽|模式切换|
            \b(?:features?|apis?|endpoints?|commands?|components?|plugins?|routes?|pagination|filters?|shortcuts?|buttons?|menus?|autosave|export|import)\b"
        ).unwrap()
    });
    let head = text
        .trim()
        .split(['。', '；', ';', '!', '！', '\n'])
        .next()?;
    let action = ACTION.captures(head)?;
    let verb = action.get(0)?;
    if verb.start() > 120 || OTHER.is_match(head) {
        return None;
    }
    let object = head[verb.end()..].split(['，', ',']).next()?;
    if action.name("perf").is_some() && METRIC.is_match(object) {
        Some(OPTIMIZE)
    } else if action.name("feature").is_some() && OBJECT.is_match(object) {
        Some(IMPLEMENT)
    } else {
        None
    }
}

/// An explicitly exceptional execution is neither a counterexample to the
/// regular process nor a vote to promote an alternative. Match constraints
/// on *how to execute*, not descriptions like "only crashes when offline".
pub(super) fn exceptional_run(text: &str) -> bool {
    static EXCEPTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            仅此一次|只此一次|仅限(?:这次|本次|本轮)|这次例外|
            (?:本次|本轮|这次|临时|暂时)(?:请|先|就|我们)?(?:改用|改跑|仅跑|只跑|只用|只做|改走|换成|例外|破例|特例)|
            (?:仅在|只有|如果|若是|除非|当且仅当)[^。！？\n]{1,36}(?:时|才|就|则|，|,)\s*(?:才|再|只|允许|可以|需要|请|先){0,3}(?:执行|运行|跑|使用|改用|做验证)|
            \b(?:just\s+this\s+once|this\s+(?:run|time)\s+only|one[-\s]off\s+(?:test|check|workflow|run)|
                (?:temporarily|this\s+time)[,\s]+(?:only\s+)?(?:use|run|check|test|switch)|
                (?:run|test|verify|check|use)\b[^.!?\n]{0,40}\bonly\s+(?:if|when|on|in)|
                (?:if|unless)\s+[^.!?\n]{1,45},\s*(?:then\s+)?(?:run|test|use|check|verify))\b"
        ).unwrap()
    });
    EXCEPTION.is_match(text)
}
