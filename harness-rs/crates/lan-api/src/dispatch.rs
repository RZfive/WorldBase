//! Where a request goes, in the order the TypeScript server's pipeline handled it:
//! the body parsers, CORS, the health check, the IM router, auth, the API routers, the
//! resource proxy, the project proxy, and the 404 page at the end of the line.

use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Version};
use axum::response::Response;
use axum::Router;
use serde_json::{json, Value};
use tokio::sync::{watch, Semaphore};
use tokio::time::timeout;

use crate::body::RequestBody;
use crate::proxy::resource::{AnswerLimits, ANSWER_LIMITS};
use crate::proxy::target::BlockPolicy;
use crate::{
    auth, body, proxy, qs, request, respond, routes,
    routing::{self, Seg},
    timeout as wait, HarnessBridge, HostBridge,
};

/// The prefixes behind the auth check.
const PROTECTED: [&str; 3] = ["/api/projects", "/api/ai", "/api/system"];

/// The 403's text.
const DENIED: &str = "LAN API access denied. Use a trusted local origin or a valid LAN auth token.";

/// Who answers for the host and for the harness. Kept behind a channel, so that a start on
/// the address already served can hand over others without touching the listener.
#[derive(Clone)]
pub(crate) struct Bridges {
    pub host: Arc<dyn HostBridge>,
    pub harness: Arc<dyn HarnessBridge>,
}

/// Everything a route may need to know about the request.
pub(crate) struct Req {
    pub method: Method,
    /// `HTTP/1.0` or `HTTP/1.1`: it decides how an answer that is passed on is framed.
    pub version: Version,
    /// The path as it came in, still percent-encoded.
    pub path: String,
    /// The query string with its `?`, or nothing.
    pub search: String,
    /// Path and query as they came in: Express's `req.originalUrl`.
    pub original_url: String,
    /// The query string, parsed the way Express parsed it by default.
    pub query: Value,
    pub headers: HeaderMap,
    /// The address the request came from.
    pub peer: IpAddr,
    /// The token that gets a request through the auth check.
    pub token: Arc<str>,
    pub body: RequestBody,
}

impl Req {
    /// A top-level field of the request body, as ES would read it: `None` when the body
    /// is not an object or has no such field.
    pub fn body_field(&self, name: &str) -> Option<&Value> {
        self.body.value.get(name)
    }
}

/// The address a request came from, as the connection left it in the request's
/// extensions: every connection has one peer, and its router is built once.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Peer(pub IpAddr);

/// Every request ends here, whatever its path.
async fn fallback(State(app): State<Arc<App>>, request: Request) -> Response {
    let peer = request
        .extensions()
        .get::<Peer>()
        .map_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED), |Peer(peer)| *peer);
    app.handle(peer, request).await
}

/// Why the host could not give a route what it asked for.
pub(crate) enum HostFailure {
    /// No answer came, because there is no host or it took too long. The text says which.
    Unavailable(String),
    /// The host answered that the operation failed, in its own words.
    Reported(String),
}

/// The service behind the listener: holds the bridges and answers every request.
pub(crate) struct App {
    /// The token to accept; swapped whenever a start brings another one.
    token: watch::Receiver<Arc<str>>,
    bridges: watch::Sender<Bridges>,
    policy: BlockPolicy,
    clients: Clients,
    /// How long a request's body may take from its first byte to its last.
    body_timeout: Duration,
    /// How much the resource proxy reads and holds of an answer it has to decode.
    answer_limits: AnswerLimits,
    /// The places to inflate a compressed body in, for request bodies and for the answers
    /// the resource proxy decodes together: `body::MAX_INFLATING` of them.
    inflating: Arc<Semaphore>,
}

/// The two clients the proxies fetch with.
#[derive(Clone)]
pub(crate) struct Clients {
    /// For the resource proxy. Never follows a redirect on its own: the proxy follows
    /// them itself, one address at a time, so that each one goes past the rule before
    /// anything is sent to it. Never uses a proxy from the environment, and gives up on an
    /// upstream that says nothing for five minutes.
    resource: reqwest::Client,
    /// For `/tool`: a project's dev server may keep a response open, so there is no read
    /// timeout, only one for the connection.
    tool: reqwest::Client,
}

/// How long connecting to an upstream may take. On the loopback address the `/tool`
/// upstream lives on, a connection is either made at once or refused at once.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the resource proxy waits for the upstream's headers, and between two of
/// its chunks: the defaults of the `fetch` it replaces.
const READ_TIMEOUT: Duration = Duration::from_secs(300);

/// How long a request body may take to come in, from the first byte to the last. As long as
/// the request head is given (`serve::HEADER_TIMEOUT`), which was Node's `headersTimeout`;
/// Node's `requestTimeout` never did anything here. Ten megabytes, the largest body a parser
/// takes, cross a LAN in a second or two, so no request that is coming at all needs this long.
///
/// It is also how long what is left of a body is waited for when no parser will have it: the
/// rest of one that was refused, and one no parser claims that no route reads. A connection
/// is one of a fixed number (`serve::MAX_CONNECTIONS`), and a client that stops sending on
/// each of them would otherwise hold every one for as long as it cared to.
const BODY_TIMEOUT: Duration = Duration::from_secs(60);

impl Clients {
    /// The clients a service fetches with, trusting over TLS whoever the system trusts.
    fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            resource: Self::resource(None)?,
            tool: tool_client()?,
        })
    }

    /// The same, trusting over TLS whoever shows `root`'s certificate as well. For tests
    /// alone: the server a test starts has a certificate of its own, which no system
    /// store knows.
    #[cfg(test)]
    pub(crate) fn trusting(root: reqwest::Certificate) -> Result<Self, reqwest::Error> {
        Ok(Self {
            resource: Self::resource(Some(&root))?,
            tool: tool_client()?,
        })
    }

    /// The resource proxy's client, with one more root certificate when it is given one.
    fn resource(
        extra_root: Option<&reqwest::Certificate>,
    ) -> Result<reqwest::Client, reqwest::Error> {
        let builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT);
        let builder = match extra_root {
            Some(root) => builder.add_root_certificate(root.clone()),
            None => builder,
        };
        builder.build()
    }
}

/// The `/tool` proxy's client.
fn tool_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .http1_only()
        .build()
}

/// The answer to a request whose body was dropped before it was all in, on a connection
/// that ends with it.
///
/// The listener keeps no such connection for a next request it could not read: once the
/// answer is out it finds the body's reader gone and ends the connection. It does so without
/// a word in the answer, which was written before it looked (`hyper` 1.11.1,
/// `proto/h1/dispatch.rs`: the answer goes out in the pass in which the request ends, and
/// `poll_read` on the pass after that finds the reader gone and closes the reading side).
/// So the word is put in here, for a client that kept the connection alive and would send
/// its next request on it.
fn given_up(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

impl App {
    pub(crate) fn new(
        token: watch::Receiver<Arc<str>>,
        bridges: Bridges,
        policy: BlockPolicy,
    ) -> Result<Self, reqwest::Error> {
        Ok(Self {
            token,
            bridges: watch::channel(bridges).0,
            policy,
            clients: Clients::new()?,
            body_timeout: BODY_TIMEOUT,
            answer_limits: ANSWER_LIMITS,
            inflating: Arc::new(Semaphore::new(body::MAX_INFLATING)),
        })
    }

    /// The same service, fetching with clients of the test's choosing. For tests alone.
    #[cfg(test)]
    pub(crate) fn with_clients(mut self, clients: Clients) -> Self {
        self.clients = clients;
        self
    }

    /// The same service, giving up on a request body after `wait`. For tests alone: the
    /// real one is a minute long.
    #[cfg(test)]
    pub(crate) fn with_body_timeout(mut self, wait: Duration) -> Self {
        self.body_timeout = wait;
        self
    }

    /// The same service, with other limits on an answer the resource proxy decodes. For
    /// tests alone: a test has not the memory for the real ones to be passed.
    #[cfg(test)]
    pub(crate) fn with_answer_limits(mut self, limits: AnswerLimits) -> Self {
        self.answer_limits = limits;
        self
    }

    /// The same service, with `places` to inflate a compressed body in instead of
    /// `body::MAX_INFLATING`. For tests alone: a test holds the places itself and looks at
    /// what waits.
    #[cfg(test)]
    pub(crate) fn with_inflating(mut self, places: usize) -> Self {
        self.inflating = Arc::new(Semaphore::new(places));
        self
    }

    /// Answers for another host and harness from now on.
    pub(crate) fn replace_bridges(&self, bridges: Bridges) {
        self.bridges.send_replace(bridges);
    }

    /// The resource proxy's rule for which addresses are off limits.
    pub(crate) fn policy(&self) -> &BlockPolicy {
        &self.policy
    }

    /// How much the resource proxy may read and hold of an answer it has to decode.
    pub(crate) fn answer_limits(&self) -> AnswerLimits {
        self.answer_limits
    }

    /// Where a compressed body takes a place to be inflated in. A new request takes one
    /// for itself, and no more than `body::MAX_INFLATING` are inflated at the same time.
    pub(crate) fn inflating(&self) -> Arc<Semaphore> {
        self.inflating.clone()
    }

    pub(crate) fn resource_client(&self) -> &reqwest::Client {
        &self.clients.resource
    }

    pub(crate) fn tool_client(&self) -> &reqwest::Client {
        &self.clients.tool
    }

    /// The router that answers every request.
    pub(crate) fn router(self: Arc<Self>) -> Router {
        Router::new().fallback(fallback).with_state(self)
    }

    async fn handle(self: Arc<Self>, peer: IpAddr, request: Request) -> Response {
        let (parts, stream) = request.into_parts();
        // `OPTIONS *` has no path: the body parsers have nothing to parse and the CORS
        // middleware answers it.
        let Some(path_and_query) = parts.uri.path_and_query().map(|value| value.as_str()) else {
            return respond::send_status(StatusCode::OK);
        };
        let (path, search) = match path_and_query.split_once('?') {
            Some((path, search)) => (path, format!("?{search}")),
            None => (path_and_query, String::new()),
        };

        // A body that a parser reads is given up on when it does not come in within
        // `BODY_TIMEOUT`: it is answered as one that stopped arriving, and the connection
        // goes with it. Node's `requestTimeout` never fired for a body, so a body that
        // stalled kept its request waiting for as long as the client did. It cannot be left
        // to wait here: a connection is one of a fixed number (`serve::MAX_CONNECTIONS`),
        // and what was read of the body is held for as long as the request waits. A body
        // no parser claims is not timed while a project reads it: it is passed on as it
        // arrives and holds nothing, and a project may be slow to take a large file.
        let parsed = match timeout(
            self.body_timeout,
            body::parse(&parts.headers, Body::new(stream), self.inflating.clone()),
        )
        .await
        {
            Ok(Ok(parsed)) => parsed,
            Ok(Err(refused)) => {
                // What is left of a refused body is read before the page goes out, as
                // body-parser read it first: a client could always finish sending, then read
                // the page, however much of a too-large body it still had to send. It is not
                // waited for beyond the body's time: a client that stops sending gets its
                // page when the time is up, and not when it gives up. What is left is
                // dropped then, and the connection ends with the page.
                let read = timeout(self.body_timeout, body::discard(refused.rest)).await;
                let response = refused.error.into_response();
                return match read {
                    Ok(()) => response,
                    Err(_) => given_up(response),
                };
            }
            // Dropping the parse drops the body, and the listener closes the connection
            // behind the page rather than keep it for a request it cannot read.
            Err(_) => return given_up(body::Refused::cut_off().error.into_response()),
        };
        let (body, unparsed) = (parsed.body, parsed.unparsed);

        // The default options never refuse a query string, whatever is in it.
        let query =
            qs::parse(search.strip_prefix('?').unwrap_or(""), qs::QUERY).unwrap_or_default();
        let req = Req {
            method: parts.method,
            version: parts.version,
            path: path.to_owned(),
            search,
            original_url: path_and_query.to_owned(),
            query,
            headers: parts.headers,
            peer,
            token: self.token.borrow().clone(),
            body,
        };
        self.route(&req, unparsed).await
    }

    /// The pipeline, step by step. `unparsed` is the body's stream when no parser claimed it;
    /// only the project proxy has a use for it.
    async fn route(self: &Arc<Self>, req: &Req, mut unparsed: Option<Body>) -> Response {
        let response = self.pipeline(req, &mut unparsed).await;
        // A body nobody read is read now and thrown away, before the answer goes out. Node
        // read it once its answer was out, which is how a client could always finish sending
        // before it read a 404; here the answer waits for the body instead, so the connection
        // is never closed under a body still on its way. The wait is no longer than a body a
        // parser reads gets (`BODY_TIMEOUT`): a client that stops sending gets its answer
        // when the time is up, and the connection ends behind it.
        if let Some(rest) = unparsed {
            if timeout(self.body_timeout, body::discard(rest))
                .await
                .is_err()
            {
                return given_up(response);
            }
        }
        response
    }

    async fn pipeline(self: &Arc<Self>, req: &Req, unparsed: &mut Option<Body>) -> Response {
        // Every path's OPTIONS ends here, with the CORS headers and nothing else to do.
        if req.method == Method::OPTIONS {
            return respond::send_status(StatusCode::OK);
        }

        // No auth: anything on the network may ask whether this instance is up.
        if routing::match_path(&req.path, &[Seg::Fixed("api"), Seg::Fixed("health")]).is_some()
            && routing::allows(Method::GET, &req.method)
        {
            return routes::health::get();
        }

        if let Some(rest) = routing::under(&req.path, "/api/im") {
            if let Some(response) = routes::im::route(self, req, rest).await {
                return response;
            }
        }

        if PROTECTED
            .iter()
            .any(|prefix| routing::under(&req.path, prefix).is_some())
        {
            match auth::is_trusted(&req.headers, &req.query, req.peer, &req.token) {
                Ok(true) => {}
                Ok(false) => return respond::error_json(StatusCode::FORBIDDEN, DENIED),
                // The TypeScript server let the cookie's decoding error escape into a 500 page.
                Err(auth::AuthError::UndecodableCookie) => {
                    return respond::error_page(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "URIError: URI malformed",
                        true,
                    );
                }
            }
        }

        if let Some(rest) = routing::under(&req.path, "/api/projects") {
            if let Some(response) = routes::projects::route(self, req, rest).await {
                return response;
            }
        }
        if let Some(rest) = routing::under(&req.path, "/api/ai") {
            if let Some(response) = routes::ai::route(self, req, rest).await {
                return response;
            }
        }
        if let Some(rest) = routing::under(&req.path, "/api/system") {
            if let Some(response) = routes::system::route(self, req, rest).await {
                return response;
            }
        }
        if let Some(response) = proxy::resource::route(self, req).await {
            return response;
        }
        if let Some(response) = proxy::tool::route(self, req, unparsed).await {
            return response;
        }

        respond::not_found(&req.method, &req.original_url)
    }

    /// Calls the harness, giving up when it takes longer than the TypeScript client did.
    pub(crate) async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let limit = if method == "project.dev.start" {
            wait::PROJECT_START
        } else {
            wait::HARNESS
        };
        let harness = self.bridges.borrow().harness.clone();
        match timeout(limit, harness.call(method, params)).await {
            Ok(result) => result,
            Err(_) => Err(format!("Rust harness request timed out: {method}")),
        }
    }

    /// Asks the host for something only it can do.
    pub(crate) async fn ask(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> Result<Value, HostFailure> {
        let host = self.bridges.borrow().host.clone();
        let answer = match timeout(request::timeout_of(kind), host.request(kind, payload)).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(reason)) => return Err(HostFailure::Unavailable(reason)),
            Err(_) => return Err(HostFailure::Unavailable("timed out".to_owned())),
        };
        // The host's own trouble reaches the client the way an exception inside the route did.
        if let Some(Value::String(error)) = answer.get("error") {
            return Err(HostFailure::Reported(error.clone()));
        }
        Ok(answer)
    }

    /// The response for a host request that failed: 500 for a failure the host reported,
    /// 502 when it could not answer at all.
    pub(crate) fn host_failed(&self, kind: &str, failure: HostFailure) -> Response {
        match failure {
            HostFailure::Reported(message) => {
                respond::error_json(StatusCode::INTERNAL_SERVER_ERROR, &message)
            }
            HostFailure::Unavailable(reason) => {
                respond::error_json(StatusCode::BAD_GATEWAY, &unanswered(kind, &reason))
            }
        }
    }

    /// The response for a host answer of a shape the route cannot use.
    pub(crate) fn unusable(&self, kind: &str) -> Response {
        respond::error_json(
            StatusCode::BAD_GATEWAY,
            &format!("The host answered {kind} with something the LAN API cannot use."),
        )
    }
}

/// `The host did not answer <kind> (<reason>).`
fn unanswered(kind: &str, reason: &str) -> String {
    if reason.is_empty() {
        format!("The host did not answer {kind}.")
    } else {
        format!("The host did not answer {kind} ({reason}).")
    }
}

/// Whether `value` is what ES considers true.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `{...value}`: the own properties of `value`, keyed by name or index. Anything that
/// is not an object, an array or a string spreads to nothing.
pub(crate) fn spread(value: &Value) -> serde_json::Map<String, Value> {
    match value {
        Value::Object(map) => map.clone(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, item)| (index.to_string(), item.clone()))
            .collect(),
        Value::String(text) => text
            .chars()
            .enumerate()
            .map(|(index, character)| (index.to_string(), Value::String(character.to_string())))
            .collect(),
        _ => serde_json::Map::new(),
    }
}

/// A JSON number for a JS number: integers keep their digits, and the two values JSON
/// has no way to write come out as `null`, as `JSON.stringify` writes them.
pub(crate) fn number(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        return json!(value as i64);
    }
    json!(value)
}

/// `{ error }` with the route's own error status, as every router's `catch` sent it.
pub(crate) fn error(status: StatusCode, message: &str) -> Response {
    respond::error_json(status, message)
}
