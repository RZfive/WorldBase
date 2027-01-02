//! When the question matches a prior request literally, the useful
//! citation is often the *answer*. Choose the center only after the
//! exchange has been selected. Keep the original request in context.
use super::{EpisodeIndex, Evidence};
use regex::Regex;
use std::sync::LazyLock;

fn request(text: &str) -> bool {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        [?？] | (?:^|[\s。！，,])(?:帮我|请|给我|如何|怎么|编写|分析|确认|看看|能否|查一下|实现|列出)
        | ^(?:give|explain|write|show|make|find|suggest|recommend|run|look|how|what|why|
            where|could|can|when|please|create|tell|help|check|describe|implement|list)\b
    ").unwrap()
    });
    ASK.is_match(text.trim())
}

pub(super) fn seeks_answer(query: &str) -> bool {
    static REQUEST_HISTORY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:what\s+did\s+i|my\s+(?:prompt|request|question|instruction)|i\s+(?:asked|said|requested|told))\b
        |(?:我的|我(?:上次|之前|当时)?(?:提过|说过|说的|写的|发的|提的|问过|问的|要求))|原始需求
    ").unwrap()
    });
    !REQUEST_HISTORY.is_match(query)
}

impl EpisodeIndex {
    pub(super) fn prefer_answer(
        &self,
        i: usize,
        end: usize,
        anchor: &mut Evidence,
        context: &mut [Evidence],
    ) {
        let source = &self.docs[i];
        if source.assistant || i + 1 >= end || !request(&source.text) {
            return;
        }
        let answer = &self.docs[end - 1];
        if !answer.assistant
            || answer.tentative()
            || answer.text.len() < 12
            || answer.text.trim_end().ends_with(['?', '？']) && !answer.outcome()
        {
            return;
        }
        // Only swap two already visible, budgeted messages in this
        // exchange. Never bring in a new message or another turn.
        if let Some(found) = context
            .iter_mut()
            .find(|e| e.message_id == answer.id && e.role == "assistant")
        {
            std::mem::swap(anchor, found);
        }
    }
}

/// For a decision, the most useful link is to the owner's instruction
/// or correction. This only changes the link *within* a visible result.
pub(super) fn seeks_decision(query: &str) -> bool {
    static DECISION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:decid(?:e|ed)|decisions?|chose|chosen|settled|agreed|agreement|required|should|meant|
            accept(?:ed)?|ruled|intended|want(?:ed)?|prefer(?:red)?|was\s+the\s+(?:plan|proposal|scope|policy|choice)|
            escolhid[oa]|decidi\w+|decis[aã]o|opç[aã]o|acertad\w+|combinad\w+)\b
        |(?:怎么|怎麼)定|定下|定成|定了|决定|決定|約定|约定|同意|要求|想要|选用|選用|选择|選擇|
          采用|採用|选了|選了|拍板|敲定|確定|确定|(?:最终|最終|最后|最後).{0,12}(?:用|方案|处理|處理|取舍)
    ").unwrap()
    });
    static DIAGNOSIS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:cause|broke|fail(?:ed|ure)|error|reason|causa|erro)\b|原因|根因|故障|报错|報錯|查出|查到|排查|查下来
    ").unwrap()
    });
    DECISION.is_match(query) && !DIAGNOSIS.is_match(query)
}

fn commitment(text: &str, later: bool, terms: &std::collections::HashMap<String, f32>) -> bool {
    static STATEMENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        \b(?:i(?:['’]d|\s+would)?\s+(?:want|won['’]?t|prefer|think|don['’]?t|agree|need)|
            we\s+(?:should|must|will|need)|must|only|instead|let['’]?s|agree|do\s+not|never|rather|
            prefiro|quero|escolhi|vamos|concordo|precisamos)\b
        |我(?:想|觉|覺|要|希望|更|认为|認為|决定|決定|只|不)|确定|同意|应该|就用|不用|需要|要改|不再|
          不要|只要|只想|選擇|選用|改为|改為|改成|改用|定为|保持|保留
        |^(?:(?:focus|delete|remove|drop|go\s+with|use|change|keep|switch|remova|usem|mantenha)\b|确认|沒錯|没错|做吧|直接|删掉|不对)
    ").unwrap()
    });
    static REPLY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        ^(?:就用|按这个|按這個|直接|改为|改為|不用|不对|不對|做吧|[帮幫]我改成|那就|换成|換成)|
        \b(?:then|instead|that\s+(?:one|option)|go\s+with|rather\s+than|let['’]?s\s+do\s+it|então|nesse\s+caso)\b
    ").unwrap()
    });
    if text.chars().count() < 4
        || text.starts_with(['<', '>', '[', '{', '…'])
        || text.chars().take(36).any(|c| matches!(c, '?' | '？'))
        || text.ends_with(['?', '？', '…'])
    {
        return false;
    }
    if !STATEMENT.is_match(text) {
        return false;
    }
    if !later {
        return true;
    }
    if !REPLY.is_match(text) {
        return false;
    }
    // Require some topical continuity or an explicit reference. A new
    // task adjacent to an answer is not a correction of that answer.
    static BACK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        这个|這個|那就|刚才|上面|按此|做吧|那個|那个|\b(?:it|that|this|then|nesse)\b
    ",
        )
        .unwrap()
    });
    let mut topical = false;
    super::tokenize(text, |token| {
        if token.len() >= 3 && !super::question_word(token) && terms.contains_key(token) {
            topical = true
        }
    });
    topical || BACK.is_match(text)
}
impl EpisodeIndex {
    pub(super) fn prefer_decision(
        &self,
        i: usize,
        end: usize,
        anchor: &mut Evidence,
        context: &mut [Evidence],
        terms: &std::collections::HashMap<String, f32>,
    ) {
        if anchor.provenance.is_some() {
            return;
        }
        let m = &self.docs[i];
        for j in [end, m.turn] {
            let Some(owner) = self
                .docs
                .get(j)
                .filter(|d| d.segment == m.segment && !d.assistant && !self.supplied(d))
            else {
                continue;
            };
            let text = owner.text.trim();
            if text.len() > 1800 || !commitment(text, j == end, terms) {
                continue;
            }
            if owner.id == anchor.message_id {
                return;
            }
            if let Some(found) = context.iter_mut().find(|e| {
                e.role == "user"
                    && e.message_id == owner.id
                    && e.snippet.trim() == text
                    && !e.partial
                    && e.provenance.is_none()
            }) {
                std::mem::swap(anchor, found);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn citation_leads_to_the_result_and_keeps_the_request() {
        let mut history = EpisodeIndex::default();
        history.add("a", 1, "user", "请帮我检查数据大屏的导出流程。".into());
        history.add(
            "a",
            2,
            "assistant",
            "已验证完毕，缺少权限的用户会被拒绝访问。".into(),
        );
        let retrieve = |query| history.search(query, 1, true).results.remove(0);
        let result = retrieve("数据大屏的导出流程");
        assert_eq!(result.anchor.message_id, 2);
        assert_eq!(result.context[0].message_id, 1);
        assert_eq!(
            retrieve("我上次问过的数据大屏的导出流程").anchor.message_id,
            1
        );
    }

    #[test]
    fn the_human_decision_is_cited_with_the_alternative_intact() {
        let mut history = EpisodeIndex::default();
        history.add(
            "a",
            1,
            "user",
            "导出模块的加密方式我希望改成按项目设置。".into(),
        );
        history.add(
            "a",
            2,
            "assistant",
            "我建议导出模块的加密方式仍然全局统一，减少配置。".into(),
        );
        let hit = history
            .search("导出模块的加密方式最后决定怎么处理？", 1, true)
            .results
            .remove(0);
        assert_eq!(hit.anchor.message_id, 1);
        assert_eq!(hit.context[0].message_id, 2);
        assert!(!seeks_decision("导出模块的加密方式最后查出什么原因？"));
    }

    #[test]
    fn require_a_real_correction_not_a_nearby_command_or_a_question() {
        let terms = std::collections::HashMap::from([("export".to_string(), 1.)]);
        for text in [
            "就用这个方案吧",
            "Delete the flag then",
            "Use this one instead.",
            "改为这个格式。",
        ] {
            assert!(commitment(text, true, &terms), "{text}");
        }
        for text in [
            "继续",
            "能否改成按项目设置？",
            "I agree?",
            "I want to change unrelated settings",
            "Change another module instead.",
            "<quote> I prefer the other one",
        ] {
            assert!(!commitment(text, true, &terms), "{text}");
        }
    }

    #[test]
    fn clarification_is_not_a_completed_answer() {
        let mut history = EpisodeIndex::default();
        history.add(
            "a",
            1,
            "user",
            "Please review the mail configuration.".into(),
        );
        history.add(
            "a",
            2,
            "assistant",
            "Which workspace did you have in mind?".into(),
        );
        assert_eq!(
            history.search("mail configuration", 1, true).results[0]
                .anchor
                .message_id,
            1
        );
    }
}
