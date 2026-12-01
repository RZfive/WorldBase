//! Responses with the status codes, headers and texts of the TypeScript server.

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use serde_json::Value;

/// `Access-Control-Allow-Methods`, as the TypeScript server wrote it.
pub(crate) const ALLOW_METHODS: &str = "GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS";
/// `Access-Control-Allow-Headers`, as the TypeScript server wrote it.
pub(crate) const ALLOW_HEADERS: &str = "Content-Type, Authorization, x-the-world-lan-token";

/// The three CORS headers. The TypeScript server set them before routing, so every response
/// except the body parsers' error pages carries them.
pub(crate) fn add_cors(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(ALLOW_METHODS),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(ALLOW_HEADERS),
    );
}

/// `res.json(value)`.
pub(crate) fn json(status: StatusCode, value: &Value) -> Response {
    // A `Value` always serializes; the fallback only keeps the call free of unwraps.
    let text = serde_json::to_vec(value).unwrap_or_default();
    let mut response = Response::new(Body::from(text));
    *response.status_mut() = status;
    add_cors(response.headers_mut());
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

/// `res.status(status).json({ error })`.
pub(crate) fn error_json(status: StatusCode, message: &str) -> Response {
    json(status, &serde_json::json!({ "error": message }))
}

/// `res.sendStatus(status)`: the status phrase as plain text.
pub(crate) fn send_status(status: StatusCode) -> Response {
    let mut response = Response::new(Body::from(status.canonical_reason().unwrap_or("")));
    *response.status_mut() = status;
    add_cors(response.headers_mut());
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

/// `res.send(text)` with its content type and the CORS headers.
pub(crate) fn send(status: StatusCode, content_type: &str, text: String) -> Option<Response> {
    // A content type a header cannot carry would have thrown in Express, where the
    // host's answer is checked before it gets this far.
    let content_type = HeaderValue::from_str(content_type).ok()?;
    let mut response = Response::new(Body::from(text));
    *response.status_mut() = status;
    add_cors(response.headers_mut());
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, content_type);
    Some(response)
}

/// The answer Node wrote itself for a request that turned out malformed while its body was
/// being read: the status, the end of the connection, and nothing else. No content type and
/// no CORS headers, since none of the TypeScript server's own code had a hand in it.
pub(crate) fn bare(status: StatusCode) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

/// The page finalhandler renders for an error. `cors` is false for the body parsers, which fail
/// before the CORS headers are set.
pub(crate) fn error_page(status: StatusCode, message: &str, cors: bool) -> Response {
    let mut body = escape_html(message)
        .replace('\n', "<br>")
        .replace("  ", " &nbsp;");
    body = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>{body}</pre>\n</body>\n</html>\n"
    );

    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    if cors {
        add_cors(headers);
    }
    response
}

/// The 404 page for a request no route claimed: `Cannot <METHOD> <url>`.
pub(crate) fn not_found(method: &Method, resource: &str) -> Response {
    let message = format!("Cannot {} {}", method, encode_url(resource));
    error_page(StatusCode::NOT_FOUND, &message, true)
}

/// `encodeurl`: the characters a URL is allowed to keep, and `%` only when it starts a valid
/// escape. Everything else is percent-encoded, one UTF-8 byte at a time.
pub(crate) fn encode_url(url: &str) -> String {
    let bytes = url.as_bytes();
    let mut out = String::with_capacity(url.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        let valid_escape = byte == b'%'
            && bytes.get(index + 1).copied().is_some_and(is_hex)
            && bytes.get(index + 2).copied().is_some_and(is_hex);
        if valid_escape || kept(byte) {
            out.push(byte as char);
            index += 1;
        } else {
            // Group the bytes of one character so that they are written in one go.
            let length = utf8_length(byte);
            for encoded in &bytes[index..index + length] {
                out.push_str(&format!("%{encoded:02X}"));
            }
            index += length;
        }
    }
    out
}

/// The characters `encodeurl` leaves alone: letters, digits, and `!#$&'()*+,-./:;=?@_~|`.
/// A `%` is decided by whether it starts a valid escape, never by this.
fn kept(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$&'()*+,-./:;=?@_~|".contains(&byte)
}

fn is_hex(byte: u8) -> bool {
    byte.is_ascii_hexdigit()
}

fn utf8_length(first: u8) -> usize {
    match first {
        0x00..=0x7F => 1,
        0xC0..=0xDF => 2,
        0xE0..=0xEF => 3,
        _ => 4,
    }
}

/// finalhandler's escaping for the text inside `<pre>`.
fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '"' => out.push_str("&quot;"),
            '&' => out.push_str("&amp;"),
            '\'' => out.push_str("&#39;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
    out
}
