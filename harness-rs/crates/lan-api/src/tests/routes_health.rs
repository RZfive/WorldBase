//! `/api/health`: the one route that needs nothing but the interface itself.

use axum::http::Method;

use super::support::wire::RawRequest;
use super::support::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn health_says_ok_and_when() {
    let api = TestApi::start().await;
    let answer = api.get("/api/health").await;
    let body = answer.json();

    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_cors(&answer.headers);
    assert_eq!(
        body.as_object().map(|object| object.len()),
        Some(2),
        "{body}"
    );
    assert_eq!(body["status"], "ok");
    // `new Date().toISOString()`.
    let timestamp = body["timestamp"].as_str().expect("a timestamp");
    assert!(
        regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
            .expect("a pattern")
            .is_match(timestamp),
        "{timestamp}"
    );
    let then = chrono::DateTime::parse_from_rfc3339(timestamp).expect("a date");
    let ago = chrono::Utc::now()
        .signed_duration_since(then.with_timezone(&chrono::Utc))
        .abs();
    assert!(
        ago < chrono::TimeDelta::seconds(60),
        "the timestamp is {ago} from now"
    );

    // Nothing behind the interface was asked.
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn health_answers_a_head_and_ignores_case_and_one_trailing_slash() {
    let api = TestApi::start().await;
    for target in ["/api/health", "/API/HEALTH", "/Api/Health/", "/api/health/"] {
        let answer = api.get(target).await;
        assert_eq!(answer.status, 200, "{target}");
        assert_eq!(answer.json()["status"], "ok", "{target}");
    }

    // A `HEAD` is the `GET`'s answer without its body, length included.
    let length = api.get("/api/health").await.text().len().to_string();
    let reply = RawRequest::new(api.port)
        .head("/api/health")
        .send(false)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 200 OK");
    assert_eq!(
        reply.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(reply.header("content-length"), Some(length.as_str()));
    assert!(reply.body.is_empty());
    for (name, value) in CORS {
        assert_eq!(reply.header(name), Some(value), "the `{name}` header");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn health_is_only_a_get() {
    let api = TestApi::start().await;
    for method in [Method::DELETE, Method::POST, Method::PUT, Method::PATCH] {
        let target = "/api/health";
        let answer = api
            .send(api.client().request(method.clone(), api.url(target)))
            .await;
        assert_not_found(&answer, &format!("{} {target}", method));
    }
    // Two trailing slashes are not one.
    let answer = api.get("/api/health//").await;
    assert_not_found(&answer, "GET /api/health//");
    assert!(api.harness.calls.is_empty());
}
