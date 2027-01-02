//! Privacy-safe exact recall is independent of the remote vector index and of
//! the lifetime of a particular conversation's substitution map.
use serde_json::json;
use std::path::Path;
use worldbase_memory::{merge_memory_recall, Store};
use worldbase_protocol::types::{WorkspaceMemoryEntry as Entry, WorkspaceMemorySearchOptions};

fn record(id: &str, scope: &str, text: &str) -> Entry {
    serde_json::from_value(json!({
        "id": id, "scopeType": "user", "scopeId":scope, "memoryType":"knowledge",
        "title":"交接负责人", "summary":text
    }))
    .unwrap()
}

fn lookup(store: &Store, text: &str) -> Vec<String> {
    let options: WorkspaceMemorySearchOptions = serde_json::from_value(json!({
        "scopes":[{"scopeType":"user","scopeId":"fixture"}],"query":text,"limit":10
    }))
    .unwrap();
    store
        .recall_workspace_memories(&options)
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect()
}

#[test]
fn a_reverse_lookup_selects_only_named_contacts_before_the_limit() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for (id, text) in [
        ("red", "联系人「红竹」的电话是 13912340001"),
        ("blue", "青莲的电子邮箱是 blue@example.org"),
        ("blueprint", "联系人「青莲台」的邮箱是 newer@example.org"),
        ("ann", "Ann — contact ann.work@example.org"),
        ("anne", "Anne — contact 13912340006"),
        ("elsewhere", "Enterprise desk, ann@example.org"),
        ("longer", "「青莲的同事」的电话 13912340009"),
        ("hyphen", "Ann-Marie — contact boss@example.org"),
        (
            "compound",
            "Marketing 「Ann Lee」 contact sales@example.org",
        ),
    ] {
        s.save_workspace_memory(&record(id, "fixture", text))
            .unwrap();
    }
    for i in 0..140 {
        let mut e = record(
            &format!("other{i}"),
            "fixture",
            &format!("同事的电话 1390000{i:04}"),
        );
        e.pinned = true;
        s.save_workspace_memory(&e).unwrap();
    }
    for (question, mut wanted) in [
        ("给出「红竹」的电话", vec!["red"]),
        ("依次给出「红竹」和「青莲」的联系方式", vec!["blue", "red"]),
        (
            "“青莲”的邮箱和「红竹」的手机号分别是什么？",
            vec!["blue", "red"],
        ),
        ("\"Ann\"'s email address?", vec!["ann"]),
        ("Phone number for \"ANNE\"?", vec!["anne"]),
        ("列出「红松」的电话", vec![]),
        ("Email for \"Enterprise Key\"?", vec![]),
        (
            "Contact details for \"Ann\" and \"Anne\"?",
            vec!["ann", "anne"],
        ),
        ("告诉我「青莲」的邮箱，没有记录就说“未知”", vec!["blue"]),
    ] {
        let options: WorkspaceMemorySearchOptions = serde_json::from_value(json!({
            "scopes":[{"scopeType":"user","scopeId":"fixture"}],"query":question,"limit":10
        }))
        .unwrap();
        let mut actual = lookup(&s, question);
        actual.sort();
        wanted.sort();
        assert_eq!(actual, wanted, "{question}");
        let mut injected: Vec<_> = s
            .recall_for_prompt(&options)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        injected.sort();
        assert_eq!(injected, wanted, "prompt: {question}");
    }
    assert!(!lookup(&s, "列出电话，格式用「CSV」").is_empty());
    assert!(!lookup(&s, "列出所有电话").is_empty());
}

#[test]
fn same_redacted_vector_different_people_across_restart_and_switches() {
    let root = std::env::temp_dir().join(format!("identity-{}", uuid::Uuid::new_v4()));
    let path = root.join("app.sqlite");
    let a = record("a", "fixture", "联系 a+ops@example.com 处理账单");
    let b = record("b", "fixture", "联系 b+ops@example.com 处理账单");
    for enabled in [true, false, true] {
        let store = Store::open(&path).unwrap();
        store
            .set_setting(worldbase_privacy::SETTING, &json!(enabled))
            .unwrap();
        if store.get_workspace_memory("a").unwrap().is_none() {
            for e in [&a, &b, &record("private", "other", &a.summary)] {
                store.save_workspace_memory(e).unwrap();
            }
        }
        let mut docs = vec![a.summary.clone(), b.summary.clone()];
        assert_eq!(
            store.protect_embedding_inputs(&mut docs).unwrap(),
            [true, true]
        );
        assert_eq!(docs[0], docs[1]);
        assert!(!docs[0].contains('@'));
        if !enabled {
            assert_eq!(store.recent_redactions(), json!([]));
        }
        store.clear_redactions();
        assert_eq!(lookup(&store, "谁来处理 b+ops@EXAMPLE.com 的账单？"), ["b"]);
        assert_eq!(lookup(&store, "a+ops@example.com"), ["a"]);
        assert!(lookup(&store, "ops@example.com 处理账单").is_empty());
        assert!(lookup(&store, "[REDACTED_email] 处理账单").is_empty());
        assert_eq!(
            store.get_workspace_memory("a").unwrap().unwrap().summary,
            a.summary
        );
        assert_eq!(
            merge_memory_recall("b+ops@example.com", vec![b.clone()], vec![a.clone()], 5),
            vec![b.clone()]
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn identity_matching_precedes_top_k_and_does_not_depend_on_formatting() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for i in 0..140 {
        let mut e = record(
            &format!("other{i}"),
            "fixture",
            &format!("电话 1390000{i:04}"),
        );
        e.pinned = true;
        s.save_workspace_memory(&e).unwrap();
    }
    for (id, raw, query) in [
        ("mobile", "电话 +86 138-0013-8000", "13800138000"),
        ("card", "账号 4111 1111 1111 1111", "4111111111111111"),
        ("person", "证件 11010519491231002X", "11010519491231002x"),
    ] {
        s.save_workspace_memory(&record(id, "fixture", raw))
            .unwrap();
        assert_eq!(
            lookup(&s, &format!("{} {query}", "查一下交接负责人".repeat(128))),
            [id]
        );
        assert_eq!(lookup(&s, query), [id]);
    }
    assert_eq!(lookup(&s, "+86 13800138000"), ["mobile"]);
    assert!(lookup(&s, "电话 13800138001").is_empty());
    s.delete_workspace_memory("mobile").unwrap();
    assert!(lookup(&s, "13800138000").is_empty());
}

#[test]
fn masks_cannot_become_new_facts_or_escape_in_the_next_request() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for marker in [
        "[WB_email_ba00ba00ba00ba00_8]",
        "[REDACTED_phone]",
        "[redacted]",
        "[WB_phone_broken]",
        "[WB_email]",
    ] {
        let row = record("old", "fixture", &format!("联系人 {marker}"));
        assert!(s.save_tool_memory(&row).is_err());
        let mut tagged = record("tagged", "fixture", "联系人");
        tagged.tags.push(marker.into());
        assert!(s.save_tool_memory(&tagged).is_err());
        // Imported bad rows are visible in the local catalog for correction.
        s.save_workspace_memory(&row).unwrap();
        assert!(s.get_workspace_memory("old").unwrap().is_some());
        assert!(lookup(&s, "联系人").is_empty());
        let mut docs = vec![row.summary];
        assert_eq!(s.protect_embedding_inputs(&mut docs).unwrap(), [true]);
        assert_eq!(docs, ["[REDACTED]"]);
    }
}

#[test]
fn batch_masks_credential_echo_and_never_returns_it_as_an_identifier() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut docs = vec![
        "plain request".into(),
        "lookup xyzsecret".into(),
        "password=xyzsecret".into(),
        r#"{"token":"opaque_raw","contact":"a@example.com"}"#.into(),
    ];
    assert_eq!(
        s.protect_embedding_inputs(&mut docs).unwrap(),
        [false, true, true, true]
    );
    assert!(!docs.join(" ").contains("xyzsecret"));
    assert!(!docs[3].contains("opaque_raw"));
    assert!(!docs[3].contains('@'));
    assert!(worldbase_privacy::memory_identifiers("password=xyzsecret").is_empty());
    assert_eq!(
        worldbase_privacy::memory_identifiers("password=secret@example.com 收件人 a@example.com"),
        ["a@example.com"]
    );
}

#[test]
fn embedding_does_not_send_a_partial_credential_pass() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut docs = vec![
        "earliest-secret".to_string(),
        "password=earliest-secret".to_string(),
    ];
    docs.extend((1..50).map(|i| format!("password=credential-{i}")));
    let mut over = docs.clone();
    over.push("password=overflow".to_string());
    assert!(s.protect_embedding_inputs(&mut over).is_err());
    assert!(s
        .inspect_embedding_inputs(&mut [format!("password={}", "a".repeat(16 * 1024 + 1))])
        .is_err());
    assert!(s
        .protect_embedding_inputs(&mut docs)
        .unwrap()
        .iter()
        .all(|v| *v));
    assert!(!docs.join(" ").contains("earliest-secret"));
}

#[test]
fn generated_title_cannot_leak_part_of_the_original_contact() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    let mut e = record("f", "fixture", "交接 newcontact@example.org 由一组负责");
    e.title = "交接 newcontact@exam".into();
    s.save_workspace_memory(&e).unwrap();
    let query = serde_json::from_value(json!({"scopes":[{"scopeType":"user","scopeId":"fixture"}],
        "query":"newcontact@example.org"}))
    .unwrap();
    let hits = s.recall_workspace_memories(&query).unwrap();
    assert_eq!(hits[0].title, "交接 …");
    assert_eq!(s.get_workspace_memory("f").unwrap().unwrap().title, e.title);
    let mut docs = vec![Store::build_embedding_text(
        &e.title,
        &e.summary,
        None,
        &[],
        None,
    )];
    s.protect_embedding_inputs(&mut docs).unwrap();
    assert!(!docs[0].contains("newcontact"));
    assert!(docs[0].contains("[REDACTED_email]"));
}

#[test]
fn a_nearby_person_is_not_a_reason_to_include_their_unrelated_message() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for (id, text) in [
        ("prev", "Wei: I just adopted a new kitten."),
        ("wanted", "Ana: I migrated the dashboard yesterday."),
        ("next", "Wei: I am still planning my vacation."),
    ] {
        let mut e = record(id, "fixture", text);
        e.source_conversation_id = Some("chat".into());
        s.save_workspace_memory(&e).unwrap();
    }
    assert_eq!(
        lookup(&s, "When did Ana migrate the dashboard?"),
        ["wanted"]
    );
}

#[test]
fn names_and_times_follow_the_speaker_without_merging_quotes() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for (id, text, chat, scope) in [
        ("wrong-month", "阿琼：明天我会做蓝鲸迁移。", "c", "fixture"),
        (
            "target",
            "小李：我上周做了蓝鲸迁移。你们上线了吗？",
            "c",
            "fixture",
        ),
        ("follow", "阿琼：你用了什么方式？", "c", "fixture"),
        ("extra", "小李：我先在空闲主机试过。", "c", "fixture"),
        ("hidden", "小李：我昨天验收了蓝鲸迁移。", "c", "other"),
        ("wrong", "小李：蓝鲸迁移什么时候做？", "new", "fixture"),
        (
            "aside",
            "小宋：联系 private32@example.org。",
            "new",
            "fixture",
        ),
    ] {
        let mut e = record(id, scope, text);
        e.source_conversation_id = Some(chat.into());
        s.save_workspace_memory(&e).unwrap();
    }
    let hits = lookup(&s, "小李什么时候做的蓝鲸迁移？");
    assert_eq!(hits[0], "target", "{hits:?}");
    assert!(!hits
        .iter()
        .any(|x| x == "hidden" || x == "aside" || x == "follow"));
    assert_eq!(
        s.get_workspace_memory("target").unwrap().unwrap().summary,
        "小李：我上周做了蓝鲸迁移。你们上线了吗？"
    );
    assert_eq!(lookup(&s, "private32@example.org"), ["aside"]);
}

#[test]
fn a_name_match_cannot_cross_a_source_boundary_or_replace_a_first_hand_account() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for (id, body, chat) in [
        (
            "past",
            "Mia Chen: I bought a new bicycle last Tuesday.",
            "a",
        ),
        ("follow", "Lin: Did you pay in cash?", "a"),
        ("aside", "Mia Chen: I paid by card.", "a"),
        (
            "question",
            "Mia Chen: Are you going to buy the bicycle?",
            "b",
        ),
        ("other", "Lin: I bought the bicycle yesterday.", "b"),
        (
            "hidden",
            "Mia Chen: My number is private33@example.org.",
            "b",
        ),
    ] {
        let mut e = record(id, "fixture", body);
        e.source_conversation_id = Some(chat.into());
        s.save_workspace_memory(&e).unwrap();
    }
    let ids = lookup(&s, "When did Mia Chen buy the bicycle?");
    assert_eq!(ids[0], "past", "{ids:?}");
    assert!(!ids.iter().any(|id| id == "hidden"));
    assert!(lookup(&s, "How can I reach Mia Chen?").contains(&"hidden".into()));
    assert_eq!(lookup(&s, "private33@example.org"), ["hidden"]);
}

#[test]
fn an_address_is_not_an_extra_match_for_a_topic_with_the_same_spelling() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for (id, body) in [
        ("public", "Mia: I started a second bicycle shop."),
        ("contact", "Mia: My email is bicycle@example.org."),
    ] {
        let mut e = record(id, "fixture", body);
        e.source_conversation_id = Some("chat".into());
        s.save_workspace_memory(&e).unwrap();
    }
    assert_eq!(lookup(&s, "Mia bicycle"), ["public"]);
    assert!(lookup(&s, "Mia email").contains(&"contact".into()));
    assert_eq!(lookup(&s, "bicycle@example.org"), ["contact"]);
}

#[test]
fn a_matching_speaker_does_not_pull_in_an_unrelated_contact() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    for (id, summary) in [
        ("request", "Ava: Which cloud region hosts the dashboard?"),
        (
            "other",
            "Lin: Use owner+east@example.org to file a request.",
        ),
    ] {
        let mut e = record(id, "fixture", summary);
        e.source_conversation_id = Some("same".into());
        store.save_workspace_memory(&e).unwrap();
    }
    assert_eq!(lookup(&store, "Ava dashboard"), ["request"]);
    assert_eq!(lookup(&store, "owner+east@example.org"), ["other"]);
    assert!(lookup(&store, "owner+west@example.org").is_empty());
}

#[test]
fn a_first_hand_statement_can_end_in_a_separate_question() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    for (id, summary) in [
        (
            "fact",
            "Rui: I migrated the dashboard on Friday. When is the review?",
        ),
        ("idea", "Rui: Should I migrate the dashboard?"),
        (
            "other",
            "Sam: I migrated the dashboard. When is the review?",
        ),
    ] {
        let mut e = record(id, "fixture", summary);
        e.source_conversation_id = Some(id.into());
        store.save_workspace_memory(&e).unwrap();
    }
    let ids = lookup(&store, "Rui dashboard");
    assert_eq!(ids.len(), 3);
    assert_eq!(ids[0], "fact");
    assert_eq!(lookup(&store, "Sam dashboard")[0], "other");
}
