//! Project label recovery for bounded automatic search. A swapped pair of letters
//! can still identify an explicitly tagged project note. Do not infer names
//! from body text, edit the request, or manufacture an alias in storage.
use super::super::{
    IdentityQuery, Store, WorkspaceMemoryEntry as Entry, WorkspaceMemorySearchOptions as Search,
};
use anyhow::Result;
use regex::Regex;
use std::sync::LazyLock;

fn tech(query: &str) -> bool {
    static TECH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)\b(?:build|compil(?:e|ation)|install|config(?:ure|uration)?|package|framework|testing|library|deploy(?:ment)?|plugin)\b|构建|安装|编译|测试|框架|依赖|插件|配置|部署"
    ).unwrap()
    });
    TECH.is_match(query)
}

fn incidental_hits(query: &str, hits: &[Entry]) -> bool {
    // A query such as "Northwnid build" may have a hit for "build"
    // but no match for the name. Never displace a direct subject hit.
    if hits.len() > 8 {
        return false;
    }
    if hits.is_empty() {
        return true;
    }
    let words = super::search_terms(query);
    if words.len() != 2 || !words.iter().any(|s| tech(s)) {
        return false;
    }
    hits.iter().all(|e| {
        if !super::background(e) || e.scope_type != "project" {
            return false;
        }
        let labels = super::Text::new(&format!("{} {}", e.title, e.tags.join(" ")));
        let body = super::Text::new(&format!(
            "{} {}",
            e.summary,
            e.details.as_deref().unwrap_or("")
        ));
        words
            .iter()
            .all(|word| !labels.contains(word) && (tech(word) || !body.contains(word)))
    })
}

fn plain_request(query: &str) -> bool {
    static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)\b(?:never|not|without|skip|except|no|ignore|forget|exclude)\b|不要|不用|不是|忽略|忘掉|别用|除外"
    ).unwrap()
    });
    query.len() <= 96
        && query.chars().all(|c| {
            c.is_ascii_alphabetic()
                || super::is_cjk(c)
                || c == ' '
                || matches!(c, '?' | '？' | '。')
        })
        && !NEGATIVE.is_match(query)
        && (query.bytes().all(|c| c.is_ascii_alphabetic()) || tech(query))
}

fn swapped(raw: &[u8], tag: &[u8]) -> bool {
    if raw.len() != tag.len() {
        return false;
    }
    let Some(i) = raw.iter().zip(tag).position(|(a, b)| a != b) else {
        return false;
    };
    i + 1 < raw.len()
        && raw[i] == tag[i + 1]
        && raw[i + 1] == tag[i]
        && raw[i + 2..] == tag[i + 2..]
}

fn match_alias(entry: &Entry, words: &[String]) -> bool {
    entry
        .tags
        .iter()
        .filter(|tag| {
            (6..=32).contains(&tag.len())
                && tag.bytes().all(|b| b.is_ascii_alphabetic())
                && tag.bytes().any(|b| b.is_ascii_uppercase())
        })
        .any(|tag| {
            let label = tag.to_ascii_lowercase();
            words.iter().any(|word| {
                swapped(word.as_bytes(), label.as_bytes())
                // A partial spelling is supported only if the *same* note
                // explicitly declares both the abbreviation and the long name.
                || (label.len() == word.len()+1 && label.starts_with(word)
                    && entry.tags.iter().any(|s| {
                        s.len() >= 5 && s.len() < word.len()
                            && s.bytes().all(|b| b.is_ascii_alphabetic())
                            && word.starts_with(&s.to_ascii_lowercase())
                    }))
            })
        })
}

/// A chat request may run out of lexical slots before it names a tool.
/// Only use complete, explicitly named labels in the bounded continuation.
/// Never treat a path or code literal as an approximate name.
fn later_names(query: &str) -> Vec<&str> {
    if query.chars().take(1537).count() > 1536 || query.contains(['`', '@', '\n']) {
        return Vec::new();
    }
    let terms = super::search_terms(query);
    if terms.len() < super::super::MAX_TERMS
        && query.chars().count() <= super::super::MAX_QUERY_CHARS
    {
        return Vec::new();
    }
    let mut names = Vec::new();
    // A slash inside an unrelated word (CI/CD) must not suppress a
    // different label elsewhere in the request. Ignore the path itself.
    for word in query
        .split_whitespace()
        .map(|w| w.trim_end_matches(['.', ',', '!', '?', ':', ';', '。', '，', '？', '！']))
        .filter(|w| !w.contains(['/', '\\', '.', '@', ':', '#', '=', '$']))
        .flat_map(|w| w.split(|c: char| !c.is_ascii_alphanumeric() && c != '_'))
    {
        if !(3..=32).contains(&word.len())
            || !word.bytes().all(|b| b.is_ascii_alphabetic())
            || !word.bytes().any(|b| b.is_ascii_uppercase())
            || terms.iter().any(|w| w.eq_ignore_ascii_case(word))
            || names.contains(&word)
            || !super::topical(&word.to_ascii_lowercase())
        {
            continue;
        }
        names.push(word);
        if names.len() > 8 {
            return Vec::new();
        }
    }
    names
}

pub(in crate::search) fn recover(
    store: &Store,
    options: &Search,
    identity: &IdentityQuery,
    hits: &mut Vec<Entry>,
) -> Result<()> {
    const MAX_RECORDS: u32 = 128;
    let query = options.query.as_deref().unwrap_or_default().trim();
    if identity.local_only()
        || options
            .scopes
            .iter()
            .any(|s| matches!(s.scope_type.trim(), "group" | "channel"))
        || (!options.memory_types.is_empty()
            && !options.memory_types.iter().any(|kind| kind == "knowledge"))
    {
        return Ok(());
    }
    let exact = if query.len() >= 64 {
        later_names(query)
    } else {
        vec![]
    };
    let words = if exact.is_empty() && plain_request(query) && incidental_hits(query, hits) {
        query
            .split(|c: char| !c.is_ascii_alphabetic())
            .filter(|s| (6..=32).contains(&s.len()))
            .map(str::to_ascii_lowercase)
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    if exact.is_empty() && (words.is_empty() || words.len() > 4) {
        return Ok(());
    }
    let mut scope = options.clone();
    scope
        .scopes
        .retain(|s| s.scope_type == "project" && !s.scope_id.trim().is_empty());
    if scope.scopes.is_empty() {
        return Ok(());
    }
    scope.memory_types = vec!["knowledge".to_owned()];
    scope.query = None;
    scope.limit = Some(MAX_RECORDS + 1);
    let raw = store.search_workspace_memories_inner(&scope, true, identity)?;
    if raw.len() > MAX_RECORDS as usize {
        return Ok(()); // cannot establish uniqueness
    }
    let mut notes: Vec<_> = raw
        .into_iter()
        .filter_map(crate::ingest::for_recall)
        .filter(|e| {
            super::background(e)
                && !hits.iter().any(|h| h.id == e.id)
                && (if exact.is_empty() {
                    match_alias(e, &words)
                } else {
                    std::iter::once(&e.title)
                        .chain(&e.tags)
                        .any(|tag| exact.iter().any(|w| tag.eq_ignore_ascii_case(w)))
                })
                && !IdentityQuery::contains_identifier(e)
        })
        .collect();
    super::filter_reference_background(query, &mut notes);
    if exact.is_empty() && notes.len() == 1 {
        hits.splice(..0, notes);
    } else if !exact.is_empty() && notes.len() <= 3 {
        hits.extend(notes);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::Store;
    use serde_json::json;
    use worldbase_protocol::types::{
        WorkspaceMemoryEntry as Entry, WorkspaceMemorySearchOptions as Search,
    };

    fn note(id: &str, tag: &str, summary: &str) -> Entry {
        serde_json::from_value(json!({
            "scopeType":"project","scopeId":id,"memoryType":"knowledge",
            "title":"校验规则","summary":summary,"tags":[tag]
        }))
        .unwrap()
    }

    fn query(text: &str) -> Search {
        serde_json::from_value(json!({
            "query":text,"scopes":[{"scopeType":"project","scopeId":"p"}],
            "limit":1
        }))
        .unwrap()
    }

    #[test]
    fn keeps_exact_project_labels_after_the_term_budget_but_not_private_or_archived_matches() {
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let source = db
            .save_workspace_memory(&note("p", "Northwind", "优先兼容旧版代码。"))
            .unwrap();
        db.save_workspace_memory(&note("q", "Northwind", "另一个项目"))
            .unwrap();
        db.save_workspace_memory(&note("p", "Cloudview", "仅供历史参考。"))
            .unwrap();
        db.save_workspace_memory(&note("p", "Cloudview", "联系 dev@work.example"))
            .unwrap();
        let start = (0..75)
            .map(|i| format!("observation{i} "))
            .collect::<String>();
        for request in [
            "请继续实现Northwind功能。",
            "Should I use Northwind or Cloudview?",
            "Should I compile with try/catch in Northwind?",
        ] {
            let mut request = query(&format!("{start}{request}"));
            request.limit = Some(10);
            let hits = db.recall_for_prompt(&request).unwrap();
            assert_eq!(
                hits.into_iter().map(|h| h.id).collect::<Vec<_>>(),
                [source.id.clone()]
            );
        }
        for ending in [
            "owner@test.example Northwind",
            "部署 Northwnid",
            "our code `Northwind`",
            "src/Northwind",
            "Northwind/src",
            "Northwind.txt",
            "Cloudview configuration",
        ] {
            let request = query(&format!("{start}{ending}"));
            assert!(
                db.recall_for_prompt(&request).unwrap().is_empty(),
                "{ending}"
            );
        }
    }

    #[test]
    fn generic_build_mentions_do_not_hide_a_unique_tool_and_a_real_name_takes_priority() {
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let correct = db
            .save_workspace_memory(&note("p", "Lakeside", "Run the driver locally."))
            .unwrap();
        db.save_workspace_memory(&note("p", "Nova", "Fetch the build artifact."))
            .unwrap();
        let q = query("Lakesdie build");
        assert_eq!(db.recall_for_prompt(&q).unwrap()[0].id, correct.id);
        let exact = db
            .save_workspace_memory(&note("p", "Lakesdie", "Our deployed service."))
            .unwrap();
        assert_eq!(db.recall_for_prompt(&q).unwrap()[0].id, exact.id);
    }

    #[test]
    fn a_unique_swapped_tag_or_consistent_shorthand_can_rescue_an_empty_request() {
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut record = note("p", "Northwind", "使用上周的入口。");
        record.tags.push("North".into());
        let saved = db.save_workspace_memory(&record).unwrap();
        db.save_workspace_memory(&note("q", "Northwind", "另一个项目"))
            .unwrap();
        for q in [
            "Nortwhind",
            "Northwnid configuration",
            "请编译Northwimd",
            "northwin",
        ] {
            let matches = db.recall_for_prompt(&query(q)).unwrap();
            if q == "请编译Northwimd" {
                assert!(matches.is_empty());
            } else {
                assert_eq!(
                    matches.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
                    [saved.id.as_str()],
                    "{q}"
                );
            }
        }
        assert!(db
            .recall_workspace_memories(&query("Nortwhind"))
            .unwrap()
            .is_empty());
        db.save_workspace_memory(&note("p", "Northwind", "不同的部署规则。"))
            .unwrap();
        assert!(db
            .recall_for_prompt(&query("Northwnid"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn no_approximate_lookup_for_personal_or_unavailable_labels_and_identifiers() {
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut personal = note("p", "Waterfall", "私人信息");
        personal.scope_type = "user".into();
        db.save_workspace_memory(&personal).unwrap();
        db.save_workspace_memory(&note("p", "Cloudview", "联系 dev@work.example"))
            .unwrap();
        db.save_workspace_memory(&note("p", "Namespace", "仅供历史参考。"))
            .unwrap();
        db.save_workspace_memory(&note("p", "Falcon", "使用新的分支"))
            .unwrap();
        for q in [
            "Waterflal",
            "Cloudveiw",
            "Namesapce",
            "falocn@example.net",
            "/Falocn",
            "Falcno35",
            "Falocn.key",
            "project Falocn, not today",
        ] {
            let mut request = query(q);
            request
                .scopes
                .push(serde_json::from_value(json!({"scopeType":"user","scopeId":"p"})).unwrap());
            assert!(db.recall_for_prompt(&request).unwrap().is_empty(), "{q}");
        }
        let mut user_only = query("Falocn");
        user_only.memory_types = vec!["user_trait".into()];
        assert!(db.recall_for_prompt(&user_only).unwrap().is_empty());
        let mut no_scope = query("Falocn");
        no_scope.scopes.clear();
        assert!(db.recall_for_prompt(&no_scope).unwrap().is_empty());
    }
}
