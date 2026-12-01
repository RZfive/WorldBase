//! The resource proxy follows a redirect itself, one address at a time: every address a
//! redirect leads to goes past the same rule as the address the page asked for, and that
//! before anything is sent to it.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::http::{header, Method};
use serde_json::json;
use tokio::net::{lookup_host, TcpStream};
use url::Url;

use super::support::wire::{RawRequest, Reply, Secured, Seen, Upstream};
use super::support::*;
use crate::proxy::target::{self, BlockPolicy, Refused};

/// The value of a request's `Host` header: where its upstream was reached, for a redirect
/// to the same place by its whole address.
fn host(request: &Seen) -> String {
    request.header("host").unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_redirect_is_followed_and_only_the_answer_at_the_end_of_it_reaches_the_page() {
    let upstream = Upstream::start(|request: &Seen| {
        let hop = |status: u16, location: String, count: &str| {
            Reply::new(status)
                .header("location", location)
                .header("content-type", "text/html")
                .header("set-cookie", format!("hop={count}"))
                .header("x-hop", count)
                .header("etag", "\"hop\"")
                .header("cache-control", "no-store")
                .body("<p>moved</p>")
        };
        // The path alone: the query string of the first request is the page's business.
        let path = request.target.split('?').next().unwrap_or_default();
        match path {
            "/start" => hop(302, "/hop/second".to_owned(), "1"),
            // Relative to the path of the request that got it.
            "/hop/second" => hop(307, "third?via=relative#part".to_owned(), "2"),
            // The whole address, and with a fragment, which never leaves the proxy.
            "/hop/third" => hop(
                301,
                format!("http://{}/final/x.js#part", host(request)),
                "3",
            ),
            "/final/x.js" => Reply::new(200)
                .header("content-type", "text/javascript")
                .header("cache-control", "max-age=60")
                .header("etag", "\"v3\"")
                .header("last-modified", "Tue, 15 Nov 1994 12:45:26 GMT")
                .header("set-cookie", "final=1")
                .header("x-trace", "3")
                .header("content-security-policy", "default-src 'none'")
                .body("export const x = 1;"),
            _ => Reply::new(500)
                .header("content-type", "text/plain")
                .body(format!("nothing is at {}", request.target)),
        }
    })
    .await;
    let api = TestApi::start().await;

    let answer = api
        .send(
            api.client()
                .get(api.url(&query_target(&upstream, "/start?asked=1")))
                .header("accept", "text/javascript")
                .header("accept-language", "zh-CN, en;q=0.9")
                .header("range", "bytes=0-5")
                .header("user-agent", "phone/1.0")
                .header(header::COOKIE, "session=secret")
                .header(header::AUTHORIZATION, "Bearer secret")
                .header(ORIGIN, FOREIGN_ORIGIN)
                .header("x-custom", "1"),
        )
        .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.text(), "export const x = 1;");

    // The answer at the end of the chain, with the headers a page can use, as always.
    for (name, value) in [
        ("content-type", "text/javascript"),
        ("cache-control", "max-age=60"),
        ("etag", "\"v3\""),
        ("last-modified", "Tue, 15 Nov 1994 12:45:26 GMT"),
        ("content-length", "19"),
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "GET, HEAD, OPTIONS"),
        ("cross-origin-resource-policy", "cross-origin"),
        ("vary", "Origin"),
    ] {
        assert_eq!(
            answer.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }
    // Nothing of the hops on the way: not where they led, not the cookie one of them set,
    // not the `Cache-Control` of one of them in place of the answer's own.
    assert_eq!(
        names(&answer.headers),
        [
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
            "last-modified",
            "vary",
            "x-frame-options",
        ]
    );

    let seen = upstream.take();
    let targets: Vec<&str> = seen.iter().map(|request| request.target.as_str()).collect();
    assert_eq!(
        targets,
        [
            "/start?asked=1",
            "/hop/second",
            "/hop/third?via=relative",
            "/final/x.js",
        ]
    );
    // Every hop is asked the way the first one is: a `GET` with nothing to send, and the
    // four headers that name the resource. Nothing about the page goes with them, and
    // nothing a hop on the way said comes back in the one after it.
    for request in &seen {
        let at = &request.target;
        assert_eq!(request.method, Method::GET, "{at}");
        assert!(request.body.is_empty(), "{at}");
        for (name, value) in [
            ("accept", "text/javascript"),
            ("accept-language", "zh-CN, en;q=0.9"),
            ("range", "bytes=0-5"),
            ("user-agent", "phone/1.0"),
            ("accept-encoding", "identity"),
        ] {
            assert_eq!(
                request.header(name).as_deref(),
                Some(value),
                "{at}: the `{name}` header"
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
            ],
            "{at}"
        );
    }

    // The validators of the answer at the end are the ones that say whether the page's
    // copy is still good. A tag that a hop on the way carried is not the answer's.
    let again = |tag: &'static str| {
        let client = api.client();
        let url = api.url(&query_target(&upstream, "/start"));
        async move {
            super::support::answer(
                client
                    .get(url)
                    .header(header::IF_NONE_MATCH, tag)
                    .send()
                    .await
                    .expect("the interface answered"),
            )
            .await
        }
    };
    let answer = again("\"v3\"").await;
    assert_eq!(answer.status, 304);
    assert_eq!(answer.header("etag"), Some("\"v3\""));
    assert!(answer.header("content-type").is_none());
    assert!(answer.header("content-length").is_none());
    assert!(answer.body.is_empty());
    let answer = again("\"hop\"").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.text(), "export const x = 1;");

    // A `HEAD` is a `GET` on every hop, and comes back with the answer's headers and no
    // body. The path form is led the same way.
    let reply = RawRequest::new(api.port)
        .head(query_target(&upstream, "/start"))
        .send(false)
        .await;
    assert_eq!(reply.line, "HTTP/1.1 200 OK");
    assert_eq!(reply.header("content-type"), Some("text/javascript"));
    assert_eq!(reply.header("content-length"), Some("19"));
    assert!(reply.header("location").is_none());
    assert!(reply.body.is_empty());
    let answer = api.get(&path_target(&upstream, "/start")).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.text(), "export const x = 1;");

    // Four hops for each of the five requests, and all of them `GET`s.
    let seen = upstream.take();
    assert_eq!(seen.len(), 16);
    assert!(seen.iter().all(|request| request.method == Method::GET));
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_redirect_that_leads_to_an_address_off_limits_is_refused_and_nothing_is_sent_there() {
    // Something listens on the loopback address, under the port of the address the
    // redirect leads to. The name of that address is the loopback address's, which the
    // rule keeps out. The server counts every connection it gets: if the proxy dialled
    // the name, the connection would arrive there.
    let off_limits = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("the secret"),
    )
    .await;
    let port = off_limits.port;
    let upstream = Upstream::start(move |request: &Seen| {
        let leads_to = match request.target.as_str() {
            "/name" => format!("http://localhost:{port}/secret"),
            "/capitals" => format!("http://LOCALHOST:{port}/secret"),
            "/dots" => format!("http://localhost..:{port}/secret"),
            "/schemeless" => format!("//localhost.:{port}/secret"),
            "/with-a-name-before" => format!("http://127.0.0.1@localhost:{port}/secret"),
            _ => return Reply::new(500).body("nothing is here"),
        };
        Reply::new(302)
            .header("location", leads_to)
            .header("content-type", "text/html")
            .body("moved")
    })
    .await;

    // That the name really leads there: the test dials it once itself, on the loopback
    // addresses it resolves to and on no other.
    let addresses: Vec<IpAddr> = lookup_host(("localhost", port))
        .await
        .expect("the name resolves")
        .map(|address| address.ip())
        .collect();
    assert!(
        !addresses.is_empty() && addresses.iter().all(|address| address.is_loopback()),
        "`localhost` resolves to {addresses:?}"
    );
    let mut answered = false;
    for address in &addresses {
        if TcpStream::connect((*address, port)).await.is_ok() {
            answered = true;
            break;
        }
    }
    assert!(answered, "nothing answered on {addresses:?}");
    settled(|| off_limits.connections() == 1).await;

    let api = TestApi::start().await;
    let connections_before = off_limits.connections();

    // What the page gets for asking for that address itself, to hold the rest against.
    let direct = api
        .get(&format!(
            "/api/resource-proxy?url=http://localhost:{port}/secret"
        ))
        .await;
    assert_error(&direct, 400, "Invalid or blocked target URL");
    let direct_by_path = api
        .get(&format!("/api/resource-proxy/http/localhost:{port}/secret"))
        .await;
    assert_status_text(&direct_by_path, 400);

    let paths = [
        "/name",
        "/capitals",
        "/dots",
        "/schemeless",
        "/with-a-name-before",
    ];
    for path in paths {
        let answer = api.get(&query_target(&upstream, path)).await;
        assert_json_in(
            &answer,
            400,
            &json!({ "error": "Invalid or blocked target URL" }),
            path,
        );
        // The same answer, header for header and byte for byte, as for the address asked
        // for directly: the page cannot tell the two apart.
        assert_eq!(names(&answer.headers), names(&direct.headers), "{path}");
        assert_eq!(answer.body, direct.body, "{path}");

        let answer = api.get(&path_target(&upstream, path)).await;
        assert_status_text(&answer, 400);
        assert_eq!(answer.body, direct_by_path.body, "{path}");

        // A `HEAD` is told the same, and has no body to be told with.
        let reply = RawRequest::new(api.port)
            .head(query_target(&upstream, path))
            .send(false)
            .await;
        assert_eq!(reply.status, 400, "{path}");
        assert_eq!(
            reply.header("content-type"),
            Some("application/json; charset=utf-8"),
            "{path}"
        );
        assert!(reply.body.is_empty(), "{path}");
    }

    // The first target was asked once for each request, in each of the three ways, and
    // answered with its redirect.
    let seen = upstream.take();
    assert_eq!(seen.len(), paths.len() * 3);
    for (index, request) in seen.iter().enumerate() {
        assert_eq!(request.method, Method::GET);
        // The three ways of asking come one after the other for each address.
        assert_eq!(request.target, paths[index / 3], "request {index}");
    }
    // The address it sent them on to was never asked for anything.
    assert!(
        off_limits.take().is_empty(),
        "the address off limits was asked for something"
    );
    // Nor connected to. A connection that was made wrongly would be accepted by now, as
    // the answers above only came once the proxy was done with each request; the wait is
    // for whatever a wrong proxy might have left for later, and nothing arrives.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        off_limits.connections(),
        connections_before,
        "the address off limits was connected to"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_chain_of_redirects_that_is_too_long_or_never_ends_is_a_target_that_could_not_be_reached()
{
    let upstream = Upstream::start(|request: &Seen| {
        // `/count/<n>` redirects until `n` is 10 and answers then; `/long/<n>` only at 11.
        let counted = request
            .target
            .trim_start_matches('/')
            .split_once('/')
            .and_then(|(kind, count)| Some((kind, count.parse::<usize>().ok()?)));
        if let Some((kind, count)) = counted {
            let last = if kind == "count" { 10 } else { 11 };
            if count < last {
                let next = format!("/{kind}/{}", count + 1);
                return Reply::new(302).header("location", next).body("again");
            }
            return Reply::new(200)
                .header("content-type", "text/plain")
                .body("the end");
        }
        match request.target.as_str() {
            "/loop" => Reply::new(302).header("location", "/loop").body("again"),
            "/ring/a" => Reply::new(302).header("location", "/ring/b").body("again"),
            "/ring/b" => Reply::new(308).header("location", "/ring/a").body("again"),
            _ => Reply::new(500).body("nothing is here"),
        }
    })
    .await;
    let api = TestApi::start().await;

    // A redirect to itself, and two to each other: the page is told what it is told for a
    // target that could not be reached, in both forms and for a `HEAD`.
    for path in ["/loop", "/ring/a"] {
        let answer = api.get(&query_target(&upstream, path)).await;
        assert_json_in(&answer, 502, &json!({ "error": "fetch failed" }), path);
        let answer = api.get(&path_target(&upstream, path)).await;
        assert_status_text(&answer, 502);
        assert_eq!(answer.text(), "Bad Gateway", "{path}");
        let reply = RawRequest::new(api.port)
            .head(query_target(&upstream, path))
            .send(false)
            .await;
        assert_eq!(reply.status, 502, "{path}");
        assert!(reply.body.is_empty(), "{path}");
    }

    // Ten redirects were followed for each of the three requests, and the eleventh was not.
    let seen = upstream.take();
    let of = |name: &str| seen.iter().filter(|request| request.target == name).count();
    assert_eq!(of("/loop"), 3 * 11);
    assert_eq!(of("/ring/a"), 3 * 6, "each chain starts at `/ring/a`");
    assert_eq!(of("/ring/b"), 3 * 5);
    assert_eq!(seen.len(), 3 * 22);

    // Ten redirects on the way to an answer is allowed: eleven requests, and the answer.
    let answer = api.get(&query_target(&upstream, "/count/0")).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.text(), "the end");
    assert_eq!(answer.header("content-type"), Some("text/plain"));
    let expected: Vec<String> = (0..=10).map(|count| format!("/count/{count}")).collect();
    let targets: Vec<String> = upstream
        .take()
        .into_iter()
        .map(|request| request.target)
        .collect();
    assert_eq!(targets, expected);

    // Eleven is one too many: the eleventh redirect is where the proxy gives up, and
    // the address it led to is never asked. Once for each form.
    let answer = api.get(&query_target(&upstream, "/long/0")).await;
    assert_error(&answer, 502, "fetch failed");
    let answer = api.get(&path_target(&upstream, "/long/0")).await;
    assert_status_text(&answer, 502);
    let chain: Vec<String> = (0..=10).map(|count| format!("/long/{count}")).collect();
    let mut expected = chain.clone();
    expected.extend(chain);
    let targets: Vec<String> = upstream
        .take()
        .into_iter()
        .map(|request| request.target)
        .collect();
    assert_eq!(targets, expected);

    // The chain starts over for every request: nothing of the one before is kept.
    let answer = api.get(&query_target(&upstream, "/count/5")).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    let expected: Vec<String> = (5..=10).map(|count| format!("/count/{count}")).collect();
    let targets: Vec<String> = upstream
        .take()
        .into_iter()
        .map(|request| request.target)
        .collect();
    assert_eq!(targets, expected);
}

/// Where no request can be sent.
const NO_ADDRESS: [&str; 9] = [
    "http://[",
    "http://[::1",
    "http://",
    "https://",
    "http://exa mple.com/",
    // Another scheme, or one that is not for fetching a resource with at all.
    "ftp://127.0.0.1:1/x",
    "data:text/plain,hello",
    "javascript:alert(1)",
    "file:///etc/passwd",
];

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_redirect_that_leads_to_no_address_is_a_target_that_could_not_be_reached() {
    let upstream = Upstream::start(move |request: &Seen| {
        let index: usize = request
            .target
            .trim_start_matches('/')
            .parse()
            .expect("a request this test made");
        Reply::new(302)
            .header("location", NO_ADDRESS[index])
            .header("content-type", "text/html")
            .body("moved")
    })
    .await;
    let api = TestApi::start().await;

    for (index, location) in NO_ADDRESS.iter().enumerate() {
        let path = format!("/{index}");
        // The same answer as for a target that could not be reached, in both forms.
        let answer = api.get(&query_target(&upstream, &path)).await;
        assert_json_in(&answer, 502, &json!({ "error": "fetch failed" }), location);
        let answer = api.get(&path_target(&upstream, &path)).await;
        assert_eq!(answer.status, 502, "{location}");
        assert_status_text(&answer, 502);
        assert_eq!(answer.text(), "Bad Gateway", "{location}");
        // The first target was asked once in each form, and nothing else was.
        let targets: Vec<String> = upstream
            .take()
            .into_iter()
            .map(|request| request.target)
            .collect();
        assert_eq!(targets, [path.clone(), path], "{location}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_redirect_from_https_to_http_is_followed_when_the_address_passes() {
    let plain = Upstream::start(|request: &Seen| match request.target.as_str() {
        "/final.js" => Reply::new(200)
            .header("content-type", "text/javascript")
            .header("cache-control", "max-age=60")
            .body("export const y = 2;"),
        // Back over TLS, which says whether the other direction works too. The port to
        // go back to is named in the request: neither server knows the other's port
        // before both of them listen.
        _ if request.target.starts_with("/back?to=") => {
            let to = request.target.trim_start_matches("/back?to=");
            Reply::new(302)
                .header("location", format!("https://127.0.0.1:{to}/over.js"))
                .body("moved")
        }
        _ => Reply::new(500).body("nothing is here"),
    })
    .await;
    let port = plain.port;
    let secured = Secured::start(move |request: &Seen| match request.target.as_str() {
        "/start.js" => Reply::new(303)
            .header("location", format!("http://127.0.0.1:{port}/final.js"))
            .header("content-type", "text/html")
            .body("see elsewhere"),
        "/to-name" => Reply::new(303)
            .header("location", format!("http://localhost:{port}/final.js"))
            .body("see elsewhere"),
        "/over.js" => Reply::new(200)
            .header("content-type", "text/javascript")
            .body("export const z = 3;"),
        _ => Reply::new(500).body("nothing is here"),
    })
    .await;
    let api = TestApi::trusting_tls().await;

    // The address the page asked for is served over TLS, and its redirect sends the
    // request on in the clear.
    let answer = api
        .get(&format!(
            "/api/resource-proxy?url={}/start.js",
            secured.origin()
        ))
        .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.text(), "export const y = 2;");
    assert_eq!(answer.header("content-type"), Some("text/javascript"));
    assert_eq!(answer.header("cache-control"), Some("max-age=60"));
    assert!(answer.header("location").is_none());
    // The headers of any answer of the resource proxy, this one included.
    for (name, value) in [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "GET, HEAD, OPTIONS"),
        ("cross-origin-resource-policy", "cross-origin"),
        ("vary", "Origin"),
    ] {
        assert_eq!(
            answer.header_values(name),
            vec![value],
            "the `{name}` header"
        );
    }

    // The first hop arrived over TLS and the second in the clear, each asked the way the
    // other was.
    let first = secured.take();
    let second = plain.take();
    assert_eq!(
        first
            .iter()
            .map(|request| request.target.as_str())
            .collect::<Vec<_>>(),
        ["/start.js"]
    );
    assert_eq!(
        second
            .iter()
            .map(|request| request.target.as_str())
            .collect::<Vec<_>>(),
        ["/final.js"]
    );
    for (over_tls, in_the_clear) in first.iter().zip(&second) {
        assert_eq!(over_tls.method, Method::GET);
        assert_eq!(in_the_clear.method, Method::GET);
        assert_eq!(sent_names(over_tls), sent_names(in_the_clear));
        for name in ["accept", "accept-encoding", "accept-language", "user-agent"] {
            assert_eq!(over_tls.header(name), in_the_clear.header(name), "{name}");
        }
    }
    let connections_before = plain.connections();

    // A 303 to an address the rule keeps out is refused there, over TLS as in the clear,
    // and nothing is sent to the address.
    let answer = api
        .get(&format!(
            "/api/resource-proxy?url={}/to-name",
            secured.origin()
        ))
        .await;
    assert_error(&answer, 400, "Invalid or blocked target URL");
    assert_eq!(secured.take().len(), 1);
    assert!(plain.take().is_empty());
    assert_eq!(plain.connections(), connections_before);

    // The other way round: in the clear first, and over TLS after.
    let back = format!("/back?to={}", secured.port());
    let answer = api.get(&query_target(&plain, &back)).await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.text(), "export const z = 3;");
    assert_eq!(answer.header("content-type"), Some("text/javascript"));
    let targets: Vec<String> = plain
        .take()
        .into_iter()
        .map(|request| request.target)
        .collect();
    assert_eq!(targets, [back]);
    let over = secured.take();
    assert_eq!(
        over.iter()
            .map(|request| request.target.as_str())
            .collect::<Vec<_>>(),
        ["/over.js"]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_target_whose_certificate_is_not_trusted_is_one_that_could_not_be_reached() {
    // No service trusts the test server's certificate but one built to, and this one was
    // not: a redirect to it is the end of the road, as it was for `fetch`.
    let secured = Secured::start(|_: &Seen| Reply::new(200).body("never read")).await;
    let secured_origin = secured.origin();
    let lead_to = secured_origin.clone();
    let upstream = Upstream::start(move |request: &Seen| match request.target.as_str() {
        "/to-tls" => Reply::new(302)
            .header("location", format!("{lead_to}/x"))
            .body("moved"),
        _ => Reply::new(500).body("nothing is here"),
    })
    .await;
    let api = TestApi::start().await;

    // Asked for directly.
    let answer = api
        .get(&format!("/api/resource-proxy?url={secured_origin}/x"))
        .await;
    assert_error(&answer, 502, "fetch failed");
    // And led to by a redirect.
    let answer = api.get(&query_target(&upstream, "/to-tls")).await;
    assert_error(&answer, 502, "fetch failed");
    let answer = api.get(&path_target(&upstream, "/to-tls")).await;
    assert_status_text(&answer, 502);
    // The first target was asked each time; the second got no request through the
    // handshake, so nothing of it arrived.
    assert_eq!(upstream.take().len(), 2);
    assert!(secured.take().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_address_with_credentials_in_it_is_fetched_from_nowhere() {
    // The client that fetches would turn `user:password@` into an `Authorization` header.
    // `fetch` refused such an address instead, for the one the page asked for and for the
    // one a redirect led to alike, and said the target could not be reached.
    let upstream = Upstream::start(|request: &Seen| match request.target.as_str() {
        "/open" => Reply::new(302)
            .header(
                "location",
                format!("http://user:secret@{}/final", host(request)),
            )
            .header("set-cookie", "a=1")
            .body("moved"),
        _ => Reply::new(200)
            .header("content-type", "text/plain")
            .body(format!(
                "asked for {} with {:?}",
                request.target,
                request.header("authorization")
            )),
    })
    .await;
    let api = TestApi::start().await;
    let port = upstream.port;

    // The address the page asked for, in both forms.
    let answer = api
        .get(&format!(
            "/api/resource-proxy?url=http://user:secret@127.0.0.1:{port}/final"
        ))
        .await;
    assert_error(&answer, 502, "fetch failed");
    let answer = api
        .get(&format!(
            "/api/resource-proxy/http/user:secret@127.0.0.1:{port}/final"
        ))
        .await;
    assert_status_text(&answer, 502);
    let answer = api
        .get(&format!(
            "/api/resource-proxy?url=http://:secret@127.0.0.1:{port}/final"
        ))
        .await;
    assert_error(&answer, 502, "fetch failed");
    assert!(
        upstream.take().is_empty(),
        "an address with credentials in it was fetched from"
    );

    // An empty name and no password are no credentials.
    let answer = api
        .get(&format!(
            "/api/resource-proxy?url=http://@127.0.0.1:{port}/plain"
        ))
        .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(
        answer.text(),
        format!("asked for /plain with {:?}", Option::<String>::None)
    );

    // A redirect that leads to such an address: the first target was asked, and the
    // second never.
    let answer = api.get(&query_target(&upstream, "/open")).await;
    assert_error(&answer, 502, "fetch failed");
    let answer = api.get(&path_target(&upstream, "/open")).await;
    assert_status_text(&answer, 502);
    let targets: Vec<String> = upstream
        .take()
        .into_iter()
        .map(|request| request.target)
        .collect();
    assert_eq!(targets, ["/plain", "/open", "/open"]);
}

#[test]
fn a_redirects_address_is_read_against_the_one_it_came_from_and_judged_like_the_first() {
    let policy: BlockPolicy = Arc::new(target::is_off_limits);
    let address = |text: &str| Url::parse(text).expect("an address");
    let read = |current: &str, location: &str| {
        target::redirect_target(&address(current), location, &policy)
    };

    // Read against the address the redirect came from.
    for (current, location, expected) in [
        ("http://example.com/a/b", "", "http://example.com/a/b"),
        (
            "http://example.com/a/b",
            "?q=2",
            "http://example.com/a/b?q=2",
        ),
        (
            "http://example.com/a/b",
            "/x?y=1",
            "http://example.com/x?y=1",
        ),
        ("http://example.com/a/b", "c/d", "http://example.com/a/c/d"),
        (
            "http://example.com/a/b?q=1",
            "../c#part",
            "http://example.com/c#part",
        ),
        (
            "http://example.com:8080/a",
            "//cdn.example.com/f.js",
            "http://cdn.example.com/f.js",
        ),
        (
            "http://example.com/a",
            "https://example.com/b",
            "https://example.com/b",
        ),
        (
            "https://example.com/a",
            "http://example.com/b",
            "http://example.com/b",
        ),
    ] {
        assert_eq!(
            read(current, location).as_ref().map(Url::as_str),
            Ok(expected),
            "{location:?} against {current}"
        );
    }

    // No address the proxy fetches from.
    for (current, location) in [
        ("http://example.com/a", "http://["),
        ("https://example.com/a", "http://["),
        ("http://example.com/a", "http://[::1"),
        ("http://example.com/a", "http://"),
        ("http://example.com/a", "https://"),
        ("http://example.com/a", "http://exa mple.com/"),
        ("http://example.com/a", "ftp://example.com/x"),
        ("http://example.com/a", "data:text/plain,hi"),
        ("http://example.com/a", "javascript:alert(1)"),
        ("http://example.com/a", "mailto:a@example.com"),
        ("http://example.com/a", "file:///etc/passwd"),
        ("http://example.com/a", "blob:http://example.com/id"),
    ] {
        assert_eq!(
            read(current, location),
            Err(Refused::NotAnAddress),
            "{location:?} against {current}"
        );
    }

    // The rule, as it was applied to the address the page asked for.
    for location in [
        "http://127.0.0.1/x",
        "http://127.0.0.1:8080/x",
        "http://localhost/x",
        "http://localhost./x",
        "http://LOCALHOST.../x",
        "http://[::1]/x",
        "http://[fc00::1]/x",
        "http://[fe80::1]:443/x",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/x",
        "http://0/x",
        "//127.0.0.1/x",
        // A name in front of the host does not hide it.
        "https://example.com@127.0.0.1/x",
        "http://user:secret@localhost/x",
    ] {
        assert_eq!(
            read("http://example.com/a", location),
            Err(Refused::OffLimits),
            "{location}"
        );
    }

    // An address with credentials in it is one `fetch` would have nothing to do with,
    // whoever it says is asking.
    for location in [
        "http://user:secret@example.com/b",
        "https://user@example.com/b",
        "http://:secret@example.com/b",
    ] {
        assert_eq!(
            read("https://example.com/a", location),
            Err(Refused::Unfetchable),
            "{location}"
        );
    }
    assert_eq!(
        read("https://example.com/a", "http://@example.com/b"),
        Ok(address("http://example.com/b"))
    );

    // The address the page asked for goes past the very same thing.
    let first = |text: &str| target::parse_query_target(text, &policy);
    assert_eq!(
        first("http://user:secret@example.com/b"),
        Err(Refused::Unfetchable)
    );
    assert_eq!(
        first("http://user:secret@localhost/b"),
        Err(Refused::OffLimits)
    );
    assert_eq!(
        first("http://@example.com/b"),
        Ok(address("http://example.com/b"))
    );
    assert_eq!(first("http://[fc00::1]/"), Err(Refused::OffLimits));
    assert_eq!(first("http://["), Err(Refused::NotAnAddress));
}
