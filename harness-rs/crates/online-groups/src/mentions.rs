//! Who a message @-names: the people it reaches, and the Agents a task is
//! handed to.
//!
//! Ported from the modules the renderer has the same copy of
//! (`online-group-mentions.ts` and `group-mentions.ts`), so that a message
//! reads the same on every instance: each one works the names out again
//! against its own copy of the roster, and a list that names somebody who is
//! not in the group would disagree with what the text plainly says.
//!
//! The TypeScript worked on UTF-16 code units. This works on characters. The
//! two agree because a name can never contain half of a character: where the
//! TypeScript cut one in half, what was left compared equal to nothing.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use crate::text::{is_js_space, trim};
use crate::types::{GroupRecord, Member, MemberKind, MentionableHuman, Message, MENTION_MAX};

/// Words that name every other person at once. `@所有人` is the one the
/// composer offers: it reaches people and nothing else.
pub(crate) const EVERYONE_TOKENS: [&str; 7] = [
    "all",
    "everyone",
    "所有人",
    "大家",
    "全组",
    "全员",
    "allpeople",
];

/// The same for Agents, where they also hand the message to every Agent.
const AGENT_ALL_TOKENS: [&str; 6] = ["all", "everyone", "全组", "全员", "全部agent", "所有agent"];

/// What the coordinator goes by when it is addressed without its name.
const DEFAULT_MENTIONS: [&str; 5] = ["主Agent", "主协调", "协调Agent", "coordinator", "mainagent"];

/// Taken out of a name before it is compared: the brackets and punctuation
/// that people put around an @-name.
const NOT_IN_A_NAME: &str = "【】[]（）(){}<>《》「」『』\"'“”‘’`~!?,.:;，。！？、：；";

/// Whitespace as JavaScript's `\s` sees it in a regular expression, which is
/// one character more than Unicode's (the byte-order mark) and one fewer
/// (NEL). A macro, because it is pasted into pattern literals.
macro_rules! js_space {
    () => {
        r"[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]"
    };
}

/// The characters of one name after everything is taken out of it, starting
/// empty. `leading` says whether the characters so far were all `@`.
struct TokenBuilder {
    token: String,
    leading: bool,
}

impl TokenBuilder {
    fn new() -> Self {
        Self {
            token: String::new(),
            leading: true,
        }
    }

    fn push(&mut self, c: char) {
        if self.leading {
            if c == '@' || c == '＠' {
                return;
            }
            self.leading = false;
        }
        if NOT_IN_A_NAME.contains(c) || is_js_space(c) {
            return;
        }
        self.token.extend(c.to_lowercase());
    }
}

/// A name as it is compared: without the `@`, without brackets or
/// punctuation, without spaces, and in lower case.
pub(crate) fn normalize_mention_token(value: &str) -> String {
    let mut builder = TokenBuilder::new();
    for c in value.chars() {
        builder.push(c);
    }
    // Trimming comes last in the original. Every space is gone by now, so
    // this is the byte-order mark at either end, if ever.
    trim(&builder.token).to_string()
}

fn utf16_len(value: &str) -> usize {
    value.chars().map(char::len_utf16).sum()
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Somebody who can be @-named in a message.
pub(crate) struct RoomMember<'a> {
    pub id: &'a str,
    pub name: &'a str,
    /// A second name, for a member whose own is shared in the group and so
    /// names it only together with the others that go by it.
    pub also_called: Option<&'a str>,
}

/// The brackets a name may be wrapped in, which are left out of it as it is
/// compared: each opening one with the one that closes it.
const BRACKETS: [(char, char); 9] = [
    ('【', '】'),
    ('[', ']'),
    ('（', '）'),
    ('(', ')'),
    ('{', '}'),
    ('<', '>'),
    ('《', '》'),
    ('「', '」'),
    ('『', '』'),
];

/// The opening bracket that `segment` leaves unclosed, if any: the one opened
/// last, as that is the one a closing bracket right after it would close.
/// Which closing bracket that is, is not asked: the other half is typed in
/// the other width as often as not.
fn bracket_left_open(segment: &[char]) -> Option<char> {
    for &c in segment.iter().rev() {
        if BRACKETS.iter().any(|(start, _)| *start == c) {
            return Some(c);
        }
        if is_closing(c) {
            return None;
        }
    }
    None
}

fn is_closing(c: char) -> bool {
    BRACKETS.iter().any(|(_, end)| *end == c)
}

/// Use the same names, aliases, boundaries and broadcast terms in an
/// in-process Agent room as when addressing Agents through an online group.
pub fn address_room<'a>(
    text: &str,
    members: impl IntoIterator<Item = (&'a str, &'a str)>,
    coordinator_id: &str,
) -> RoomAddress {
    let roster: Vec<_> = members
        .into_iter()
        .map(|(id, name)| RoomMember {
            id,
            name,
            also_called: None,
        })
        .collect();
    resolve_room_address(text, &roster, coordinator_id, &AGENT_ALL_TOKENS)
}

/// Who a message is addressed to, and what is left of it once the names are
/// taken out.
pub struct RoomAddress {
    /// In the order the text names them; of those that one name names
    /// together, in the order the roster has them.
    pub agent_ids: Vec<String>,
    /// The message with each `@name` replaced by a space.
    pub request: String,
    /// Whether the text @-named anybody at all.
    pub explicit: bool,
}

/// Reads the `@name`s at the start of the runs of text after an `@`.
///
/// The longest name is tried first, so that one name which begins with
/// another (`@Ana` and `@Analyst`) is told apart by the longer one winning
/// where it fits. A name is only taken when what follows it is not a letter
/// or digit of a longer word.
pub(crate) fn resolve_room_address(
    text: &str,
    members: &[RoomMember<'_>],
    default_agent_id: &str,
    all_tokens: &[&str],
) -> RoomAddress {
    // Each name maps to every member it names, in the order the roster has
    // them. Where two go by one name the text cannot tell them apart, and
    // leaving one out would be a guess: the name is taken to both.
    let mut by_token: Vec<(String, Vec<String>)> = Vec::new();
    for member in members {
        let mut names: Vec<&str> = vec![member.id, member.name];
        if member.id == default_agent_id {
            names.extend(DEFAULT_MENTIONS);
        }
        names.extend(member.also_called);
        for name in names {
            let token = normalize_mention_token(name);
            if token.is_empty() {
                continue;
            }
            match by_token.iter_mut().find(|(kept, _)| *kept == token) {
                Some((_, ids)) => {
                    if !ids.iter().any(|id| id == member.id) {
                        ids.push(member.id.to_string());
                    }
                }
                None => by_token.push((token, vec![member.id.to_string()])),
            }
        }
    }
    let mut tokens: Vec<String> = by_token.iter().map(|(token, _)| token.clone()).collect();
    for token in all_tokens {
        if !tokens.iter().any(|kept| kept == token) {
            tokens.push(token.to_string());
        }
    }
    // A stable sort, so names of a length keep the order the roster has them.
    tokens.sort_by_key(|token| std::cmp::Reverse(utf16_len(token)));
    let everyone: HashSet<&str> = all_tokens.iter().copied().collect();

    let chars: Vec<char> = text.chars().collect();
    let is_at = |c: char| c == '@' || c == '＠';
    // Where each match starts and ends, and the name it matched.
    let mut matches: Vec<(usize, usize, String)> = Vec::new();
    let mut from = 0;
    while let Some(offset) = chars[from..].iter().position(|c| is_at(*c)) {
        let start = from + offset;
        let end = chars[start + 1..]
            .iter()
            .position(|c| is_at(*c))
            .map_or(chars.len(), |next| start + 1 + next);
        from = end;
        // An `@` in the middle of a word, as in a mail address, names nobody.
        if start > 0 && is_word(chars[start - 1]) {
            continue;
        }
        let candidate = &chars[start + 1..end];
        'names: for token in &tokens {
            let token_len = utf16_len(token);
            let mut builder = TokenBuilder::new();
            for (index, c) in candidate.iter().enumerate() {
                builder.push(*c);
                // The name is read one character further each time round; past
                // the length of what it is compared with, nothing fits.
                if utf16_len(&builder.token) > token_len {
                    break;
                }
                if builder.token != *token {
                    continue;
                }
                // How much of the text after the `@` the name takes up.
                let mut taken = index + 1;
                let mut rest = &candidate[taken..];
                // A name followed by a letter, digit, `_` or `-` is the start
                // of a longer word.
                if rest.first().is_some_and(|c| is_word(*c) || *c == '-') {
                    continue;
                }
                // A bracket opened inside the name goes with the name when one
                // that closes it follows right after it. `@Ana）` after
                // `@（Ana` would be left with a closing bracket of its own in
                // what is handed over, and so would a name that says who it
                // belongs to (`@Codex CLI（Li Lei）`).
                if rest.first().is_some_and(|c| is_closing(*c))
                    && bracket_left_open(&candidate[..=index]).is_some()
                {
                    taken += 1;
                    rest = &rest[1..];
                }
                let delimiter = rest
                    .iter()
                    .take_while(|c| is_js_space(**c) || matches!(c, ':' | '：' | ',' | '，' | '、'))
                    .count();
                matches.push((start, start + 1 + taken + delimiter, token.clone()));
                break 'names;
            }
        }
    }

    let broadcast = matches
        .iter()
        .any(|(_, _, token)| everyone.contains(token.as_str()));
    let mut addressed: Vec<String> = Vec::new();
    for (_, _, token) in &matches {
        if let Some((_, named)) = by_token.iter().find(|(kept, _)| kept == token) {
            for id in named {
                if !addressed.contains(id) {
                    addressed.push(id.clone());
                }
            }
        }
    }
    // From the end, so that what is taken out does not move what is left.
    let mut request = chars.clone();
    for (start, end, _) in matches.iter().rev() {
        request.splice(start..end, [' ']);
    }
    let request: String = request.into_iter().collect();
    let request = if trim(&request).is_empty() {
        trim(text).to_string()
    } else {
        trim(&request).to_string()
    };
    let default_member = members
        .iter()
        .find(|member| member.id == default_agent_id)
        .or_else(|| members.first());
    let agent_ids = if broadcast {
        members.iter().map(|member| member.id.to_string()).collect()
    } else if !addressed.is_empty() {
        addressed
    } else {
        default_member
            .map(|member| vec![member.id.to_string()])
            .unwrap_or_default()
    };
    RoomAddress {
        agent_ids,
        request,
        explicit: !matches.is_empty(),
    }
}

/// The people a message @-names, by peer id. Whoever sends it is never among
/// them, however the text reads.
pub(crate) fn resolve_online_group_mentions(
    content: &str,
    humans: &[MentionableHuman],
    sender_peer_id: &str,
) -> Vec<String> {
    let others: Vec<&MentionableHuman> = humans
        .iter()
        .filter(|human| human.peer_id != sender_peer_id && !trim(&human.peer_name).is_empty())
        .collect();
    // Only the half-width `@` is looked for here, as it was: a name behind a
    // full-width one is left to the text.
    if others.is_empty() || !content.contains('@') {
        return Vec::new();
    }
    let names: Vec<RoomMember<'_>> = others
        .iter()
        .map(|human| RoomMember {
            id: &human.peer_id,
            name: &human.peer_name,
            also_called: None,
        })
        .collect();
    let address = resolve_room_address(content, &names, "", &EVERYONE_TOKENS);
    if !address.explicit {
        return Vec::new();
    }
    // In the order the roster has them. Two people who go by the same name
    // are both named by it: the text cannot tell them apart, so leaving one
    // out would be a guess.
    let named: HashSet<&str> = address.agent_ids.iter().map(String::as_str).collect();
    others
        .iter()
        .filter(|human| named.contains(human.peer_id.as_str()))
        .map(|human| human.peer_id.clone())
        .take(MENTION_MAX)
        .collect()
}

/// Whether a message names this person. The list the sender worked out
/// decides, and the text is read as well: the text is what everyone sees, and
/// a sender on an older version sends no list at all. `humans` is the roster
/// as this copy of the group has it.
pub(crate) fn online_group_message_mentions(
    message: &Message,
    me: &MentionableHuman,
    humans: &[MentionableHuman],
) -> bool {
    if message.kind == crate::types::MessageKind::System || message.sender_peer_id == me.peer_id {
        return false;
    }
    if message
        .mention_peer_ids
        .as_ref()
        .is_some_and(|named| named.contains(&me.peer_id))
    {
        return true;
    }
    resolve_online_group_mentions(&message.content, humans, &message.sender_peer_id)
        .contains(&me.peer_id)
}

/// What is kept of the list a message arriving from elsewhere claims: the
/// people in this group, each once, nothing more.
pub(crate) fn sanitize_online_group_mentions(
    value: &Value,
    member_peer_ids: &HashSet<String>,
) -> Vec<String> {
    let Value::Array(items) = value else {
        return Vec::new();
    };
    let mut kept: Vec<String> = Vec::new();
    for item in items {
        let Value::String(peer_id) = item else {
            continue;
        };
        if !member_peer_ids.contains(peer_id) || kept.contains(peer_id) {
            continue;
        }
        kept.push(peer_id.clone());
        if kept.len() >= MENTION_MAX {
            break;
        }
    }
    kept
}

/// The forms of words that tell an Agent who to be instead of what to do.
/// They belong in the prompt the Agent already runs with, and a handoff that
/// opens with them says nothing.
const HANDOFF_PATTERNS: [&str; 5] = [
    concat!(
        r"(?i)(?:请|请你|请务必)?",
        js_space!(),
        r"*以[^。\n]{0,80}?(?:本人|专家|agent|助手|角色)?",
        r"(?:的)?身份[^。\n]{0,80}?(?:回复|发言|问候|介绍|面向用户)[^。\n]*[。.]?"
    ),
    concat!(
        r"(?i)(?:可|可以|并|并且)?",
        js_space!(),
        r"*(?:简单)?(?:说明|介绍)(?:一下)?(?:你的|自己的)?(?:专家)?身份[^。\n]*[。.]?"
    ),
    r"(?i)(?:回复|发送|给出)(?:一句)?[^。\n]{0,40}?问候[^。\n]*[。.]?",
    concat!(
        r"(?i)(?:由你本人发言|不要代[^。\n]{0,20}协调人发言|不虚构任何工作成果|不要虚构[^。\n]{0,20}成果|",
        r"不展开无关建议)[^。\n]*[。.]?"
    ),
    concat!(
        r"(?i)(?:验收标准|acceptance criteria)",
        js_space!(),
        r"*[:：][^。\n]*(?:问候|自我介绍|本人发言|虚构|无关建议)[^。\n]*[。.]?"
    ),
];

fn handoff_patterns() -> &'static Option<Vec<Regex>> {
    static PATTERNS: OnceLock<Option<Vec<Regex>>> = OnceLock::new();
    // Compiled once for the life of the process. These are this crate's own
    // words, not anybody's input, so they compile; should one not, the task
    // is handed over as written rather than the process taken down.
    PATTERNS.get_or_init(|| {
        HANDOFF_PATTERNS
            .iter()
            .map(|pattern| Regex::new(pattern))
            .collect::<Result<Vec<_>, _>>()
            .ok()
    })
}

/// Takes the role, greeting and delivery-style instructions out of a handoff,
/// leaving the task.
pub(crate) fn strip_redundant_handoff_instructions(value: &str) -> String {
    let mut result = value.to_string();
    if let Some(patterns) = handoff_patterns() {
        for pattern in patterns {
            result = pattern.replace_all(&result, "").into_owned();
        }
    }
    let mut tidied = String::with_capacity(result.len());
    let mut newlines = 0usize;
    for c in result.chars() {
        if c == '\n' {
            newlines += 1;
            if newlines >= 3 {
                continue;
            }
        } else {
            newlines = 0;
        }
        tidied.push(c);
    }
    // Spaces and tabs at the end of a line go with the line end in sight.
    let mut unwrapped = String::with_capacity(tidied.len());
    let mut blanks = 0usize;
    for c in tidied.chars() {
        if c == ' ' || c == '\t' {
            blanks += 1;
            continue;
        }
        if c != '\n' {
            unwrapped.push_str(&" ".repeat(blanks));
        }
        blanks = 0;
        unwrapped.push(c);
    }
    unwrapped.push_str(&" ".repeat(blanks));
    let leading = |c: char| is_js_space(c) || matches!(c, '；' | ';' | '，' | ',' | '。');
    trim(unwrapped.trim_start_matches(leading)).to_string()
}

/// What an Agent is called in the group: the name its owner gave it when
/// putting it in, else the name it has on its owner's machine.
pub(crate) fn agent_called(member: &Member) -> &str {
    member
        .agent_name
        .as_deref()
        .filter(|name| !name.is_empty())
        .unwrap_or(&member.role)
}

/// For each of `agents`, in the same order, what names it alone where its
/// name is shared: the name, then its owner's name in brackets after it
/// (`Codex CLI（Li Lei）`). `None` where its name is its own alone, or where
/// its owner goes by no name.
///
/// A name given to an Agent when it is put in is refused if the group goes by
/// it already (`Shared::add_agent`), so this is for what was left by windows
/// that could not give one, and for Agents that go by the name they have on
/// their owner's machine. The form is the renderer's as well, for the list an
/// `@` opens (`sidebar-state.ts`).
pub(crate) fn named_alone(agents: &[&Member]) -> Vec<Option<String>> {
    let mut by_name: HashMap<String, usize> = HashMap::new();
    for member in agents {
        *by_name
            .entry(normalize_mention_token(agent_called(member)))
            .or_default() += 1;
    }
    agents
        .iter()
        .map(|member| {
            let shared = by_name
                .get(&normalize_mention_token(agent_called(member)))
                .is_some_and(|count| *count > 1);
            let owner = trim(&member.peer_name);
            (shared && !owner.is_empty()).then(|| format!("{}（{owner}）", agent_called(member)))
        })
        .collect()
}

/// The member already going by `name`, compared the way an `@` compares
/// names: alike whatever the case, the spaces and the brackets. The member
/// whose id is `but` is left out, for an Agent put in again under a name it
/// has already.
pub(crate) fn member_called<'a>(
    group: &'a GroupRecord,
    name: &str,
    but: &str,
) -> Option<&'a Member> {
    let token = normalize_mention_token(name);
    if token.is_empty() {
        return None;
    }
    group.members.iter().find(|member| {
        member.id != but
            && normalize_mention_token(match member.kind {
                MemberKind::Human => &member.peer_name,
                MemberKind::Agent => agent_called(member),
            }) == token
    })
}

/// The Agents a message @-names, and the task it hands them.
///
/// The task is the message with the names taken out and the role-play
/// instructions stripped; when nothing is left of that, the message as it
/// was.
pub(crate) fn resolve_agent_mentions(content: &str, group: &GroupRecord) -> (Vec<Member>, String) {
    let agents: Vec<&Member> = group
        .members
        .iter()
        .filter(|member| member.kind == MemberKind::Agent)
        .collect();
    if agents.is_empty() || !content.contains('@') {
        return (Vec::new(), String::new());
    }
    // A name several Agents go by names them all; each of them can also be
    // named alone, by its owner.
    let alone = named_alone(&agents);
    let names: Vec<RoomMember<'_>> = agents
        .iter()
        .zip(&alone)
        .map(|(member, alone)| RoomMember {
            id: &member.id,
            name: agent_called(member),
            also_called: alone.as_deref(),
        })
        .collect();
    let address = resolve_room_address(content, &names, "", &AGENT_ALL_TOKENS);
    if !address.explicit || address.agent_ids.is_empty() {
        return (Vec::new(), String::new());
    }
    let targets = agents
        .into_iter()
        .filter(|member| address.agent_ids.contains(&member.id))
        .cloned()
        .collect();
    let request = trim(&address.request);
    let task = match strip_redundant_handoff_instructions(request) {
        stripped if !stripped.is_empty() => stripped,
        _ if !request.is_empty() => request.to_string(),
        _ => trim(content).to_string(),
    };
    (targets, task)
}
