//! The auth matrix as the TypeScript server had it: who passes the check in front of the
//! three protected prefixes, and who gets the 403.

use std::net::IpAddr;

use axum::http::{HeaderMap, HeaderValue, Method};
use serde_json::json;

use super::support::*;
use crate::{auth, request, LAN_AUTH_COOKIE_NAME, LAN_AUTH_HEADER_NAME, LAN_AUTH_QUERY_PARAM};

/// One way of presenting a token: what it is called, where it is tried, and the headers it
/// adds to those of a page on another machine.
type Attempt<'a> = (&'a str, &'a str, Headers<'a>);

/// Sends a request with these headers and reads the whole answer.
async fn ask(api: &TestApi, method: Method, target: &str, headers: &[(&str, &str)]) -> Answer {
    let mut request = api.client().request(method, api.url(target));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    api.send(request).await
}

/// Asks for the project list at `target`: a request that is behind the check.
async fn list_at(api: &TestApi, target: &str, headers: &[(&str, &str)]) -> Answer {
    api.harness.on("project.list", json!({ "projects": [] }));
    ask(api, Method::GET, target, headers).await
}

async fn list(api: &TestApi, headers: &[(&str, &str)]) -> Answer {
    list_at(api, "/api/projects", headers).await
}

/// The headers of a request from the page at `origin`, and more of the test's choosing.
fn from_page<'a>(origin: &'a str, api_headers: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
    std::iter::once((ORIGIN, origin))
        .chain(api_headers.iter().copied())
        .collect()
}

/// The headers of a request from a page on another machine, and more of the test's choosing.
fn from_a_far_page<'a>(api_headers: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
    from_page(FOREIGN_ORIGIN, api_headers)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_loopback_request_that_names_no_page_is_trusted() {
    let api = TestApi::start().await;

    let answer = list(&api, &[]).await;
    assert_json(&answer, 200, &json!({ "projects": [] }));
    assert_calls(&api.harness.calls, &[("project.list", json!({}))]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_loopback_request_from_a_page_on_this_machine_is_trusted() {
    let api = TestApi::start().await;
    let pages: [Vec<(&str, &str)>; 10] = [
        vec![(ORIGIN, "http://localhost:3000")],
        vec![(ORIGIN, "http://127.0.0.1:5173/")],
        vec![(ORIGIN, "http://0.0.0.0:8080")],
        vec![(ORIGIN, "HTTPS://LOCALHOST")],
        // Not the address of any page, and so of none on another host.
        vec![(ORIGIN, "null")],
        vec![(ORIGIN, "file:///")],
        vec![("referer", "http://localhost:3000/chat")],
        vec![("referer", "http://127.0.0.1:5173/chat?a=1")],
        vec![("referer", "about:client")],
        vec![
            (ORIGIN, "http://localhost:3000"),
            ("referer", "http://127.0.0.1:5173/chat"),
        ],
    ];

    for headers in &pages {
        let answer = list(&api, headers).await;
        assert_eq!(answer.status, 200, "with {headers:?}: {}", answer.text());
    }
    assert_eq!(api.harness.calls.named("project.list").len(), pages.len());
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_loopback_request_from_a_page_on_another_host_is_denied() {
    let api = TestApi::start().await;
    let pages: [&[(&str, &str)]; 5] = [
        &[(ORIGIN, FOREIGN_ORIGIN)],
        &[(ORIGIN, "http://example.com")],
        &[("referer", "http://192.168.1.20:3000/chat")],
        // One far page among the two headers is one too many.
        &[
            (ORIGIN, "http://localhost:3000"),
            ("referer", "http://example.com/chat"),
        ],
        // A URL's hostname keeps an IPv6 address in its brackets, so `::1` is none of the four.
        &[(ORIGIN, "http://[::1]:3000")],
    ];
    let requests: [(Method, &str); 5] = [
        (Method::GET, "/api/projects"),
        (Method::GET, "/API/PROJECTS/app/status"),
        (Method::POST, "/api/ai/chat"),
        // The check comes before the routers, so it is asked for a path no route has.
        (Method::POST, "/api/system/anything"),
        (Method::PUT, "/api/projects/app/files/src/a.ts"),
    ];

    for headers in &pages {
        for (method, target) in &requests {
            let answer = ask(&api, method.clone(), target, headers).await;
            assert_error(&answer, 403, DENIED);
        }
    }
    // Nobody was asked anything: the check is the interface's own.
    assert!(api.harness.calls.is_empty());
    assert!(api.host.calls.is_empty());

    // A path that only looks like the prefix is not behind the check, and is a 404.
    for target in [
        "/api/projectsx",
        "/api/projects.json",
        "/api/systemx/status",
    ] {
        let answer = ask(&api, Method::GET, target, &from_a_far_page(&[])).await;
        assert_not_found(&answer, &format!("GET {target}"));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_token_admits_a_request_from_any_page_however_it_is_presented() {
    let api = TestApi::start().await;
    let bearer = format!("Bearer {TOKEN}");
    let presented: [Vec<(&str, &str)>; 2] = [
        vec![(LAN_AUTH_HEADER_NAME, TOKEN)],
        vec![("authorization", bearer.as_str())],
    ];

    for origin in [FOREIGN_ORIGIN, "http://example.com", "http://[::1]:3000"] {
        for token in &presented {
            let answer = list(&api, &from_page(origin, token)).await;
            assert_json_in(
                &answer,
                200,
                &json!({ "projects": [] }),
                &format!("from `{origin}`"),
            );
        }
    }

    // In the query string, among other parameters, with space around it.
    let target = format!("/api/projects?a=1&{LAN_AUTH_QUERY_PARAM}=%20{TOKEN}%20&b=2");
    let answer = list_at(&api, &target, &from_a_far_page(&[])).await;
    assert_json(&answer, 200, &json!({ "projects": [] }));

    // In a cookie, among other cookies.
    let cookies = format!("theme=dark; {LAN_AUTH_COOKIE_NAME}={TOKEN}; other=x");
    let answer = list(&api, &from_a_far_page(&[("cookie", cookies.as_str())])).await;
    assert_json(&answer, 200, &json!({ "projects": [] }));
    // Three pages, each by the header and by the Bearer scheme, and then the query and
    // the cookie once: eight requests, and a list asked of the harness for each.
    assert_eq!(api.harness.calls.named("project.list").len(), 8);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_token_is_read_the_way_the_typescript_server_read_it() {
    let api = TestApi::start().await;
    let spaced_header = format!("  {TOKEN}\t");
    let spaced_bearer = format!("  bEaReR   {TOKEN}   ");
    let glued = format!("Bearer{TOKEN}");
    let basic = format!("Basic {TOKEN}");
    let longer = format!("{TOKEN}0");
    let shorter = TOKEN[..TOKEN.len() - 1].to_owned();
    let encoded = format!("%30{}", &TOKEN[1..]);
    let cookie_encoded = format!("other=x; {LAN_AUTH_COOKIE_NAME} = {encoded}; last=y");
    let cookie_last = format!("{LAN_AUTH_COOKIE_NAME}=wrong; {LAN_AUTH_COOKIE_NAME}={TOKEN}");
    let cookie_first = format!("{LAN_AUTH_COOKIE_NAME}={TOKEN}; {LAN_AUTH_COOKIE_NAME}=wrong");
    let empty_cookie = format!("{LAN_AUTH_COOKIE_NAME}=  ");
    let twice = format!("/api/projects?{LAN_AUTH_QUERY_PARAM}=x&{LAN_AUTH_QUERY_PARAM}={TOKEN}");

    // What got a request through.
    let let_in: [Attempt; 5] = [
        (
            "a header with space around it",
            "/api/projects",
            vec![(LAN_AUTH_HEADER_NAME, spaced_header.as_str())],
        ),
        (
            "a Bearer token in any case, with any space",
            "/api/projects",
            vec![("authorization", spaced_bearer.as_str())],
        ),
        (
            "a query value with space around it",
            &format!("/api/projects?{LAN_AUTH_QUERY_PARAM}=%20{TOKEN}%20"),
            vec![],
        ),
        (
            "a cookie whose value was percent-encoded",
            "/api/projects",
            vec![("cookie", cookie_encoded.as_str())],
        ),
        (
            "the last of two cookies of that name",
            "/api/projects",
            vec![("cookie", cookie_last.as_str())],
        ),
    ];
    for (what, target, extra) in &let_in {
        let answer = list_at(&api, target, &from_a_far_page(extra)).await;
        assert_eq!(answer.status, 200, "{what}: {}", answer.text());
    }

    // What did not.
    let refused: [Attempt; 7] = [
        (
            "a Bearer token glued to its scheme",
            "/api/projects",
            vec![("authorization", glued.as_str())],
        ),
        (
            "another scheme",
            "/api/projects",
            vec![("authorization", basic.as_str())],
        ),
        (
            "a token with one byte more",
            "/api/projects",
            vec![(LAN_AUTH_HEADER_NAME, longer.as_str())],
        ),
        (
            "a token with one byte fewer",
            "/api/projects",
            vec![(LAN_AUTH_HEADER_NAME, shorter.as_str())],
        ),
        (
            "an empty header",
            "/api/projects",
            vec![(LAN_AUTH_HEADER_NAME, "")],
        ),
        (
            "an empty cookie",
            "/api/projects",
            vec![("cookie", empty_cookie.as_str())],
        ),
        (
            "the first of two cookies of that name, when it is the wrong one",
            "/api/projects",
            vec![("cookie", cookie_first.as_str())],
        ),
    ];
    for (what, target, extra) in &refused {
        let answer = list_at(&api, target, &from_a_far_page(extra)).await;
        assert_error(&answer, 403, DENIED);
        assert_eq!(answer.status, 403, "{what}");
    }
    // A query parameter that came twice is an array, not a string, and so is no token.
    let answer = list_at(&api, &twice, &from_a_far_page(&[])).await;
    assert_error(&answer, 403, DENIED);

    assert_eq!(api.harness.calls.named("project.list").len(), let_in.len());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wrong_token_is_denied_and_one_right_one_anywhere_is_enough() {
    let api = TestApi::start().await;
    let wrong = "f".repeat(48);
    let bearer = format!("Bearer {wrong}");
    let cookie = format!("{LAN_AUTH_COOKIE_NAME}={wrong}");
    let query = format!("/api/projects?{LAN_AUTH_QUERY_PARAM}={wrong}");

    // A wrong token in each of the four places.
    for extra in [
        vec![(LAN_AUTH_HEADER_NAME, wrong.as_str())],
        vec![("authorization", bearer.as_str())],
        vec![("cookie", cookie.as_str())],
        // Not a token at all.
        vec![("cookie", "theme=dark")],
    ] {
        let answer = list(&api, &from_a_far_page(&extra)).await;
        assert_error(&answer, 403, DENIED);
    }
    let answer = list_at(&api, &query, &from_a_far_page(&[])).await;
    assert_error(&answer, 403, DENIED);

    // The right one anywhere, with wrong ones everywhere else.
    let right_bearer = format!("Bearer {TOKEN}");
    let right_cookie = format!("{LAN_AUTH_COOKIE_NAME}={TOKEN}");
    let mixed: [Vec<(&str, &str)>; 3] = [
        vec![
            (LAN_AUTH_HEADER_NAME, wrong.as_str()),
            ("cookie", right_cookie.as_str()),
        ],
        vec![
            ("authorization", right_bearer.as_str()),
            ("cookie", cookie.as_str()),
        ],
        vec![(LAN_AUTH_HEADER_NAME, TOKEN)],
    ];
    for extra in &mixed {
        let answer = list(&api, &from_a_far_page(extra)).await;
        assert_json(&answer, 200, &json!({ "projects": [] }));
    }
    let answer = list_at(&api, &query, &from_a_far_page(&mixed[2])).await;
    assert_json(&answer, 200, &json!({ "projects": [] }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_paths_the_typescript_server_left_open_are_still_open() {
    let api = TestApi::start().await;
    let far: [(&str, &str); 1] = [(ORIGIN, FOREIGN_ORIGIN)];

    let answer = ask(&api, Method::GET, "/api/health", &far).await;
    assert_eq!(answer.status, 200);

    api.host.on(
        request::IM_HANDLE,
        json!({ "status": 200, "body": { "ok": true } }),
    );
    let answer = ask(&api, Method::GET, "/api/im/health", &far).await;
    assert_json(&answer, 200, &json!({ "ok": true }));

    let answer = ask(&api, Method::GET, "/api/resource-proxy", &far).await;
    assert_error(&answer, 400, "Missing url query parameter");
    let answer = ask(
        &api,
        Method::GET,
        "/api/resource-proxy?url=http://10.0.0.1/x",
        &far,
    )
    .await;
    assert_error(&answer, 400, "Invalid or blocked target URL");

    api.harness
        .on("project.status", json!({ "status": "stopped" }));
    let answer = ask(&api, Method::GET, "/tool/app", &far).await;
    assert_error(&answer, 404, "Project app is not running");

    let answer = ask(&api, Method::OPTIONS, "/api/projects/app/start", &far).await;
    assert_status_text(&answer, 200);

    let answer = ask(&api, Method::GET, "/nope", &far).await;
    assert_not_found(&answer, "GET /nope");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cookie_that_does_not_decode_fails_the_request_under_the_protected_prefixes() {
    let api = TestApi::start().await;
    // The right token besides it makes no difference: every cookie is read first.
    let broken = format!("a=1; other=%E0%A4%A; {LAN_AUTH_COOKIE_NAME}={TOKEN}");
    let answer = list(
        &api,
        &from_a_far_page(&[(LAN_AUTH_HEADER_NAME, TOKEN), ("cookie", broken.as_str())]),
    )
    .await;
    assert_page(&answer, 500, "URIError: URI malformed", true);
    assert!(api.harness.calls.is_empty());

    // Elsewhere nobody looks at the cookies.
    let answer = ask(
        &api,
        Method::GET,
        "/api/health",
        &[("cookie", broken.as_str())],
    )
    .await;
    assert_eq!(answer.status, 200);
    let answer = ask(&api, Method::GET, "/nope", &[("cookie", broken.as_str())]).await;
    assert_not_found(&answer, "GET /nope");
}

#[test]
fn a_request_from_another_machine_needs_the_token_even_from_a_local_page() {
    let headers = |names: &[(&'static str, &str)]| {
        let mut map = HeaderMap::new();
        for (name, value) in names {
            map.append(*name, HeaderValue::from_str(value).expect("a header value"));
        }
        map
    };
    let elsewhere: IpAddr = "192.168.1.20".parse().expect("an address");
    let none = headers(&[]);
    let empty = json!({});
    let local_page = headers(&[(ORIGIN, "http://localhost:3000")]);
    let wrong = json!({ LAN_AUTH_QUERY_PARAM: "f".repeat(48) });
    let right = json!({ LAN_AUTH_QUERY_PARAM: TOKEN });
    let token_header = headers(&[(LAN_AUTH_HEADER_NAME, TOKEN)]);

    assert!(!auth::is_trusted(&none, &empty, elsewhere, TOKEN).expect("a verdict"));
    assert!(!auth::is_trusted(&local_page, &empty, elsewhere, TOKEN).expect("a verdict"));
    assert!(!auth::is_trusted(&none, &wrong, elsewhere, TOKEN).expect("a verdict"));
    assert!(auth::is_trusted(&none, &right, elsewhere, TOKEN).expect("a verdict"));
    assert!(auth::is_trusted(&token_header, &empty, elsewhere, TOKEN).expect("a verdict"));

    // This machine, as the TypeScript server spelled it: exactly `127.0.0.1`, `::1`, and
    // the first with Node's `::ffff:` in front. `127.0.0.2` is another machine here.
    let here: IpAddr = "127.0.0.1".parse().expect("an address");
    let mapped: IpAddr = "::ffff:127.0.0.1".parse().expect("an address");
    let six: IpAddr = "::1".parse().expect("an address");
    let other: IpAddr = "127.0.0.2".parse().expect("an address");
    let far_page = headers(&[(ORIGIN, FOREIGN_ORIGIN)]);
    for trusted in [here, mapped, six] {
        assert!(auth::is_trusted(&none, &empty, trusted, TOKEN).expect("a verdict"));
        assert!(!auth::is_trusted(&far_page, &empty, trusted, TOKEN).expect("a verdict"));
    }
    assert!(!auth::is_trusted(&none, &empty, other, TOKEN).expect("a verdict"));

    // A cookie that does not decode is an error wherever the cookies are read. A request
    // from this machine that names no far page was let through before any was.
    let broken = headers(&[("cookie", "a=%E0%A4%A")]);
    assert_eq!(auth::is_trusted(&broken, &empty, here, TOKEN), Ok(true));
    assert_eq!(
        auth::is_trusted(&broken, &empty, elsewhere, TOKEN),
        Err(auth::AuthError::UndecodableCookie)
    );
}
