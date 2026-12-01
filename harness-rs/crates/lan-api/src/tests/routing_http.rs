//! How paths are matched, over HTTP: the 404 page at the end of the line, case and trailing
//! slashes, what a `HEAD` gets, and a path parameter that does not decode.

use axum::http::Method;
use serde_json::{json, Value};

use super::support::wire::RawRequest;
use super::support::*;
use crate::request;

/// Sends a request exactly as written, on a connection of its own, and reads the answer.
async fn raw(api: &TestApi, method: &'static str, target: &str) -> Answer {
    RawRequest::new(api.port)
        .method(method, target)
        .send(method != "HEAD")
        .await
        .into()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_no_route_claims_gets_the_404_page() {
    let api = TestApi::start().await;
    let pages: [(&str, &str); 18] = [
        ("/nope", "Cannot GET /nope"),
        (
            "/nope/%3Cb%3E&%22x%22",
            "Cannot GET /nope/%3Cb%3E&amp;%22x%22",
        ),
        // What is a valid escape stays; characters a URL keeps out are written as escapes.
        (
            "/caf%C3%A9?q=%E4%B8%AD",
            "Cannot GET /caf%C3%A9?q=%E4%B8%AD",
        ),
        ("/bad%zz", "Cannot GET /bad%25zz"),
        ("/a%20b?c=d%20e", "Cannot GET /a%20b?c=d%20e"),
        ("/", "Cannot GET /"),
        ("//double/slash", "Cannot GET //double/slash"),
        // The project proxy needs a project id.
        ("/tool", "Cannot GET /tool"),
        ("/tool/", "Cannot GET /tool/"),
        ("/tool//x", "Cannot GET /tool//x"),
        ("/tools/x", "Cannot GET /tools/x"),
        ("/api/tool/x", "Cannot GET /api/tool/x"),
        // The resource proxy's path form needs a protocol and a host.
        (
            "/api/resource-proxy/http",
            "Cannot GET /api/resource-proxy/http",
        ),
        (
            "/api/resource-proxy/http/",
            "Cannot GET /api/resource-proxy/http/",
        ),
        (
            "/api/resource-proxy/http//x",
            "Cannot GET /api/resource-proxy/http//x",
        ),
        ("/api/healthz", "Cannot GET /api/healthz"),
        ("/api/health//", "Cannot GET /api/health//"),
        ("/api/projectsx", "Cannot GET /api/projectsx"),
    ];
    for (target, text) in pages {
        let answer = raw(&api, "GET", target).await;
        assert_page(&answer, 404, text, true);
    }
    for (method, target) in [
        ("POST", "/api/projects"),
        ("POST", "/api/resource-proxy"),
        ("DELETE", "/api/im/health"),
    ] {
        let answer = raw(&api, method, target).await;
        assert_page(&answer, 404, &format!("Cannot {method} {target}"), true);
    }
    // Nobody was asked: nothing matched.
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_route_answers_only_its_own_methods() {
    let api = TestApi::start().await;
    let cases: [(Method, &str); 7] = [
        (Method::POST, "/api/projects"),
        (Method::PUT, "/api/projects/app/status"),
        (Method::PATCH, "/api/projects/app/start"),
        (Method::DELETE, "/api/ai/chat"),
        (Method::GET, "/api/ai/chat"),
        (Method::GET, "/api/projects/app/start"),
        (Method::POST, "/api/system/status"),
    ];
    for (method, target) in &cases {
        let answer = api
            .send(api.client().request(method.clone(), api.url(target)))
            .await;
        assert_not_found(&answer, &format!("{} {target}", method));
    }
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fixed_segments_ignore_case_and_one_trailing_slash_is_optional() {
    let api = TestApi::start().await;
    let running = json!({ "status": "running" });
    for (target, project_id) in [
        ("/api/projects/app/status", "app"),
        ("/API/PROJECTS/app/status", "app"),
        // The project id is not a fixed segment: its case is the client's.
        ("/Api/Projects/APP/Status/", "APP"),
        ("/api/projects/app/STATUS", "app"),
    ] {
        api.harness.on("project.status", running.clone());
        let answer = api.get(target).await;
        assert_json(&answer, 200, &running);
        assert_eq!(
            api.harness.calls.named("project.status").last(),
            Some(&json!({ "projectId": project_id })),
            "{target}"
        );
    }

    // Two trailing slashes are not one optional slash, and an empty segment is none.
    for target in ["/api/projects/app/status//", "/api/projects/app//status"] {
        let answer = api.get(target).await;
        assert_not_found(&answer, &format!("GET {target}"));
    }

    // The mounted prefixes end in an optional slash that took the first of two.
    api.harness.on("project.status", running.clone());
    let answer = api.get("/api/projects//app/status").await;
    assert_json(&answer, 200, &running);
    api.host.on(
        request::IM_HANDLE,
        json!({ "status": 200, "body": { "ok": true } }),
    );
    let answer = api.get("/api/im//health").await;
    assert_json(&answer, 200, &json!({ "ok": true }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_head_is_answered_by_the_get_route_of_the_same_path() {
    let api = TestApi::start().await;
    api.harness
        .on("project.status", json!({ "status": "running" }));

    // The `GET`'s answer without its body, and with its length.
    let reply = RawRequest::new(api.port)
        .head("/api/projects/app/status")
        .send(false)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 200 OK");
    assert_eq!(
        reply.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(reply.header("content-length"), Some("20"));
    assert!(reply.body.is_empty());
    assert_cors(&Answer::from(reply).headers);
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "app" }))],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_path_parameter_that_does_not_decode_is_a_400_page() {
    let api = TestApi::start().await;
    // The page names the parameter as it came, whole.
    for (target, raw_value) in [
        ("/api/projects/%E0%A4%A/status", "%E0%A4%A"),
        (
            "/api/resource-proxy/http/example%E0%A4%A/x",
            "example%E0%A4%A",
        ),
        ("/tool/%E0%A4%A/x", "%E0%A4%A"),
    ] {
        let answer = raw(&api, "GET", target).await;
        assert_page(
            &answer,
            400,
            &format!("URIError: Failed to decode param &#39;{raw_value}&#39;"),
            true,
        );
    }
    assert!(api.harness.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_shape_is_matched_before_anything_is_decoded() {
    let api = TestApi::start().await;
    let read = json!({ "content": "x" });
    let cases: [(&str, &str, Value); 7] = [
        // `%2F` is one character of the project id, where a slash would have been another segment.
        (
            "/api/projects/a%2Fb/status",
            "project.status",
            json!({ "projectId": "a/b" }),
        ),
        (
            "/api/projects/x%20y/status",
            "project.status",
            json!({ "projectId": "x y" }),
        ),
        // A plus is a plus in a path.
        (
            "/api/projects/a+b/status",
            "project.status",
            json!({ "projectId": "a+b" }),
        ),
        (
            "/api/projects/a/files/src/a.ts",
            "project.file.read",
            json!({ "projectId": "a", "filePath": "src/a.ts" }),
        ),
        (
            "/api/projects/a/files/src%2Fa.ts",
            "project.file.read",
            json!({ "projectId": "a", "filePath": "src/a.ts" }),
        ),
        // A wildcard keeps a trailing slash, and a slash of its own when more follows it.
        (
            "/api/projects/a/files/src/",
            "project.file.read",
            json!({ "projectId": "a", "filePath": "src/" }),
        ),
        (
            "/api/projects/a/files//a",
            "project.file.read",
            json!({ "projectId": "a", "filePath": "/a" }),
        ),
    ];
    for (target, method, params) in &cases {
        if *method == "project.status" {
            api.harness.on(method, json!({ "status": "running" }));
        } else {
            api.harness.on(method, read.clone());
        }
        let answer = api.get(target).await;
        assert_eq!(answer.status, 200, "{target}: {}", answer.text());
        assert_eq!(
            api.harness.calls.named(method).last(),
            Some(params),
            "{target}"
        );
    }

    // A word that is a route of its own further down is a project id up here.
    api.harness.on(
        "project.get",
        json!({ "id": "status", "name": "A project called status" }),
    );
    api.harness
        .on("project.status", json!({ "status": "stopped" }));
    let answer = api.get("/api/projects/status").await;
    assert_json(
        &answer,
        200,
        &json!({ "id": "status", "name": "A project called status", "runtime": { "status": "stopped" } }),
    );
}
