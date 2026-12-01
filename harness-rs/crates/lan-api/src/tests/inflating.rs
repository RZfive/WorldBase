//! How many compressed bodies are inflated at the same time. Request bodies and the answers
//! the resource proxy decodes share a few places; a body that finds none waits on the async
//! side, within the time its request has, and never on a blocking thread.

use std::future::Future;
use std::time::{Duration, Instant};

use serde_json::json;

use super::stalls::blocking_pool_is_free;
use super::support::wire::{Feed, RawRequest, Reply};
use super::support::*;
use crate::{body, request};

/// Long enough for a request to be answered in.
const WAIT: Duration = Duration::from_millis(300);

/// The body of the chat requests below, as the route sees it once it is inflated.
const CHAT: &str = r#"{"messages":[]}"#;

/// A `POST` of `text` to the chat route, under `gzip`.
fn gzipped_chat(api: &TestApi, text: &str) -> reqwest::RequestBuilder {
    api.client()
        .post(api.url("/api/ai/chat"))
        .header("content-type", "application/json")
        .header("content-encoding", "gzip")
        .body(gzip(text.as_bytes()))
}

/// What the chat route answers the next `times` requests with.
fn answer_chats(api: &TestApi, times: usize) {
    for _ in 0..times {
        api.host
            .on(request::AI_CHAT, json!({ "role": "assistant" }));
    }
}

/// Fails when `request` is answered within `wait`. It is left waiting, to be awaited
/// afterwards: it is the same request that goes on.
async fn assert_unanswered(
    request: &mut std::pin::Pin<Box<impl Future<Output = Answer>>>,
    wait: Duration,
    context: &str,
) {
    let answered = tokio::time::timeout(wait, request.as_mut()).await;
    assert!(
        answered.is_err(),
        "{context}: answered with {:?} while the place was held",
        answered.ok()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_compressed_body_waits_for_a_place_to_be_inflated_in() {
    let api = TestApi::narrow(1).await;
    // The one place there is, held by the test.
    let places = api.inflating();
    let held = places.clone().acquire_owned().await.expect("a place");
    answer_chats(&api, 1);

    // Nothing is answered while the place is held: the body is all in, and it waits.
    let mut request = Box::pin(api.send(gzipped_chat(&api, CHAT)));
    assert_unanswered(&mut request, WAIT, "a compressed request body").await;

    // The place is let go of: the body is inflated, and the route is asked with what it
    // came apart into.
    drop(held);
    let answer = request.await;
    assert_json(&answer, 200, &json!({ "role": "assistant" }));
    assert_calls(
        &api.host.calls,
        &[(request::AI_CHAT, json!({ "messages": [] }))],
    );
    assert_eq!(
        places.available_permits(),
        1,
        "the place was not given back"
    );
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_compressed_answer_waits_for_a_place_to_be_decoded_in() {
    let api = TestApi::narrow(1).await;
    let places = api.inflating();
    let held = places.clone().acquire_owned().await.expect("a place");
    // A target that answers under `gzip` although it was asked for the bytes as they are:
    // the answer is read in whole here and decoded.
    let upstream = upstream_of(
        Reply::new(200)
            .header("content-type", "text/css")
            .header("content-encoding", "gzip")
            .body(gzip(b"body { color: red }")),
    )
    .await;
    let target = query_target(&upstream, "/a.css");

    // Neither a 502 nor a 200 while the place is held.
    let mut request = Box::pin(api.get(&target));
    assert_unanswered(&mut request, WAIT, "a compressed answer").await;

    // The place is let go of: the answer is decoded and passed on.
    drop(held);
    let answer = request.await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.text(), "body { color: red }");
    assert_eq!(
        places.available_permits(),
        1,
        "the place was not given back"
    );
    upstream.close().await;
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_waiting_for_a_place_is_given_up_on_when_its_time_is_up() {
    let api = TestApi::narrow_and_impatient(1, WAIT).await;
    let places = api.inflating();
    let held = places.clone().acquire_owned().await.expect("a place");
    answer_chats(&api, 1);

    // A whole compressed body, on a connection the client means to keep. It waits for the
    // place until the body's time is up, and is then answered as a body that stopped
    // arriving: the page, and the connection ending with it.
    let mut feed = Feed::connect(api.port).await;
    let sent = Instant::now();
    let reply = RawRequest::new(api.port)
        .post("/api/ai/chat")
        .header("Content-Type", "application/json")
        .header("Content-Encoding", "gzip")
        .header("Connection", "keep-alive")
        .body(gzip(CHAT.as_bytes()))
        .send_on(&mut feed, true)
        .await;
    assert_eq!(
        reply.header("connection"),
        Some("close"),
        "the answer: {reply:?}"
    );
    assert_page(&Answer::from(reply), 400, "Error: aborted", false);
    assert!(
        sent.elapsed() >= WAIT,
        "answered after {:?}, before the body's time was up",
        sent.elapsed()
    );
    assert!(
        feed.closed(Duration::from_secs(5)).await,
        "the connection stayed open behind a body that was given up on"
    );
    assert!(
        api.host.calls.is_empty(),
        "the body that was given up on reached the route: {:?}",
        api.host.calls.all()
    );
    // The place is still the test's: the body that was given up on did not take it.
    assert_eq!(places.available_permits(), 0);

    // Another body waits for the place as the first did, and not for as long as its time:
    // once the place is let go of, it is inflated and answered. A third of the time is
    // looked at, which leaves the rest for the inflating.
    let mut request = Box::pin(api.send(gzipped_chat(&api, CHAT)));
    assert_unanswered(&mut request, WAIT / 3, "the body after the given-up one").await;
    drop(held);
    let answer = request.await;
    assert_json(&answer, 200, &json!({ "role": "assistant" }));
    assert_calls(
        &api.host.calls,
        &[(request::AI_CHAT, json!({ "messages": [] }))],
    );
    assert_eq!(
        places.available_permits(),
        1,
        "the place was not given back"
    );
    drop(feed);
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn four_bodies_are_inflated_at_once_by_default() {
    assert_eq!(body::MAX_INFLATING, 4);
    let api = TestApi::start().await;
    assert_eq!(
        api.inflating().available_permits(),
        body::MAX_INFLATING,
        "the places behind the listener"
    );
    answer_chats(&api, 5);

    // One more than there are places, all at once: the last waits for a place, briefly,
    // and all five are answered.
    let requests = (0..5).map(|_| api.send(gzipped_chat(&api, CHAT)));
    for answer in futures::future::join_all(requests).await {
        assert_json(&answer, 200, &json!({ "role": "assistant" }));
    }
    assert_calls(
        &api.host.calls,
        &vec![(request::AI_CHAT, json!({ "messages": [] })); 5],
    );
    api.stop().await;
}

/// The place is waited for on the async side. A runtime with two blocking threads serves
/// three compressed bodies with the one place held: were the waiting done on a blocking
/// thread, as the inflating itself is, nothing else that needed one would run until the
/// place was let go of.
#[test]
fn waiting_for_a_place_takes_no_blocking_thread() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()
        .expect("the runtime");

    runtime.block_on(async {
        let api = TestApi::narrow(1).await;
        let places = api.inflating();
        let held = places.clone().acquire_owned().await.expect("a place");
        answer_chats(&api, 3);
        let requests = (0..3).map(|_| Box::pin(api.send(gzipped_chat(&api, CHAT))));
        let answering = futures::future::join_all(requests);

        // The three are answered while this goes on. Time enough first for the interface to
        // have read all three bodies and done whatever it does with them, then both blocking
        // threads are asked for: a thread taken meanwhile would still be held. The place is
        // let go of at the end, and no sooner.
        let probing = async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            blocking_pool_is_free(Duration::from_secs(2)).await;
            drop(held);
        };
        let (answers, ()) = futures::future::join(answering, probing).await;
        for answer in answers {
            assert_json(&answer, 200, &json!({ "role": "assistant" }));
        }
        assert_calls(
            &api.host.calls,
            &vec![(request::AI_CHAT, json!({ "messages": [] })); 3],
        );

        // Before the runtime is dropped, which would wait for the pool.
        api.stop().await;
    });
}
