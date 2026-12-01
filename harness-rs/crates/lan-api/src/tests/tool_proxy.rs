//! `/tool/:projectId`: the pages of a project that is running, passed on from the project's
//! own server. Which requests reach it and how they look when they do, what its answers
//! look like on this side, and what a client gets when that server cannot be reached.

use std::sync::Arc;
use std::time::Duration;

use axum::http::{header, Method, Version};
use serde_json::json;
use tokio::sync::Notify;

use super::support::wire::{
    closed_port, Feed, RawReply, RawRequest, Reply, Scripted, Seen, Upstream, Wait,
};
use super::support::*;
use crate::{request, LAN_AUTH_COOKIE_NAME};

/// How long a test waits for a part of an answer that comes in parts.
const PART: Duration = Duration::from_secs(10);

/// An upstream that answers every request with `reply`.
async fn upstream_of(reply: Reply) -> Upstream {
    Upstream::start(move |_: &Seen| reply.clone()).await
}

/// What the next `project.status` answers: the project runs on `port`.
fn running_on(api: &TestApi, port: u16) {
    api.harness.on(
        "project.status",
        json!({ "status": "running", "port": port }),
    );
}

/// What the next `project.status` answers: the project runs on the upstream's port.
fn running(api: &TestApi, upstream: &Upstream) {
    running_on(api, upstream.port);
}

/// The cookie a project page is given: the token, for the page's own calls into the API.
fn lan_cookie() -> String {
    format!("{LAN_AUTH_COOKIE_NAME}={TOKEN}; Path=/; HttpOnly; SameSite=Lax")
}

/// The page http-proxy-middleware sent for an exchange that failed: the status, no content
/// type, the headers set before it, and one line that names the request.
fn assert_proxy_error(reply: RawReply, status: u16, api_port: u16, rewritten: &str) {
    let answer = Answer::from(reply);
    assert_eq!(answer.status, status, "the page: {}", answer.text());
    assert!(
        answer.header("content-type").is_none(),
        "the page: {}",
        answer.text()
    );
    assert_cors(&answer.headers);
    assert_eq!(
        answer.header_values("set-cookie"),
        vec![lan_cookie().as_str()]
    );
    assert_eq!(
        answer.text(),
        format!("Error occurred while trying to proxy: 127.0.0.1:{api_port}{rewritten}")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_that_is_not_running_is_a_404() {
    let api = TestApi::start().await;
    // Only a port a server can listen on says the project runs. Anything else says it does
    // not: no port, a port written as text, one out of range, no object at all.
    let answers = [
        json!({ "status": "stopped", "port": null }),
        json!({ "status": "stopped" }),
        json!({ "status": "running", "port": 0 }),
        json!({ "status": "running", "port": "3000" }),
        json!({ "status": "running", "port": 70000 }),
        json!({ "status": "running", "port": -3000 }),
        json!({ "status": "running", "port": 3000.5 }),
        json!({ "port": "3000" }),
        json!(null),
        json!("running"),
        json!([3000]),
    ];
    for answer in answers {
        api.harness.on("project.status", answer);
        let reply = api.get("/tool/app/index.html").await;
        assert_error(&reply, 404, "Project app is not running");
    }
    // Each request asked once, by the id from the path.
    assert_calls(
        &api.harness.calls,
        &vec![("project.status", json!({ "projectId": "app" })); 11],
    );
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn when_the_harness_cannot_say_whether_the_project_runs_it_is_a_502() {
    let api = TestApi::start().await;
    for (failure, expected) in [
        (
            "project not found: missing-app",
            "project not found: missing-app",
        ),
        (
            "Rust harness is unavailable.",
            "Rust harness is unavailable.",
        ),
        // Not a word about why: the route's own text.
        ("", "Unable to resolve app runtime"),
    ] {
        api.harness.on("project.status", failure);
        let answer = api.get("/tool/app/").await;
        assert_error(&answer, 502, expected);
    }
    assert_calls(
        &api.harness.calls,
        &vec![("project.status", json!({ "projectId": "app" })); 3],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_project_sees_the_request_without_the_tool_prefix() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::start().await;
    // The request as it came, the project it is for, and what the project's server is asked for.
    let cases = [
        ("/tool/app", "app", "/"),
        ("/tool/app/", "app", "/"),
        ("/tool/app?a=1", "app", "/?a=1"),
        ("/tool/app/?a=1", "app", "/?a=1"),
        ("/tool/app/index.html", "app", "/index.html"),
        // Every run of slashes is one, the way http-proxy joined the two paths.
        ("/tool/app//foo", "app", "/foo"),
        (
            "/tool/app/_next/static/css/a.css?v=1&x=%202",
            "app",
            "/_next/static/css/a.css?v=1&x=%202",
        ),
        ("/tool/app/a%20b/c.png", "app", "/a%20b/c.png"),
        ("/tool/app/%E4%B8%AD%E6%96%87", "app", "/%E4%B8%AD%E6%96%87"),
        // The prefix is taken off by a pattern made from the decoded id, and that pattern
        // has to match the path as it came: another case, or an escape inside the id, and
        // the path stays whole.
        ("/TOOL/app/x", "app", "/TOOL/app/x"),
        ("/tool/native%2Dapp/x", "native-app", "/tool/native%2Dapp/x"),
        ("/Tool/App/page?x=1", "App", "/Tool/App/page?x=1"),
    ];
    for (target, project_id, expected) in cases {
        running(&api, &upstream);
        let answer = api.get(target).await;
        assert_eq!(answer.status, 200, "{target}: {}", answer.text());
        assert_eq!(answer.text(), "ok", "{target}");

        let seen = upstream.take();
        assert_eq!(seen.len(), 1, "{target}");
        assert_eq!(seen[0].method, Method::GET, "{target}");
        assert_eq!(seen[0].target, expected, "{target}");
        // `changeOrigin`: the project's server is asked for itself, on a connection that
        // ends with this request.
        assert_eq!(
            seen[0].header("host"),
            Some(format!("127.0.0.1:{}", upstream.port)),
            "{target}"
        );
        assert_eq!(
            seen[0].header("connection"),
            Some("close".to_owned()),
            "{target}"
        );
        assert!(seen[0].body.is_empty(), "{target}");
        assert_calls(
            &api.harness.calls,
            &[("project.status", json!({ "projectId": project_id }))],
        );
        api.harness.calls.clear();
    }

    // A `GET` with no body announces none, as Node's own client did not.
    running(&api, &upstream);
    let reply = api.get("/tool/app/page").await;
    assert_eq!(reply.status, 200);
    let request = &upstream.take()[0];
    assert!(request.header("content-length").is_none());
    assert!(request.header("transfer-encoding").is_none());

    // `.` and `..` are resolved on the way, which the TypeScript server did not do: the
    // address parser the request is handed to does it, and it takes no path untouched. No
    // client that follows the rules sends such a path (its own tidies it up first), so this
    // one is written by hand.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/a/./b/../c")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(upstream.take()[0].target, "/a/c");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_request_that_reaches_the_project_carries_the_headers_and_a_new_host() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::start().await;
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/page")
        .header("Accept", "text/html")
        .header("Cookie", "session=1")
        .header("Cookie", "theme=dark")
        .header("Authorization", "Bearer x")
        .header("Referer", "http://192.168.1.5:19527/tool/app/")
        .header("Origin", FOREIGN_ORIGIN)
        .header("X-Forwarded-For", "203.0.113.9")
        .header("X-Custom", "1")
        .header("X-Custom", "2")
        .header("Connection", "keep-alive")
        .header("Keep-Alive", "timeout=5")
        .header("Proxy-Connection", "keep-alive")
        .header("Proxy-Authorization", "Basic abc")
        .header("TE", "trailers")
        .header("Trailer", "x-checksum")
        .header("Upgrade", "websocket")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);

    let host = format!("127.0.0.1:{}", upstream.port);
    let request = &upstream.take()[0];
    // Asked over `HTTP/1.1`, as Node asked, whatever the client used.
    assert_eq!(request.version, Version::HTTP_11);
    assert_eq!(request.method, Method::GET);
    for (name, value) in [
        ("host", host.as_str()),
        ("connection", "close"),
        ("accept", "text/html"),
        // Repeats are joined the way Node had them in `req.headers`.
        ("cookie", "session=1; theme=dark"),
        ("authorization", "Bearer x"),
        ("referer", "http://192.168.1.5:19527/tool/app/"),
        ("origin", FOREIGN_ORIGIN),
        ("x-forwarded-for", "203.0.113.9"),
        ("x-custom", "1, 2"),
    ] {
        assert_eq!(
            request.header(name).as_deref(),
            Some(value),
            "the `{name}` header"
        );
    }
    // What belongs to one connection, and what speaks of this interface as a proxy, stays here.
    for name in [
        "keep-alive",
        "proxy-connection",
        "proxy-authorization",
        "te",
        "trailer",
        "upgrade",
    ] {
        assert!(
            request.header(name).is_none(),
            "the `{name}` header went upstream"
        );
    }
    // Nothing is put in their place either: the interface does not say what it passed through.
    for name in [
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-forwarded-port",
        "x-forwarded-server",
    ] {
        assert!(
            request.header(name).is_none(),
            "the `{name}` header was added"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_project_page_gets_the_lan_token_in_a_cookie() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/html; charset=utf-8")
            .body("<html></html>"),
    )
    .await;
    let api = TestApi::start().await;
    running(&api, &upstream);

    // No auth on this route, wherever the request says it comes from.
    let answer = api
        .send(
            api.client()
                .get(api.url("/tool/app/"))
                .header(ORIGIN, FOREIGN_ORIGIN),
        )
        .await;
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(answer.header("content-length"), Some("13"));
    assert_eq!(answer.text(), "<html></html>");
    assert_cors(&answer.headers);
    assert_eq!(
        answer.header_values("set-cookie"),
        vec![lan_cookie().as_str()]
    );
    assert!(answer
        .header("set-cookie")
        .expect("the cookie")
        .contains("HttpOnly"));

    // The page is served from this interface's own address, so its calls arrive as coming
    // from elsewhere: the token in that cookie is what gets them through.
    api.host.on(request::SYSTEM_STATUS, json!({ "ok": true }));
    let call = api
        .send(
            api.client()
                .get(api.url("/api/system/status"))
                .header(ORIGIN, FOREIGN_ORIGIN)
                .header(header::COOKIE, format!("{LAN_AUTH_COOKIE_NAME}={TOKEN}")),
        )
        .await;
    assert_json(&call, 200, &json!({ "ok": true }));
    assert_calls(&api.host.calls, &[(request::SYSTEM_STATUS, json!({}))]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_projects_own_headers_replace_the_ones_set_before_them() {
    let upstream = Upstream::start(|request: &Seen| match request.target.as_str() {
        "/cookies" => Reply::new(200)
            .header("content-type", "text/html")
            .header("Set-Cookie", "app=1; Path=/")
            .header("Set-Cookie", "app=2; Path=/")
            .header("Access-Control-Allow-Origin", "https://upstream.example")
            .header("Access-Control-Allow-Methods", "GET")
            .body("ok"),
        "/reason" => Reply::new(201)
            .reasoned(b"Made It")
            .header("content-type", "application/json")
            .header("X-Dup", "a")
            .header("X-Dup", "b")
            .body(br#"{"a":1}"#.as_slice()),
        _ => Reply::new(200)
            .header("content-type", "text/html; charset=utf-8")
            .header("X-Upstream", "yes")
            .body("<html></html>"),
    })
    .await;
    let api = TestApi::start().await;

    // An ordinary answer: everything of the project's is there next to this side's headers.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/page")
        .send(true)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 200 OK");
    assert_eq!(
        reply.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(reply.header("content-length"), Some("13"));
    assert_eq!(reply.header("x-upstream"), Some("yes"));
    assert!(reply.header("transfer-encoding").is_none());
    assert_eq!(
        reply.header_values("set-cookie"),
        vec![lan_cookie().as_str()]
    );
    assert_cors(&Answer::from(reply).headers);

    // A header the project sets itself is the project's: its cookies and its CORS origin
    // replace the ones set here, and a header of one name with two lines keeps both.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/cookies")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(
        reply.header_values("set-cookie"),
        vec!["app=1; Path=/", "app=2; Path=/"]
    );
    assert_eq!(
        reply.header_values("access-control-allow-origin"),
        vec!["https://upstream.example"]
    );
    assert_eq!(
        reply.header_values("access-control-allow-methods"),
        vec!["GET"]
    );
    // The one the project did not set stays.
    assert_eq!(
        reply.header_values("access-control-allow-headers"),
        vec![CORS[2].1]
    );
    assert_eq!(reply.text(), "ok");

    // The status phrase of the project's own making is passed on.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .post("/tool/app/reason")
        .send(true)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 201 Made It");
    assert_eq!(reply.header_values("x-dup"), vec!["a", "b"]);
    assert_eq!(reply.header("content-length"), Some("7"));
    assert_eq!(
        reply.header_values("set-cookie"),
        vec![lan_cookie().as_str()]
    );
    assert_eq!(reply.text(), r#"{"a":1}"#);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_without_a_body_and_redirects_are_passed_on_as_they_are() {
    let upstream = Upstream::start(|request: &Seen| match request.target.as_str() {
        "/none" => Reply::new(204),
        "/not-modified" => Reply::new(304).header("etag", "\"v1\""),
        "/moved" => Reply::new(302)
            .header("location", "/elsewhere")
            .header("content-type", "text/html")
            .body("moved"),
        "/chunked" => Reply::new(200)
            .header("content-type", "text/plain")
            .chunked("hello"),
        "/broken" => Reply::new(500)
            .header("content-type", "text/plain")
            .body("boom"),
        _ => Reply::new(404),
    })
    .await;
    let api = TestApi::start().await;

    // No content: nothing that speaks of a body, whatever the status would otherwise carry.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/none")
        .send(true)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 204 No Content");
    assert!(reply.header("content-length").is_none());
    assert!(reply.body.is_empty());
    assert_eq!(
        reply.header_values("set-cookie"),
        vec![lan_cookie().as_str()]
    );
    assert_cors(&Answer::from(reply).headers);

    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/not-modified")
        .send(true)
        .await;
    assert_eq!(reply.status, 304);
    assert_eq!(reply.header("etag"), Some("\"v1\""));
    assert!(reply.header("content-length").is_none());
    assert!(reply.body.is_empty());

    // A redirect is the page's to follow: the `Location` is not followed and not rewritten.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/moved")
        .send(true)
        .await;
    assert_eq!(reply.status, 302);
    assert_eq!(reply.header("location"), Some("/elsewhere"));
    assert_eq!(reply.header("content-type"), Some("text/html"));
    assert_eq!(reply.header("content-length"), Some("5"));
    assert_eq!(reply.text(), "moved");

    // An answer in chunks stays in chunks.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/chunked")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.header("transfer-encoding"), Some("chunked"));
    assert!(reply.header("content-length").is_none());
    assert_eq!(reply.text(), "hello");

    // A failure of the project's is passed on as it is, cookie and all.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .get("/tool/app/broken")
        .send(true)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 500 Internal Server Error");
    assert_eq!(reply.text(), "boom");
    assert_eq!(
        reply.header_values("set-cookie"),
        vec![lan_cookie().as_str()]
    );

    assert_eq!(upstream.take().len(), 5);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_projects_answer_is_passed_on_while_it_arrives() {
    let signal = Arc::new(Notify::new());
    let upstream = Upstream::start({
        let signal = signal.clone();
        move |_: &Seen| {
            Reply::new(200)
                .header("content-type", "text/event-stream")
                .streamed(vec![
                    (
                        Wait::Pause(Duration::from_millis(150)),
                        b"data: 1\n\n".to_vec(),
                    ),
                    (Wait::Signal(signal.clone()), b"data: 2\n\n".to_vec()),
                ])
        }
    })
    .await;
    let api = TestApi::start().await;
    running(&api, &upstream);
    let mut response = api
        .client()
        .get(api.url("/tool/app/stream"))
        .send()
        .await
        .expect("the interface answered");

    // The head and the first part are there while the project still holds the rest back.
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("text/event-stream")
    );
    assert!(response.headers().get("content-length").is_none());
    let first = tokio::time::timeout(PART, response.chunk())
        .await
        .expect("the first part came in time")
        .expect("the first part could be read")
        .expect("the body has a first part");
    assert_eq!(&first[..], b"data: 1\n\n");
    assert!(
        tokio::time::timeout(Duration::from_millis(300), response.chunk())
            .await
            .is_err(),
        "the rest came before the project sent it"
    );

    signal.notify_one();
    let rest = response.bytes().await.expect("the rest could be read");
    assert_eq!(&rest[..], b"data: 2\n\n");
    upstream.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_that_takes_its_time_is_waited_for() {
    // A project's dev server may say nothing for a while, while it compiles what was asked
    // for. Nothing here gives up on it meanwhile.
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("compiled")
            .delayed(Duration::from_millis(1500)),
    )
    .await;
    let api = TestApi::start().await;
    running(&api, &upstream);
    let answer = api.get("/tool/app/slow").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "compiled");
    upstream.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_body_is_passed_on_to_the_project() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "application/octet-stream")
            .body("echo"),
    )
    .await;
    let api = TestApi::start().await;

    // A body a parser read goes on as the bytes it read, with the length of those bytes.
    for (content_type, body) in [
        ("application/json", br#"{"a":1}"#.as_slice()),
        ("application/x-www-form-urlencoded", b"a=1&b=2".as_slice()),
        ("text/plain; charset=utf-8", b"hello".as_slice()),
        ("application/xml", b"<a/>".as_slice()),
    ] {
        running(&api, &upstream);
        let reply = RawRequest::new(api.port)
            .post("/tool/app/api/thing")
            .header("Content-Type", content_type)
            .body(body.to_vec())
            .send(true)
            .await;
        assert_eq!(reply.status, 200, "for `{content_type}`");
        let request = &upstream.take()[0];
        assert_eq!(request.method, Method::POST);
        assert_eq!(
            request.header("content-type"),
            Some(content_type.to_owned())
        );
        assert!(request.header("content-encoding").is_none());
        assert_eq!(
            request.header("content-length"),
            Some(body.len().to_string())
        );
        assert_eq!(&request.body[..], body);
    }

    // One that arrived compressed goes on decompressed: the length and the encoding on this
    // side speak of bytes the project never gets to see.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .post("/tool/app/api/thing")
        .header("Content-Type", "application/json")
        .header("Content-Encoding", "gzip")
        .body(gzip(br#"{"a":1}"#))
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    let request = &upstream.take()[0];
    assert_eq!(
        request.header("content-type"),
        Some("application/json".to_owned())
    );
    assert!(request.header("content-encoding").is_none());
    assert_eq!(request.header("content-length"), Some("7".to_owned()));
    assert_eq!(request.text(), r#"{"a":1}"#);

    // A body no parser claims goes on as it came, whatever its type or with none.
    for content_type in [Some("application/octet-stream"), None] {
        running(&api, &upstream);
        let mut request = RawRequest::new(api.port).put("/tool/app/upload");
        if let Some(content_type) = content_type {
            request = request.header("Content-Type", content_type);
        }
        let reply = request.body(b"raw\0bytes".to_vec()).send(true).await;
        assert_eq!(
            reply.status,
            200,
            "with `{content_type:?}`: {}",
            reply.text()
        );
        let seen = &upstream.take()[0];
        assert_eq!(seen.method, Method::PUT);
        assert_eq!(seen.header("content-type"), content_type.map(str::to_owned));
        assert_eq!(
            seen.header("content-length"),
            Some(b"raw\0bytes".len().to_string())
        );
        assert_eq!(&seen.body[..], b"raw\0bytes");
    }

    // One of no known length, sent in chunks: passed on as a stream, in chunks too. The
    // chunks say their own lengths: three bytes of `raw`, then six of ` bytes`.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .post("/tool/app/upload")
        .header("Content-Type", "application/octet-stream")
        .header("Transfer-Encoding", "chunked")
        .body(b"3\r\nraw\r\n6\r\n bytes\r\n0\r\n\r\n".to_vec())
        .send(true)
        .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    let seen = &upstream.take()[0];
    assert_eq!(seen.header("transfer-encoding"), Some("chunked".to_owned()));
    assert!(seen.header("content-length").is_none());
    assert_eq!(seen.text(), "raw bytes");

    // No body at all. A method that has one is told there is nothing of it, as Node's client
    // wrote a length of zero; a `GET` and a `HEAD` say nothing about a body.
    for (method, target) in [
        ("DELETE", "/tool/app/api/thing"),
        ("POST", "/tool/app/api/thing"),
        ("PATCH", "/tool/app/api/thing"),
    ] {
        running(&api, &upstream);
        let reply = RawRequest::new(api.port)
            .method(method, target)
            .send(true)
            .await;
        assert_eq!(reply.status, 200, "{method}");
        let seen = &upstream.take()[0];
        assert_eq!(
            seen.header("content-length"),
            Some("0".to_owned()),
            "{method}"
        );
        assert!(seen.header("transfer-encoding").is_none(), "{method}");
        assert!(seen.body.is_empty(), "{method}");
    }
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .post("/tool/app/api/thing")
        .header("Content-Type", "application/json")
        .header("Content-Length", "0")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    let seen = &upstream.take()[0];
    assert_eq!(seen.header("content-length"), Some("0".to_owned()));
    assert_eq!(
        seen.header("content-type"),
        Some("application/json".to_owned())
    );
    assert!(seen.body.is_empty());

    // A body of the client's that is no HTTP body at all: the project's server never got to
    // answer, and what the client gets is Node's own 400, not the proxy's page.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .post("/tool/app/upload")
        .header("Content-Type", "application/octet-stream")
        .header("Transfer-Encoding", "chunked")
        .body(b"4\r\nraw\r\n0\r\n\r\n".to_vec())
        .send(true)
        .await;
    assert_bare(&reply, 400);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_method_is_forwarded_under_its_own_name() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::start().await;
    for method in ["POST", "PUT", "PATCH"] {
        running(&api, &upstream);
        let reply = RawRequest::new(api.port)
            .method(method, "/tool/app/api/thing")
            .header("Content-Type", "application/json")
            .body(br#"{"a":1}"#.to_vec())
            .send(true)
            .await;
        assert_eq!(reply.status, 200, "{method}");
        let seen = &upstream.take()[0];
        assert_eq!(seen.method.as_str(), method);
        assert_eq!(seen.target, "/api/thing");
        assert_eq!(seen.text(), r#"{"a":1}"#);
    }

    // A `HEAD` is forwarded as one: the project's answer without its body, and with the
    // length the project named.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .head("/tool/app/page")
        .send(false)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 200 OK");
    assert_eq!(reply.header("content-type"), Some("text/plain"));
    assert_eq!(reply.header("content-length"), Some("2"));
    assert!(reply.body.is_empty());
    assert_eq!(upstream.take()[0].method, Method::HEAD);

    // A `DELETE`, as above, with its length of zero.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .method("DELETE", "/tool/app/api/thing")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.text(), "ok");
    assert_eq!(upstream.take()[0].method, Method::DELETE);
    assert_eq!(api.harness.calls.names(), vec!["project.status"; 5]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_server_that_cannot_be_reached_is_a_504() {
    let api = TestApi::start().await;

    // A port nothing listens on: refused at once, which Node reported as ECONNRESET.
    api.harness
        .on("project.status", json!({ "port": closed_port() }));
    let reply = RawRequest::new(api.port)
        .get("/tool/app/page?x=1")
        .send(true)
        .await;
    assert_proxy_error(reply, 504, api.port, "/page?x=1");
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "app" }))],
    );
    api.harness.calls.clear();

    // One that closes the connection without a word.
    let silent = Scripted::start(b"", false).await;
    api.harness
        .on("project.status", json!({ "port": silent.port }));
    let reply = RawRequest::new(api.port).get("/tool/app/").send(true).await;
    assert_proxy_error(reply, 504, api.port, "/");
    drop(silent);
    api.harness.calls.clear();

    // One that says something that is not HTTP.
    let garbage = Scripted::start(b"this is not HTTP\r\n\r\n", false).await;
    api.harness
        .on("project.status", json!({ "port": garbage.port }));
    let reply = RawRequest::new(api.port)
        .get("/tool/app/index.html")
        .send(true)
        .await;
    assert_proxy_error(reply, 502, api.port, "/index.html");
    drop(garbage);
    api.harness.calls.clear();

    // A project id that is no pattern text: the rewrite itself fails, before anyone is asked
    // for anything more.
    api.harness.on("project.status", json!({ "port": 1 }));
    let reply = RawRequest::new(api.port)
        .get("/tool/app(%7B/x")
        .send(true)
        .await;
    let answer = Answer::from(reply);
    // Which text says what went wrong with the pattern is the engine's, not the route's.
    let error = answer.json()["error"].clone();
    assert!(error.is_string());
    assert_json(&answer, 502, &json!({ "error": error }));
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "app({" }))],
    );
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_old_client_and_a_kept_alive_connection_are_answered_all_the_same() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::start().await;

    // An `HTTP/1.0` request gets the project's answer, and the connection is closed after it.
    running(&api, &upstream);
    let reply = RawRequest::new(api.port)
        .http10()
        .get("/tool/app/page")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.header("connection"), Some("close"));
    assert_eq!(reply.text(), "ok");

    // Two requests on one connection the client asks to keep: each is its own exchange with
    // the project, and the connection is kept for the next one.
    //
    // The project's server says nothing about the connection itself here. One built on a
    // real HTTP implementation answers the `Connection: close` it is asked with by saying
    // `close` itself, and that is passed on: the connection ends after the answer, as the
    // header says it will.
    let quiet = Scripted::start(
        b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok",
        true,
    )
    .await;
    running_on(&api, quiet.port);
    running_on(&api, quiet.port);
    let mut feed = Feed::connect(api.port).await;
    let request = RawRequest::new(api.port)
        .get("/tool/app/page")
        .header("Connection", "keep-alive");
    for round in 0..2 {
        let reply = request.send_on(&mut feed, true).await;
        assert_eq!(reply.status, 200, "round {round}");
        assert_eq!(
            reply.header("connection"),
            Some("keep-alive"),
            "round {round}"
        );
        assert_eq!(reply.text(), "ok", "round {round}");
    }
    drop(feed);
    drop(quiet);
    assert_eq!(upstream.take().len(), 1);
    assert_eq!(api.harness.calls.names(), vec!["project.status"; 3]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_preflight_of_a_project_page_is_answered_without_asking_anyone() {
    let api = TestApi::start().await;
    let answer = api
        .send(
            api.client()
                .request(Method::OPTIONS, api.url("/tool/app/page"))
                .header(ORIGIN, FOREIGN_ORIGIN)
                .header("Access-Control-Request-Method", "GET"),
        )
        .await;
    assert_status_text(&answer, 200);
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}
