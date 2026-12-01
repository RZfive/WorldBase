//! What the tests share: the interface under test with a fake host and a fake harness
//! behind it, a record of what each was asked, and the assertions every answer is put
//! through.
//!
//! Every listener binds `127.0.0.1` and lets the system pick the port, and nothing dials
//! any other address. So nothing comes near 19527, 19528 and 19529, which the app that
//! may be running on this machine owns; the one place the interface is started looks
//! out for it all the same.

pub(crate) mod wire;

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use bytes::Bytes;
use serde_json::{json, Value};
use tokio::sync::watch;
use tower_service::Service;
use worldbase_lan::bridge::{HarnessBridge, HostBridge};

use crate::dispatch::{App, Bridges, Clients, Peer};
use crate::proxy::resource::AnswerLimits;
use crate::proxy::target::{self, BlockPolicy};
use crate::{LanApi, StartOptions};
use wire::{Reply, Seen, Upstream};

/// The token the interface under test accepts, so that a test can spell it out.
pub(crate) const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";

/// The header that says which page a request comes from.
pub(crate) const ORIGIN: &str = "origin";

/// Where a page on another machine says it comes from.
pub(crate) const FOREIGN_ORIGIN: &str = "http://192.168.1.20:3000";

/// The 403's text.
pub(crate) const DENIED: &str =
    "LAN API access denied. Use a trusted local origin or a valid LAN auth token.";

/// The three CORS headers, as the TypeScript server wrote them on every answer.
pub(crate) const CORS: [(&str, &str); 3] = [
    ("access-control-allow-origin", "*"),
    (
        "access-control-allow-methods",
        "GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS",
    ),
    (
        "access-control-allow-headers",
        "Content-Type, Authorization, x-the-world-lan-token",
    ),
];

/// The headers of a request as the tests write them out: a name and its value.
pub(crate) type Headers<'a> = Vec<(&'a str, &'a str)>;

/// What a fake bridge answered, or why it answered nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// `Ok(value)`.
    Value(Value),
    /// `Err(message)`.
    Failed(String),
}

impl From<Value> for Outcome {
    fn from(value: Value) -> Self {
        Self::Value(value)
    }
}

impl From<&str> for Outcome {
    fn from(message: &str) -> Self {
        Self::Failed(message.to_owned())
    }
}

/// The calls a fake was asked, in order.
#[derive(Clone, Default)]
pub(crate) struct Calls(Arc<Mutex<Vec<(String, Value)>>>);

impl Calls {
    fn push(&self, name: &str, params: Value) {
        self.0
            .lock()
            .expect("the record of calls")
            .push((name.to_owned(), params));
    }

    /// Every call so far as `(name, params)`.
    pub(crate) fn all(&self) -> Vec<(String, Value)> {
        self.0.lock().expect("the record of calls").clone()
    }

    /// The params of every call of `name`.
    pub(crate) fn named(&self, name: &str) -> Vec<Value> {
        self.0
            .lock()
            .expect("the record of calls")
            .iter()
            .filter(|(other, _)| other == name)
            .map(|(_, params)| params.clone())
            .collect()
    }

    /// The names called so far.
    pub(crate) fn names(&self) -> Vec<String> {
        self.0
            .lock()
            .expect("the record of calls")
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.lock().expect("the record of calls").is_empty()
    }

    /// Forgets every call so far.
    pub(crate) fn clear(&self) {
        self.0.lock().expect("the record of calls").clear();
    }
}

/// Checks that a fake was asked exactly this, in this order. Calls that the interface
/// makes all at once are checked with [`in_order`] first.
pub(crate) fn assert_calls(calls: &Calls, expected: &[(&str, Value)]) {
    let expected: Vec<(String, Value)> = expected
        .iter()
        .map(|(name, params)| ((*name).to_owned(), params.clone()))
        .collect();
    assert_eq!(calls.all(), expected);
}

/// Sorts answers that the interface asks for all at once, so that whichever came first
/// does not matter.
pub(crate) fn in_order(mut params: Vec<Value>) -> Vec<Value> {
    params.sort_by_key(|params| params.to_string());
    params
}

/// What a fake answers per name: each answer is used once, in the order it was scripted.
#[derive(Default)]
struct Script(HashMap<String, VecDeque<Outcome>>);

impl Script {
    fn stage(&mut self, name: &str, outcome: Outcome) {
        self.0
            .entry(name.to_owned())
            .or_default()
            .push_back(outcome);
    }

    fn next(&mut self, name: &str) -> Outcome {
        self.0
            .get_mut(name)
            .and_then(VecDeque::pop_front)
            .unwrap_or_else(|| Outcome::Failed(format!("no answer was scripted for {name}")))
    }
}

/// The host, as the interface sees it: every request is written down and answered from
/// what the test scripted for that kind.
#[derive(Clone, Default)]
pub(crate) struct FakeHost {
    /// `(kind, payload)` per request.
    pub calls: Calls,
    script: Arc<Mutex<Script>>,
    /// `(event, payload)` per notification.
    pub notices: Arc<Mutex<Vec<(String, Value)>>>,
    /// How long a request waits before it is answered.
    pub delay: Arc<Mutex<Duration>>,
}

impl FakeHost {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// What the next request of `kind` answers: a value, or a message it fails with.
    pub(crate) fn on(&self, kind: &str, outcome: impl Into<Outcome>) {
        self.script
            .lock()
            .expect("the host's script")
            .stage(kind, outcome.into());
    }
}

#[async_trait]
impl HostBridge for FakeHost {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        self.calls.push(kind, payload);
        let delay = *self.delay.lock().expect("the host's delay");
        wait(delay).await;
        match self.script.lock().expect("the host's script").next(kind) {
            Outcome::Value(value) => Ok(value),
            Outcome::Failed(message) => Err(message),
        }
    }

    async fn notify(&self, event: &str, payload: Value) {
        self.notices
            .lock()
            .expect("the host's notices")
            .push((event.to_owned(), payload));
    }
}

/// The rest of the harness, as the interface sees it: every call is written down and
/// answered from what the test scripted for that method.
#[derive(Clone, Default)]
pub(crate) struct FakeHarness {
    /// `(method, params)` per call.
    pub calls: Calls,
    script: Arc<Mutex<Script>>,
    /// How long a call waits before it is answered.
    pub delay: Arc<Mutex<Duration>>,
}

impl FakeHarness {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// What the next call of `method` answers: a value, or a message it fails with.
    pub(crate) fn on(&self, method: &str, outcome: impl Into<Outcome>) {
        self.script
            .lock()
            .expect("the harness's script")
            .stage(method, outcome.into());
    }
}

#[async_trait]
impl HarnessBridge for FakeHarness {
    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.calls.push(method, params);
        let delay = *self.delay.lock().expect("the harness's delay");
        wait(delay).await;
        match self
            .script
            .lock()
            .expect("the harness's script")
            .next(method)
        {
            Outcome::Value(value) => Ok(value),
            Outcome::Failed(message) => Err(message),
        }
    }
}

/// Waits as long as a fake was told to before it answers. Taken out of the lock first: a
/// lock from the standard library is not held across an `await`.
///
/// A pause of nothing is not slept at all, so that time paused in a test stays where it is
/// when nobody is slow.
async fn wait(delay: Duration) {
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
}

/// The interface under test: listening on the loopback address at a port the system
/// picked, with a fake host and a fake harness behind it.
pub(crate) struct TestApi {
    pub(crate) api: Arc<LanApi>,
    pub(crate) host: Arc<FakeHost>,
    pub(crate) harness: Arc<FakeHarness>,
    /// The port the interface listens on.
    pub(crate) port: u16,
    client: reqwest::Client,
    /// The same service without its listener, for requests that are better made in process.
    router: axum::Router,
}

/// The rule of an interface that may fetch from the loopback address, where the tests'
/// upstreams listen. Everything else the TypeScript server kept out is kept out here, and
/// so is the loopback address for any other rule.
fn lenient(host: &str) -> bool {
    host != "127.0.0.1" && target::is_off_limits(host)
}

impl TestApi {
    /// An interface with the [`lenient`] rule.
    pub(crate) async fn start() -> Self {
        Self::start_with(Arc::new(lenient), None, None, None, None).await
    }

    /// An interface with the resource proxy's real rule, loopback address included.
    pub(crate) async fn strict() -> Self {
        Self::start_with(Arc::new(target::is_off_limits), None, None, None, None).await
    }

    /// The interface of [`Self::start`], whose resource proxy fetches over TLS from the
    /// test's own server as well (see [`wire::Secured`]). No service trusts that server's
    /// certificate but one built this way.
    pub(crate) async fn trusting_tls() -> Self {
        let clients = Clients::trusting(wire::test_root()).expect("build the clients");
        Self::start_with(Arc::new(lenient), Some(clients), None, None, None).await
    }

    /// The interface of [`Self::start`], giving up on a request body after `wait` instead
    /// of after a minute: for a test that sends one and stops.
    pub(crate) async fn impatient(wait: Duration) -> Self {
        Self::start_with(Arc::new(lenient), None, Some(wait), None, None).await
    }

    /// The interface of [`Self::start`], whose resource proxy holds no more of an answer
    /// it decodes than `limits` say, in place of the real limits.
    pub(crate) async fn decoding(limits: AnswerLimits) -> Self {
        Self::start_with(Arc::new(lenient), None, None, Some(limits), None).await
    }

    /// The interface of [`Self::start`], inflating no more than `places` compressed bodies
    /// at the same time instead of [`crate::body::MAX_INFLATING`]: for a test that holds
    /// the places itself (see [`Self::inflating`]) and looks at what waits.
    pub(crate) async fn narrow(places: usize) -> Self {
        Self::start_with(Arc::new(lenient), None, None, None, Some(places)).await
    }

    /// The interface of [`Self::narrow`], giving up on a request body after `wait` as
    /// [`Self::impatient`] does: for a body that waits for a place until its time is up.
    pub(crate) async fn narrow_and_impatient(places: usize, wait: Duration) -> Self {
        Self::start_with(Arc::new(lenient), None, Some(wait), None, Some(places)).await
    }

    async fn start_with(
        policy: BlockPolicy,
        clients: Option<Clients>,
        body_timeout: Option<Duration>,
        answer_limits: Option<AnswerLimits>,
        inflating: Option<usize>,
    ) -> Self {
        let host = Arc::new(FakeHost::new());
        let harness = Arc::new(FakeHarness::new());
        let mut api = LanApi::new()
            .with_policy(policy.clone())
            .with_bridges(host.clone(), harness.clone());
        if let Some(clients) = clients.clone() {
            api = api.with_clients(clients);
        }
        if let Some(wait) = body_timeout {
            api = api.with_body_timeout(wait);
        }
        if let Some(limits) = answer_limits {
            api = api.with_answer_limits(limits);
        }
        if let Some(places) = inflating {
            api = api.with_inflating(places);
        }
        let api = Arc::new(api);
        // `port` 0 and the loopback address: nothing else is ever asked for.
        let status = api
            .start(StartOptions {
                port: 0,
                bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
                auth_token: Some(TOKEN.to_owned()),
                host: host.clone(),
                harness: harness.clone(),
            })
            .await;
        assert!(
            status.listening,
            "the interface did not start: {:?}",
            status.error
        );
        assert_eq!(status.auth_token, TOKEN);
        assert!(
            !(19527..=19529).contains(&status.port),
            "the test interface took port {}, which belongs to the app that may be running",
            status.port
        );
        assert_ne!(status.port, 0);

        // The same service once more without a listener. Its peer is as good as the
        // loopback address, since nothing is dialled at all.
        let (_, token) = watch::channel(Arc::<str>::from(TOKEN));
        let app = App::new(
            token,
            Bridges {
                host: host.clone(),
                harness: harness.clone(),
            },
            policy,
        )
        .expect("build the service");
        let app = match &clients {
            Some(clients) => app.with_clients(clients.clone()),
            None => app,
        };
        // The same wait for a body and the same limits as behind the listener, so that the
        // two answer alike.
        let app = match body_timeout {
            Some(wait) => app.with_body_timeout(wait),
            None => app,
        };
        let app = match answer_limits {
            Some(limits) => app.with_answer_limits(limits),
            None => app,
        };
        let app = match inflating {
            Some(places) => app.with_inflating(places),
            None => app,
        };
        let router = Arc::new(app).router();

        Self {
            api,
            host,
            harness,
            port: status.port,
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("build a client"),
            router,
        }
    }

    /// A client for the interface: no proxy from the environment, no redirect followed.
    pub(crate) fn client(&self) -> reqwest::Client {
        self.client.clone()
    }

    /// The places to inflate a compressed body in behind the listener: as many as the
    /// interface was built with, free. A test holds them (`acquire_owned`) to see what waits.
    pub(crate) fn inflating(&self) -> Arc<tokio::sync::Semaphore> {
        self.api.inflating().expect("the interface is being served")
    }

    /// The absolute address of `target` on the interface.
    pub(crate) fn url(&self, target: &str) -> String {
        format!("http://127.0.0.1:{}{target}", self.port)
    }

    /// Sends a request built with [`Self::client`] and reads the whole answer.
    pub(crate) async fn send(&self, request: reqwest::RequestBuilder) -> Answer {
        let response = request
            .send()
            .await
            .expect("the interface answered the request");
        answer(response).await
    }

    /// A `GET` for `target` and its whole answer.
    pub(crate) async fn get(&self, target: &str) -> Answer {
        self.send(self.client().get(self.url(target))).await
    }

    /// A request that never touches a socket: the router is called as the listener calls
    /// it. Time may be paused meanwhile, which is how a host or a harness that takes
    /// minutes is tried in no time.
    pub(crate) async fn in_process(
        &self,
        method: Method,
        target: &str,
        headers: &[(&str, &str)],
        body: Vec<u8>,
    ) -> Answer {
        // The listener's HTTP/1.1 server would put these two in.
        let mut request = Request::builder()
            .method(method)
            .uri(target)
            .header(header::HOST, format!("127.0.0.1:{}", self.port))
            .header(header::CONNECTION, "close");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        // A body arrives with its length, as it does from the listener; without it there
        // would be nothing to parse.
        let announced = headers.iter().any(|(name, _)| {
            name.eq_ignore_ascii_case("content-length")
                || name.eq_ignore_ascii_case("transfer-encoding")
        });
        if !body.is_empty() && !announced {
            request = request.header(header::CONTENT_LENGTH, body.len());
        }
        let mut request = request
            .body(Body::from(body))
            .expect("a request that can be built");
        request.extensions_mut().insert(Peer(wire::LOOPBACK));
        let response = self
            .router
            .clone()
            .call(request)
            .await
            .expect("the router never fails");
        let (parts, body) = response.into_parts();
        let body = axum::body::to_bytes(body, usize::MAX)
            .await
            .expect("read the answer's body");
        Answer {
            status: parts.status.as_u16(),
            headers: parts.headers,
            body,
        }
    }

    /// Stops the interface. Its port is free once this returns.
    pub(crate) async fn stop(&self) {
        self.api.stop().await;
    }
}

/// An answer as the client ends up with it.
#[derive(Debug)]
pub(crate) struct Answer {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Answer {
    /// The first value of a header, by its lower-cased name.
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|value| value.to_str().ok())
    }

    /// Every value of a header, by its lower-cased name.
    pub(crate) fn header_values(&self, name: &str) -> Vec<&str> {
        self.headers
            .get_all(name)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .collect()
    }

    pub(crate) fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub(crate) fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

/// Reads a response to the end.
pub(crate) async fn answer(response: reqwest::Response) -> Answer {
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let body = response.bytes().await.expect("read the answer's body");
    Answer {
        status,
        headers,
        body,
    }
}

impl From<wire::RawReply> for Answer {
    fn from(reply: wire::RawReply) -> Self {
        let mut headers = HeaderMap::new();
        for (name, value) in &reply.headers {
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) {
                headers.append(name, value);
            }
        }
        Answer {
            status: reply.status,
            headers,
            body: Bytes::from(reply.body),
        }
    }
}

/// Checks that the three CORS headers are there, and that there is no other header of
/// the same name.
pub(crate) fn assert_cors(headers: &HeaderMap) {
    for (name, value) in CORS {
        let values: Vec<_> = headers
            .get_all(name)
            .iter()
            .map(|value| value.to_str().unwrap_or(""))
            .collect();
        assert_eq!(values, vec![value], "the `{name}` header");
    }
}

/// Checks that no CORS header is there.
pub(crate) fn assert_no_cors(headers: &HeaderMap) {
    for (name, _) in CORS {
        assert!(
            !headers.contains_key(name),
            "the `{name}` header should not be there"
        );
    }
}

/// A JSON answer: the status, the content type of every JSON answer, the CORS headers,
/// and the body, compared as a value so that the order of keys does not count.
pub(crate) fn assert_json(answer: &Answer, status: u16, expected: &Value) {
    assert_eq!(
        answer.status,
        status,
        "status for the body {}",
        answer.text()
    );
    assert_eq!(
        answer.header("content-type"),
        Some("application/json; charset=utf-8")
    );
    assert_cors(&answer.headers);
    assert_eq!(answer.json(), *expected);
}

/// Like [`assert_json`], with `context` said first: for a check inside a loop, where
/// the answer alone does not tell which turn failed.
pub(crate) fn assert_json_in(answer: &Answer, status: u16, expected: &Value, context: &str) {
    assert_eq!(
        answer.status,
        status,
        "{context}: status for the body {}",
        answer.text()
    );
    assert_json(answer, status, expected);
}

/// `{ "error": message }` with `status`.
pub(crate) fn assert_error(answer: &Answer, status: u16, message: &str) {
    assert_json(answer, status, &json!({ "error": message }));
}

/// `res.sendStatus(status)`: the status phrase as plain text.
pub(crate) fn assert_status_text(answer: &Answer, status: u16) {
    assert_eq!(answer.status, status);
    assert_eq!(
        answer.header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_cors(&answer.headers);
    let phrase = StatusCode::from_u16(status)
        .expect("a status")
        .canonical_reason()
        .unwrap_or("");
    assert_eq!(answer.text(), phrase);
}

/// The error page finalhandler rendered, as it comes without the stack the TypeScript
/// server put after its first line in development. `first_line` is given as it is shown,
/// escaped for HTML.
pub(crate) fn assert_page(answer: &Answer, status: u16, first_line: &str, cors: bool) {
    assert_eq!(
        answer.status,
        status,
        "status for the page {}",
        answer.text()
    );
    assert_eq!(
        answer.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        answer.header("content-security-policy"),
        Some("default-src 'none'")
    );
    assert_eq!(answer.header("x-content-type-options"), Some("nosniff"));
    if cors {
        assert_cors(&answer.headers);
    } else {
        assert_no_cors(&answer.headers);
    }
    assert_eq!(
        answer.text(),
        format!(
            "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>{first_line}</pre>\n</body>\n</html>\n"
        )
    );
}

/// The 404 page for a request no route claimed.
pub(crate) fn assert_not_found(answer: &Answer, text: &str) {
    assert_page(answer, 404, &format!("Cannot {text}"), true);
}

/// The answer Node wrote itself for a request that turned out malformed while its body
/// was being read: the status line, the end of the connection, and nothing of the
/// TypeScript server's. No page, no content type, no CORS headers.
pub(crate) fn assert_bare(reply: &wire::RawReply, status: u16) {
    let phrase = StatusCode::from_u16(status)
        .expect("a status")
        .canonical_reason()
        .unwrap_or("");
    assert_eq!(reply.line, format!("HTTP/1.1 {status} {phrase}"));
    assert_eq!(reply.header("connection"), Some("close"));
    assert!(
        reply.header("content-type").is_none(),
        "the answer: {reply:?}"
    );
    for (name, _) in CORS {
        assert!(
            reply.header(name).is_none(),
            "the `{name}` header should not be there"
        );
    }
    assert!(reply.body.is_empty(), "the answer: {}", reply.text());
    let mut names: Vec<&str> = reply
        .headers
        .iter()
        .map(|(name, _)| name.as_str())
        .collect();
    names.sort();
    // The server's stamp on every answer, and how an empty body is framed.
    assert_eq!(names, ["connection", "content-length", "date"]);
}

/// An upstream that answers every request with `reply`.
pub(crate) async fn upstream_of(reply: Reply) -> Upstream {
    Upstream::start(move |_: &Seen| reply.clone()).await
}

/// The query form of the resource proxy, asking for `path` on `upstream`.
pub(crate) fn query_target(upstream: &Upstream, path: &str) -> String {
    format!("/api/resource-proxy?url={}{}", upstream.origin(), path)
}

/// The path form of the resource proxy, asking for `path` on `upstream`.
pub(crate) fn path_target(upstream: &Upstream, path: &str) -> String {
    format!("/api/resource-proxy/http/127.0.0.1:{}{path}", upstream.port)
}

/// The names of an answer's headers, lower-cased and sorted.
pub(crate) fn names(headers: &HeaderMap) -> Vec<String> {
    let mut names: Vec<String> = headers
        .keys()
        .map(|name| name.as_str().to_owned())
        .collect();
    names.sort();
    names
}

/// The names of the headers a request arrived with, lower-cased and sorted.
pub(crate) fn sent_names(request: &Seen) -> Vec<String> {
    let mut names = request.header_names();
    names.sort();
    names
}

/// Waits until `done` says so, and fails if it does not within a few seconds. For what
/// the other side of a connection does after the test has seen all it will see of the
/// answer: counted where the connection arrived.
pub(crate) async fn settled(done: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the other side did what it had to in time");
}

/// `bytes` compressed with `gzip`.
pub(crate) fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut encoder, bytes).expect("compress");
    encoder.finish().expect("compress")
}

/// `bytes` compressed with `deflate` as zlib writes it, a header and a checksum around it.
pub(crate) fn zlib(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut encoder, bytes).expect("compress");
    encoder.finish().expect("compress")
}

/// `bytes` compressed with `deflate` as nothing but the deflate stream itself.
pub(crate) fn raw_deflate(bytes: &[u8]) -> Vec<u8> {
    let mut encoder =
        flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut encoder, bytes).expect("compress");
    encoder.finish().expect("compress")
}
