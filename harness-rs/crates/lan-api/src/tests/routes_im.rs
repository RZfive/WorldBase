//! `/api/im`: the HTTP half of the IM gateway. The routes match and the path, the query
//! string and the body are parsed here; what a message means is the host's business, so
//! the whole request goes to it as `lanApi.im.handle` and its answer is sent as given.

use axum::http::{header, Method};
use base64::Engine as _;
use serde_json::{json, Value};

use super::support::wire::RawRequest;
use super::support::*;
use crate::request;

const UNUSABLE: &str = "The host answered lanApi.im.handle with something the LAN API cannot use.";

/// One body as it arrives: its content type, a content encoding, the bytes, what the host
/// must see as `body`, and what as `rawBody`.
type BodyCase<'a> = (&'a str, Option<&'a str>, Vec<u8>, Value, Option<String>);

/// The one IM request the host got, as `lanApi.im.handle` got it.
fn handled(api: &TestApi) -> Value {
    let calls = api.host.calls.named(request::IM_HANDLE);
    assert_eq!(
        calls.len(),
        1,
        "the host got {} IM requests: {calls:?}",
        calls.len()
    );
    calls[0].clone()
}

/// Scripts what the host answers: `{ status, body }`.
fn answers(api: &TestApi, status: u16, body: Value) {
    api.host.on(
        request::IM_HANDLE,
        json!({ "status": status, "body": body }),
    );
}

/// `text` as base64, the way `rawBody` travels.
fn base64_of(text: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(text)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_health_check_is_the_hosts_to_answer() {
    let api = TestApi::start().await;
    answers(&api, 200, json!({ "ok": true, "service": "im-gateway" }));
    let answer = api.get("/api/im/health").await;
    assert_json(
        &answer,
        200,
        &json!({ "ok": true, "service": "im-gateway" }),
    );

    let payload = handled(&api);
    assert_eq!(payload["route"], "health");
    assert_eq!(payload["method"], "GET");
    assert_eq!(payload["query"], json!({}));
    assert_eq!(payload["search"], "");
    assert_eq!(payload["body"], json!({}));
    assert!(payload.get("rawBody").is_none());
    assert!(payload.get("connectorType").is_none());
    assert!(payload.get("bindingId").is_none());
    let headers = payload["headers"].as_object().expect("the headers");
    assert_eq!(headers["host"], json!(format!("127.0.0.1:{}", api.port)));
    assert_eq!(headers["accept"], json!("*/*"));
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_webhook_hands_its_route_query_and_headers_to_the_host() {
    let api = TestApi::start().await;
    api.host.on(
        request::IM_HANDLE,
        json!({ "status": 200, "body": "success", "contentType": "text/plain; charset=utf-8" }),
    );
    let answer = api
        .send(
            api.client()
                .get(api.url("/api/im/webhook/wecom/b1?msg=a+b&msg=c&x[1]=2&secret=s"))
                .header("x-lark-signature", "sig")
                .header("x-same", "a")
                .header("x-same", "b")
                .header(header::COOKIE, "session=1"),
        )
        .await;
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(answer.text(), "success");
    assert_cors(&answer.headers);

    let payload = handled(&api);
    assert_eq!(payload["route"], "webhook");
    assert_eq!(payload["method"], "GET");
    assert_eq!(payload["connectorType"], "wecom");
    assert_eq!(payload["bindingId"], "b1");
    // The query as Express parsed it: a name that came twice is an array, and `x[1]=2`
    // leaves `x` with the one item the parser put under its index. `search` has it all as
    // it came.
    assert_eq!(
        payload["query"],
        json!({ "msg": ["a b", "c"], "x": ["2"], "secret": "s" })
    );
    assert_eq!(payload["search"], "?msg=a+b&msg=c&x[1]=2&secret=s");
    assert_eq!(payload["body"], json!({}));
    assert!(payload.get("rawBody").is_none());
    let headers = payload["headers"].as_object().expect("the headers");
    assert_eq!(headers["x-lark-signature"], json!("sig"));
    // A header that came twice is joined the way the host's `req.header(name)` read it.
    assert_eq!(headers["x-same"], json!("a, b"));
    assert_eq!(headers["cookie"], json!("session=1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_openclaw_message_is_the_hosts_to_answer() {
    let api = TestApi::start().await;
    answers(&api, 200, json!({ "reply": "ok" }));
    let answer = api
        .send(
            api.client()
                .post(api.url("/api/im/openclaw/b9"))
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-the-world-im-secret", "s3")
                .body(r#"{"text":"hi"}"#),
        )
        .await;
    assert_json(&answer, 200, &json!({ "reply": "ok" }));

    let payload = handled(&api);
    assert_eq!(payload["route"], "openclaw");
    assert_eq!(payload["method"], "POST");
    // `openclaw` names its connector itself; the binding comes from the path.
    assert_eq!(payload["connectorType"], "custom");
    assert_eq!(payload["bindingId"], "b9");
    assert_eq!(payload["query"], json!({}));
    assert_eq!(payload["body"], json!({ "text": "hi" }));
    // The bytes as they were before the parser read them: what a signature is checked against.
    assert_eq!(payload["rawBody"], json!(base64_of(r#"{"text":"hi"}"#)));
    let headers = payload["headers"].as_object().expect("the headers");
    assert_eq!(headers["content-type"], json!("application/json"));
    assert_eq!(headers["x-the-world-im-secret"], json!("s3"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_binding_is_optional_and_both_path_parameters_are_decoded() {
    let api = TestApi::start().await;
    let cases: [(&str, Method, &str, Value, Option<&str>); 4] = [
        (
            "/api/im/openclaw",
            Method::POST,
            "openclaw",
            json!("custom"),
            None,
        ),
        (
            "/api/im/openclaw/",
            Method::POST,
            "openclaw",
            json!("custom"),
            None,
        ),
        (
            "/api/im/webhook/wecom",
            Method::GET,
            "webhook",
            json!("wecom"),
            None,
        ),
        (
            "/api/im/webhook/fe%20ishu/b%2F1",
            Method::GET,
            "webhook",
            json!("fe ishu"),
            Some("b/1"),
        ),
    ];
    for (target, method, route, connector_type, binding_id) in cases {
        answers(&api, 200, json!({ "ok": true }));
        let answer = api
            .send(api.client().request(method, api.url(target)))
            .await;
        assert_eq!(answer.status, 200, "{target}");
        let payload = handled(&api);
        assert_eq!(payload["route"], route, "{target}");
        assert_eq!(payload["connectorType"], connector_type, "{target}");
        // A binding the path did not have is left out altogether.
        assert_eq!(
            payload.get("bindingId"),
            binding_id.map(|id| json!(id)).as_ref(),
            "{target}"
        );
        api.host.calls.clear();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_hosts_answer_decides_the_status_the_body_and_the_content_type() {
    let api = TestApi::start().await;
    let cases: [(&Value, u16, &str, &str); 7] = [
        // A string with no content type goes out as `res.send` sent it.
        (
            &json!({ "status": 200, "body": "success" }),
            200,
            "text/html; charset=utf-8",
            "success",
        ),
        (
            &json!({ "status": 200, "body": "success", "contentType": "text/plain; charset=utf-8" }),
            200,
            "text/plain; charset=utf-8",
            "success",
        ),
        (
            &json!({ "status": 200, "body": "<xml/>", "contentType": "application/xml; charset=utf-8" }),
            200,
            "application/xml; charset=utf-8",
            "<xml/>",
        ),
        // A value that is not a string is JSON, with the status the host chose.
        (
            &json!({ "status": 404, "body": { "error": "Unknown IM connector" } }),
            404,
            "application/json; charset=utf-8",
            r#"{"error":"Unknown IM connector"}"#,
        ),
        // `contentType` is only read for a string.
        (
            &json!({ "status": 401, "body": { "error": "Invalid IM webhook signature or secret" }, "contentType": 5 }),
            401,
            "application/json; charset=utf-8",
            r#"{"error":"Invalid IM webhook signature or secret"}"#,
        ),
        (
            &json!({ "status": 404, "body": "missing binding", "contentType": "text/html; charset=utf-8" }),
            404,
            "text/html; charset=utf-8",
            "missing binding",
        ),
        (
            &json!({ "status": 500, "body": "boom" }),
            500,
            "text/html; charset=utf-8",
            "boom",
        ),
    ];
    for (scripted, status, content_type, text) in cases {
        api.host.on(request::IM_HANDLE, scripted.clone());
        let answer = api.get("/api/im/health").await;
        assert_eq!(answer.status, status, "for {scripted}");
        assert_eq!(
            answer.header("content-type"),
            Some(content_type),
            "for {scripted}"
        );
        assert_eq!(answer.text(), text, "for {scripted}");
        assert_cors(&answer.headers);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_is_parsed_and_its_raw_bytes_travel_too() {
    let api = TestApi::start().await;
    let cases: Vec<BodyCase> = vec![
        (
            "application/x-www-form-urlencoded",
            None,
            b"a=1&b[c]=2".to_vec(),
            json!({ "a": "1", "b": { "c": "2" } }),
            Some(base64_of("a=1&b[c]=2")),
        ),
        (
            "text/plain",
            None,
            b"<xml/>".to_vec(),
            json!("<xml/>"),
            Some(base64_of("<xml/>")),
        ),
        // A compressed body arrives decompressed, and its raw bytes are the decompressed ones.
        (
            "application/json",
            Some("gzip"),
            gzip(br#"{"a":1}"#.as_slice()),
            json!({ "a": 1 }),
            Some(base64_of(r#"{"a":1}"#)),
        ),
        // An empty body: nothing was read, so there are no raw bytes.
        ("application/json", None, Vec::new(), json!({}), None),
        // A body no parser claims: `{}`, and no raw bytes either.
        (
            "application/octet-stream",
            None,
            b"raw".to_vec(),
            json!({}),
            None,
        ),
    ];
    for (content_type, encoding, body, parsed, raw) in cases {
        answers(&api, 200, json!({ "ok": true }));
        let mut request = RawRequest::new(api.port)
            .post("/api/im/openclaw/x")
            .header("Content-Type", content_type);
        if let Some(encoding) = encoding {
            request = request.header("Content-Encoding", encoding);
        }
        if body.is_empty() {
            request = request.header("Content-Length", "0");
        }
        let reply = request.body(body).send(true).await;
        assert_eq!(reply.status, 200, "for a body of type {content_type}");

        let payload = handled(&api);
        assert_eq!(
            payload["route"], "openclaw",
            "for a body of type {content_type}"
        );
        assert_eq!(payload["body"], parsed, "for a body of type {content_type}");
        assert_eq!(
            payload.get("rawBody"),
            raw.as_ref().map(|raw| json!(raw)).as_ref(),
            "for a body of type {content_type}"
        );
        api.host.calls.clear();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn im_failures_come_from_the_host() {
    let api = TestApi::start().await;
    // A failure the host reported, in its own words.
    api.host.on(
        request::IM_HANDLE,
        json!({ "error": "binding store unavailable" }),
    );
    let answer = api.get("/api/im/health").await;
    assert_error(&answer, 500, "binding store unavailable");

    // No answer came: the reason is passed on, and an empty one is left out.
    api.host
        .on(request::IM_HANDLE, "no host to answer lanApi.im.handle");
    let answer = api.get("/api/im/health").await;
    assert_error(
        &answer,
        502,
        "The host did not answer lanApi.im.handle (no host to answer lanApi.im.handle).",
    );
    api.host.on(request::IM_HANDLE, "");
    let answer = api.get("/api/im/health").await;
    assert_error(&answer, 502, "The host did not answer lanApi.im.handle.");

    // An answer no response can be made of.
    let unusable = [
        json!({ "body": "no status" }),
        json!({ "status": 99, "body": "x" }),
        json!({ "status": 1000, "body": "x" }),
        json!({ "status": "200", "body": "x" }),
        json!({ "status": 200 }),
        json!({ "status": 200, "body": "x", "contentType": 5 }),
        Value::Null,
        json!("fine"),
    ];
    for scripted in unusable {
        api.host.on(request::IM_HANDLE, scripted);
        let answer = api.get("/api/im/health").await;
        assert_error(&answer, 502, UNUSABLE);
    }
    assert_eq!(api.host.calls.names(), vec![request::IM_HANDLE; 11]);
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paths_the_im_router_does_not_have_are_a_404_page_without_disturbing_the_host() {
    let api = TestApi::start().await;
    for (method, target) in [
        (Method::PUT, "/api/im/health"),
        (Method::DELETE, "/api/im/health"),
        (Method::POST, "/api/im/health"),
        (Method::GET, "/api/im"),
        (Method::GET, "/api/im/"),
        (Method::GET, "/api/im/webhook"),
        (Method::POST, "/api/im/webhook"),
        (Method::POST, "/api/im/openclaw/a/b"),
        (Method::DELETE, "/api/im/openclaw/x"),
        (Method::GET, "/api/im/webhook//x"),
        (Method::GET, "/api/imx/health"),
    ] {
        let answer = api
            .send(api.client().request(method.clone(), api.url(target)))
            .await;
        assert_not_found(&answer, &format!("{} {target}", method));
    }
    assert!(
        api.host.calls.is_empty(),
        "the host was asked: {:?}",
        api.host.calls.all()
    );
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_head_is_passed_on_as_a_head() {
    let api = TestApi::start().await;
    answers(&api, 200, json!("ok"));
    let reply = RawRequest::new(api.port)
        .head("/api/im/health")
        .send(false)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 200 OK");
    assert_eq!(
        reply.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(reply.header("content-length"), Some("2"));
    assert!(reply.body.is_empty());
    for (name, value) in CORS {
        assert_eq!(
            reply.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
    // The gateway's own handler saw the method as it was.
    assert_eq!(handled(&api)["method"], "HEAD");
}
