//! `/api/ai`: five routes, and every one of them is a request to the host.

use axum::http::{header, Method};
use serde_json::{json, Value};

use super::support::*;
use crate::request;

/// A `POST` of a JSON body.
async fn post(api: &TestApi, target: &str, body: &str) -> Answer {
    api.send(
        api.client()
            .post(api.url(target))
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.to_owned()),
    )
    .await
}

/// A request with the headers a page on another machine would send.
async fn from_elsewhere(api: &TestApi, method: Method, target: &str, body: &str) -> Answer {
    api.send(
        api.client()
            .request(method, api.url(target))
            .header(ORIGIN, FOREIGN_ORIGIN)
            .header("x-the-world-lan-token", TOKEN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.to_owned()),
    )
    .await
}

/// Checks that the host was asked exactly this once, and the harness not at all.
fn asked_host(api: &TestApi, kind: &str, payload: Value) {
    assert_calls(&api.host.calls, &[(kind, payload)]);
    assert!(
        api.harness.calls.is_empty(),
        "the harness was asked: {:?}",
        api.harness.calls.all()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_chat_hands_its_messages_to_the_host_and_answers_what_it_says() {
    let api = TestApi::start().await;
    let reply = json!({ "role": "assistant", "content": "Hello" });
    api.host.on(request::AI_CHAT, reply.clone());
    let answer = post(
        &api,
        "/api/ai/chat",
        r#"{"messages":[{"role":"user","content":"Hi"}],"model":"ignored"}"#,
    )
    .await;
    assert_json(&answer, 200, &reply);
    asked_host(
        &api,
        request::AI_CHAT,
        json!({ "messages": [{ "role": "user", "content": "Hi" }] }),
    );
    assert!(api
        .host
        .notices
        .lock()
        .expect("the host's notices")
        .is_empty());

    // No reply at all is an answer too.
    api.host.calls.clear();
    api.host.on(request::AI_CHAT, Value::Null);
    let answer = post(&api, "/api/ai/chat", r#"{"messages":[]}"#).await;
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(answer.text(), "null");
    asked_host(&api, request::AI_CHAT, json!({ "messages": [] }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_chat_needs_an_array_of_messages() {
    let api = TestApi::start().await;
    for body in [
        r#"{"messages":"hi"}"#,
        "{}",
        r#"{"messages":{"role":"user"}}"#,
        "[]",
        r#"{"messages":null}"#,
    ] {
        let answer = post(&api, "/api/ai/chat", body).await;
        assert_error(&answer, 400, "messages array is required");
    }

    // A body no parser read is as good as none, and a text body is a string.
    let client = api.client();
    let answer = api
        .send(
            client
                .post(api.url("/api/ai/chat"))
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(r#"{"messages":[]}"#),
        )
        .await;
    assert_error(&answer, 400, "messages array is required");
    let answer = post_text(&api, "/api/ai/chat", r#"{"messages":[]}"#).await;
    assert_error(&answer, 400, "messages array is required");
    assert!(
        api.host.calls.is_empty(),
        "the host was asked: {:?}",
        api.host.calls.all()
    );

    // An array it is, whatever is in it.
    api.host.on(request::AI_CHAT, Value::Null);
    let answer = post(&api, "/api/ai/chat", r#"{"messages":[1,"a",null]}"#).await;
    assert_eq!(answer.status, 200);
    asked_host(
        &api,
        request::AI_CHAT,
        json!({ "messages": [1, "a", null] }),
    );
}

/// A `POST` of a `text/plain` body.
async fn post_text(api: &TestApi, target: &str, body: &str) -> Answer {
    api.send(
        api.client()
            .post(api.url(target))
            .header(header::CONTENT_TYPE, "text/plain")
            .body(body.to_owned()),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_tool_list_is_wrapped_and_has_to_be_a_list() {
    let api = TestApi::start().await;
    let tools = json!(["tool-a", { "name": "tool-b" }]);
    api.host.on(request::AI_TOOLS, tools.clone());
    let answer = api.get("/api/ai/tools").await;
    assert_json(&answer, 200, &json!({ "tools": tools }));
    asked_host(&api, request::AI_TOOLS, json!({}));

    for not_a_list in [json!({ "tools": [] }), Value::Null, json!("x")] {
        api.host.on(request::AI_TOOLS, not_a_list);
        api.host.calls.clear();
        let answer = api.get("/api/ai/tools").await;
        assert_error(
            &answer,
            502,
            "The host answered lanApi.ai.tools with something the LAN API cannot use.",
        );
    }
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn configure_hands_over_the_three_fields_as_they_came() {
    let api = TestApi::start().await;
    let cases: [(&str, Value); 4] = [
        // Another field of the body is none of the host's business.
        (
            r#"{"apiKey":"k","baseUrl":"http://x","model":"m","other":1}"#,
            json!({ "apiKey": "k", "baseUrl": "http://x", "model": "m" }),
        ),
        // The value is not looked at.
        (
            r#"{"model":5,"apiKey":null}"#,
            json!({ "model": 5, "apiKey": null }),
        ),
        ("{}", json!({})),
        (r#"{"other":1}"#, json!({})),
    ];
    for (body, payload) in cases {
        // Whatever the host answers, the route says it worked.
        api.host.on(request::AI_CONFIGURE, json!({ "whatever": 1 }));
        let answer = post(&api, "/api/ai/configure", body).await;
        assert_json(&answer, 200, &json!({ "success": true }));
        asked_host(&api, request::AI_CONFIGURE, payload);
        api.host.calls.clear();
    }
    api.host.on(request::AI_CONFIGURE, Value::Null);
    let answer = post(&api, "/api/ai/configure", "{}").await;
    assert_json(&answer, 200, &json!({ "success": true }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_settings_are_read_from_the_host() {
    let api = TestApi::start().await;
    let settings = json!({ "apiKey": "sk-1", "baseUrl": "http://x", "model": "m", "extra": [1] });
    api.host.on(request::AI_SETTINGS_GET, settings.clone());
    let answer = api.get("/api/ai/settings").await;
    assert_json(&answer, 200, &settings);
    asked_host(&api, request::AI_SETTINGS_GET, json!({}));

    for not_an_object in [Value::Null, json!([]), json!("fine")] {
        api.host.on(request::AI_SETTINGS_GET, not_an_object);
        api.host.calls.clear();
        let answer = api.get("/api/ai/settings").await;
        assert_error(
            &answer,
            502,
            "The host answered lanApi.ai.settings.get with something the LAN API cannot use.",
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saving_the_settings_hands_over_the_strings_and_nothing_else() {
    let api = TestApi::start().await;
    let cases: [(&str, &str, Value); 3] = [
        // Anything that is not a string is left out, and so is another name.
        (
            "application/json",
            r#"{"apiKey":"k","baseUrl":5,"model":"m","other":true}"#,
            json!({ "apiKey": "k", "model": "m" }),
        ),
        // An empty string is a setting.
        (
            "application/json",
            r#"{"apiKey":""}"#,
            json!({ "apiKey": "" }),
        ),
        // The body may be a form.
        (
            "application/x-www-form-urlencoded",
            "apiKey=form&model=form-model&baseUrl=",
            json!({ "apiKey": "form", "baseUrl": "", "model": "form-model" }),
        ),
    ];
    for (content_type, body, payload) in cases {
        api.host.on(request::AI_SETTINGS_SAVE, Value::Null);
        let answer = api
            .send(
                api.client()
                    .post(api.url("/api/ai/settings"))
                    .header(header::CONTENT_TYPE, content_type)
                    .body(body),
            )
            .await;
        assert_json(&answer, 200, &json!({ "success": true }));
        asked_host(&api, request::AI_SETTINGS_SAVE, payload);
        api.host.calls.clear();
    }

    // No body at all is an empty object.
    api.host.on(
        request::AI_SETTINGS_SAVE,
        json!({ "error": "store is read-only" }),
    );
    let answer = api
        .send(api.client().post(api.url("/api/ai/settings")))
        .await;
    assert_error(&answer, 500, "store is read-only");
    asked_host(&api, request::AI_SETTINGS_SAVE, json!({}));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_hosts_own_failures_are_500s_and_its_absence_a_502() {
    let api = TestApi::start().await;
    // Each route with what it hands the host for the body `{"messages":[]}`: the chat
    // route wants its messages, and the others find nothing of theirs in that body.
    let routes: [(Method, &str, &str, Value); 5] = [
        (
            Method::POST,
            "/api/ai/chat",
            request::AI_CHAT,
            json!({ "messages": [] }),
        ),
        (Method::GET, "/api/ai/tools", request::AI_TOOLS, json!({})),
        (
            Method::POST,
            "/api/ai/configure",
            request::AI_CONFIGURE,
            json!({}),
        ),
        (
            Method::GET,
            "/api/ai/settings",
            request::AI_SETTINGS_GET,
            json!({}),
        ),
        (
            Method::POST,
            "/api/ai/settings",
            request::AI_SETTINGS_SAVE,
            json!({}),
        ),
    ];
    for (method, target, kind, payload) in routes {
        // A failure the host reported, in its own words.
        api.host.on(kind, json!({ "error": "engine offline" }));
        let answer = from_elsewhere(&api, method.clone(), target, r#"{"messages":[]}"#).await;
        assert_error(&answer, 500, "engine offline");

        // No host at all.
        api.host
            .on(kind, format!("no host to answer {kind}").as_str());
        let answer = from_elsewhere(&api, method.clone(), target, r#"{"messages":[]}"#).await;
        assert_error(
            &answer,
            502,
            &format!("The host did not answer {kind} (no host to answer {kind})."),
        );

        // A failure with no reason given.
        api.host.on(kind, "");
        let answer = from_elsewhere(&api, method, target, r#"{"messages":[]}"#).await;
        assert_error(&answer, 502, &format!("The host did not answer {kind}."));

        assert_calls(
            &api.host.calls,
            &[
                (kind, payload.clone()),
                (kind, payload.clone()),
                (kind, payload),
            ],
        );
        api.host.calls.clear();
    }
    assert!(api.harness.calls.is_empty());
}
