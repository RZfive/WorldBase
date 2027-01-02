//! Automatic background selection for saved reference notes.
//! A brief body mention in a different note is weak when another note
//! names the subject. Explicit searches retain their full candidate set.
use super::{is_cjk, ranking::stem, search_terms, WorkspaceMemoryEntry as Entry};
use crate::local_model::Similarity;
mod labels;
pub(super) use labels::recover;
use std::collections::{HashMap, HashSet};

fn background(e: &Entry) -> bool {
    e.memory_type == "knowledge"
        && !e.pinned
        && !e.tags.iter().any(|t| {
            matches!(
                t.as_str(),
                "checkpoint" | "workflow" | "default" | "communication" | "preference"
            )
        })
}

// Some imported notes repeat the heading as the first words of the body.
// Treat a status immediately after that complete heading like one on a new
// line. Never skip past arbitrary text to search for a declaration.
fn after_heading(e: &Entry) -> &str {
    e.summary
        .strip_prefix(e.title.trim())
        .filter(|s| s.starts_with([' ', '\n', '\t', ':', '：']))
        .map(|s| s.trim_start_matches([' ', '\n', '\t', ':', '：']))
        .unwrap_or(&e.summary)
}

/// A proposal with no decision may be useful when the user asks for
/// alternatives or history. It must not silently become a standing rule.
pub fn is_open_reference(e: &Entry) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;
    static MARK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:^|[。！？.!?\n;；])\s*(?:",
            r"(?:status\s*[:：]\s*)?(?:unconfirmed|undecided|not (?:yet )?decided|pending (?:approval|confirmation)|open question)|",
            r"(?:(?:记录)?状态\s*[:：]\s*)?(?:尚未决定|未决定|待确认|待审批|待定|仅供讨论|未决问题))",
            r"(?:\s*$|\s*[,.;:!?，。；：！？—\n])"
        )).unwrap()
    });
    e.memory_type == "knowledge"
        && (e.tags.iter().any(|tag| {
            matches!(
                tag.trim().to_ascii_lowercase().as_str(),
                "open_question"
                    | "open-question"
                    | "unconfirmed"
                    | "pending-confirmation"
                    | "待确认"
                    | "未决问题"
                    | "仅供讨论"
            )
        }) || MARK.is_match(&e.title)
            || MARK.is_match(after_heading(e))
            || e.details.as_deref().is_some_and(|s| MARK.is_match(s)))
}

fn reviewing_options(query: &str) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;
    static INTENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:pending|proposals?|open (?:questions?|issues?|decisions?)|",
            r"unconfirmed|undecided|unresolved|alternatives?|weighing|decid(?:e|ed|ing)|",
            r"(?:make|reach) (?:a |the )?decision|considering)\b|待定|待确认|没定|未定|未决|",
            r"尚未|还没决定|待审批|提案|备选|候选|讨论过|有定论|决定了|定下来|有结论|哪种方案"
        ))
        .unwrap()
    });
    INTENT.is_match(query)
}

/// Do not present explicitly retired reference material as current context.
/// This is a read-time filter, never a change to the user's stored note.
/// An explicit search does not go through it. Do not infer retirement just
/// from age, an advisory against an old practice, or a newer similar note.
pub fn filter_reference_background(query: &str, entries: &mut Vec<Entry>) {
    use regex::Regex;
    use std::sync::LazyLock;

    static HISTORY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:history|historical|archived|archives|obsolete|superseded|originally|original|",
            r"previous(?:ly)?|former(?:ly)?|earlier|old|retired|used to|in the past|",
            r"(?:what|where|which|how|when|who) (?:was|were|did))\b",
            r"|历史|归档|曾经|原来|原先|以前|之前|过去|当时|旧版|老版本|旧方案|",
            r"变更记录|演变|沿革|追溯|当初"
        ))
        .unwrap()
    });
    static MARK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:^|[。！？.!?\n;；])\s*(?:",
            r"\[(?:archived|superseded|retired)\]|【(?:已归档|已作废|已被替代)】|",
            r"(?:(?:status\s*[:：]\s*(?:archived|superseded|retired)|",
            r"(?:for )?(?:historical|archival) (?:record|reference|purposes) only|",
            r"(?:本条|记录)?状态\s*[:：]\s*(?:已归档|已作废|已被替代)|",
            r"仅(?:作|供|作为)历史(?:记录|参考|存档)|仅供存档)",
            r"(?:\s*$|\s*[,.;:!?，。；：！？—\n])))"
        ))
        .unwrap()
    });
    super::recommendations::filter_incidental(query, entries);
    if !entries.iter().any(background) || HISTORY.is_match(query) {
        return;
    }
    let reviewing = reviewing_options(query);
    entries.retain(|e| {
        !background(e)
            || ((reviewing || !is_open_reference(e))
                && !(e.tags.iter().any(|t| {
                    matches!(
                        t.trim().to_ascii_lowercase().as_str(),
                        "archived"
                            | "superseded"
                            | "history-only"
                            | "已归档"
                            | "已作废"
                            | "仅供历史参考"
                    )
                }) || MARK.is_match(&e.title)
                    || MARK.is_match(after_heading(e))
                    || e.details.as_deref().is_some_and(|d| MARK.is_match(d))))
    });
}

fn topical(w: &str) -> bool {
    !matches!(
        w,
        "using"
            | "over"
            | "if"
            | "while"
            | "through"
            | "though"
            | "via"
            | "vs"
            | "whether"
            | "off"
            | "back"
            | "out"
            | "up"
            | "again"
            | "against"
            | "still"
            | "too"
            | "even"
            | "let"
            | "use"
            | "used"
            | "want"
            | "prefer"
            | "preferred"
            | "prefers"
            | "suggest"
            | "recommend"
            | "need"
            | "make"
            | "work"
            | "project"
            | "current"
            | "existing"
            | "looking"
            | "trying"
            | "best"
            | "good"
            | "here"
            | "these"
            | "those"
            | "way"
            | "something"
            | "like"
            | "just"
            | "also"
            | "more"
            | "each"
            | "now"
            | "really"
            | "else"
            | "one"
            | "other"
            | "would"
            | "项目"
            | "这个"
            | "哪个"
            | "一个"
            | "当前"
            | "现在"
            | "需要"
            | "怎么"
            | "如何"
            | "使用"
            | "我们"
            | "之前"
            | "可以"
            | "还是"
            | "已经"
            | "应该"
            | "建议"
            | "喜欢"
            | "偏好"
            | "推荐"
            | "是否"
            | "知道"
            | "默认"
            | "目前"
    )
}

struct Text {
    words: HashSet<String>,
    text: String,
}

impl Text {
    fn new(s: &str) -> Self {
        let text = s.to_lowercase();
        let words = text
            .split(|c: char| !c.is_alphanumeric() || is_cjk(c))
            .filter(|w| !w.is_empty())
            .map(|s| stem(s).to_owned())
            .collect();
        Self { words, text }
    }
    fn includes_label(&self, raw: &str) -> bool {
        let label = raw.trim().to_lowercase();
        if label.len() < 2 {
            return false;
        }
        // An isolated plural alias also identifies the singular subject.
        // Do not treat stemming in arbitrary compounds as an exact label.
        if label.len() >= 5
            && label.bytes().all(|b| b.is_ascii_alphabetic())
            && !["ss", "is", "us"].iter().any(|s| label.ends_with(s))
        {
            if let Some(singular) = label.strip_suffix('s') {
                if self
                    .text
                    .split(|c: char| !c.is_alphanumeric() || is_cjk(c))
                    .any(|s| s == singular)
                {
                    return true;
                }
            }
        }
        self.contains_phrase(&label)
    }

    fn contains_phrase(&self, label: &str) -> bool {
        // A token in a long alias and the whole alias are different signals.
        // Chinese labels need no whitespace around them.
        let boundary = |ch: char| !ch.is_alphanumeric() || is_cjk(ch);
        self.text.match_indices(label).any(|(i, _)| {
            self.text[..i].chars().next_back().is_none_or(boundary)
                && self.text[i + label.len()..]
                    .chars()
                    .next()
                    .is_none_or(boundary)
        })
    }

    // A request verb can overlap a noun in unrelated prose ("how do I
    // structure...", "the directory structure"). This is weak evidence
    // only when it is the *only* match, never for explicit label lookups.
    fn action(&self, term: &str) -> bool {
        if !term.bytes().all(|c| c.is_ascii_alphabetic()) {
            return false;
        }
        let mut prev = "";
        let mut earlier = "";
        for word in self
            .text
            .split(|c: char| !c.is_alphanumeric())
            .filter(|s| !s.is_empty())
        {
            if word == term
                && (prev == "please"
                    || (matches!(prev, "i" | "we" | "you")
                        && matches!(
                            earlier,
                            "do" | "should" | "would" | "can" | "could" | "will"
                        )))
            {
                return true;
            }
            earlier = prev;
            prev = word;
        }
        false
    }

    fn contains(&self, term: &str) -> bool {
        if term.chars().any(is_cjk) {
            term.chars().count() > 1 && self.text.contains(term)
        } else {
            self.words.contains(stem(term))
        }
    }
}

pub(super) fn focus(query: &str, entries: &mut Vec<Entry>, semantic: &HashMap<String, Similarity>) {
    if !entries.iter().any(background) {
        return;
    }
    // In a concrete choice or recommendation the subject carries the
    // signal. A shared verb alone must not pull in unrelated preferences.
    let terms: Vec<_> = search_terms(query)
        .into_iter()
        .filter(|w| topical(w))
        .collect();
    // Nothing to disambiguate for direct lookups of generic labels.
    if terms.is_empty() {
        return;
    }
    let request = Text::new(query);
    let mut strongest = vec![0.0_f32; terms.len()];
    let mut peak = 0.0_f32;
    let mut has_label = false;
    let mut has_complete = false;
    let mut signals = HashMap::new();
    for e in entries.iter().filter(|e| background(e)) {
        let title = Text::new(&e.title);
        let aliases = Text::new(&e.tags.join(" "));
        let explicit = Text::new(
            &std::iter::once(&e.title)
                .chain(&e.tags)
                .filter(|label| request.includes_label(label))
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(" "),
        );
        let body = Text::new(&format!(
            "{} {}",
            e.summary,
            e.details.as_deref().unwrap_or("")
        ));
        let mut score = 0.0_f32;
        let mut matched = Vec::new();
        let mut named = false;
        for (i, term) in terms.iter().enumerate() {
            let weight = if explicit.contains(term) {
                named = true;
                has_complete = true;
                5.0
            } else if title.contains(term) {
                named = true;
                3.0
            } else if aliases.contains(term) || body.contains(term) {
                1.0
            } else {
                continue;
            };
            matched.push((i, weight));
            score += weight;
        }
        has_label |= named;
        // Compare candidates for each subject separately. Other topics
        // mentioned in a long note must not outweigh an explicit alias.
        for &(i, weight) in &matched {
            strongest[i] = strongest[i].max(weight * score);
        }
        let similarity = semantic.get(&e.id).map_or(0.0, |s| s.score);
        peak = peak.max(similarity);
        signals.insert(e.id.clone(), (score, matched, similarity, named));
    }
    entries.retain(|e| {
        let Some((score, matched, similarity, named)) = signals.get(&e.id) else {
            return true;
        };
        if *similarity >= 0.5_f32.max(peak - 0.07)
            || semantic.get(&e.id).is_some_and(|s| s.recommended)
        {
            return true;
        }
        // Isolated body words should not pull in an unrelated project
        // detail alongside a clearly named subject. Two separate clues or
        // a strong local semantic match can still support such a note.
        if let &[(i, weight)] = matched.as_slice() {
            let term = &terms[i];
            if weight < 5.0 && terms.len() > 1 && request.action(term) {
                return false;
            }
            // A stem ("handling") in a different title is not on a par
            // with a named tool ("how will X handle ...?").
            if weight == 3.0 && has_complete && !Text::new(&e.title).contains_phrase(term) {
                return false;
            }
        }
        if !named && matched.len() == 1 {
            let term = &terms[matched[0].0];
            if has_label
                || matches!(
                    term.as_str(),
                    "go" | "open"
                        | "doing"
                        | "mode"
                        | "question"
                        | "questions"
                        | "preference"
                        | "preferences"
                        | "choice"
                        | "choices"
                        | "方式"
                        | "问题"
                        | "打开"
                        | "处理"
                )
            {
                return false;
            }
            // Stemming can conflate a topic ("writing") with an
            // unrelated action ("writes tests"). An inflection is useful
            // as a second clue but weak on its own in a long request.
            if terms.len() > 1
                && term.ends_with("ing")
                && !e.summary.to_lowercase().contains(term)
                && !e
                    .details
                    .as_ref()
                    .is_some_and(|d| d.to_lowercase().contains(term))
            {
                return false;
            }
        }
        // Keep independent subjects of a compound request. A very
        // strong first result must not suppress the second topic.
        let mut independent = matched
            .iter()
            .filter(|&&(i, weight)| *score * weight >= 0.75 * strongest[i]);
        // Shared body words do not count as extra corroboration if
        // another note is a direct match for that concept.
        independent
            .nth(usize::from(!named && has_complete))
            .is_some()
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn note(id: &str, title: &str, summary: &str) -> Entry {
        serde_json::from_value(json!({"id":id,"title":title,"summary":summary,
            "scopeType":"project","scopeId":"p","memoryType":"knowledge"}))
        .unwrap()
    }

    #[test]
    fn specific_topics_win_over_mentions_without_collapsing_a_comparison() {
        let a = note(
            "1",
            "Workspace permissions",
            "Do not follow an external symlink.",
        );
        let b = note(
            "2",
            "Backups",
            "Copy the workspace after the nightly tests.",
        );
        let c = note("3", "License renewal", "Remind the owner by email.");
        let mut entries = vec![a, b, c];
        focus(
            "Check workspace permissions and license renewal",
            &mut entries,
            &HashMap::new(),
        );
        assert_eq!(
            entries.into_iter().map(|e| e.id).collect::<Vec<_>>(),
            ["1", "3"]
        );
    }

    #[test]
    fn automatic_context_does_not_expand_browse_or_remove_explicit_search_hits() {
        use super::super::{Store, WorkspaceMemorySearchOptions};
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        for (title, summary) in [
            ("Archive retention", "Remove preview builds after 12 days."),
            (
                "Authentication",
                "Check the signing certificate before the next release.",
            ),
            (
                "Playbook",
                "The archive service also needs signing during release.",
            ),
        ] {
            db.save_workspace_memory(&note("", title, summary)).unwrap();
        }
        let mut options: WorkspaceMemorySearchOptions = serde_json::from_value(json!({
            "scopes":[{"scopeType":"project","scopeId":"p"}],"limit":20
        }))
        .unwrap();
        assert!(db.recall_for_prompt(&options).unwrap().is_empty());
        options.query = Some("For this release, what is the archive retention?".into());
        let explicit = db.recall_workspace_memories(&options).unwrap();
        assert!(explicit.iter().any(|e| e.title == "Authentication"));
        let prompt = db.recall_for_prompt(&options).unwrap();
        assert!(prompt.iter().any(|e| e.title == "Archive retention"));
        assert!(!prompt.iter().any(|e| e.title == "Authentication"));
        assert_eq!(db.list_workspace_memories(10).unwrap().len(), 3);
    }

    #[test]
    fn an_alias_is_not_lost_to_a_secondary_mention_in_a_long_hit() {
        let mut tests = note("1", "Browser automation", "Run in a clean profile.");
        tests.tags.push("Cypress".into());
        let other = note(
            "2",
            "Deployment approval",
            "Archives include Cypress output.",
        );
        let mut entries = vec![other, tests];
        focus(
            "Check deployment approval and Cypress",
            &mut entries,
            &HashMap::new(),
        );
        assert_eq!(entries.len(), 2);
    }

    #[test]
    fn past_only_records_survive_for_audit_but_do_not_displace_the_live_plan() {
        use super::super::{Store, WorkspaceMemorySearchOptions};
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let live = db
            .save_workspace_memory(&note("", "对象存储", "启用南京节点。"))
            .unwrap();
        let retired = db
            .save_workspace_memory(&note(
                "",
                "对象存储切换",
                "在杭州节点做内测。仅供历史参考，不再用作发布依据。",
            ))
            .unwrap();
        let mut options: WorkspaceMemorySearchOptions = serde_json::from_value(json!({
            "scopes":[{"scopeType":"project","scopeId":"p"}],
            "query":"现在对象存储切换到哪里？","limit":1
        }))
        .unwrap();
        assert_eq!(db.recall_for_prompt(&options).unwrap()[0].id, live.id);
        options.limit = Some(10);
        assert!(db
            .recall_workspace_memories(&options)
            .unwrap()
            .iter()
            .any(|e| e.id == retired.id));
        options.query = Some("查看之前的对象存储切换记录".into());
        assert!(db
            .recall_for_prompt(&options)
            .unwrap()
            .iter()
            .any(|e| e.id == retired.id));
        assert_eq!(db.list_workspace_memories(10).unwrap().len(), 2);
    }

    #[test]
    fn a_warning_or_a_documented_change_is_not_an_archive_marker() {
        let active = note(
            "1",
            "Release",
            "Avoid archived data. The new release supersedes v3.",
        );
        let mut archived = note("2", "Release", "This setting is no longer current.");
        archived.tags.push("archived".into());
        let prior = note("3", "[Superseded] Release", "Use v3.");
        let do_not = note(
            "4",
            "Release",
            "Do not treat this as an historical record only.",
        );
        let pinned = Entry {
            pinned: true,
            id: "5".into(),
            ..archived.clone()
        };
        let kept = note(
            "6",
            "Release",
            "Never ship archived records. Status: active.",
        );
        let expired = note(
            "7",
            "Release",
            "Ship directly. For historical reference only.",
        );
        let tagged = note("8", "Release", "状态：已归档。曾经每周二发版。");
        let note_list = vec![
            active, archived, prior, do_not, pinned, kept, expired, tagged,
        ];
        for query in ["Current release", "What is our release plan?"] {
            let mut entries = note_list.clone();
            filter_reference_background(query, &mut entries);
            assert_eq!(
                entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
                ["1", "4", "5", "6"]
            );
        }
        for query in [
            "Previous release plan",
            "Compare release history",
            "What was our release plan?",
        ] {
            let mut entries = note_list.clone();
            filter_reference_background(query, &mut entries);
            assert_eq!(entries.len(), note_list.len());
        }
    }

    #[test]
    fn choosing_between_topics_must_not_recall_notes_for_the_verb_alone() {
        let choices = [
            (
                "Would you prefer a canoe or a kayak?",
                "Prefers oat milk.",
                "We rented a canoe.",
            ),
            (
                "Can you recommend a day trip?",
                "Recommend a new headset.",
                "A trip by rail.",
            ),
            ("请推荐一款咖啡", "推荐在周二发布", "浅烘焙咖啡"),
            ("更喜欢红茶还是绿茶", "喜欢早睡", "经常喝绿茶"),
        ];
        for (query, unrelated, relevant) in choices {
            let previous = note("1", "Notes", unrelated);
            let actual = note("2", "Activities", relevant);
            let mut entries = vec![previous, actual];
            focus(query, &mut entries, &HashMap::new());
            assert_eq!(
                entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
                ["2"],
                "{query}"
            );
        }
    }

    #[test]
    fn an_exact_label_beats_a_dependency_but_not_a_named_comparison() {
        let mut source = note("1", "索引服务", "运行在独立机器上。");
        source.tags.push("Pearl".into());
        let link = note(
            "2",
            "Exporter depends on Pearl",
            "The service restarts after five minutes.",
        );
        let mut language = note("3", "Desktop packaging", "See the team handbook.");
        language.tags.push("Release mode".into());
        let mut same = note("4", "Other project", "Its role in payments is different.");
        same.scope_id = "q".into();
        same.tags.push("Pearl".into());
        let all = vec![source, link, language, same];
        for (q, ids) in [
            ("What do we use Pearl for?", vec!["1", "4"]),
            ("How do we set Pearl strict mode?", vec!["1", "4"]),
            ("Pearl 和 Exporter 的依赖关系", vec!["1", "2", "4"]),
            ("What about release mode and Pearl?", vec!["1", "3", "4"]),
            (
                "How does the Exporter depend on Pearl?",
                vec!["1", "2", "4"],
            ),
        ] {
            let mut hits = all.clone();
            focus(q, &mut hits, &HashMap::new());
            assert_eq!(
                hits.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
                ids,
                "{q}"
            );
        }
    }

    #[test]
    fn ordinary_verbs_or_template_words_cannot_summon_a_note_on_their_own() {
        for (query, body) in [
            (
                "Any open questions?",
                "The service will keep this connection open.",
            ),
            (
                "Should we go with the smaller screen?",
                "If a deployment fails, go back one step.",
            ),
            (
                "What are my writing preferences?",
                "Writes clear unit tests.",
            ),
        ] {
            let mut entries = vec![note("unrelated", "Runbook", body)];
            focus(query, &mut entries, &HashMap::new());
            assert!(entries.is_empty(), "{query}");
        }
        let mut hits = vec![
            note("1", "Open questions", "Check the maintenance deadline."),
            note("2", "Go", "Pin the compiler version."),
        ];
        focus("Any open questions about Go?", &mut hits, &HashMap::new());
        assert_eq!(hits.len(), 2);
    }

    #[test]
    fn naming_two_tools_keeps_partial_titles_and_bilingual_aliases() {
        let mut other = note("2", "Header height", "调整页面间距。");
        other.tags.push("导航栏".into());
        let all = [
            note("1", "Iris", "Installer"),
            other,
            note("3", "Nightingale defaults", "Release checklist"),
        ];
        for (q, ids) in [
            ("Iris 里导航栏原来多高？", vec!["1", "2"]),
            ("Compare Iris and Nightingale", vec!["1", "3"]),
            ("Nightingale 和导航栏的区别", vec!["2", "3"]),
        ] {
            let mut hits = all.to_vec();
            focus(q, &mut hits, &HashMap::new());
            assert_eq!(
                hits.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
                ids,
                "{q}"
            );
        }
    }

    #[test]
    fn an_open_question_is_not_a_settled_fact() {
        let mut tagged = note("4", "Channel", "Use a staged rollout?");
        tagged.tags.push("open_question".into());
        let cases = vec![
            note(
                "1",
                "Channel",
                "We may switch to the beta channel. Not decided.",
            ),
            note("2", "Channel", "状态：待确认。预览模式。"),
            note("3", "Channel", "The new channel is open to all teams."),
            tagged,
            note(
                "5",
                "Channel",
                "Open questions were resolved. Roll out in March.",
            ),
            note("6", "Channel", "没有待确认的工作，使用正式版。"),
        ];
        for q in ["当前 Channel 的发布要求", "Deploy the channel"] {
            let mut visible = cases.clone();
            filter_reference_background(q, &mut visible);
            assert_eq!(
                visible.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
                ["3", "5", "6"],
                "{q}"
            );
        }
        for q in [
            "上次 Channel 还有哪些没定？",
            "Are there open questions about the channel?",
            "List previous channel proposals",
        ] {
            let mut visible = cases.clone();
            filter_reference_background(q, &mut visible);
            assert_eq!(visible.len(), cases.len(), "{q}");
        }
    }

    #[test]
    fn one_shared_verb_or_preposition_cannot_displace_the_subject() {
        let entries = [
            note("1", "Observability", "Use Gauge for the dashboard."),
            note("2", "Local over remote", "Tools may run offline."),
            note("3", "Failure handling", "Only retry network errors."),
            note("4", "Config", "Keep the deployment structure flat."),
            note("5", "Invoices", "Send the bill back."),
        ];
        for (query, ids) in [
            (
                "How should I handle Observability over the weekend?",
                vec!["1"],
            ),
            ("How should I structure parallel tasks?", vec![]),
            ("Let's get back to our previous subject", vec![]),
            ("Observability and failure handling", vec!["1", "3"]),
            ("Do we prefer local over remote?", vec!["2"]),
            ("Do we still have a flat deployment structure?", vec!["4"]),
        ] {
            let mut hits = entries.to_vec();
            focus(query, &mut hits, &HashMap::new());
            assert_eq!(
                hits.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
                ids,
                "{query}"
            );
        }
    }

    #[test]
    fn keep_a_real_second_subject_between_notes_with_overlapping_evidence() {
        let all = [
            note("1", "Branch protection", "We require two reviews."),
            note("2", "Reviews", "The branch is named after pets."),
            note("3", "Deployment", "The branch layout has changed."),
            note("4", "Conventions", "Layouts changed following the reboot."),
        ];
        let mut two = all.to_vec();
        focus(
            "Compare branch protection with reviews",
            &mut two,
            &HashMap::new(),
        );
        assert_eq!(
            two.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            ["1", "2"]
        );
        let mut topic = all.to_vec();
        focus(
            "Has the layout changed following the reboot?",
            &mut topic,
            &HashMap::new(),
        );
        assert!(topic.iter().any(|h| h.id == "4"));
    }

    #[test]
    fn an_exact_label_does_not_hide_the_answer_to_a_second_question() {
        let frontend = note("1", "Web frontend", "Use the stable release.");
        let handbook = note(
            "2",
            "Service ownership",
            "The frontend handbook is maintained by the docs team.",
        );
        let mut backups = note("3", "Retention policy", "Keep snapshots for two weeks.");
        backups.tags.push("Backups".into());
        let release = note("4", "Deployments", "Shift traffic gradually.");
        let entries = [frontend, handbook, backups, release];
        for (q, key) in [
            ("Who owns the frontend handbook?", "2"),
            ("Compare deployments with backup retention", "3"),
            ("Prepare the deployments and backups", "4"),
        ] {
            let mut hits = entries.to_vec();
            focus(q, &mut hits, &HashMap::new());
            assert!(hits.iter().any(|e| e.id == key), "{q}");
        }
    }

    #[test]
    fn status_after_repeated_heading_is_not_evidence_of_a_final_choice() {
        let preview = note("1", "Preview", "Preview 仅供讨论。Set up the static build.");
        let legacy = note(
            "2",
            "Legacy",
            "Legacy Status: retired. Prefer the alpha branch.",
        );
        let active = note(
            "3",
            "Official",
            "Officially not retired. Use the stable branch.",
        );
        let mut hits = vec![preview, legacy, active];
        filter_reference_background("Current deployment", &mut hits);
        assert_eq!(
            hits.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            ["3"]
        );
    }

    #[test]
    fn cjk_respects_tags() {
        let mut a = note("1", "运行说明", "请在开发环境中操作。");
        a.tags.push("导出模板".into());
        let b = note("2", "缓存预热", "之前需要先导出数据。");
        let mut entries = vec![a, b];
        focus("我们项目应该如何导出模板？", &mut entries, &HashMap::new());
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "1");
    }
}
