//! `/api/system`: one route, whose whole content is the host's to say.

use axum::http::Method;
use serde_json::{json, Value};

use super::support::wire::RawRequest;
use super::support::*;
use crate::request;

const UNUSABLE: &str =
    "The host answered lanApi.system.status with something the LAN API cannot use.";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_status_is_the_hosts_answer() {
    let api = TestApi::start().await;
    let snapshot = json!({ "app": "WorldBase", "version": "1.7.6", "harness": { "running": true }, "uptimeSeconds": 1200 });
    api.host.on(request::SYSTEM_STATUS, snapshot.clone());
    let answer = api.get("/api/system/status").await;
    assert_json(&answer, 200, &snapshot);
    assert_calls(&api.host.calls, &[(request::SYSTEM_STATUS, json!({}))]);
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_status_that_is_not_an_object_or_an_absent_host_is_a_502() {
    let api = TestApi::start().await;
    for not_an_object in [Value::Null, json!([]), json!("fine")] {
        api.host.on(request::SYSTEM_STATUS, not_an_object);
        let answer = api.get("/api/system/status").await;
        assert_error(&answer, 502, UNUSABLE);
    }

    // No answer came, and the reason is passed on; an empty reason leaves it out.
    api.host
        .on(request::SYSTEM_STATUS, "the status service is down");
    let answer = api.get("/api/system/status").await;
    assert_error(
        &answer,
        502,
        "The host did not answer lanApi.system.status (the status service is down).",
    );
    api.host.on(request::SYSTEM_STATUS, "");
    let answer = api.get("/api/system/status").await;
    assert_error(
        &answer,
        502,
        "The host did not answer lanApi.system.status.",
    );

    assert_eq!(
        api.host.calls.names(),
        vec![request::SYSTEM_STATUS; 5],
        "every request is one request to the host"
    );
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failure_the_host_reported_is_a_500_in_its_own_words() {
    let api = TestApi::start().await;
    api.host.on(
        request::SYSTEM_STATUS,
        json!({ "error": "status is unavailable" }),
    );
    let answer = api.get("/api/system/status").await;
    assert_error(&answer, 500, "status is unavailable");

    // A reported failure is still that when the answer has more than the error in it.
    api.host.on(
        request::SYSTEM_STATUS,
        json!({ "error": "half broken", "app": "WorldBase" }),
    );
    let answer = api.get("/api/system/status").await;
    assert_error(&answer, 500, "half broken");
    assert_eq!(api.host.calls.names(), vec![request::SYSTEM_STATUS; 2]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_status_is_only_a_get_of_that_one_path() {
    let api = TestApi::start().await;
    for (method, target) in [
        (Method::POST, "/api/system/status"),
        (Method::PUT, "/api/system/status"),
        (Method::DELETE, "/api/system/status"),
        (Method::GET, "/api/system"),
        (Method::GET, "/api/system/"),
        (Method::GET, "/api/system/other"),
        (Method::GET, "/api/system/status/extra"),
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

    // A `HEAD` is the `GET`'s answer without its body.
    let snapshot = json!({ "app": "WorldBase" });
    let length = serde_json::to_vec(&snapshot)
        .expect("JSON")
        .len()
        .to_string();
    api.host.on(request::SYSTEM_STATUS, snapshot);
    let reply = RawRequest::new(api.port)
        .head("/api/system/status")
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
        assert_eq!(
            reply.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
    assert_calls(&api.host.calls, &[(request::SYSTEM_STATUS, json!({}))]);
}
