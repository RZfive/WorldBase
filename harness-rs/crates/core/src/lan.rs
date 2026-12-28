//! The LAN side of the harness, wired together.
//!
//! Three crates do the work, and none of them can depend on this one:
//! `worldbase-lan` (discovery, and the channel between instances),
//! `worldbase-online-groups` and `worldbase-lan-api`. So none of them can
//! reach the hub to run an Agent, read a project or ask the host something.
//! This module is the wiring between them and the rest of the harness:
//!
//! - [`Lan`] holds the three services and answers the host's
//!   `lan.channel.*`, `lan.api.*` and `onlineGroups.*` requests;
//! - [`LanHost`] is the [`HostBridge`] and the [`HarnessBridge`] the services
//!   are given, so that what they ask of "the host" or of "the rest of the
//!   harness" arrives where it would have over the host channel;
//! - [`Lan`] keeps what discovery announces in step with what the online
//!   groups say this instance is, and with whether the channel is there to
//!   answer for it.
//!
//! Nothing listens and nothing is sent until the host calls
//! `onlineGroups.start`.

mod rooms;
mod tasks;

use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::task::JoinHandle;

use worldbase_lan::bridge::{request::RUN_AGENT, HarnessBridge, HostBridge, AGENT_REQUEST_TIMEOUT};
use worldbase_lan::channel::{
    service::{StartOptions as ChannelStart, DEFAULT_PORT as CHANNEL_PORT},
    Channel, LanError,
};
use worldbase_lan::{DiscoveryIdentity, DiscoveryService, DiscoveryStatus};
use worldbase_lan_api::{
    code as api_code, request::timeout_of, ApiError, LanApi, StartOptions as InterfaceStart,
    DEFAULT_BIND as INTERFACE_BIND, DEFAULT_PORT as INTERFACE_PORT,
};
use worldbase_online_groups::{code as group_code, GroupError, OnlineGroups, OpenOptions};
use worldbase_protocol::event::{now_rfc3339, EventFrame, EventKind};
use worldbase_protocol::rpc::{
    ErrorObject, INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, SERVER_ERROR,
};
use worldbase_protocol::types::Capabilities;

use crate::dispatcher::{self, ConnectionContext};
use crate::hub::Hub;

/// How often discovery is looked at, to be started again when it has
/// stopped. The TypeScript service had the same timer.
const DISCOVERY_CHECK: Duration = Duration::from_secs(30);

/// Said of every call to the online groups before the host has started them.
const NOT_STARTED: &str = "在线群组还没有启动。";

/// What publishing an announcement needs of discovery. [`DiscoveryService`]
/// is it. The tests bring one that only remembers, since a test that started
/// the real one would send on the LAN.
trait DiscoveryControl: Send + Sync {
    fn status(&self) -> DiscoveryStatus;
    fn start(&self, identity: DiscoveryIdentity) -> anyhow::Result<DiscoveryStatus>;
    fn update(&self, identity: DiscoveryIdentity) -> anyhow::Result<DiscoveryStatus>;
    fn stop(&self);
}

impl DiscoveryControl for Arc<DiscoveryService> {
    fn status(&self) -> DiscoveryStatus {
        DiscoveryService::status(self)
    }

    fn start(&self, identity: DiscoveryIdentity) -> anyhow::Result<DiscoveryStatus> {
        let _ = &identity;
        #[cfg(not(test))]
        return DiscoveryService::start(self, identity);
        // Nothing in this crate's tests may announce on a real network: a
        // test that gets here has started `Hub::lan` instead of a `Lan` made
        // for it (see the tests of this module).
        #[cfg(test)]
        panic!("a test asked the real LAN discovery to start");
    }

    fn update(&self, identity: DiscoveryIdentity) -> anyhow::Result<DiscoveryStatus> {
        DiscoveryService::update(self, identity)
    }

    fn stop(&self) {
        DiscoveryService::stop(self);
    }
}

/// What this instance is to announce, and whether there is anything for the
/// others to reach when they have heard it.
struct Announcement {
    /// Whether the person wants this instance to be found at all.
    enabled: bool,
    /// Whether the channel is listening where the announcement would say.
    reachable: bool,
    identity: DiscoveryIdentity,
}

/// What is to be done with what discovery announces.
#[derive(Debug, PartialEq, Eq)]
enum Publication {
    /// Nothing: discovery is already saying the right thing, or has nothing
    /// to say.
    Leave,
    /// Discovery is announcing this instance and must stop.
    Stop,
    /// Discovery is announcing; it is to say this instead.
    Update(DiscoveryIdentity),
    /// Discovery is not running; it is to start saying this.
    Start(DiscoveryIdentity),
}

/// What to do with discovery, given what this instance is, how discovery is
/// and what it was last told.
///
/// An instance that is switched off, or that cannot be reached where its
/// announcement would send the others, is not announced: being heard of and
/// then not answering is worse for the person looking at the list than not
/// being there. A discovery that has stopped is started again whatever was
/// announced before, which is what keeps it running.
fn publication(
    wanted: &Announcement,
    discovery: &DiscoveryStatus,
    announced: Option<&DiscoveryIdentity>,
) -> Publication {
    if !wanted.enabled || !wanted.reachable {
        return if discovery.running {
            Publication::Stop
        } else {
            Publication::Leave
        };
    }
    if wanted.identity.base_url.is_empty() {
        // Nowhere the others could reach this instance, so nothing to tell them.
        return Publication::Leave;
    }
    if !discovery.running {
        return Publication::Start(wanted.identity.clone());
    }
    if announced == Some(&wanted.identity) {
        Publication::Leave
    } else {
        Publication::Update(wanted.identity.clone())
    }
}

/// Whether discovery is to go on with the socket it has, or is to be started
/// over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Publish {
    /// Say what this instance is now.
    Current,
    /// Say it on a new socket, whatever is the matter with the one that is
    /// open: whatever keeps discovery from working, a permission or a
    /// firewall rule, is fixed outside the app and takes effect on a new one.
    Restart,
}

/// What the host may leave out of `onlineGroups.start`, and what it gets
/// then.
struct Defaults {
    channel_port: u16,
    channel_bind: IpAddr,
    interface_port: u16,
    interface_bind: IpAddr,
}

impl Defaults {
    /// The two ports everybody knows this instance by, on every interface:
    /// the point of them is to be reached from other machines.
    fn network() -> Self {
        Self {
            channel_port: CHANNEL_PORT,
            channel_bind: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            interface_port: INTERFACE_PORT,
            interface_bind: INTERFACE_BIND,
        }
    }

    /// Any free port, on the loopback address only.
    #[cfg(test)]
    fn loopback() -> Self {
        Self {
            channel_port: 0,
            channel_bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            interface_port: 0,
            interface_bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
        }
    }
}

/// The parameters of `onlineGroups.start`.
struct StartParams {
    /// Where the identity, the record of peer certificates and the groups
    /// are kept. The host passes `<userData>/online-groups`.
    data_dir: String,
    /// What the machine is called, and the version the host is at. The
    /// online-group crate finds both for itself; the host knows better.
    hostname: Option<String>,
    app_version: Option<String>,
    channel_port: Option<u16>,
    channel_bind: Option<IpAddr>,
    lan_api_port: Option<u16>,
    lan_api_bind: Option<IpAddr>,
    /// The token the 19527 interface admits a request from another machine
    /// with. Left out, the one it already has stays.
    lan_api_auth_token: Option<String>,
}

impl StartParams {
    /// Reads the parameters, one field at a time. A name nobody knows and a
    /// value of the wrong kind are each refused by name: let either pass
    /// unnoticed and the host would go on believing it had set something it
    /// had not.
    fn read(params: Value) -> Result<Self, ErrorObject> {
        let refused =
            |what: String| ErrorObject::invalid_params(format!("onlineGroups.start: {what}"));
        let Value::Object(fields) = params else {
            return Err(refused("params must be an object".to_owned()));
        };
        const KNOWN: [&str; 8] = [
            "dataDir",
            "hostname",
            "appVersion",
            "channelPort",
            "channelBind",
            "lanApiPort",
            "lanApiBind",
            "lanApiAuthToken",
        ];
        if let Some(name) = fields.keys().find(|name| !KNOWN.contains(&name.as_str())) {
            return Err(refused(format!(
                "{name} is not a parameter of onlineGroups.start"
            )));
        }
        // An argument left out and one passed as `null` are both not given.
        let given = |name: &str| fields.get(name).filter(|value| **value != Value::Null);
        let text = |name: &str| match given(name) {
            None => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            Some(value) => Err(refused(format!(
                "{name} must be a string, not {}",
                kind(value)
            ))),
        };
        let port = |name: &str| match given(name) {
            None => Ok(None),
            Some(Value::Number(number)) => number
                .as_u64()
                .and_then(|number| u16::try_from(number).ok())
                .map(Some)
                .ok_or_else(|| {
                    refused(format!(
                        "{name} must be a port number from 0 to 65535, not {number}"
                    ))
                }),
            Some(value) => Err(refused(format!(
                "{name} must be a port number from 0 to 65535, not {}",
                kind(value)
            ))),
        };
        let address = |name: &str| {
            text(name)?.map_or(Ok(None), |text| {
                text.parse::<IpAddr>().map(Some).map_err(|_| {
                    refused(format!(
                        "{name} must be an IP address, such as 127.0.0.1, not {text:?}"
                    ))
                })
            })
        };
        Ok(Self {
            data_dir: text("dataDir")?.unwrap_or_default(),
            hostname: text("hostname")?,
            app_version: text("appVersion")?,
            channel_port: port("channelPort")?,
            channel_bind: address("channelBind")?,
            lan_api_port: port("lanApiPort")?,
            lan_api_bind: address("lanApiBind")?,
            lan_api_auth_token: text("lanApiAuthToken")?,
        })
    }
}

/// What a JSON value is, in words, for a refusal.
fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

/// The online groups as opened by a start.
#[derive(Clone)]
struct Opened {
    service: OnlineGroups,
    connect: Arc<worldbase_online_groups::connect::Connect>,
    data_dir: PathBuf,
}

/// The LAN side of one harness: discovery, the channel between instances,
/// the online groups and the 19527 interface, with the wiring to the hub.
///
/// Made by [`Lan::new`] and held by the hub. Nothing listens until the host
/// calls `onlineGroups.start` ([`Lan::dispatch`]).
pub struct Lan {
    /// The channel between instances. It reads whoever is announcing off the
    /// same discovery the rest of the harness holds.
    channel: Arc<Channel>,
    /// The 19527 interface.
    interface: Arc<LanApi>,
    discovery: Arc<dyn DiscoveryControl>,
    /// The groups, from the first `onlineGroups.start`. They stay open after
    /// a stop: their files can still be read.
    groups: tokio::sync::RwLock<Option<Opened>>,
    /// What the three services are given as the host and as the harness.
    host: Arc<LanHost>,
    /// What was last handed to discovery. `None` while this module is not
    /// announcing: nothing was started, or it was all taken back.
    announced: Mutex<Option<DiscoveryIdentity>>,
    /// One announcement at a time.
    publishing: tokio::sync::Mutex<()>,
    /// A start and a stop one at a time.
    lifecycle: tokio::sync::Mutex<()>,
    /// The task that starts discovery again when it has stopped.
    keeper: Mutex<Option<JoinHandle<()>>>,
    defaults: Defaults,
}

/// Where the LAN crates are let into the hub.
///
/// It is held weakly: the hub holds the services, and the services hold this.
struct LanHost {
    hub: OnceLock<Weak<Hub>>,
}

/// Said when the hub is gone, which is only while the process ends.
const HUB_GONE: &str = "the harness is shutting down";

/// The stream that events for the host are sent under. It is no stream:
/// nothing is kept under it for a resume, since nobody answers them.
const HOST_EVENT_STREAM: &str = "host:event";

/// How long the host gets to answer a request of `kind` from the LAN crates.
fn host_timeout(kind: &str) -> Duration {
    if kind == RUN_AGENT {
        AGENT_REQUEST_TIMEOUT
    } else {
        timeout_of(kind)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Nothing is half-written under these locks: they are let go of before
    // anything that can fail is done.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn group_error(error: GroupError) -> ErrorObject {
    let code = match error.code.as_str() {
        group_code::INVALID_ARGUMENT => INVALID_PARAMS,
        group_code::UNKNOWN_METHOD => METHOD_NOT_FOUND,
        group_code::IO | group_code::INTERNAL => INTERNAL_ERROR,
        _ => SERVER_ERROR,
    };
    ErrorObject::with_data(code, error.message, json!({ "code": error.code }))
}

/// A fault of the channel as a JSON-RPC error, with the whole fault in
/// `data`: it is one object on the wire, with its own code and words.
fn lan_error(error: LanError) -> ErrorObject {
    let code = if matches!(error, LanError::Internal { .. }) {
        INTERNAL_ERROR
    } else {
        SERVER_ERROR
    };
    let data = serde_json::to_value(&error).unwrap_or(Value::Null);
    ErrorObject::with_data(code, error.to_string(), data)
}

/// A refusal of the 19527 interface's own requests as a JSON-RPC error.
fn api_error(error: ApiError) -> ErrorObject {
    let code = if error.code == api_code::INVALID_ARGUMENT {
        INVALID_PARAMS
    } else {
        SERVER_ERROR
    };
    ErrorObject::with_data(code, error.message, json!({ "code": error.code }))
}

fn not_started() -> ErrorObject {
    ErrorObject::with_data(SERVER_ERROR, NOT_STARTED, json!({ "code": "not-started" }))
}

/// The only methods of the rest of the harness the 19527 interface may call,
/// as a prefix: its project routes. Anything else, were it ever asked for by
/// a route or by a client through one, is refused here, an interface that
/// reached `exec.run` or the online groups would be the whole desktop handed
/// to whoever is on the network.
const INTERFACE_REACHES: &str = "project.";

impl Lan {
    /// The LAN services for a harness. `discovery` is the service the hub
    /// already holds, so that the channel and the host's `lan.discovery.*`
    /// requests see the same peers.
    pub fn new(discovery: Arc<DiscoveryService>) -> Self {
        Self::with(
            Channel::new(Arc::clone(&discovery)),
            // Announcing goes through the same service, as what
            // `DiscoveryControl` is implemented for.
            Arc::new(discovery),
            Defaults::network(),
        )
    }

    /// Services for a test: nothing is announced on a real network, and
    /// whatever is started listens on the loopback address at a free port.
    #[cfg(test)]
    fn for_test(discovery: Arc<dyn DiscoveryControl>) -> Self {
        Self::with(
            Channel::new(Arc::new(DiscoveryService::new())),
            discovery,
            Defaults::loopback(),
        )
    }

    fn with(channel: Channel, discovery: Arc<dyn DiscoveryControl>, defaults: Defaults) -> Self {
        let host = Arc::new(LanHost {
            hub: OnceLock::new(),
        });
        let interface = Arc::new(LanApi::new().with_bridges(host.clone(), host.clone()));
        Self {
            channel: Arc::new(channel.with_task_host(host.clone())),
            interface,
            discovery,
            groups: tokio::sync::RwLock::new(None),
            host,
            announced: Mutex::new(None),
            publishing: tokio::sync::Mutex::new(()),
            lifecycle: tokio::sync::Mutex::new(()),
            keeper: Mutex::new(None),
            defaults,
        }
    }

    /// Lets the services reach `hub`. Called once, right after the hub is
    /// made; until then every request of theirs fails as unanswered.
    pub fn attach(&self, hub: &Arc<Hub>) {
        let _ = self.host.hub.set(Arc::downgrade(hub));
    }

    /// Answers one of the LAN methods: `lan.channel.*`, `lan.api.*` and
    /// `onlineGroups.*`. Any other name is said not to be found, as it would
    /// be by the dispatcher.
    ///
    /// Every method under those prefixes is answered here, the ones nobody
    /// has heard of included. `onlineGroups.<action>` takes the positional
    /// arguments of the window's call as a JSON array, and the online-group
    /// crate answers it.
    pub async fn dispatch(
        self: &Arc<Self>,
        method: &str,
        params: Value,
    ) -> Result<Value, ErrorObject> {
        if let Some(name) = method.strip_prefix("lan.channel.") {
            if !matches!(
                name,
                "start"
                    | "stop"
                    | "status"
                    | "taskAccess"
                    | "relayStatus"
                    | "configureRelay"
                    | "previewInvite"
                    | "redeemInvite"
            ) {
                return Err(ErrorObject::method_not_found(method));
            }
            let answer = match self.channel.dispatch(method, params).await {
                Some(answer) => answer.map_err(lan_error),
                None => Err(ErrorObject::method_not_found(method)),
            };
            // Whether the channel listens decides whether this instance can
            // be reached, which is half of what decides whether it is
            // announced.
            self.publish(Publish::Current).await;
            return answer;
        }
        if let Some(name) = method.strip_prefix("lan.api.") {
            if !matches!(name, "start" | "stop" | "status") {
                return Err(ErrorObject::method_not_found(method));
            }
            return match self.interface.dispatch(method, params).await {
                Some(answer) => answer.map_err(api_error),
                None => Err(ErrorObject::method_not_found(method)),
            };
        }
        if let Some(name) = method.strip_prefix("onlineGroups.") {
            return match name {
                "connect" => {
                    let opened = self.opened().await.ok_or_else(not_started)?;
                    let input = params
                        .get(0)
                        .cloned()
                        .ok_or_else(|| ErrorObject::invalid_params("连接参数无效"))?;
                    opened.connect.call(input).await.map_err(group_error)
                }
                "start" => {
                    let started = self.start(params).await?;
                    // From here on discovery is started again whenever it
                    // stops, and the groups are announced as they are now.
                    self.keep_discovery_running();
                    self.publish(Publish::Current).await;
                    Ok(started)
                }
                "stop" => self.stop().await,
                action => self.group_call(action, params).await,
            };
        }
        Err(ErrorObject::method_not_found(method))
    }

    /// `onlineGroups.start`: opens the groups, serves the interface, opens
    /// the channel and begins the background work. Announcing is left to the
    /// caller.
    ///
    /// A port that cannot be had is not a failure of this call. It is said in
    /// the status that comes back, and the person is shown why nobody can
    /// reach this instance; everything else is started all the same.
    async fn start(&self, params: Value) -> Result<Value, ErrorObject> {
        let params = StartParams::read(params)?;
        let data_dir = PathBuf::from(params.data_dir.trim());
        if data_dir.as_os_str().is_empty() {
            return Err(ErrorObject::invalid_params(
                "onlineGroups.start: dataDir is required",
            ));
        }
        let _one_at_a_time = self.lifecycle.lock().await;

        let groups = self.open_groups(&data_dir).await?;
        if params.hostname.is_some() || params.app_version.is_some() {
            // What the host leaves out stays as the crate found it.
            let found = groups.discovery_identity();
            groups.set_host_facts(
                params.hostname.unwrap_or(found.hostname),
                params.app_version.unwrap_or(found.app_version),
            );
        }

        // The interface first and the channel after it: from the moment the
        // others hear of this instance, both are there to answer it.
        let interface = self
            .interface
            .start(InterfaceStart {
                port: params.lan_api_port.unwrap_or(self.defaults.interface_port),
                bind: params.lan_api_bind.unwrap_or(self.defaults.interface_bind),
                auth_token: params.lan_api_auth_token,
                host: self.host.clone(),
                harness: self.host.clone(),
            })
            .await;
        let channel = self
            .channel
            .start(ChannelStart {
                port: params.channel_port.unwrap_or(self.defaults.channel_port),
                bind: params.channel_bind.unwrap_or(self.defaults.channel_bind),
                instance_id: groups.instance_id().to_string(),
                data_dir,
                handshake_timeout: None,
                header_timeout: None,
                request_timeout: None,
                max_connections: None,
            })
            .await;

        groups.start();
        if let Some(opened) = self.opened().await {
            if let Err(problem) = opened.connect.restore().await {
                tracing::warn!(code=%problem.code,"account profiles could not be restored");
            }
        }

        Ok(json!({
            "instanceId": groups.instance_id(),
            "channel": channel,
            "lanApi": interface.to_value(),
        }))
    }

    /// `onlineGroups.stop`: stops announcing, stops the background work, and
    /// closes the channel and the interface. The groups stay open, so that
    /// their files can still be read.
    async fn stop(&self) -> Result<Value, ErrorObject> {
        let _one_at_a_time = self.lifecycle.lock().await;
        // Discovery goes first: nobody is to be told of this instance after
        // this moment and sent on to a port that no longer answers. From the
        // first start on, announcing is this module's, whoever started
        // discovery. No announcement slips in between: `publish` takes the
        // same lock.
        {
            let _one_announcement = self.publishing.lock().await;
            if self.discovery.status().running {
                self.unannounce().await;
            }
        }
        self.stop_keeper();
        if let Some(opened) = self.opened().await {
            opened.service.stop();
            opened.connect.shutdown().await;
        }
        let channel = self.channel.stop().await;
        let interface = self.interface.stop().await;
        Ok(json!({ "channel": channel, "lanApi": interface.to_value() }))
    }

    /// The groups opened for `data_dir`, opened now if they were not. Opened
    /// for another directory before, those are shut and these are opened in
    /// their place.
    async fn open_groups(&self, data_dir: &Path) -> Result<OnlineGroups, ErrorObject> {
        if let Some(opened) = self
            .opened()
            .await
            .filter(|opened| opened.data_dir == data_dir)
        {
            return Ok(opened.service);
        }
        let mut slot = self.groups.write().await;
        // Read again under the write lock, in case a start got in while this
        // one was waiting for it.
        if let Some(opened) = slot.as_ref().filter(|opened| opened.data_dir == data_dir) {
            return Ok(opened.service.clone());
        }
        if let Some(previous) = slot.take() {
            previous.service.stop();
            previous.connect.shutdown().await;
        }
        let service = OnlineGroups::open(OpenOptions {
            data_dir: data_dir.to_path_buf(),
            host: self.host.clone(),
        })
        .map_err(group_error)?;
        // Before the channel is started, so that it answers from the first
        // moment the others can reach it.
        service.attach_channel(self.channel.clone());
        let opened = Opened {
            service: service.clone(),
            connect: Arc::new(worldbase_online_groups::connect::Connect::new(
                data_dir,
                self.host.clone(),
                true,
            )),
            data_dir: data_dir.to_path_buf(),
        };
        *slot = Some(opened.clone());
        Ok(service)
    }

    /// One `onlineGroups.<action>`: a call the window makes.
    async fn group_call(&self, action: &str, params: Value) -> Result<Value, ErrorObject> {
        let groups = self.opened().await.ok_or_else(not_started)?.service;
        if action == "refresh" && groups.discovery_enabled() {
            // A discovery that has stopped, or that is running and failing,
            // is started over rather than asked to go on (see
            // [`Publish::Restart`]).
            let discovery = self.discovery.status();
            if !discovery.running || discovery.error.is_some() {
                self.publish(Publish::Restart).await;
            }
        }
        let answer = groups.dispatch(action, params).await.map_err(group_error);
        // What is announced is made of the identity and of where the channel
        // says this instance is, and a call can change either.
        self.publish(Publish::Current).await;
        answer
    }

    /// Brings what discovery announces in line with what this instance is.
    /// Nothing happens while the host has not started the groups.
    async fn publish(&self, again: Publish) {
        let _one_at_a_time = self.publishing.lock().await;
        let Some(groups) = self.opened().await else {
            return;
        };
        let wanted = Announcement {
            enabled: groups.service.discovery_enabled(),
            reachable: self.channel.status().listening,
            identity: groups.service.discovery_identity(),
        };
        let running = self.discovery.status().running;
        if again == Publish::Restart && running {
            self.unannounce().await;
        }
        self.announce(&wanted).await;
    }

    /// Says `wanted` on discovery, or stops saying anything, by
    /// [`publication`]. A start the network refuses is logged and left for
    // the next look, which comes every [`DISCOVERY_CHECK`].
    async fn announce(&self, wanted: &Announcement) {
        let discovery = self.discovery.status();
        // Decided before anything is awaited: the lock of `announced` is a
        // std one, and is not held over an await point.
        let decision = publication(wanted, &discovery, lock(&self.announced).as_ref());
        match decision {
            Publication::Leave => {}
            Publication::Stop => self.unannounce().await,
            Publication::Update(identity) => {
                let _ = self.discovery.update(identity.clone());
                *lock(&self.announced) = Some(identity);
            }
            Publication::Start(identity) => {
                let control = Arc::clone(&self.discovery);
                let to_say = identity.clone();
                // Starting takes the socket from whoever was announcing
                // before and waits for it to let go, which it does within a
                // few hundred milliseconds: not on the runtime's thread.
                let started = tokio::task::spawn_blocking(move || control.start(to_say)).await;
                match started {
                    Ok(Ok(_)) => *lock(&self.announced) = Some(identity),
                    outcome => tracing::warn!(
                        error = %outcome.unwrap_err(),
                        "LAN discovery could not be started; it is tried again later"
                    ),
                }
            }
        }
    }

    /// Stops announcing, and forgets that this module ever asked for it.
    async fn unannounce(&self) {
        let control = Arc::clone(&self.discovery);
        // Stopping waits for the thread that announces to let go of the
        // socket, as starting does.
        let _ = tokio::task::spawn_blocking(move || control.stop()).await;
        *lock(&self.announced) = None;
    }

    /// From now on, every [`DISCOVERY_CHECK`], discovery is started again if
    /// it has stopped and this instance is to be found. It keeps going until
    /// [`Lan::stop`] or until the harness is let go of.
    fn keep_discovery_running(self: &Arc<Self>) {
        let mut keeper = lock(&self.keeper);
        if keeper.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        let lan = Arc::clone(self);
        *keeper = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(DISCOVERY_CHECK).await;
                lan.publish(Publish::Current).await;
            }
        }));
    }

    fn stop_keeper(&self) {
        if let Some(task) = lock(&self.keeper).take() {
            task.abort();
        }
    }

    async fn opened(&self) -> Option<Opened> {
        self.groups.read().await.clone()
    }
}

impl Drop for Lan {
    fn drop(&mut self) {
        // Both would otherwise go on until the runtime ends, holding what
        // they were started for. This is a stop, so a half-written keeper is
        // taken as it is.
        let keeper = self
            .keeper
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(task) = keeper.take() {
            task.abort();
        }
        if let Some(opened) = self.groups.try_read().ok().and_then(|slot| slot.clone()) {
            opened.service.stop();
        }
    }
}

#[async_trait]
impl HostBridge for LanHost {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        let hub = self
            .hub
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(|| HUB_GONE.to_string())?;
        use worldbase_lan::channel::task_link::{
            HOST_COMMAND, HOST_HISTORY, HOST_LIST, HOST_ROOMS,
        };
        if kind == HOST_ROOMS {
            return rooms::catalog(&hub);
        }
        if kind == HOST_HISTORY {
            return rooms::history(&hub, &payload);
        }
        if kind == HOST_COMMAND && !matches!(payload["kind"].as_str(), Some("bot" | "team")) {
            return tasks::command(&hub, payload).await;
        }
        // Its own stream, taken away with the answer: these are not chat
        // streams, and there is nothing in them to resume.
        let stream_id = format!("lan.request:{kind}:{}", uuid::Uuid::new_v4());
        let answer = hub
            .host_request(&stream_id, kind, payload, host_timeout(kind))
            .await;
        hub.remove_stream(&stream_id);
        let answer = answer.map_err(|error| error.to_string())?;
        if kind == HOST_LIST {
            return tasks::list(&hub, answer).await;
        }
        Ok(answer)
    }

    async fn notify(&self, event: &str, payload: Value) {
        let Some(hub) = self.hub.get().and_then(Weak::upgrade) else {
            return;
        };
        let _ = hub.event_tx.send(EventFrame {
            stream_id: HOST_EVENT_STREAM.to_string(),
            seq: 0,
            ts: now_rfc3339(),
            kind: EventKind::HostEvent {
                event: event.to_string(),
                payload,
            },
        });
        // What the online groups say this instance is may have changed with
        // whatever this is about.
        if event == "connect.changed" {
            return;
        }
        let lan = Arc::clone(&hub.lan);
        tokio::spawn(async move { lan.publish(Publish::Current).await });
    }
}

#[async_trait]
impl HarnessBridge for LanHost {
    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        if !method.starts_with(INTERFACE_REACHES) {
            return Err(format!(
                "the LAN interface does not reach {method}: only {INTERFACE_REACHES}*"
            ));
        }
        let hub = self
            .hub
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(|| HUB_GONE.to_string())?;
        // Asked the way the desktop host asks: the interface is served for it.
        let ctx = ConnectionContext::new(Capabilities::desktop());
        dispatcher::dispatch(&hub, &ctx, method, params)
            .await
            .map_err(|error| error.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use worldbase_lan::bridge::request::RESOLVE_AGENT;

    /// Discovery as a test has it: nothing is sent and nothing is heard, and
    /// everything asked of it is remembered.
    #[derive(Default)]
    struct RecordingDiscovery {
        recorded: Mutex<Recorded>,
    }

    struct Recorded {
        status: DiscoveryStatus,
        calls: Vec<String>,
        /// Whether a start is refused, as one is when the port cannot be had.
        refuse_starts: bool,
    }

    /// Discovery that is not running and says nothing.
    fn stopped() -> DiscoveryStatus {
        DiscoveryStatus {
            running: false,
            enabled: false,
            local: None,
            peers: Vec::new(),
            multicast_address: String::new(),
            port: 0,
            error: None,
            error_kind: None,
        }
    }

    impl Default for Recorded {
        fn default() -> Self {
            Self {
                status: stopped(),
                calls: Vec::new(),
                refuse_starts: false,
            }
        }
    }

    impl RecordingDiscovery {
        fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        fn calls(&self) -> Vec<String> {
            lock(&self.recorded).calls.clone()
        }

        /// As if discovery were running and announcing `identity`.
        fn listening(&self, identity: &DiscoveryIdentity) {
            let mut recorded = lock(&self.recorded);
            recorded.status.running = true;
            recorded.status.enabled = true;
            recorded.status.local = Some(identity.clone());
        }
    }

    impl DiscoveryControl for RecordingDiscovery {
        fn status(&self) -> DiscoveryStatus {
            lock(&self.recorded).status.clone()
        }

        fn start(&self, identity: DiscoveryIdentity) -> anyhow::Result<DiscoveryStatus> {
            let mut recorded = lock(&self.recorded);
            recorded
                .calls
                .push(format!("start {}", identity.display_name));
            anyhow::ensure!(
                !recorded.refuse_starts,
                "Could not listen on 127.0.0.1:19528"
            );
            recorded.status.running = true;
            recorded.status.enabled = true;
            recorded.status.local = Some(identity);
            Ok(recorded.status.clone())
        }

        fn update(&self, identity: DiscoveryIdentity) -> anyhow::Result<DiscoveryStatus> {
            let mut recorded = lock(&self.recorded);
            recorded
                .calls
                .push(format!("update {}", identity.display_name));
            recorded.status.local = Some(identity);
            Ok(recorded.status.clone())
        }

        fn stop(&self) {
            let mut recorded = lock(&self.recorded);
            recorded.calls.push("stop".to_owned());
            recorded.status.running = false;
            recorded.status.enabled = false;
            recorded.status.error = None;
        }
    }

    /// An identity with a name of its own and somewhere to be reached.
    fn named(display_name: &str) -> DiscoveryIdentity {
        DiscoveryIdentity {
            instance_id: "worldbase-ada".to_owned(),
            display_name: display_name.to_owned(),
            role: String::new(),
            avatar: String::new(),
            background: String::new(),
            tags: Vec::new(),
            base_url: "https://192.168.1.20:19529".to_owned(),
            app_version: "1.7.6".to_owned(),
            hostname: "this-machine".to_owned(),
            capabilities: Vec::new(),
            certificate: String::new(),
            groups: Vec::new(),
        }
    }

    /// What is to be announced, as a test states it.
    fn announcement(enabled: bool, reachable: bool, identity: &DiscoveryIdentity) -> Announcement {
        Announcement {
            enabled,
            reachable,
            identity: identity.clone(),
        }
    }

    fn test_hub(directory: &Path) -> Arc<Hub> {
        let projects = directory.join("projects");
        std::fs::create_dir_all(&projects).expect("a projects directory");
        let store = Arc::new(
            worldbase_memory::Store::open(&directory.join("harness.sqlite"))
                .expect("the test store opens"),
        );
        Hub::new_with_plugins_root(projects.clone(), store, projects.join("plugins"))
            .expect("a hub")
    }

    /// A harness whose LAN services' discovery only records.
    ///
    /// `hub.lan` is in the harness too, and is never started here: its
    /// discovery is the real one. Everything that starts goes through `lan`.
    struct Rig {
        directory: tempfile::TempDir,
        hub: Arc<Hub>,
        discovery: Arc<RecordingDiscovery>,
        lan: Arc<Lan>,
    }

    impl Rig {
        /// Not started: nothing listens.
        fn new() -> Self {
            let directory = tempfile::tempdir().expect("a temporary directory");
            let hub = test_hub(directory.path());
            let discovery = RecordingDiscovery::new();
            let lan = Arc::new(Lan::for_test(
                Arc::clone(&discovery) as Arc<dyn DiscoveryControl>
            ));
            lan.attach(&hub);
            Self {
                directory,
                hub,
                discovery,
                lan,
            }
        }

        fn data_dir(&self) -> PathBuf {
            self.directory.path().join("online-groups")
        }

        /// An identity saved before the first start, so that the files are
        /// those of an instance that has been here before.
        fn save_identity(&self, discovery_enabled: bool) {
            let data_dir = self.data_dir();
            std::fs::create_dir_all(&data_dir).expect("the data directory");
            std::fs::write(
                data_dir.join("identity.json"),
                json!({
                    "instanceId": "worldbase-ada",
                    "displayName": "Ada",
                    "discoveryEnabled": discovery_enabled,
                })
                .to_string(),
            )
            .expect("the identity file");
        }

        async fn start(&self, extra: Value) -> Result<Value, ErrorObject> {
            let mut params = json!({ "dataDir": self.data_dir() });
            params
                .as_object_mut()
                .expect("parameters are an object")
                .extend(
                    extra
                        .as_object()
                        .expect("extra parameters are an object")
                        .clone(),
                );
            self.lan.dispatch("onlineGroups.start", params).await
        }

        /// Started, with the switch of the saved identity left as it is.
        async fn started(discovery_enabled: bool) -> Self {
            let rig = Self::new();
            rig.save_identity(discovery_enabled);
            let answer = rig
                .start(json!({ "hostname": "this-machine", "appVersion": "1.2.3" }))
                .await
                .expect("the start succeeds");
            assert_eq!(answer["channel"]["listening"], json!(true), "{answer}");
            assert_eq!(answer["lanApi"]["listening"], json!(true), "{answer}");
            rig
        }

        async fn call(&self, action: &str, params: Value) -> Result<Value, ErrorObject> {
            self.lan
                .dispatch(&format!("onlineGroups.{action}"), params)
                .await
        }

        /// The state, as the window reads it.
        async fn state(&self) -> Value {
            self.call("state", json!([]))
                .await
                .expect("the state is read")
        }

        /// Whether this machine has an address the others could reach it on.
        /// It decides whether a start has anything to announce.
        async fn is_reachable(&self) -> bool {
            !self.state().await["discovery"]["local"]["baseUrl"]
                .as_str()
                .unwrap_or_default()
                .is_empty()
        }

        /// What the fake was asked since the start: `start` once if this
        /// machine can be reached, nothing if it cannot.
        async fn calls_after_start(&self) -> Vec<String> {
            if self.is_reachable().await {
                vec!["start Ada".to_owned()]
            } else {
                Vec::new()
            }
        }
    }

    /// The next frame on the hub's event bus that is a host request. The
    /// receiver has to be subscribed before whatever is to ask is started.
    async fn next_host_request(
        events: &mut tokio::sync::broadcast::Receiver<EventFrame>,
    ) -> (String, String, Value) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let frame = events.recv().await.expect("the event bus is open");
                if let EventKind::HostRequest {
                    request_id,
                    request_kind,
                    payload,
                } = frame.kind
                {
                    return (request_id, request_kind, payload);
                }
            }
        })
        .await
        .expect("the host is asked")
    }

    #[test]
    fn what_is_announced_is_decided_from_the_switch_the_channel_and_discovery() {
        let ada = named("Ada");
        let mut discovery = stopped();
        // Off, or unreachable: not announced, and stopped if it was.
        for (enabled, reachable) in [(false, true), (true, false), (false, false)] {
            for running in [false, true] {
                discovery.running = running;
                assert_eq!(
                    publication(&announcement(enabled, reachable, &ada), &discovery, None),
                    if running {
                        Publication::Stop
                    } else {
                        Publication::Leave
                    },
                    "enabled {enabled} reachable {reachable} running {running}",
                );
            }
        }
        discovery.running = false;
        assert_eq!(
            publication(&announcement(true, true, &ada), &discovery, None),
            Publication::Start(ada.clone()),
            "a discovery that is not running is started, whatever was announced before",
        );
        assert_eq!(
            publication(&announcement(true, true, &ada), &discovery, Some(&ada)),
            Publication::Start(ada.clone()),
        );
        // Nowhere to be reached: nothing to say.
        let nowhere = DiscoveryIdentity {
            base_url: String::new(),
            ..ada.clone()
        };
        for running in [false, true] {
            discovery.running = running;
            assert_eq!(
                publication(&announcement(true, true, &nowhere), &discovery, Some(&ada)),
                Publication::Leave,
                "running {running}",
            );
        }
        // Running: only a change is worth another word.
        discovery.running = true;
        assert_eq!(
            publication(&announcement(true, true, &ada), &discovery, Some(&ada)),
            Publication::Leave,
        );
        let other = DiscoveryIdentity {
            avatar: "🦀".to_owned(),
            ..ada.clone()
        };
        assert_eq!(
            publication(&announcement(true, true, &other), &discovery, Some(&ada)),
            Publication::Update(other),
        );
    }

    #[test]
    fn how_long_the_host_gets_follows_what_is_asked_of_it() {
        assert_eq!(host_timeout(RUN_AGENT), AGENT_REQUEST_TIMEOUT);
        // A chat may run an agent too; the rest is answered in seconds to a minute.
        assert_eq!(host_timeout("lanApi.ai.chat"), AGENT_REQUEST_TIMEOUT);
        assert_eq!(host_timeout("lanApi.im.handle"), AGENT_REQUEST_TIMEOUT);
        assert_eq!(host_timeout(RESOLVE_AGENT), Duration::from_secs(30));
        assert_eq!(
            host_timeout("lanApi.system.status"),
            Duration::from_secs(30)
        );
    }

    #[tokio::test]
    async fn starting_announces_once_and_then_only_what_changed() {
        let rig = Rig::new();
        let ada = named("Ada");
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada"]);
        // Said again, it is the same thing: nothing is done.
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada"]);
        // A change goes out on the socket that is open.
        let other = DiscoveryIdentity {
            avatar: "🦀".to_owned(),
            ..ada
        };
        rig.lan.announce(&announcement(true, true, &other)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "update Ada"]);
        assert_eq!(rig.discovery.status().local, Some(other));
    }

    #[tokio::test]
    async fn switching_discovery_off_stops_it_and_switching_it_on_starts_it_again() {
        let rig = Rig::new();
        let ada = named("Ada");
        rig.lan.announce(&announcement(false, true, &ada)).await;
        assert!(
            rig.discovery.calls().is_empty(),
            "off from the start is nothing to stop"
        );
        rig.lan.announce(&announcement(true, true, &ada)).await;
        rig.lan.announce(&announcement(false, true, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop"]);
        assert!(!rig.discovery.status().running);
        rig.lan.announce(&announcement(false, true, &ada)).await;
        assert_eq!(
            rig.discovery.calls(),
            ["start Ada", "stop"],
            "stopped already"
        );
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop", "start Ada"]);
    }

    #[tokio::test]
    async fn a_channel_nobody_can_reach_is_not_announced() {
        let rig = Rig::new();
        let ada = named("Ada");
        rig.lan.announce(&announcement(true, false, &ada)).await;
        assert!(
            rig.discovery.calls().is_empty(),
            "nothing is announced that cannot be reached"
        );
        rig.lan.announce(&announcement(true, true, &ada)).await;
        rig.lan.announce(&announcement(true, false, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop"]);
        // And nowhere to be sent to is the same as not reachable.
        let nowhere = DiscoveryIdentity {
            base_url: String::new(),
            ..ada
        };
        rig.lan.announce(&announcement(true, true, &nowhere)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop"]);
    }

    #[tokio::test]
    async fn a_start_the_network_refuses_is_tried_again_and_changes_nothing_else() {
        let rig = Rig::new();
        let ada = named("Ada");
        lock(&rig.discovery.recorded).refuse_starts = true;
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada"]);
        assert!(
            !rig.discovery.status().running,
            "a refused start announces nothing"
        );
        assert!(
            lock(&rig.lan.announced).is_none(),
            "and is not remembered as announced"
        );
        // Asked again while still refused: tried again, since a port may have
        // been freed or a permission granted since.
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "start Ada"]);
        lock(&rig.discovery.recorded).refuse_starts = false;
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(
            rig.discovery.calls(),
            ["start Ada", "start Ada", "start Ada"]
        );
        assert!(rig.discovery.status().running);
        rig.lan.announce(&announcement(true, true, &ada)).await;
        assert_eq!(
            rig.discovery.calls(),
            ["start Ada", "start Ada", "start Ada"]
        );
    }

    #[tokio::test]
    async fn after_the_start_the_groups_the_channel_and_the_interface_answer() {
        let rig = Rig::started(false).await;
        let state = rig.state().await;
        assert_eq!(state["identity"]["instanceId"], json!("worldbase-ada"));
        assert_eq!(state["identity"]["discoveryEnabled"], json!(false));
        assert_eq!(state["identity"]["displayName"], json!("Ada"));
        // What the host knows about itself is what is announced.
        let local = &state["discovery"]["local"];
        assert_eq!(local["hostname"], json!("this-machine"));
        assert_eq!(local["appVersion"], json!("1.2.3"));
        assert_eq!(local["instanceId"], json!("worldbase-ada"));
        assert!(local["certificate"]
            .as_str()
            .is_some_and(|pem| pem.contains("BEGIN CERTIFICATE")));
        // The channel's identity names this instance, on a port of this machine's own.
        let channel = rig
            .lan
            .dispatch("lan.channel.status", json!({}))
            .await
            .expect("the channel's status");
        assert_eq!(channel["listening"], json!(true));
        assert_ne!(channel["port"], json!(0));
        let interface = rig
            .lan
            .dispatch("lan.api.status", json!({}))
            .await
            .expect("the interface's status");
        assert_ne!(interface["port"], json!(0));
        assert_eq!(interface["authToken"].as_str().map(str::len), Some(48));
        // A start that changes nothing changes nothing.
        let again = rig.start(json!({})).await.expect("a second start succeeds");
        assert_eq!(again["channel"]["port"], channel["port"]);
        assert_eq!(
            rig.state().await["identity"]["instanceId"],
            json!("worldbase-ada")
        );
    }

    /// What the services cost while nothing happens, to be measured by hand.
    ///
    /// The app is left on all day, so its LAN side is to cost next to nothing
    /// while nobody uses it. This says nothing by itself: the process's own
    /// time is what tells, and that is only this test's when it is the only
    /// test in the process. So it is left out of the runs, and is run like
    /// this, twice, with two different numbers of seconds:
    ///
    /// ```text
    /// cargo test -p worldbase-core --no-run            # says where the binary is
    /// WORLDBASE_LAN_IDLE_SECS=5  /usr/bin/time -l <binary> what_the_services_cost --ignored --nocapture
    /// WORLDBASE_LAN_IDLE_SECS=35 /usr/bin/time -l <binary> what_the_services_cost --ignored --nocapture
    /// ```
    ///
    /// The user and system time of the second run less that of the first,
    /// over thirty seconds, is what an idle second costs. What is left out is
    /// the discovery thread, which no test may start: it is a blocked receive
    /// woken by a 400 ms read timeout, with one announcement every 3 s.
    #[ignore = "sleeps on purpose and asserts nothing; see the doc comment"]
    #[tokio::test]
    async fn what_the_services_cost_while_nothing_happens() {
        let seconds: u64 = std::env::var("WORLDBASE_LAN_IDLE_SECS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(10);
        let rig = Rig::started(false).await;
        tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
        // Still up after all that time with nothing to do.
        let state = rig.state().await;
        assert!(state["groups"].is_array(), "{state}");
        rig.lan
            .dispatch("onlineGroups.stop", json!({}))
            .await
            .expect("the stop succeeds");
    }

    #[tokio::test]
    async fn a_port_that_cannot_be_had_is_reported_and_the_rest_starts_all_the_same() {
        let rig = Rig::new();
        rig.save_identity(false);
        let held = std::net::TcpListener::bind("127.0.0.1:0").expect("a port to hold");
        let taken = held.local_addr().expect("its address").port();
        let answer = rig
            .start(json!({ "channelPort": taken }))
            .await
            .expect("the start itself succeeds");
        assert_eq!(answer["channel"]["listening"], json!(false), "{answer}");
        assert!(!answer["channel"]["error"]
            .as_str()
            .unwrap_or_default()
            .is_empty());
        assert_eq!(answer["lanApi"]["listening"], json!(true));
        // The person is shown why, in the state the window reads: said as a
        // kind of its own, so that the window can explain it.
        let state = rig.state().await;
        assert_eq!(state["discovery"]["errorKind"], json!("channel-failed"));
        assert!(!state["discovery"]["error"]
            .as_str()
            .unwrap_or_default()
            .is_empty());
        assert!(rig.discovery.calls().is_empty());
        // The port free again, the next start listens.
        drop(held);
        let again = rig
            .start(json!({ "channelPort": 0 }))
            .await
            .expect("a start on any free port");
        assert_eq!(again["channel"]["listening"], json!(true));
    }

    #[tokio::test]
    async fn a_refresh_starts_discovery_over_when_it_is_down_or_failing() {
        let rig = Rig::started(true).await;
        let up = rig.is_reachable().await;
        assert_eq!(rig.discovery.calls(), rig.calls_after_start().await);
        rig.call("refresh", json!([]))
            .await
            .expect("a refresh is answered");
        // Running and well, or nothing to announce: a refresh touches neither.
        assert_eq!(rig.discovery.calls(), rig.calls_after_start().await);
        if !up {
            return;
        }
        // Running and failing: started over on a new socket.
        lock(&rig.discovery.recorded).status.error = Some("sendto: Permission denied".to_owned());
        rig.call("refresh", json!([]))
            .await
            .expect("a refresh is answered");
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop", "start Ada"]);
        assert!(rig.discovery.status().running);
        // Stopped underneath: started again, and there is nothing to stop.
        rig.discovery.stop();
        rig.call("refresh", json!([]))
            .await
            .expect("a refresh is answered");
        assert_eq!(
            rig.discovery.calls(),
            ["start Ada", "stop", "start Ada", "stop", "start Ada"],
        );
    }

    #[tokio::test]
    async fn what_the_groups_change_of_the_identity_is_announced() {
        let rig = Rig::started(true).await;
        if !rig.is_reachable().await {
            return;
        }
        assert_eq!(rig.discovery.calls(), ["start Ada"]);
        // The person's name is in the announcement: a change goes out at once.
        rig.call("saveIdentity", json!([{ "displayName": "Grace" }]))
            .await
            .expect("the name is saved");
        assert_eq!(rig.discovery.calls(), ["start Ada", "update Grace"]);
        assert_eq!(rig.discovery.status().local.unwrap().display_name, "Grace");
        // Switching it off stops the announcing; nothing else changes.
        rig.call("saveIdentity", json!([{ "discoveryEnabled": false }]))
            .await
            .expect("the switch is saved");
        assert_eq!(rig.discovery.calls(), ["start Ada", "update Grace", "stop"]);
        assert!(!rig.discovery.status().running);
        // And on again.
        rig.call("saveIdentity", json!([{ "discoveryEnabled": true }]))
            .await
            .expect("the switch is saved");
        assert_eq!(
            rig.discovery.calls(),
            ["start Ada", "update Grace", "stop", "start Grace"]
        );
    }

    #[tokio::test]
    async fn a_channel_stopped_by_hand_takes_the_announcement_with_it() {
        let rig = Rig::started(true).await;
        if !rig.is_reachable().await {
            return;
        }
        rig.lan
            .dispatch("lan.channel.stop", json!({}))
            .await
            .expect("the channel stops");
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop"]);
        rig.lan
            .dispatch(
                "lan.channel.start",
                json!({
                    "dataDir": rig.data_dir(),
                    "instanceId": "worldbase-ada",
                    "port": 0,
                    "bind": "127.0.0.1",
                }),
            )
            .await
            .expect("the channel starts again");
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop", "start Ada"]);
    }

    #[tokio::test]
    async fn a_discovery_the_host_started_by_hand_is_told_in_place_and_taken_down_with_the_groups()
    {
        let rig = Rig::new();
        rig.save_identity(true);
        // The host asked for discovery itself (`lan.discovery.start`), before
        // the groups were started.
        rig.discovery.listening(&named("Somebody"));
        rig.start(json!({})).await.expect("the start succeeds");
        if !rig.is_reachable().await {
            return;
        }
        assert_eq!(
            rig.discovery.calls(),
            ["update Ada"],
            "said on the socket that is open, not on a new one"
        );
        // Stopping the groups takes discovery down whoever started it: nobody
        // is to be told of this instance and sent on to a port that is closed.
        rig.lan
            .dispatch("onlineGroups.stop", json!({}))
            .await
            .expect("it stops");
        assert_eq!(rig.discovery.calls(), ["update Ada", "stop"]);
        assert!(!rig.discovery.status().running);
        // Started again: on a socket of its own.
        rig.start(json!({})).await.expect("started again");
        assert_eq!(rig.discovery.calls(), ["update Ada", "stop", "start Ada"]);
    }

    #[tokio::test]
    async fn a_discovery_that_stops_on_its_own_is_started_again() {
        let rig = Rig::started(true).await;
        if !rig.is_reachable().await {
            return;
        }
        assert_eq!(rig.discovery.calls(), ["start Ada"]);
        // As if the socket had gone.
        rig.discovery.stop();
        // What the keeper does every DISCOVERY_CHECK.
        rig.lan.publish(Publish::Current).await;
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop", "start Ada"]);
        assert!(rig.discovery.status().running);
    }

    #[tokio::test]
    async fn stopping_takes_everything_down_and_starting_brings_it_back() {
        let rig = Rig::started(true).await;
        if !rig.is_reachable().await {
            return;
        }
        assert!(lock(&rig.lan.keeper).is_some(), "discovery is looked after");
        let before = rig.state().await;
        let port = before["discovery"]["local"]["baseUrl"]
            .as_str()
            .expect("an address")
            .rsplit(':')
            .next()
            .expect("a port")
            .to_string();
        let answer = rig
            .lan
            .dispatch("onlineGroups.stop", json!({}))
            .await
            .expect("it stops");
        assert_eq!(answer["channel"]["listening"], json!(false));
        assert_eq!(answer["lanApi"]["listening"], json!(false));
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop"]);
        assert!(lock(&rig.lan.keeper).is_none());
        // Both ports are anybody's now.
        std::net::TcpListener::bind(("127.0.0.1", port.parse::<u16>().expect("a number")))
            .expect("the channel's port is free");
        let interface_port = answer["lanApi"]["port"].as_u64().expect("a port") as u16;
        std::net::TcpListener::bind(("127.0.0.1", interface_port))
            .expect("the interface's port is free");
        // The groups stay open: their files can still be read.
        let state = rig.state().await;
        assert_eq!(state["identity"]["instanceId"], json!("worldbase-ada"));
        assert!(!rig.discovery.status().running);
        // Started again: the same instance, with the same discovery, and it is announced again.
        let again = rig.start(json!({})).await.expect("a start after a stop");
        assert_eq!(again["instanceId"], json!("worldbase-ada"));
        assert_eq!(again["channel"]["listening"], json!(true));
        assert_eq!(rig.discovery.calls(), ["start Ada", "stop", "start Ada"]);
        assert!(lock(&rig.lan.keeper).is_some());
    }

    #[tokio::test]
    async fn the_groups_are_kept_across_a_restart_and_replaced_for_another_directory() {
        let rig = Rig::started(false).await;
        let group = rig
            .call("create", json!([{ "name": "留下来的群" }]))
            .await
            .expect("a group is made");
        let group_id = group["id"].as_str().expect("the group's id").to_owned();
        rig.lan
            .dispatch("onlineGroups.stop", json!({}))
            .await
            .expect("it stops");
        rig.start(json!({}))
            .await
            .expect("started again for the same directory");
        let state = rig.state().await;
        assert_eq!(state["groups"].as_array().expect("groups").len(), 1);
        assert_eq!(state["groups"][0]["id"], json!(group_id));
        // Another directory is another instance, with no groups.
        let elsewhere = rig.directory.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).expect("the other directory");
        let other = rig
            .start(json!({ "dataDir": elsewhere }))
            .await
            .expect("started for another directory");
        assert_ne!(other["instanceId"], json!("worldbase-ada"));
        let state = rig.state().await;
        assert_eq!(state["groups"].as_array().expect("groups").len(), 0);
        assert_eq!(state["identity"]["instanceId"], other["instanceId"]);
    }

    #[tokio::test]
    async fn a_start_is_checked_before_anything_is_touched() {
        let rig = Rig::new();
        for (params, said) in [
            (json!({}), "onlineGroups.start: dataDir is required"),
            (json!([]), "onlineGroups.start: params must be an object"),
            (
                json!({ "dataDir": "   " }),
                "onlineGroups.start: dataDir is required",
            ),
            (
                json!({ "dataDir": 7 }),
                "onlineGroups.start: dataDir must be a string, not a number",
            ),
            // A name mistyped is refused, not ignored: the host would go on
            // believing it had set something it had not.
            (
                json!({ "dataDir": rig.data_dir(), "channelProt": 19529 }),
                "onlineGroups.start: channelProt is not a parameter of onlineGroups.start",
            ),
            (
                json!({ "dataDir": rig.data_dir(), "channelPort": 70000 }),
                "onlineGroups.start: channelPort must be a port number from 0 to 65535, not 70000",
            ),
            (
                json!({ "dataDir": rig.data_dir(), "lanApiPort": "19527" }),
                "onlineGroups.start: lanApiPort must be a port number from 0 to 65535, not a string",
            ),
            (
                json!({ "dataDir": rig.data_dir(), "channelBind": "nowhere" }),
                "onlineGroups.start: channelBind must be an IP address, such as 127.0.0.1, not \"nowhere\"",
            ),
        ] {
            let error = rig
                .lan
                .dispatch("onlineGroups.start", params.clone())
                .await
                .expect_err("the start is refused");
            assert_eq!(error.code, INVALID_PARAMS, "{params}");
            assert_eq!(error.message, said, "{params}");
        }
        // None of the refused ones started anything.
        let status = rig
            .lan
            .dispatch("lan.channel.status", json!({}))
            .await
            .expect("the status");
        assert_eq!(status["listening"], json!(false));
        assert!(
            rig.call("state", json!([])).await.is_err(),
            "nothing was opened"
        );
        // What is left out or passed as null is not given, and is no fault.
        let started = rig
            .lan
            .dispatch(
                "onlineGroups.start",
                json!({ "dataDir": rig.data_dir(), "appVersion": null, "lanApiAuthToken": null }),
            )
            .await
            .expect("a start with fields left out succeeds");
        assert_eq!(started["channel"]["listening"], json!(true));
    }

    #[tokio::test]
    async fn what_the_groups_ask_the_host_is_asked_and_the_answer_gets_back() {
        let rig = Rig::started(false).await;
        let hub = Arc::clone(&rig.hub);
        let group = rig
            .call("create", json!([{ "name": "要加 Agent 的群" }]))
            .await
            .expect("a group is made");
        let group_id = group["id"].as_str().expect("the group's id").to_owned();
        let mut events = hub.event_tx.subscribe();
        let lan = Arc::clone(&rig.lan);
        let adding = tokio::spawn(async move {
            lan.dispatch(
                "onlineGroups.addAgent",
                json!([group_id, "an-agent-that-is-not-here", null, null]),
            )
            .await
        });
        let (request_id, kind, payload) = next_host_request(&mut events).await;
        assert_eq!(kind, "onlineGroups.resolveAgent");
        assert_eq!(payload, json!({ "agentId": "an-agent-that-is-not-here" }));
        assert!(hub.host_respond(&request_id, json!({ "agent": null })));
        let error = adding
            .await
            .expect("the call ends")
            .expect_err("there is no such Agent");
        assert_eq!(error.message, "本机 Agent 不存在。");
        assert_eq!(
            error.data.as_ref().expect("the code travels")["code"],
            "not-found"
        );
        // The stream a request is asked on goes with the answer.
        assert!(hub.streams.lock().expect("the streams").is_empty());
        // And the host's own words come through as they are.
        let lan = Arc::clone(&rig.lan);
        let asking = tokio::spawn(async move {
            HostBridge::request(
                lan.host.as_ref(),
                "onlineGroups.resolveAgent",
                json!({ "agentId": "x" }),
            )
            .await
        });
        let (request_id, _, _) = next_host_request(&mut events).await;
        assert!(hub.host_respond(&request_id, json!({ "error": "Agent 库读不出来。" })));
        assert_eq!(
            asking.await.expect("the call ends"),
            Ok(json!({ "error": "Agent 库读不出来。" }))
        );
        assert!(hub.streams.lock().expect("the streams").is_empty());
    }

    #[tokio::test]
    async fn what_the_lan_crates_tell_the_host_is_an_event_nobody_has_to_answer() {
        let rig = Rig::started(false).await;
        let mut events = rig.hub.event_tx.subscribe();
        let group = rig
            .call("create", json!([{ "name": "要被知道的群" }]))
            .await
            .expect("a group is made");
        let group_id = group["id"].as_str().expect("the group's id").to_owned();
        let frame = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = events.recv().await.expect("the event bus is open");
                if matches!(frame.kind, EventKind::HostEvent { .. }) {
                    break frame;
                }
            }
        })
        .await
        .expect("the host is told");
        assert_eq!(frame.stream_id, "host:event");
        // Flat on the frame, where the window's listeners read a host event.
        assert_eq!(frame.kind.type_name(), "host_event");
        assert_eq!(
            serde_json::to_value(&frame.kind).expect("the frame is JSON"),
            json!({
                "kind": "host_event",
                "event": "onlineGroups.changed",
                "payload": { "action": "group-created", "groupId": group_id },
            })
        );
        // Told, not asked: nothing is left waiting for an answer.
        assert!(rig
            .hub
            .pending_host_requests
            .lock()
            .expect("the pending requests")
            .is_empty());
        assert!(rig.hub.streams.lock().expect("the streams").is_empty());
    }

    #[tokio::test]
    async fn task_link_controls_the_existing_desktop_run_and_rejects_stale_actions() {
        use crate::hub::{ChatSteering, RunHandle};
        use worldbase_lan::channel::task_link::{HOST_COMMAND, HOST_LIST};
        let rig = Rig::started(false).await;
        let hub = &rig.hub;
        let conversation = hub.store.create_conversation("Current chat", None).unwrap();
        let mut run = RunHandle {
            conversation_id: conversation.id,
            abort: Default::default(),
            steering: Arc::new(ChatSteering::open()),
            capabilities: Capabilities::desktop(),
            interactive: true,
            agent_id: None,
            provider_id: Some("private-provider".into()),
            model: None,
            context: Default::default(),
            group_collaboration: None,
            subagent_nesting_depth: 0,
            windows_elevation_declined: false,
            approval: None,
        };
        run.context
            .system_prompt_sections
            .push("private-system".into());
        let abort = run.abort.clone();
        let steering = run.steering.clone();
        lock(&hub.runs).insert("active".into(), run);
        let schedule = hub
            .scheduler
            .create("Daily review", "0 9 * * *", "private-prompt")
            .unwrap();
        let mut events = hub.event_tx.subscribe();
        let host = rig.lan.host.clone();
        let listing = tokio::spawn(async move { host.request(HOST_LIST, json!({})).await });
        let (request, kind, _) = next_host_request(&mut events).await;
        assert_eq!(kind, HOST_LIST);
        assert!(hub.host_respond(
            &request,
            json!([
                {"kind":"terminal","title":"Terminal","id":"term","status":"running"},
                {"kind":"chat","title":"not a native handle","id":"bogus","status":"running"}
            ])
        ));
        let rows = listing.await.unwrap().unwrap();
        let tasks = rows.as_array().unwrap();
        assert_eq!(tasks.len(), 3);
        assert!(tasks
            .iter()
            .any(|s| s["id"] == schedule.id && s["actions"] == json!(["run"])));
        assert!(tasks
            .iter()
            .any(|s| s["title"] == "Current chat" && s["actions"] == json!(["stop", "steer"])));
        assert!(!rows.to_string().contains("private-"));
        let host = &rig.lan.host;
        let steer =
            json!({"kind":"chat", "id":"active", "action":"steer","text":"focus on release notes"});
        assert_eq!(
            host.request(HOST_COMMAND, steer.clone()).await.unwrap(),
            true
        );
        assert_eq!(steering.drain(), vec!["focus on release notes"]);
        let stop = json!({"kind":"chat", "id":"active", "action":"stop"});
        assert_eq!(host.request(HOST_COMMAND, stop).await.unwrap(), true);
        assert!(abort.is_cancelled());
        assert_eq!(host.request(HOST_COMMAND, steer).await.unwrap(), false);
        assert!(steering.drain().is_empty());
        lock(&hub.runs).remove("active");
        rig.lan.stop().await.unwrap();
    }

    #[tokio::test]
    async fn the_interface_reaches_the_harness_for_projects_and_nothing_else() {
        let rig = Rig::started(false).await;
        let host = rig.lan.host.clone();
        let projects = HarnessBridge::call(host.as_ref(), "project.list", json!({}))
            .await
            .expect("the project routes reach the harness");
        assert!(projects["projects"].is_array());
        for method in [
            "exec.run",
            "settings.set",
            "chat.send",
            "conversation.list",
            "lan.api.start",
            "onlineGroups.state",
            "project", // the prefix alone is no method
        ] {
            let refused = HarnessBridge::call(host.as_ref(), method, json!({}))
                .await
                .expect_err(method);
            assert!(refused.contains(method), "{refused}");
        }
    }

    #[tokio::test]
    async fn a_refusal_keeps_its_words_and_says_which_kind_it_is() {
        let rig = Rig::started(false).await;
        let missing = rig
            .call("sendMessage", json!(["no-such-group", "hi"]))
            .await
            .expect_err("no such group");
        assert_eq!(missing.code, SERVER_ERROR);
        assert_eq!(
            missing.data.as_ref().expect("the code travels")["code"],
            "not-found"
        );
        assert!(!missing.message.is_empty());
        let wrong = rig
            .call("sendMessage", json!([7, "hi"]))
            .await
            .expect_err("not a group id");
        assert_eq!(wrong.code, INVALID_PARAMS);
        assert_eq!(
            wrong.data.as_ref().expect("the code travels")["code"],
            "invalid-argument"
        );
        let heard = rig
            .call("nothingAnyoneHasHeardOf", json!([]))
            .await
            .expect_err("no such call");
        assert_eq!(heard.code, METHOD_NOT_FOUND);
        // The channel's own refusals travel whole.
        let refused = rig
            .lan
            .dispatch("lan.channel.start", json!({ "instanceId": "x" }))
            .await
            .expect_err("no data directory");
        assert_eq!(refused.code, INTERNAL_ERROR);
        assert_eq!(
            refused.data.as_ref().expect("the fault travels")["kind"],
            "internal"
        );
        assert!(refused.message.contains("dataDir"), "{}", refused.message);
        let interface = rig
            .lan
            .dispatch("lan.api.start", json!({ "port": 70000 }))
            .await
            .expect_err("no such port");
        assert_eq!(interface.code, INVALID_PARAMS);
        assert_eq!(
            interface.data.as_ref().expect("the code travels")["code"],
            "invalid-argument"
        );
    }

    #[tokio::test]
    async fn before_the_start_nothing_is_listening_and_no_group_call_is_answered() {
        let rig = Rig::new();
        let error = rig.call("state", json!([])).await.expect_err("not started");
        assert_eq!(error.code, SERVER_ERROR);
        assert_eq!(error.message, NOT_STARTED);
        assert_eq!(
            error.data.as_ref().expect("the code travels")["code"],
            "not-started"
        );
        for method in [
            "lan.channel.status",
            "lan.api.status",
            "lan.channel.stop",
            "lan.api.stop",
        ] {
            let status = rig.lan.dispatch(method, json!({})).await.expect(method);
            assert_eq!(status["listening"], json!(false), "{method}");
        }
        assert!(rig.discovery.calls().is_empty());
    }

    #[tokio::test]
    async fn a_method_nobody_has_heard_of_under_a_lan_prefix_is_not_found() {
        let rig = Rig::started(false).await;
        for method in [
            "lan.channel.forget",
            "lan.api.everything",
            "lan.nothing",
            "lan",
            "onlineGroups.nothingAnyoneHasHeardOf",
        ] {
            let error = rig.lan.dispatch(method, json!([])).await.expect_err(method);
            assert_eq!(error.code, METHOD_NOT_FOUND, "{method}");
        }
    }

    #[tokio::test]
    async fn the_lan_methods_are_answered_by_the_dispatcher_for_the_desktop_only() {
        let directory = tempfile::tempdir().expect("a temporary directory");
        // The harness as it really is made, LAN services included. They are
        // never started here: only what is answered before a start is asked.
        let hub = test_hub(directory.path());
        let phone = ConnectionContext::new(Capabilities::mobile("mobile-ffi"));
        for method in [
            "onlineGroups.state",
            "onlineGroups.start",
            "lan.channel.start",
            "lan.api.start",
            "lan.api.status",
        ] {
            let error = dispatcher::dispatch(&hub, &phone, method, json!(null))
                .await
                .expect_err(method);
            assert_eq!(error.code, METHOD_NOT_FOUND, "{method}: {error:?}");
        }
        let desktop = ConnectionContext::new(Capabilities::desktop());
        let error = dispatcher::dispatch(&hub, &desktop, "onlineGroups.state", json!([]))
            .await
            .expect_err("the groups were never started");
        assert_eq!(error.code, SERVER_ERROR);
        assert_eq!(
            error.data.as_ref().expect("the code travels")["code"],
            "not-started"
        );
        for method in ["lan.channel.status", "lan.api.status"] {
            let status = dispatcher::dispatch(&hub, &desktop, method, json!({}))
                .await
                .expect(method);
            assert_eq!(status["listening"], json!(false), "{method}");
        }
        // A name under a LAN prefix that is nobody's is not found, like any other.
        let error = dispatcher::dispatch(&hub, &desktop, "lan.channel.nothing", json!({}))
            .await
            .expect_err("no such method");
        assert_eq!(error.code, METHOD_NOT_FOUND);
    }
}
