//! Request-body parsing: the three parsers, the charsets and encodings they take, their
//! limits, and the pages they show when they refuse.

use base64::Engine as _;
use serde_json::{json, Value};

use super::support::wire::RawRequest;
use super::support::*;
use crate::{limit, request};

/// A form key nested deeper than the parsers allow.
const TOO_DEEP: &str =
    "a[b][c][d][e][f][g][h][i][j][k][l][m][n][o][p][q][r][s][t][u][v][w][x][y][z][A][B][C][D][E][F][G][H][I][J][K][L][M][N][O][P][Q][R][S][T][U][V][W][X][Y][Z]=1";

/// The bytes of `text` in UTF-16 little-endian, as a `charset=utf-16le` body arrives.
fn utf16le(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

/// A `POST` of `body` to the chat route with `content_type`, if it has one.
async fn chat(api: &TestApi, content_type: Option<&str>, body: Vec<u8>) -> Answer {
    let mut request = api.client().post(api.url("/api/ai/chat"));
    if let Some(content_type) = content_type {
        request = request.header("content-type", content_type);
    }
    api.send(request.body(body)).await
}

/// A `POST` of `body` to `target`, with the headers written out as they will be sent.
async fn post_raw(api: &TestApi, target: &str, headers: &[(&str, &str)], body: Vec<u8>) -> Answer {
    let mut request = RawRequest::new(api.port).post(target);
    for (name, value) in headers {
        request = request.header(name, *value);
    }
    request.body(body).send(true).await.into()
}

/// An error page of the body parsers: no CORS headers, and `text` as the start of its
/// first line. The rest of the line is the parser's own wording, which is not always the
/// JavaScript engine's.
fn assert_parser_page(answer: &Answer, status: u16, text: &str) {
    assert_eq!(answer.status, status, "for the page {}", answer.text());
    assert_eq!(
        answer.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_no_cors(&answer.headers);
    assert!(
        answer.text().starts_with(&format!(
            "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>{text}"
        )),
        "the page was {}",
        answer.text()
    );
}

/// `chunks` as the bytes of a chunked body.
fn chunked(chunks: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in chunks {
        out.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
        out.extend_from_slice(chunk);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_json_body_is_parsed_whatever_the_case_or_the_charset_of_its_type() {
    let api = TestApi::start().await;
    let body = br#"{"messages":[]}"#.to_vec();
    for content_type in [
        "application/json",
        "application/json; charset=utf-8",
        "application/json;charset=UTF-8",
        "APPLICATION/JSON; CharSet=UTF-8",
        "application/json; profile=https://example.com/p; charset=utf-8; other=x",
        // The parameters only count behind a semicolon.
        "application/json charset=utf-16le",
    ] {
        // Each answer is used once, so one is scripted for each request.
        api.host.on(request::AI_CHAT, Value::Null);
        let answer = chat(&api, Some(content_type), body.clone()).await;
        assert_eq!(
            answer.status,
            200,
            "for `{content_type}`: {}",
            answer.text()
        );
        assert_calls(
            &api.host.calls,
            &[(request::AI_CHAT, json!({ "messages": [] }))],
        );
        api.host.calls.clear();
    }

    // Any charset of the UTF family is taken, and decoded as what it says it is.
    for content_type in [
        "application/json; charset=utf-16le",
        "application/json; charset=\"UTF-16LE\"",
    ] {
        api.host.on(request::AI_CHAT, Value::Null);
        let answer = chat(&api, Some(content_type), utf16le(r#"{"messages":[]}"#)).await;
        assert_eq!(
            answer.status,
            200,
            "for `{content_type}`: {}",
            answer.text()
        );
        assert_calls(
            &api.host.calls,
            &[(request::AI_CHAT, json!({ "messages": [] }))],
        );
        api.host.calls.clear();
    }

    // What comes back is the host's answer, CORS headers and all.
    api.host
        .on(request::AI_CHAT, json!({ "role": "assistant" }));
    let answer = chat(&api, Some("application/json"), body).await;
    assert_json(&answer, 200, &json!({ "role": "assistant" }));
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_of_a_type_no_parser_claims_is_an_empty_object() {
    let api = TestApi::start().await;
    let body = br#"{"messages":[]}"#.to_vec();
    // Only the exact type is JSON to the parser.
    for content_type in [
        "application/vnd.api+json",
        "text/json",
        "application/json-patch+json",
        "application/jsonx",
        "application/octet-stream",
    ] {
        let answer = chat(&api, Some(content_type), body.clone()).await;
        assert_error(&answer, 400, "messages array is required");
    }
    // And no content type at all.
    let answer = chat(&api, None, body).await;
    assert_error(&answer, 400, "messages array is required");
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn json_that_is_not_an_object_or_an_array_is_refused_before_it_is_parsed() {
    let api = TestApi::start().await;
    let cases: [(&str, &str); 5] = [
        // What the JavaScript engine said of the same body: the offending character, and
        // the whole body when it is short.
        (
            r#""abc""#,
            "SyntaxError: Unexpected token &#39;&quot;&#39;, &quot;&quot;abc&quot;&quot; is not valid JSON",
        ),
        ("1", "SyntaxError: Unexpected token &#39;1&#39;, &quot;1&quot; is not valid JSON"),
        ("true", "SyntaxError: Unexpected token &#39;t&#39;, &quot;true&quot; is not valid JSON"),
        (
            " \t\"abc\"",
            "SyntaxError: Unexpected token &#39;&quot;&#39;, &quot; \t&quot;abc&quot;&quot; is not valid JSON",
        ),
        // A long one shows ten characters from there, and then an ellipsis.
        (
            "\"abcdefghijklmnopqrstuvwxyz\"",
            "SyntaxError: Unexpected token &#39;&quot;&#39;, &quot;&quot;abcdefghi...&quot; is not valid JSON",
        ),
    ];
    for (body, text) in cases {
        let answer = chat(&api, Some("application/json"), body.as_bytes().to_vec()).await;
        assert_page(&answer, 400, text, false);
    }

    // Whitespace and nothing else is a body that ended too soon.
    let answer = chat(&api, Some("application/json"), b"   ".to_vec()).await;
    assert_page(
        &answer,
        400,
        "SyntaxError: Unexpected end of JSON input",
        false,
    );

    // An empty body is no mistake at all: `{}`.
    let answer = chat(&api, Some("application/json"), Vec::new()).await;
    assert_error(&answer, 400, "messages array is required");
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn json_that_does_not_parse_is_a_400_page() {
    let api = TestApi::start().await;
    let broken = [
        r#"{"a":1,"#,
        r#"{"a":}"#,
        "[1,]",
        "01",
        ":",
        // A control character and a bad escape inside a string.
        "{\"a\":\"\n\"}",
        r#"{"a":"\x"}"#,
        // Something after the document.
        r#"{"a":1} x"#,
    ];
    for body in broken {
        let answer = chat(&api, Some("application/json"), body.as_bytes().to_vec()).await;
        assert_parser_page(&answer, 400, "SyntaxError: ");
    }

    // An object is otherwise read as the JavaScript engine read it: a name that came
    // twice keeps what came last.
    api.host.on(request::AI_CHAT, Value::Null);
    let answer = chat(
        &api,
        Some("application/json"),
        r#"{"messages":[{"content":"é"}],"messages":[1],"n":1e308}"#
            .as_bytes()
            .to_vec(),
    )
    .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_calls(
        &api.host.calls,
        &[(request::AI_CHAT, json!({ "messages": [1] }))],
    );

    // One difference: a number too large for the engine's was read as infinity, and as
    // nothing once written out. JSON has no such number, so the body is refused.
    api.host.calls.clear();
    let answer = chat(
        &api,
        Some("application/json"),
        br#"{"messages":[1],"n":1e400}"#.to_vec(),
    )
    .await;
    assert_parser_page(
        &answer,
        400,
        "SyntaxError: number out of range at line 1 column ",
    );
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn json_nested_deeper_than_the_parser_goes_is_refused() {
    let api = TestApi::start().await;
    // The JavaScript engine reads nesting as deep as its stack holds; serde stops at 128.
    let deep = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth)).into_bytes();
    let answer = chat(&api, Some("application/json"), deep(129)).await;
    assert_parser_page(&answer, 400, "SyntaxError: recursion limit exceeded");
    assert!(api.host.calls.is_empty());

    // Within the limit the body is the route's to look at.
    let answer = chat(&api, Some("application/json"), deep(120)).await;
    assert_error(&answer, 400, "messages array is required");
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn charsets_and_encodings_the_parsers_do_not_take_are_a_415() {
    let api = TestApi::start().await;
    let body = br#"{"messages":[]}"#.to_vec();
    let refused: [(&str, &str); 6] = [
        // JSON takes the UTF family only.
        (
            "application/json; charset=latin1",
            "UnsupportedMediaTypeError: unsupported charset &quot;LATIN1&quot;",
        ),
        (
            "application/json; charset=us-ascii",
            "UnsupportedMediaTypeError: unsupported charset &quot;US-ASCII&quot;",
        ),
        (
            "application/json; charset=utf-imaginary",
            "UnsupportedMediaTypeError: unsupported charset &quot;UTF-IMAGINARY&quot;",
        ),
        // A form has to be UTF-8.
        (
            "application/x-www-form-urlencoded; charset=utf-16le",
            "UnsupportedMediaTypeError: unsupported charset &quot;UTF-16LE&quot;",
        ),
        (
            "application/x-www-form-urlencoded; charset=latin1",
            "UnsupportedMediaTypeError: unsupported charset &quot;LATIN1&quot;",
        ),
        // Text takes any charset there is a decoder for, and no other.
        (
            "text/plain; charset=no-such-charset",
            "UnsupportedMediaTypeError: unsupported charset &quot;NO-SUCH-CHARSET&quot;",
        ),
    ];
    for (content_type, text) in refused {
        let answer = post_raw(
            &api,
            "/api/ai/chat",
            &[("Content-Type", content_type)],
            body.clone(),
        )
        .await;
        assert_page(&answer, 415, text, false);
    }

    // The three names the inflater knew, lower-cased or not; any other is refused.
    for encoding in ["br", "compress", "gzip, deflate", "identity; gzip"] {
        let answer = post_raw(
            &api,
            "/api/ai/chat",
            &[
                ("Content-Type", "application/json"),
                ("Content-Encoding", encoding),
            ],
            body.clone(),
        )
        .await;
        assert_page(
            &answer,
            415,
            &format!(
                "UnsupportedMediaTypeError: unsupported content encoding &quot;{encoding}&quot;"
            ),
            false,
        );
    }
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn compressed_bodies_are_read_decompressed() {
    let api = TestApi::start().await;
    let text: &[u8] = br#"{"messages":[{"role":"user","content":"Hi"}]}"#;
    let sent: [(&str, Vec<u8>); 5] = [
        ("gzip", gzip(text)),
        ("GZip", gzip(text)),
        ("deflate", zlib(text)),
        // `deflate` arrives with or without the zlib wrapper.
        ("deflate", raw_deflate(text)),
        ("", text.to_vec()),
    ];
    for (encoding, body) in sent {
        api.host.on(request::AI_CHAT, Value::Null);
        let answer = post_raw(
            &api,
            "/api/ai/chat",
            &[
                ("Content-Type", "application/json"),
                ("Content-Encoding", encoding),
            ],
            body,
        )
        .await;
        assert_eq!(answer.status, 200, "for `{encoding}`: {}", answer.text());
        assert_cors(&answer.headers);
        assert_calls(
            &api.host.calls,
            &[(
                request::AI_CHAT,
                json!({ "messages": [{ "role": "user", "content": "Hi" }] }),
            )],
        );
        api.host.calls.clear();
    }

    // A body that is not what it says it is cannot be read.
    let truncated: Vec<u8> = gzip(&text[..40])[..12].to_vec();
    for body in [b"not gzip at all".to_vec(), truncated] {
        let answer = post_raw(
            &api,
            "/api/ai/chat",
            &[
                ("Content-Type", "application/json"),
                ("Content-Encoding", "gzip"),
            ],
            body,
        )
        .await;
        assert_page(
            &answer,
            400,
            "Error: unable to decompress the request body",
            false,
        );
    }
    assert!(api.host.calls.is_empty());
}

/// The body of the last IM request the host got.
fn handled_body(api: &TestApi) -> Value {
    let calls = api.host.calls.named(request::IM_HANDLE);
    calls
        .last()
        .expect("the host was asked")
        .get("body")
        .cloned()
        .unwrap_or(Value::Null)
}

/// Scripts the host to accept an IM request with `ok`.
fn im_ok(api: &TestApi) {
    api.host
        .on(request::IM_HANDLE, json!({ "status": 200, "body": "ok" }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_form_body_is_parsed_the_way_express_parsed_query_strings() {
    let api = TestApi::start().await;
    // Saving the settings is the one route that reads a form: its strings are its settings.
    api.host.on(request::AI_SETTINGS_SAVE, Value::Null);
    let answer = post_raw(
        &api,
        "/api/ai/settings",
        &[(
            "Content-Type",
            "application/x-www-form-urlencoded; charset=UTF-8",
        )],
        b"apiKey=form-key&model=form-model&baseUrl=&other=1".to_vec(),
    )
    .await;
    assert_json(&answer, 200, &json!({ "success": true }));
    assert_calls(
        &api.host.calls,
        &[(
            request::AI_SETTINGS_SAVE,
            json!({ "apiKey": "form-key", "baseUrl": "", "model": "form-model" }),
        )],
    );

    // The bracket syntax is understood, as the IM route gets to see.
    im_ok(&api);
    let answer = post_raw(
        &api,
        "/api/im/openclaw/x",
        &[("Content-Type", "application/x-www-form-urlencoded")],
        b"a[b]=1&c[]=2&d=3&d=4".to_vec(),
    )
    .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(
        handled_body(&api),
        json!({ "a": { "b": "1" }, "c": ["2"], "d": ["3", "4"] })
    );

    // An empty form is an empty object.
    api.host.calls.clear();
    im_ok(&api);
    let answer = post_raw(
        &api,
        "/api/im/openclaw/x",
        &[
            ("Content-Type", "application/x-www-form-urlencoded"),
            ("Content-Length", "0"),
        ],
        Vec::new(),
    )
    .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(handled_body(&api), json!({}));
    assert!(api.host.calls.named(request::IM_HANDLE)[0]
        .get("rawBody")
        .is_none());

    // 1000 parameters are allowed and the 1001st is one too many.
    let form = |parameters: usize| {
        (0..parameters)
            .map(|index| format!("p{index}=1"))
            .collect::<Vec<_>>()
            .join("&")
    };
    let headers = [("Content-Type", "application/x-www-form-urlencoded")];
    im_ok(&api);
    let answer = post_raw(
        &api,
        "/api/im/openclaw/x",
        &headers,
        form(1000).into_bytes(),
    )
    .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    let answer = post_raw(
        &api,
        "/api/im/openclaw/x",
        &headers,
        form(1001).into_bytes(),
    )
    .await;
    assert_page(
        &answer,
        413,
        "PayloadTooLargeError: too many parameters",
        false,
    );

    // A key nested deeper than 32 levels is refused before anything is made of it.
    let answer = post_raw(
        &api,
        "/api/im/openclaw/x",
        &headers,
        TOO_DEEP.as_bytes().to_vec(),
    )
    .await;
    assert_page(
        &answer,
        400,
        "BadRequestError: The input exceeded the depth",
        false,
    );
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_text_body_becomes_a_string_in_whatever_charset_it_says_it_is() {
    let api = TestApi::start().await;
    for content_type in [
        "application/xml",
        "text/xml",
        "text/plain",
        "TEXT/PLAIN; charset=UTF-8",
    ] {
        api.host
            .on(request::IM_HANDLE, json!({ "status": 200, "body": "ok" }));
        let answer = post_raw(
            &api,
            "/api/im/openclaw/x",
            &[("Content-Type", content_type)],
            b"<xml>\r\n  <a/>\r\n</xml>\n".to_vec(),
        )
        .await;
        assert_eq!(
            answer.status,
            200,
            "for `{content_type}`: {}",
            answer.text()
        );
        assert_eq!(
            handled_body(&api),
            json!("<xml>\r\n  <a/>\r\n</xml>\n"),
            "for `{content_type}`"
        );
        api.host.calls.clear();
    }

    // Another charset is decoded, and the raw bytes stay what came in.
    let cases: [(&str, Vec<u8>, &str); 3] = [
        (
            "text/plain; charset=iso-8859-1",
            vec![0xE9, 0x20, 0x63],
            "é c",
        ),
        ("text/plain; charset=utf-16le", utf16le("hi"), "hi"),
        (
            "text/plain; charset=gbk",
            vec![0xD6, 0xD0, 0xCE, 0xC4],
            "中文",
        ),
    ];
    for (content_type, body, text) in cases {
        api.host
            .on(request::IM_HANDLE, json!({ "status": 200, "body": "ok" }));
        let answer = post_raw(
            &api,
            "/api/im/openclaw/x",
            &[("Content-Type", content_type)],
            body.clone(),
        )
        .await;
        assert_eq!(
            answer.status,
            200,
            "for `{content_type}`: {}",
            answer.text()
        );
        let payload = api
            .host
            .calls
            .named(request::IM_HANDLE)
            .pop()
            .expect("the host was asked");
        assert_eq!(payload["body"], json!(text), "for `{content_type}`");
        assert_eq!(
            payload["rawBody"],
            json!(base64::engine::general_purpose::STANDARD.encode(body)),
            "for `{content_type}`: the raw bytes are what came in"
        );
    }

    // An empty text body is the empty string, not an empty object.
    api.host
        .on(request::IM_HANDLE, json!({ "status": 200, "body": "ok" }));
    let answer = post_raw(
        &api,
        "/api/im/openclaw/x",
        &[("Content-Type", "text/plain"), ("Content-Length", "0")],
        Vec::new(),
    )
    .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    let payload = api
        .host
        .calls
        .named(request::IM_HANDLE)
        .pop()
        .expect("the host was asked");
    assert_eq!(payload["body"], json!(""));
    assert!(payload.get("rawBody").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_may_be_exactly_as_large_as_its_parser_allows_and_not_one_byte_more() {
    let api = TestApi::start().await;
    let too_large = |answer: &Answer| {
        assert_page(
            answer,
            413,
            "PayloadTooLargeError: request entity too large",
            false,
        )
    };

    // JSON: 10 MB. The host is asked for a body that fits and never for one that does not.
    let frame = br#"{"messages":[],"p":""}"#.len();
    let padded = |size: usize| {
        let pad = "x".repeat(size - frame);
        format!(r#"{{"messages":[],"p":"{pad}"}}"#).into_bytes()
    };
    api.host.on(request::AI_CHAT, Value::Null);
    let answer = chat(&api, Some("application/json"), padded(limit::JSON_BODY)).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_calls(
        &api.host.calls,
        &[(request::AI_CHAT, json!({ "messages": [] }))],
    );
    api.host.calls.clear();
    too_large(&chat(&api, Some("application/json"), padded(limit::JSON_BODY + 1)).await);

    // A form: 100 KB.
    let form = |size: usize| {
        let mut body = b"a=".to_vec();
        body.resize(size, b'x');
        body
    };
    api.host.on(request::AI_SETTINGS_SAVE, Value::Null);
    let form_headers = [("Content-Type", "application/x-www-form-urlencoded")];
    let answer = post_raw(
        &api,
        "/api/ai/settings",
        &form_headers,
        form(limit::URLENCODED_BODY),
    )
    .await;
    assert_json(&answer, 200, &json!({ "success": true }));
    too_large(
        &post_raw(
            &api,
            "/api/ai/settings",
            &form_headers,
            form(limit::URLENCODED_BODY + 1),
        )
        .await,
    );
    api.host.calls.clear();

    // Text: 2 MB, for each of its three types.
    for content_type in ["application/xml", "text/xml", "text/plain"] {
        im_ok(&api);
        let text = |size: usize| {
            let mut body = b"<a>".to_vec();
            body.resize(size - 4, b'x');
            body.extend_from_slice(b"</a>");
            body
        };
        let headers = [("Content-Type", content_type)];
        let answer = post_raw(&api, "/api/im/openclaw/x", &headers, text(limit::TEXT_BODY)).await;
        assert_eq!(
            answer.status,
            200,
            "for `{content_type}`: {}",
            answer.text()
        );
        too_large(
            &post_raw(
                &api,
                "/api/im/openclaw/x",
                &headers,
                text(limit::TEXT_BODY + 1),
            )
            .await,
        );
    }
    assert_eq!(api.host.calls.names(), vec![request::IM_HANDLE; 3]);
    api.host.calls.clear();

    // A body of no known length is measured as it arrives.
    let fits: Vec<u8> = vec![b'x'; limit::URLENCODED_BODY - 2];
    let one_more: Vec<u8> = vec![b'x'; limit::URLENCODED_BODY - 1];
    let chunked_headers = [
        ("Content-Type", "application/x-www-form-urlencoded"),
        ("Transfer-Encoding", "chunked"),
    ];
    api.host.on(request::AI_SETTINGS_SAVE, Value::Null);
    let answer = post_raw(
        &api,
        "/api/ai/settings",
        &chunked_headers,
        chunked(&[b"a=", &fits]),
    )
    .await;
    assert_json(&answer, 200, &json!({ "success": true }));
    too_large(
        &post_raw(
            &api,
            "/api/ai/settings",
            &chunked_headers,
            chunked(&[b"a=", &one_more]),
        )
        .await,
    );

    // A compressed body is measured once inflated: this one is small on the wire.
    let gzip_headers = [
        ("Content-Type", "application/json"),
        ("Content-Encoding", "gzip"),
    ];
    let answer = post_raw(
        &api,
        "/api/ai/chat",
        &gzip_headers,
        gzip(&padded(limit::JSON_BODY + 1)),
    )
    .await;
    too_large(&answer);
    api.host.on(request::AI_CHAT, Value::Null);
    let answer = post_raw(
        &api,
        "/api/ai/chat",
        &gzip_headers,
        gzip(&padded(limit::JSON_BODY)),
    )
    .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    // Each body that fitted was exactly one request, and none that did not was any.
    assert_eq!(
        api.host.calls.names(),
        vec![request::AI_SETTINGS_SAVE, request::AI_CHAT]
    );
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_compressed_body_is_measured_on_the_wire_too() {
    let api = TestApi::start().await;
    // A form, the smallest of the three: the most its compressed form may take on the
    // wire. The body is read in whole before it is inflated, so that is a ceiling of its
    // own, on the bytes as they arrive.
    let wire = limit::URLENCODED_BODY + limit::URLENCODED_BODY / 16 + 4096;
    let headers = [
        ("Content-Type", "application/x-www-form-urlencoded"),
        ("Content-Encoding", "gzip"),
    ];
    let chunked_headers = [
        ("Content-Type", "application/x-www-form-urlencoded"),
        ("Content-Encoding", "gzip"),
        ("Transfer-Encoding", "chunked"),
    ];
    let too_large = |answer: &Answer| {
        assert_page(
            answer,
            413,
            "PayloadTooLargeError: request entity too large",
            false,
        )
    };

    // Bytes that are not `gzip` at all. Nothing is ever made of them: one byte too many is
    // refused by its number, not found faulty by the decompressor. Said beforehand by the
    // length, and counted as they arrive when there is none.
    let mut too_many = vec![0xFFu8; wire];
    too_many.push(0xFF);
    let fits = vec![0xFF; wire];
    too_large(&post_raw(&api, "/api/ai/settings", &headers, too_many.clone()).await);
    too_large(
        &post_raw(
            &api,
            "/api/ai/settings",
            &chunked_headers,
            chunked(&[fits.as_slice(), &[0xFF]]),
        )
        .await,
    );
    // Under the ceiling they go on to the decompressor, which is the one that refuses them.
    let answer = post_raw(&api, "/api/ai/settings", &headers, fits).await;
    assert_page(
        &answer,
        400,
        "Error: unable to decompress the request body",
        false,
    );
    assert!(api.host.calls.is_empty());

    // A compressed body of no known length is inflated as one of a known length is, in
    // either of the ways it may be compressed.
    let text: &[u8] = br#"{"messages":[{"role":"user","content":"Hi"}]}"#;
    for (encoding, body) in [
        ("gzip", gzip(text)),
        ("deflate", zlib(text)),
        ("deflate", raw_deflate(text)),
    ] {
        api.host.on(request::AI_CHAT, Value::Null);
        let answer = post_raw(
            &api,
            "/api/ai/chat",
            &[
                ("Content-Type", "application/json"),
                ("Content-Encoding", encoding),
                ("Transfer-Encoding", "chunked"),
            ],
            chunked(&[&body[..body.len() / 2], &body[body.len() / 2..]]),
        )
        .await;
        assert_eq!(answer.status, 200, "for `{encoding}`: {}", answer.text());
        assert_cors(&answer.headers);
        assert_calls(
            &api.host.calls,
            &[(
                request::AI_CHAT,
                json!({ "messages": [{ "role": "user", "content": "Hi" }] }),
            )],
        );
        api.host.calls.clear();
    }
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_parsers_run_whatever_the_path_is() {
    let api = TestApi::start().await;
    // The health check needs nothing, the IM route asks the host and the project proxy
    // forwards whatever comes; a body the parsers refuse still comes first.
    for target in [
        "/api/health",
        "/nope",
        "/api/resource-proxy",
        "/tool/app/x",
        "/api/im/health",
    ] {
        let answer = post_raw(
            &api,
            target,
            &[("Content-Type", "application/json")],
            b"{".to_vec(),
        )
        .await;
        assert_parser_page(&answer, 400, "SyntaxError: ");
    }
    let answer = post_raw(
        &api,
        "/api/health",
        &[("Content-Type", "application/json")],
        b"1".to_vec(),
    )
    .await;
    assert_parser_page(&answer, 400, "SyntaxError: Unexpected token &#39;1&#39;");
    let answer = post_raw(
        &api,
        "/api/health",
        &[("Content-Type", "text/plain")],
        vec![b'x'; limit::TEXT_BODY + 1],
    )
    .await;
    assert_page(
        &answer,
        413,
        "PayloadTooLargeError: request entity too large",
        false,
    );
    assert!(
        api.harness.calls.is_empty(),
        "the harness was asked: {:?}",
        api.harness.calls.all()
    );
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_nobody_parses_is_read_and_thrown_away_without_stopping_the_answer() {
    let api = TestApi::start().await;
    let big = vec![b'x'; 3 * limit::TEXT_BODY];
    // No route claims the path: the 404 page goes out once the body is in, and the body is
    // no obstacle to it.
    let answer = post_raw(
        &api,
        "/nope",
        &[("Content-Type", "application/octet-stream")],
        big.clone(),
    )
    .await;
    assert_not_found(&answer, "POST /nope");
    // A route that never looks at the body is not held up either.
    api.harness
        .on("project.dev.stop", json!({ "stopped": true }));
    let answer = post_raw(&api, "/api/projects/app/stop", &[], big).await;
    assert_json(
        &answer,
        200,
        &json!({ "stopped": true, "projectId": "app", "status": "stopped" }),
    );
    assert_calls(
        &api.harness.calls,
        &[("project.dev.stop", json!({ "project": "app" }))],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_that_is_no_http_body_at_all_gets_nodes_own_400() {
    let api = TestApi::start().await;
    // A chunk that says four bytes and has three.
    let malformed = |target: &'static str, content_type: &'static str| {
        RawRequest::new(api.port)
            .post(target)
            .header("Content-Type", content_type)
            .header("Transfer-Encoding", "chunked")
            .body(b"4\r\nraw\r\n0\r\n\r\n".to_vec())
    };

    // A body a parser has to read first: Node answered for it before any route ran.
    for content_type in [
        "application/json",
        "application/x-www-form-urlencoded",
        "text/plain",
    ] {
        let reply = malformed("/api/im/openclaw/x", content_type)
            .send(true)
            .await;
        assert_bare(&reply, 400);
    }
    assert!(
        api.host.calls.is_empty(),
        "the host was asked: {:?}",
        api.host.calls.all()
    );
    assert!(api.harness.calls.is_empty());

    // A body no parser claims is in the way of nothing: the route answers as it always does.
    api.host
        .on(request::IM_HANDLE, json!({ "status": 200, "body": "ok" }));
    let reply = malformed("/api/im/openclaw/x", "application/octet-stream")
        .send(true)
        .await;
    let answer = Answer::from(reply);
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "ok");
    let port = api.port;
    assert_calls(
        &api.host.calls,
        &[(
            request::IM_HANDLE,
            json!({
                "route": "openclaw",
                "method": "POST",
                "connectorType": "custom",
                "bindingId": "x",
                "query": {},
                "search": "",
                "headers": {
                    "host": format!("127.0.0.1:{port}"),
                    "content-type": "application/octet-stream",
                    "transfer-encoding": "chunked",
                    "connection": "close",
                },
                "body": {},
            }),
        )],
    );
    let reply = malformed("/nope", "application/octet-stream")
        .send(true)
        .await;
    assert_not_found(&Answer::from(reply), "POST /nope");
}
