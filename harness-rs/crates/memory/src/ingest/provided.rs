//! A request to transform text is weak evidence about its author. A
//! first-person sentence inside the material can describe someone else.
use regex::Regex;
use std::sync::LazyLock;

pub(crate) fn supplied_text(text: &str) -> bool {
    static TRANSFORM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
        (?:润色|改写|校对|翻译|转译|转述|摘录|总结|修饰|修改措辞|整理成)(?:一下|这段|这封|这份|以下|下面|下文|邮件|消息|内容|文字|文案|文章|原文|句子|帖子|成|[:：])|
        (?:客户|同事|朋友|对方|别人|来信|邮件|聊天记录)(?:给我)?(?:说|发来|写道|原文|内容|消息)?\s*[:：]|
        \b(?:translate|translation\s+of|proofread|paraphrase|rewrite|reword|polish\s+(?:the|my|this|these|a|an|it)|summari[zs]e|revise|
            impro(?:ve|ving)\s+(?:the\s+)?(?:wording|language|phrasing|style|grammar|flow)|
            (?:edit|fix|improve|check|correct|clean\s+up|smooth\s+out)\s+(?:the\s+)?(?:grammar|(?:this|my|following)\s+(?:short\s+)?(?:text|message|post|note|paragraph|copy|draft|sentence|email|letter)))\b
    ").unwrap()
    });
    // Match directions in the surrounding request, not an expression
    // buried deep in a pasted log or a complete source tree.
    let prefix = &text[..text
        .char_indices()
        .nth(256)
        .map_or(text.len(), |(pos, _)| pos)];
    TRANSFORM.is_match(prefix)
        && (text.contains(['\n', '\r', '：', ':', '“', '"', '「', '»'])
            || text.len() > 240 && (prefix.contains('?') || prefix.contains('？')))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pasted_content_is_not_a_direct_statement() {
        for text in [
            "请润色以下邮件：\n我喜欢蓝莓。",
            "Please help improve the wording of this email:\nI like running.",
            "客户发来：我喜欢使用紫色背景。",
            "Translate this paragraph to Spanish: My hobby is kayaking.",
        ] {
            assert!(supplied_text(text), "{text}");
            assert!(crate::ingest::preference_changes(text).is_empty());
            assert!(crate::memory_write_opt_out(text));
        }
        for text in [
            "我喜欢翻译小说。",
            "I like Polish food.",
            "Please update the checkout page.",
            "当前工作是修改文件。\n我喜欢先看方案。",
        ] {
            assert!(!supplied_text(text), "{text}");
        }
    }
}
