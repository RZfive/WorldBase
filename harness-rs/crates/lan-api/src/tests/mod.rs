//! Tests for the crate. Every server started here listens on `127.0.0.1` with an ephemeral port
//! and talks only to other servers this test run started.

mod auth;
mod body;
mod cors;
mod decoded_answers;
mod inflating;
mod lifecycle;
mod not_a_page;
mod qs_cases;
mod redirects;
mod resource_proxy;
mod routes_ai;
mod routes_health;
mod routes_im;
mod routes_projects;
mod routes_system;
mod routing_http;
mod slow_answers;
mod stalls;
mod support;
mod tool_proxy;

use super::qs;

#[test]
fn qs_parity() {
    // Compared as parsed values after the same round trip on both sides: JavaScript keeps keys in
    // insertion order, serde_json sorts them, and no client can tell the difference.
    for &(input, query_expected, form_expected) in qs_cases::CASES {
        let query = qs::parse(input, qs::QUERY).unwrap_or_default();
        assert_eq!(
            text(&query),
            text(&parse(query_expected)),
            "query parser on {input:?}"
        );

        let parameters = input.bytes().filter(|&byte| byte == b'&').count();
        let form = qs::parse(input, qs::form(parameters));
        if form_expected == "!" {
            assert_eq!(form, Err(qs::DepthExceeded), "form parser on {input:?}");
        } else {
            assert_eq!(
                text(&form.unwrap_or_default()),
                text(&parse(form_expected)),
                "form parser on {input:?}"
            );
        }
    }
}

fn parse(json: &str) -> serde_json::Value {
    serde_json::from_str(json).unwrap_or(serde_json::Value::Null)
}

/// Sorts object keys the way serde_json does, so recorded JSON can be compared as text.
fn text(value: &serde_json::Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

#[test]
fn qs_counts_parameters_up_to_the_limit() {
    assert_eq!(qs::count_parameters("a=1", 1000), Some(0));
    assert_eq!(qs::count_parameters("a=1&b=2&&c=3", 1000), Some(3));
    assert_eq!(
        qs::count_parameters("&".repeat(999).as_str(), 1000),
        Some(999)
    );
    assert_eq!(qs::count_parameters("&".repeat(1000).as_str(), 1000), None);
}

#[test]
fn qs_decodes_like_decode_uri_component() {
    assert_eq!(
        qs::decode_uri_component("a%20b+c").as_deref(),
        Some("a b+c")
    );
    assert_eq!(qs::decode_uri_component("%E4%B8%AD").as_deref(), Some("中"));
    // Broken escapes and broken UTF-8 are rejected; `decode` then keeps the input as it is.
    assert_eq!(qs::decode_uri_component("%E0%A4%A"), None);
    assert_eq!(qs::decode_uri_component("%zz"), None);
    assert_eq!(qs::decode_uri_component("%"), None);
    assert_eq!(qs::decode("a=%E0%A4%A"), "a=%E0%A4%A");
    assert_eq!(qs::decode("a+b=c+d"), "a b=c d");
}
