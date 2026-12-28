//! Answers the resource proxy has to decode here: a target that sends its answer
//! compressed although it was asked for the bytes as they are. How much of one the proxy
//! reads and holds, and what the page gets when it is too much.

use std::io::Write as _;
use std::time::Duration;

use flate2::Crc;

use super::support::wire::{RawRequest, Reply, Scripted, Seen, Upstream};
use super::support::*;
use crate::proxy::resource::{AnswerLimits, ANSWER_LIMITS};

const KIB: usize = 1024;

/// A `gzip` member that comes apart into exactly `payload`, with the payload in one block
/// that goes out as it is: `payload.len() + 23` bytes on the wire, and not one fewer. Real
/// compression gives no say in the size on the wire, and the wire limit is tried at a byte.
fn gzip_as_is(payload: &[u8]) -> Vec<u8> {
    assert!(
        payload.len() <= u16::MAX as usize,
        "one block carries at most 64 KiB"
    );
    let length = payload.len() as u16;
    let mut crc = Crc::new();
    crc.update(payload);
    let mut out = Vec::with_capacity(payload.len() + 23);
    // The header, with no flags, no time and no operating system.
    out.extend_from_slice(&[0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0xff]);
    // The one block, final and stored, with its length and that length inverted.
    out.push(0x01);
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&(!length).to_le_bytes());
    out.extend_from_slice(payload);
    // What was said of it, and how long it is.
    out.extend_from_slice(&crc.sum().to_le_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out
}

/// An upstream that answers every request with `body` under `gzip`, whatever `body` is.
async fn gzipped(body: Vec<u8>) -> Upstream {
    upstream_of(
        Reply::new(200)
            .header("content-type", "text/css")
            .header("content-encoding", "gzip")
            .body(body),
    )
    .await
}

/// An upstream that answers every request with `body` under `gzip`, in chunks, so that
/// nothing says its size beforehand.
async fn gzipped_in_chunks(body: Vec<u8>) -> Upstream {
    Upstream::start(move |_: &Seen| {
        Reply::new(200)
            .header("content-type", "text/css")
            .header("content-encoding", "gzip")
            .chunked(body.clone())
    })
    .await
}

/// The answers for an answer the proxy did not decode: the query form's JSON, the path
/// form's status alone, and for a `HEAD` the status alone of each. Never a byte of the
/// answer itself.
async fn assert_refused(api: &TestApi, upstream: &Upstream, context: &str) {
    let answer = api.get(&query_target(upstream, "/a.css")).await;
    assert_eq!(answer.status, 502, "{context}: {}", answer.text());
    assert_error(&answer, 502, "fetch failed");
    let answer = api.get(&path_target(upstream, "/a.css")).await;
    assert_eq!(answer.status, 502, "{context}: {}", answer.text());
    assert_status_text(&answer, 502);
    for target in [
        query_target(upstream, "/a.css"),
        path_target(upstream, "/a.css"),
    ] {
        let answer = api.send(api.client().head(api.url(&target))).await;
        assert_eq!(answer.status, 502, "HEAD, {context}");
        assert!(answer.body.is_empty(), "HEAD, {context}: {}", answer.text());
    }
}

/// The answer of a `HEAD`: the status and the length of the answer a `GET` gets, which is
/// that of the decoded bytes.
async fn assert_head_decoded(api: &TestApi, upstream: &Upstream, decoded: usize) {
    let reply = RawRequest::new(api.port)
        .head(path_target(upstream, "/a.css"))
        .send(false)
        .await;
    assert_eq!(reply.status, 200, "{}", reply.line);
    let length = decoded.to_string();
    assert_eq!(reply.header("content-length"), Some(length.as_str()));
    assert!(reply.body.is_empty());
}

/// The answer as the page gets it: decoded, with the length of the decoded bytes, and
/// nothing that speaks of the ones on the wire.
fn assert_decoded(answer: &Answer, decoded: &[u8], context: &str) {
    assert_eq!(answer.status, 200, "{context}: {}", answer.text());
    assert_eq!(&answer.body[..], decoded, "{context}");
    let length = decoded.len().to_string();
    assert_eq!(
        answer.header("content-length"),
        Some(length.as_str()),
        "{context}: the `content-length` header"
    );
    assert!(answer.header("content-encoding").is_none(), "{context}");
    assert_eq!(answer.header("content-type"), Some("text/css"), "{context}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_compressed_answer_that_comes_apart_past_the_decoded_limit_is_a_502() {
    // Limits small enough for a test to pass: four megabytes on the wire, thirty-two
    // kilobytes once decoded.
    let api = TestApi::decoding(AnswerLimits {
        wire: 4 * 1024 * KIB,
        decoded: 32 * KIB,
    })
    .await;

    // The bomb of the review, to scale: a kilobyte of zeros on the wire that comes apart
    // into a megabyte. `GET` in both forms and `HEAD` alike.
    let bomb = gzipped(gzip(&vec![0u8; 1024 * KIB])).await;
    assert_refused(&api, &bomb, "a megabyte from a kilobyte").await;

    // Decoding stops at the limit that was set, and nowhere else: as many decoded bytes as
    // the limit says go on, and one more is the end of the answer. Real `gzip`, so that it
    // is the decoder that stops and not the count on the wire.
    let fits = vec![0u8; 32 * KIB];
    let one_more = vec![0u8; 32 * KIB + 1];
    let upstream = gzipped(gzip(&fits)).await;
    let answer = api.get(&query_target(&upstream, "/a.css")).await;
    assert_decoded(&answer, &fits, "as many decoded bytes as the limit");
    assert_head_decoded(&api, &upstream, fits.len()).await;
    let upstream = gzipped(gzip(&one_more)).await;
    assert_refused(&api, &upstream, "one decoded byte past the limit").await;

    // The same bytes in chunks of no known length: decoding stops at the same place.
    let upstream = gzipped_in_chunks(gzip(&one_more)).await;
    assert_refused(
        &api,
        &upstream,
        "in chunks, one decoded byte past the limit",
    )
    .await;

    // A stream that is not what it says it is is not decoded either; the page gets the
    // same answer.
    let broken = gzipped(b"not gzip at all".to_vec()).await;
    assert_refused(&api, &broken, "a stream that does not decode").await;
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_compressed_answer_past_the_limit_on_the_wire_is_a_502_and_is_not_read() {
    // Limits small enough for a test to pass, with the wire limit at what one block
    // carries: sixty-four kilobytes on the wire, four megabytes once decoded.
    let api = TestApi::decoding(AnswerLimits {
        wire: 64 * KIB,
        decoded: 4 * 1024 * KIB,
    })
    .await;

    // As many bytes on the wire as the limit says: decoded and passed on.
    let decoded = vec![b'x'; 64 * KIB - 23];
    let fits = gzip_as_is(&decoded);
    assert_eq!(fits.len(), 64 * KIB);
    let upstream = gzipped(fits).await;
    let answer = api.get(&query_target(&upstream, "/a.css")).await;
    assert_decoded(&answer, &decoded, "as many bytes on the wire as the limit");
    assert_head_decoded(&api, &upstream, decoded.len()).await;

    // One byte more. Its length says so beforehand: the target is asked, and nothing of
    // its answer is read. In chunks, the count is what stops it.
    let more = gzip_as_is(&vec![b'x'; 64 * KIB - 22]);
    let upstream = gzipped(more.clone()).await;
    assert_refused(&api, &upstream, "one byte past the limit on the wire").await;
    let upstream = gzipped_in_chunks(more).await;
    assert_refused(
        &api,
        &upstream,
        "in chunks, one byte past the limit on the wire",
    )
    .await;
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_whose_length_is_already_past_the_limit_is_refused_unread() {
    // The real limits.
    let api = TestApi::start().await;
    // A target that says its compressed answer is a hundred megabytes, and then sends
    // none of it and holds the connection open. To read the answer would be to wait for
    // the proxy's five minutes.
    let silent = Scripted::start(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/css\r\nContent-Encoding: gzip\r\nContent-Length: 99999999\r\n\r\n",
        true,
    )
    .await;
    let targets = [
        format!(
            "/api/resource-proxy?url=http://127.0.0.1:{}/x.css",
            silent.port
        ),
        format!("/api/resource-proxy/http/127.0.0.1:{}/x.css", silent.port),
    ];
    for target in &targets {
        let answer = tokio::time::timeout(Duration::from_secs(5), api.get(target))
            .await
            .expect("refused without waiting for the answer");
        assert_eq!(answer.status, 502, "{target}: {}", answer.text());
    }
    let reply = RawRequest::new(api.port)
        .head(&targets[1])
        .send(false)
        .await;
    assert_eq!(reply.status, 502, "{}", reply.line);
    drop(silent);
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bomb_past_the_real_limit_is_a_502() {
    // The limits the service runs with: sixty-four megabytes both ways.
    assert_eq!(
        (ANSWER_LIMITS.wire, ANSWER_LIMITS.decoded),
        (64 * 1024 * KIB, 64 * 1024 * KIB)
    );
    // Ten megabytes more than the proxy decodes, of the content that compresses best: half
    // a percent of it on the wire.
    let block = vec![0u8; 1024 * KIB];
    // The workspace can select different flate2 backends. The fastest
    // encoder does not always fit this fixture under the same wire bound.
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    for _ in 0..(ANSWER_LIMITS.decoded + 10 * 1024 * KIB) / block.len() {
        encoder.write_all(&block).expect("compress");
    }
    let wire = encoder.finish().expect("compress");
    assert!(wire.len() < 512 * KIB, "{} bytes on the wire", wire.len());
    let bomb = gzipped(wire).await;
    let api = TestApi::start().await;
    assert_refused(&api, &bomb, "past the real limit").await;

    // A small answer is decoded as always under the real limits.
    let small = gzipped(gzip(b"body { color: red }")).await;
    let answer = api.get(&path_target(&small, "/a.css")).await;
    assert_decoded(&answer, b"body { color: red }", "a small answer");
    bomb.close().await;
    small.close().await;
    api.stop().await;
}
