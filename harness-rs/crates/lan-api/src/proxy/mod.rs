//! The two proxies: the resource proxy, which fetches a remote resource for a page
//! that cannot fetch it itself, and `/tool`, which serves a running project's pages.
//!
//! What they share is how a request's headers are read, which is how Node had put them
//! into `req.headers` by the time the TypeScript server looked.

pub(crate) mod resource;
pub(crate) mod target;
pub(crate) mod tool;

use axum::http::{header, HeaderMap, HeaderName, HeaderValue};
use bytes::BytesMut;

/// The request headers of which Node kept only the first line when there were more, as
/// the HTTP spec lets a recipient do; every other header had its lines joined.
const FIRST_LINE_ONLY: [HeaderName; 18] = [
    header::AGE,
    header::AUTHORIZATION,
    header::CONTENT_LENGTH,
    header::CONTENT_TYPE,
    header::ETAG,
    header::EXPIRES,
    header::FROM,
    header::HOST,
    header::IF_MODIFIED_SINCE,
    header::IF_UNMODIFIED_SINCE,
    header::LAST_MODIFIED,
    header::LOCATION,
    header::MAX_FORWARDS,
    header::PROXY_AUTHORIZATION,
    header::REFERER,
    header::RETRY_AFTER,
    header::SERVER,
    header::USER_AGENT,
];

/// A request header as Node put it into `req.headers`: the values joined with `, ` (with
/// `; ` for `cookie`), or the first value alone for the names Node kept that way.
pub(crate) fn joined(headers: &HeaderMap, name: &header::HeaderName) -> Option<HeaderValue> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.clone();
    if FIRST_LINE_ONLY.contains(name) {
        return Some(first);
    }
    let mut joined = BytesMut::from(first.as_bytes());
    for value in values {
        joined.extend_from_slice(if name == header::COOKIE { b"; " } else { b", " });
        joined.extend_from_slice(value.as_bytes());
    }
    HeaderValue::from_maybe_shared(joined.freeze()).ok()
}

/// [`joined`] as text. Bytes that are not UTF-8 are read one character each.
pub(crate) fn as_text(headers: &HeaderMap, name: &header::HeaderName) -> Option<String> {
    joined(headers, name).map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
}
