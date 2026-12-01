//! The service itself: how it starts, what it says when it cannot, what a second start
//! does, that stopping lets the port go, and the three RPCs the host has for it.
//!
//! Every listener here binds the loopback address, at a port that the system picked or that
//! this test held a moment before; nothing comes near 19527, 19528 and 19529.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::ops::RangeInclusive;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::support::wire::{self, Feed, RawRequest};
use super::support::*;
use crate::{
    code, method, request, start_params, ApiError, ApiStatus, LanApi, StartOptions, DEFAULT_BIND,
    DEFAULT_PORT, LAN_AUTH_HEADER_NAME,
};

/// The ports the app that may be running on this machine owns.
const APP_PORTS: RangeInclusive<u16> = 19527..=19529;

/// Checks that a port a test is about to use is none of the app's.
fn assert_not_the_apps(port: u16) {
    assert!(
        !APP_PORTS.contains(&port),
        "the test took port {port}, which belongs to the app that may be running"
    );
}

/// Options that serve on the loopback address at `port`, for the bridges given.
fn options(
    port: u16,
    auth_token: Option<&str>,
    host: Arc<FakeHost>,
    harness: Arc<FakeHarness>,
) -> StartOptions {
    assert_not_the_apps(port);
    StartOptions {
        port,
        bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
        auth_token: auth_token.map(str::to_owned),
        host,
        harness,
    }
}

/// The port a start that should have worked listens on.
fn listening(status: &ApiStatus) -> u16 {
    assert!(
        status.listening,
        "the interface did not start: {:?}",
        status.error
    );
    assert!(status.error.is_none(), "{:?}", status.error);
    assert_not_the_apps(status.port);
    status.port
}

/// A client that takes nothing from the environment and follows no redirect.
fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build a client")
}

/// Whether nothing listens on the loopback address at `port` any more.
fn is_free(port: u16) {
    assert_not_the_apps(port);
    std::net::TcpListener::bind((IpAddr::V4(Ipv4Addr::LOCALHOST), port))
        .expect("nothing listens on the port any more");
}

/// Whether nothing answers on the loopback address at `port` any more.
async fn is_silent(port: u16) {
    assert_not_the_apps(port);
    assert!(
        tokio::net::TcpStream::connect((wire::LOOPBACK, port))
            .await
            .is_err(),
        "something still answers on port {port}"
    );
}

/// 48 lower-case hex digits, as `randomBytes(24).toString('hex')` gave.
fn assert_hex_token(token: &str) {
    assert_eq!(token.len(), 48, "{token}");
    assert!(
        token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "{token}"
    );
}

/// How a test starts the interface.
#[derive(Clone)]
enum How {
    /// Directly, with these bridges.
    Direct {
        host: Arc<FakeHost>,
        harness: Arc<FakeHarness>,
    },
    /// Through the RPC, on a service that was given bridges beforehand.
    Rpc,
}

/// Starts the interface on the loopback address at `port`.
async fn start(api: &LanApi, how: &How, port: u16) -> ApiStatus {
    match how {
        How::Direct { host, harness } => {
            api.start(options(port, Some(TOKEN), host.clone(), harness.clone()))
                .await
        }
        How::Rpc => {
            // The port and the address are always spelled out: the defaults are the app's own.
            let value = api
                .dispatch(
                    method::START,
                    json!({ "port": port, "bind": "127.0.0.1", "authToken": TOKEN }),
                )
                .await
                .expect("the RPC is answered")
                .expect("a start is an answer, never an error of the call");
            assert_eq!(value["authToken"], json!(TOKEN));
            api.status()
        }
    }
}

/// Starts on a port that was taken until a moment ago. The system may hand such a port
/// to somebody else the moment it is free, so a few are tried until one is still free
/// when the start comes. What comes back is the status of the start that failed on the
/// taken port, and the port that is listened on now.
async fn start_once_released(api: &LanApi, how: &How) -> (ApiStatus, u16) {
    for _ in 0..8 {
        let taken = wire::Occupied::new();
        let port = taken.port();
        let refused = start(api, how, port).await;
        assert!(
            !refused.listening,
            "port {port} was taken, yet the start says it listens"
        );
        drop(taken);
        let status = start(api, how, port).await;
        if status.listening {
            return (refused, listening(&status));
        }
    }
    panic!("no port that had just been released was still free for the start");
}

/// Waits until `condition` holds, which must not take long.
async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the condition came true in time");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_service_starts_where_it_is_asked_to_and_says_so() {
    let api = LanApi::new();

    // Nothing is served before the first start, and no port was ever asked for. The token
    // is already there: the service made one for itself.
    let before = api.status();
    assert!(!before.listening);
    assert_eq!(before.port, 0);
    assert!(before.error.is_none());
    assert_hex_token(&before.auth_token);
    // Another service made another one.
    let other = LanApi::new().status().auth_token;
    assert_hex_token(&other);
    assert_ne!(other, before.auth_token);

    let status = api
        .start(options(
            0,
            None,
            Arc::new(FakeHost::new()),
            Arc::new(FakeHarness::new()),
        ))
        .await;
    let port = listening(&status);
    // The token the service made is the one it keeps.
    assert_eq!(status.auth_token, before.auth_token);
    assert_eq!(status, api.status());
    // What the host gets back from the RPC, and no more.
    assert_eq!(
        status.to_value(),
        json!({ "listening": true, "port": port, "authToken": status.auth_token })
    );

    // And it really answers.
    let response = client()
        .get(format!("http://127.0.0.1:{port}/api/health"))
        .send()
        .await
        .expect("the interface answered");
    let answer = answer(response).await;
    assert_eq!(answer.status, 200);
    let health: Value = serde_json::from_slice(&answer.body).expect("the health answer is JSON");
    assert_eq!(health["status"], "ok");

    let stopped = api.stop().await;
    assert!(!stopped.listening);
    assert_eq!(stopped.port, port);
    is_free(port);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_port_that_is_taken_is_reported_in_the_status_and_is_no_failure_of_the_call() {
    let api = LanApi::new();
    let how = How::Direct {
        host: Arc::new(FakeHost::new()),
        harness: Arc::new(FakeHarness::new()),
    };

    let (refused, port) = start_once_released(&api, &how).await;
    assert!(!refused.listening);
    assert_eq!(refused.port, port);
    assert_eq!(refused.auth_token, TOKEN);
    let error = refused.error.clone().expect("why it did not start");
    assert!(
        error.starts_with(&format!("Could not listen on 127.0.0.1:{port}: ")),
        "{error}"
    );
    assert_eq!(
        refused.to_value(),
        json!({ "listening": false, "port": port, "authToken": TOKEN, "error": error })
    );

    // Once the port is let go, the same start works, and the failure is forgotten.
    assert_eq!(listening(&api.status()), port);
    assert!(api.status().error.is_none());

    api.stop().await;
    is_free(port);
    is_silent(port).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn starting_again_on_the_same_address_hands_over_the_token_and_who_answers() {
    let api = LanApi::new();
    let first_host = Arc::new(FakeHost::new());
    let first_harness = Arc::new(FakeHarness::new());
    let second_host = Arc::new(FakeHost::new());
    let second_harness = Arc::new(FakeHarness::new());
    first_host.on(request::SYSTEM_STATUS, json!({ "who": "first" }));
    first_harness.on(
        "project.status",
        json!({ "status": "running", "who": "first" }),
    );

    let status = api
        .start(options(
            0,
            Some(TOKEN),
            first_host.clone(),
            first_harness.clone(),
        ))
        .await;
    let port = listening(&status);

    // A connection that stays open throughout.
    let mut feed = Feed::connect(port).await;
    let status_request = RawRequest::new(port)
        .get("/api/system/status")
        .header("Connection", "keep-alive");
    let reply = status_request.send_on(&mut feed, true).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.text(), r#"{"who":"first"}"#);

    // Port `0` asks for any port, and the one already served will do: the listener stays.
    let second_token = "ffffffffffffffffffffffffffffffffffffffffffffffff";
    second_host.on(request::SYSTEM_STATUS, json!({ "who": "second" }));
    second_harness.on(
        "project.status",
        json!({ "status": "running", "who": "second" }),
    );
    let again = api
        .start(options(
            0,
            Some(second_token),
            second_host.clone(),
            second_harness.clone(),
        ))
        .await;
    assert_eq!(listening(&again), port);
    assert_eq!(again.auth_token, second_token);

    // The connection stayed open, and a request on it now reaches the second host.
    let reply = status_request.send_on(&mut feed, true).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.text(), r#"{"who":"second"}"#);

    // The harness was handed over too: the first one is asked for nothing any more.
    let reply = RawRequest::new(port)
        .get("/api/projects/app/status")
        .send(true)
        .await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.text(), r#"{"status":"running","who":"second"}"#);
    assert_calls(&first_harness.calls, &[]);
    assert_calls(
        &second_harness.calls,
        &[("project.status", json!({ "projectId": "app" }))],
    );
    assert_calls(&first_host.calls, &[(request::SYSTEM_STATUS, json!({}))]);
    assert_calls(&second_host.calls, &[(request::SYSTEM_STATUS, json!({}))]);

    // The first token lets nobody in from another machine any more; the second one does.
    let url = format!("http://127.0.0.1:{port}/api/system/status");
    let denied = client()
        .get(&url)
        .header(ORIGIN, FOREIGN_ORIGIN)
        .header(LAN_AUTH_HEADER_NAME, TOKEN)
        .send()
        .await
        .expect("the interface answered");
    assert_error(&answer(denied).await, 403, DENIED);
    second_host.on(request::SYSTEM_STATUS, json!({ "who": "second" }));
    let allowed = client()
        .get(&url)
        .header(ORIGIN, FOREIGN_ORIGIN)
        .header(LAN_AUTH_HEADER_NAME, second_token)
        .send()
        .await
        .expect("the interface answered");
    assert_json(&answer(allowed).await, 200, &json!({ "who": "second" }));

    // A blank token keeps the current one, and so does none.
    for blank in [Some("   "), None] {
        let kept = api
            .start(options(
                0,
                blank,
                second_host.clone(),
                second_harness.clone(),
            ))
            .await;
        assert_eq!(listening(&kept), port);
        assert_eq!(kept.auth_token, second_token);
    }

    // The port spelled out is the same address as the one served.
    let same = api
        .start(options(
            port,
            None,
            second_host.clone(),
            second_harness.clone(),
        ))
        .await;
    assert_eq!(listening(&same), port);
    assert_eq!(same.auth_token, second_token);

    // The same connection as at the start still carries requests.
    second_host.on(request::SYSTEM_STATUS, json!({ "who": "second" }));
    let reply = status_request.send_on(&mut feed, true).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.text(), r#"{"who":"second"}"#);

    let stopped = api.stop().await;
    assert!(!stopped.listening);
    is_free(port);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn starting_again_on_another_port_lets_the_first_one_go() {
    let api = LanApi::new();
    let host = Arc::new(FakeHost::new());
    let harness = Arc::new(FakeHarness::new());
    let status = api
        .start(options(0, Some(TOKEN), host.clone(), harness.clone()))
        .await;
    let first = listening(&status);

    // A port that was just released; the system may well have handed it on already, so
    // a few are tried.
    let mut second = None;
    for _ in 0..8 {
        let candidate = wire::closed_port();
        assert_ne!(candidate, first);
        let status = api
            .start(options(
                candidate,
                Some(TOKEN),
                host.clone(),
                harness.clone(),
            ))
            .await;
        if status.listening {
            second = Some(listening(&status));
            break;
        }
    }
    let second = second.expect("one of the ports that had just been released was free");
    assert_ne!(second, first);
    // The first port was let go, and the second one is the one answered on.
    is_free(first);
    let health = client()
        .get(format!("http://127.0.0.1:{second}/api/health"))
        .send()
        .await
        .expect("the interface answered on the new port");
    assert_eq!(health.status().as_u16(), 200);

    api.stop().await;
    is_free(second);
    is_silent(second).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopping_lets_the_port_go_and_stopping_again_does_nothing() {
    let api = LanApi::new();
    // Nothing is served: stopping changes nothing.
    let status = api.stop().await;
    assert_eq!(
        status,
        ApiStatus {
            listening: false,
            port: 0,
            auth_token: status.auth_token.clone(),
            error: None
        }
    );
    assert_eq!(
        status.to_value(),
        json!({ "listening": false, "port": 0, "authToken": status.auth_token })
    );

    let host = Arc::new(FakeHost::new());
    let harness = Arc::new(FakeHarness::new());
    let status = api
        .start(options(0, Some(TOKEN), host.clone(), harness.clone()))
        .await;
    let port = listening(&status);

    let stopped = api.stop().await;
    assert_eq!(
        stopped,
        ApiStatus {
            listening: false,
            port,
            auth_token: TOKEN.to_owned(),
            error: None
        }
    );
    assert_eq!(
        stopped.to_value(),
        json!({ "listening": false, "port": port, "authToken": TOKEN })
    );
    // The port is free, and nothing answers on it any more.
    is_free(port);
    is_silent(port).await;

    // Stopping what is already stopped does nothing.
    assert_eq!(api.stop().await, stopped);
    assert_eq!(api.status(), stopped);

    // A start that failed leaves its reason behind until the next start or stop.
    let taken = wire::Occupied::new();
    let taken_port = taken.port();
    let refused = api
        .start(options(taken_port, Some(TOKEN), host, harness))
        .await;
    assert!(!refused.listening);
    assert_eq!(refused.port, taken_port);
    assert!(refused.error.is_some());
    let status = api.stop().await;
    assert!(!status.listening);
    assert!(status.error.is_none(), "{:?}", status.error);
    drop(taken);
    is_free(taken_port);
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_being_answered_when_the_service_stops_still_gets_its_answer() {
    let api = Arc::new(LanApi::new());
    let host = Arc::new(FakeHost::new());
    let harness = Arc::new(FakeHarness::new());
    *host.delay.lock().expect("the host's delay") = Duration::from_millis(700);
    host.on(request::SYSTEM_STATUS, json!({ "ok": true }));
    let status = api
        .start(options(0, Some(TOKEN), host.clone(), harness))
        .await;
    let port = listening(&status);

    let asking = tokio::spawn(async move {
        let response = client()
            .get(format!("http://127.0.0.1:{port}/api/system/status"))
            .send()
            .await
            .expect("the interface answered");
        answer(response).await
    });
    // The request is in and waiting on the host.
    wait_for(|| !host.calls.is_empty()).await;
    assert_calls(&host.calls, &[(request::SYSTEM_STATUS, json!({}))]);

    let stopped = api.stop().await;
    assert!(!stopped.listening);
    is_free(port);

    let answered = asking.await.expect("the request finished");
    assert_json(&answered, 200, &json!({ "ok": true }));

    // Nothing answers any more.
    is_silent(port).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_token_is_taken_without_the_space_around_it() {
    let api = LanApi::new();
    let status = api
        .start(options(
            0,
            Some("  abc  "),
            Arc::new(FakeHost::new()),
            Arc::new(FakeHarness::new()),
        ))
        .await;
    assert_eq!(status.auth_token, "abc");
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_service_answers_the_three_rpcs_of_its_own() {
    let host = Arc::new(FakeHost::new());
    let harness = Arc::new(FakeHarness::new());
    let api = LanApi::new().with_bridges(host.clone(), harness.clone());

    // Started through the RPC, on the loopback address.
    let started = api
        .dispatch(
            method::START,
            json!({ "port": 0, "bind": "127.0.0.1", "authToken": TOKEN }),
        )
        .await
        .expect("the RPC is answered")
        .expect("the start works");
    let port = started["port"].as_u64().expect("a port") as u16;
    assert_not_the_apps(port);
    assert_eq!(
        started,
        json!({ "listening": true, "port": port, "authToken": TOKEN })
    );
    let status = api.dispatch(method::STATUS, json!({})).await;
    assert_eq!(status, Some(Ok(started.clone())));
    // `null` is no parameters, which is what an RPC without any sends.
    let status = api.dispatch(method::STATUS, Value::Null).await;
    assert_eq!(status, Some(Ok(started.clone())));

    let stopped = api.dispatch(method::STOP, json!({})).await;
    assert_eq!(
        stopped,
        Some(Ok(
            json!({ "listening": false, "port": port, "authToken": TOKEN })
        ))
    );
    is_free(port);
    let status = api.dispatch(method::STATUS, json!({})).await;
    assert_eq!(status, stopped);

    // Any other name is none of this service's business, whatever its parameters say.
    for other in [
        "lan.api.restart",
        "project.list",
        "lan.groups.list",
        "lan.api",
        "",
    ] {
        assert_eq!(
            api.dispatch(other, json!({ "port": "nowhere" }))
                .await
                .map(|_| ()),
            None,
            "{other}"
        );
    }
    // Nothing was asked of the host or of the harness: the start was served directly.
    assert!(host.calls.is_empty());
    assert!(harness.calls.is_empty());
}

/// Checks that the RPC answers with this complaint about its parameters.
async fn refused(api: &LanApi, method: &str, params: Value, message: &str) {
    let error = api
        .dispatch(method, params)
        .await
        .expect("the RPC is answered")
        .expect_err("the parameters are refused");
    assert_eq!(error, ApiError::new(code::INVALID_ARGUMENT, message));
    assert_eq!(
        error.to_value(),
        json!({ "code": code::INVALID_ARGUMENT, "message": message })
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_rpc_whose_parameters_make_no_sense_says_which() {
    // Without bridges a start could never come as far as binding anything, whatever its
    // parameters say.
    let api = LanApi::new();
    for method in [method::START, method::STOP, method::STATUS] {
        refused(&api, method, json!("params"), "params must be an object").await;
        refused(&api, method, json!(7), "params must be an object").await;
        refused(&api, method, json!(["params"]), "params must be an object").await;
    }

    let port = "port must be an integer between 0 and 65535";
    let bind = "bind must be an IP address, such as 127.0.0.1";
    for (params, message) in [
        (json!({ "port": 65536 }), port),
        (json!({ "port": -1 }), port),
        (json!({ "port": 19527.5 }), port),
        (json!({ "port": "19527" }), port),
        (json!({ "port": true }), port),
        (json!({ "bind": "localhost" }), bind),
        (json!({ "bind": "127.0.0.1:19527" }), bind),
        (json!({ "bind": 7 }), bind),
        (json!({ "bind": ["127.0.0.1"] }), bind),
        (json!({ "authToken": 7 }), "authToken must be a string"),
        (
            json!({ "authToken": ["abc"] }),
            "authToken must be a string",
        ),
    ] {
        refused(&api, method::START, params, message).await;
    }

    // Stop and status take nothing from the parameters and complain about none of them.
    for method in [method::STOP, method::STATUS] {
        for params in [
            json!({ "port": 65536 }),
            json!({ "bind": "nowhere" }),
            json!({ "any": [1, 2] }),
        ] {
            let answered = api.dispatch(method, params).await;
            assert_eq!(
                answered.map(|result| result.map(|_| ())),
                Some(Ok(())),
                "{method}"
            );
        }
    }
    assert!(!api.status().listening);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_start_through_the_rpc_needs_a_host_and_a_harness_first() {
    // Without bridges a start can never come as far as binding anything.
    let api = LanApi::new();
    let error = api
        .dispatch(method::START, json!({ "port": 0, "bind": "127.0.0.1" }))
        .await
        .expect("the RPC is answered")
        .expect_err("there is nothing to serve for");
    assert_eq!(
        error,
        ApiError::new(
            code::UNAVAILABLE,
            "LAN API has no host and harness to serve for; call lan.api.start with them or start it directly"
        )
    );
    assert_eq!(
        error.to_value(),
        json!({ "code": "unavailable", "message": error.message })
    );
    assert!(!api.status().listening);

    // Stop and status answer all the same: there is nothing to stop.
    let stopped = json!({ "listening": false, "port": 0, "authToken": api.status().auth_token });
    assert_eq!(
        api.dispatch(method::STOP, json!({})).await,
        Some(Ok(stopped))
    );
    assert_eq!(
        api.dispatch(method::STATUS, Value::Null).await,
        Some(Ok(api.status().to_value()))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_start_through_the_rpc_on_a_taken_port_is_an_answer_not_an_error() {
    let api = LanApi::new().with_bridges(Arc::new(FakeHost::new()), Arc::new(FakeHarness::new()));
    let (refused, port) = start_once_released(&api, &How::Rpc).await;
    assert!(!refused.listening);
    assert_eq!(refused.port, port);
    assert_eq!(refused.auth_token, TOKEN);
    let error = refused.error.clone().expect("why it did not start");
    assert!(
        error.starts_with(&format!("Could not listen on 127.0.0.1:{port}: ")),
        "{error}"
    );
    assert_eq!(
        refused.to_value(),
        json!({ "listening": false, "port": port, "authToken": TOKEN, "error": error })
    );

    // And it is listening now, on the port that was taken.
    let stopped = api
        .dispatch(method::STOP, json!({}))
        .await
        .expect("the RPC is answered")
        .expect("the stop works");
    assert_eq!(
        stopped,
        json!({ "listening": false, "port": port, "authToken": TOKEN })
    );
    is_free(port);
}

#[test]
fn a_start_that_is_asked_for_nothing_takes_the_defaults() {
    // Read only: nothing is bound here.
    let defaults = || (DEFAULT_PORT, DEFAULT_BIND, None);
    assert_eq!(start_params(&json!({})), Ok(defaults()));
    assert_eq!(start_params(&Value::Null), Ok(defaults()));
    // `null` is as good as absent.
    assert_eq!(
        start_params(&json!({ "port": null, "bind": null, "authToken": null })),
        Ok(defaults())
    );

    assert_eq!(DEFAULT_PORT, 19527);
    assert_eq!(DEFAULT_BIND, IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    // The edges of what a port can be.
    assert_eq!(
        start_params(&json!({ "port": 0 })),
        Ok((0, DEFAULT_BIND, None))
    );
    assert_eq!(
        start_params(&json!({ "port": 65535 })),
        Ok((65535, DEFAULT_BIND, None))
    );
    // An address with space around it, as somebody may have typed it.
    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
    assert_eq!(
        start_params(&json!({ "bind": " 127.0.0.1 " })),
        Ok((DEFAULT_PORT, loopback, None))
    );
    assert_eq!(
        start_params(&json!({ "bind": "::1" })),
        Ok((DEFAULT_PORT, IpAddr::V6(Ipv6Addr::LOCALHOST), None))
    );
    // A token is taken as it is written: keeping the current one is decided elsewhere.
    assert_eq!(
        start_params(&json!({ "authToken": " abc " })),
        Ok((DEFAULT_PORT, DEFAULT_BIND, Some(" abc ".to_owned())))
    );
}

#[test]
fn options_made_for_the_host_serve_the_lan_unless_it_says_otherwise() {
    // Made and dropped: nothing is bound here.
    let options = StartOptions::new(Arc::new(FakeHost::new()), Arc::new(FakeHarness::new()));
    assert_eq!(options.port, DEFAULT_PORT);
    assert_eq!(options.bind, DEFAULT_BIND);
    assert_eq!(options.auth_token, None);
}

#[test]
fn the_names_the_clients_and_the_host_know_are_written_where_they_can_be_read() {
    assert_eq!(crate::LAN_AUTH_COOKIE_NAME, "the_world_lan_auth");
    assert_eq!(crate::LAN_AUTH_HEADER_NAME, "x-the-world-lan-token");
    assert_eq!(crate::LAN_AUTH_QUERY_PARAM, "the_world_lan_token");
    assert_eq!(crate::limit::JSON_BODY, 10 * 1024 * 1024);
    assert_eq!(crate::limit::URLENCODED_BODY, 100 * 1024);
    assert_eq!(crate::limit::TEXT_BODY, 2 * 1024 * 1024);
    assert_eq!(crate::timeout::HARNESS, Duration::from_secs(15));
    assert_eq!(crate::timeout::PROJECT_START, Duration::from_secs(300));
    assert_eq!(crate::timeout::HOST, Duration::from_secs(30));
    assert_eq!(
        [method::START, method::STOP, method::STATUS],
        ["lan.api.start", "lan.api.stop", "lan.api.status"]
    );
    assert_eq!(
        [code::INVALID_ARGUMENT, code::UNAVAILABLE, code::INTERNAL],
        ["invalid-argument", "unavailable", "internal"]
    );
}
