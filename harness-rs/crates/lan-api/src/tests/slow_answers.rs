//! What a client gets when the host or the harness takes too long. The TypeScript server's
//! client gave up after fifteen seconds for most things, after five minutes for starting a
//! project and after thirty seconds for the host, and never while a chat was being written
//! or an IM message was handled.
//!
//! Time is paused in these tests and moved on by hand, so minutes pass in no time. The
//! requests are made in process, without a socket: a listener cannot take part while time
//! stands still.

use std::time::Duration;

use axum::http::Method;
use serde_json::{json, Value};

use super::support::*;
use crate::{request, timeout, AGENT_REQUEST_TIMEOUT};

/// How long a chat or an IM message may take: an agent round.
const ROUND: Duration = AGENT_REQUEST_TIMEOUT;

/// A `GET` made in process.
async fn get(api: &TestApi, target: &str) -> Answer {
    api.in_process(Method::GET, target, &[], Vec::new()).await
}

/// A `POST` with a JSON body, made in process.
async fn post_json(api: &TestApi, target: &str, body: &Value) -> Answer {
    let body = serde_json::to_vec(body).expect("the body is JSON");
    api.in_process(
        Method::POST,
        target,
        &[("content-type", "application/json")],
        body,
    )
    .await
}

#[tokio::test]
async fn a_harness_that_takes_longer_than_fifteen_seconds_is_given_up_on() {
    tokio::time::pause();
    let api = TestApi::start().await;
    api.harness
        .on("project.status", json!({ "status": "running" }));
    *api.harness.delay.lock().expect("the harness's delay") = Duration::from_secs(16);

    let answer = get(&api, "/api/projects/app/status").await;
    assert_error(
        &answer,
        500,
        "Rust harness request timed out: project.status",
    );
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "app" }))],
    );

    // A second less, and the answer arrives, however late.
    api.harness.calls.clear();
    *api.harness.delay.lock().expect("the harness's delay") = Duration::from_secs(14);
    let answer = get(&api, "/api/projects/app/status").await;
    assert_json(&answer, 200, &json!({ "status": "running" }));
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "app" }))],
    );
    api.stop().await;
}

#[tokio::test]
async fn starting_a_project_may_take_five_minutes_and_not_longer() {
    tokio::time::pause();
    let api = TestApi::start().await;
    api.harness.on(
        "project.dev.start",
        json!({ "status": "running", "port": 3000 }),
    );
    *api.harness.delay.lock().expect("the harness's delay") = Duration::from_secs(200);

    let answer = post_json(&api, "/api/projects/app/start", &json!({})).await;
    assert_json(
        &answer,
        200,
        &json!({ "status": "running", "port": 3000, "projectId": "app" }),
    );
    assert_calls(
        &api.harness.calls,
        &[(
            "project.dev.start",
            json!({ "project": "app", "install": false }),
        )],
    );

    // One is not asked again with `install`, when the failure was that there was no answer.
    api.harness.calls.clear();
    *api.harness.delay.lock().expect("the harness's delay") = Duration::from_secs(301);
    let answer = post_json(&api, "/api/projects/app/start", &json!({})).await;
    assert_error(
        &answer,
        500,
        "Rust harness request timed out: project.dev.start",
    );
    assert_calls(
        &api.harness.calls,
        &[(
            "project.dev.start",
            json!({ "project": "app", "install": false }),
        )],
    );
    api.stop().await;
}

#[tokio::test]
async fn a_host_that_takes_longer_than_thirty_seconds_is_given_up_on() {
    tokio::time::pause();
    let api = TestApi::start().await;
    *api.host.delay.lock().expect("the host's delay") = Duration::from_secs(31);

    let answer = get(&api, "/api/ai/tools").await;
    assert_error(
        &answer,
        502,
        "The host did not answer lanApi.ai.tools (timed out).",
    );
    assert_calls(&api.host.calls, &[(request::AI_TOOLS, json!({}))]);

    // A second less, and the answer arrives, however late. No answer was scripted for the
    // call above, so that it is this one that takes the one scripted here.
    api.host.calls.clear();
    api.host.on(request::AI_TOOLS, json!([]));
    *api.host.delay.lock().expect("the host's delay") = Duration::from_secs(29);
    let answer = get(&api, "/api/ai/tools").await;
    assert_json(&answer, 200, &json!({ "tools": [] }));
    api.stop().await;
}

#[tokio::test]
async fn a_chat_may_take_an_agent_round_and_not_longer() {
    tokio::time::pause();
    let api = TestApi::start().await;
    let messages = json!([{ "role": "user", "content": "hello" }]);
    api.host.on(
        request::AI_CHAT,
        json!({ "role": "assistant", "content": "hi" }),
    );
    *api.host.delay.lock().expect("the host's delay") = ROUND - Duration::from_secs(60);

    let answer = post_json(&api, "/api/ai/chat", &json!({ "messages": messages })).await;
    assert_json(
        &answer,
        200,
        &json!({ "role": "assistant", "content": "hi" }),
    );
    assert_calls(
        &api.host.calls,
        &[(request::AI_CHAT, json!({ "messages": messages }))],
    );

    api.host.calls.clear();
    *api.host.delay.lock().expect("the host's delay") = ROUND + Duration::from_secs(60);
    let answer = post_json(&api, "/api/ai/chat", &json!({ "messages": messages })).await;
    assert_error(
        &answer,
        502,
        "The host did not answer lanApi.ai.chat (timed out).",
    );
    assert_calls(
        &api.host.calls,
        &[(request::AI_CHAT, json!({ "messages": messages }))],
    );
    api.stop().await;
}

#[tokio::test]
async fn an_im_message_may_take_an_agent_round_too() {
    tokio::time::pause();
    let api = TestApi::start().await;
    api.host.on(
        request::IM_HANDLE,
        json!({ "status": 200, "body": { "ok": true } }),
    );
    *api.host.delay.lock().expect("the host's delay") = ROUND - Duration::from_secs(60);

    let answer = post_json(
        &api,
        "/api/im/webhook/feishu/binding-1",
        &json!({ "text": "hi" }),
    )
    .await;
    assert_json(&answer, 200, &json!({ "ok": true }));
    let asked = api.host.calls.named(request::IM_HANDLE);
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["route"], "webhook");
    assert_eq!(asked[0]["connectorType"], "feishu");
    assert_eq!(asked[0]["bindingId"], "binding-1");

    api.host.calls.clear();
    *api.host.delay.lock().expect("the host's delay") = ROUND + Duration::from_secs(60);
    let answer = post_json(
        &api,
        "/api/im/webhook/feishu/binding-1",
        &json!({ "text": "hi" }),
    )
    .await;
    assert_error(
        &answer,
        502,
        "The host did not answer lanApi.im.handle (timed out).",
    );
    assert_eq!(api.host.calls.names(), vec![request::IM_HANDLE]);
    api.stop().await;
}

#[tokio::test]
async fn asking_whether_a_project_runs_waits_no_longer_than_the_rest() {
    tokio::time::pause();
    let api = TestApi::start().await;
    *api.harness.delay.lock().expect("the harness's delay") = Duration::from_secs(16);

    let answer = get(&api, "/tool/app/").await;
    assert_error(
        &answer,
        502,
        "Rust harness request timed out: project.status",
    );
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "app" }))],
    );
    api.stop().await;
}

#[test]
fn only_a_chat_and_an_im_message_get_the_time_of_an_agent_round() {
    assert_eq!(AGENT_REQUEST_TIMEOUT, Duration::from_secs(21 * 60));
    for kind in [request::AI_CHAT, request::IM_HANDLE] {
        assert_eq!(request::timeout_of(kind), AGENT_REQUEST_TIMEOUT, "{kind}");
    }
    for kind in [
        request::AI_TOOLS,
        request::AI_CONFIGURE,
        request::AI_SETTINGS_GET,
        request::AI_SETTINGS_SAVE,
        request::SYSTEM_STATUS,
    ] {
        assert_eq!(request::timeout_of(kind), timeout::HOST, "{kind}");
    }
    assert_eq!(request::timeout_of("lanApi.something.else"), timeout::HOST);
    assert_eq!(request::timeout_of(""), timeout::HOST);
    assert_eq!(timeout::HOST, Duration::from_secs(30));
    assert_eq!(timeout::HARNESS, Duration::from_secs(15));
    assert_eq!(timeout::PROJECT_START, Duration::from_secs(300));
}
