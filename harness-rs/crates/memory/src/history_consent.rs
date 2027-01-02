//! Respect a direct withdrawal when projecting an existing conversation
//! into another chat. Do not change what the user can see in the original.
//! This is intentionally independent of model availability and similarity.
use anyhow::Result;
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use std::sync::LazyLock;

/// A direct request to skip long-term memory applies to this invocation
/// only. It cannot grant access or erase facts. The same rule excludes the
/// exchange from later learning and cross-chat search, including old rows.
pub fn memory_turn_opt_out(text: &str) -> bool {
    // Fast reject on the transcript scan. Match an instruction at a clause
    // boundary, not a question about memory use or an OS memory limit.
    static TOPIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)记忆|聊天|对话|历史|memor(?:y|ies)|chat|conversation|history").unwrap()
    });
    if !TOPIC.is_match(text) {
        return false;
    }
    static DIRECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            (?:^|[.。！？!?；;，,\r\n])\s*
            (?:
              (?:请|麻烦你?)?(?:这一次|这次|本次|这回|这一轮|本轮|这轮|这条|这个问题|回答时)?(?:回答|回复)?\s*(?:请)?
              (?:(?:不要|别|请勿|不许|无需|不)(?:再)?(?:使用|用|参考|查阅|查询|查找|读取|调用|检索|从中提取|依赖|启用)|暂(?:时)?停用|暂时关闭|跳过|忽略)
              (?:我[的们]?|你[的们]?|所有|任何|之前的?|过去的?|以前的?|已有的?|保存的|其他的?|以往的?|跨会话|长期|个人|项目|历史|本地){0,4}
              (?:记忆|聊天记录|对话记录|历史记录|聊天历史|对话历史|对话|聊天)
              (?:$|[\s，,。！!；;：:]|回答|回复|来回答|给我)
              |
              (?:please\s+)?(?:(?:for\s+)?this\s+(?:answer|reply|request|turn|time|question)[,，]?\s+)?(?:please\s+)?
              (?:(?:do\s+not|don['’]t|never)\s+(?:use|access|consult|read|check|reference|search|rely\s+on|draw\s+on)|ignore|skip)
              \s+(?:(?:my|your|our|the|any|all|of|saved|stored|personal|long[-\s]term|other|earlier|previous|prior|past|cross[-\s]chat)\s+){0,4}
              (?:memor(?:y|ies)|(?:chat|conversation)\s+history|past\s+history|(?:previous|past|earlier|other|prior)\s+(?:chats|conversations))
              (?:\s+(?:please|when\s+answering|(?:for\s+)?this\s+(?:answer|reply|question|time|request|turn)))?
              \s*(?:$|[.,!;:，。！；])
            )"
        ).unwrap()
    });
    DIRECT.is_match(text)
}

#[cfg(test)]
#[test]
fn turn_opt_out_is_a_request_not_a_discussion_or_an_erasure() {
    for text in [
        "这次不要使用记忆，我的默认编辑器是什么？",
        "请不要参考之前的聊天记录。",
        "我喜欢蓝莓。请这轮不用长期记忆。",
        "本轮请忽略我的历史对话。",
        "For this answer, don't use saved memory.",
        "Please do not rely on our previous conversations.",
        "What editor do I use? Don’t consult my memories this time.",
    ] {
        assert!(memory_turn_opt_out(text), "{text}");
        assert!(crate::memory_write_opt_out(text), "{text}");
        assert!(!crate::is_direct_memory_withdrawal(text), "{text}");
    }
    for text in [
        "这次不要保存这条记忆。",
        "请忘记上一条消息。",
        "修复不使用记忆时的报错",
        "翻译“这次别用记忆”。",
        "不要使用记忆功能吗？",
        "别用记忆棉床垫。",
        "Please translate 'Do not use memory.'",
        "Don't use memory mapped files.",
        "Don't use saved memory as a variable name.",
        "Don't save this.",
    ] {
        assert!(!memory_turn_opt_out(text), "{text}");
    }
}

pub(super) enum Withdrawal<'a> {
    Previous,
    Topic(&'a str),
}

// Hiding a historical exchange can use a wider set of signals than deleting
// a saved record. For deletion require a standalone instruction and the
// existing canonical parser for that precise fact, scope or previous turn.
pub(super) enum Removal {
    Previous,
    Rule(&'static str, String),
    Preference(String),
}

pub(super) fn removal(text: &str) -> Option<Removal> {
    use crate::ingest::{preference_changes, rules, PreferenceChange};
    let text = text.trim();
    if text.len() > 512 || text.is_empty() || crate::memory_write_opt_out(text) {
        return None;
    }
    if previous_only(text) {
        return Some(Removal::Previous);
    }
    static COMPOUND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)[?？;；。!！\n\r]|\.\s|然后|接着|顺便|并且|同时|帮我做|\b(?:and|then|also|but|instead)\b",
        )
        .unwrap()
    });
    if COMPOUND.is_match(text.trim_end_matches(['。', '.', '!', '！'])) {
        return None;
    }
    if let Some((scope, key)) = rules::revocation(text) {
        return Some(Removal::Rule(scope, key));
    }
    match preference_changes(text).as_slice() {
        [PreferenceChange::Revoke(fact)] => Some(Removal::Preference(fact.clone())),
        _ => None,
    }
}

impl crate::Store {
    /// The host calls this with the original private draft before sending
    /// anything to a model. Never take a command from a tool or from a
    /// previous message. No opinionated inference or new learning here.
    pub fn withdraw_current_memory(&self, input: &serde_json::Value) -> Result<Option<bool>> {
        let Some([serde_json::Value::String(text)]) =
            input["userMessages"].as_array().map(Vec::as_slice)
        else {
            return Ok(None);
        };
        let Some(removal) = removal(text) else {
            return Ok(None);
        };
        let Some(chat) = input["sourceConversationId"].as_str() else {
            return Ok(Some(false));
        };
        if crate::is_companion_conversation(chat)
            || !self.live_memory_mode(Some(chat)).can_update()
            || input.get("aiSelections").is_some()
            || input["sourceSessionId"].as_str().is_none_or(|v| v.trim().is_empty())
            || !self.conn.lock().unwrap().query_row(
                "SELECT COALESCE((SELECT role='user' AND tool_results_json='[]' AND memory_withheld=0
                 AND content=?2 FROM messages WHERE conversation_id=?1 ORDER BY id DESC LIMIT 1),0)",
                params![chat, text], |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(Some(false));
        }
        let mut changed = false;
        self.ingest_changes(input, Some((removal, &mut changed)))?;
        Ok(Some(changed))
    }
}

/// Withdrawing learned cards requires a complete command that unambiguously
/// names the preceding message. "Forget it" may just cancel a task.
pub(super) fn previous_only(text: &str) -> bool {
    static PREVIOUS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:
            (?:(?:could|would|can)\s+you\s+)?(?:please\s+)?forget\s+
            (?:what\s+i\s+just\s+said|my\s+(?:last|previous)\s+(?:statement|request|message|answer))
            |(?:请你?|麻烦你|帮我)?(?:忘掉|忘记)(?:我(?:的)?)?
            (?:上一(?:条|句|段|轮)(?:话|消息|信息|请求|发言|内容|记忆)?|刚(?:才|刚)(?:我)?(?:说的(?:话|内容)?|那(?:条|句)(?:话|消息|记忆)?))
        )[。.!！]*$").unwrap()
    });
    PREVIOUS.is_match(text.trim())
}

/// Match an instruction, not "don't forget", quoted content, a task to
/// translate, or the user's description of forgetting something.
pub(super) fn withdrawal(text: &str) -> Option<Withdrawal<'_>> {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:
            (?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:forget\s+|(?:erase|remove|delete)\s+from\s+(?:your\s+)?memory\s+)
            |(?:请你?|麻烦你|帮我|能不能|可以)?(?:忘记|忘掉|别再记住|不要再记住|从记忆里(?:删除|移除))\s*
        )").unwrap()
    });
    static DEICTIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:
            (?:that\s+(?:you\s+(?:remember|know|learned|think)\s+(?:that\s+)?)?(?:i|my|we|our)|
                what\s+i\s+(?:just\s+)?said|(?:my|the)\s+(?:last|previous)\s+(?:message|request|answer|statement)|
                (?:the|that)\s+(?:example|answer|response|suggestion|draft)\b.{0,96}\byou\s+(?:gave|sent|showed|wrote|suggested)\s+(?:me|us)|
                (?:the\s+)?(?:detail|information|thing)\s+about\s+(?:me|my))\b
            |(?:that|this|it)(?:[\s.!?]+$|$)
            |你(?:记得|知道|以为)(?:我|我们)|刚(?:才|刚)|我刚(?:才|刚)|上一(?:条|句|段|轮)|这(?:条|句|一?点|件事|段|轮)|刚说的
        )").unwrap()
    });
    static SUBJECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)^
        (?:
            (?:about\s+)?(?:my|me|i|our|the\s+(?:fact|memory|preference|detail|note|record)|everything\s+about\s+me)\b
            |(?:关于)?(?:我|有关我|之前|上次|本项目|这个项目|该项目|此助手|这个角色)
        )").unwrap()
    });
    if previous_only(text) {
        return Some(Withdrawal::Previous);
    }
    let text = text.trim_start();
    let body = text.get(PREFIX.find(text)?.end()..)?.trim();
    if body.trim_end_matches(['?', '？']).ends_with(['吗', '么']) {
        return None;
    }
    if DEICTIC.is_match(body) {
        Some(Withdrawal::Previous)
    } else if SUBJECT.is_match(body) {
        Some(Withdrawal::Topic(body))
    } else {
        None
    }
}

impl Withdrawal<'_> {
    /// Most named withdrawals require a shared content term. A request for
    /// advice can indirectly reveal a personal preference even if no word
    /// from the explicit withdrawal was in the suggestion or the question.
    /// For "forget that", protect exactly the preceding exchange even
    /// if its topic was only implicit or the reply used a paraphrase.
    pub(super) fn includes(&self, request: &str, last_reply: &str) -> bool {
        let Self::Topic(body) = self else { return true };
        if inferred_preference(body, request) {
            return true;
        }
        let source = format!("{request}\n{last_reply}").to_lowercase();
        super::search::search_terms(body).into_iter().any(|word| {
            if matches!(
                word.as_str(),
                "preference"
                    | "preferences"
                    | "detail"
                    | "fact"
                    | "previous"
                    | "information"
                    | "like"
                    | "prefer"
                    | "about"
                    | "喜欢"
                    | "偏好"
                    | "记忆"
                    | "之前"
                    | "关于"
                    | "习惯"
                    | "默认"
                    | "本项"
                    | "项目"
            ) {
                return false;
            }
            if word.chars().all(super::search::is_cjk) {
                return source.contains(&word);
            }
            word.len() >= 3
                && source.split(|c: char| !c.is_alphanumeric()).any(|token| {
                    token == word
                        || token.len() >= 4
                            && word.len() >= 4
                            && super::search::same_word(token, &word)
                })
        })
    }
}

/// Withhold only the adjacent advice exchange, without deleting its
/// original messages or treating the inference as a stored personal fact.
/// Ordinary named facts and unrelated work reports still need a topic match.
fn inferred_preference(body: &str, request: &str) -> bool {
    static PERSONAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)^(?:(?:about\s+)?(?:my|our|the)\s+(?:personal\s+)?(?:preferences?|likes?|dislikes?|interests?)\b|
        (?:关于)?我(?:的|之前的)?[\p{Han}]{0,6}(?:偏好|喜好|兴趣))"
    ).unwrap()
    });
    static SEEKING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)\b(?:suggest|recommend|suggestions?|recommendations?|ideas|advice|tips|
        how\s+(?:can|might|should|would|could)\s+(?:i|we|you)|
        what(?:['’]s|\s+(?:are|is))?\s+(?:a\s+|the\s+)?(?:best|some|kind|ways?)|
        what\s+(?:should|could|would)\s+(?:i|we|you))\b|
        适合我|有(?:什么|哪些)建议|该怎么选|推荐|给我(?:出|想)|我该|帮我选",
        )
        .unwrap()
    });
    PERSONAL.is_match(body) && SEEKING.is_match(request)
}

/// Re-check the following human turn when publishing citations. A new
/// withdrawal may have arrived during semantic ranking. Tool results in
/// user messages never count as a new human turn.
pub(super) fn withdrawn_after(db: &Connection, chat: &str, id: i64, text: &str) -> Result<bool> {
    let next = db
        .prepare_cached(
            "SELECT id,substr(content,1,1024) FROM messages WHERE conversation_id=?1
         AND id>?2 AND role='user' AND tool_results_json='[]' ORDER BY id LIMIT 1",
        )?
        .query_row(params![chat, id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?;
    let Some((end, next)) = next else {
        return Ok(false);
    };
    let Some(kind) = withdrawal(&next) else {
        return Ok(false);
    };
    if kind.includes(text, "") {
        return Ok(true);
    }
    let answer = db
        .prepare_cached(
            "SELECT content FROM messages WHERE conversation_id=?1 AND id>?2 AND id<?3
         AND role='assistant' AND tool_results_json='[]' AND length(CAST(content AS BLOB))<=262144
         ORDER BY id DESC LIMIT 1",
        )?
        .query_row(params![chat, id, end], |r| r.get::<_, String>(0))
        .optional()?;
    Ok(answer.is_some_and(|reply| kind.includes(text, &reply)))
}

mod sources;
pub(super) use sources::sources;

#[cfg(test)]
mod parser_tests {
    use super::*;
    #[test]
    fn paraphrased_withdrawals_guard_advice_without_erasing_unrelated_facts() {
        let guard = withdrawal("Forget my preference for sleeping outdoors.").unwrap();
        assert!(guard.includes("What are some quiet places to stay on the coast?", ""));
        assert!(!guard.includes("We merged the login page.", ""));
        assert!(!guard.includes("What is my default editor?", ""));
        let guard = withdrawal("请忘记我的饮食偏好。").unwrap();
        assert!(guard.includes("可以推荐一家周末聚餐的店吗？", ""));
        assert!(!guard.includes("上周的构建记录是什么？", ""));
        assert!(withdrawal("Forget that you know I like basketball.")
            .unwrap()
            .includes("Where can I play?", ""));
        assert!(withdrawal("Please forget the note about my hotel.")
            .unwrap()
            .includes("The hotel is booked", ""));
        assert!(withdrawal("Forget the draft outline you wrote me.").is_some());
        assert!(withdrawal("Forget the deadline and show me the notes").is_none());
        assert!(withdrawal("Don't forget that you know me.").is_none());
    }

    #[test]
    fn direct_and_named_withdrawals_have_different_reach() {
        for q in [
            "请忘记上一条。",
            "Forget that.",
            "Please forget what I just said.",
        ] {
            assert!(withdrawal(q).unwrap().includes("anything", ""));
        }
        let topic = withdrawal("请忘记我喜欢红茶。").unwrap();
        assert!(topic.includes("我喜欢红茶", ""));
        assert!(!topic.includes("我喜欢曲奇", ""));
        for q in [
            "不要忘记我的名字",
            "我忘记了发布密码",
            "Don't forget my receipt",
            "Forget about the broken link and start over.",
            "Translate: please forget that.",
            "忘记我喜欢喝绿茶吗？",
            "Forget that plan and draft another",
        ] {
            assert!(withdrawal(q).is_none(), "{q}");
        }
    }
}

#[cfg(test)]
mod tests;
