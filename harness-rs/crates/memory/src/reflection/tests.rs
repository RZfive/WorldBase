use super::*;

#[test]
fn concepts_are_actions_not_incidental_mentions() {
    assert!(intent::signals("帮我解释表格组件的实现原理").is_empty());
    assert_eq!(
        intent::signals("对比这两种配置，用表格列出差异"),
        [(Axis::Layout, Advice::Table)]
    );
    assert_eq!(
        intent::signals("Compare these transports in a table."),
        [(Axis::Layout, Advice::Table)]
    );
    assert_eq!(
        intent::signals("不要用表格说明"),
        [(Axis::Layout, Advice::Hold)]
    );
    assert!(!intent::eligible("翻译：请用表格对比"));
}

use serde_json::json;
use std::{path::Path, sync::Arc};
use worldbase_protocol::types::MemoryScopeRef;

fn fixture() -> Arc<Store> {
    Arc::new(Store::open(Path::new(":memory:")).unwrap())
}
fn context(project: &str, text: &str) -> ChatRunContext {
    let mut scopes = vec![MemoryScopeRef {
        scope_type: "user".into(),
        scope_id: "local-user".into(),
    }];
    if !project.is_empty() {
        scopes.push(MemoryScopeRef {
            scope_type: "project".into(),
            scope_id: project.into(),
        });
    }
    ChatRunContext {
        target_project_id: (!project.is_empty()).then(|| project.to_owned()),
        memory_query: Some(text.to_owned()),
        memory_scopes: scopes,
        ..Default::default()
    }
}
fn say(store: &Store, project: &str, chat: &str, text: &str) -> i64 {
    store.ensure_conversation(chat, "Chat", None).unwrap();
    let id = {
        let db = store.conn.lock().unwrap();
        db.execute("INSERT INTO messages(conversation_id,role,content,created_at) VALUES(?1,'user',?2,datetime('now'))",params![chat,text]).unwrap();
        db.last_insert_rowid()
    };
    store
        .reflect_on_turn(&context(project, text), None, chat, &[text.to_owned()])
        .unwrap();
    id
}

fn ask(s: &Store, project: &str, text: &str) -> String {
    s.reflection_prompt(&context(project, text), None)
        .unwrap()
        .map(|(prompt, _)| prompt)
        .unwrap_or_default()
}
const Q: &str = "这两个新方案各有什么优劣？";

#[test]
fn infer_on_independent_examples_without_turning_a_quote_into_a_global_rule() {
    let s = fixture();
    for i in 0..6 {
        say(&s, "a", "one", &format!("对比网关方案{i}，用表格列出"));
    }
    for chat in ["two", "three"] {
        say(&s, "a", chat, "对比网关方案5，用表格列出");
    }
    assert!(ask(&s, "a", Q).is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].support, 1);
    say(&s, "a", "four", "Compare the database options in a table.");
    say(&s, "a", "five", "帮我比较这两套部署策略，整理成对照表。");
    let hint = ask(&s, "a", Q);
    assert!(
        hint.contains("表格") && hint.contains("推断") && hint.contains("3 次"),
        "{hint}"
    );
    assert!(!hint.contains("网关") && !hint.contains("部署") && !hint.contains("database"));
    for q in [
        "修复我昨天遇到的错误。",
        "这次对比缓存方案",
        "请比较方案，分条列出。",
        "比较方案，只回答编号。",
        "比较该接口，表格展示。",
    ] {
        assert!(ask(&s, "a", q).is_empty(), "{q}");
    }
    assert!(ask(&s, "b", Q).is_empty());
    assert!(ask(&s, "", Q).is_empty());
    say(&s, "a", "negative", "对比这两个库，不要用表格。");
    assert!(ask(&s, "a", Q).is_empty());
    for i in 0..2 {
        say(
            &s,
            "a",
            &format!("again-{i}"),
            &format!("重新整理前端框架{i}的优缺点，改成分点列表。"),
        );
    }
    let hint = ask(&s, "a", Q);
    assert!(!hint.contains("表格") && hint.contains("分点"), "{hint}");
}

#[test]
fn a_short_correction_belongs_only_to_the_same_direct_user_task() {
    let s = fixture();
    for id in ["x", "y"] {
        say(&s, "p", id, &format!("帮我写本周{id}的进度汇报。"));
        say(&s, "p", id, "太啰嗦了，再短一点。");
    }
    let q = "整理一份发布交接文档。";
    let msg = ask(&s, "p", q);
    assert!(msg.contains("简明"), "{msg}");
    assert!(ask(&s, "p", "请详细说明并总结项目进展。").is_empty());
    assert!(ask(&s, "p", "调研一下下一个里程碑。").is_empty());
    s.conversation_memory("x", Some(MemoryMode::ReadOnly))
        .unwrap();
    s.conversation_memory("x", Some(MemoryMode::Normal))
        .unwrap();
    assert!(ask(&s, "p", q).is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].support, 1);
    s.delete_conversation("y").unwrap();
    assert!(s.reflection_view().unwrap().is_empty());
}

#[test]
fn stale_replayed_opted_out_and_replaced_sources_are_not_evidence() {
    let s = fixture();
    for (i, pattern) in [
        "这次帮我比较，用表格列出。",
        "请翻译英文：用表格对比一下。",
        "不要记录。对比看看，用表格。",
        "把原文里的要求改为分点说明，再比较一下。",
    ]
    .iter()
    .enumerate()
    {
        say(&s, "p", &i.to_string(), pattern);
    }
    assert!(s.reflection_view().unwrap().is_empty());
    let row = say(&s, "p", "one", "调研国产操作系统，请简明回答。");
    let ctx = context("p", "调研国产操作系统，请简明回答。");
    s.reflect_on_turn(
        &ctx,
        None,
        "one",
        &["调研国产操作系统，请简明回答。".into()],
    )
    .unwrap();
    s.reflect_on_turn(
        &ctx,
        None,
        "one",
        &["调研国产操作系统，用表格列出。".into()],
    )
    .unwrap();
    let rows = s.reflection_view().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].observations, 1);
    s.conn
        .lock()
        .unwrap()
        .execute("UPDATE messages SET content='unrelated' WHERE id=?1", [row])
        .unwrap();
    assert!(s.reflection_view().unwrap().is_empty());
}

#[test]
fn common_preferences_generalize_only_within_the_observed_topic_family() {
    let s = fixture();
    for (i, task) in [
        "对比两个版本",
        "比较框架优劣",
        "对该平台做调研",
        "调查服务器价格",
    ]
    .iter()
    .enumerate()
    {
        say(&s, "a", &format!("x{i}"), &format!("{task}，先说结论。"));
    }
    assert!(ask(&s, "a", "评审新方案").contains("先给出结论"));
    assert!(ask(&s, "a", "制定工作计划").is_empty());
    assert!(ask(&s, "b", "评审新方案").is_empty());
    say(&s, "a", "negative", "评审一下当前需求，先列依据。");
    assert!(ask(&s, "a", "评审新方案").is_empty());
    assert!(ask(&s, "a", "解释这个调整").is_empty());
}

fn settings(s: &Arc<Store>, v: serde_json::Value) -> serde_json::Value {
    serde_json::to_value(
        s.memory_settings(serde_json::from_value(v).unwrap())
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn only_portable_abstract_format_can_cross_projects_after_consent() {
    let s = fixture();
    let pair = |base: &str| {
        for i in 0..2 {
            let chat = format!("{base}{i}");
            say(
                &s,
                base,
                &chat,
                &format!("对比测试环境{chat}，请用表格列出。"),
            );
        }
    };
    pair("private1");
    pair("private2");
    assert!(ask(&s, "target", Q).is_empty());
    settings(&s, json!({"portableStyle":true}));
    assert!(ask(&s, "target", Q).is_empty());
    pair("p1");
    assert!(ask(&s, "target", Q).is_empty());
    pair("p2");
    let hint = ask(&s, "target", Q);
    assert!(hint.contains("表格") && hint.contains("共享"), "{hint}");
    assert!(!hint.contains("p1") && !hint.contains("环境"));
    assert!(ask(&s, "target", "比较当前项目的架构").is_empty());
    say(&s, "target", "counter", "比较两个试点，请分条列出。");
    assert!(ask(&s, "target", Q).is_empty());
    settings(&s, json!({"portableStyle":false}));
    settings(&s, json!({"portableStyle":true}));
    assert!(ask(&s, "other", Q).is_empty());
}

#[test]
fn controls_dismiss_groups_and_disallow_read_or_write_inference() {
    let s = fixture();
    for (i, t) in ["引擎", "存储", "路由"].iter().enumerate() {
        say(&s, "p", &i.to_string(), &format!("比较{t}，改成表格。"));
    }
    let state = settings(&s, json!({}));
    let id = &state["reflections"][0]["id"];
    assert!(state["reflections"][0]["ready"].as_bool().unwrap());
    let mut c = context("p", Q);
    assert!(s
        .reflection_prompt(&c, Some("another-role"))
        .unwrap()
        .is_none());
    c.memory_scopes.push(MemoryScopeRef {
        scope_type: "channel".into(),
        scope_id: "outside".into(),
    });
    assert!(s.reflection_prompt(&c, None).unwrap().is_none());
    settings(&s, json!({"learnWorkflows":false}));
    assert!(ask(&s, "p", Q).is_empty());
    say(&s, "p", "learn-off", "比较这两种平台，改成分点。");
    settings(&s, json!({"learnWorkflows":true,"useMemory":false}));
    assert!(ask(&s, "p", Q).is_empty());
    settings(&s, json!({"useMemory":true,"updateMemory":false}));
    say(&s, "p", "edit-off", "比较不同平台，改成分点。");
    assert!(ask(&s, "p", Q).contains("表格"));
    settings(&s, json!({"dismissReflection":id}));
    assert!(ask(&s, "p", Q).is_empty());
    assert!(s.reflection_view().unwrap().is_empty());
}

fn verified(
    s: &Store,
    chat: &str,
    language: &str,
    subject: &str,
    proof: WorkCheck,
    recovered: Option<bool>,
) -> Entry {
    use crate::WorkStep::*;
    let message = format!("修复{language} {subject}出现的问题。");
    say(s, "repo", chat, &message);
    let ctx = context("repo", &message);
    let entry = s
        .record_verified_workflow(
            &ctx,
            std::slice::from_ref(&message),
            chat,
            chat,
            &[Read, Edit, Check(proof)],
        )
        .unwrap()
        .unwrap();
    s.reflect_on_recovery(
        &ctx,
        None,
        chat,
        &message,
        &entry,
        &recovered
            .into_iter()
            .map(|b| (proof, b))
            .collect::<Vec<_>>(),
    )
    .unwrap();
    entry
}

#[test]
fn a_stack_specific_rule_retires_only_the_corresponding_recovery() {
    let s = fixture();
    for (i, subject) in ["保存失败", "刷新无响应"].iter().enumerate() {
        verified(
            &s,
            &format!("r{i}"),
            "Rust",
            subject,
            WorkCheck::CargoTest,
            Some(true),
        );
        verified(
            &s,
            &format!("f{i}"),
            "Flutter",
            subject,
            WorkCheck::FlutterTest,
            Some(true),
        );
    }
    let explicitly = "本项目Rust修复流程是先检查日志，再做最小测试。";
    let saved = s
        .ingest_workspace_memories(&json!({
            "scopes":[{"scopeType":"project","scopeId":"repo"}],
            "userMessages":[explicitly], "sourceSessionId":"fixed", "targetProjectId":"repo"
        }))
        .unwrap();
    assert_eq!(saved.len(), 1);
    assert!(ask(&s, "repo", "修复 Rust 缓存").is_empty());
    assert!(ask(&s, "repo", "修复 Flutter 缓存").contains("flutter test"));
}

#[test]
fn engineering_follow_through_preserves_the_primary_task_and_component() {
    use crate::WorkStep::*;
    let s = fixture();
    for (group, request, kind) in [
        ("feature", "给 Rust 新增{}接口并运行测试", "implement"),
        ("optimization", "优化 Rust {}加载性能并运行测试", "optimize"),
        ("refactor", "重构 Rust {}模块并运行测试", "refactor"),
    ] {
        for (i, noun) in ["搜索", "浏览"].into_iter().enumerate() {
            let chat = format!("{group}-{i}");
            let text = request.replace("{}", noun);
            say(&s, "repo", &chat, &text);
            let ctx = context("repo", &text);
            let entry = s
                .record_verified_workflow(
                    &ctx,
                    std::slice::from_ref(&text),
                    &chat,
                    &chat,
                    &[Read, Edit, Check(WorkCheck::CargoTest)],
                )
                .unwrap()
                .unwrap();
            s.reflect_on_recovery(
                &ctx,
                None,
                &chat,
                &text,
                &entry,
                &[(WorkCheck::CargoTest, false)],
            )
            .unwrap();
            let unseen = request.replace("{}", "消息");
            assert_eq!(intent::task(&unseen), Some(kind));
            assert_eq!(
                ask(&s, "repo", &unseen).contains("修改后 cargo test 仍失败"),
                i == 1
            );
            assert!(ask(&s, "repo", &unseen.replace("Rust", "Flutter")).is_empty());
            assert!(ask(&s, "repo", &format!("只读分析，{unseen}")).is_empty());
        }
    }
    let forget = "请忘记你推断的修复经验。";
    assert_eq!(
        s.withdraw_reflection(&context("repo", forget), None, forget)
            .unwrap(),
        Some(false)
    );
    say(&s, "repo", "objection", "重构 Rust 文件时不要再重跑。");
    assert!(ask(&s, "repo", "重构 Rust 文件").is_empty());
    assert!(ask(&s, "repo", "新增 Rust 设置接口").contains("cargo test"));
    assert!(ask(&s, "repo", "降低 Rust 页面加载耗时").contains("cargo test"));
    for (index, text) in [
        "优化 Rust 启动性能时不要再重跑吗？",
        "有人建议优化 Rust 加载耗时时不要再重跑。",
        "这次优化 Rust 启动性能时不要再重跑。",
        "优化 Rust 和 Flutter 速度时不要再重跑。",
    ]
    .iter()
    .enumerate()
    {
        say(&s, "repo", &format!("context-{index}"), text);
        assert!(
            ask(&s, "repo", "降低 Rust 页面加载耗时").contains("cargo test"),
            "{text}"
        );
    }
    say(
        &s,
        "repo",
        "opt-objection",
        "优化 Rust 启动性能时不要再重跑。",
    );
    assert!(ask(&s, "repo", "降低 Rust 页面加载耗时").is_empty());
    assert!(ask(&s, "repo", "新增 Rust 设置接口").contains("cargo test"));
    say(
        &s,
        "repo",
        "feature-objection",
        "When adding a Rust API, do not rerun the previous check.",
    );
    assert!(ask(&s, "repo", "实现 Rust 导入功能").is_empty());
}

#[test]
fn a_negative_rust_example_does_not_erase_a_different_recovery() {
    let s = fixture();
    for (i, subject) in ["保存失败", "字体错误"].iter().enumerate() {
        verified(
            &s,
            &format!("rust{i}"),
            "Rust",
            subject,
            WorkCheck::CargoTest,
            Some(true),
        );
        verified(
            &s,
            &format!("mobile{i}"),
            "Flutter",
            subject,
            WorkCheck::FlutterTest,
            Some(true),
        );
    }
    let rust = "修复 Rust 数据不同步";
    let mobile = "修复 Flutter 文字错位";
    assert!(ask(&s, "repo", rust).contains("cargo test"));
    assert!(ask(&s, "repo", mobile).contains("flutter test"));
    for (index, text) in [
        "修复 Rust 的权限问题时不要再重跑吗？",
        "他说修复 Rust 后不要再重跑。",
        "有同事建议修复 Rust 后不要再重跑。",
        "为什么修复 Rust 时不要再重跑？",
        "For now, do not rerun the tests after fixing Rust.",
        "If we fix Rust, don't rerun the tests.",
        "修复 Rust 和 Flutter 时不要再重跑。",
        "修复 Rust 数据时不要忘记重跑。",
        "Do not forget to rerun after fixing Rust.",
        "仅这次修复 Rust 时不要再重跑。",
        "修复 Rust 的按钮文本『别再重跑』。",
    ]
    .iter()
    .enumerate()
    {
        say(&s, "repo", &format!("opinion-{index}"), text);
        assert!(ask(&s, "repo", rust).contains("cargo test"), "{text}");
    }
    say(&s, "repo", "dispute", "修复 Rust 模块时不要再重跑。");
    assert!(ask(&s, "repo", rust).is_empty());
    assert!(ask(&s, "repo", mobile).contains("flutter test"));
}

#[test]
fn derived_repair_is_bound_to_a_live_verified_routine_not_a_command_string() {
    let s = fixture();
    let query = "排查 Rust 模块出现的导出错误。";
    verified(
        &s,
        "a",
        "Rust",
        "刷新卡顿",
        WorkCheck::CargoTest,
        Some(true),
    );
    assert!(ask(&s, "repo", query).is_empty());
    let e = verified(
        &s,
        "b",
        "Rust",
        "映射失败",
        WorkCheck::CargoTest,
        Some(true),
    );
    let lesson = ask(&s, "repo", query);
    assert!(
        lesson.contains("复现") && lesson.contains("cargo test"),
        "{lesson}"
    );
    assert!(!lesson.contains("卡顿") && !lesson.contains("映射"));
    assert!(ask(&s, "repo", "排查 Flutter 模块出现的导出错误。").is_empty());
    assert!(ask(&s, "repo", "只读分析，修复 Rust 该怎么做？").is_empty());
    assert!(ask(&s, "other", query).is_empty());
    verified(
        &s,
        "c",
        "Rust",
        "写入错误",
        WorkCheck::CargoCheck,
        Some(false),
    );
    assert!(
        ask(&s, "repo", query).is_empty(),
        "pending alternative must suspend advice"
    );
    let next = verified(
        &s,
        "d",
        "Rust",
        "配置无法解析",
        WorkCheck::CargoCheck,
        Some(false),
    );
    assert_eq!(e.id, next.id);
    assert!(ask(&s, "repo", query).is_empty());
    verified(
        &s,
        "e",
        "Rust",
        "类型匹配",
        WorkCheck::CargoCheck,
        Some(false),
    );
    let lesson = ask(&s, "repo", query);
    assert!(
        lesson.contains("cargo check")
            && lesson.contains("进一步")
            && !lesson.contains("cargo test"),
        "{lesson}"
    );
    assert!(s.delete_workspace_memory(&e.id).unwrap());
    assert!(ask(&s, "repo", query).is_empty());
    let n: i64 = s
        .memory_conn
        .lock()
        .unwrap()
        .query_row("SELECT count(*) FROM memory_reflections", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0);
}

#[test]
fn mere_success_never_implies_an_observed_failure() {
    let s = fixture();
    for (chat, description) in [("a", "路由"), ("b", "账户"), ("c", "设置")] {
        verified(&s, chat, "前端", description, WorkCheck::NodeTest, None);
    }
    assert!(ask(&s, "repo", "修复前端编辑框的问题").is_empty());
    assert!(s.reflection_view().unwrap().is_empty());
}

#[test]
fn every_group_is_bounded_and_expires_even_without_a_cleanup_job() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("app.sqlite");
    {
        let s = Store::open(&file).unwrap();
        for i in 0..48 {
            say(
                &s,
                "p",
                &format!("chat-{i}"),
                &format!("比较产品{i}，请用表格列出不同点。"),
            );
        }
        let r = s.reflection_view().unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].support, 8);
        assert_eq!(r[0].observations, 8);
    }
    let s = Store::open(&file).unwrap();
    assert!(ask(&s, "p", Q).contains("表格"));
    s.memory_conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE memory_reflections SET created=unixepoch('now','-31 days')",
            [],
        )
        .unwrap();
    assert!(ask(&s, "p", Q).is_empty());
    say(&s, "p", "new", "比较新包，改成分点列出。");
    let rows = s.reflection_view().unwrap();
    assert_eq!(rows[0].observations, 1);
}

#[test]
fn withholding_a_previous_message_also_retires_its_vote() {
    let s = fixture();
    say(&s, "p", "c", "比较包管理方案，用表格列出。");
    let command = "请忘记上一条消息。";
    say(&s, "p", "c", command);
    let input = json!({"userMessages":[command],"sourceSessionId":"new","sourceConversationId":"c",
        "scopes":context("p",command).memory_scopes,"targetProjectId":"p"});
    assert_eq!(s.withdraw_current_memory(&input).unwrap(), Some(true));
    assert!(s.reflection_view().unwrap().is_empty());
}

const OPTIONS:&str="比较以下两个服务，替我推荐一个。甲：月费 85 元，响应时间 200 ms。乙：月费 100 元，响应时间 160 ms。只答甲或乙。";
fn episode(i: usize, second: bool, base: &str) -> String {
    let mut options = [
        format!("月费 {} 元，延迟 82 毫秒{base}", 38 + i),
        format!("月费 {} 元，延迟 23 毫秒", 63 + i),
    ];
    if second {
        options.reverse();
    }
    format!("比较两项服务。A：{}。B：{}。", options[0], options[1])
}

#[test]
fn infer_latent_priorities_only_from_varied_grounded_tradeoffs() {
    let s = fixture();
    for i in 0..4 {
        let chat = format!("case{i}");
        let second = i % 2 == 1;
        let query = episode(i, second, "");
        let decision = if second { "我选B。" } else { "我选A。" };
        if i < 2 {
            say(&s, "project", &chat, &format!("{query}{decision}"));
        } else {
            say(&s, "project", &chat, &query);
            say(&s, "project", &chat, decision);
        }
        if i < 3 {
            assert!(ask(&s, "project", OPTIONS).is_empty());
        }
    }
    let output = ask(&s, "project", OPTIONS);
    assert!(output.contains("较低的持续费用"), "{output}");
    assert!(!output.contains("82") && !output.contains("毫秒"));
    let view = settings(&s, json!({}));
    assert_eq!(view["reflections"][0]["choice"]["action"], "runningCost");
    assert_eq!(view["reflections"][0]["support"], 4);
    assert!(ask(&s, "different", OPTIONS).is_empty());
    assert!(ask(&s, "project", "比较两种数据结构").is_empty());
    assert!(ask(&s, "project", &format!("延迟优先。{OPTIONS}")).is_empty());
    assert!(ask(&s, "project", &format!("{OPTIONS}我选乙。")).is_empty());
    for i in 0..4 {
        let second = i % 2 == 0;
        let choice = if second { "A" } else { "B" };
        say(
            &s,
            "project",
            &format!("shift{i}"),
            &format!("{}我选择{choice}。", episode(i + 9, second, "")),
        );
        let res = ask(&s, "project", OPTIONS);
        if i < 3 {
            assert!(res.is_empty(), "{res}");
        } else {
            assert!(
                res.contains("响应延迟") && !res.contains("持续费用"),
                "{res}"
            );
        }
    }
}

#[test]
fn confounding_position_pressure_and_incomparable_units_do_not_become_preferences() {
    let s = fixture();
    for i in 0..6 {
        let second = i % 2 == 1;
        let choice = if second { "B" } else { "A" };
        say(
            &s,
            "fixed",
            &format!("f{i}"),
            &format!("{}我选择A。", episode(i, false, "")),
        );
        say(
            &s,
            "forced",
            &format!("r{i}"),
            &format!(
                "公司要求是月费最低。{}我选择{choice}。",
                episode(i, second, "")
            ),
        );
        say(
            &s,
            "correlated",
            &format!("c{i}"),
            &format!(
                "{}我选择{choice}。",
                episode(i, second, ",磁盘占用 20 MB").replace("23 毫秒", "23 毫秒，磁盘占用 80 MB")
            ),
        );
        say(
            &s,
            "units",
            &format!("u{i}"),
            &format!(
                "{}我选择{choice}。",
                episode(i, second, "").replace("元，延迟 82", "美元，延迟 82")
            ),
        );
    }
    for name in ["fixed", "forced", "correlated", "units"] {
        assert!(ask(&s, name, OPTIONS).is_empty(), "{name}");
    }
    for x in ["forced", "units"] {
        assert!(!s.reflection_view().unwrap().iter().any(|r| r.project == x));
    }
}

#[test]
fn contrast_normalizes_units_but_does_not_invent_a_user_decision() {
    let operands="Compare these tools. Option A: latency 0.3 s, peak memory 520 MiB; Option B: latency 90 ms, peak memory 1 GiB.";
    assert!(decision::selection(operands).is_none());
    let selected = decision::selection("I chose B.").unwrap();
    let data = decision::observation(&selected, Some(operands));
    assert!(matches!(data, Some((Advice::Tradeoff(_), ""))), "{data:?}");
    for statement in [
        "客户说我选A",
        "What if I choose A?",
        "I recommend A.",
        "I chose C.",
        "我选 A 或 B。",
        "我选择B，但是担心价格",
    ] {
        assert!(decision::selection(statement).is_none(), "{statement}");
    }
}

const TABLE: &str = "|目标|结果|\n|---|:---:|\n|one|ok|\n|two|no|";
fn answer(s: &Store, chat: &str, text: &str) -> i64 {
    let db = s.conn.lock().unwrap();
    db.execute("INSERT INTO messages(conversation_id,role,content,created_at) VALUES(?1,'assistant',?2,datetime('now'))",params![chat,text]).unwrap();
    db.last_insert_rowid()
}

#[test]
fn praise_requires_feedback_on_a_visible_unambiguous_layout() {
    let s = fixture();
    let mut last = 0;
    for i in 0..3 {
        let chat = format!("p{i}");
        say(&s, "p", &chat, &format!("比较路由器{i}的不同套餐"));
        last = answer(&s, &chat, TABLE);
        assert!(ask(&s, "p", Q).is_empty());
        say(
            &s,
            "p",
            &chat,
            [
                "这种排版很清楚。",
                "This layout is easy to read!",
                "这样的格式挺好读",
            ][i],
        );
    }
    let hint = ask(&s, "p", Q);
    assert!(
        hint.contains("表格") && !hint.contains("|目标|") && !hint.contains("one"),
        "{hint}"
    );
    s.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE messages SET content='not a table' WHERE id=?1",
            [last],
        )
        .unwrap();
    assert!(ask(&s, "p", Q).is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].support, 2);
    say(&s, "p", "c", "对比网关实现");
    answer(&s, "c", TABLE);
    say(&s, "p", "c", "这个格式非常直观");
    assert!(ask(&s, "p", Q).contains("表格"));
    say(&s, "p", "n", "查看缓存策略有什么区别");
    answer(&s, "n", TABLE);
    say(&s, "p", "n", "这种排版太乱了");
    assert!(ask(&s, "p", Q).is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].choice, Advice::Hold);
}

#[test]
fn never_infer_layout_from_unattributed_content() {
    let s = fixture();
    for (i, body) in [
        "It looks good.".into(),
        format!("{TABLE}\n- a\n- b"),
        format!("~~~\n{TABLE}\n~~~"),
        "1. Only one".into(),
        "|row|col|\n|---|---|\n|one|ok|".into(),
        "Use a table for everything.".into(),
        "> - one\n> - two".into(),
        TABLE.into(),
        TABLE.into(),
        TABLE.into(),
    ]
    .iter()
    .enumerate()
    {
        let chat = i.to_string();
        say(&s, "p", &chat, &format!("比较方案{i}的性能差异"));
        let id = answer(&s, &chat, body);
        if i == 7 {
            s.conn
                .lock()
                .unwrap()
                .execute("UPDATE messages SET memory_withheld=1 WHERE id=?1", [id])
                .unwrap();
        }
        if i == 8 {
            answer(&s, &chat, "- A\n- B");
        }
        say(
            &s,
            "p",
            &chat,
            if i == 9 {
                "很好，谢谢"
            } else {
                "这样的排版很直观"
            },
        );
    }
    assert!(s.reflection_view().unwrap().is_empty());
    assert_eq!(intent::layout("- 一\n- 二"), Some(Advice::Bullets));
}

#[test]
fn cannot_attach_a_follow_up_to_an_import_or_a_task_in_another_project() {
    let s = fixture();
    for i in 0..6 {
        let chat = i.to_string();
        say(&s, "one", &chat, &format!("帮我概括迭代{i}的内容。"));
        match i {
            0 => {
                settings(&s, json!({"clearReflections":true}));
            }
            1 => {
                settings(&s, json!({"learnWorkflows":false}));
                settings(&s, json!({"learnWorkflows":true}));
            }
            2 => {
                s.memory_conn
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE memory_reflection_anchors SET created=unixepoch('now','-8 days')",
                        [],
                    )
                    .unwrap();
            }
            3 => {
                s.conn
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE messages SET content='请总结文档' WHERE conversation_id=?1",
                        [&chat],
                    )
                    .unwrap();
            }
            4 => {
                s.conn.lock().unwrap().execute("INSERT INTO messages(conversation_id,role,content,created_at) VALUES(?1,'user','帮我总结这一篇',datetime('now'))",[&chat]).unwrap();
            }
            _ => {}
        };
        say(&s, if i == 5 { "two" } else { "one" }, &chat, "太长了。");
    }
    assert!(s.reflection_view().unwrap().is_empty());
}

#[test]
fn a_stated_default_retires_old_votes_instead_of_just_hiding_them() {
    let s = fixture();
    for i in 0..3 {
        say(
            &s,
            "p",
            &i.to_string(),
            &format!("汇总任务{i}工作进展，请简明回答。"),
        );
    }
    let task = "请写一份本周工作小结";
    assert!(ask(&s, "p", task).contains("简明"));
    let card = s
        .save_workspace_memory(
            &serde_json::from_value(json!({
                "scopeType":"user","scopeId":"local-user","memoryType":"user_trait","title":"回复",
                "summary":"用户偏好详细回复","pinned":true
            }))
            .unwrap(),
        )
        .unwrap();
    assert!(ask(&s, "p", task).is_empty());
    for i in 3..6 {
        say(
            &s,
            "p",
            &i.to_string(),
            &format!("总结任务{i}工作进展，请简明回答。"),
        );
    }
    assert!(s.reflection_view().unwrap().is_empty());
    assert!(s.delete_workspace_memory(&card.id).unwrap());
    assert!(ask(&s, "p", task).is_empty());
}

#[test]
fn no_cross_project_override_of_a_local_dissent_or_nontransferable_correction() {
    let s = fixture();
    settings(&s, json!({"portableStyle":true}));
    for base in ["west", "east"] {
        for i in 0..2 {
            let id = format!("{base}{i}");
            say(&s, base, &id, &format!("比较{id}的配置，请用表格。"));
        }
    }
    assert!(ask(&s, "other", Q).contains("表格"));
    say(&s, "other", "h", "评审这个设计，请分点写。");
    assert!(ask(&s, "other", Q).is_empty());
    assert!(ask(&s, "third", Q).contains("表格"));
    say(&s, "west", "k", "比较本项目的两种架构，不要用表格。");
    assert!(ask(&s, "third", Q).is_empty());
}

#[test]
fn adjectives_and_component_names_are_not_instructions() {
    for text in [
        "服务器响应时间太长了，帮我修复",
        "Review why the queue is too long.",
        "Explain a join in a database table.",
        "Compare how to build a table widget.",
        "请分析使用表格组件的性能",
    ] {
        assert!(intent::signals(text).is_empty(), "{text}");
    }
}

#[test]
fn reordered_replays_and_a_fixed_letter_are_not_independent_decisions() {
    let s = fixture();
    for i in 0..8 {
        let b = i % 2 == 0;
        let label = if b { "B" } else { "A" };
        say(
            &s,
            "repeats",
            &format!("x{i}"),
            &format!("主题{i}。{}我选{label}。", episode(0, b, "")),
        );
        let mut query = episode(i, b, "");
        if b {
            query = query
                .replace("A：", "ZZ：")
                .replace("B：", "A：")
                .replace("ZZ：", "B：");
        }
        say(&s, "letters", &format!("y{i}"), &format!("{query}我选A。"));
    }
    assert!(ask(&s, "repeats", OPTIONS).is_empty());
    assert!(ask(&s, "letters", OPTIONS).is_empty());
}

#[test]
fn inference_withdrawal_is_scoped_deliberate_and_cannot_wipe_stated_preferences() {
    let s = fixture();
    for q in [
        "用户说忘掉推断的偏好",
        "请忘记我的默认浏览器。",
        "请忘记你推断的偏好，同时把历史也删了",
        "Please forget my preferences.",
        "忘记我的选择偏好？",
    ] {
        assert!(!is_reflection_withdrawal(q), "{q}");
    }
    for q in [
        "忘掉推断的偏好",
        "清除你对我排版偏好的推断",
        "Please forget my inferred preferences.",
        "请删除推断的选择偏好。",
    ] {
        assert!(is_reflection_withdrawal(q), "{q}");
    }
    for p in ["a", "b"] {
        for i in 1..4 {
            let chat = format!("{p}{i}");
            say(
                &s,
                p,
                &chat,
                &format!("比较{chat}平台，用表格展示，先说结论。"),
            );
        }
    }
    let request = "请忘记你推断的格式偏好。";
    let mut ctx = context("a", request);
    ctx.memory_mode = MemoryMode::ReadOnly;
    assert_eq!(s.withdraw_reflection(&ctx, None, request).unwrap(), None);
    assert!(ask(&s, "a", Q).contains("表格"));
    ctx.memory_mode = MemoryMode::Normal;
    assert_eq!(
        s.withdraw_reflection(&ctx, None, request).unwrap(),
        Some(true)
    );
    let msg = ask(&s, "a", Q);
    assert!(msg.contains("结论") && !msg.contains("表格"));
    assert!(ask(&s, "b", Q).contains("表格"));
}

#[test]
fn dismissing_a_rule_does_not_resurrect_a_broader_inference() {
    let s = fixture();
    for task in ["调研", "审查", "对比"] {
        for i in 0..3 {
            let title = format!("{task}引擎{i}");
            say(&s, "repo", &title, &format!("{title}，先给结论。"));
        }
    }
    let id = s
        .reflection_view()
        .unwrap()
        .into_iter()
        .find(|r| r.task == "compare")
        .unwrap()
        .id;
    settings(&s, json!({"dismissReflection":id}));
    assert!(ask(&s, "repo", Q).is_empty());
    assert!(ask(&s, "repo", "解释新功能的用法").contains("结论"));
}

#[test]
fn evidence_about_cost_vs_latency_is_not_evidence_about_cost_vs_memory() {
    let s = fixture();
    for i in 0..4 {
        let b = i % 2 == 0;
        say(
            &s,
            "a",
            &i.to_string(),
            &format!("{}我选{}。", episode(i, b, ""), if b { "B" } else { "A" }),
        );
    }
    assert!(ask(&s, "a", OPTIONS).contains("持续费用"));
    assert!(ask(
        &s,
        "a",
        "比较两个工具。甲：月费10元，内存占用50MB。乙：月费20元，内存占用10MB。"
    )
    .is_empty());
}

#[test]
fn the_same_task_can_have_opposing_preferences_for_different_audiences() {
    for reverse in [false, true] {
        let s = fixture();
        for i in 0..3 {
            for mgr in [true, false] {
                let audience = if mgr {
                    ["管理层", "领导", "老板"][i]
                } else {
                    ["开发同事", "研发团队", "技术组"][i]
                };
                let presentation = if mgr ^ reverse {
                    "用表格列出"
                } else {
                    "请分点说明"
                };
                let msg = format!("给{audience}比较产品{i}的优缺点，{presentation}。");
                say(&s, "p", &format!("{mgr}-{i}"), &msg);
            }
        }
        for (prompt, mgr) in [
            ("Compare the new options for our engineers.", false),
            ("Compare the new options for the executives.", true),
            ("面向工程师对比不同服务。", false),
            ("面向决策者比较两项新方案", true),
        ] {
            let lesson = ask(&s, "p", prompt);
            assert_eq!(lesson.contains("表格"), mgr ^ reverse, "{prompt}, {lesson}");
            assert_eq!(
                lesson.contains("分点"),
                !(mgr ^ reverse),
                "{prompt}, {lesson}"
            );
            assert!(lesson.contains("仅限面向"));
        }
        assert!(ask(&s, "p", Q).is_empty());
        assert!(ask(&s, "p", "给客户对比版本").is_empty());
        assert!(ask(&s, "p", "给老板和工程师比较不同的云服务。").is_empty());
        assert!(ask(&s, "p", "Compare for developers and managers.").is_empty());
        assert!(ask(&s, "p", "比较两份来自管理层的提案").is_empty());
        assert!(ask(&s, "z", "写给老板，对比两家公司的方案。").is_empty());
    }
}
#[test]
fn audience_specific_corrections_are_scoped_and_do_not_become_the_users_own_decisions() {
    let s = fixture();
    for i in 0..2 {
        let chat = i.to_string();
        say(&s, "a", &chat, &format!("给新同事解释第{i}种算法的原理。"));
        say(&s, "a", &chat, "太简略了，再详细一点。");
    }
    assert!(ask(&s, "a", "Explain request handling for beginners.").contains("补充必要细节"));
    assert!(ask(&s, "a", "向产品团队解释业务流程").is_empty());
    assert!(ask(&s, "a", "解释业务流程").is_empty());
    for i in 0..4 {
        let b = i % 2 == 0;
        say(
            &s,
            "a",
            &format!("choice-{i}"),
            &format!(
                "给客户{}我选{}。",
                episode(i, b, ""),
                if b { "B" } else { "A" }
            ),
        );
    }
    assert!(ask(&s, "a", OPTIONS).is_empty());
    assert_eq!(s.reflection_view().unwrap().len(), 1);
    assert_eq!(s.reflection_view().unwrap()[0].audience, "初学者");
}

#[test]
fn catalog_pruning_retires_prior_evidence_even_if_a_conversation_reappears() {
    let s = fixture();
    for chat in ["a", "b", "c"] {
        say(&s, "p", chat, &format!("比较基础库{chat}，请用表格列出。"));
        s.update_conversation_metadata(chat, None, Some(true), None)
            .unwrap();
    }
    assert!(ask(&s, "p", Q).contains("表格"));
    assert_eq!(
        s.unlist_conversations_except(&["a".into(), "b".into()])
            .unwrap(),
        1
    );
    assert_eq!(s.list_messages("c", 10).unwrap().len(), 1);
    assert!(ask(&s, "p", Q).is_empty());
    s.update_conversation_metadata("c", None, Some(true), None)
        .unwrap();
    assert!(ask(&s, "p", Q).is_empty());
    say(&s, "p", "c", "比较新的存储库，请用表格列出。");
    assert!(ask(&s, "p", Q).contains("表格"));
}

fn projected(s: &Store) -> (String, String) {
    let source = s.create_conversation("cli", None).unwrap().id;
    s.set_setting(
        &format!("cli.workspace.{source}"),
        &json!(std::env::temp_dir()),
    )
    .unwrap();
    let copy = format!("cli-{source}");
    say(s, "p", &source, "比较文档   格式，用表格列出。");
    s.ensure_conversation(&copy, "copy", None).unwrap();
    s.replace_messages(&copy, &s.list_messages(&source, 20).unwrap())
        .unwrap();
    s.update_conversation_metadata(&copy, None, Some(true), None)
        .unwrap();
    (source, copy)
}

#[test]
fn only_an_actual_change_to_the_primary_projection_retires_its_source() {
    for action in ["unlist", "prune", "delete", "edit"] {
        let s = fixture();
        let (source, copy) = projected(&s);
        let branch = format!("{copy}_2");
        s.ensure_conversation(&branch, "fork", None).unwrap();
        s.delete_conversation(&branch).unwrap();
        let mut msgs = s.list_messages(&source, 20).unwrap();
        msgs[0].content = "比较文档 格式，用表格列出。".into();
        s.replace_messages(&copy, &msgs).unwrap();
        assert_eq!(s.reflection_view().unwrap().len(), 1);
        match action {
            "unlist" => {
                s.update_conversation_metadata(&copy, None, Some(false), None)
                    .unwrap();
            }
            "prune" => {
                s.unlist_conversations_except(&[]).unwrap();
            }
            "edit" => {
                msgs[0].content = "比较新的工具。".into();
                s.replace_messages(&copy, &msgs).unwrap();
            }
            _ => s.delete_conversation(&copy).unwrap(),
        }
        assert!(s.reflection_view().unwrap().is_empty(), "{action}");
        assert_eq!(s.list_messages(&source, 20).unwrap().len(), 1);
    }
}

#[test]
fn withdrawing_the_previous_turn_in_the_copy_retires_the_original_vote() {
    let s = fixture();
    let (source, copy) = projected(&s);
    let command = "请忘记我的上一条消息。";
    say(&s, "p", &copy, command);
    let request = json!({"userMessages":[command],"sourceSessionId":"remove","sourceConversationId":copy,
        "scopes":context("p",command).memory_scopes,"targetProjectId":"p"});
    assert_eq!(s.withdraw_current_memory(&request).unwrap(), Some(true));
    assert!(s.reflection_view().unwrap().is_empty());
    for chat in [copy, source] {
        let hidden: bool = s
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT memory_withheld FROM messages WHERE conversation_id=?1 ORDER BY id LIMIT 1",
                [chat],
                |row| row.get(0),
            )
            .unwrap();
        assert!(hidden);
    }
}

#[test]
#[ignore = "SQLite stress run, use --ignored --nocapture"]
fn feedback_under_sustained_load() {
    use std::time::Instant;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("app.sqlite");
    let start = Instant::now();
    let topics = [
        "评审接口",
        "比较候选项",
        "解释新概念",
        "修复缺陷",
        "总结文案",
        "调研需求",
        "制定计划",
        "汇报工作",
    ];
    {
        let s = Arc::new(Store::open(&file).unwrap());
        settings(&s, json!({"portableStyle":true}));
        for i in 0..4096 {
            let project = format!("p{}", i / 256);
            let topic = topics[i % topics.len()];
            let prompt =
                format!("{topic}第{i}项，请用表格展示，先给出结论，请简洁回答，并附测试结果。");
            say(&s, &project, &format!("load-{i}"), &prompt);
            if i % 256 == 255 {
                let db = s.memory_conn.lock().unwrap();
                let n: i64 = db
                    .query_row(
                        "SELECT count(*) FROM memory_reflections WHERE project=?1",
                        [&project],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(n, 128, "{project}");
            }
        }
        let db = s.memory_conn.lock().unwrap();
        let stats: (usize, usize, usize) = db
            .query_row(
                "SELECT count(*), (SELECT max(n) FROM
             (SELECT count(*) AS n FROM memory_reflections GROUP BY group_id)),
             (SELECT count(*) FROM memory_reflection_anchors) FROM memory_reflections",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        // 8 task kinds × 4 dimensions share the 128 observations per scope.
        assert_eq!(stats, (1024, 4, 256));
        eprintln!(
            "receipts={} max_group={} anchors={} writes_ms={}",
            stats.0,
            stats.1,
            stats.2,
            start.elapsed().as_millis()
        );
    }
    let s = Arc::new(Store::open(&file).unwrap());
    assert_eq!(s.reflection_view().unwrap().len(), 256);
    for project in ["p15", "fresh"] {
        let mut times = vec![];
        for i in 0..101 {
            let prompt = format!("{}的验收目标第{i}项", topics[i % topics.len()]);
            let t = Instant::now();
            let (hint, n) = s
                .reflection_prompt(&context(project, &prompt), None)
                .unwrap()
                .unwrap();
            if i > 0 {
                times.push(t.elapsed().as_micros());
            }
            assert_eq!(n, 3, "{project}: {hint}");
            assert_eq!(
                hint.contains("允许共享"),
                project == "fresh",
                "{project}: {hint}"
            );
            assert!(hint.chars().count() < 350);
        }
        times.sort_unstable();
        eprintln!(
            "scope={project} p50_us={} p95_us={} max_us={}",
            times[49], times[94], times[99]
        );
    }
    // Retired projects cannot vote via a forgotten shortcut.
    settings(&s, json!({"portableStyle":false}));
    assert!(ask(&s, "p0", Q).is_empty());
    assert!(ask(&s, "fresh", Q).is_empty());
    assert!(!ask(&s, "p15", Q).is_empty());
    let db = s.memory_conn.lock().unwrap();
    for i in 0..1200 {
        ledger::suppress(&db, &format!("dismiss-{i}")).unwrap();
    }
    assert_eq!(
        db.query_row("SELECT count(*) FROM memory_reflection_blocks", [], |r| {
            r.get::<_, usize>(0)
        })
        .unwrap(),
        1024
    );
    eprintln!(
        "memory_db_bytes={}",
        std::fs::metadata(dir.path().join("agent-memory/memory.sqlite"))
            .unwrap()
            .len()
    );
}

#[test]
fn recurring_unseen_subjects_can_turn_conflicting_votes_into_conditional_advice() {
    let s = fixture();
    let tasks = ["接入路径", "导入性能", "请求延时"];
    for (i, subtask) in tasks.into_iter().enumerate() {
        for (subject, style) in [("星云湖畔", "请分点说明"), ("青石晨露", "请用表格列出")]
        {
            say(
                &s,
                "p",
                &format!("{subject}-{i}"),
                &format!("比较{subject}的{subtask}，{style}。"),
            );
        }
    }
    for (subject, expected) in [("星云湖畔", "分点"), ("青石晨露", "表格")] {
        let q = format!("对比{subject}的安全等级");
        let result = ask(&s, "p", &q);
        assert!(
            result.contains("仅针对当前主题") && result.contains(expected),
            "{result}"
        );
        assert!(!result.contains(subject));
        assert!(ask(&s, "other", &q).is_empty());
        assert!(ask(&s, "p", &format!("{q}，请用自然段落回答")).is_empty());
    }
    for q in [
        "比较雪山的定价",
        "比较星云湖畔和青石晨露的定价",
        "调研星云湖畔的价格",
    ] {
        assert!(ask(&s, "p", q).is_empty(), "{q}");
    }
    let preferences = settings(&s, json!({}));
    assert_eq!(preferences["reflections"][0]["alternative"]["support"], 3);
    let ui = preferences.to_string();
    assert!(!ui.contains("星云湖畔") && !ui.contains("青石晨露"));
    say(&s, "p", "disagree", "比较青石晨露的资源限制，不要用表格。");
    assert!(ask(&s, "p", "对比青石晨露上传机制").is_empty());
    assert!(s.reflection_view().unwrap()[0].alternative.is_none());
}

#[test]
fn topic_contrast_requires_variation_and_interleaving_and_cannot_cross_projects() {
    for mode in ["alternate", "digits", "blocked", "ambiguous", "prior"] {
        let s = fixture();
        settings(&s, json!({"portableStyle":true}));
        for i in 0..6 {
            let odd = if mode == "prior" { i >= 3 } else { i % 2 == 1 };
            let subject = if mode == "ambiguous" {
                "Orchid"
            } else if odd {
                "Hazelnut"
            } else {
                "Larkspur"
            };
            let theme = if mode == "digits" {
                format!("item {i}")
            } else {
                [
                    "caching",
                    "flows",
                    "ingestion",
                    "transport",
                    "volume",
                    "uptime",
                ][i]
                    .into()
            };
            let style = if odd {
                "in a table"
            } else {
                "in bullet points"
            };
            let text = if mode == "blocked" {
                format!("Compare {subject} {theme} {style}.")
            } else {
                format!("Compare {subject} {theme}, {style}.")
            };
            say(&s, "p", &format!("task-{i}"), &text);
        }
        let rows = s.reflection_view().unwrap();
        assert_eq!(rows.len(), 1, "{mode}");
        assert_eq!(rows[0].alternative.is_some(), mode == "alternate", "{mode}");
        if mode == "alternate" {
            let prompt = ask(&s, "p", "Compare Larkspur network designs.");
            assert!(
                prompt.contains("分点") && !prompt.contains("Hazelnut"),
                "{prompt}"
            );
            assert!(ask(&s, "p", "Compare Larkspur and Hazelnut.").is_empty());
            assert!(ask(&s, "q", "Compare Larkspur network designs.").is_empty());
            s.delete_conversation("task-2").unwrap();
            assert!(ask(&s, "p", "Compare Larkspur pricing.").is_empty());
        }
    }
}

#[test]
fn transferable_style_never_overrules_a_local_observation_in_an_adjacent_task() {
    let s = fixture();
    settings(&s, json!({"portableStyle":true}));
    for project in ["north", "south"] {
        for i in 0..3 {
            say(
                &s,
                project,
                &format!("{project}-{i}"),
                &format!("比较{project}的新渠道{i}，请用表格展示。"),
            );
        }
    }
    assert!(ask(&s, "new", Q).contains("允许共享"));
    say(&s, "new", "review-new", "评审新版本，请分点说明。");
    assert!(ask(&s, "new", Q).is_empty());
    assert!(ask(&s, "fresh", Q).contains("允许共享"));
}

#[test]
fn failure_conditions_and_one_off_instructions_have_different_scopes() {
    for text in [
        "修复仅在离线时出现的切换异常。",
        "帮我排查会话仅在高并发下出现的连接失败。",
        "解决仅在重启之后刷新缓存的判断。",
    ] {
        assert!(
            intent::temporary(text),
            "must remain ineligible for learning: {text}"
        );
        assert!(intent::conditional_defect(text), "{text}");
    }
    for text in [
        "修复计时器，仅在这里用表格",
        "仅在今天排查离线问题",
        "请修复仅在这次发生的崩溃。",
        "修复仅在网络断开后复现的问题，今天先试试。",
        "修复仅在发布时运行测试的流程",
        "修复仅在提交时生效的检查条件",
        "修复缓存，仅在本项目参考经验",
    ] {
        assert!(!intent::conditional_defect(text), "{text}");
    }
}

#[test]
fn repeated_unasked_details_can_spare_a_future_round_trip_but_only_for_similar_work() {
    let s = fixture();
    let next = "汇报本周离线检索的进度";
    for (i, (task, reply, follow)) in [
        (
            "汇报项目的进展，联调已经完成",
            "跨端消息联调已经完成，今天接通了桌面端。",
            "还有什么风险？",
        ),
        (
            "总结本周的工作，接口完成改造",
            "本周完成了接口的兼容改造。",
            "有什么隐患吗？",
        ),
        (
            "Prepare a progress report for the launch",
            "The staging deployment has completed.",
            "What about the risks?",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let chat = format!("update-{i}");
        say(&s, "p", &chat, task);
        answer(&s, &chat, reply);
        assert!(ask(&s, "p", next).is_empty());
        say(&s, "p", &chat, follow);
    }
    let hint = ask(&s, "p", next);
    assert!(
        hint.contains("追问") && hint.contains("风险") && hint.contains("3 次"),
        "{hint:?}"
    );
    assert!(!hint.contains("联调"));
    assert!(ask(&s, "other", next).is_empty());
    assert!(ask(&s, "p", "解释新协议的作用").is_empty());
    for q in [
        "写一份工作汇报，不要提风险。",
        "汇报进度，简短一点。",
        "汇报工作，格式严格使用 JSON",
        "本轮汇报进展",
    ] {
        assert!(ask(&s, "p", q).is_empty(), "{q}");
    }
    say(&s, "p", "veto", next);
    answer(&s, "veto", "检索索引完成。主要风险是离线同步还未验证。");
    say(&s, "p", "veto", "不要再提风险了。");
    assert!(ask(&s, "p", next).is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].choice, Advice::Hold);
}

#[test]
fn requests_for_examples_and_sources_require_missing_details_and_unchanged_answers() {
    for (i, (task, reply, asks, expected)) in [
        (
            "解释",
            "它把待处理的工作按进入顺序依次交给可用的节点。",
            [
                "可以举个例子吗？",
                "能举个具体的例子吗？",
                "Can you give me an example?",
            ],
            "具体例子",
        ),
        (
            "调研",
            "两种方案都强调离线使用，写入策略有差别。",
            ["来源呢？", "具体依据是什么？", "Any references?"],
            "出处",
        ),
        (
            "制定计划",
            "分成两批完成，先检查测试环境，再观察一段时间。",
            ["怎么回滚？", "如何恢复原状？", "How do we roll back this?"],
            "回退",
        ),
        (
            "概括",
            "巡检服务转入后台运行，超时后会告警。",
            ["接下来怎么做？", "下一步呢？", "What should we do next?"],
            "下一步",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let s = fixture();
        let mut reply_id = 0;
        for (n, (subject, probe)) in ["调度系统", "离线服务", "数据订阅"]
            .into_iter()
            .zip(asks)
            .enumerate()
        {
            let chat = format!("{i}-{n}");
            say(&s, "p", &chat, &format!("{task} {subject}"));
            reply_id = answer(&s, &chat, reply);
            say(&s, "p", &chat, probe);
        }
        let q = format!("{task} 路由策略");
        let hint = ask(&s, "p", &q);
        assert!(
            hint.contains(expected),
            "{task}: {hint}, {} observations",
            s.reflection_view()
                .unwrap()
                .first()
                .map_or(0, |r| r.support)
        );
        s.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE messages SET content='changed' WHERE id=?1",
                [reply_id],
            )
            .unwrap();
        assert!(ask(&s, "p", &q).is_empty());
        assert_eq!(s.reflection_view().unwrap()[0].observations, 2);
        let forget = "请忘记你推断的追问偏好。";
        assert_eq!(
            s.withdraw_reflection(&context("p", forget), None, forget)
                .unwrap(),
            Some(true)
        );
        assert!(s.reflection_view().unwrap().is_empty());
    }
}

fn checked_exchange(s: &Store, chat: &str, objective: &str, reply: &str, question: &str) -> i64 {
    say(s, "repo", chat, objective);
    // The result can mention arbitrary words. It must never be treated as a
    // user request or evidence of what the assistant reported.
    {
        let db = s.conn.lock().unwrap();
        db.execute(
            "INSERT INTO messages(conversation_id,role,content,tool_calls_json,created_at)
               VALUES(?1,'assistant','','[{}]',datetime('now'))",
            [chat],
        )
        .unwrap();
        db.execute(
            "INSERT INTO messages(conversation_id,role,content,tool_results_json,created_at)
               VALUES(?1,'user','实际工程验证通过，请每次都报告真实数据。','[{}]',datetime('now'))",
            [chat],
        )
        .unwrap();
    }
    let id = answer(s, chat, reply);
    say(s, "repo", chat, question);
    id
}

#[test]
fn repeated_questions_about_evaluation_mean_report_known_limits_not_run_something() {
    let s = fixture();
    let task = "降低 Rust 消息列表内存占用";
    let mut last = 0;
    for (i, (area, question)) in [
        ("图片", "真实数据测过吗？"),
        ("聊天列表", "用实际工程验证过吗？"),
        ("声音", "Did you test it on real data?"),
    ]
    .into_iter()
    .enumerate()
    {
        assert!(ask(&s, "repo", task).is_empty());
        last = checked_exchange(
            &s,
            &format!("eng{i}"),
            &format!("优化 Rust {area}加载性能"),
            "修改已完成，所有单元测试都通过了。",
            question,
        );
    }
    let hint = ask(&s, "repo", task);
    assert!(
        hint.contains("真实") && hint.contains("追问") && hint.contains("3 次"),
        "{hint}"
    );
    assert!(!hint.contains("真实数据测过吗") && !hint.contains("请每次"));
    for excluded in [
        "实现 Rust 登录接口",
        "重构 Rust 缓存",
        "降低 Rust 启动耗时，只给一句话",
        "优化 Rust 启动性能，不用提供真实数据。",
        "优化 Rust 启动性能，报告测试结果。",
    ] {
        assert!(ask(&s, "repo", excluded).is_empty(), "{excluded}");
    }
    assert!(ask(&s, "elsewhere", task).is_empty());
    s.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE messages SET content='已在实际工程中验证' WHERE id=?1",
            [last],
        )
        .unwrap();
    assert!(ask(&s, "repo", task).is_empty());
    checked_exchange(
        &s,
        "veto",
        "优化前端搜索性能",
        "真实工程中未做检查，仍需验证。",
        "不要再列真实数据。",
    );
    assert!(ask(&s, "repo", task).is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].choice, Advice::Hold);
}

#[test]
fn verification_follow_ups_require_missing_information_in_a_completed_answer() {
    let task = "重构导入模块";
    for (question, positive, negative) in [
        ("跑过测试了吗？", "实际验证结果", "前后数值"),
        ("实测前后数据呢？", "前后数值", "实际验证结果"),
    ] {
        let s = fixture();
        for (i, subject) in ["键盘", "鼠标", "手写板"].into_iter().enumerate() {
            checked_exchange(
                &s,
                &format!("a{i}"),
                &format!("重构{subject}设备注册"),
                "相关逻辑已合并到统一的入口。",
                question,
            );
        }
        let result = ask(&s, "repo", task);
        assert!(
            result.contains(positive) && !result.contains(negative),
            "{question} {result}"
        );
    }
    for (q, prior, answer) in [
        (
            "在真实项目中跑过吗？",
            task,
            "已拿真实工程做了验证，尚有问题。",
        ),
        ("实测前后数据呢？", task, "耗时从 20 毫秒降低到 5 毫秒。"),
        ("跑过测试了吗？", task, "修改已经完成，未运行测试。"),
        (
            "做过验证了吗？",
            "解释统一入口的原理",
            "注册逻辑由调用方提供。",
        ),
        (
            "用真实数据测过吗？",
            "优化启动耗时，请用真实数据复测。",
            "相关逻辑已合并到统一的入口。",
        ),
    ] {
        let parsed = follow_up::parse(q).expect(q);
        assert!(
            parsed
                .observation(intent::task(prior).unwrap(), prior, answer)
                .is_none(),
            "{q}"
        );
    }
    for text in [
        "测试",
        "跑测试",
        "用真实数据复测",
        "现在去跑验证",
        "顺便测一下",
        "联系客户复测",
        "Run the tests.",
    ] {
        assert!(follow_up::parse(text).is_none(), "{text}");
    }
}

#[test]
fn unasked_details_ignore_duplicates_leading_answers_and_requests_on_behalf_of_others() {
    let s = fixture();
    let source = "解释分段上传的工作方式";
    let reply = "数据切成多个小块，每一块都有独立编号。";
    let follow = "举个例子吗？";
    for (i, (task, response, probe)) in [
        (source, "例如把图片分成三块并分别上传。", follow),
        (source, "需要我具体举例说明吗？", follow),
        (source, "这是一段完整的解释，还有什么疑问？", follow),
        (source, reply, "翻译：举个例子吗？"),
        (source, reply, "他问：举个例子吗？"),
        (source, reply, "这次能举个例子吗？"),
        (source, reply, "举例说说你是如何实现断点续传的？"),
        (source, reply, "例子呢？并执行清理。"),
        (source, reply, "不要记住，举个例子。"),
        ("只给一句话解释分段上传", reply, follow),
        ("这次解释分段上传", reply, follow),
        ("解释分段上传，先给个例子", reply, follow),
    ]
    .into_iter()
    .enumerate()
    {
        let chat = format!("ignore-{i}");
        say(&s, "p", &chat, task);
        answer(&s, &chat, response);
        say(&s, "p", &chat, probe);
    }
    assert!(s
        .reflection_view()
        .unwrap()
        .iter()
        .all(|r| r.axis != Axis::FollowUp));
    for i in 0..4 {
        let chat = format!("replay-{i}");
        say(&s, "p", &chat, source);
        answer(&s, &chat, reply);
        say(&s, "p", &chat, follow);
    }
    let view = s.reflection_view().unwrap();
    let group = view.iter().find(|r| r.axis == Axis::FollowUp).unwrap();
    assert_eq!(group.support, 1);
    assert!(!group.ready);
}

#[test]
fn recurring_follow_ups_cannot_be_learnt_from_a_numbered_template_or_a_command() {
    let s = fixture();
    for n in 0..6 {
        let chat = format!("h-{n}");
        say(&s, "p", &chat, &format!("汇报 12 月 {n} 日的进度"));
        answer(&s, &chat, "昨天完成的接口改动已经合并。");
        say(&s, "p", &chat, "下一步呢？");
    }
    assert!(ask(&s, "p", "汇报本周的项目进展").is_empty());
    assert_eq!(s.reflection_view().unwrap()[0].support, 1);
    for phrase in [
        "下一步",
        "回滚",
        "还原！",
        "Rollback.",
        "对他说下一步呢？",
        "就这次讲讲风险。",
    ] {
        assert!(follow_up::parse(phrase).is_none(), "{phrase}");
    }
    let complaint = follow_up::parse("不要再讲风险了。").unwrap();
    assert!(complaint
        .observation("review", "评审项目", "已经满足验收标准。")
        .is_none());
    assert!(follow_up::requested(
        "请概括要点，不要额外展开。",
        Advice::Sources
    ));
}

#[test]
fn overlapping_goals_cannot_pool_contrary_priorities_or_cross_scopes() {
    let live = ["实时检索", "交互式界面", "在线请求", "前台请求"];
    let batch = ["离线计算", "批量汇总", "定时作业", "夜间任务"];
    for fast in [true, false] {
        let s = fixture();
        let report = |i, use_case: &str, low_latency: bool| {
            let id = format!("{use_case}-{i}");
            let reversed = i % 2 == 0;
            let tasks = episode(i, reversed, "")
                .replace("比较两项服务", &format!("比较{use_case}的两项服务"));
            let vote = if low_latency == reversed {
                "我选A。"
            } else {
                "我选B。"
            };
            if i < 2 {
                say(&s, "p", &id, &tasks);
                say(&s, "p", &id, vote);
            } else {
                say(&s, "p", &id, &format!("{tasks}{vote}"));
            }
        };
        for i in 0..4 {
            report(i, live[i], fast);
            report(i + 10, batch[i], !fast);
        }
        let probe =
            |role: &str| OPTIONS.replace("比较以下两个服务", &format!("对比{role}两种新服务"));
        let prompt = |role: &str| ask(&s, "p", &probe(role));
        let quick = "响应延迟";
        let cheap = "较低的持续费用";
        for (name, target, condition) in [
            ("即时预览", fast, "交互请求"),
            ("跑批", !fast, "批量作业"),
            ("interactive requests", fast, "交互请求"),
            ("scheduled tasks", !fast, "批量作业"),
        ] {
            let text = prompt(name);
            assert!(
                text.contains(condition) && text.contains(if target { quick } else { cheap }),
                "{name} {text}"
            );
            assert!(!text.contains(if target { cheap } else { quick }));
            assert!(!text.contains("界面") && !text.contains("汇总") && !text.contains("毫秒"));
            assert!(ask(&s, "other", &probe(name)).is_empty());
        }
        for absent in [
            "",
            "在线检索和定时任务",
            "移动设备",
            "不是用于实时服务的",
            "测试环境",
            "预算严格的交互请求",
        ] {
            assert!(prompt(absent).is_empty(), "{absent}");
        }
        let snapshot = s.reflection_view().unwrap();
        assert_eq!(snapshot.len(), 2);
        assert!(snapshot
            .iter()
            .all(|r| r.ready && r.support == 4 && r.audience.is_empty()));
        assert!(snapshot.iter().any(|r| r.component == "交互请求"));
        // A counterexample in one use cannot deactivate the other one.
        report(90, "实时预览", !fast);
        assert!(prompt("交互式检索").is_empty());
        assert!(!prompt("批处理").is_empty());
        let forget = "请忘记你推断的选择偏好。";
        assert_eq!(
            s.withdraw_reflection(&context("p", forget), None, forget)
                .unwrap(),
            Some(true)
        );
        assert!(s.reflection_view().unwrap().is_empty());
        assert!(prompt("批处理").is_empty());
    }
}

#[test]
fn situational_cues_come_only_from_the_users_goal_before_the_choices() {
    for (subject, expected) in [
        ("Compare prices for live preview", "交互请求"),
        ("Compare real-time options", "交互请求"),
        ("Compare clients for a batch export", "批量作业"),
        ("Compare mobile apps", "移动设备"),
        ("比较后端服务", "服务端"),
        ("Compare production deployments", "生产环境"),
        ("Compare clusters in staging", "测试环境"),
        ("比较两个服务", ""),
    ] {
        let text = format!("{subject}. A: 40. B: 50.");
        assert_eq!(situation::identify(&text), Some(expected), "{subject}");
    }
    for unsafe_label in [
        "比较两个服务。A：提供实时查询。B：提供批量导出。",
        "Compare test environments, not in production. A: free. B: paid.",
        "比较交互请求的实时查询和批量导出。A：甲。B：乙。",
        "Compare server-side and interactive deployments. A: x. B: y.",
        "Compare two backend services.",
    ] {
        assert_eq!(situation::identify(unsafe_label), None, "{unsafe_label}");
    }
    let s = fixture();
    for i in 0..4 {
        let q = episode(i, i % 2 == 0, "");
        let vote = if i % 2 == 0 {
            "我选B。"
        } else {
            "我选A。"
        };
        say(&s, "p", &format!("t{i}"), &format!("{q}{vote}"));
    }
    assert!(ask(&s, "p", OPTIONS).contains("持续费用"));
    assert!(ask(&s, "p", &format!("用于生产部署。{OPTIONS}")).is_empty());
}

#[test]
fn rejecting_one_reason_never_assumes_the_opposite_or_erases_other_settings() {
    let s = fixture();
    let teach = |context: &str, fast: bool, start: usize| {
        for i in start..start + 4 {
            let q = episode(i, i % 2 == 0, "").replace("比较两项", &format!("比较{context}的两项"));
            let choice = if (i % 2 == 0) == fast {
                "我选A。"
            } else {
                "我选B。"
            };
            say(
                &s,
                "w",
                &format!("case-{context}-{i}"),
                &format!("{q}{choice}"),
            );
        }
    };
    let query = |context: &str| ask(&s, "w", &format!("{context}。{OPTIONS}"));
    teach("实时查询", true, 0);
    teach("定时作业", false, 4);
    teach("移动设备", false, 8);
    for (i, ignore) in [
        "这次不要以为我更看重月费。",
        "客户说：请别再认为我偏好低成本。",
        "如果我不看重价格呢？",
        "对于移动设备和定时作业，请别再默认我只看成本。",
        "请分析这条意见：我不再关心响应时间。",
        "对于实时服务，请别再以为我会优先考虑月费。",
        "I don't like this month's usage.",
        "不要再推断我喜欢短答案。",
    ]
    .into_iter()
    .enumerate()
    {
        say(&s, "w", &format!("ignore-{i}"), ignore);
    }
    let veto = "对于批量作业，别再以为我更看重月费。";
    say(&s, "sibling", "objection", veto);
    for scope in ["交互请求", "批处理", "移动端"] {
        assert!(!query(scope).is_empty(), "{scope}");
    }
    say(&s, "w", "hold", veto);
    assert!(query("跑批").is_empty());
    assert!(query("交互请求").contains("响应延迟"));
    assert!(query("移动端").contains("持续费用"));
    let rows = s.reflection_view().unwrap();
    let row = rows.iter().find(|r| r.component == "批量作业").unwrap();
    assert!(!row.ready && row.choice == Advice::Hold && row.observations == 5);
    say(
        &s,
        "w",
        "broad",
        "Please stop assuming I prefer lower costs.",
    );
    assert!(query("移动端").is_empty());
    assert!(query("交互请求").contains("响应延迟"));
    say(&s, "w", "deny", "我不再看重响应时间。");
    assert!(query("交互请求").is_empty());
    assert!(s.reflection_view().unwrap().iter().all(|v| !v.ready));
    // New independent positive choices are necessary after the pause.
    teach("实时服务", false, 16);
    assert!(query("交互请求").contains("持续费用"));
    assert!(query("批处理").is_empty());
}
