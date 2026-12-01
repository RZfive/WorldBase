//! Request-body parsing with body-parser's rules: which content types are parsed, how large
//! they may be, which charsets and encodings are accepted, and what is left in `req.body`.

use std::io::{BufRead, Read};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, StatusCode};
use bytes::{Bytes, BytesMut};
use encoding_rs::Encoding;
use futures::StreamExt;
use serde_json::{Map, Value};
use tokio::sync::Semaphore;

use crate::{limit, qs, respond};

/// How many compressed bodies are inflated at the same time, at most: request bodies here
/// and answers the resource proxy decodes, one place for each.
///
/// The limits on a body are limits on one body. With a place for every connection
/// (`serve::MAX_CONNECTIONS`), what they added up to was bounded by that number alone: a
/// hundred connections each decoding an answer of 64 MiB on the wire, or each holding a
/// request body of some 30 MiB once read and inflated, and neither needs a token. Four at a
/// time is under 800 MiB for a moment at the worst: on the proxy's side four times (64 MiB
/// on the wire and up to twice 64 MiB once decoded, as the decoded bytes grow by doubling).
/// Two compressed answers at once is rare in normal use, as the proxy asks for uncompressed
/// ones; and inflating is a bounded piece of work on bytes that are already in memory, so
/// a request that has to wait for a place waits briefly.
pub(crate) const MAX_INFLATING: usize = 4;

/// What a body parser made of the body, as the routes see it.
pub(crate) struct RequestBody {
    /// What Express leaves in `req.body`: the parsed document, or `{}` when nothing parsed it.
    pub value: Value,
    /// The bytes a parser read, after decompression. This is `req.rawBody` when it was not empty.
    pub raw: Option<Bytes>,
}

/// The body of a request as read: what a parser made of it, and the stream when no parser
/// claimed it. The stream is not kept in [`RequestBody`] because a stream cannot be shared
/// between threads, and the routes read the rest of the request from several.
pub(crate) struct ReadBody {
    pub body: RequestBody,
    /// The unread stream when no parser claimed the body.
    pub unparsed: Option<Body>,
}

/// A body that was refused, and what had not been read of it.
pub(crate) struct Refused {
    pub error: ParseError,
    /// The rest of the body, not yet read. It is read before the error page goes out, the
    /// way body-parser read the rest of the request first: a client could always finish
    /// sending and then read the page, however much of a too-large body it still had to
    /// send. The reading is not waited for beyond the body's time (`dispatch::BODY_TIMEOUT`):
    /// a client that stops sending gets the page when the time is up, and the connection
    /// ends with it. Nothing is left to read once the body was read in whole or dropped.
    pub rest: Body,
}

impl Refused {
    fn with_rest(error: ParseError, rest: Body) -> Self {
        Self { error, rest }
    }

    /// A refusal for a body that could not be read. The reason is told apart: a body that
    /// was no HTTP body at all got another answer than one that stopped arriving.
    fn unreadable(error: axum::Error) -> Self {
        if malformed_body(&error) {
            Self::with_rest(ParseError::Malformed, Body::empty())
        } else {
            Self::cut_off()
        }
    }

    /// A refusal for a body that stopped arriving: there is nothing left to read.
    pub(crate) fn cut_off() -> Self {
        Self::with_rest(ParseError::Unreadable("aborted"), Body::empty())
    }
}

/// Why a body was refused, with the first line of the page the TypeScript server showed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ParseError {
    /// `PayloadTooLargeError: request entity too large`
    TooLarge,
    /// `PayloadTooLargeError: too many parameters`
    TooManyParameters,
    /// `BadRequestError: The input exceeded the depth`
    DepthExceeded,
    /// `UnsupportedMediaTypeError: unsupported charset "<NAME>"`
    Charset(String),
    /// `UnsupportedMediaTypeError: unsupported content encoding "<name>"`
    Encoding(String),
    /// `SyntaxError: <reason>`, for JSON that is not JSON or not an object or array.
    Json(String),
    /// The body could not be read or decompressed.
    Unreadable(&'static str),
    /// The body was no HTTP body at all: a chunk that did not parse, for instance.
    Malformed,
}

impl ParseError {
    pub(crate) fn into_response(self) -> axum::response::Response {
        let (status, text) = match self {
            Self::TooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "PayloadTooLargeError: request entity too large".to_owned(),
            ),
            Self::TooManyParameters => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "PayloadTooLargeError: too many parameters".to_owned(),
            ),
            Self::DepthExceeded => (
                StatusCode::BAD_REQUEST,
                "BadRequestError: The input exceeded the depth".to_owned(),
            ),
            Self::Charset(charset) => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                format!(
                    "UnsupportedMediaTypeError: unsupported charset \"{}\"",
                    charset.to_uppercase()
                ),
            ),
            Self::Encoding(encoding) => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                format!("UnsupportedMediaTypeError: unsupported content encoding \"{encoding}\""),
            ),
            Self::Json(reason) => (StatusCode::BAD_REQUEST, format!("SyntaxError: {reason}")),
            Self::Unreadable(reason) => (StatusCode::BAD_REQUEST, format!("Error: {reason}")),
            // Node answered this itself, before any handler of the TypeScript server could:
            // the status, the end of the connection, and nothing else.
            Self::Malformed => return respond::bare(StatusCode::BAD_REQUEST),
        };
        respond::error_page(status, &text, false)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Json,
    Form,
    Text,
}

/// A compression that a compressed request body may use.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Compression {
    Gzip,
    Deflate,
}

/// Reads and parses the body the way the three body parsers would, in their order. A body no
/// parser claims is returned unread. `inflating` is where the place is taken that a
/// compressed body is inflated in (see [`MAX_INFLATING`]).
pub(crate) async fn parse(
    headers: &HeaderMap,
    body: Body,
    inflating: Arc<Semaphore>,
) -> Result<ReadBody, Refused> {
    // Without a length or a chunked encoding there is nothing to read, whatever the content type says.
    if !has_body(headers) {
        return Ok(unclaimed(body));
    }

    let media = content_type(headers);
    let kind = match media.essence.as_str() {
        "application/json" => Kind::Json,
        "application/x-www-form-urlencoded" => Kind::Form,
        "application/xml" | "text/xml" | "text/plain" => Kind::Text,
        _ => return Ok(unclaimed(body)),
    };

    let charset = media.charset.unwrap_or_default();
    let default_charset = if charset.is_empty() {
        "utf-8"
    } else {
        charset.as_str()
    };
    // `charset = getCharset(req) || 'utf-8'`: without one the default is UTF-8, which the
    // JSON parser and the form parser each let through. Otherwise JSON accepts the UTF
    // family and a form body must be UTF-8, whatever the body looks like.
    if (kind == Kind::Json && !default_charset.starts_with("utf-"))
        || (kind == Kind::Form && default_charset != "utf-8")
    {
        return Err(refused(
            ParseError::Charset(default_charset.to_owned()),
            body,
        ));
    }

    // body-parser lower-cased the header and handed it to its inflater, which knew three names.
    let compression = match content_encoding(headers).as_str() {
        "identity" => None,
        "gzip" => Some(Compression::Gzip),
        "deflate" => Some(Compression::Deflate),
        other => return Err(refused(ParseError::Encoding(other.to_owned()), body)),
    };

    let limit = match kind {
        Kind::Json => limit::JSON_BODY,
        Kind::Form => limit::URLENCODED_BODY,
        Kind::Text => limit::TEXT_BODY,
    };
    // The limit is on the bytes as parsed, so a compressed body is only measured once
    // inflated. It is read in whole before that (see `inflate`), so what it takes on the
    // wire has a ceiling of its own. A length beyond either is refused before any of the
    // body is read; a body of no known length is measured as it arrives.
    let wire = match compression {
        None => limit,
        Some(_) => compressed_limit(limit),
    };
    if content_length(headers).is_some_and(|length| length > wire as u64) {
        return Err(refused(ParseError::TooLarge, body));
    }

    // Text accepts any charset; the others only the ones above, and only if such a decoder
    // exists at all.
    let encoding = match encoding(default_charset) {
        Some(encoding) => encoding,
        None => {
            let name = if charset.is_empty() {
                default_charset
            } else {
                charset.as_str()
            };
            return Err(refused(ParseError::Charset(name.to_owned()), body));
        }
    };

    let bytes = match compression {
        None => read_limited(body.into_data_stream(), limit).await?,
        Some(compression) => {
            inflate(body.into_data_stream(), compression, limit, inflating).await?
        }
    };

    // The body has been read in full by now, so a refusal from here on leaves nothing over.
    let parsed = {
        let text = encoding.decode(&bytes).0;
        match kind {
            Kind::Json => parse_json(&text),
            Kind::Form => qs::count_parameters(text.as_ref(), PARAMETER_LIMIT)
                // body-parser counts the parameters before it lets qs see the body.
                .ok_or(ParseError::TooManyParameters)
                .and_then(|parameters| {
                    qs::parse(text.as_ref(), qs::form(parameters))
                        .map_err(|_| ParseError::DepthExceeded)
                }),
            Kind::Text => Ok(Value::String(text.into_owned())),
        }
    };
    let value = parsed.map_err(|error| Refused::with_rest(error, Body::empty()))?;

    Ok(ReadBody {
        body: RequestBody {
            value,
            raw: (!bytes.is_empty()).then_some(bytes),
        },
        unparsed: None,
    })
}

/// A body no parser claims: `req.body` is `{}` and the stream is left as it is.
fn unclaimed(body: Body) -> ReadBody {
    ReadBody {
        body: RequestBody {
            value: Value::Object(Map::new()),
            raw: None,
        },
        unparsed: Some(body),
    }
}

fn refused(error: ParseError, rest: Body) -> Refused {
    Refused::with_rest(error, rest)
}

/// Reads a body to the end and throws it away.
pub(crate) async fn discard(body: Body) {
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        if chunk.is_err() {
            return;
        }
    }
}

/// `hasBody`: a length (even zero) or a chunked encoding means there is a body to parse.
fn has_body(headers: &HeaderMap) -> bool {
    headers.contains_key(header::TRANSFER_ENCODING) || content_length(headers).is_some()
}

fn content_length(headers: &HeaderMap) -> Option<u64> {
    headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse().ok())
}

/// `(req.headers['content-encoding'] || 'identity').toLowerCase()`. An unknown name is
/// reported as it is after that, which is why the lowering happens here and once.
fn content_encoding(headers: &HeaderMap) -> String {
    // An empty header counts as none.
    headers
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .unwrap_or("identity")
        .to_ascii_lowercase()
}

struct MediaType {
    essence: String,
    charset: Option<String>,
}

/// The type/subtype of a `Content-Type` and its `charset` parameter, both lowercased. Which
/// parser reads the body only depends on the exact type/subtype, parameters aside.
fn content_type(headers: &HeaderMap) -> MediaType {
    let value = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    // The type ends at a `;` or at whitespace; only what follows a `;` can be a parameter.
    let end = value.find([';', ' ', '\t']).unwrap_or(value.len());
    let parameters = value[end..].strip_prefix(';').unwrap_or("");

    let charset = parameters
        .split(';')
        .filter_map(|parameter| parameter.split_once('='))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("charset"))
        .map(|(_, value)| value.trim().trim_matches('"').to_ascii_lowercase())
        .filter(|value| !value.is_empty());

    MediaType {
        essence: value[..end].trim().to_ascii_lowercase(),
        charset,
    }
}

/// The decoder for a charset. Labels are matched exactly (no surrounding whitespace), like the
/// iconv lookup the TypeScript server relied on.
fn encoding(charset: &str) -> Option<&'static Encoding> {
    if charset.trim() != charset {
        return None;
    }
    Encoding::for_label(charset.as_bytes())
}

/// A body whose first character is not `{` or `[` is refused before it is parsed (body-parser's
/// `strict` mode). Only space, tab, line feed and carriage return count as whitespace here.
fn parse_json(text: &str) -> Result<Value, ParseError> {
    if text.is_empty() {
        return Ok(Value::Object(Map::new()));
    }

    // `index` counts characters, which is also how the JavaScript engine counted positions.
    let index = text
        .chars()
        .take_while(|character| matches!(character, ' ' | '\t' | '\n' | '\r'))
        .count();
    match text.chars().nth(index) {
        Some('{' | '[') => {
            serde_json::from_str(text).map_err(|error| ParseError::Json(error.to_string()))
        }
        Some(character) => Err(strict_violation(text, index, character)),
        None => Err(ParseError::Json("Unexpected end of JSON input".to_owned())),
    }
}

/// The message body-parser made for a strict violation: what the JavaScript engine said about
/// a body of the same shape, which is the offending character and, quoted, either the whole
/// body when it is short or ten characters from there with `...` behind three of the
/// whitespace in front. `index` is where the offending character stands.
fn strict_violation(text: &str, index: usize, character: char) -> ParseError {
    let shown = if text.chars().count() <= 20 {
        text.to_owned()
    } else {
        let position = |character: usize| {
            text.char_indices()
                .nth(character)
                .map_or(text.len(), |(position, _)| position)
        };
        format!(
            "{}...",
            &text[position(index.saturating_sub(3))..position(index + 10)]
        )
    };
    ParseError::Json(format!(
        "Unexpected token '{character}', \"{shown}\" is not valid JSON"
    ))
}

const PARAMETER_LIMIT: usize = 1000;

/// Reads at most `limit` bytes; one byte more is too many. What was not read is given back
/// with the refusal.
async fn read_limited(mut stream: BodyDataStream, limit: usize) -> Result<Bytes, Refused> {
    let mut out = BytesMut::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(Refused::unreadable)?;
        if out.len() + chunk.len() > limit {
            return Err(Refused::with_rest(
                ParseError::TooLarge,
                Body::from_stream(stream),
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out.freeze())
}

/// The chunks of a body as they arrive.
type BodyDataStream = axum::body::BodyDataStream;

/// Inflates a compressed body in two steps. The compressed bytes are read here, on the
/// async side, and counted as they arrive: past [`compressed_limit`] nothing more is read.
/// Only then are they handed to a blocking thread as one whole, to be inflated under the
/// limit on what comes out.
///
/// The thread is given nothing to wait for. It used to be fed the chunks as they arrived,
/// through a channel, and a client that announced a compressed body and stopped sending
/// held one blocking thread for as long as it cared to: on any path, and without a token.
/// The pool of blocking threads is shared with everything else the harness does off its
/// async threads, and once that pool was full, all of it stopped. The thread now does a
/// bounded amount of work on bytes that are already in memory, and when this side is
/// cancelled (the connection went away) it finishes that and stops.
///
/// The place to inflate in is one of [`MAX_INFLATING`], and it is waited for here on the
/// async side, after the compressed bytes are in: the limits are on one body, and with every
/// connection inflating at once they added up to more memory than the harness has. A body
/// waiting here is inside its request's time (`dispatch::BODY_TIMEOUT`), and it holds only
/// its own compressed bytes, which are bounded.
async fn inflate(
    stream: BodyDataStream,
    compression: Compression,
    limit: usize,
    inflating: Arc<Semaphore>,
) -> Result<Bytes, Refused> {
    let compressed = read_limited(stream, compressed_limit(limit)).await?;
    // The semaphore is never closed; a place that cannot be had is not a body to answer.
    let Ok(place) = inflating.acquire_owned().await else {
        return Err(Refused::cut_off());
    };
    let inflated = tokio::task::spawn_blocking(move || {
        // Taken along to the thread, and given back when the thread is done: a request that
        // is cancelled while it waits for the thread gives its place up when its bytes have
        // stopped being inflated, and not before.
        let _place = place;
        inflate_all(compressed, compression, limit)
    })
    .await;
    match inflated {
        Ok(inflated) => inflated.map_err(|error| Refused::with_rest(error, Body::empty())),
        // The blocking thread was cancelled before it could answer.
        Err(_) => Err(Refused::cut_off()),
    }
}

/// The most a compressed body may take on the wire for `limit` bytes once inflated.
///
/// Content that does not compress grows under `gzip` by about a thousandth: five bytes for
/// every block of at most 64 KiB that goes out as it is, and eighteen for the header and
/// the trailer. One sixteenth of the limit is some thirty times that, and the four
/// kilobytes beside it cover a body too small for the share to matter. So no body a client
/// has a reason to send is refused by it: one that compresses is smaller on the wire than
/// once inflated, and one that does not is barely larger. What it stops is a compressed
/// body that is read in without end, as nothing can be known of its size until it is.
pub(crate) fn compressed_limit(limit: usize) -> usize {
    limit + limit / 16 + 4096
}

/// Whether a failure comes from a request body that was no HTTP body at all, a chunk that
/// did not parse for instance. `hyper` keeps the parser's reason behind the kind of failure
/// it wraps it in, wherever in the chain of causes that failure stands. A body that stopped
/// arriving early, or a connection that went away, is not that: their reasons are others.
pub(crate) fn malformed_body(error: &(dyn std::error::Error + 'static)) -> bool {
    use std::error::Error as _;

    let mut cause = Some(error);
    while let Some(error) = cause {
        if let Some(failure) = error.downcast_ref::<hyper::Error>() {
            let reason = failure
                .source()
                .and_then(|reason| reason.downcast_ref::<std::io::Error>());
            if let Some(reason) = reason {
                return matches!(
                    reason.kind(),
                    std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData
                );
            }
        }
        cause = error.source();
    }
    false
}

/// Decompresses a body that is already in memory, stopping as soon as `limit` bytes have
/// come out.
pub(crate) fn inflate_all(
    bytes: impl AsRef<[u8]>,
    compression: Compression,
    limit: usize,
) -> Result<Bytes, ParseError> {
    match compression {
        Compression::Gzip => read_decoder(flate2::read::MultiGzDecoder::new(bytes.as_ref()), limit),
        Compression::Deflate => inflate_deflate(bytes.as_ref(), limit),
    }
}

/// `deflate` bodies arrive with or without the zlib wrapper, and Node's inflater accepts both.
fn inflate_deflate<R>(mut source: R, limit: usize) -> Result<Bytes, ParseError>
where
    R: BufRead,
{
    let mut head = [0u8; 2];
    let used = read_prefix(&mut source, &mut head);
    let source = Prefix { head, used, source };
    let zlib = used == 2
        && head[0] & 0x0f == 8
        && (u16::from(head[0]) << 8 | u16::from(head[1])) % 31 == 0;
    if zlib {
        read_decoder(flate2::read::ZlibDecoder::new(source), limit)
    } else {
        read_decoder(flate2::read::DeflateDecoder::new(source), limit)
    }
}

fn read_prefix(source: &mut impl BufRead, head: &mut [u8; 2]) -> usize {
    let mut used = 0;
    while used < head.len() {
        match source.read(&mut head[used..]) {
            Ok(0) | Err(_) => break,
            Ok(count) => used += count,
        }
    }
    used
}

fn read_decoder(mut decoder: impl Read, limit: usize) -> Result<Bytes, ParseError> {
    let mut out = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = match decoder.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(ParseError::Unreadable(DECOMPRESS)),
        };
        if out.len() + count > limit {
            return Err(ParseError::TooLarge);
        }
        out.extend_from_slice(&buffer[..count]);
    }
    Ok(Bytes::from(out))
}

const DECOMPRESS: &str = "unable to decompress the request body";

/// Puts back the bytes that were read to tell zlib from raw deflate.
struct Prefix<R> {
    head: [u8; 2],
    used: usize,
    source: R,
}

impl<R: BufRead> BufRead for Prefix<R> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        match self.used {
            0 => self.source.fill_buf(),
            _ => Ok(&self.head[..self.used]),
        }
    }

    fn consume(&mut self, amount: usize) {
        if self.used == 0 {
            self.source.consume(amount);
        } else {
            let count = amount.min(self.used);
            self.head.copy_within(count..self.used, 0);
            self.used -= count;
        }
    }
}

// `Read` is what the decompressors ask for; the reader answers it from `BufRead`.
impl<R: BufRead> Read for Prefix<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(out.len());
        out[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}
