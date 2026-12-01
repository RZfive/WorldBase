//! CORS: the three headers on every answer, and the `OPTIONS` that ends at them.

use axum::http::{header, Method};
use serde_json::json;

use super::support::wire::RawRequest;
use super::support::*;
use crate::request;

/// Sends an `OPTIONS` for `target`, the way a browser's preflight does.
async fn preflight(api: &TestApi, target: &str) -> Answer {
    api.send(
        api.client()
            .request(Method::OPTIONS, api.url(target))
            .header(ORIGIN, FOREIGN_ORIGIN)
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "content-type, x-the-world-lan-token",
            ),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_preflight_is_answered_200_with_the_three_headers_whatever_the_path() {
    let api = TestApi::start().await;
    for target in [
        "/api/projects",
        "/api/projects/app/start",
        "/api/ai/chat",
        "/api/system/status",
        "/api/resource-proxy",
        "/api/resource-proxy/http/example.com/x",
        "/api/im/webhook/wecom/binding-1",
        "/tool/app/page",
        "/nope",
    ] {
        let answer = preflight(&api, target).await;
        assert_status_text(&answer, 200);
        assert_eq!(answer.text(), "OK", "OPTIONS {target}");
    }
    // In particular `/tool/app/page` asked for nothing: no preflight reaches a route.
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_headers_are_on_every_kind_of_answer_but_the_body_parsers_pages() {
    let api = TestApi::start().await;
    let client = api.client();

    // A JSON answer of the interface's own.
    let answer = api.get("/api/health").await;
    assert_cors(&answer.headers);

    // The 403.
    let answer = api
        .send(
            client
                .get(api.url("/api/projects"))
                .header(ORIGIN, FOREIGN_ORIGIN),
        )
        .await;
    assert_error(&answer, 403, DENIED);
    assert_cors(&answer.headers);

    // The 404 page.
    let answer = api.get("/nope").await;
    assert_not_found(&answer, "GET /nope");
    assert_cors(&answer.headers);

    // The resource proxy's refusals, in both dialects.
    let answer = api.get("/api/resource-proxy").await;
    assert_error(&answer, 400, "Missing url query parameter");
    assert_cors(&answer.headers);
    let answer = api.get("/api/resource-proxy/http/localhost/x").await;
    assert_status_text(&answer, 400);
    assert_cors(&answer.headers);

    // An answer passed on by `/tool`.
    api.harness
        .on("project.status", json!({ "status": "stopped" }));
    let answer = api.get("/tool/app").await;
    assert_error(&answer, 404, "Project app is not running");
    assert_cors(&answer.headers);

    // The host's answer to an IM request.
    api.host
        .on(request::IM_HANDLE, json!({ "status": 200, "body": "ok" }));
    let answer = api.get("/api/im/health").await;
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_cors(&answer.headers);

    // A preflight.
    let answer = preflight(&api, "/api/projects").await;
    assert_status_text(&answer, 200);

    // As they are written on the wire: the names and the values, once each.
    let reply = RawRequest::new(api.port)
        .get("/api/health")
        .send(true)
        .await;
    for (name, value) in CORS {
        assert_eq!(
            reply.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }

    // The body parsers' pages are the one answer without them.
    let answer = api
        .send(
            client
                .post(api.url("/nope"))
                .header(header::CONTENT_TYPE, "application/json")
                .body("{"),
        )
        .await;
    assert_eq!(answer.status, 400);
    assert_no_cors(&answer.headers);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_preflight_whose_body_the_parsers_refuse_never_reaches_the_cors_step() {
    let api = TestApi::start().await;
    let answer = api
        .send(
            api.client()
                .request(Method::OPTIONS, api.url("/api/projects"))
                .header(header::CONTENT_TYPE, "application/json")
                .body("{"),
        )
        .await;
    assert_eq!(answer.status, 400);
    assert_no_cors(&answer.headers);
    assert_eq!(
        answer.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert!(answer.text().starts_with("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>SyntaxError: "), "{}", answer.text());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn options_for_the_whole_server_is_a_preflight_too() {
    let api = TestApi::start().await;
    // `OPTIONS *` names no path: the CORS step is as far as it goes.
    let reply = RawRequest::new(api.port)
        .method("OPTIONS", "*")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(
        reply.header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(reply.text(), "OK");
    for (name, value) in CORS {
        assert_eq!(
            reply.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
}
