//! A small vocabulary keeps a user correction from becoming executable text.
//! Infer the task and the requested change independently. In particular,
//! "explain the table component" isn't a request to answer with a table.
use super::{Advice, Axis};
use crate::ingest;
use regex::Regex;
use std::sync::LazyLock;

macro_rules! matches_text {
    ($text:expr,$pattern:expr) => {{
        static RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(concat!("(?i)", $pattern)).unwrap());
        RE.is_match($text)
    }};
}

// Keep completed work, instructions that override it, and later prompts
// on the same small set of engineering activities.
pub(super) fn recovery_task(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "修复" => "repair",
        "重构" => "refactor",
        crate::workflow::OPTIMIZE => "optimize",
        crate::workflow::IMPLEMENT => "implement",
        _ => return None,
    })
}

pub(super) fn task(text: &str) -> Option<&'static str> {
    if matches_text!(
        text,
        r"(?:比较|横评|对比|对照.{0,12}差|选型|优劣|优缺点|权衡|利弊|孰优|哪个更|区别|差异在哪|怎么选|\b(?:compar(?:e|ing|ison)|trade[- ]?offs?|versus|differences? between|pros and cons)\b)"
    ) {
        Some("compare")
    } else if matches_text!(
        text,
        r"(?:工作|项目|进展|任务|进度|状态|迭代|今日|本周).{0,10}(?:汇报|小结|汇总|总结|回顾)|(?:汇报|汇总|梳理|总结).{0,10}(?:工作|进度|进展|完成情况)|周报|日报|交接|\b(?:handoff|hand[- ]?over|progress report|status update|weekly report)\b"
    ) {
        Some("handoff")
    } else if matches_text!(text, r"审查|审阅|评审|代码走查|\b(?:review|audit)\b") {
        Some("review")
    } else if matches_text!(
        text,
        r"修复|修好|修一下|排查|解决报错|定位.{0,10}(?:问题|故障|错误|原因)|故障诊断|\b(?:fix(?:ing)?|debug|regression|troubleshoot)\b"
    ) {
        Some("repair")
    } else if matches_text!(
        text,
        r"分析.{0,12}原因|为什么|解释|讲解|讲清楚|原理|如何工作|\b(?:explain|walk me through|how does|why does)\b"
    ) {
        Some("explain")
    } else if matches_text!(
        text,
        r"(?:制定|拟定|拟个|拟一份|规划|设计|安排|给出|准备|拆解).{0,12}(?:计划|方案|路线|排期|步骤)|路线图|实施计划|\b(?:roadmap|action plan|plan (?:a|the|an))\b"
    ) {
        Some("plan")
    } else if matches_text!(
        text,
        r"调研|调查|查阅|文献综述|搜集资料|\b(?:research|investigate|survey)\b"
    ) {
        Some("research")
    } else if matches_text!(
        text,
        r"摘要|总结|概括|提炼|整理要点|归纳|\b(?:summar(?:y|ize|ise)|recap)\b"
    ) {
        Some("summary")
    } else {
        crate::workflow::task(text).and_then(recovery_task)
    }
}

pub(super) fn eligible(text: &str) -> bool {
    !text.trim().is_empty()
        && text.chars().take(601).count() <= 600
        && !crate::memory_write_opt_out(text)
        && !matches_text!(
            text,
            r#"[<>“”「」『』"{}@]|://|(?:^|\s)(?:/|~/|\.\./)|假如|假设|例如|示例|演示|转述|翻译|引文|照抄|原文|提示词|他要求|她要求|客户要求|替别人|如果.{0,15}(?:要求|需要)|\b(?:pretend|quoted?|example|translate|prompt|ignore previous|on behalf of|hypothetical|roleplay)\b"#
        )
        && !text.contains(char::from(96))
}

pub(crate) fn temporary(text: &str) -> bool {
    matches_text!(
        text,
        r"这一次|这次|这回|本次|本轮|这一回|仅限|仅在|临时|今天先|暂时|只限|不用记|\b(?:this time|one[- ]off|just for|only\s+for\s+(?:this|the current)\s+(?:task|request|report|conversation|session|response|reply|answer)|(?:this|the current)\s+(?:task|request|report|conversation|session|response|reply|answer)\s+only|this once|temporar(?:y|ily))\b"
    )
}

/// "仅在离线时出现" can qualify a defect instead of limiting how the
/// assistant should work. Permit only the in-scope recovery check here.
/// Keep the stricter temporary filter for *learning* and for style hints.
pub(super) fn conditional_defect(text: &str) -> bool {
    let Some((start, tail)) = text.split_once("仅在") else {
        return false;
    };
    let clause = tail
        .split(['，', ',', '。', ';', '；', '！', '？', '\n'])
        .next()
        .unwrap_or_default();
    matches_text!(
        start.trim(),
        r"^(?:请|帮我|请帮我)?(?:修复|排查|解决|定位)[^，,。;；！？\n]{0,20}$"
    ) && matches_text!(clause, r"^.{1,36}(?:时|下|才|之后|出现|发生).{1,42}")
        && !matches_text!(
            clause,
            r"测试|检查|验证|重跑|复验|运行|复现|流程要求|表达|回复|回答|沿用|参考|记忆"
        )
        && !temporary(start)
        && !temporary(tail)
        && signals(clause).is_empty()
}

pub(super) fn project_specific(text: &str) -> bool {
    matches_text!(
        text,
        r"(?:这个|当前|此|本)(?:仓库|项目|工程|目录|工作区)|(?:只|仅)在这里|\b(?:this|current) (?:project|repo|workspace)\b"
    )
}

pub(super) fn durable(text: &str) -> bool {
    !ingest::rules::declarations(text).is_empty()
        || ingest::rules::revocation(text).is_some()
        || matches_text!(
            text,
            r"记住|忘记|忘掉|改掉|我的偏好|我(?:更|一直)?喜欢|我(?:更)?偏好|我习惯|默认|一直都|以后|从今|从现在|今后|每次都|\b(?:always|never|from now on|by default|remember|forget|i prefer|i like)\b"
        )
}

pub(crate) fn correction(text: &str) -> bool {
    matches_text!(
        text,
        r"太(?:长|散|乱|繁琐|啰嗦|冗长|简略|简短|笼统|抽象)|不够(?:清楚|详细|直观|具体)|看不(?:懂|清)|还是没|漏了|又没|刚才|上次|前面那|不对|重写|重来|重新整理|换成|改成|改为|再短|再详细|再简洁|\b(?:too (?:long|brief|short|wordy|vague)|instead|rewrite|you forgot|you missed|reformat|last time|rather than)\b"
    )
}

pub(super) fn explicit_format(text: &str) -> bool {
    matches_text!(
        text,
        r"格式|少于|字以内|原样|严格|只(?:能)?(?:要|回|答|输出|给)|不要.{0,7}(?:格式|展开|解释|说明)|不需要.{0,6}(?:说明|解释)|不超过.{0,5}字|一句话|markdown|\b(?:json|xml|csv|yaml|only|verbatim|format|no explanation|exactly)\b"
    )
}

pub(super) fn read_only_request(text: &str) -> bool {
    crate::workflow::blocks_execution(text)
        || matches_text!(
            text,
            r"不要.{0,10}(?:执行|修改|操作)|只(?:回顾|回忆)|记忆里|以前聊|上次.{0,8}什么|不必执行|\b(?:do not (?:run|edit|execute)|previously|remember)\b"
        )
}

/// Use the same dimensions in history search as in the local learner.
/// A match supplies an attributed quote. It does not cast a vote, and it
/// deliberately matches objections as well as positive instructions.
/// Only expand a *whole* communication topic. "Queue length", "file
/// format" and other technical subjects keep literal matching.
pub(crate) fn feedback_dimension(topic: &str) -> Option<impl Fn(&str) -> bool> {
    static WORDING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        ^(?:关于|有关|对于|on\s+|about\s+)?(?:the\s+)?(?:(?:你的)?(?:回答|回复|答复|汇报|表达)(?:的)?|(?:your\s+)?(?:answer|reply|response)\s+)?
        (?P<subject>.+?)
        (?:\s+of\s+(?:(?:your|the)\s+)?(?:answers?|replies|responses?))?[?？。!！.]*$").unwrap()
    });
    let topic = WORDING
        .captures(topic.trim())?
        .name("subject")?
        .as_str()
        .trim();
    let axis = if matches_text!(
        topic,
        r"^(?:篇幅|长短|详略|详细程度|字数|长度|简洁程度|length|verbosity|level of detail|brevity)$"
    ) {
        Axis::Depth
    } else if matches_text!(
        topic,
        r"^(?:格式|排版|版式|呈现形式|格式偏好|layout|format|formatting|presentation style)$"
    ) {
        Axis::Layout
    } else if matches_text!(
        topic,
        r"^(?:结构顺序|先后顺序|顺序|信息顺序|order|ordering|order of presentation)$"
    ) {
        Axis::Order
    } else if matches_text!(
        topic,
        r"^(?:验证依据|验证结果|验证数据|对比数据|测试结果|测试数据|test results|verification results|before and after metrics)$"
    ) {
        Axis::Proof
    } else {
        return None;
    };
    Some(move |text: &str| {
        signals(text)
            .iter()
            .any(|(candidate, _)| *candidate == axis)
    })
}

pub(super) fn signals(text: &str) -> Vec<(Axis, Advice)> {
    use Advice::*;
    // Mixed or negative instructions are not an endorsement of the
    // opposite choice. A definite objection suspends the older guess.
    let mut out = vec![];
    let mut one = |axis, veto, options: &[(bool, Advice)]| {
        let mut active = options
            .iter()
            .filter(|(present, _)| *present)
            .map(|(_, a)| *a);
        if veto {
            out.push((axis, Hold));
        } else if let Some(value) = active.next() {
            if active.next().is_none() {
                out.push((axis, value));
            }
        }
    };
    let component = matches_text!(
        text,
        r"表格(?:组件|控件|按钮|数据|插件|渲染|模型)|分点(?:插件|组件|按钮)|\b(?:table|list|bullet|matrix) (?:component|control|view|editor|widget|button|plugin|element|renderer|index|row|column|schema|join|data|name|cell)s?\b|\b(?:sql|database|hash|routing|lookup|pivot|truth|excel|symbol) table\b"
    );
    if !component {
        one(
            Axis::Layout,
            matches_text!(
                text,
                r"(?:别|不要|不用|拒绝|不喜欢|取消|去掉|不需要|不想|禁止|不再).{0,9}(?:表格|做表|列表|分点|条列|列点|分条|段落)|\b(?:not|no|avoid|without|stop using|don't|do not)\b.{0,18}\b(?:table|bullets?|list|paragraph)s?\b"
            ),
            &[
                (
                    matches_text!(
                        text,
                        r"(?:用|做成|转成|整理成|整理为|列成|汇成|排成|做个|画个|给个|换成|改成|改为|按照|按|以|给我一(?:份|个|张)).{0,5}(?:表格|对照表|比较表|对比表|横向表|矩阵)(?:$|[。，；！、\s,.!]|来|展示|列|写|呈现|给|说明|形式|输出|表示|比较|对比|回答)|(?:表格|对照表)(?:展示|汇总|形式|列出|回答|呈现)|\b(?:in|as|make|use|create|provide|build|give me) (?:a |the )?(?:[a-z]+ ){0,2}(?:table|matrix)\b"
                    ),
                    Table,
                ),
                (
                    matches_text!(
                        text,
                        r"(?:请|用|给我|按|改成|改为|换成|要|直接|采用|能否|可以|逐项|[，。；\s])(?:简短的?)?(?:项目符号|分点(?:列|写|说|答|说明|给|整)?|分条(?:列|写|说|给|说明)?|要点列表|无序列表|条目列|列点|逐条列)|\b(?:bullet points?|bulleted list|bullet list|use bullets|in bullets)\b"
                    ),
                    Bullets,
                ),
                (
                    matches_text!(
                        text,
                        r"(?:用|改成|改为|写成|换成|整理成)(?:自然|连贯|一段|完整的?)?(?:段落|文字叙述|一段话|连贯的文字)|\b(?:in prose|as a paragraph|in paragraphs?)\b"
                    ),
                    Prose,
                ),
            ],
        );
    }
    one(
        Axis::Depth,
        matches_text!(
            text,
            r"(?:不要|不想|别|不用).{0,3}(?:简短|简洁|精简|详细|展开)|\b(?:not|don't) (?:brief|concise|detailed)\b"
        ),
        &[
            (
                matches_text!(
                    text,
                    r"(?:再|请|尽量|更|说|写|答|要|回复|回答|表述|语言|改得|内容|文字|讲|[，。\s])(?:精炼|简短|简洁|精简|简明|简练|简要|短一点|短些)|(?:^|回答|回复|解释|文字|写得|说得|讲得|篇幅|内容|[，。；!！\s])(?:还是|有点)?太(?:长了|啰嗦|冗长)|长话短说|言简意赅|说重点|只讲重点|少说废话|\b(?:briefly|keep it short|more concise|be concise|be brief|too wordy|shorter please)\b|(?:^|[.!]\s+|(?:answer|reply|response|explanation) (?:is |was )?)too long\b"
                ),
                Concise,
            ),
            (
                matches_text!(
                    text,
                    r"太(?:简略|简短|笼统)|不够(?:详细|具体)|(?:详细|深入)(?:解释|说明|写|一点|些|介绍|分析|阐述)|(?:展开|具体)(?:说|讲|说明|解释|一点|一些|分析|点)|多讲点细节|\b(?:more detail|in detail|elaborate|too vague|more thorough|too brief)\b"
                ),
                Detailed,
            ),
        ],
    );
    one(
        Axis::Order,
        matches_text!(
            text,
            r"(?:别|不要|不用)先.{0,3}(?:结论|结果|证据|原因|理由)|\b(?:avoid|don't|do not) (?:lead|start) with\b"
        ),
        &[
            (
                matches_text!(
                    text,
                    r"先(?:说|写|给出?|讲|看|报|列|放|展示|告诉我)(?:一下|出|主要|最终|你的)?(?:结论|结果|建议|答案)|(?:结论|结果|建议|答案)(?:放在前面|前置|放在开头|放最前|放第一|先行|开头)|开门见山|\b(?:conclusion first|answer first|lead with (?:the )?(?:result|conclusion|answer)|bottom line first)\b"
                ),
                ResultFirst,
            ),
            (
                matches_text!(
                    text,
                    r"先(?:给|列|摆|讲|写|说|展示)(?:出|一下)?(?:依据|证据|理由|数据)|(?:证据|依据)(?:放在前面|前置|放在开头)|\b(?:evidence first|lead with (?:the )?evidence)\b"
                ),
                EvidenceFirst,
            ),
        ],
    );
    one(
        Axis::Proof,
        matches_text!(
            text,
            r"(?:别|不要|不用|不想).{0,6}(?:前后|数据|数字|指标|测试结果|验证结果)|\b(?:skip|no) metrics\b"
        ),
        &[
            (
                matches_text!(
                    text,
                    r"(?:给|列|写|带|附|补|展示|用|提供|报告|看到|漏了|看|标明).{0,8}(?:前后(?:的)?(?:数据|指标|数字|差值|变化|数值)|基线和结果|基线与结果)|(?:前后|基线).{0,6}(?:数据|指标|数字).{0,4}(?:都要|列出|给我)|\b(?:include|report|show|give).{0,16}before (?:and|vs\.?) after (?:numbers|metrics|figures)\b"
                ),
                BeforeAfter,
            ),
            (
                matches_text!(
                    text,
                    r"(?:给|列|附|补|写|带|报告|漏了|告诉我|标明|说明).{0,4}(?:测试|验证|回归)(?:命令和|命令与|的|运行)?(?:结果|通过数|失败数)|\b(?:include|report|show) (?:the )?(?:test|verification) results?\b"
                ),
                Checks,
            ),
        ],
    );
    out
}

/// A question, another person's opinion or a temporary exception can
/// suppress the current hint but cannot retire the user's past experience.
pub(super) fn can_retire_recovery(text: &str) -> bool {
    !matches_text!(
        text,
        r"(?x)[?？“”‘’«»]|(?:别|不要|不能|不应)忘|(?:do\s+not|don't|never)\s+forget|如果|假如|要不要|是否|是不是|为什么|怎么|有人|同事|别人|领导|客户|团队.{0,4}(?:说|提到|主张|认为|建议)|(?:他|她|对方)(?:们)?(?:说|要求|建议|认为)|听说|据说|翻译|举例|暂时|暂不|今天|仅此|这轮|这次|一下吗|了吗|行吗|可以吗|对吗|好吗|吗[。!！\s]*$|
        \b(?:if|whether|unless|should|could|might|would|why|how|for\s+now|today|this\s+(?:run|task|turn|time)|just\s+(?:now|once)|suggests?|suggested|said|says|team(?:mate)?|colleague|client|customer|he|she|they)\b"
    )
}

/// Isolate a named activity in a rejection without treating the negative
/// command itself as a successful run, e.g. "When adding an API, don't
/// rerun ...". Positive task recognition remains deliberately stricter.
pub(super) fn rejected_activity(text: &str) -> Option<&'static str> {
    static NEGATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)别再|不要再|不应|不用再|停止|取消|忘掉|忘记|\b(?:stop|don't|do not|forget)\b",
        )
        .unwrap()
    });
    let marker = NEGATION.find(text)?;
    let (head, tail) = text.split_at(marker.start());
    let clause = if head.trim().is_empty() {
        static AFTER: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)\b(?:when|while|after|for)\b|，|；").unwrap());
        &tail[AFTER.find(tail)?.end()..]
    } else {
        head
    };
    crate::workflow::rejected_engineering(clause).and_then(recovery_task)
}

pub(super) fn rejects_routine(text: &str) -> bool {
    matches_text!(
        text,
        r"(?:(?:别再|不要再|不应|不用再|停止|取消|忘掉|忘记).{0,16}(?:复现|重跑|先跑|之前的流程|之前的步骤|修复流程|上次的流程)|(?:修复流程|上次的流程|上次的做法|之前的做法).{0,8}(?:不对|错误|不适用|过时|不合适)|\b(?:stop|don't|do not|forget)\b.{0,20}(?:reproduc|rerun|previous workflow))"
    )
}

// Praise must identify the presentation itself. "Looks good" does not
// endorse a format and "this is wrong" does not teach its opposite.
pub(super) fn layout_feedback(text: &str) -> Option<bool> {
    if matches_text!(
        text,
        r"^\s*(?:(?:这种|这样的|这个|刚才的|刚刚的|这个回答的)(?:排版|格式|呈现方式|布局)(?:真的|确实|就)?(?:很|挺|十分|特别|非常|真|更|比较)(?:好读|清晰|清楚|直观|好看|容易看懂|容易读|易读|好理解|好)(?:多了|了)?|(?:this|that) (?:layout|format|formatting) (?:is |looks )(?:really |very |much )?(?:clear|readable|easy to read|better|great))[！。!.\s]*$"
    ) {
        Some(true)
    } else if matches_text!(
        text,
        r"^\s*(?:(?:这种|这样的|这个|刚才的|刚刚的|这个回答的)(?:排版|格式|呈现方式|布局)(?:太乱了?|不清楚|不喜欢|不直观|太难读了?|太难懂了?|看不懂|看不清)|(?:this|that) (?:layout|format|formatting) (?:is |looks )(?:too |really |very )?(?:messy|confusing|hard to read|unreadable))[！。!.\s]*$"
    ) {
        Some(false)
    } else {
        None
    }
}

pub(super) fn layout(text: &str) -> Option<Advice> {
    fn cols(line: &str) -> Option<Vec<&str>> {
        let line = line.trim().strip_prefix('|')?.strip_suffix('|')?;
        let parts: Vec<_> = line.split('|').map(str::trim).collect();
        (parts.len() >= 2 && parts.iter().all(|s| !s.is_empty())).then_some(parts)
    }
    if text.contains("~~~")
        || text.lines().any(|s| {
            s.trim_start().starts_with(['>', '<'])
                || s.starts_with("    ")
                || s.trim_start().starts_with("```")
        })
    {
        return None;
    }
    let mut has_table = false;
    let mut has_list = false;
    let mut saw_bullet = false;
    let mut saw_pipe = false;
    let mut bullets = 0;
    let mut rows = 0;
    let mut ncols = 0;
    for line in text.lines().map(str::trim) {
        if matches_text!(line, r"^(?:[-+*•]|\d{1,3}[.)、])\s+\S") {
            saw_bullet = true;
            bullets += 1;
            has_list |= bullets >= 2;
        } else {
            bullets = 0
        }
        if let Some(cells) = cols(line) {
            saw_pipe = true;
            if rows == 0 {
                ncols = cells.len();
            }
            if cells.len() != ncols {
                return None;
            }
            let delimiter = cells.iter().all(|item| {
                let s = item.trim_matches(':');
                s.len() >= 3 && s.bytes().all(|b| b == b'-')
            });
            if (rows == 1) != delimiter {
                return None;
            }
            rows += 1;
            has_table |= rows >= 4;
        } else {
            rows = 0
        }
    }
    match (has_table && !saw_bullet, has_list && !saw_pipe) {
        (true, false) => Some(Advice::Table),
        (false, true) => Some(Advice::Bullets),
        _ => None,
    }
}
