//! The 19527 LAN interface: the HTTP API that pages on the local network, the mobile
//! apps and the user's own scripts use to reach this instance.
//!
//! It is the TypeScript LAN server moved into Rust. The routes, the auth rules, the
//! headers and the error texts are the ones that server had, so that no client has to
//! change.
//!
//! What the server cannot do by itself it asks for. Things only the host can do go
//! through [`HostBridge`]; the rest of the harness is reached through [`HarnessBridge`].
//! Nothing here depends on `worldbase-core`, which depends on this crate in turn.
//!
//! ```no_run
//! # use std::sync::Arc;
//! # use worldbase_lan_api::{HarnessBridge, HostBridge, LanApi, StartOptions};
//! # async fn example(host: Arc<dyn HostBridge>, harness: Arc<dyn HarnessBridge>) {
//! let api = LanApi::new();
//! let status = api
//!     .start(StartOptions {
//!         port: 0,
//!         bind: "127.0.0.1".parse().unwrap(),
//!         auth_token: None,
//!         host,
//!         harness,
//!     })
//!     .await;
//! assert!(status.listening);
//! # api.stop().await;
//! # }
//! ```

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use tokio::net::TcpListener;
use tokio::sync::watch;
use uuid::Uuid;

pub use worldbase_lan::bridge::{HarnessBridge, HostBridge, NoHost, AGENT_REQUEST_TIMEOUT};

pub mod client;
pub mod request;

mod auth;
mod body;
mod dispatch;
mod proxy;
mod qs;
mod respond;
mod routes;
mod routing;
mod serve;

#[cfg(test)]
mod tests;

#[cfg(test)]
use dispatch::Clients;
use dispatch::{App, Bridges};
#[cfg(test)]
use proxy::resource::AnswerLimits;
use proxy::target::BlockPolicy;
use serve::Server;

/// The port the interface is served on unless the host asks for another.
pub const DEFAULT_PORT: u16 = 19527;

/// The address the interface is served on unless the host asks for another: every
/// interface, since the point of a LAN interface is to be reached from other machines.
/// Tests pass `127.0.0.1` instead.
pub const DEFAULT_BIND: IpAddr = IpAddr::V4(Ipv4Addr::UNSPECIFIED);

/// The cookie through which `/tool/:projectId` hands the LAN token to a project page.
pub const LAN_AUTH_COOKIE_NAME: &str = "the_world_lan_auth";
/// The header that may carry the LAN token.
pub const LAN_AUTH_HEADER_NAME: &str = "x-the-world-lan-token";
/// The query parameter that may carry the LAN token.
pub const LAN_AUTH_QUERY_PARAM: &str = "the_world_lan_token";

/// How large a request body may be, in bytes, by content type.
pub mod limit {
    /// `application/json` bodies.
    pub const JSON_BODY: usize = 10 * 1024 * 1024;
    /// `application/x-www-form-urlencoded` bodies.
    pub const URLENCODED_BODY: usize = 100 * 1024;
    /// `application/xml`, `text/xml` and `text/plain` bodies.
    pub const TEXT_BODY: usize = 2 * 1024 * 1024;
}

/// How long the interface waits for an answer before it answers the client instead.
pub mod timeout {
    use std::time::Duration;

    /// The harness, for anything but starting a project.
    pub const HARNESS: Duration = Duration::from_secs(15);
    /// The harness, for `project.dev.start`, which may have to install dependencies.
    pub const PROJECT_START: Duration = Duration::from_secs(300);
    /// The host, for anything but a chat or an IM message.
    pub const HOST: Duration = Duration::from_secs(30);
}

/// The RPC methods the service answers through [`LanApi::dispatch`].
pub mod method {
    /// Start: `{ port?, bind?, authToken? }`.
    pub const START: &str = "lan.api.start";
    /// Stop: `{}`.
    pub const STOP: &str = "lan.api.stop";
    /// Status: `{}`.
    pub const STATUS: &str = "lan.api.status";
}

/// Why an RPC to the service failed. The codes are for the host to tell one from
/// another; the words in `message` are shown to the person.
pub mod code {
    /// The RPC's own parameters do not make sense.
    pub const INVALID_ARGUMENT: &str = "invalid-argument";
    /// There is no host and harness to serve the interface for.
    pub const UNAVAILABLE: &str = "unavailable";
    /// Something inside the service broke.
    pub const INTERNAL: &str = "internal";
}

/// What to serve the interface on, and who answers for it.
#[derive(Clone)]
pub struct StartOptions {
    /// The port to listen on. `0` asks the system for a free one, which is what tests use.
    pub port: u16,
    /// The address to listen on. [`DEFAULT_BIND`] is every interface; tests pass `127.0.0.1`.
    pub bind: IpAddr,
    /// The token that admits a request which is neither from this machine nor trusted.
    /// `None` or blank keeps the token the service already has, the one it generated when
    /// it was created: 48 lowercase hex digits, like the TypeScript server's.
    pub auth_token: Option<String>,
    /// The host, asked for what only it can do.
    pub host: Arc<dyn HostBridge>,
    /// The rest of the harness, asked for the `project.*` methods.
    pub harness: Arc<dyn HarnessBridge>,
}

impl StartOptions {
    /// Options that serve on every interface at [`DEFAULT_PORT`] and keep the current token.
    pub fn new(host: Arc<dyn HostBridge>, harness: Arc<dyn HarnessBridge>) -> Self {
        Self {
            port: DEFAULT_PORT,
            bind: DEFAULT_BIND,
            auth_token: None,
            host,
            harness,
        }
    }
}

/// How the interface is doing, as the RPC returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiStatus {
    /// Whether requests are being accepted.
    pub listening: bool,
    /// The port that was asked for; after a start on port `0`, the one that was bound.
    pub port: u16,
    /// The token that is being accepted right now.
    pub auth_token: String,
    /// Why the last start did not work, if it did not.
    pub error: Option<String>,
}

impl ApiStatus {
    /// The JSON the RPC returns: `listening`, `port`, `authToken` and, when there is one, `error`.
    pub fn to_value(&self) -> Value {
        let mut status = Map::new();
        status.insert("listening".to_owned(), Value::Bool(self.listening));
        status.insert("port".to_owned(), json!(self.port));
        status.insert(
            "authToken".to_owned(),
            Value::String(self.auth_token.clone()),
        );
        if let Some(error) = &self.error {
            status.insert("error".to_owned(), Value::String(error.clone()));
        }
        Value::Object(status)
    }
}

/// Why an RPC to the service failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiError {
    /// One of the [`code`] constants.
    pub code: &'static str,
    /// What went wrong, in words.
    pub message: String,
}

impl ApiError {
    /// An error with its code and its words.
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// The JSON-RPC error object for this error.
    pub fn to_value(&self) -> Value {
        json!({ "code": self.code, "message": self.message })
    }
}

/// Where the last start left the service.
#[derive(Default)]
struct State {
    bridges: Option<Bridges>,
    running: Option<Server>,
    port: u16,
    error: Option<String>,
}

/// The 19527 interface.
///
/// Create it before anything is served; `core` holds it and calls [`start`](Self::start)
/// when the host asks.
pub struct LanApi {
    /// The token to accept, replaced whenever a start brings another one.
    token: watch::Sender<Arc<str>>,
    state: Mutex<State>,
    /// Held across a start or a stop, so that two of them cannot both take the server away.
    lifecycle: tokio::sync::Mutex<()>,
    /// The resource proxy's rule for which addresses are off limits.
    policy: BlockPolicy,
    /// The clients the proxies fetch with, once a test brings its own.
    #[cfg(test)]
    clients: Option<Clients>,
    /// How long a request body may take to come in, once a test makes it shorter.
    #[cfg(test)]
    body_timeout: Option<std::time::Duration>,
    /// The limits on an answer the resource proxy decodes, once a test makes them smaller.
    #[cfg(test)]
    answer_limits: Option<AnswerLimits>,
    /// How many compressed bodies are inflated at the same time, once a test makes it fewer.
    #[cfg(test)]
    inflating: Option<usize>,
}

impl Default for LanApi {
    fn default() -> Self {
        Self::new()
    }
}

impl LanApi {
    /// A service that is not serving, has no host and no harness, and holds a fresh token.
    pub fn new() -> Self {
        Self {
            token: watch::channel(generate_token()).0,
            state: Mutex::new(State::default()),
            lifecycle: tokio::sync::Mutex::new(()),
            policy: Arc::new(proxy::target::is_off_limits),
            #[cfg(test)]
            clients: None,
            #[cfg(test)]
            body_timeout: None,
            #[cfg(test)]
            answer_limits: None,
            #[cfg(test)]
            inflating: None,
        }
    }

    /// The same service, with the host and the harness that `lan.api.start` will use
    /// when it is called instead of [`start`](Self::start).
    pub fn with_bridges(self, host: Arc<dyn HostBridge>, harness: Arc<dyn HarnessBridge>) -> Self {
        self.with_state(|state| {
            state.bridges = Some(Bridges { host, harness });
        });
        self
    }

    /// Tests fetch through the resource proxy from a server on the loopback address, which
    /// the real rule keeps out; they bring their own rule.
    #[cfg(test)]
    pub(crate) fn with_policy(mut self, policy: BlockPolicy) -> Self {
        self.policy = policy;
        self
    }

    /// Tests fetch through the resource proxy from a server whose certificate no system
    /// store knows; they bring their own clients.
    #[cfg(test)]
    pub(crate) fn with_clients(mut self, clients: Clients) -> Self {
        self.clients = Some(clients);
        self
    }

    /// Tests try a request body that never finishes without waiting a minute for it; they
    /// bring their own wait.
    #[cfg(test)]
    pub(crate) fn with_body_timeout(mut self, wait: std::time::Duration) -> Self {
        self.body_timeout = Some(wait);
        self
    }

    /// Tests try an answer too large for the resource proxy to decode without making one
    /// the size of the real limit; they bring their own limits.
    #[cfg(test)]
    pub(crate) fn with_answer_limits(mut self, limits: AnswerLimits) -> Self {
        self.answer_limits = Some(limits);
        self
    }

    /// Tests try what waits when fewer compressed bodies are inflated at a time than
    /// `body::MAX_INFLATING`; they bring their own number of places.
    #[cfg(test)]
    pub(crate) fn with_inflating(mut self, places: usize) -> Self {
        self.inflating = Some(places);
        self
    }

    /// The places to inflate a compressed body in behind the listener: what
    /// [`with_inflating`](Self::with_inflating) set, or `body::MAX_INFLATING` of them. For a
    /// test that holds the places itself; `None` when nothing is being served.
    #[cfg(test)]
    pub(crate) fn inflating(&self) -> Option<Arc<tokio::sync::Semaphore>> {
        self.with_state(|state| {
            state
                .running
                .as_ref()
                .map(|server| server.app().inflating())
        })
    }

    /// Serves the interface.
    ///
    /// Asked for the address and port it is already serving on (port `0` being any port), it
    /// keeps the listener (and with it the connections that are open) and only takes over the
    /// token and the bridges. Asked for another address or port, it stops first. When the port
    /// cannot be bound that is not a failure of this call: the returned status says so in
    /// `error`.
    pub async fn start(&self, options: StartOptions) -> ApiStatus {
        let _turn = self.lifecycle.lock().await;

        if let Some(token) = options
            .auth_token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
        {
            self.token.send_replace(Arc::from(token));
        }
        let bridges = Bridges {
            host: options.host,
            harness: options.harness,
        };

        // Port `0` asks for any port, and a listener on this address already has one.
        let same_address = |server: &Server| {
            server.local.ip() == options.bind
                && (options.port == 0 || server.local.port() == options.port)
        };
        // The bridges are kept for `lan.api.start`, whether or not anything is listening.
        let kept = self.with_state(|state| {
            state.bridges = Some(bridges.clone());
            state.running.as_ref().is_some_and(same_address)
        });
        if kept {
            // The listener stays, and with it the connections that are open; only the
            // host and the harness are handed over.
            self.with_state(|state| {
                state.error = None;
                if let Some(server) = state.running.as_mut().filter(|server| same_address(server)) {
                    server.replace_bridges(bridges);
                }
            });
            return self.status();
        }

        if let Some(previous) = self.with_state(|state| state.running.take()) {
            previous.shutdown().await;
        }

        let address = SocketAddr::new(options.bind, options.port);
        let started = match TcpListener::bind(address).await {
            Ok(listener) => match listener.local_addr() {
                Ok(local) => match self.service(bridges) {
                    Ok(app) => Ok(serve::spawn(listener, local, Arc::new(app))),
                    Err(error) => Err(format!("Could not start the LAN interface: {error}")),
                },
                Err(error) => Err(format!("Could not listen on {address}: {error}")),
            },
            Err(error) => Err(format!("Could not listen on {address}: {error}")),
        };

        self.with_state(|state| match started {
            Ok(server) => {
                state.port = server.local.port();
                state.running = Some(server);
                state.error = None;
            }
            Err(error) => {
                state.port = options.port;
                state.running = None;
                state.error = Some(error);
            }
        });
        self.status()
    }

    /// Stops serving. Requests still being answered get a few seconds to finish. When
    /// this returns the port is free. Calling it when nothing is served does nothing.
    pub async fn stop(&self) -> ApiStatus {
        let _turn = self.lifecycle.lock().await;
        let server = self.with_state(|state| {
            state.error = None;
            state.running.take()
        });
        if let Some(server) = server {
            server.shutdown().await;
        }
        self.status()
    }

    /// How the interface is doing right now.
    pub fn status(&self) -> ApiStatus {
        let token = self.current_token();
        self.with_state(|state| ApiStatus {
            listening: state.running.is_some(),
            port: state.port,
            auth_token: token,
            error: state.error.clone(),
        })
    }

    /// Answers the `lan.api.*` RPCs: [`method::START`], [`method::STOP`] and
    /// [`method::STATUS`], each returning [`ApiStatus`]. Any other method name is not
    /// this service's business and gets `None`.
    pub async fn dispatch(&self, method: &str, params: Value) -> Option<Result<Value, ApiError>> {
        if !params.is_object() && !params.is_null() {
            return Some(Err(ApiError::new(
                code::INVALID_ARGUMENT,
                "params must be an object",
            )));
        }

        match method {
            method::START => {
                let (port, bind, auth_token) = match start_params(&params) {
                    Ok(options) => options,
                    Err(error) => return Some(Err(error)),
                };
                let bridges = match self.with_state(|state| state.bridges.clone()) {
                    Some(bridges) => bridges,
                    None => {
                        return Some(Err(ApiError::new(
                            code::UNAVAILABLE,
                            "LAN API has no host and harness to serve for; call lan.api.start with them or start it directly",
                        )))
                    }
                };
                let status = self
                    .start(StartOptions {
                        port,
                        bind,
                        auth_token,
                        host: bridges.host,
                        harness: bridges.harness,
                    })
                    .await;
                Some(Ok(status.to_value()))
            }
            method::STOP => Some(Ok(self.stop().await.to_value())),
            method::STATUS => Some(Ok(self.status().to_value())),
            _ => None,
        }
    }

    /// The service that goes behind the listener, with the clients a test chose when it
    /// chose any.
    fn service(&self, bridges: Bridges) -> Result<App, reqwest::Error> {
        let app = App::new(self.token.subscribe(), bridges, self.policy.clone())?;
        #[cfg(test)]
        let app = match &self.clients {
            Some(clients) => app.with_clients(clients.clone()),
            None => app,
        };
        #[cfg(test)]
        let app = match self.body_timeout {
            Some(wait) => app.with_body_timeout(wait),
            None => app,
        };
        #[cfg(test)]
        let app = match self.answer_limits {
            Some(limits) => app.with_answer_limits(limits),
            None => app,
        };
        #[cfg(test)]
        let app = match self.inflating {
            Some(places) => app.with_inflating(places),
            None => app,
        };
        Ok(app)
    }

    fn current_token(&self) -> String {
        self.token.borrow().to_string()
    }

    fn with_state<T>(&self, update: impl FnOnce(&mut State) -> T) -> T {
        // A panic in another thread while the lock was held says nothing about the state,
        // which is only ever read and written here.
        match self.state.lock() {
            Ok(mut state) => update(&mut state),
            Err(poisoned) => update(&mut poisoned.into_inner()),
        }
    }
}

/// Reads the optional `port`, `bind` and `authToken` of `lan.api.start`.
fn start_params(params: &Value) -> Result<(u16, IpAddr, Option<String>), ApiError> {
    let field = |name: &str| params.get(name).filter(|value| !value.is_null());

    let port = match field("port") {
        None => DEFAULT_PORT,
        Some(value) => match value.as_u64() {
            Some(port) if port <= u16::MAX as u64 => port as u16,
            _ => {
                return Err(ApiError::new(
                    code::INVALID_ARGUMENT,
                    "port must be an integer between 0 and 65535",
                ))
            }
        },
    };

    let bind = match field("bind") {
        None => DEFAULT_BIND,
        Some(Value::String(text)) => match text.trim().parse::<IpAddr>() {
            Ok(bind) => bind,
            Err(_) => {
                return Err(ApiError::new(
                    code::INVALID_ARGUMENT,
                    "bind must be an IP address, such as 127.0.0.1",
                ))
            }
        },
        Some(_) => {
            return Err(ApiError::new(
                code::INVALID_ARGUMENT,
                "bind must be an IP address, such as 127.0.0.1",
            ))
        }
    };

    let auth_token = match field("authToken") {
        None => None,
        Some(Value::String(token)) => Some(token.clone()),
        Some(_) => {
            return Err(ApiError::new(
                code::INVALID_ARGUMENT,
                "authToken must be a string",
            ))
        }
    };

    Ok((port, bind, auth_token))
}

/// 24 random bytes as 48 lowercase hex digits: what `randomBytes(24).toString('hex')`
/// gave the TypeScript server. A UUIDv4 is 16 random bytes, so two of them are enough.
fn generate_token() -> Arc<str> {
    let text = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    Arc::from(&text[..48])
}
