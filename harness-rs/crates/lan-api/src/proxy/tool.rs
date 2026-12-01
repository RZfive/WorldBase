//! `/tool/:projectId`: the pages of a project that is running. The project's own server
//! listens on the loopback address; this finds its port and forwards everything to it.
//!
//! What is forwarded and what is given back follow `http-proxy`, which stood here before:
//! every header of the request but `Host`, every header of the answer, the body as it
//! arrives.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Version};
use axum::response::Response;
use bytes::Bytes;
use regex::Regex;
use serde_json::{json, Value};
use url::Url;

use crate::dispatch::{error, App, Req};
use crate::proxy::{joined, resource::carries_body};
use crate::respond;
use crate::routing::{self, Seg};
use crate::{qs, LAN_AUTH_COOKIE_NAME};

/// `Keep-Alive`, which the `http` crate has no name for.
const KEEP_ALIVE: header::HeaderName = header::HeaderName::from_static("keep-alive");

/// The headers that belong to one connection and are not the project's business, or that
/// speak for a body which is not forwarded exactly as it came.
const KEPT_BACK: [header::HeaderName; 7] = [
    header::HOST,
    header::CONNECTION,
    header::EXPECT,
    KEEP_ALIVE,
    header::TE,
    header::TRAILER,
    header::UPGRADE,
];

/// The headers that say how a body is framed or compressed. They are passed on only when
/// the body is passed on as it came.
const FRAMING: [header::HeaderName; 3] = [
    header::CONTENT_LENGTH,
    header::TRANSFER_ENCODING,
    header::CONTENT_ENCODING,
];

/// `app.use('/tool/:projectId', ...)`: every method, `/tool/<id>` and everything below it.
/// `unparsed` is the body's stream when no body parser claimed the body; it is taken only
/// when the request really is forwarded, so that whatever is left can be read elsewhere.
pub(crate) async fn route(
    app: &Arc<App>,
    req: &Req,
    unparsed: &mut Option<Body>,
) -> Option<Response> {
    let captures = routing::match_head(&req.path, &[Seg::Fixed("tool"), Seg::Param])?;
    // The pattern has one parameter, so there is exactly one capture.
    let &project = captures.first()?;
    let Some(project_id) = qs::decode_uri_component(project) else {
        return Some(routing::bad_param(project));
    };
    Some(forward(app, req, unparsed, &project_id).await)
}

async fn forward(
    app: &Arc<App>,
    req: &Req,
    unparsed: &mut Option<Body>,
    project_id: &str,
) -> Response {
    // Which projects run, and on which port, is the harness's business.
    let status = match app
        .call("project.status", json!({ "projectId": project_id }))
        .await
    {
        Ok(status) => status,
        Err(message) => {
            let message = if message.is_empty() {
                format!("Unable to resolve {project_id} runtime")
            } else {
                message
            };
            return error(StatusCode::BAD_GATEWAY, &message);
        }
    };
    let Some(port) = port_of(&status) else {
        return error(
            StatusCode::NOT_FOUND,
            &format!("Project {project_id} is not running"),
        );
    };

    // A project page uses this cookie for its own calls into the API.
    let cookie = HeaderValue::from_str(&format!(
        "{LAN_AUTH_COOKIE_NAME}={}; Path=/; HttpOnly; SameSite=Lax",
        encode_uri_component(&req.token)
    ))
    .ok();

    let rewritten = match rewrite(&req.original_url, project_id) {
        Ok(rewritten) => rewritten,
        Err(failure) => return error(StatusCode::BAD_GATEWAY, &failure.to_string()),
    };
    let Some(url) = upstream_url(port, &rewritten) else {
        return proxy_error(req, &rewritten, StatusCode::INTERNAL_SERVER_ERROR, cookie);
    };
    let request = build_request(app, req, unparsed.take(), port, url);
    match request.send().await {
        Ok(upstream) => answer(upstream, req, cookie),
        // The client's own body was no HTTP body. The project's server never got to answer:
        // Node answered this itself, before any handler could.
        Err(failure) if crate::body::malformed_body(&failure) => {
            respond::bare(StatusCode::BAD_REQUEST)
        }
        Err(failure) => proxy_error(req, &rewritten, status_for(&failure), cookie),
    }
}

/// The port `project.status` reported, when it is one a server can listen on. Anything
/// else, a missing one included, counts as "not running".
fn port_of(status: &Value) -> Option<u16> {
    let port = status.as_object()?.get("port")?.as_f64()?;
    (port != 0.0 && port.fract() == 0.0 && (1.0..=65535.0).contains(&port)).then_some(port as u16)
}

/// `encodeURIComponent`.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// http-proxy-middleware's rewrite, as the TypeScript server configured it: `^/tool/<id>`
/// taken off the original URL when a regular expression made from the decoded project id
/// matches it. That one is case-sensitive and takes the id as pattern text, so an id that
/// arrived percent-encoded, or spelled with another case, stays in the path.
fn rewrite(original_url: &str, project_id: &str) -> Result<String, regex::Error> {
    let pattern = Regex::new(&format!("^/tool/{project_id}"))?;
    Ok(pattern.replace(original_url, "").into_owned())
}

fn upstream_url(port: u16, rewritten: &str) -> Option<Url> {
    // The URL is put together part by part, and only the path goes through the parser's
    // hands. One thing it does there that nothing on the way did before: `.` and `..`
    // are resolved. No client that follows the rules sends such a path.
    let mut url = Url::parse(&format!("http://127.0.0.1:{port}/")).ok()?;
    let (path, query) = upstream_parts(rewritten);
    url.set_path(&path);
    url.set_query(query.as_deref());
    Some(url)
}

/// The path and the query http-proxy asked the project's server for: Node's `url.parse` of
/// the rewritten URL, reduced to what it does with a path, and its own `urlJoin` onto the
/// target's `/`.
fn upstream_parts(rewritten: &str) -> (String, Option<String>) {
    // Everything from the first `#` is a fragment, and a back slash is a slash up to the
    // query string.
    let before_fragment = rewritten.split('#').next().unwrap_or("");
    let (path, query) = match before_fragment.split_once('?') {
        Some((path, query)) => (path.replace('\\', "/"), Some(query.to_owned())),
        None => (before_fragment.replace('\\', "/"), None),
    };

    // `urlJoin('/', path)`: the target's own path is `/`, the two are joined with one
    // more slash, and every run of slashes is then made one, the protocol's included, which
    // is repaired right after.
    let path = if path.is_empty() {
        "/".to_owned()
    } else {
        collapse_slashes(&format!("/{path}"))
            .replacen("http:/", "http://", 1)
            .replacen("https:/", "https://", 1)
    };
    (path, query)
}

/// Every run of slashes as one.
fn collapse_slashes(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut previous_slash = false;
    for character in path.chars() {
        if character == '/' {
            if previous_slash {
                continue;
            }
            previous_slash = true;
        } else {
            previous_slash = false;
        }
        out.push(character);
    }
    out
}

/// The request as the project's server gets it.
fn build_request(
    app: &Arc<App>,
    req: &Req,
    unparsed: Option<Body>,
    port: u16,
    url: Url,
) -> reqwest::RequestBuilder {
    // A body a parser has read is forwarded as what it read, decoded; one nobody claimed
    // as the stream it still is.
    let parsed = req.body.raw.clone();
    let stream = if parsed.is_some() { None } else { unparsed };
    let as_it_came = parsed.is_none() && stream.is_some();
    // A body is announced by a length, zero aside, or by a chunked encoding. Nothing
    // announced one: there is none, and what is left of the stream says nothing else.
    let announced = req.headers.contains_key(header::TRANSFER_ENCODING)
        || content_length(&req.headers).is_some_and(|length| length > 0);
    let streamed = stream.filter(|_| announced);

    // Each name once, its repeats joined the way Node had them in `req.headers`.
    let mut names: Vec<&header::HeaderName> = Vec::new();
    for name in req.headers.keys() {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let mut headers = HeaderMap::new();
    for name in names {
        let hop_by_hop = name.as_str().starts_with("proxy-") || KEPT_BACK.contains(name);
        let framing = FRAMING.contains(name) && !as_it_came;
        if hop_by_hop || framing {
            continue;
        }
        if let Some(value) = joined(&req.headers, name) {
            headers.append(name, value);
        }
    }
    // `changeOrigin`: the project's server sees a request for itself, on a connection
    // that is not kept for a second one.
    let host = HeaderValue::from_str(&host_value(port))
        .unwrap_or_else(|_| HeaderValue::from_static("127.0.0.1"));
    headers.insert(header::HOST, host);
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    // No body came and none was announced: Node wrote a length of zero for a method that has
    // a body, and http-proxy for a `DELETE`; a `GET` or a `HEAD` got no length at all.
    let announces_body = headers.contains_key(header::CONTENT_LENGTH)
        || headers.contains_key(header::TRANSFER_ENCODING);
    let has_body_by_default = matches!(
        req.method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    if parsed.is_none() && streamed.is_none() && !announces_body && has_body_by_default {
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
    }

    let body = if let Some(parsed) = parsed {
        reqwest::Body::from(parsed)
    } else if let Some(stream) = streamed {
        reqwest::Body::wrap_stream(stream.into_data_stream())
    } else {
        reqwest::Body::from(Bytes::new())
    };
    app.tool_client()
        .request(req.method.clone(), url)
        .headers(headers)
        .body(body)
}

fn host_value(port: u16) -> String {
    // Port 80 is the default, so the URL parser did not write it into the target's host.
    if port == 80 {
        "127.0.0.1".to_owned()
    } else {
        format!("127.0.0.1:{port}")
    }
}

/// The request's `Content-Length`, when it is a number.
fn content_length(headers: &HeaderMap) -> Option<u64> {
    headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse().ok())
}

/// The project's answer as the client gets it. The headers set before the answer came
/// (CORS, the LAN cookie) stay unless the answer has one of the same name.
fn answer(upstream: reqwest::Response, req: &Req, cookie: Option<HeaderValue>) -> Response {
    let status = upstream.status();
    let with_body = carries_body(status);

    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    // hyper keeps a status phrase of the project's own making in an extension.
    if let Some(reason) = upstream.extensions().get::<hyper::ext::ReasonPhrase>() {
        response.extensions_mut().insert(reason.clone());
    }
    {
        let headers = response.headers_mut();
        respond::add_cors(headers);
        if let Some(cookie) = cookie {
            headers.append(header::SET_COOKIE, cookie);
        }
        for name in upstream.headers().keys() {
            // The body is framed anew on this side; a length without a body is not one.
            if name == header::TRANSFER_ENCODING
                || (name == header::CONTENT_LENGTH && !with_body && req.method != Method::HEAD)
            {
                continue;
            }
            let values = upstream.headers().get_all(name);
            headers.remove(name);
            for value in values {
                headers.append(name, value.clone());
            }
        }
        // `setConnection`: an HTTP/1.0 answer gets the client's own `Connection`, or
        // `close`; an HTTP/1.1 answer that came without one gets the client's, or
        // `keep-alive`.
        let client_connection = joined(&req.headers, &header::CONNECTION);
        if req.version == Version::HTTP_10 {
            headers.insert(
                header::CONNECTION,
                client_connection.unwrap_or_else(|| HeaderValue::from_static("close")),
            );
        } else if !headers.contains_key(header::CONNECTION) {
            headers.insert(
                header::CONNECTION,
                client_connection.unwrap_or_else(|| HeaderValue::from_static("keep-alive")),
            );
        }
    }

    if with_body && req.method != Method::HEAD {
        *response.body_mut() = Body::from_stream(upstream.bytes_stream());
    }
    response
}

/// The status http-proxy-middleware's error handler chose for a failed exchange: 504 for
/// a project server that could not be reached in time, or that went away before its
/// answer was whole; 502 for one that was heard from and said something that is not
/// HTTP; 500 for anything else.
fn status_for(failure: &reqwest::Error) -> StatusCode {
    if failure.is_connect() || failure.is_timeout() {
        return StatusCode::GATEWAY_TIMEOUT;
    }
    let Some(error) = hyper_error(failure) else {
        return StatusCode::INTERNAL_SERVER_ERROR;
    };
    if error.is_body_write_aborted() {
        // The request's own body stopped being sent: the client's doing, not the answer's.
        StatusCode::INTERNAL_SERVER_ERROR
    } else if not_http(error) {
        StatusCode::BAD_GATEWAY
    } else if error.is_canceled() || error.is_incomplete_message() {
        // The connection was closed before an answer began, or inside its head, which
        // cannot be told apart from here.
        StatusCode::GATEWAY_TIMEOUT
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

/// Whether the project's server was heard from and what it said was no HTTP answer: a
/// message head that could not be read, or words that came before any request did. The
/// client reports the latter as an exchange given up on, with that as the reason behind it.
fn not_http(error: &hyper::Error) -> bool {
    if error.is_parse() {
        return true;
    }
    // `hyper` has no way to ask for this kind of failure but by its words.
    error.is_canceled()
        && std::error::Error::source(error)
            .is_some_and(|cause| cause.to_string() == "received unexpected message from connection")
}

/// The hyper error behind a failure of the exchange, if there is one.
fn hyper_error(failure: &reqwest::Error) -> Option<&hyper::Error> {
    let mut source = std::error::Error::source(failure);
    loop {
        match source {
            Some(error) => match error.downcast_ref::<hyper::Error>() {
                found @ Some(_) => return found,
                None => source = error.source(),
            },
            None => return None,
        }
    }
}

/// The page http-proxy-middleware sent when the exchange failed: the status, the headers
/// set so far, and one line that says which request it was. No content type, as before.
fn proxy_error(
    req: &Req,
    rewritten: &str,
    status: StatusCode,
    cookie: Option<HeaderValue>,
) -> Response {
    let host = req
        .headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("undefined");
    let mut response = Response::new(Body::from(format!(
        "Error occurred while trying to proxy: {host}{rewritten}"
    )));
    *response.status_mut() = status;
    respond::add_cors(response.headers_mut());
    if let Some(cookie) = cookie {
        response.headers_mut().append(header::SET_COOKIE, cookie);
    }
    response
}
