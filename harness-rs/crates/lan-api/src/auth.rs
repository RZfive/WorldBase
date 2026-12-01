//! Who may call `/api/projects`, `/api/ai` and `/api/system`. These are the TypeScript server's
//! rules, kept as they were: a request from this machine that does not come from a web page
//! on some other host is trusted, and so is anyone who presents the token.

use std::net::IpAddr;

use axum::http::HeaderMap;
use serde_json::Value;
use url::Url;

use crate::{qs, LAN_AUTH_COOKIE_NAME, LAN_AUTH_HEADER_NAME, LAN_AUTH_QUERY_PARAM};

/// Host names of the pages that count as "this machine" when a loopback request names an origin.
/// `::1` never matches: a URL hostname keeps its brackets around an IPv6 address.
const LOCAL_HOSTS: [&str; 4] = ["localhost", "127.0.0.1", "0.0.0.0", "::1"];

/// Why the auth check could not be completed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AuthError {
    /// A cookie value that is not a valid percent-encoded string. The TypeScript server let this
    /// exception escape into a 500 page.
    UndecodableCookie,
}

/// `true` when the request passes, `false` when it gets the 403.
pub(crate) fn is_trusted(
    headers: &HeaderMap,
    query: &Value,
    peer: IpAddr,
    token: &str,
) -> Result<bool, AuthError> {
    if is_loopback(peer) && has_only_local_origins(headers) {
        return Ok(true);
    }
    presents_token(headers, query, token)
}

/// Loopback as the TypeScript server saw it: `127.0.0.1` or `::1`, once Node's `::ffff:`
/// spelling of an IPv4 address is taken off. The rest of `127.0.0.0/8` is not let in, as
/// it was not then.
fn is_loopback(peer: IpAddr) -> bool {
    match peer {
        IpAddr::V4(address) => address.octets() == [127, 0, 0, 1],
        IpAddr::V6(address) => {
            address
                .to_ipv4_mapped()
                .is_some_and(|mapped| mapped.octets() == [127, 0, 0, 1])
                || address.is_loopback()
        }
    }
}

/// A loopback request is trusted when it names no browser origin, or only local ones. An origin
/// that does not parse (including a repeated header, which Node joins into nonsense) is dropped.
fn has_only_local_origins(headers: &HeaderMap) -> bool {
    let origins: Vec<String> = [("origin", Join::Comma), ("referer", Join::First)]
        .into_iter()
        .filter_map(|(name, join)| header(headers, name, join))
        .filter_map(|value| Url::parse(&value).ok())
        .filter_map(|url| {
            url.host_str()
                .filter(|host| !host.is_empty())
                .map(str::to_owned)
        })
        .collect();

    origins.is_empty()
        || origins
            .iter()
            .all(|host| LOCAL_HOSTS.contains(&host.as_str()))
}

fn presents_token(headers: &HeaderMap, query: &Value, token: &str) -> Result<bool, AuthError> {
    let header_token =
        header(headers, LAN_AUTH_HEADER_NAME, Join::Comma).map(|value| value.trim().to_owned());
    let bearer = header(headers, "authorization", Join::First).and_then(|authorization| {
        let authorization = authorization.trim();
        authorization
            .to_ascii_lowercase()
            .starts_with("bearer ")
            .then(|| authorization["bearer ".len()..].trim().to_owned())
    });
    let query_token =
        qs::flat_string(query, LAN_AUTH_QUERY_PARAM).map(|value| value.trim().to_owned());
    let cookie_token = cookie(headers, LAN_AUTH_COOKIE_NAME)?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());

    // Any one of the four is enough. A token is compared without stopping at the first byte
    // that differs, so that the time taken says nothing about how much of it was right.
    Ok([header_token, bearer, query_token, cookie_token]
        .into_iter()
        .flatten()
        .any(|presented| same_token(&presented, token)))
}

/// Whether two tokens are the same text, read in full whatever the first bytes say.
fn same_token(presented: &str, expected: &str) -> bool {
    let presented = presented.as_bytes();
    let expected = expected.as_bytes();
    let mut difference = u8::from(presented.len() != expected.len());
    for index in 0..presented.len().max(expected.len()) {
        difference |=
            presented.get(index).copied().unwrap_or(0) ^ expected.get(index).copied().unwrap_or(0);
    }
    difference == 0
}

/// The value of one cookie. Every cookie in the header is decoded, as the TypeScript server did,
/// so any undecodable value fails the request, not just the one that was asked for.
fn cookie(headers: &HeaderMap, wanted: &str) -> Result<Option<String>, AuthError> {
    let mut found = None;
    let joined = header(headers, "cookie", Join::Semicolon);
    for part in joined
        .as_deref()
        .into_iter()
        .flat_map(|value| value.split(';'))
    {
        let (name, raw_value) = match part.split_once('=') {
            Some((name, value)) => (name, value),
            None => (part, ""),
        };
        if name.trim().is_empty() {
            continue;
        }
        let decoded =
            qs::decode_uri_component(raw_value.trim()).ok_or(AuthError::UndecodableCookie)?;
        if name.trim() == wanted {
            found = Some(decoded);
        }
    }
    Ok(found)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Join {
    /// Most headers: the values joined with `, `.
    Comma,
    /// Headers of which Node keeps only the first value (`authorization`, `referer`).
    First,
    /// `cookie`: repeated headers joined with `; `.
    Semicolon,
}

/// `req.header(name)`, with repeats joined the way Node joins them. A value that is not
/// text is left out: it can name no page and hold no token.
fn header(headers: &HeaderMap, name: &'static str, join: Join) -> Option<String> {
    let values: Vec<&str> = headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect();
    if values.is_empty() {
        return None;
    }
    let separator = match join {
        Join::Comma => ", ",
        Join::First => return Some(values[0].to_owned()),
        Join::Semicolon => "; ",
    };
    Some(values.join(separator))
}
