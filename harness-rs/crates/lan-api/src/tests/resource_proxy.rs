//! The resource proxy: it fetches a resource for a page that cannot fetch it itself, and
//! decides what of the two sides' headers reaches the other.

use std::sync::Arc;
use std::time::Duration;

use axum::http::{header, Method};
use serde_json::json;
use tokio::sync::Notify;

use super::support::wire::{closed_port, RawRequest, Reply, Scripted, Seen, Upstream, Wait};
use super::support::*;
use crate::proxy::target::{self, BlockPolicy};

const RESOURCE_METHODS: &str = "GET, HEAD, OPTIONS";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resource_is_fetched_and_sent_back_with_the_headers_a_page_can_use() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/css; charset=utf-8")
            .header("cache-control", "public, max-age=3600")
            .header("etag", "\"v1\"")
            .header("last-modified", "Tue, 15 Nov 1994 12:45:26 GMT")
            .header("expires", "Thu, 01 Dec 1994 16:00:00 GMT")
            .header("accept-ranges", "bytes")
            .header("x-upstream-only", "secret")
            .header("set-cookie", "session=1")
            .header("content-security-policy", "default-src 'self'")
            .body("body { color: red }"),
    )
    .await;
    let api = TestApi::start().await;

    // From a page on another machine and without a token: this route has no auth.
    let answer = api
        .send(
            api.client()
                .get(api.url(&query_target(&upstream, "/a.css?v=1")))
                .header(ORIGIN, FOREIGN_ORIGIN),
        )
        .await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "body { color: red }");

    // The four the TypeScript server set: its own allow-methods, not the global one.
    for (name, value) in [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", RESOURCE_METHODS),
        (
            "access-control-allow-headers",
            "Content-Type, Authorization, x-the-world-lan-token",
        ),
        ("cross-origin-resource-policy", "cross-origin"),
        ("vary", "Origin"),
    ] {
        assert_eq!(
            answer.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
    // The seven it passed on, and the length.
    for (name, value) in [
        ("content-type", "text/css; charset=utf-8"),
        ("cache-control", "public, max-age=3600"),
        ("etag", "\"v1\""),
        ("last-modified", "Tue, 15 Nov 1994 12:45:26 GMT"),
        ("expires", "Thu, 01 Dec 1994 16:00:00 GMT"),
        ("accept-ranges", "bytes"),
        ("content-length", "19"),
    ] {
        assert_eq!(
            answer.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
    // Nothing else of the upstream's: no cookie, no policy of its own. The date is the
    // server's own stamp on every answer, as Node's was; the two that keep the answer from
    // being shown as a page are the proxy's own.
    assert_eq!(
        names(&answer.headers),
        [
            "accept-ranges",
            "access-control-allow-headers",
            "access-control-allow-methods",
            "access-control-allow-origin",
            "cache-control",
            "content-length",
            "content-security-policy",
            "content-type",
            "cross-origin-resource-policy",
            "date",
            "etag",
            "expires",
            "last-modified",
            "vary",
            "x-frame-options",
        ]
    );

    let seen = upstream.take();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, Method::GET);
    assert_eq!(seen[0].target, "/a.css?v=1");
    assert!(seen[0].body.is_empty());
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_headers_a_page_may_ask_with_go_upstream() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::start().await;
    let answer = api
        .send(
            api.client()
                .get(api.url(&query_target(&upstream, "/a")))
                .header("accept", "text/css")
                .header("accept-language", "zh-CN, en;q=0.9")
                .header("range", "bytes=0-3")
                .header("user-agent", "phone/1.0")
                .header(header::COOKIE, "session=secret")
                .header(header::AUTHORIZATION, "Bearer secret")
                .header(header::REFERER, "http://192.168.1.20:3000/page")
                .header(ORIGIN, FOREIGN_ORIGIN)
                .header("x-custom", "1"),
        )
        .await;
    assert_eq!(answer.status, 200, "{}", answer.text());

    // The four that name the resource the page wants. Nothing else about the page goes
    // with them: no cookie, no credentials, no address of the page.
    let request = &upstream.take()[0];
    for (name, value) in [
        ("accept", "text/css"),
        ("accept-language", "zh-CN, en;q=0.9"),
        ("range", "bytes=0-3"),
        ("user-agent", "phone/1.0"),
        // Nothing compressed is asked for: `gzip` and `deflate` would be undone here before
        // the answer goes on, and any other encoding would have to go on as it is.
        ("accept-encoding", "identity"),
    ] {
        assert_eq!(
            request.header(name).as_deref(),
            Some(value),
            "the `{name}` header"
        );
    }
    assert_eq!(
        sent_names(request),
        [
            "accept",
            "accept-encoding",
            "accept-language",
            "host",
            "range",
            "user-agent"
        ]
    );

    // Without them, what Node's own `fetch` put in their place goes up instead.
    let answer = api.get(&query_target(&upstream, "/a")).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    let request = &upstream.take()[0];
    for (name, value) in [
        ("accept", "*/*"),
        ("accept-language", "*"),
        ("user-agent", "node"),
    ] {
        assert_eq!(
            request.header(name).as_deref(),
            Some(value),
            "the `{name}` header"
        );
    }
    assert!(request.header("range").is_none());
    assert_eq!(
        sent_names(request),
        [
            "accept",
            "accept-encoding",
            "accept-language",
            "host",
            "user-agent"
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_head_gets_the_headers_and_the_length_of_the_gets_answer() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/css")
            .body("body { color: red }"),
    )
    .await;
    let api = TestApi::start().await;
    for target in [
        query_target(&upstream, "/a.css"),
        path_target(&upstream, "/a.css"),
    ] {
        let reply = RawRequest::new(api.port).head(&target).send(false).await;
        assert_eq!(reply.line, "HTTP/1.1 200 OK", "HEAD {target}");
        assert_eq!(
            reply.header("content-type"),
            Some("text/css"),
            "HEAD {target}"
        );
        assert_eq!(reply.header("content-length"), Some("19"), "HEAD {target}");
        assert!(reply.body.is_empty(), "HEAD {target}");
        for (name, value) in [
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", RESOURCE_METHODS),
            (
                "access-control-allow-headers",
                "Content-Type, Authorization, x-the-world-lan-token",
            ),
        ] {
            assert_eq!(
                reply.header_values(name),
                vec![value],
                "HEAD {target}: the `{name}` header"
            );
        }
    }

    // The upstream was asked with a `GET` each time: the `GET` handler answered.
    let seen = upstream.take();
    assert_eq!(seen.len(), 2);
    assert_eq!(
        seen.iter()
            .map(|request| request.method.clone())
            .collect::<Vec<_>>(),
        [Method::GET, Method::GET]
    );

    // The refusals of the query form stay JSON for a `HEAD`: it is the same handler.
    let reply = RawRequest::new(api.port)
        .head("/api/resource-proxy?url=http://localhost/x")
        .send(false)
        .await;
    assert_eq!(reply.status, 400);
    assert_eq!(
        reply.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert!(reply.body.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_the_page_still_has_is_a_304() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/css")
            .header("cache-control", "max-age=60")
            .header("etag", "\"v1\"")
            .header("last-modified", "Tue, 15 Nov 1994 12:45:26 GMT")
            .body("body of the answer"),
    )
    .await;
    let api = TestApi::start().await;
    let url = api.url(&query_target(&upstream, "/a.css"));
    let client = api.client();
    let stale = |headers: &[(&str, &str)]| {
        let mut request = client.get(url.clone());
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let client = client.clone();
        let request = request.build().expect("a request that can be built");
        async move {
            answer(
                client
                    .execute(request)
                    .await
                    .expect("the interface answered"),
            )
            .await
        }
    };

    // The answer's tag, weak or strong, alone or in a list; or any tag at all.
    for tag in [
        "\"v1\"",
        "W/\"v1\"",
        "\"x\", \"v1\"",
        "W/\"v1\", \"x\"",
        "*",
    ] {
        let answer = stale(&[("if-none-match", tag)]).await;
        assert_eq!(answer.status, 304, "for `{tag}`");
        // The validators travel with the 304, and nothing that speaks of a body does.
        assert_eq!(answer.header("etag"), Some("\"v1\""), "for `{tag}`");
        assert_eq!(
            answer.header("cache-control"),
            Some("max-age=60"),
            "for `{tag}`"
        );
        assert!(answer.header("content-type").is_none(), "for `{tag}`");
        assert!(answer.header("content-length").is_none(), "for `{tag}`");
        assert!(answer.body.is_empty(), "for `{tag}`");
        for (name, value) in [
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", RESOURCE_METHODS),
            ("cross-origin-resource-policy", "cross-origin"),
            ("vary", "Origin"),
        ] {
            assert_eq!(
                answer.header_values(name),
                vec![value],
                "for `{tag}`: the `{name}` header"
            );
        }
    }

    // By the date alone, when the answer has not changed since.
    let modified = "Tue, 15 Nov 1994 12:45:26 GMT";
    for since in [modified, "Wed, 15 Nov 1995 12:45:26 GMT"] {
        let answer = stale(&[("if-modified-since", since)]).await;
        assert_eq!(answer.status, 304, "for `{since}`");
    }

    // Everything else is asked for again.
    let fresh: [&[(&str, &str)]; 8] = [
        // Another tag.
        &[("if-none-match", "\"v2\"")],
        // The page says not to use its copy.
        &[("cache-control", "no-cache")],
        &[("cache-control", "max-age=0, no-cache")],
        &[("cache-control", "no-cache"), ("if-none-match", "\"v1\"")],
        // Changed since the date the page has.
        &[("if-modified-since", "Tue, 15 Nov 1994 12:45:25 GMT")],
        // A date that is no date.
        &[("if-modified-since", "yesterday")],
        // The tag is right and the date is not, and the other way round.
        &[
            ("if-none-match", "\"v1\""),
            ("if-modified-since", "Tue, 15 Nov 1994 12:45:25 GMT"),
        ],
        &[
            ("if-none-match", "\"v2\""),
            ("if-modified-since", "Wed, 15 Nov 1995 12:45:26 GMT"),
        ],
    ];
    for headers in fresh {
        let answer = stale(headers).await;
        assert_eq!(answer.status, 200, "for {headers:?}");
        assert_eq!(answer.text(), "body of the answer", "for {headers:?}");
    }

    // A validator the page names that the answer does not have is no match.
    let undated = upstream_of(Reply::new(200).header("content-type", "text/css").body("x")).await;
    let answer = api
        .send(
            api.client()
                .get(api.url(&query_target(&undated, "/a")))
                .header("if-modified-since", "Tue, 15 Nov 1994 12:45:26 GMT"),
        )
        .await;
    assert_eq!(answer.status, 200);
    let answer = api
        .send(
            api.client()
                .get(api.url(&query_target(&undated, "/a")))
                .header("if-none-match", "\"v1\""),
        )
        .await;
    assert_eq!(answer.status, 200);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_upstream_that_answers_304_is_passed_on() {
    let upstream = upstream_of(
        Reply::new(304)
            .header("etag", "\"v1\"")
            .header("cache-control", "max-age=60"),
    )
    .await;
    let api = TestApi::start().await;
    let answer = api.get(&query_target(&upstream, "/a.css")).await;
    assert_eq!(answer.status, 304);
    assert_eq!(answer.header("etag"), Some("\"v1\""));
    assert_eq!(answer.header("cache-control"), Some("max-age=60"));
    assert!(answer.header("content-type").is_none());
    assert!(answer.header("content-length").is_none());
    assert!(answer.body.is_empty());
    assert_eq!(
        answer.header_values("access-control-allow-origin"),
        vec!["*"]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_upstreams_status_and_range_headers_are_passed_on() {
    let upstream = Upstream::start(|request: &Seen| match request.target.as_str() {
        "/partial" => Reply::new(206)
            .header("content-type", "video/mp4")
            .header("accept-ranges", "bytes")
            .header("content-range", "bytes 0-3/10")
            .header("x-trace", "1")
            .body("abcd"),
        "/none" => Reply::new(204).header("content-type", "text/plain"),
        "/moved" => Reply::new(302)
            .header("location", "/elsewhere")
            .header("content-type", "text/html")
            .body("moved"),
        // A redirect with nowhere to go.
        "/stuck" => Reply::new(302)
            .header("content-type", "text/html")
            .header("set-cookie", "a=1")
            .body("stuck"),
        "/missing" => Reply::new(404)
            .header("content-type", "application/json")
            .header("x-trace", "1")
            .body("{\"error\":\"no such resource\"}"),
        "/broken" => Reply::new(500).body("boom"),
        _ => Reply::new(200).body("ok"),
    })
    .await;
    let api = TestApi::start().await;

    // A range the page asked for.
    let answer = api.get(&query_target(&upstream, "/partial")).await;
    assert_eq!(answer.status, 206);
    assert_eq!(answer.text(), "abcd");
    for (name, value) in [
        ("content-type", "video/mp4"),
        ("accept-ranges", "bytes"),
        ("content-range", "bytes 0-3/10"),
        ("content-length", "4"),
    ] {
        assert_eq!(
            answer.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
    assert!(answer.header("x-trace").is_none());

    // No content: nothing that speaks of a body, whatever the upstream said.
    let answer = api.get(&query_target(&upstream, "/none")).await;
    assert_eq!(answer.status, 204);
    assert!(answer.header("content-type").is_none());
    assert!(answer.header("content-length").is_none());
    assert!(answer.body.is_empty());

    // A redirect is followed here, to where it leads, and the answer at the end of it is
    // the page's. Nothing of the redirect itself goes on, `Location` included.
    let answer = api.get(&query_target(&upstream, "/moved")).await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "ok");
    assert!(answer.header("location").is_none());

    // One that has nowhere to go is an answer like any other, passed on as it is.
    let answer = api.get(&query_target(&upstream, "/stuck")).await;
    assert_eq!(answer.status, 302);
    assert_eq!(answer.header("content-type"), Some("text/html"));
    assert!(answer.header("location").is_none());
    assert!(answer.header("set-cookie").is_none());
    assert_eq!(answer.text(), "stuck");

    // A failure of the resource itself is the page's to see, as it is.
    let answer = api.get(&query_target(&upstream, "/missing")).await;
    assert_eq!(answer.status, 404);
    assert_eq!(answer.header("content-type"), Some("application/json"));
    assert_eq!(answer.text(), "{\"error\":\"no such resource\"}");
    assert!(answer.header("x-trace").is_none());
    let answer = api.get(&query_target(&upstream, "/broken")).await;
    assert_eq!(answer.status, 500);
    assert_eq!(answer.text(), "boom");

    // Seven requests: two for the one that was followed, and one for each of the others.
    let seen = upstream.take();
    let targets: Vec<&str> = seen.iter().map(|request| request.target.as_str()).collect();
    assert_eq!(
        targets,
        [
            "/partial",
            "/none",
            "/moved",
            "/elsewhere",
            "/stuck",
            "/missing",
            "/broken"
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_body_is_passed_on_as_it_arrives() {
    let signal = Arc::new(Notify::new());
    let upstream = Upstream::start({
        let signal = signal.clone();
        move |_: &Seen| {
            Reply::new(200)
                .header("content-type", "text/plain")
                .streamed(vec![
                    (Wait::Pause(Duration::from_millis(150)), b"first".to_vec()),
                    (Wait::Signal(signal.clone()), b"last".to_vec()),
                ])
        }
    })
    .await;
    let api = TestApi::start().await;
    let mut response = api
        .client()
        .get(api.url(&query_target(&upstream, "/a")))
        .send()
        .await
        .expect("the proxy answered");

    // The head of the answer is there while the upstream still holds its body back.
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("text/plain")
    );
    assert!(response.headers().get("content-length").is_none());
    let first = tokio::time::timeout(Duration::from_secs(10), response.chunk())
        .await
        .expect("the first part came in time")
        .expect("the first part could be read")
        .expect("the body has a first part");
    assert_eq!(&first[..], b"first");
    signal.notify_one();
    let rest = response.bytes().await.expect("the rest could be read");
    assert_eq!(&rest[..], b"last");

    // An upstream that compresses although it was not asked to: the answer arrives decoded,
    // with the length of the decoded bytes and nothing that speaks of the ones on the wire.
    // The whole answer was sent at once, and its length was that of what was sent.
    let compressed = upstream_of(
        Reply::new(200)
            .header("content-type", "text/css")
            .header("content-encoding", "gzip")
            .body(gzip(b"body { color: red }")),
    )
    .await;
    let answer = api.get(&query_target(&compressed, "/a.css")).await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "body { color: red }");
    assert_eq!(answer.header("content-type"), Some("text/css"));
    assert_eq!(answer.header("content-length"), Some("19"));
    assert!(answer.header("content-encoding").is_none());
}

#[test]
fn the_rule_keeps_out_what_the_typescript_server_kept_out() {
    let policy: BlockPolicy = Arc::new(target::is_off_limits);
    let refused = [
        "http://localhost/x",
        "http://localhost:3000/x",
        "http://LOCALHOST/x",
        "http://10.0.0.1/x",
        "http://10.255.255.255/x",
        "http://192.168.1.5/",
        "http://172.16.0.1/",
        "http://172.31.255.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1/x",
        "http://127.0.0.2/x",
        "http://0.0.0.0/x",
        // What the URL parser wrote out in full.
        "http://0/x",
        "http://127.1/x",
        "http://0x7f000001/x",
        "http://0177.0.0.1/x",
        "http://[::1]/x",
        "http://[::1]:3000/x",
        // The TypeScript server let this one through: it is the loopback address under
        // its name, with a dot at the end.
        "http://localhost./x",
        // Not an address the rule lets through, or not http or https at all.
        "ftp://example.com/x",
        "file:///etc/passwd",
        "data:text/plain,hello",
        "//example.com/x",
        "example.com/x",
        "not a url",
        "",
    ];
    for target in refused {
        assert!(
            target::parse_query_target(target, &policy).is_err(),
            "{target}"
        );
    }
    let allowed = [
        "http://172.32.0.1/",
        "http://172.15.255.255/",
        "http://192.169.0.1/",
        "http://8.8.8.8/",
        "http://8.8.8.8:8080/x?q=1",
        "https://example.com/",
        "http://example.com:80/x",
        "http://sub.example.com./x",
    ];
    for target in allowed {
        assert!(
            target::parse_query_target(target, &policy).is_ok(),
            "{target}"
        );
    }
}

#[test]
fn the_rule_also_keeps_out_this_machine_and_a_private_network_under_another_spelling() {
    let policy: BlockPolicy = Arc::new(target::is_off_limits);
    let refused = [
        // `localhost` is the loopback address however many dots end its name, and in any
        // case. The URL parser writes a dot given as an escape out as the dot.
        "http://localhost../x",
        "http://LOCALHOST.../x",
        "http://Localhost.:3000/x",
        "http://localhost%2E/x",
        "http://localhost%2e%2E/x",
        // The unique local addresses, `fc00::/7`, and the link-local ones, `fe80::/10`.
        "http://[fc00::]/x",
        "http://[FC00::1]/x",
        "http://[fd12:3456:789a::1]:443/x",
        "http://[fdff::1]/x",
        "http://[fe80::]/x",
        "http://[fe80::1]/x",
        "http://[febf::ffff]/x",
        // A link-local address with the interface it is reached on named after it.
        "http://[fe80::1%25en0]/x",
        // The loopback and the unspecified address, and the private ranges in IPv6 dress.
        "http://[::]/x",
        "http://[0:0:0:0:0:0:0:1]/x",
        "http://[::ffff:127.0.0.1]/x",
        "http://[::ffff:7f00:1]/x",
        "http://[::ffff:10.0.0.1]/x",
        "http://[::ffff:169.254.169.254]/x",
        // The unspecified address in IPv6 dress, in each of the ways it is written: it
        // reaches a server on the loopback address as `0.0.0.0` does.
        "http://[::ffff:0.0.0.0]/x",
        "http://[::ffff:0:0]/x",
        "http://[0:0:0:0:0:ffff:0:0]/x",
        "http://[::ffff:0.0.0.0]:8080/x",
    ];
    for target in refused {
        assert!(
            target::parse_query_target(target, &policy).is_err(),
            "{target}"
        );
    }
    // The addresses just outside those two ranges, and the rest of the Internet.
    let allowed = [
        "http://[fbff::1]/x",
        "http://[fec0::1]/x",
        "http://[2001:db8::1]/x",
        "https://[2606:4700:4700::1111]:8443/x",
        "http://[::ffff:8.8.8.8]/x",
        // Another name that merely has `localhost` in it: the rule is about the one name.
        "http://localhost.example.com/x",
        "http://notlocalhost./x",
    ];
    for target in allowed {
        assert!(
            target::parse_query_target(target, &policy).is_ok(),
            "{target}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_target_on_this_machine_or_a_private_network_is_refused() {
    // Everything the TypeScript server kept out: nothing of what follows may be dialled at
    // all. The loopback address is not in it, as this interface lets it through for the
    // tests' own upstreams; the strict one at the end does not.
    let api = TestApi::start().await;
    let refused = [
        "http://localhost/x",
        "http://localhost:3000/x",
        // The loopback address under its name, with dots at the end of it.
        "http://localhost./x",
        "http://localhost.../x",
        "http://LOCALHOST../x",
        "http://10.0.0.1/x",
        "http://192.168.1.5/",
        "http://172.16.0.1/",
        "http://172.31.255.1/",
        "http://169.254.169.254/latest/meta-data/",
        // The IPv6 unique local and link-local ranges.
        "http://[fc00::1]/x",
        "http://[fd12:3456:789a::1]:443/x",
        "http://[fe80::1]/x",
        // The last one with the interface it is reached on named after it.
        "http://[fe80::1%25en0]/x",
        "http://127.0.0.2/x",
        "http://0.0.0.0/x",
        "http://0/x",
        "http://[::1]:3000/x",
        "ftp://example.com/x",
        "file:///etc/passwd",
        "not a url",
        "%20",
    ];
    for target in refused {
        let answer = api.get(&format!("/api/resource-proxy?url={target}")).await;
        assert_json_in(
            &answer,
            400,
            &json!({ "error": "Invalid or blocked target URL" }),
            &format!("for `{target}`"),
        );
    }
    for host in [
        "localhost",
        "localhost:3000",
        "LOCALHOST",
        "localhost.",
        "LOCALHOST..",
        "localhost...:3000",
        "10.0.0.1",
        "192.168.1.5:8080",
        "172.20.1.1",
        "169.254.169.254",
        "127.0.0.2",
        "0.0.0.0",
        "[::1]",
        "%5B::1%5D",
        "[fc00::1]",
        "[fe80::1]:8080",
        "[fe80::1%25en0]",
        "%5Bfd00::1%5D",
    ] {
        let answer = api.get(&format!("/api/resource-proxy/http/{host}/x")).await;
        assert_status_text(&answer, 400);
        assert_eq!(answer.text(), "Bad Request", "for `{host}`");
    }
    for target in [
        "/api/resource-proxy/ftp/example.com/x",
        "/api/resource-proxy/file/etc/passwd",
        "/api/resource-proxy/data/text/plain,hello",
        "/api/resource-proxy/example.com/x",
    ] {
        let answer = api.get(target).await;
        assert_status_text(&answer, 400);
    }

    // The loopback address is the tests' own way in, and only they have it.
    let strict = TestApi::strict().await;
    let answer = strict
        .get("/api/resource-proxy?url=http://127.0.0.1/x")
        .await;
    assert_error(&answer, 400, "Invalid or blocked target URL");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_target_that_cannot_be_reached_is_a_502() {
    let api = TestApi::start().await;
    let port = closed_port();
    // Nothing listens on the port: refused at once.
    let answer = api
        .get(&format!(
            "/api/resource-proxy?url=http://127.0.0.1:{port}/x"
        ))
        .await;
    assert_error(&answer, 502, "fetch failed");
    let answer = api
        .get(&format!("/api/resource-proxy/http/127.0.0.1:{port}/x"))
        .await;
    assert_status_text(&answer, 502);
    assert_eq!(answer.text(), "Bad Gateway");

    // An upstream that closes without a word, and one that says something that is not HTTP.
    for speech in [&b""[..], b"blah blah\r\n\r\n".as_slice()] {
        let upstream = Scripted::start(speech, false).await;
        let answer = api
            .get(&format!(
                "/api/resource-proxy?url=http://127.0.0.1:{}/x",
                upstream.port
            ))
            .await;
        assert_error(&answer, 502, "fetch failed");
        let answer = api
            .get(&format!(
                "/api/resource-proxy/http/127.0.0.1:{}/x",
                upstream.port
            ))
            .await;
        assert_status_text(&answer, 502);
        assert_eq!(answer.text(), "Bad Gateway");
        drop(upstream);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_target_that_cannot_be_reached_is_logged_by_the_kind_of_failure_alone() {
    use crate::proxy::resource::unreached;

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("a client");
    // A port on the loopback address that nothing listens on: refused when connected to.
    // The error says where, which is exactly what is kept out of the log.
    let failure = client
        .get(format!("http://127.0.0.1:{}/x", closed_port()))
        .send()
        .await
        .expect_err("nothing listens on the port");
    assert!(
        failure.to_string().contains("127.0.0.1"),
        "the error: {failure}"
    );
    assert_eq!(unreached(&failure), "it could not be connected to");

    // A request that cannot be made at all.
    let failure = client
        .get("http://127.0.0.1:99999/x")
        .build()
        .expect_err("no request for a port out of range");
    assert_eq!(unreached(&failure), "the request could not be made");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_that_cannot_be_decoded_here_is_passed_on_as_it_is() {
    let api = TestApi::start().await;
    // The target is asked for an uncompressed answer. One that sends another encoding
    // anyway, brotli or a name of its own, cannot be undone here and a browser can: the
    // bytes go on as they came, with the header that says what they are. Every other byte
    // of the value, so that any change to them shows.
    let bytes: Vec<u8> = (0..=u8::MAX).collect();
    let headers_of = |answer: &Answer, encoding: &str, context: &str| {
        assert_eq!(
            answer.header("content-encoding"),
            Some(encoding),
            "{context}: the `content-encoding` header"
        );
        assert_eq!(
            answer.header("content-type"),
            Some("text/plain"),
            "{context}"
        );
        assert_eq!(
            answer.header("cache-control"),
            Some("max-age=60"),
            "{context}"
        );
        assert_eq!(
            answer.header("access-control-allow-methods"),
            Some(RESOURCE_METHODS),
            "{context}"
        );
        assert_eq!(
            answer.header("cross-origin-resource-policy"),
            Some("cross-origin")
        );
        assert_eq!(
            names(&answer.headers),
            [
                "access-control-allow-headers",
                "access-control-allow-methods",
                "access-control-allow-origin",
                "cache-control",
                "content-encoding",
                "content-length",
                "content-security-policy",
                "content-type",
                "cross-origin-resource-policy",
                "date",
                "vary",
                "x-frame-options",
            ],
            "{context}"
        );
    };

    for encoding in ["br", "zstd", "gzip, br", "BROTLI", "made-up"] {
        let upstream = upstream_of(
            Reply::new(200)
                .header("content-type", "text/plain")
                .header("content-encoding", encoding)
                .header("cache-control", "max-age=60")
                .body(bytes.clone()),
        )
        .await;
        // The length the upstream gave is the length of what goes on, so it goes on too.
        let answer = api.get(&query_target(&upstream, "/a")).await;
        assert_eq!(answer.status, 200, "{encoding}: {}", answer.text());
        headers_of(&answer, encoding, encoding);
        assert_eq!(answer.header("content-length"), Some("256"), "{encoding}");
        assert_eq!(&answer.body[..], &bytes[..], "{encoding}");

        let answer = api.get(&path_target(&upstream, "/a")).await;
        assert_eq!(answer.status, 200, "{encoding}");
        assert_eq!(&answer.body[..], &bytes[..], "{encoding}");
        assert_eq!(
            answer.header("content-encoding"),
            Some(encoding),
            "{encoding}"
        );

        // A `HEAD` gets the same headers, and no body.
        let answer = api
            .send(api.client().head(api.url(&query_target(&upstream, "/a"))))
            .await;
        assert_eq!(answer.status, 200, "HEAD with `{encoding}`");
        headers_of(&answer, encoding, encoding);
        assert_eq!(answer.header("content-length"), Some("256"), "{encoding}");
        assert!(answer.body.is_empty(), "{encoding}");
        drop(upstream);
    }

    // Without a length from the upstream, the bytes go on in chunks as they arrive and no
    // length is made up for them.
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .header("content-encoding", "zstd")
            .chunked(bytes.clone()),
    )
    .await;
    let response = api
        .client()
        .get(api.url(&query_target(&upstream, "/a")))
        .send()
        .await
        .expect("the proxy answered");
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response
            .headers()
            .get("content-encoding")
            .and_then(|value| value.to_str().ok()),
        Some("zstd")
    );
    assert!(response.headers().get("content-length").is_none());
    let body = response.bytes().await.expect("read the answer's body");
    assert_eq!(&body[..], &bytes[..]);

    // A `HEAD` of it is told how long the answer is. The upstream did not say, so the
    // answer is read to its end to find out.
    let answer = api
        .send(api.client().head(api.url(&query_target(&upstream, "/a"))))
        .await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.header("content-encoding"), Some("zstd"));
    assert_eq!(answer.header("content-length"), Some("256"));
    assert!(answer.body.is_empty());

    // An answer with no body says nothing of an encoding, whatever the upstream said.
    for status in [204, 304] {
        let upstream = upstream_of(
            Reply::new(status)
                .header("content-encoding", "br")
                .header("content-type", "text/plain")
                .header("etag", "\"v1\""),
        )
        .await;
        let answer = api.get(&query_target(&upstream, "/a")).await;
        assert_eq!(answer.status, status);
        assert_eq!(answer.header("etag"), Some("\"v1\""));
        assert!(answer.header("content-encoding").is_none());
        assert!(answer.header("content-type").is_none());
        assert!(answer.header("content-length").is_none());
        assert!(answer.body.is_empty());
        drop(upstream);
    }

    // The same for a 304 the proxy makes itself: the page still has the answer, and what
    // it has is not compressed by anyone here.
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-encoding", "br")
            .header("content-type", "text/plain")
            .header("etag", "\"v1\"")
            .body(bytes.clone()),
    )
    .await;
    let answer = api
        .send(
            api.client()
                .get(api.url(&query_target(&upstream, "/a")))
                .header(header::IF_NONE_MATCH, "\"v1\""),
        )
        .await;
    assert_eq!(answer.status, 304);
    assert_eq!(answer.header("etag"), Some("\"v1\""));
    assert!(answer.header("content-encoding").is_none());
    assert!(answer.header("content-type").is_none());
    assert!(answer.body.is_empty());

    // `identity` says there is nothing to undo, and goes on saying nothing.
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .header("content-encoding", "identity")
            .body("plain"),
    )
    .await;
    let answer = api.get(&query_target(&upstream, "/a")).await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "plain");
    assert!(answer.header("content-encoding").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn both_ways_of_naming_the_resource_reach_the_same_upstream() {
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::start().await;
    let port = upstream.port;

    // The query form: parsed as the address it is.
    let cases: [(String, &str); 6] = [
        (
            format!("/api/resource-proxy?url=http://127.0.0.1:{port}/a.png?q=1"),
            "/a.png?q=1",
        ),
        (
            format!("/api/resource-proxy?url=http%3A%2F%2F127.0.0.1%3A{port}%2Fa.png%3Fq%3D1"),
            "/a.png?q=1",
        ),
        // A space is written as an escape on the way out.
        (
            format!("/api/resource-proxy?url=http://127.0.0.1:{port}/a+b.png"),
            "/a%20b.png",
        ),
        (
            format!("/api/resource-proxy?url=http://127.0.0.1:{port}/a%20b.png"),
            "/a%20b.png",
        ),
        // The fragment is the page's business, and never leaves the browser.
        (
            format!("/api/resource-proxy?url=http://127.0.0.1:{port}/a.png%23frag"),
            "/a.png",
        ),
        (
            format!("/api/resource-proxy?url=http://127.0.0.1:{port}"),
            "/",
        ),
    ];
    for (target, expected) in &cases {
        let answer = api.get(target).await;
        assert_eq!(answer.status, 200, "for {target}: {}", answer.text());
        assert_eq!(answer.text(), "ok", "for {target}");
        assert_eq!(upstream.take()[0].target, *expected, "for {target}");
    }

    // The path form: the host is decoded once by the router and once more by the handler.
    let cases: [(String, &str); 7] = [
        (
            format!("/api/resource-proxy/http/127.0.0.1:{port}/a.png"),
            "/a.png",
        ),
        (format!("/api/resource-proxy/http/127.0.0.1:{port}"), "/"),
        (format!("/api/resource-proxy/http/127.0.0.1:{port}/"), "/"),
        (
            format!("/api/resource-proxy/http/127.0.0.1%3A{port}/a.png?q=1&r=%202"),
            "/a.png?q=1&r=%202",
        ),
        (
            format!("/api/resource-proxy/http/127.0.0.1%253A{port}/a.png"),
            "/a.png",
        ),
        (
            format!("/api/resource-proxy/HTTP/127.0.0.1:{port}/a%20b/c.png"),
            "/a%20b/c.png",
        ),
        // The router decodes the whole rest of the path once, so a slash written as an
        // escape is a slash by then: the address is parsed with it.
        (
            format!("/api/resource-proxy/http/127.0.0.1:{port}/a%2Fb.png"),
            "/a/b.png",
        ),
    ];
    for (target, expected) in &cases {
        let answer = api.get(target).await;
        assert_eq!(answer.status, 200, "for {target}: {}", answer.text());
        assert_eq!(answer.text(), "ok", "for {target}");
        assert_eq!(upstream.take()[0].target, *expected, "for {target}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_that_names_no_usable_target_is_a_400() {
    let api = TestApi::start().await;
    let port = closed_port();

    // No address at all, in either of the ways the query string can fail to have one.
    for target in [
        "/api/resource-proxy".to_owned(),
        "/api/resource-proxy/".to_owned(),
        "/api/resource-proxy?url=".to_owned(),
        "/api/resource-proxy?other=1".to_owned(),
        "/api/resource-proxy?url[0]=http%3A%2F%2Fexample.com%2F".to_owned(),
        "/api/resource-proxy?url=http%3A%2F%2Fexample.com%2F&url=http%3A%2F%2Fexample.org%2F"
            .to_owned(),
    ] {
        let answer = api.get(&target).await;
        assert_error(&answer, 400, "Missing url query parameter");
    }

    // An empty host is no host: the path has no route at all.
    let answer = api.get("/api/resource-proxy/http//x").await;
    assert_not_found(&answer, "GET /api/resource-proxy/http//x");

    // An address that is none, with the other status line of the path form: a host that
    // does not survive being decoded, the first time or the second.
    for target in [
        "/api/resource-proxy?url=%20".to_owned(),
        "/api/resource-proxy?url=http".to_owned(),
        "/api/resource-proxy/http/127.0.0.1%3/x".to_owned(),
        "/api/resource-proxy/http/127.0.0.1%ZZ/x".to_owned(),
        "/api/resource-proxy/http/127.0.0.1%25ZZ/x".to_owned(),
    ] {
        let answer = api.get(&target).await;
        assert_eq!(answer.status, 400, "for {target}: {}", answer.text());
        assert_cors(&answer.headers);
    }
    // The page Express showed for a parameter that does not decode.
    let answer = api.get("/api/resource-proxy/http/127.0.0.1%ZZ/x").await;
    assert_page(
        &answer,
        400,
        "URIError: Failed to decode param &#39;127.0.0.1%ZZ&#39;",
        true,
    );
    // The query form says why, and the path form says it with the status alone.
    let answer = api.get("/api/resource-proxy?url=%20").await;
    assert_error(&answer, 400, "Invalid or blocked target URL");
    let answer = api.get("/api/resource-proxy/http/127.0.0.1%25ZZ/x").await;
    assert_status_text(&answer, 400);
    let answer = api
        .get(&format!("/api/resource-proxy/http/127.0.0.1:{port}"))
        .await;
    assert_status_text(&answer, 502);

    // The same goes for a `HEAD`.
    let reply = RawRequest::new(api.port)
        .head("/api/resource-proxy")
        .send(false)
        .await;
    assert_eq!(reply.status, 400);
    assert_eq!(
        reply.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert!(reply.body.is_empty());
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}
