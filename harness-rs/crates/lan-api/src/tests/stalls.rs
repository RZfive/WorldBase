//! Requests that never finish: a request body that a client starts sending and stops, the
//! rest of one that is refused or that nobody reads, and connections opened past the limit.
//! None of them may take anything from the harness for as long as the client cares, or in a
//! number that is not fixed: not a blocking thread, not a connection, not the memory behind
//! either.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::support::wire::{Feed, RawRequest, Reply, Upstream};
use super::support::*;
use crate::{limit, request, serve::MAX_CONNECTIONS};

/// What the next `project.status` answers: the project runs on the upstream's port.
fn running(api: &TestApi, upstream: &Upstream) {
    api.harness.on(
        "project.status",
        json!({ "status": "running", "port": upstream.port }),
    );
}

/// The headers of a request whose body is sent only in part, and the part that is.
type Stalled<'a> = (&'a [(&'a str, &'a str)], &'a [u8]);

/// Two tasks for the pool of blocking threads, both of which must run within `wait`. Two,
/// because the runtime has no more than two: while either is held, one of them waits.
pub(super) async fn blocking_pool_is_free(wait: Duration) {
    let probe = || async {
        tokio::time::timeout(wait, tokio::task::spawn_blocking(|| 1))
            .await
            .expect("both blocking threads were free")
            .expect("the probe ran")
    };
    let (first, second) = tokio::join!(probe(), probe());
    assert_eq!((first, second), (1, 1));
}

/// The experiment that showed the way in. A runtime with two blocking threads serves two
/// requests that announce a compressed body and stop sending it. The decompressor used to
/// sit on a blocking thread and wait there for the rest of the body, so the two of them
/// held the whole pool, and anything else that needed it waited as long as the client
/// liked.
#[test]
fn a_compressed_body_that_stops_arriving_holds_no_blocking_thread() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()
        .expect("the runtime");

    runtime.block_on(async {
        let api = TestApi::start().await;
        // The head of a chat request that says its body is compressed, and a start of the
        // body that never goes on: one with its length, one sent in chunks. Neither needs
        // a token, and the path is anyone's: the body is read before any route is asked.
        let stalled = |in_chunks: bool| {
            let mut request = RawRequest::new(api.port)
                .post("/api/ai/chat")
                .header("Content-Type", "application/json")
                .header("Content-Encoding", "gzip");
            if in_chunks {
                request = request
                    .header("Transfer-Encoding", "chunked")
                    .body(b"5\r\nab".to_vec());
            } else {
                request = request.header("Content-Length", "100");
            }
            request
        };
        let mut first = Feed::connect(api.port).await;
        first.send(&stalled(false).bytes()).await;
        let mut second = Feed::connect(api.port).await;
        second.send(&stalled(true).bytes()).await;

        // Time enough for the interface to have read both heads and done whatever it does
        // with a body, then asked again later: a thread taken meanwhile would still be held.
        tokio::time::sleep(Duration::from_millis(300)).await;
        blocking_pool_is_free(Duration::from_secs(2)).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        blocking_pool_is_free(Duration::from_secs(2)).await;

        // The client closes both connections. Nothing stays behind on this side either.
        drop(first);
        drop(second);
        tokio::time::sleep(Duration::from_millis(300)).await;
        blocking_pool_is_free(Duration::from_secs(2)).await;

        // Before the runtime is dropped, which would wait for the pool.
        api.stop().await;
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_that_stops_arriving_is_given_up_on_and_the_connection_closed() {
    const WAIT: Duration = Duration::from_millis(300);
    let api = TestApi::impatient(WAIT).await;

    // Half of a body a parser has to read, in each of the three ways a body comes: as it
    // is, compressed, and in chunks of no known length.
    let halves: [Stalled<'_>; 3] = [
        (
            &[
                ("Content-Type", "application/json"),
                ("Content-Length", "20"),
            ],
            br#"{"messages":"#,
        ),
        (
            &[
                ("Content-Type", "application/json"),
                ("Content-Encoding", "gzip"),
                ("Content-Length", "100"),
            ],
            &gzip(br#"{"messages":[]}"#)[..8],
        ),
        (
            &[
                ("Content-Type", "application/json"),
                ("Transfer-Encoding", "chunked"),
            ],
            b"8\r\n{\"messag",
        ),
    ];
    for (headers, half) in halves {
        let mut feed = Feed::connect(api.port).await;
        let mut request = RawRequest::new(api.port).post("/api/ai/chat");
        for (name, value) in headers {
            request = request.header(name, *value);
        }
        let sent = Instant::now();
        feed.send(&request.body(half.to_vec()).bytes()).await;

        // Nothing is answered while the wait is still running.
        assert!(
            !feed.closed(WAIT / 2).await,
            "the connection ended before the wait was up, for `{headers:?}`"
        );

        // Then the answer is the one for a body that stopped arriving, on a connection
        // that goes with it.
        let reply = feed.read(true).await;
        let connection = reply.header("connection").map(str::to_owned);
        assert_page(&Answer::from(reply), 400, "Error: aborted", false);
        assert_eq!(connection.as_deref(), Some("close"), "for `{headers:?}`");
        assert!(
            sent.elapsed() >= WAIT,
            "answered after {:?}, for `{headers:?}`",
            sent.elapsed()
        );
        assert!(
            feed.closed(Duration::from_secs(5)).await,
            "the connection stayed open, for `{headers:?}`"
        );
    }
    assert!(api.host.calls.is_empty());
    assert!(api.harness.calls.is_empty());

    // A body that is all in before the wait is up is answered as always, however it is
    // spaced out, and the connection is kept for the next request.
    let mut feed = Feed::connect(api.port).await;
    for pause in [Duration::ZERO, WAIT / 2] {
        api.host.on(request::AI_CHAT, Value::Null);
        let bytes = RawRequest::new(api.port)
            .post("/api/ai/chat")
            .header("Content-Type", "application/json")
            .header("Connection", "keep-alive")
            .body(br#"{"messages":[]}"#.to_vec())
            .bytes();
        let half = bytes.len() / 2;
        feed.send(&bytes[..half]).await;
        tokio::time::sleep(pause).await;
        feed.send(&bytes[half..]).await;
        let reply = feed.read(true).await;
        assert_eq!(reply.status, 200, "with a pause of {pause:?}");
    }
    assert_calls(
        &api.host.calls,
        &vec![(request::AI_CHAT, json!({ "messages": [] })); 2],
    );
    assert!(
        !feed.closed(WAIT).await,
        "a connection that carried a whole request in time was closed"
    );
    drop(feed);
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_rest_of_a_refused_body_is_waited_for_no_longer_than_the_body() {
    const WAIT: Duration = Duration::from_millis(300);
    let api = TestApi::impatient(WAIT).await;
    // A form, the smallest of the three: a length past its limit is refused before any of
    // the body is read, and the page waits for what the client still has of the body.
    let too_long = (limit::URLENCODED_BODY + 1).to_string();
    let request = |sent: usize| {
        RawRequest::new(api.port)
            .post("/api/ai/chat")
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Content-Length", too_long.as_str())
            .header("Connection", "keep-alive")
            .body(vec![b'x'; sent])
    };
    const PAGE: &str = "PayloadTooLargeError: request entity too large";

    // The body stops halfway. Nothing is answered before the time is up; the page comes
    // when it is, and says with it that the connection ends, which it then does.
    let mut feed = Feed::connect(api.port).await;
    let sent = Instant::now();
    feed.send(&request(1024).bytes()).await;
    assert!(
        !feed.closed(WAIT / 2).await,
        "the connection ended before the time was up"
    );
    let reply = feed.read(true).await;
    assert_eq!(
        reply.header("connection"),
        Some("close"),
        "the answer: {reply:?}"
    );
    assert_page(&Answer::from(reply), 413, PAGE, false);
    assert!(
        sent.elapsed() >= WAIT,
        "answered after {:?}",
        sent.elapsed()
    );
    assert!(
        feed.closed(Duration::from_secs(5)).await,
        "the connection stayed open behind a body that was given up on"
    );

    // All of it at once: the page at once, as before, on the connection the client asked
    // to keep.
    let sent = Instant::now();
    let reply = request(limit::URLENCODED_BODY + 1).send(true).await;
    assert!(
        reply.header("connection").is_none(),
        "the answer: {reply:?}"
    );
    assert_page(&Answer::from(reply), 413, PAGE, false);
    assert!(
        sent.elapsed() < WAIT,
        "a body that was all in took {:?} to be answered",
        sent.elapsed()
    );
    assert!(api.host.calls.is_empty());
    assert!(api.harness.calls.is_empty());
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_rest_of_a_body_nobody_reads_is_waited_for_no_longer_than_the_body() {
    const WAIT: Duration = Duration::from_millis(300);
    let api = TestApi::impatient(WAIT).await;
    // A route that never looks at the body, asked twice.
    api.harness
        .on("project.dev.stop", json!({ "stopped": true }));
    api.harness
        .on("project.dev.stop", json!({ "stopped": true }));
    let request = |sent: usize| {
        RawRequest::new(api.port)
            .post("/api/projects/app/stop")
            .header("Content-Type", "application/octet-stream")
            .header("Content-Length", "64")
            .header("Connection", "keep-alive")
            .body(vec![b'x'; sent])
    };
    let stopped = json!({ "stopped": true, "projectId": "app", "status": "stopped" });

    // The body stops halfway. The answer waits for the body, and no longer than the body's
    // time: it comes when the time is up, with the connection ending behind it.
    let mut feed = Feed::connect(api.port).await;
    let sent = Instant::now();
    feed.send(&request(32).bytes()).await;
    assert!(
        !feed.closed(WAIT / 2).await,
        "the connection ended before the time was up"
    );
    let reply = feed.read(true).await;
    assert_eq!(
        reply.header("connection"),
        Some("close"),
        "the answer: {reply:?}"
    );
    assert_json(&Answer::from(reply), 200, &stopped);
    assert!(
        sent.elapsed() >= WAIT,
        "answered after {:?}, before the body's time was up",
        sent.elapsed()
    );
    assert!(
        feed.closed(Duration::from_secs(5)).await,
        "the connection stayed open behind a body that was given up on"
    );

    // All of it at once: the answer at once, and the connection is kept for the next request.
    let mut feed = Feed::connect(api.port).await;
    let sent = Instant::now();
    let reply = request(64).send_on(&mut feed, true).await;
    assert!(
        reply.header("connection").is_none(),
        "the answer: {reply:?}"
    );
    assert_json(&Answer::from(reply), 200, &stopped);
    assert!(
        sent.elapsed() < WAIT,
        "a body that was all in took {:?} to be answered",
        sent.elapsed()
    );
    let reply = RawRequest::new(api.port)
        .get("/api/health")
        .header("Connection", "keep-alive")
        .send_on(&mut feed, true)
        .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert!(
        !feed.closed(WAIT).await,
        "a connection that carried a whole request in time was closed"
    );
    assert_calls(
        &api.harness.calls,
        &[
            ("project.dev.stop", json!({ "project": "app" })),
            ("project.dev.stop", json!({ "project": "app" })),
        ],
    );
    drop(feed);
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_no_parser_claims_is_never_given_up_on() {
    const WAIT: Duration = Duration::from_millis(300);
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/plain")
            .body("ok"),
    )
    .await;
    let api = TestApi::impatient(WAIT).await;
    running(&api, &upstream);

    // A file on its way to a project's own server: a body no parser claims, passed on as
    // it arrives. It holds nothing on the way, so it may take as long as the project takes.
    let bytes = RawRequest::new(api.port)
        .put("/tool/app/upload")
        .header("Content-Type", "application/octet-stream")
        .body(b"first half|second half".to_vec())
        .bytes();
    let half = bytes.len() / 2;
    let mut feed = Feed::connect(api.port).await;
    feed.send(&bytes[..half]).await;
    tokio::time::sleep(WAIT * 3).await;
    assert!(
        !feed.closed(Duration::from_millis(50)).await,
        "the connection was closed while the body was still on its way"
    );
    feed.send(&bytes[half..]).await;
    let reply = feed.read(true).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_eq!(reply.text(), "ok");
    let seen = upstream.take();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].text(), "first half|second half");
    upstream.close().await;
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connections_past_the_limit_are_closed_as_they_arrive() {
    let api = TestApi::start().await;
    // A request answered at once whose connection is then kept: each one holds a place.
    let hold = RawRequest::new(api.port)
        .get("/api/health")
        .header("Connection", "keep-alive");
    let mut held = Vec::new();
    for _ in 0..MAX_CONNECTIONS {
        let mut feed = Feed::connect(api.port).await;
        let reply = hold.send_on(&mut feed, true).await;
        assert_eq!(reply.status, 200, "{}", reply.text());
        held.push(feed);
    }

    // One past the limit (the 129th): its connection is taken and closed at once, and
    // nothing is said on it.
    {
        let mut past = Feed::connect(api.port).await;
        assert!(
            past.closed(Duration::from_secs(2)).await,
            "a connection past the limit was left open"
        );
    }

    // Three of the holders let go of theirs. Three new connections are let in after that,
    // each answering as the first ones did, and then one past the limit is closed again.
    held.truncate(MAX_CONNECTIONS - 3);
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut let_in = Vec::new();
    while let_in.len() < 3 {
        // The interface has to notice that the three connections ended, and a connection
        // that comes before it has is one past the limit like any other.
        assert!(
            Instant::now() < deadline,
            "no connection was let in again after three were let go of"
        );
        let mut feed = Feed::connect(api.port).await;
        if feed.closed(Duration::from_millis(200)).await {
            continue;
        }
        let reply = hold.send_on(&mut feed, true).await;
        assert_eq!(reply.status, 200, "{}", reply.text());
        let_in.push(feed);
    }
    {
        let mut past = Feed::connect(api.port).await;
        assert!(
            past.closed(Duration::from_secs(2)).await,
            "a connection past the limit was left open once the places were taken again"
        );
    }

    drop(held);
    drop(let_in);
    api.stop().await;
}
