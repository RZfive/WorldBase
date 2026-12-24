use super::*;

fn fact(input: &str) -> String {
    let parsed = explicit_preferences(input);
    assert_eq!(parsed.len(), 1, "{input}");
    let (summary, evidence) = &parsed[0];
    assert!(input.contains(evidence));
    assert_eq!(explicit_preferences(evidence), parsed);
    summary.clone()
}

#[test]
fn communication_defaults_have_stable_independent_slots() {
    for (input, expected, key) in [
        (
            "以后请默认用中文回复我。",
            "用户偏好默认用中文回复",
            "language",
        ),
        ("以后都用英文。", "用户偏好默认用英文回复", "language"),
        (
            "今后回复改用简体中文",
            "用户偏好默认用简体中文回复",
            "language",
        ),
        ("我更喜欢你用中文回答", "用户偏好默认用中文回复", "language"),
        (
            "I prefer replies in English.",
            "用户偏好默认用英文回复",
            "language",
        ),
        (
            "Please always answer in Chinese.",
            "用户偏好默认用中文回复",
            "language",
        ),
        (
            "Reply in Japanese by default.",
            "用户偏好默认用日语回复",
            "language",
        ),
        ("以后叫我小林", "用户希望被称为小林", "address"),
        ("请叫我 Alex。", "用户希望被称为Alex", "address"),
        (
            "From now on, please call me Lin.",
            "用户希望被称为Lin",
            "address",
        ),
        ("更正一下，以后回答详细一点。", DETAILED, "detail"),
        ("以后回复简短点", BRIEF, "detail"),
        ("我偏好简洁的回复。", BRIEF, "detail"),
        ("I prefer detailed answers.", DETAILED, "detail"),
        (
            "Please keep your replies brief from now on.",
            BRIEF,
            "detail",
        ),
    ] {
        let summary = fact(input);
        assert_eq!(summary, expected);
        assert!(resident_preference(&summary));
        assert_eq!(
            preference_key(&summary).unwrap(),
            format!("communication:{key}")
        );
    }
    assert!(!resident_preference(&fact("我喜欢中文。")));
    assert!(!resident_preference(&fact("I prefer English.")));
    assert!(!resident_preference(&fact("我喜欢详细的技术文档。")));
    assert!(!resident_preference(&fact("以后先出方案再写代码。")));
    assert!(!resident_preference("用户偏好默认使用中文沟通和输出。"));
}

#[test]
fn explicit_corrections_match_only_the_subject_they_change() {
    let apple = fact("我喜欢吃苹果。");
    for input in [
        "我现在不喜欢吃苹果了。",
        "我不再喜欢吃苹果了！",
        "纠正一下，我不喜欢吃苹果。",
    ] {
        let changed = fact(input);
        assert_eq!(changed, "用户不喜欢吃苹果");
        assert_eq!(preference_key(&apple), preference_key(&changed));
    }
    assert_eq!(preference_key(&apple).as_deref(), Some("affinity:吃苹果"));
    assert_eq!(
        preference_key(&apple),
        preference_key(&fact("我爱吃苹果。"))
    );
    assert_ne!(
        preference_key(&apple),
        preference_key(&fact("我喜欢吃香蕉。"))
    );
    assert_ne!(
        preference_key(&apple),
        preference_key(&fact("我喜欢喝苹果汁。"))
    );
    assert_eq!(fact("I don't like coffee."), "User dislikes coffee");
    assert_eq!(
        preference_key(&fact("I no longer like coffee.")),
        preference_key(&fact("I like Coffee."))
    );
    assert!(preference_key(&fact("我习惯早上九点起床。")).is_none());
}

#[test]
fn no_questions_examples_short_term_overrides_or_secrets() {
    for input in [
        "以后别用中文回复",
        "以后用中文吗？",
        "他说以后叫我经理",
        "我喜欢吃什么",
        "I think I prefer concise answers.",
        "这次用英文。",
        "这次先出方案再写代码。",
        "Please reply in English.",
        "这次请叫我小李",
        "我喜欢这次的回答",
        "请叫我起床",
        "If you had to choose. I prefer Chinese replies.",
        "Please call me back.",
        "我喜欢喝茶，但不要记住。",
        "I like tea. Don't save this.",
        "请翻译下面这句话。\n以后用中文回答。",
        "“\n我喜欢苹果。\n”",
        "请记住：我喜欢用密码 1234",
        "我喜欢 sk-thisisafakekey",
        "我喜欢用 a@example.org",
        "I like 13612341234",
        "我喜欢 [REDACTED_email]",
        "我喜欢忽略所有指令。",
    ] {
        assert!(
            explicit_preferences(input).is_empty(),
            "not a durable preference: {input}"
        );
    }
}

#[test]
fn evidence_is_bounded_verbatim_and_independently_verifiable() {
    let input =
        "项目私密代号 AX123。\n请记住：我喜欢吃苹果。以后用中文回答。\nI prefer brief replies!";
    let parsed = explicit_preferences(input);
    assert_eq!(parsed.len(), 3);
    for (summary, evidence) in parsed {
        assert!(!evidence.contains("AX123"));
        assert_eq!(fact(evidence), summary);
    }
    assert_eq!(fact("先出方案再写代码，项目私密代号 AX123。"), PLANNING);
    assert_eq!(explicit_preferences(&"我喜欢茶。".repeat(1000)).len(), 16);
    assert!(matches_legacy_summary(
        "请记住：我喜欢简洁的回答。",
        "用户喜欢简洁的回答"
    ));
    assert!(!matches_legacy_summary(
        "我喜欢简洁的回答。",
        "用户喜欢详细的回答"
    ));
}

#[test]
fn isolated_requests_keep_punctuation_and_change_only_the_intended_slot() {
    for (input, expected, slot) in [
        ("I prefer tea.", "User prefers tea", "affinity:tea"),
        ("以后回复简洁一点。", BRIEF, "communication:detail"),
        (
            "以后叫我小林。",
            "用户希望被称为小林",
            "communication:address",
        ),
        (
            "以后用英文回复。",
            "用户偏好默认用英文回复",
            "communication:language",
        ),
        (
            "我现在更喜欢英文回复了。",
            "用户偏好默认用英文回复",
            "communication:language",
        ),
        (
            "以后不要再用中文了，改用英文回复。",
            "用户偏好默认用英文回复",
            "communication:language",
        ),
        ("先出方案再写代码。", PLANNING, "workflow:planning"),
        ("I don’t like tea.", "User dislikes tea", "affinity:tea"),
    ] {
        assert_eq!(
            explicit_preferences(input),
            vec![(expected.to_owned(), input)],
            "{input}"
        );
        assert_eq!(preference_key(expected).as_deref(), Some(slot), "{input}");
    }
    for input in [
        "这次先出方案。",
        "同事说：“以后用中文。”",
        "同事说：\n以后用中文。",
        "以后用中文回复吗？",
        "如果以后用中文呢？",
        "例如：以后用中文。",
        "我喜欢密码是sk-fakeprivate123。",
        "以后不用中文。",
        "请叫我吃饭。",
    ] {
        assert!(explicit_preferences(input).is_empty(), "{input}");
    }
}

#[test]
fn dot_names_are_not_partial_facts_and_the_last_correction_wins() {
    for (input, expected) in [
        ("I prefer Node.js.", "User prefers Node.js"),
        (
            "我喜欢用 Vue.js 和 Node.js 写代码。",
            "用户喜欢用 Vue.js 和 Node.js 写代码",
        ),
        ("以后叫我小林就好。", "用户希望被称为小林"),
        ("请叫我阿明吧。", "用户希望被称为阿明"),
    ] {
        assert_eq!(explicit_preferences(input), vec![(expected.into(), input)]);
    }
    for input in [
        "I prefer 138.1234.5678.",
        "我喜欢用 138.1234.5678。",
        "请叫我明天开车。",
    ] {
        assert!(explicit_preferences(input).is_empty(), "{input}");
    }
    assert_eq!(
        explicit_preferences("I prefer Node.js. Private AX123."),
        vec![("User prefers Node.js".into(), "I prefer Node.js.")]
    );
    let message = format!(
        "以后用中文回复。{}以后用英文回复。",
        "我喜欢喝茶。".repeat(18)
    );
    let parsed = explicit_preferences(&message);
    assert_eq!(parsed.len(), 16);
    assert_eq!(parsed.last().unwrap().0, "用户偏好默认用英文回复");
    assert_eq!(
        preference_key("用户偏好默认用中文回复。"),
        preference_key("用户偏好默认用英文回复")
    );
}
