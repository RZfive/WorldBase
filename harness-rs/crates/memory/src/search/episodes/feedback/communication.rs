//! Narrow communication topics for finding a user's earlier critique.
//! A match means “about the same behavior”, never agreement or permission.
use regex::Regex;
use std::sync::LazyLock;

struct Topic {
    label: Regex,
    clues: Regex,
}

fn topic(label: &str, clues: &str) -> Topic {
    Topic {
        label: Regex::new(&format!("(?ix){}", label)).unwrap(),
        clues: Regex::new(&format!("(?ix){}", clues)).unwrap(),
    }
}

static TOPICS: LazyLock<Vec<Topic>> = LazyLock::new(|| {
    vec![
        topic(
            r"语气|口吻|用词|措辞|称呼|称谓|正式程度|问候语?|寒暄|礼貌|\b(?:tone|voice|style|salutations?|greetings?|wording|formality|register|language|formal|casual|informal)\b",
            r"语气|口吻|用词|称呼|措辞|客套|正式|随意|寒暄|口语|书面|敬语|问候|语调|\b(?:greet\w*|contractions?|salutations?|casual\w*|slang|formality|informal\w*|professional|formal\w*|colloquial|tone|wording|polite|stiff|friendly)\b",
        ),
        topic(
            r"篇幅|简洁程度|详略|长短|字数|长篇|短句|详细程度|摘要|细节|\b(?:concise|brevity|verbosity|length|details?|summar(?:y|ies)|explanations?|short|long|brief|detailed|level)\b",
            r"啰嗦|废话|太长|太短|太多|省略|展开|详细|细节|简洁|精简|冗长|摘要|篇幅|简短|长篇|字数|一句话|说重点|\b(?:brief\w*|terse|short\w*|concise\w*|summar\w*|length\w*|verbosity|verbose|details?|detailed|compress\w*|overly\s+long|one[-\s]line|paragraphs?|wordy)\b",
        ),
        topic(
            r"解释|理由|依据|为什么|取舍|原因|论证|根据|\b(?:rationale|reasons?|reasoning|trade-?offs?|justification|recommendations?|why|context)\b",
            r"理由|原因|取舍|解释|根据|依据|为什么|为何|论证|利弊|\b(?:reason\w*|justif\w*|explain\w*|explanation|rationale|why|trade[-\s]?offs?|basis|weigh\w*|logic|criteria)\b",
        ),
        topic(
            r"把握|置信度|确定性|不确定性?|疑问|限定语|保留意见|\b(?:confidence|doubts?|uncertainty|certainty|hedging|caveats?|qualifiers?)\b",
            r"不确定|把握|确定性|不肯定|存疑|置信度|含糊|说得太满|武断|绝对|推测|\b(?:doubts?|certainty|uncertain\w*|confidence|confident\w*|definitive\w*|qualifi\w*|caveats?|hedg\w*|speculat\w*|tentative\w*)\b",
        ),
        topic(
            r"进度|进度汇报|更新频率|汇报频率|进展|过程说明|实时汇报|\b(?:progress|updates?|narration|reporting|frequency|status|steps?|silence|working|visibility)\b",
            r"进度|进展|实时|过程|随时汇报|每一步|逐步汇报|中途|做到哪|完成后再|状态更新|\b(?:updates?|updated\s+me|updating\s+me|progress|narrat\w*|check[-\s]?ins?|silent\w*|silence|status\s+(?:report|note|message)|every\s+step|as\s+you\s+went)\b",
        ),
        topic(
            r"澄清|询问|追问|提问|补充信息|问题数量|假设|\b(?:questions?|clarifications?|clarifying|missing|information|making|assumptions?|asking|follow[-\s]?up)\b",
            r"澄清|询问|提问|追问|反复问|假设|没问|补充信息|问清楚|逐一问|一次问|\b(?:clarif\w*|assum\w*|questions?|follow[-\s]?ups?|asked\s+me|asking\s+me|one\s+at\s+a\s+time|back[-\s]and[-\s]forth)\b",
        ),
        topic(
            r"备选|选项|方案|选择|个数|数量|建议|多种|单个|\b(?:recommendations?|options?|choices?|alternatives?|solutions?|breadth|several|single|one|multiple|different|number|range|many|how)\b",
            r"备选|替代方案|选项|几个方案|多种方案|一种方案|多个方案|做选择|给一个|只推荐|直接推荐|\b(?:alternatives?|choices?|candidates?|recommendations?|options?|solutions?|single\s+(?:pick|suggestion)|shortlist|fallbacks?)\b",
        ),
        topic(
            r"提醒|主动通知|通知频率|联系频率|主动联系|消息频率|打扰|\b(?:outreach|contacting|proactive\w*|reminders?|notifications?|reaching|out|waiting|frequency|messages?)\b",
            r"提醒|主动联系|主动通知|打扰|通知|没让你联系|发消息|打断|\b(?:notif\w*|remind\w*|messaged?\s+me|proactive\w*|contact\w*|unsolicited|outreach|reach(?:ed|ing)?\s+out|pings?)\b",
        ),
        topic(
            r"任务范围|范围|额外工作|范围控制|扩展任务|主动扩展|\b(?:scope|extra|initiative|additional|tasks?|expansion|limiting|beyond|work|original|request|suggesting)\b",
            r"额外|范围|顺便|没要求|多余|不相关|无关|只做|本职|延伸|扩展|\b(?:scope|beyond|additional|unsolicited|unrequested|extra|went\s+ahead|stick\s+to|limited\s+to|only\s+asked|did\s+not\s+ask)\b",
        ),
    ]
});

/// Expand only if the entire request identifies one communication topic.
/// Qualifiers like “deployment status” or “length of a file” keep literal
/// matching. Ambiguous topics are also left alone.
pub(super) fn cues(subject: &str) -> Option<&'static Regex> {
    static JOIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:the|your|to|or|as|an?|for|of|on|and|versus|including|skipping|about|leaving|in|out|while|my)\b|
        关于|对于|你的|回答|回复|汇报|表达|以及|或者|还是|是否|需要|的|与|和|跟|、").unwrap()
    });
    if subject.len() > 160 || subject.chars().any(|x| x.is_numeric()) {
        return None;
    }
    let mut found = None;
    for entry in TOPICS.iter() {
        if !entry.label.is_match(subject) || !entry.clues.is_match(subject) {
            continue;
        }
        let rest = entry.label.replace_all(subject, " ");
        if JOIN
            .replace_all(&rest, " ")
            .chars()
            .any(char::is_alphanumeric)
        {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(&entry.clues);
    }
    found
}
