//! The resource proxy. It fetches a resource for a page that runs inside a project and
//! cannot fetch it itself, because the server that has the resource sends no CORS headers.
//!
//! There are two ways to name the resource, a query string (`?url=<address>`) and a path
//! (`/<protocol>/<host>/<resource>`). They differ only in how they say that the target is
//! no good.
//!
//! A redirect is followed here, hop by hop, and not by the client that fetches: every
//! address a redirect leads to goes past the same rule as the address the page asked for,
//! before anything is sent to it.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use bytes::{Bytes, BytesMut};
use futures::StreamExt;
use tokio::sync::Semaphore;
use url::Url;

use crate::body::{self, Compression, ParseError};
use crate::dispatch::{error, App, Req};
use crate::proxy::target::{self, Refused};
use crate::proxy::{self, joined};
use crate::qs;
use crate::respond;
use crate::routes::param;
use crate::routing::{route, Seg};

/// The upstream headers that are passed on. Everything else is left out, `set-cookie`
/// and `location` included. A `content-encoding` goes with an answer that is passed on
/// still compressed (see [`Encoding::Kept`]), and with no other.
const COPIED: [header::HeaderName; 7] = [
    header::CONTENT_TYPE,
    header::CACHE_CONTROL,
    header::ETAG,
    header::LAST_MODIFIED,
    header::EXPIRES,
    header::ACCEPT_RANGES,
    header::CONTENT_RANGE,
];

/// The client headers that are passed on, each with the value it gets when the client sent
/// none: what Node's `fetch` put in their place.
const FORWARDED: [(header::HeaderName, &str); 3] = [
    (header::ACCEPT, "*/*"),
    (header::ACCEPT_LANGUAGE, "*"),
    (header::USER_AGENT, "node"),
];

/// What the handler wrote for a target that is none or is off limits.
const INVALID_TARGET: &str = "Invalid or blocked target URL";

/// What `fetch` reported when the target could not be reached. The reason behind it is
/// only logged, as it was not part of the answer before.
const FETCH_FAILED: &str = "fetch failed";

/// How many redirects one request may be sent on by. `fetch` allowed twenty. Every one of
/// them is an address the page never asked for, so the host settled on ten.
const MAX_REDIRECTS: usize = 10;

/// `Cross-Origin-Resource-Policy`, which the `http` crate has no name for.
const CROSS_ORIGIN_RESOURCE_POLICY: HeaderName =
    HeaderName::from_static("cross-origin-resource-policy");

/// `X-Frame-Options`, which the `http` crate has no name for either.
const X_FRAME_OPTIONS: HeaderName = HeaderName::from_static("x-frame-options");

/// How much of an answer that has to be decoded here the proxy reads and holds.
#[derive(Clone, Copy)]
pub(crate) struct AnswerLimits {
    /// The most it reads of the answer as the target sent it.
    pub wire: usize,
    /// The most it makes of that, once decoded.
    pub decoded: usize,
}

/// The limits the service runs with.
///
/// The proxy is for a subresource of a page that runs in a project: a script, a style
/// sheet, an image, a font. Those are a few megabytes at the most, and one that a target
/// sends compressed although it was asked for the bytes as they are is smaller on the wire
/// than decoded. Sixty-four megabytes is an order of magnitude above anything a page has a
/// reason to fetch this way. What the limits are for is a target that sends a small answer
/// which comes apart into gigabytes: the request needs no token, and it used to make the
/// harness hold the whole of what came apart. Now it holds at most both limits' worth, for
/// as long as the answer is read and decoded, and then answers `502`.
pub(crate) const ANSWER_LIMITS: AnswerLimits = AnswerLimits {
    wire: 64 * 1024 * 1024,
    decoded: 64 * 1024 * 1024,
};

/// `GET /api/resource-proxy` in both of its forms. Express hands a `HEAD` to the `GET`
/// route, so the `HEAD` routes the TypeScript server registered after it never ran: one
/// handler answers both here too, and it always asks the target with a `GET`.
pub(crate) async fn route(app: &Arc<App>, req: &Req) -> Option<Response> {
    route!(
        req,
        &req.path,
        GET,
        [Seg::Fixed("api"), Seg::Fixed("resource-proxy")],
        |_params| { query_form(app, req) }
    );
    route!(
        req,
        &req.path,
        GET,
        [
            Seg::Fixed("api"),
            Seg::Fixed("resource-proxy"),
            Seg::Param,
            Seg::Param
        ],
        |params| path_form(app, req, params, "")
    );
    route!(
        req,
        &req.path,
        GET,
        [
            Seg::Fixed("api"),
            Seg::Fixed("resource-proxy"),
            Seg::Param,
            Seg::Param,
            Seg::Wildcard
        ],
        |params| path_form(app, req, params, param(params, 2))
    );
    None
}

/// `?url=<address>`, which says what is wrong with the target in JSON.
async fn query_form(app: &Arc<App>, req: &Req) -> Response {
    let raw = qs::flat_string(&req.query, "url").unwrap_or("");
    if raw.is_empty() {
        return not_a_page(error(
            StatusCode::BAD_REQUEST,
            "Missing url query parameter",
        ));
    }
    let said = |fetched: Fetched| match fetched {
        Fetched::Answer(Some(response)) => response,
        Fetched::Answer(None) | Fetched::Unreachable => {
            error(StatusCode::BAD_GATEWAY, FETCH_FAILED)
        }
        Fetched::OffLimits => error(StatusCode::BAD_REQUEST, INVALID_TARGET),
    };
    let fetched = judged(target::parse_query_target(raw, app.policy()), app, req).await;
    not_a_page(said(fetched))
}

/// `/<protocol>/<host>[/<resource>]`, which says it with the status alone.
async fn path_form(app: &Arc<App>, req: &Req, params: &[String], resource_path: &str) -> Response {
    let search = search_of(&req.original_url);
    let said = |fetched: Fetched| match fetched {
        Fetched::Answer(Some(response)) => response,
        Fetched::Answer(None) | Fetched::Unreachable => {
            respond::send_status(StatusCode::BAD_GATEWAY)
        }
        Fetched::OffLimits => respond::send_status(StatusCode::BAD_REQUEST),
    };
    let target = target::parse_path_target(
        param(params, 0),
        param(params, 1),
        resource_path,
        &search,
        app.policy(),
    );
    let fetched = judged(target, app, req).await;
    not_a_page(said(fetched))
}

/// An answer of this proxy with the two headers that keep it from being shown as a page.
///
/// The proxy fetches a subresource, never a page: nothing in the app opens one of its
/// answers as a document. A remote page could, though, by naming its own server: an
/// `iframe` or an `object` with the address of the proxy, or a window opened on it, and
/// the target's content would then be a document on this interface's origin. From there
/// its script could ask for `/api/ai/settings` and read the answer, as a request from the
/// loopback address that carries no origin of its own needs no token. So every answer of
/// the proxy says, in two ways, that it is no page:
///
/// - `X-Frame-Options: DENY` keeps it out of a frame.
/// - `Content-Security-Policy: sandbox`, with nothing allowed, leaves a document opened
///   any other way (a top-level window, an `object`, a type the browser sniffs into HTML,
///   XML with a style sheet of its own) without scripts to run.
///
/// Neither header is looked at for a subresource, an image, a script, a style sheet or a
/// `fetch`, so the app's own use of the proxy (subresources of its pages) goes on as
/// before. The refusals of the proxy itself carry them too, so that no answer of it is
/// left out. `Content-Disposition: attachment` was not added: whether it keeps WebKit from
/// loading a subresource sent that way could not be checked, and it is not needed with the
/// two headers here.
fn not_a_page(mut answer: Response) -> Response {
    let headers = answer.headers_mut();
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox"),
    );
    answer
}

/// How the fetch of an address the page asked for ended. An address that is none, or
/// that the rule keeps out, was refused before anything was fetched; one that `fetch`
/// itself refused is said to be one that could not be reached.
async fn judged(target: Result<Url, Refused>, app: &Arc<App>, req: &Req) -> Fetched {
    match target {
        Ok(url) => fetch(app, req, url).await,
        Err(Refused::OffLimits | Refused::NotAnAddress) => Fetched::OffLimits,
        Err(Refused::Unfetchable) => {
            tracing::debug!(
                "lan api: the resource proxy was asked for an address with credentials in it"
            );
            Fetched::Unreachable
        }
    }
}

/// The query string the TypeScript server read off the request: parsed as part of a URL,
/// so it ends at a `#` and is written the way a URL serializes it.
fn search_of(original_url: &str) -> String {
    // `http://localhost` followed by a path and a query is nothing but a valid URL.
    Url::parse(&format!("http://localhost{original_url}"))
        .ok()
        .and_then(|url| url.query().map(|query| format!("?{query}")))
        .unwrap_or_default()
}

/// How a fetch ended.
enum Fetched {
    /// The target answered, and this is what to send for it. `None` when its answer broke
    /// off before it was whole, which is said the way a target that could not be reached is.
    Answer(Option<Response>),
    /// Nothing was fetched, and the page is told its target is no good: the address it
    /// asked for is no address at all, or the target, or the one a redirect led to, is one
    /// the rule keeps out.
    OffLimits,
    /// No target answered, or nothing was fetched for a reason that is not the target's
    /// address being kept out.
    Unreachable,
}

/// Fetches the target, following its redirects, and turns the last answer into the
/// response.
///
/// A redirect is followed only once the address it leads to has been read and found to be
/// one the proxy may fetch from, by the rule the first target went past. So an address on
/// the page's behalf is never asked for a resource unless it passed: neither the one the
/// page named, nor any a server chose to send the request on to.
async fn fetch(app: &Arc<App>, req: &Req, first: Url) -> Fetched {
    let client = app.resource_client();
    let limits = app.answer_limits();
    // Where the answer takes a place to be decoded in, shared with request bodies.
    let inflating = app.inflating();
    let headers = request_headers(&req.headers);
    let mut target = first;
    let mut followed = 0;
    loop {
        let upstream = match client
            .get(target.clone())
            .headers(headers.clone())
            .send()
            .await
        {
            Ok(upstream) => upstream,
            Err(failure) => {
                tracing::debug!(
                    why = unreached(&failure),
                    "lan api: the resource proxy could not reach its target"
                );
                return Fetched::Unreachable;
            }
        };
        if !is_redirect(upstream.status()) {
            return Fetched::Answer(pass_on(req, upstream, limits, inflating).await);
        }
        // A redirect with nowhere to go is an answer like any other.
        let Some(location) = proxy::as_text(upstream.headers(), &header::LOCATION) else {
            return Fetched::Answer(pass_on(req, upstream, limits, inflating).await);
        };
        // The answer of a hop on the way is dropped here, unread. None of it is the page's.
        drop(upstream);
        if followed == MAX_REDIRECTS {
            tracing::debug!("lan api: the resource proxy gave up on a chain of redirects");
            return Fetched::Unreachable;
        }
        // The address is not written to the log: a redirect may carry credentials in it.
        match target::redirect_target(&target, &location, app.policy()) {
            Ok(next) => target = next,
            Err(Refused::OffLimits) => {
                tracing::debug!(
                    "lan api: a redirect leads to an address the resource proxy may not fetch from"
                );
                return Fetched::OffLimits;
            }
            Err(Refused::NotAnAddress) => {
                tracing::debug!("lan api: a redirect leads to no address the proxy fetches from");
                return Fetched::Unreachable;
            }
            Err(Refused::Unfetchable) => {
                tracing::debug!("lan api: a redirect leads to an address with credentials in it");
                return Fetched::Unreachable;
            }
        }
        followed += 1;
    }
}

/// What kept a target from being reached. Only the kind of failure goes into the log:
/// the error's own text names the address that was asked for, query string and all. The
/// kinds are told apart by what `reqwest` says of the failure without saying where.
pub(crate) fn unreached(failure: &reqwest::Error) -> &'static str {
    if failure.is_timeout() {
        "it timed out"
    } else if failure.is_connect() {
        if unresolved(failure) {
            "its address could not be resolved"
        } else {
            "it could not be connected to"
        }
    } else if failure.is_redirect() {
        "a redirect went wrong"
    } else {
        "the request could not be made"
    }
}

/// Whether a failure to connect was a name that resolved to nothing. `reqwest` makes no
/// difference between that and a port nobody listens on, so the connector's own error is
/// looked for in the chain of causes, by the words it starts with: they are the same for
/// every name. Should they change, the failure is logged as one that could not be
/// connected to, which is still true.
fn unresolved(failure: &reqwest::Error) -> bool {
    use std::error::Error as _;

    let mut cause = failure.source();
    while let Some(error) = cause {
        if error.to_string().starts_with("dns error") {
            return true;
        }
        cause = error.source();
    }
    false
}

/// The statuses `fetch` followed: 301, 302, 303, 307 and 308.
fn is_redirect(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

/// The headers every hop is asked with: the four of the page's that name the resource,
/// each with the value Node's `fetch` gave it when the page sent none.
fn request_headers(from: &HeaderMap) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, fallback) in &FORWARDED {
        // An empty header did not count as sent, and the default took its place.
        let value = joined(from, name)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| HeaderValue::from_static(fallback));
        headers.insert(name, value);
    }
    if let Some(range) = joined(from, &header::RANGE) {
        headers.insert(header::RANGE, range);
    }
    // The answer is passed on as the target gives it, so the target is asked for one that
    // needs no undoing here. `gzip` and `deflate` are undone all the same when they come.
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    headers
}

/// What a target's answer says about its compression, and what becomes of it here.
enum Encoding {
    /// Nothing to undo: no encoding, or one that says the bytes are what they are.
    Plain,
    /// Compressed in one of the two ways `fetch` could undo. The answer is read to its
    /// end and decoded, as `fetch` decoded it.
    Decoded(Compression),
    /// Compressed any other way. Nothing here can undo it and a browser can, so the bytes
    /// go on as they are, with the header that says what they are.
    Kept(HeaderValue),
}

/// The encoding of a target's answer, read off its `Content-Encoding`.
fn encoding_of(upstream: &reqwest::Response) -> Encoding {
    let Some(value) = joined(upstream.headers(), &header::CONTENT_ENCODING) else {
        return Encoding::Plain;
    };
    // A name that cannot even be read is one nothing here knows.
    let Ok(text) = value.to_str() else {
        return Encoding::Kept(value);
    };
    match text.trim().to_ascii_lowercase().as_str() {
        "" | "identity" => Encoding::Plain,
        "gzip" => Encoding::Decoded(Compression::Gzip),
        "deflate" => Encoding::Decoded(Compression::Deflate),
        _ => Encoding::Kept(value),
    }
}

/// Turns the target's last answer into the response. `None` when the answer broke off
/// before it was whole, or when it could not be taken apart within `limits`.
async fn pass_on(
    req: &Req,
    upstream: reqwest::Response,
    limits: AnswerLimits,
    inflating: Arc<Semaphore>,
) -> Option<Response> {
    let encoding = encoding_of(&upstream);

    let mut response = Response::new(Body::empty());
    *response.status_mut() = upstream.status();
    {
        let headers = response.headers_mut();
        for name in &COPIED {
            if let Some(value) = joined(upstream.headers(), name) {
                if !value.is_empty() {
                    headers.insert(name, value);
                }
            }
        }
        // Only an answer that goes on compressed says so. One decoded here does not, as
        // the bytes the page gets are not compressed.
        if let Encoding::Kept(value) = &encoding {
            headers.insert(header::CONTENT_ENCODING, value.clone());
        }
        // The CORS headers were set before routing, and the handler then wrote over two of
        // them. The third is what the global middleware left.
        respond::add_cors(headers);
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, OPTIONS"),
        );
        headers.insert(
            CROSS_ORIGIN_RESOURCE_POLICY,
            HeaderValue::from_static("cross-origin"),
        );
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    }

    // The validators that were copied decide whether the client's copy is still good.
    if not_modified(
        req,
        upstream.status(),
        response.headers().get(header::ETAG),
        response.headers().get(header::LAST_MODIFIED),
    ) {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
    }
    if !carries_body(response.status()) {
        // `res.send` on a 204 or a 304: whatever speaks of a body is taken off, and the
        // answer behind a 304 is dropped unread, which closes the connection to the target.
        let headers = response.headers_mut();
        headers.remove(header::CONTENT_TYPE);
        headers.remove(header::CONTENT_LENGTH);
        headers.remove(header::CONTENT_ENCODING);
        return Some(response);
    }

    let body = if let Encoding::Decoded(compression) = encoding {
        // Rare, because the target was asked for an uncompressed answer. The answer is
        // read to its end and decoded, and sent as one whole: its length is that of the
        // decoded bytes, as it was when the whole decoded answer was sent at once, and not
        // the one the target gave.
        let decoded = match collected(upstream, compression, limits, inflating).await {
            Ok(decoded) => decoded,
            Err(NotCollected::TooLarge) => {
                // Said at `warn`, where a stream that does not decode is only noted: a
                // target has no reason to answer with more than this, and one that does
                // makes the harness hold it.
                tracing::warn!(
                    "lan api: the resource proxy was sent a compressed answer past its limit; the answer is not passed on"
                );
                return None;
            }
            Err(NotCollected::Unreadable) => {
                tracing::debug!(
                    "lan api: the resource proxy could not undo the answer's compression"
                );
                return None;
            }
        };
        if req.method == Method::HEAD {
            response
                .headers_mut()
                .insert(header::CONTENT_LENGTH, length_header(decoded.len() as u64)?);
            None
        } else {
            Some(Body::from(decoded))
        }
    } else if req.method == Method::HEAD {
        // The whole answer was fetched before, and only its length reached the client.
        // It is counted instead, so that nothing is held in memory. An answer that goes on
        // compressed is the one exception: the length the target gave is the length of
        // exactly what would have gone on, so that is passed on.
        let length = match &encoding {
            Encoding::Kept(_) => match joined(upstream.headers(), &header::CONTENT_LENGTH) {
                Some(length) => length,
                None => length_header(counted(upstream).await?)?,
            },
            _ => length_header(counted(upstream).await?)?,
        };
        response
            .headers_mut()
            .insert(header::CONTENT_LENGTH, length);
        None
    } else {
        // The answer goes on as it arrives. The length the target gave is the length of
        // what goes on, so it is passed on; without one the answer is sent in chunks.
        if let Some(length) = joined(upstream.headers(), &header::CONTENT_LENGTH) {
            response
                .headers_mut()
                .insert(header::CONTENT_LENGTH, length);
        }
        Some(Body::from_stream(upstream.bytes_stream()))
    };
    if let Some(body) = body {
        *response.body_mut() = body;
    }
    response
        .headers_mut()
        .entry(header::CONTENT_TYPE)
        .or_insert(HeaderValue::from_static("application/octet-stream"));
    Some(response)
}

/// Whether a status code is one an answer may have a body with.
pub(crate) fn carries_body(status: StatusCode) -> bool {
    !(status.is_informational()
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED)
}

/// Express's `req.fresh` for an answer on its way out: `GET` and `HEAD` of a successful
/// answer only, never when the request itself says `Cache-Control: no-cache`, and then by
/// the client's validators against the ones in the answer. It is what turned an answer the
/// client still has into a `304`, since the validators were passed on but the request's
/// own were not.
fn not_modified(
    req: &Req,
    status: StatusCode,
    etag: Option<&HeaderValue>,
    last_modified: Option<&HeaderValue>,
) -> bool {
    if !matches!(req.method, Method::GET | Method::HEAD)
        || !(status.is_success() || status == StatusCode::NOT_MODIFIED)
    {
        return false;
    }
    // An empty header is as good as none; the empty list of tags is no match at all.
    let text = |name: header::HeaderName| {
        joined(&req.headers, &name)
            .and_then(|value| value.to_str().map(str::to_owned).ok())
            .filter(|value| !value.is_empty())
    };
    let modified_since = text(header::IF_MODIFIED_SINCE);
    let none_match = text(header::IF_NONE_MATCH);
    if modified_since.is_none() && none_match.is_none() {
        return false;
    }
    let no_cache = text(header::CACHE_CONTROL)
        .is_some_and(|value| value.split(',').any(|token| token.trim() == "no-cache"));
    if no_cache {
        return false;
    }
    if let Some(none_match) = none_match.filter(|none_match| *none_match != "*") {
        let Some(etag) = etag.and_then(|etag| etag.to_str().ok()) else {
            return false;
        };
        // Weak comparison: the `W/` of either side does not count.
        let matches = none_match.split(',').any(|tag| {
            let tag = tag.trim();
            tag == etag || tag == format!("W/{etag}") || format!("W/{tag}") == etag
        });
        if !matches {
            return false;
        }
    }
    if let Some(modified_since) = modified_since {
        // An answer with no date, or a date that cannot be read, is never fresh.
        let fresh = last_modified
            .and_then(|value| value.to_str().ok())
            .and_then(http_date)
            .zip(http_date(&modified_since))
            .is_some_and(|(last_modified, modified_since)| last_modified <= modified_since);
        if !fresh {
            return false;
        }
    }
    true
}

/// An HTTP date in milliseconds, for the format HTTP requires.
fn http_date(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc2822(value)
        .ok()
        .map(|date| date.timestamp_millis())
}

fn length_header(length: u64) -> Option<HeaderValue> {
    HeaderValue::from_str(&length.to_string()).ok()
}

/// Why an answer that has to be decoded here was not.
enum NotCollected {
    /// Larger than one of the limits: on the wire, or once decoded.
    TooLarge,
    /// Broke off before it was whole, or is not what its `Content-Encoding` says it is.
    Unreadable,
}

/// Reads an answer to its end and decodes it, holding no more of it than `limits` say.
///
/// The answer is read here, on the async side, and counted as it arrives; a target that
/// already says more than the wire limit is not read at all. What was read is decoded on a
/// blocking thread, which stops as soon as the decoded size passes its limit. The thread
/// is given bytes that are already in memory, so it waits for nothing (as `body::inflate`
/// does for a request body).
///
/// Decoding takes one of the `body::MAX_INFLATING` places, which request bodies inflate in
/// as well: the limits are on one answer, and with every connection decoding at once they
/// added up to more memory than the harness has. The place is waited for here, on the async
/// side, once the answer is in; a request waiting for it holds only its own compressed
/// bytes, which are bounded. No timeout of its own covers the waiting: the client's read
/// timeout (`dispatch::READ_TIMEOUT`) is over by then, as nothing more is being read.
/// Inflating is a bounded piece of work, so the wait is short.
async fn collected(
    upstream: reqwest::Response,
    compression: Compression,
    limits: AnswerLimits,
    inflating: Arc<Semaphore>,
) -> Result<Bytes, NotCollected> {
    // Said beforehand by the target, and so known before anything of it is read.
    if upstream
        .content_length()
        .is_some_and(|length| length > limits.wire as u64)
    {
        return Err(NotCollected::TooLarge);
    }
    // Dropping the answer along the way, as the limit does, closes the connection to the
    // target: there is no asking it for the rest.
    let mut stream = upstream.bytes_stream();
    let mut compressed = BytesMut::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| NotCollected::Unreadable)?;
        if compressed.len() + chunk.len() > limits.wire {
            return Err(NotCollected::TooLarge);
        }
        compressed.extend_from_slice(&chunk);
    }
    // The semaphore is never closed; a place that cannot be had is an answer not decoded.
    let Ok(place) = inflating.acquire_owned().await else {
        return Err(NotCollected::Unreadable);
    };
    let decoded = tokio::task::spawn_blocking(move || {
        // Given back when the thread is done, and not when the request is cancelled: the
        // bytes are being inflated until then.
        let _place = place;
        body::inflate_all(compressed.freeze(), compression, limits.decoded)
    })
    .await;
    match decoded {
        Ok(Ok(decoded)) => Ok(decoded),
        Ok(Err(ParseError::TooLarge)) => Err(NotCollected::TooLarge),
        // A stream that does not decode, or a blocking thread that was cancelled.
        Ok(Err(_)) | Err(_) => Err(NotCollected::Unreadable),
    }
}

/// Reads an answer to its end and returns how many bytes it had.
async fn counted(upstream: reqwest::Response) -> Option<u64> {
    let mut stream = upstream.bytes_stream();
    let mut total = 0;
    while let Some(chunk) = stream.next().await {
        total += chunk.ok()?.len() as u64;
    }
    Some(total)
}
