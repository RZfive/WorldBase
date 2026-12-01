//! No answer of the resource proxy can be shown as a page. A remote page that named its
//! own server through the proxy would otherwise have its content running as a document on
//! this interface's origin, where the loopback address is asked for no token; the project
//! proxy, which serves pages on purpose, is left as it is.

use axum::http::HeaderMap;
use serde_json::json;

use super::support::wire::{closed_port, RawReply, RawRequest, Reply};
use super::support::*;

/// The two headers, and what each says.
const NOT_A_PAGE: [(&str, &str); 2] = [
    ("x-frame-options", "DENY"),
    ("content-security-policy", "sandbox"),
];

/// What a target sends: a name for the failure message, the headers, and the body.
type Sent<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a [u8]);

/// Checks that both headers are there, each once and with nothing added to its value.
fn assert_not_a_page(headers: &HeaderMap, context: &str) {
    for (name, value) in NOT_A_PAGE {
        let values: Vec<_> = headers
            .get_all(name)
            .iter()
            .map(|value| value.to_str().unwrap_or(""))
            .collect();
        assert_eq!(values, vec![value], "{context}: the `{name}` header");
    }
}

/// The same for an answer read off the socket.
fn assert_reply_not_a_page(reply: &RawReply, context: &str) {
    for (name, value) in NOT_A_PAGE {
        assert_eq!(
            reply.header_values(name),
            vec![value],
            "{context}: the `{name}` header"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_answer_of_the_resource_proxy_says_that_it_is_no_page() {
    let api = TestApi::start().await;

    // What a target may send: a page, data, nothing that says what it is, and bytes a
    // browser would read as a page were they its own idea that counted. Each with the
    // target's own idea of both headers, which is not the one that goes on.
    let kinds: [Sent<'_>; 4] = [
        (
            "HTML",
            &[("content-type", "text/html; charset=utf-8")],
            b"<script>alert(1)</script>",
        ),
        (
            "JSON",
            &[("content-type", "application/json")],
            br#"{"a":1}"#,
        ),
        ("no content type", &[], b"<script>alert(1)</script>"),
        // A type Chromium sniffs a page out of.
        (
            "plain text",
            &[("content-type", "text/plain")],
            b"<script>fetch('/api/ai/settings')</script>",
        ),
    ];
    for (kind, headers, body) in kinds {
        let mut reply = Reply::new(200)
            .header("etag", "\"v1\"")
            .header("x-frame-options", "SAMEORIGIN")
            .header("content-security-policy", "default-src 'self'");
        for (name, value) in headers {
            reply = reply.header(*name, *value);
        }
        let upstream = upstream_of(reply.body(body.to_vec())).await;
        for (form, target) in [
            ("the query form", query_target(&upstream, "/a")),
            ("the path form", path_target(&upstream, "/a")),
        ] {
            // `GET`, `HEAD`, and the `304` the proxy answers when the page still has it.
            let context = format!("{kind}, {form}");
            let answer = api.get(&target).await;
            assert_eq!(answer.status, 200, "{context}: {}", answer.text());
            assert_not_a_page(&answer.headers, &context);
            let reply = RawRequest::new(api.port).head(&target).send(false).await;
            assert_eq!(reply.status, 200, "{context}: {}", reply.line);
            assert_reply_not_a_page(&reply, &format!("{context}, HEAD"));
            let answer = api
                .send(
                    api.client()
                        .get(api.url(&target))
                        .header("if-none-match", "\"v1\""),
                )
                .await;
            assert_eq!(answer.status, 304, "{context}: {}", answer.text());
            assert!(answer.body.is_empty(), "{context}");
            assert_not_a_page(&answer.headers, &format!("{context}, 304"));
            let reply = RawRequest::new(api.port)
                .head(&target)
                .header("If-None-Match", "\"v1\"")
                .send(false)
                .await;
            assert_eq!(reply.status, 304, "{context}: {}", reply.line);
            assert_reply_not_a_page(&reply, &format!("{context}, HEAD, 304"));
        }
    }

    // Answers of the target that carry no body say it as well.
    for (status, tag) in [(304u16, "a 304 of the target's own"), (204, "a 204")] {
        let upstream = upstream_of(Reply::new(status).header("etag", "\"v1\"")).await;
        let answer = api.get(&query_target(&upstream, "/a")).await;
        assert_eq!(answer.status, status, "{tag}: {}", answer.text());
        assert_not_a_page(&answer.headers, tag);
        assert!(answer.body.is_empty(), "{tag}");
    }

    // So do the refusals of the proxy itself: a request that names no target, one that
    // names one the rule keeps out, and a target that cannot be reached.
    let refusals: [(u16, String, &str); 3] = [
        (400, "/api/resource-proxy".to_owned(), "no target named"),
        (
            400,
            "/api/resource-proxy?url=http://localhost/x".to_owned(),
            "a target off limits",
        ),
        (
            502,
            format!(
                "/api/resource-proxy?url=http://127.0.0.1:{}/x",
                closed_port()
            ),
            "a target that cannot be reached",
        ),
    ];
    for (status, target, tag) in &refusals {
        let answer = api.get(target).await;
        assert_eq!(answer.status, *status, "{tag}: {}", answer.text());
        assert_not_a_page(&answer.headers, tag);
        let reply = RawRequest::new(api.port).head(target).send(false).await;
        assert_eq!(reply.status, *status, "{tag}: {}", reply.line);
        assert_reply_not_a_page(&reply, &format!("{tag}, HEAD"));
    }

    // The pages of a project are pages: the project proxy's answers are not touched.
    let project = upstream_of(
        Reply::new(200)
            .header("content-type", "text/html")
            .body("<html><script>alert(1)</script></html>"),
    )
    .await;
    api.harness.on(
        "project.status",
        json!({ "status": "running", "port": project.port }),
    );
    let answer = api.get("/tool/app/index.html").await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert!(answer.header("x-frame-options").is_none());
    assert!(answer.header("content-security-policy").is_none());
    project.close().await;
    api.stop().await;
}
