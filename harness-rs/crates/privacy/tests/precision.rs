//! False positives affect every field visited during the second pass, including
//! the next request's system prompt. Test the full pass, not just one match.
use serde_json::json;
use worldbase_privacy::{has_chat_alias, history::History, Redactor};

#[test]
fn code_is_not_a_source_of_credentials_or_replay_aliases() {
    let fixtures = [
        "typeof body.token === 'string' && body.token !== saved.token",
        "const token = typeof body.token === 'string' ? body.token : ''",
        "type Snapshot = { token: string; expiresAt: number }",
        "saved = { token: randomUUID(), expiresAt: Date.now() }",
        "return { token: saved.token, ids: items.map(i => i.id) }",
        "JSON.stringify({ action, token: preview?.token, ids })",
        "export function clean (token: string, ids: string[]) {}",
        "if (token==null || password == null || apiKey===undefined) return",
        "tokens.filter(token => token.length); CancellationToken::new()",
        "const token = await getToken(); const password = process.env.DB_PASSWORD",
        "const apiKey = config.apiKey; const authorization = getHeader(req)",
        "const schema = { apiKey: { type: 'string' }, secret: true }",
        "pub access_token: Option<&str>, api_key: String, password: Arc<str>",
        "let token = String::new(); let secret = uuid::Uuid::new_v4();",
        r#"json!({ "accessToken": null, "token": opts.token, "secret": false })"#,
        "PWD=/Users/dev/app OLDPWD=/Users/dev HOME=/Users/dev",
        r#"echo "reported token: $(grep -c marker input.txt)""#,
        r#"printf "token=%s count=%s" "$value" "$count""#,
        r#"console.log("remaining token:", records.length, "rows")"#,
        "lines: 120  WB_token: 2",
        "main.ts  WB_token=0  words=33",
        "remaining WB_token: 0 len 25328",
        "日志中显示“WB_token: …len”",
        "判断密码是否设置，检查令牌是否有效，输入 tokens=4096。",
    ];
    let mut mask = Redactor::for_chat();
    for sample in fixtures {
        // Real read tools wrap numbered code in a JSON string field.
        let mut result = json!({"content":format!("  8\t{sample}\n")});
        let plain = result.clone();
        mask.json(&mut result);
        assert_eq!(result, plain, "{sample}");
    }
    let mut history = History::default();
    history.record("chat", "now", mask.hits());
    assert_eq!(history.list(), json!([]));
    assert!(!mask.begin_literal_pass(history.known_secrets()));
}

#[test]
fn expressions_do_not_whitelist_their_operands_or_adjacent_credentials() {
    for (example, secret) in [
        ("PWD=/Users/13800138000/app", "13800138000"),
        ("pwd=/some-password", "/some-password"),
        (
            "if(token==sk-live-ABCDEFGHIJK) return",
            "sk-live-ABCDEFGHIJK",
        ),
        (
            "token: getToken('sk-live-ABCDEFGHIJK')",
            "sk-live-ABCDEFGHIJK",
        ),
        ("const token = 'real-secret'", "real-secret"),
        ("const auth = { token: 'string' }", "'string'"),
        ("password=string", "string"),
        ("password = MyPass(123)!", "MyPass"),
        ("password: guest.password", "guest.password"),
        ("token: true", "true"),
        ("PASSWORD==abc123", "abc123"),
        ("export TOKEN=>private", "private"),
        ("WB_token=42", "42"),
        ("export WB_token=42 items=7", "42"),
        ("WB_TOKEN=42 items=7", "42"),
        ("rows: 5 WB_token=opaque items=7", "opaque"),
        ("rows: 5 WB_token=2 token=real-value", "real-value"),
        ("echo token=$(echo password=hidden)", "hidden"),
        ("密码是'测试口令'", "测试口令"),
        ("password: password", "password: password"),
        ("Authorization: Bearer test-token", "test-token"),
        ("https://example.org/?token==abcDEF", "=abcDEF"),
        ("https://example.org/?token=saved.token", "saved.token"),
        ("token: abc.def.ghi", "abc.def.ghi"),
        ("--token 'null'", "'null'"),
        ("token: { password: 'secret42' }", "secret42"),
        ("1.13800138000", "13800138000"),
        ("1.4111111111111111", "4111111111111111"),
        ("第2.110105194912310021", "110105194912310021"),
    ] {
        let mut text = example.to_owned();
        let mut mask = Redactor::for_chat();
        assert!(mask.mask(&mut text), "{example}");
        // The randomized tag itself can contain a short value such as "42".
        // Inspect only text outside the exact substitutions for this request.
        let visible = mask
            .hits()
            .fold(text.clone(), |s, (_, _, tag)| s.replace(tag, "…"));
        assert!(!visible.contains(secret), "{example}");
        let restored = mask.into_restorer().unwrap().restore(&text);
        if example.starts_with("https://") {
            assert_eq!(restored, text, "never restore into remote URLs");
        } else {
            assert_eq!(restored, example);
        }
    }
}

#[test]
fn short_values_do_not_rewrite_operators_identifiers_or_counters() {
    let mut mask = Redactor::for_chat();
    let mut data = json!({"token":"0","password":"==","apiKey":"string","secret":"UserPass32"});
    mask.json(&mut data);
    assert!(data
        .as_object()
        .unwrap()
        .values()
        .all(|v| has_chat_alias(v.as_str().unwrap())));
    let mut history = History::default();
    history.record("chat", "now", mask.hits());
    let mut next = Redactor::for_chat();
    assert!(next.begin_literal_pass(history.known_secrets()));
    let source = "if (i == 0 && j === 10) out = JSON.stringify(rows[0])";
    assert!(!next.mask(&mut source.to_owned()));
    let mut other = json!({"exit_code":0,"count":10,"name":"stringify"});
    let original = other.clone();
    next.json(&mut other);
    assert_eq!(other, original);
    for secret in ["0", "==", "string", "unlabeled UserPass32"] {
        let mut echo = secret.to_string();
        assert!(next.mask(&mut echo), "{secret}");
        assert!(has_chat_alias(&echo));
    }
}

#[test]
fn literal_aliases_are_not_new_credentials_or_restore_permissions() {
    let chat = "[WB_token_0123456789abcdef_123]";
    assert!(has_chat_alias(&format!("a{chat}b")));
    assert!(!has_chat_alias("[REDACTED_token] [WB_token]"));
    for tag in [chat, "[REDACTED_token]"] {
        let mut mask = Redactor::for_chat();
        let mut object = json!({"token":tag});
        mask.json(&mut object);
        assert_eq!(object["token"], tag);
        assert!(!mask.mask(&mut format!("token={tag}")));
        assert!(mask.into_restorer().is_none());
    }
}

#[test]
fn issued_aliases_do_not_turn_into_nested_contacts_when_replayed() {
    // A generated alias can contain a run of digits shaped like a phone
    // or a bank card. A second masking pass must not split it or issue a
    // restoration permission for that substring.
    let key = uuid::Uuid::nil();
    let mut issuer = Redactor::for_session(&key, "replay");
    let mut replay = Redactor::for_chat();
    let mut saved = String::new();
    for n in 0..4096 {
        let mut tag = format!("synthetic-{n}@example.org");
        assert!(issuer.mask(&mut tag));
        assert!(has_chat_alias(&tag));
        if n == 205 {
            saved = tag.clone();
        }
        let mut copied = format!("查一下 {tag} 的记录");
        assert!(
            !replay.mask(&mut copied),
            "an issued tag became a new identifier on replay, case {n}"
        );
    }
    assert!(replay.into_restorer().is_none());
    let original = "synthetic-205@example.org";
    let mut second = original.to_owned();
    assert!(Redactor::for_session(&key, "replay").mask(&mut second));
    assert_eq!(second, saved);
    assert_eq!(
        issuer.into_restorer().unwrap().restore_display(&saved),
        original
    );
    // Keep detecting literal sensitive fields in arbitrary tag-shaped
    // strings supplied by the user.
    let mut untrusted = "[WB_email_a13800138000bcde_93]".to_owned();
    assert!(Redactor::for_chat().mask(&mut untrusted));
    assert!(!untrusted.contains("13800138000"));
}

#[test]
fn numeric_cells_retain_precision_and_type_beside_sensitive_identifiers() {
    let mut row = json!({
        "rate": 0.15912458892, "total": 3.412345678901234,
        "phone": 13800138000_u64, "card": 4111111111111111_u64,
        "secret": 1234
    });
    let original = row.clone();
    let mut mask = Redactor::for_chat();
    mask.json(&mut row);
    for key in ["rate", "total"] {
        assert_eq!(row[key], original[key]);
    }
    for key in ["phone", "card", "secret"] {
        assert!(has_chat_alias(row[key].as_str().unwrap()));
    }
}
