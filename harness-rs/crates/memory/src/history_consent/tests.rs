use crate::Store;
use serde_json::json;
use std::path::Path;

fn listed(store: &Store, chat: &str) {
    store
        .ensure_conversation(chat, "Private topic", None)
        .unwrap();
    store
        .update_conversation_metadata(chat, None, Some(true), None)
        .unwrap();
}

fn append(store: &Store, chat: &str, role: &str, text: &str) -> i64 {
    let conn = store.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO messages(conversation_id,role,content,created_at)
        VALUES(?1,?2,?3,'')",
        [chat, role, text],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn learn(s: &Store, chat: &str, text: &str) {
    append(s, chat, "user", text);
    s.ingest_workspace_memories(&json!({
        "userMessages":[text], "sourceConversationId":chat,"sourceSessionId":format!("run-{chat}"),
        "scopes":[{"scopeType":"user","scopeId":"local-user"}]
    }))
    .unwrap();
}

#[test]
fn only_verified_requests_with_current_permissions_can_remove_a_default() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for chat in ["origin", "request", "newer"] {
        listed(&s, chat);
    }
    learn(&s, "origin", "我的默认浏览器是 Firefox。");
    let id = s.list_workspace_memories(8).unwrap()[0].id.clone();
    let command = "请忘记我的默认浏览器。";
    let request = json!({
        "sourceConversationId":"request","sourceSessionId":"forget-run",
        "userMessages":[command],"scopes":[{"scopeType":"user","scopeId":"local-user"}],
    });
    let ask = |params| s.withdraw_current_memory(params).unwrap();
    for text in [
        "我忘记了我的默认浏览器。",
        "Don't forget my default browser.",
        "请忘记我的默认浏览器。现在帮我查新闻。",
        "不要忘记我的默认浏览器。",
        "以后不要叫我小林了。整理会议记录。",
        "Forget my default browser and check email.",
        "请翻译：忘记我的默认浏览器。",
    ] {
        assert!(!crate::is_direct_memory_withdrawal(text), "{text}");
    }
    assert_eq!(ask(&request), Some(false));
    append(&s, "request", "assistant", command);
    assert_eq!(ask(&request), Some(false));
    append(&s, "request", "user", command);
    append(&s, "request", "user", "不删了。");
    assert_eq!(ask(&request), Some(false));
    append(&s, "request", "user", command);
    let mut denied = request.clone();
    denied["agent"] = json!({"id":"limited","memoryWritePolicy":{"allowUserTraits":false}});
    assert_eq!(ask(&denied), Some(false));
    s.conversation_memory(
        "request",
        Some(worldbase_protocol::types::MemoryMode::ReadOnly),
    )
    .unwrap();
    assert_eq!(ask(&request), Some(false));
    s.conversation_memory(
        "request",
        Some(worldbase_protocol::types::MemoryMode::Normal),
    )
    .unwrap();
    let mut pinned = request.clone();
    pinned["sourceSessionId"] = json!("different-run");
    assert!(s.pin_workspace_memory(&id, true).unwrap());
    assert_eq!(ask(&pinned), Some(false));
    assert!(s.pin_workspace_memory(&id, false).unwrap());
    assert_eq!(ask(&request), Some(true));
    assert!(s.get_workspace_memory(&id).unwrap().is_none());
    assert_eq!(
        s.recall_episodes(None, "Firefox", 8).unwrap().result_count,
        0
    );
    learn(&s, "newer", "我的默认浏览器是 Safari。");
    assert_eq!(ask(&request), Some(false));
    assert!(s.list_workspace_memories(8).unwrap()[0]
        .summary
        .contains("Safari"));
}

#[test]
fn direct_preference_and_previous_turn_withdrawals_only_affect_the_target() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for chat in ["food", "forget", "new"] {
        listed(&s, chat)
    }
    learn(&s, "food", "我喜欢苹果。我喜欢香蕉。");
    for (chat, command) in [
        ("forget", "忘记我喜欢香蕉。"),
        ("new", "请忘记上一条消息。"),
    ] {
        if chat == "new" {
            learn(&s, chat, "我喜欢看话剧。");
        }
        append(&s, chat, "user", command);
        let changed = s
            .withdraw_current_memory(&json!({
                "sourceConversationId":chat,"sourceSessionId":format!("direct-{chat}"),
                "userMessages":[command],"scopes":[{"scopeType":"user","scopeId":"local-user"}],
            }))
            .unwrap();
        assert_eq!(changed, Some(true), "{command}");
        let saved = s.list_workspace_memories(8).unwrap();
        assert_eq!(saved.len(), 1);
        assert!(saved[0].summary.contains("苹果"));
    }
}

#[test]
fn withdrawal_in_another_conversation_withholds_confirmed_sources_after_restart() {
    let home = std::env::temp_dir().join(format!("wb-consent-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    let db = home.join("store.sqlite");
    let store = Store::open(&db).unwrap();
    for chat in ["a", "b", "changed", "other"] {
        listed(&store, chat)
    }
    let statement = "我喜欢喝绿茶。";
    let mut evidence = vec![];
    for chat in ["a", "b", "changed"] {
        learn(&store, chat, statement);
        let id = append(&store, chat, "assistant", "原来你喜欢绿茶。");
        evidence.push((chat, id));
        append(&store, chat, "user", "另一个话题是青苹果。");
    }
    assert_eq!(
        store.list_workspace_memories(20).unwrap()[0]
            .lifecycle
            .evidence_count,
        3
    );
    assert_eq!(
        store.recall_episodes(None, "绿茶", 8).unwrap().result_count,
        3
    );
    let edited = evidence[2].1 - 1;
    store
        .update_message_content(edited, "我喜欢滑雪。")
        .unwrap();
    learn(&store, "other", "请忘记我喜欢喝绿茶这条记忆。");
    assert!(store.list_workspace_memories(20).unwrap().is_empty());
    let left: i64 = store
        .memory_conn
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM memory_source_links", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0);
    drop(store);
    let store = Store::open(&db).unwrap();
    for &(chat, id) in &evidence[..2] {
        let view = store
            .cross_chat_view(
                Some("other"),
                chat,
                &[
                    (id - 1, statement),
                    (id, "原来你喜欢绿茶。"),
                    (id + 1, "另一个话题是青苹果。"),
                ],
            )
            .unwrap();
        assert!(view.title.is_none());
        assert_eq!(view.visible.into_iter().collect::<Vec<_>>(), [id + 1]);
        assert_eq!(store.list_messages(chat, 10).unwrap()[0].content, statement);
    }
    assert!(store
        .cross_chat_view(Some("other"), "changed", &[(edited, "我喜欢滑雪。")])
        .unwrap()
        .visible
        .contains(&edited));
    let page = store.recall_episodes(None, "绿茶", 8).unwrap();
    assert!(page.results.iter().all(|h| h.conversation_id == "changed"));
    drop(store);
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
fn retracting_an_implicit_detail_prevents_titles_anchors_and_neighbours() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    listed(&store, "one");
    let rows = [
        ("user", "What can I try in the afternoon?"),
        ("assistant", "Try a terrarium."),
        ("user", "Please forget that I enjoy gardening."),
        ("assistant", "I won't use it again."),
        ("user", "What is the new concert schedule?"),
        ("assistant", "The concert starts on Sunday."),
    ];
    let ids = rows
        .iter()
        .map(|(role, text)| (append(&store, "one", role, text), *text))
        .collect::<Vec<_>>();
    let view = store.cross_chat_view(None, "one", &ids).unwrap();
    assert!(view.title.is_none());
    assert_eq!(view.visible, [ids[4].0, ids[5].0].into_iter().collect());
    for q in ["terrarium", "gardening", "afternoon"] {
        assert_eq!(
            store.recall_episodes(None, q, 8).unwrap().result_count,
            0,
            "{q}"
        );
    }
    let evidence = store.recall_episodes(None, "concert", 8).unwrap();
    assert_eq!(evidence.result_count, 1);
    assert!(evidence.results[0]
        .context
        .iter()
        .all(|e| view.visible.contains(&e.message_id)));
    assert_eq!(store.list_messages("one", 10).unwrap().len(), 6);
}

#[test]
fn previous_message_requires_the_persisted_command_and_current_source_version() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    for chat in ["earlier", "later"] {
        listed(&store, chat);
    }
    learn(&store, "earlier", "我喜欢可可。");
    let text = "我通常会避开红眼航班。我喜欢绿茶。我喜欢迎春花。";
    learn(&store, "later", text);
    let saved = store.list_workspace_memories(10).unwrap();
    assert_eq!(saved.len(), 4);
    let pin = &saved
        .iter()
        .find(|e| e.summary.contains("绿茶"))
        .unwrap()
        .id;
    store.pin_workspace_memory(pin, true).unwrap();
    append(&store, "later", "assistant", "好的");
    let command = "请忘记我的上一条消息。";
    let request = json!({"userMessages":[command], "sourceSessionId":"delete", "sourceConversationId":"later",
        "scopes":[{"scopeType":"user","scopeId":"local-user"}]});
    store.ingest_workspace_memories(&request).unwrap();
    assert_eq!(store.list_workspace_memories(10).unwrap().len(), 4);
    append(&store, "later", "user", command);
    let mut denied = request.clone();
    denied["agent"] = json!({"memoryWritePolicy":{"allowUserTraits":false}});
    store.ingest_workspace_memories(&denied).unwrap();
    assert_eq!(store.list_workspace_memories(10).unwrap().len(), 4);
    store.ingest_workspace_memories(&request).unwrap();
    let current = store.list_workspace_memories(10).unwrap();
    assert_eq!(current.len(), 2);
    assert!(current.iter().any(|e| &e.id == pin && e.pinned));
    assert!(current.iter().any(|e| e.summary.contains("可可")));
    assert_eq!(
        store
            .recall_episodes(None, "红眼航班", 8)
            .unwrap()
            .result_count,
        0
    );
    let mut retry = request.clone();
    retry["userMessages"] = json!([text]);
    retry["sourceSessionId"] = json!("delayed-learning");
    assert!(store.ingest_workspace_memories(&retry).unwrap().is_empty());
    // A genuinely new confirmation is independent of the retired run.
    append(&store, "later", "user", text);
    retry["sourceSessionId"] = json!("fresh");
    store.ingest_workspace_memories(&retry).unwrap();
    store.ingest_workspace_memories(&request).unwrap();
    assert_eq!(store.list_workspace_memories(10).unwrap().len(), 4);
}

#[test]
fn a_pointer_must_not_remove_a_newer_value_or_a_different_source() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    for chat in ["a", "b"] {
        listed(&store, chat);
    }
    learn(&store, "a", "I like coffee.");
    learn(&store, "b", "I dislike coffee.");
    learn(&store, "a", "Please forget my last message.");
    assert_eq!(
        store.list_workspace_memories(10).unwrap()[0].summary,
        "User dislikes coffee"
    );
    for text in [
        "Forget that I like coffee.",
        "Forget it.",
        "忘记上一条吗？",
        "忘记上一条以后改用英文。",
    ] {
        assert!(!super::previous_only(text), "{text}");
    }
}

#[test]
fn cli_and_desktop_revoke_the_same_source_in_either_sync_order() {
    use worldbase_protocol::types::MemoryMode;
    for delayed in [false, true] {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let source = store.create_conversation("terminal", None).unwrap().id;
        store
            .set_setting(
                &format!("cli.workspace.{source}"),
                &json!(std::env::temp_dir()),
            )
            .unwrap();
        let copy = format!("cli-{source}");
        let branch = format!("{copy}_3");
        let sync = |dst: &str| {
            listed(&store, dst);
            store
                .replace_messages(dst, &store.list_messages(&source, 20).unwrap())
                .unwrap();
        };
        let statement = "我的默认浏览器是 Vivaldi。";
        learn(&store, &source, statement);
        append(&store, &source, "assistant", "好的，已记下 Vivaldi。");
        if !delayed {
            sync(&copy);
        }
        listed(&store, "other");
        learn(&store, "other", "请忘记我的默认浏览器。");
        assert!(store.list_workspace_memories(20).unwrap().is_empty());
        // A subsequent independent confirmation must stay usable.
        append(&store, &source, "user", statement);
        sync(&copy);
        sync(&branch);
        for id in [&source, &copy, &branch] {
            let db = store.conn.lock().unwrap();
            let marks:String=db.query_row(
                "SELECT group_concat(memory_withheld) FROM (SELECT memory_withheld FROM messages WHERE role='user' AND conversation_id=?1 ORDER BY id)",
                [id],|r|r.get(0)).unwrap();
            assert_eq!(marks, "1,0");
        }
        store
            .conversation_memory(&copy, Some(MemoryMode::Off))
            .unwrap();
        assert!(!store.is_catalog_listed(&branch).unwrap());
        assert_eq!(store.live_memory_mode(Some(&source)), MemoryMode::Off);
        store
            .conversation_memory(&source, Some(MemoryMode::Normal))
            .unwrap();
        assert_eq!(store.live_memory_mode(Some(&copy)), MemoryMode::Normal);
        assert!(!store.is_catalog_listed(&branch).unwrap());
    }
}

#[test]
fn an_unbound_cli_projection_does_not_inherit_a_named_assistants_history() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let source = store
        .create_conversation("terminal", Some("one"))
        .unwrap()
        .id;
    store
        .set_setting(
            &format!("cli.workspace.{source}"),
            &json!(std::env::temp_dir()),
        )
        .unwrap();
    let copy = format!("cli-{source}");
    listed(&store, &copy);
    assert!(!store.is_catalog_listed(&copy).unwrap());
    assert!(store.live_memory_mode(Some(&source)).can_update());
    assert!(store
        .conversation_memory(&copy, Some(worldbase_protocol::types::MemoryMode::Normal))
        .is_err());
    assert!(!store.is_catalog_listed(&copy).unwrap());
    let guessed = format!("cli-{}", uuid::Uuid::new_v4());
    listed(&store, &guessed);
    assert!(!store.is_catalog_listed(&guessed).unwrap());
}

#[test]
fn forgetting_a_default_also_withholds_verified_short_answers_only() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for chat in ["source", "lookup", "changed", "unrelated", "off", "after"] {
        listed(&s, chat);
    }
    learn(&s, "source", "我的默认浏览器是 Vivaldi。");
    let fact = s.list_workspace_memories(5).unwrap().pop().unwrap();
    let question = "我的默认浏览器是什么？只回答软件名。";
    let mut replies = vec![];
    for (chat, q) in [
        ("lookup", question),
        ("changed", question),
        ("unrelated", "曲子的作者是谁？"),
        ("off", question),
    ] {
        if chat == "off" {
            s.conversation_memory(chat, Some(worldbase_protocol::types::MemoryMode::ReadOnly))
                .unwrap();
        }
        append(&s, chat, "user", q);
        let id = append(&s, chat, "assistant", "Vivaldi");
        s.link_direct_memory_answer(chat, q, std::slice::from_ref(&fact.id))
            .unwrap();
        if chat == "off" {
            s.conversation_memory(chat, Some(worldbase_protocol::types::MemoryMode::Normal))
                .unwrap();
        }
        if chat == "changed" {
            s.update_message_content(id, "另一个回答").unwrap();
        }
        replies.push((chat, id));
    }
    assert_eq!(
        s.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT count(*) FROM messages WHERE memory_withheld=1",
                [],
                |r| r.get::<_, u32>(0)
            )
            .unwrap(),
        0
    );
    assert_eq!(
        s.memory_conn
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM memory_answer_links", [], |r| r
                .get::<_, u32>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        s.get_workspace_memory(&fact.id)
            .unwrap()
            .unwrap()
            .lifecycle
            .evidence_count,
        1
    );
    learn(&s, "after", "请忘记我的默认浏览器。");
    for (chat, id) in replies {
        let text = if chat == "changed" {
            "另一个回答"
        } else {
            "Vivaldi"
        };
        let view = s
            .cross_chat_view(Some("after"), chat, &[(id, text)])
            .unwrap();
        assert_eq!(view.visible.contains(&id), chat != "lookup", "{chat}");
    }
    assert_eq!(
        s.memory_conn
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM memory_answer_links", [], |r| r
                .get::<_, u32>(0))
            .unwrap(),
        0
    );
}

#[test]
fn answer_proofs_are_recent_bounded_and_never_count_as_confirmations() {
    let s = Store::open(Path::new(":memory:")).unwrap();
    for chat in ["source", "lookup", "after"] {
        listed(&s, chat);
    }
    learn(&s, "source", "我的默认终端是 WezTerm。");
    let fact = s.list_workspace_memories(5).unwrap().pop().unwrap();
    let question = "我的默认终端是什么？";
    let mut replies = vec![];
    for _ in 0..40 {
        append(&s, "lookup", "user", question);
        replies.push(append(&s, "lookup", "assistant", "**WezTerm**。"));
        for _ in 0..2 {
            s.link_direct_memory_answer("lookup", question, std::slice::from_ref(&fact.id))
                .unwrap();
        }
    }
    let ids =
        {
            let db = s.memory_conn.lock().unwrap();
            let mut q = db.prepare(
            "SELECT answer_id FROM memory_answer_links WHERE entry_id=?1 ORDER BY answer_id"
        ).unwrap();
            q.query_map([&fact.id], |r| r.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<i64>>>()
                .unwrap()
        };
    assert_eq!(ids, replies[24..]);
    let unchanged = s.get_workspace_memory(&fact.id).unwrap().unwrap();
    assert_eq!(unchanged.lifecycle.evidence_count, 1);
    assert_eq!(unchanged.lifecycle.revision, 1);
    learn(&s, "after", "请忘记我的默认终端。");
    let checks: Vec<_> = replies.iter().map(|id| (*id, "**WezTerm**。")).collect();
    let visible = s
        .cross_chat_view(Some("after"), "lookup", &checks)
        .unwrap()
        .visible;
    for id in ids {
        assert!(!visible.contains(&id));
    }
    let db = s.memory_conn.lock().unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM memory_answer_links", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        0
    );
}

#[test]
fn withdrawing_a_project_rule_withholds_its_verified_answers_across_revisions() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let learn = |chat: &str, text: &str| {
        listed(&store, chat);
        append(&store, chat, "user", text);
        store.ingest_workspace_memories(&json!({
            "userMessages":[text], "sourceConversationId":chat,"sourceSessionId":format!("run-{chat}"),
            "targetProjectId":"alpha", "scopes":[{"scopeType":"project","scopeId":"alpha"}],
        })).unwrap()
    };
    let ask = |entry: &str, chat: &str, question: &str, answer: &str| {
        listed(&store, chat);
        append(&store, chat, "user", question);
        let id = append(&store, chat, "assistant", answer);
        store
            .link_direct_memory_answer(chat, question, &[entry.to_owned()])
            .unwrap();
        id
    };
    let visible = |chat, id, text| {
        store
            .cross_chat_view(Some("elsewhere"), chat, &[(id, text)])
            .unwrap()
            .visible
            .contains(&id)
    };
    listed(&store, "elsewhere");
    let entry = learn("baseline", "本项目的发布流程是先测试，再构建，最后验收。")
        .pop()
        .unwrap();
    let q = "项目发版流程是怎样的？";
    let old = ask(&entry.id, "lookup", q, "测试 → 构建 → 验收");
    let edit = learn("edit", "本项目发布流程在构建后加一步交接复核。")
        .pop()
        .unwrap();
    assert_eq!(entry.id, edit.id);
    let new = ask(&edit.id, "lookup-edited", q, "测试、构建、交接复核、验收。");
    let wrong = ask(&edit.id, "wrong", q, "测试、交接复核、构建、验收");
    let other = ask(
        &edit.id,
        "other",
        "本项目调研流程怎么走？",
        "测试、构建、交接复核、验收。",
    );
    let labelled = learn(
        "named",
        "本项目的交付流程是先核对松针，再复核雪原，最后验收星图。",
    )
    .pop()
    .unwrap();
    let names = ask(
        &labelled.id,
        "labels",
        "交付流程怎么走？只列代号。",
        "松针 雪原 星图",
    );
    let extra = ask(
        &labelled.id,
        "more",
        "交付流程怎么走？只列代号。",
        "松针、雪原、星图。另外留意降雪。",
    );
    let progress = learn(
        "status",
        "本项目当前进度是已经完成北海模块，下一步验证南山模块。",
    )
    .pop()
    .unwrap();
    let ids = ask(
        &progress.id,
        "read-status",
        "项目进度怎么样？只列模块代号。",
        "北海、南山",
    );
    let partial = ask(
        &progress.id,
        "partial",
        "项目进度怎么样？只列模块代号。",
        "完成、验证",
    );
    assert!(visible("lookup", old, "测试 → 构建 → 验收"));
    learn("withdraw", "请忘记本项目的发布流程。");
    assert!(!visible("lookup", old, "测试 → 构建 → 验收"));
    assert!(!visible(
        "lookup-edited",
        new,
        "测试、构建、交接复核、验收。"
    ));
    assert!(visible("wrong", wrong, "测试、交接复核、构建、验收"));
    assert!(visible("other", other, "测试、构建、交接复核、验收。"));
    assert!(visible("read-status", ids, "北海、南山"));
    learn("withdraw-checkpoint", "请忘记本项目的进度。");
    assert!(!visible("read-status", ids, "北海、南山"));
    assert!(visible("partial", partial, "完成、验证"));
    assert!(visible("labels", names, "松针 雪原 星图"));
    learn("withdraw-labels", "请忘记本项目的交付流程。");
    assert!(!visible("labels", names, "松针 雪原 星图"));
    assert!(visible("more", extra, "松针、雪原、星图。另外留意降雪。"));
}

#[test]
fn previous_turn_across_the_cli_projection_requires_the_same_human_prefix() {
    for mode in ["same", "different", "branch"] {
        let s = Store::open(Path::new(":memory:")).unwrap();
        let source = s.create_conversation("terminal", None).unwrap().id;
        s.set_setting(
            &format!("cli.workspace.{source}"),
            &json!(std::env::temp_dir()),
        )
        .unwrap();
        let copy = format!("cli-{source}{}", if mode == "branch" { "_5" } else { "" });
        append(&s, &source, "user", "比较工具");
        learn(&s, &source, "我的默认浏览器是 Vivaldi。");
        listed(&s, &copy);
        let mut msgs = s.list_messages(&source, 20).unwrap();
        if mode == "different" {
            msgs[0].content = "比较资料".into();
        }
        s.replace_messages(&copy, &msgs).unwrap();
        learn(&s, &copy, "请忘记上一条消息。");
        assert_eq!(
            s.list_workspace_memories(10).unwrap().is_empty(),
            mode == "same",
            "{mode}"
        );
    }
}
