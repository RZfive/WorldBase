//! [`Channel`]: the channel between instances as the rest of the harness has
//! it.
//!
//! It owns the two ends of the channel ([`super::server`] and
//! [`super::client`]), the identity they share ([`super::identity`]) and the
//! record of who is known by which certificate ([`super::pins`]), and it
//! answers the three `lan.channel.*` requests of the host. What it asks of
//! discovery is only who is announcing right now.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::address::{self, LanUrl};
use super::api::{
    safety_code, AnnouncedPeer, DiscoverySnapshot, KnownPeer, LanError, LanIdentity, PeerChannel,
    PeerHandler, PeerLink, PeerRequest, PeerResponse, RetrustOutcome, INVALID_ADDRESS,
};
use super::client::{NoAnswer, PeerClient, DEFAULT_TIMEOUT};
use super::identity::{self, LanCertificate, TlsIdentity};
use super::pins::{Pins, Verdict, PINS_FILE};
use super::probe::{self, Answer};
use super::server::{Limits, Server, Shared};
use super::{
    interfaces,
    relay::{Relay, RelayConfig},
    storage, util,
};
use crate::{DiscoveredPeer, DiscoveryService, DiscoveryStatus};

/// The port the other instances reach this one on, unless the host says
/// otherwise.
pub const DEFAULT_PORT: u16 = 19529;

/// `lan.channel.start`, with
/// `{ port?, bind?, dataDir, instanceId, handshakeTimeoutMs?, headerTimeoutMs?, requestTimeoutMs?, maxConnections? }`.
pub const START: &str = "lan.channel.start";
/// `lan.channel.stop`, with nothing.
pub const STOP: &str = "lan.channel.stop";
/// `lan.channel.status`, with nothing.
pub const STATUS: &str = "lan.channel.status";

/// Said of a channel that is not running.
pub const NOT_STARTED: &str = "加密通道尚未启动。";
/// Why this instance cannot be trusted anew: it is the one doing the trusting.
pub const OWN_INSTANCE: &str = "不能重新信任本实例自己。";
/// Why there is nothing to trust anew: the instance was never recorded, so
/// its identity has not changed as far as this instance can tell.
pub const IDENTITY_UNCHANGED: &str = "这台设备的身份没有变更，不需要重新信任。";
/// Why an instance was not trusted anew: nowhere it could be asked did
/// something answer that proved to be it. Nothing was changed.
pub const INSTANCE_NOT_FOUND: &str =
    "没有找到这台设备，没有改动：它原来的地址和现在通告的地址上，都没有能证明是它的应答。";
/// Why an instance was not trusted anew, and nowhere else was asked: what
/// answered in its name showed a certificate that says it is the instance and
/// is no good. Nothing was changed.
pub const CERTIFICATE_UNUSABLE: &str = "这台设备的证书不在有效期内或无法核对，没有改动。";
/// Why nothing is sent to a peer whose link is [`PeerLink::Outdated`].
pub const OUTDATED_PEER: &str =
    "对方的 WorldBase 版本过旧，不支持加密通信，无法互通。请让对方升级。";
/// Why nothing is sent to a peer whose link is [`PeerLink::Invalid`].
pub const INVALID_PEER: &str = "对方的身份证书无效，已拒绝连接。";
/// Why nothing is sent to a peer whose link is [`PeerLink::Untrusted`].
pub const UNTRUSTED_PEER: &str = "对方的身份证书和之前记录的不一致，已拒绝连接。";
/// Why nothing is sent at all: there is nobody named to send to.
pub const NO_IDENTITY: &str = "没有要连接的实例身份，已拒绝发送。";
/// Why a request with a method the channel does not carry is not sent.
pub const METHOD_UNSUPPORTED: &str = "请求方法只支持 GET 和 POST。";

/// Said by this end of the channel to whoever sends a request and showed no
/// certificate at all: a version from before there were any.
pub const NO_CERTIFICATE: &str = "需要有效的实例证书。";
/// Said by this end of the channel to whoever sends a request with a
/// certificate that does not read as an instance's, or does not hold at the
/// moment.
///
/// The words are for the person at the other end, to whom this instance is
/// "the other side": the certificate nobody can check is theirs, and what is
/// the matter with it is said in their own channel's status.
pub const UNCHECKABLE_CERTIFICATE: &str = "对方核对不了本机的证书，已拒绝连接：证书读不出来、上面的实例 ID 和它自称的不是同一个，或在当前时间下无效。请让对方核对；本机这边可以看通道状态里的 recordWarning。";
/// Said by this end of the channel to whoever sends a request with a
/// certificate that is not the one its instance is recorded by here.
///
/// Most often that is the instance itself, after its identity was made again.
/// Nothing it does lets it back in: only the person on this side can, by
/// checking its safety code and saying they trust it anew. So the sentence
/// says who has to act, and where the code to check is.
pub const REPLACED_CERTIFICATE: &str =
    "对方的记录里是本机原来的证书。本机的证书换过了，请让对方在设备列表里核对安全码后点「信任新身份」。";
/// Said by this end of the channel to an instance seen for the first time
/// when the record is full, with nobody in it to give way for it.
pub const FULL_RECORD: &str = "对方的固定记录已满，腾不出位置记下本机，已拒绝连接。";

/// The most peers looked at in one reading of who is announcing. The status
/// is read many times a second, and every peer's certificate has to be read
/// against what is known.
const MAX_ANNOTATED: usize = 128;
/// The most announced certificates remembered as read. Emptied whole when
/// full: announcements are repeated every few seconds anyway.
const MAX_CACHED_CERTIFICATES: usize = 1024;
/// How long what an announced certificate was read as is kept before it is
/// read again. Whether a certificate holds is asked of the moment: by a
/// clock that was slow, one made the day before has not taken effect, and
/// it has once the clock is put right. So it is read again now and then,
/// and not once for good.
const CACHED_FOR: chrono::TimeDelta = chrono::TimeDelta::minutes(1);

/// Why nothing is sent to a peer with a link that is not `Secure`, in the
/// words a person reads next to its name.
pub fn link_problem(link: PeerLink) -> Option<&'static str> {
    match link {
        PeerLink::Secure => None,
        PeerLink::Outdated => Some(OUTDATED_PEER),
        PeerLink::Invalid => Some(INVALID_PEER),
        PeerLink::Untrusted => Some(UNTRUSTED_PEER),
    }
}

/// What the channel needs to start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartOptions {
    /// The port the other instances reach this one on. [`DEFAULT_PORT`] unless
    /// the host says otherwise.
    pub port: u16,
    /// The address to listen on: all of them unless the host says otherwise.
    pub bind: IpAddr,
    /// Where the identity and the record of peer certificates are kept.
    pub data_dir: PathBuf,
    /// This instance, which the certificate has to name.
    pub instance_id: String,
    /// How long a connection gets to prove itself. [`Limits::default`] unless
    /// the host says otherwise.
    pub handshake_timeout: Option<Duration>,
    /// How long a connection may wait for the start of a request.
    pub header_timeout: Option<Duration>,
    /// How long a request gets to be all there.
    pub request_timeout: Option<Duration>,
    /// Connections at a time.
    pub max_connections: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartParams {
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    bind: Option<IpAddr>,
    data_dir: String,
    instance_id: String,
    #[serde(default)]
    handshake_timeout_ms: Option<u64>,
    #[serde(default)]
    header_timeout_ms: Option<u64>,
    #[serde(default)]
    request_timeout_ms: Option<u64>,
    #[serde(default)]
    max_connections: Option<usize>,
}

impl StartOptions {
    /// The parameters of `lan.channel.start`. `Err` is why they are not ones,
    /// in words for whoever sent them.
    fn from_params(params: Value) -> Result<Self, String> {
        let invalid = |detail: String| format!("{START} 的参数无效：{detail}");
        let params: StartParams =
            serde_json::from_value(params).map_err(|error| invalid(error.to_string()))?;
        if params.data_dir.trim().is_empty() {
            return Err(invalid("没有数据目录。".to_string()));
        }
        if params
            .max_connections
            .is_some_and(|connections| connections == 0)
        {
            return Err(invalid("连接数上限不能是 0。".to_string()));
        }
        Ok(Self {
            port: params.port.unwrap_or(DEFAULT_PORT),
            bind: params.bind.unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED)),
            data_dir: PathBuf::from(params.data_dir),
            instance_id: params.instance_id,
            handshake_timeout: params.handshake_timeout_ms.map(Duration::from_millis),
            header_timeout: params.header_timeout_ms.map(Duration::from_millis),
            request_timeout: params.request_timeout_ms.map(Duration::from_millis),
            max_connections: params.max_connections,
        })
    }

    /// The limits this start holds connections to: what was asked for, over
    /// the defaults.
    fn limits(&self) -> Limits {
        let defaults = Limits::default();
        Limits {
            handshake_timeout: self.handshake_timeout.unwrap_or(defaults.handshake_timeout),
            header_timeout: self.header_timeout.unwrap_or(defaults.header_timeout),
            request_timeout: self.request_timeout.unwrap_or(defaults.request_timeout),
            // Nothing the host asks for: a test may shorten it, and nobody else has a reason to.
            handler_timeout: defaults.handler_timeout,
            max_connections: self.max_connections.unwrap_or(defaults.max_connections),
        }
    }
}

/// How the channel is doing, apart from who it can see.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelStatus {
    /// Whether the other instances can reach this one right now.
    pub listening: bool,
    /// The port asked for, and the one listened on. `0` before the first start.
    pub port: u16,
    /// Why the channel is not listening, when it has tried and failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// What is the matter with the channel's files, when something is: a
    /// record of peer certificates that could not be read or written, or is
    /// full; or an identity file that was no identity and was set aside for a
    /// new one, which makes this instance a stranger to whoever recorded it.
    /// The channel works all the same; whoever is told is told so that an
    /// instance known yesterday is not trusted as new today, or this instance
    /// not trusted anew, without anybody knowing why.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_warning: Option<String>,
    /// This instance, as it is announced.
    pub identity: LanIdentity,
}

/// The channel between this instance and the others, as the online-group
/// service sees it: [`PeerChannel`] is what it is asked for, and the rest is
/// what the host asks of it.
pub struct Channel {
    connect: bool,
    tasks: Option<Arc<super::task_link::TaskLink>>,
    discovery: Arc<DiscoveryService>,
    /// Start and stop one at a time.
    lifecycle: tokio::sync::Mutex<()>,
    state: Mutex<ChannelState>,
    /// Trusting an instance anew, one at a time: each reads the record before
    /// it asks anything and changes it after, and nothing else may be in
    /// between.
    retrusting: tokio::sync::Mutex<()>,
    /// The online-group service, from when it attaches. It is not part of any
    /// one run, so that a channel restarted under it keeps answering.
    handler: Arc<RwLock<Option<PeerHandler>>>,
    /// Every identity this channel has had, newest last.
    /// [`identity`](PeerChannel::identity) gives out a reference into the
    /// newest one.
    identities: OnceLock<Link>,
    updates: tokio::sync::watch::Sender<u64>,
    /// What an announced certificate was last read as, by PEM.
    certificates: Mutex<CertCache>,
    /// What the last start found the matter with the identity file, when
    /// anything. Kept apart from the run, since a start that goes on to fail
    /// for another reason has made the new identity all the same, and the
    /// person has to hear of it then too.
    identity_note: Mutex<Option<String>>,
}

/// The identities a channel has had, each kept where it was put for as long
/// as the channel lives: a reference to one may be held that long, so a later
/// start puts another after it instead of changing it.
struct Link {
    identity: LanIdentity,
    next: OnceLock<Box<Link>>,
}

impl Link {
    /// The newest identity. A link is whole, identity included, before the one
    /// before it points at it, so the end of the chain is never half-made.
    fn newest(&self) -> &LanIdentity {
        let mut link = self;
        while let Some(next) = link.next.get() {
            link = next;
        }
        &link.identity
    }
}

/// Before the first start there is no identity at all.
static EMPTY_IDENTITY: LanIdentity = LanIdentity {
    instance_id: String::new(),
    certificate: String::new(),
    fingerprint: String::new(),
    base_url: String::new(),
};

#[derive(Default)]
struct ChannelState {
    running: Option<Arc<Running>>,
    failure: Option<Failure>,
}

/// A start that did not come to a listener.
struct Failure {
    port: u16,
    message: String,
}

/// The channel while it is running.
struct Running {
    options: StartOptions,
    identity: Arc<TlsIdentity>,
    pins: Arc<Pins>,
    local_port: u16,
    relay: Mutex<Option<Arc<Relay>>>,
    /// One client per instance reached, by instance id.
    clients: Mutex<HashMap<String, Arc<PeerClient>>>,
    server: Mutex<Option<Server>>,
    /// Sees the record of peer certificates written out when it is due.
    record_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        // `stop` does both of these and waits; this is for a channel let go of without it.
        if let Some(task) = util::lock(&self.record_task).take() {
            task.abort();
        }
        self.pins.flush();
    }
}

#[derive(Default)]
struct CertCache {
    by_pem: HashMap<String, ReadCertificate>,
}

/// What an announced certificate was read as, when it was read.
struct ReadCertificate {
    certificate: Option<LanCertificate>,
    at: DateTime<Utc>,
}

impl Channel {
    /// A channel for this instance, reading who is announcing off `discovery`.
    pub fn new(discovery: Arc<DiscoveryService>) -> Self {
        Self {
            connect: false,
            discovery,
            tasks: None,
            lifecycle: tokio::sync::Mutex::new(()),
            retrusting: tokio::sync::Mutex::new(()),
            state: Mutex::new(ChannelState::default()),
            handler: Arc::new(RwLock::new(None)),
            identities: OnceLock::new(),
            updates: tokio::sync::watch::channel(0).0,
            certificates: Mutex::new(CertCache::default()),
            identity_note: Mutex::new(None),
        }
    }

    /// Installs the desktop-only task endpoint before attaching a peer handler.
    pub fn with_task_host(mut self, host: Arc<dyn crate::bridge::HostBridge>) -> Self {
        self.tasks = Some(Arc::new(super::task_link::TaskLink::new(host)));
        self
    }

    /// Official account channels have a separate, loopback-only listener.
    /// They never load legacy relay.json or fall back to a remote LAN hint.
    pub fn for_connect(mut self) -> Self {
        self.connect = true;
        self
    }

    pub fn with_account_tasks(
        mut self,
        host: Arc<dyn crate::bridge::HostBridge>,
        authority: Arc<dyn super::task_link::TaskAuthority>,
    ) -> Self {
        let mut tasks = super::task_link::TaskLink::new(host);
        tasks.authority = Some(authority);
        self.tasks = Some(Arc::new(tasks));
        self
    }

    pub fn connect_proof(&self, nonce: &str, payload: &str) -> anyhow::Result<Value> {
        anyhow::ensure!(self.connect && nonce.len() == 43 && payload.len() <= 4096);
        let r = self.running().ok_or_else(|| anyhow::anyhow!(NOT_STARTED))?;
        super::relay::proof(&r.identity, nonce, payload)
    }

    /// The full mTLS pin, for native same-account phone consent only.
    /// It is intentionally unavailable over channel dispatch / IPC.
    pub fn connect_peer_fingerprint(&self, peer: &str) -> Option<String> {
        if !self.connect {
            return None;
        }
        self.running()?.pins.fingerprint_of(peer)
    }

    pub async fn connect_account(&self, url: &str) -> anyhow::Result<()> {
        let _lock = self.lifecycle.lock().await;
        let r = self.running().ok_or_else(|| anyhow::anyhow!(NOT_STARTED))?;
        anyhow::ensure!(self.connect && r.options.bind.is_loopback());
        let config = RelayConfig {
            url: url.to_string(),
            token: format!("worldbase-connect-{}", r.identity.instance_id()),
            force_relay: true,
        };
        config.validate()?;
        let mut slot = util::lock(&r.relay);
        if slot.as_ref().is_some_and(|relay| relay.config().url == url) {
            return Ok(());
        }
        *slot = Some(Arc::new(Relay::start(
            config,
            r.identity.clone(),
            self.discovery.clone(),
            r.local_port,
            self.updates.clone(),
            true,
            self.tasks
                .as_ref()
                .and_then(|tasks| tasks.authority.clone()),
        )));
        Ok(())
    }

    /// Break the channel/handler ownership cycle when removing an account.
    pub fn detach_handler(&self) {
        *util::write(&self.handler) = None;
    }

    pub fn account_memberships(&self) -> Option<HashMap<String, Vec<String>>> {
        if !self.connect {
            return None;
        }
        let running = self.running()?;
        let relay = util::lock(&running.relay).clone()?;
        relay.memberships()
    }
    pub fn release_task_tunnel(&self, peer: &str, version: Option<&str>) {
        if let Some(r) = self.running() {
            if let Some(relay) = util::lock(&r.relay).as_ref() {
                relay.release_task(peer, version);
            }
        }
    }

    /// Listen, so that the other instances can reach this one.
    ///
    /// Called again with the same options it changes nothing, not even the
    /// connections open at the time; with other options the channel is stopped
    /// and started again with them. A port that cannot be had, or anything
    /// else that keeps the channel from listening, is not an error here: the
    /// status returned says so, with the reason. Nothing is left behind by a
    /// start that failed, so that the next one really listens.
    pub async fn start(&self, options: StartOptions) -> ChannelStatus {
        let _one_at_a_time = self.lifecycle.lock().await;
        let already = util::lock(&self.state)
            .running
            .as_ref()
            .is_some_and(|running| running.options == options);
        if already {
            return self.status();
        }
        self.stop_running().await;
        let opened = self.open(options).await;
        {
            let mut state = util::lock(&self.state);
            match opened {
                Ok(running) => {
                    state.failure = None;
                    state.running = Some(Arc::new(running));
                }
                Err(failure) => state.failure = Some(failure),
            }
        }
        self.status()
    }

    /// Close the listener and every connection on it, and forget the clients.
    /// The record of peer certificates is written out first. The channel can
    /// be started again afterwards.
    pub async fn stop(&self) -> ChannelStatus {
        let _one_at_a_time = self.lifecycle.lock().await;
        self.stop_running().await;
        util::lock(&self.state).failure = None;
        // The port the identity named is nobody's now.
        let latest = self.identity();
        if !latest.base_url.is_empty() {
            self.publish(LanIdentity {
                base_url: String::new(),
                ..latest.clone()
            });
        }
        self.status()
    }

    /// How the channel is doing.
    pub fn status(&self) -> ChannelStatus {
        let state = util::lock(&self.state);
        let identity = self.identity().clone();
        // Said of a start and of nothing else: once the channel is stopped there is nothing running for it to be the matter with, as for the record.
        let of_the_identity_file = util::lock(&self.identity_note).clone();
        let warnings = |of_the_record: Option<String>| {
            match (&of_the_identity_file, &of_the_record) {
                // Each ends in a full stop and is a thing of its own: said one after the other, and not run together.
                (Some(a), Some(b)) => Some(format!("{a}{b}")),
                (Some(only), None) | (None, Some(only)) => Some(only.clone()),
                (None, None) => None,
            }
        };
        match (&state.running, &state.failure) {
            (Some(running), _) => ChannelStatus {
                listening: true,
                port: running.local_port,
                error: None,
                record_warning: warnings(running.pins.problem()),
                identity,
            },
            (None, Some(failure)) => ChannelStatus {
                listening: false,
                port: failure.port,
                error: Some(failure.message.clone()),
                record_warning: warnings(None),
                identity,
            },
            (None, None) => ChannelStatus {
                listening: false,
                port: 0,
                error: None,
                record_warning: None,
                identity,
            },
        }
    }

    /// What is the matter with the channel, for whoever is shown who is on
    /// the LAN: why it is not running, or why nobody will talk to this
    /// instance although it is.
    pub fn channel_error(&self) -> Option<String> {
        let state = util::lock(&self.state);
        match (&state.running, &state.failure) {
            // Asked of the clock every time, since the clock can move while the channel runs.
            (Some(running), _) => running.identity.problem_at(Utc::now()),
            (None, Some(failure)) => Some(failure.message.clone()),
            (None, None) => Some(NOT_STARTED.to_string()),
        }
    }

    /// Put the channel's link on every peer in a discovery status, as
    /// [`PeerChannel::peers`] would give it while the channel is running.
    ///
    /// With the channel stopped the peers are left as they are, except that
    /// what an older version announced under `groups` is left out there too.
    pub fn annotate(&self, status: &mut DiscoveryStatus) {
        match self.running() {
            Some(running) => {
                let peers = std::mem::take(&mut status.peers);
                status.peers = self
                    .judged(&running, peers)
                    .into_iter()
                    .map(|judged| {
                        let mut peer = judged.peer;
                        peer.link = Some(judged.link);
                        peer
                    })
                    .collect();
            }
            None => {
                for peer in &mut status.peers {
                    peer.groups.clear();
                    peer.link = None;
                }
            }
        }
    }

    /// Answer one of the `lan.channel.*` requests, or `None` for any other
    /// method, which is somebody else's to answer.
    pub async fn dispatch(&self, method: &str, params: Value) -> Option<Result<Value, LanError>> {
        match method {
            START => {
                let options = match StartOptions::from_params(params) {
                    Ok(options) => options,
                    Err(message) => return Some(Err(LanError::Internal { message })),
                };
                Some(Ok(as_json(self.start(options).await)))
            }
            STOP => Some(Ok(as_json(self.stop().await))),
            STATUS => Some(Ok(as_json(self.status()))),
            "lan.channel.taskAccess" => {
                self.tasks.as_ref().map(|tasks| tasks.manage(self, &params))
            }
            "lan.channel.relayStatus" => {
                let status = self
                    .running()
                    .and_then(|r| util::lock(&r.relay).as_ref().map(|r| r.status()))
                    .unwrap_or_default();
                Some(Ok(serde_json::to_value(status).unwrap_or(Value::Null)))
            }
            "lan.channel.previewInvite" => Some(
                super::invite::preview(params["link"].as_str().unwrap_or(""))
                    .await
                    .map_err(|e| LanError::Internal {
                        message: e.to_string(),
                    }),
            ),
            "lan.channel.redeemInvite" => Some(self.redeem_invite(params, false).await),
            "lan.channel.configureRelay" => Some(self.configure_relay(params).await),
            _ => None,
        }
    }

    /// Redeem against this device identity. A relay-only host has no public
    /// listener and must not dial the LAN hints in a remote roster.
    pub async fn redeem_invite(&self, params: Value, relay_only: bool) -> Result<Value, LanError> {
        let running = self.running().ok_or_else(|| LanError::Internal {
            message: NOT_STARTED.into(),
        })?;
        let (mut config, data) = super::invite::redeem(
            params["link"].as_str().unwrap_or(""),
            params["groupId"].as_str().unwrap_or(""),
            &running.identity,
        )
        .await
        .map_err(|e| LanError::Internal {
            message: e.to_string(),
        })?;
        config.force_relay = relay_only;
        self.configure_relay(serde_json::to_value(config).unwrap())
            .await?;
        Ok(data)
    }

    async fn configure_relay(&self, params: Value) -> Result<Value, LanError> {
        if self.connect {
            return Err(LanError::Internal {
                message: "账号通道不能切换私有中继".into(),
            });
        }
        let _lifecycle = self.lifecycle.lock().await;
        let running = self.running().ok_or_else(|| LanError::Internal {
            message: NOT_STARTED.into(),
        })?;
        let mut config: RelayConfig =
            serde_json::from_value(params).map_err(|_| LanError::Internal {
                message: "中继配置格式无效".into(),
            })?;
        if config.token.is_empty() && !config.url.is_empty() {
            if let Some(old) = util::lock(&running.relay).as_ref() {
                if old.config().url == config.url {
                    config.token = old.config().token.clone();
                }
            }
        }
        config.validate().map_err(|e| LanError::Internal {
            message: e.to_string(),
        })?;
        storage::write_private(
            &running.options.data_dir.join("relay.json"),
            &serde_json::to_vec(&config).unwrap(),
        )
        .map_err(|_| LanError::Internal {
            message: "无法保存中继配置".into(),
        })?;
        // Changing the network must not carry an earlier desktop grant.
        if let Some(tasks) = &self.tasks {
            tasks.revoke();
        }
        let mut current = util::lock(&running.relay);
        current.take();
        let relay = Arc::new(Relay::start(
            config,
            running.identity.clone(),
            self.discovery.clone(),
            running.local_port,
            self.updates.clone(),
            false,
            None,
        ));
        let status = relay.status();
        *current = Some(relay);
        Ok(serde_json::to_value(status).unwrap())
    }

    /// Everything for a run of the channel, up to the listener. What cannot be
    /// had comes back as the reason, for the status.
    async fn open(&self, options: StartOptions) -> Result<Running, Failure> {
        let failed = |message: String| Failure {
            port: options.port,
            message,
        };
        let now = Utc::now();
        // Nothing is said of the identity file until this start has read it.
        *util::lock(&self.identity_note) = None;
        let loaded = identity::load_or_create(&options.data_dir, &options.instance_id, now)
            .map_err(|error| failed(format!("本实例的加密身份建立不起来：{error:#}")))?;
        // Said before anything else can go wrong in this start: a new identity has been made by now, whatever comes of the listener, and the person has to hear of it.
        *util::lock(&self.identity_note) = loaded.said;
        let identity = loaded.identity;
        // Known to whoever asks before the port is had or not: this is the
        // instance, whether or not it is listening.
        self.publish(identity.lan_identity(""));
        let pins = Arc::new(
            Pins::open(
                Some(options.data_dir.join(PINS_FILE)),
                &options.instance_id,
                identity.fingerprint(),
            )
            .map_err(|error| failed(format!("本实例的加密身份建立不起来：{error:#}")))?,
        );
        let server = Server::listen(
            options.bind,
            options.port,
            &identity,
            Arc::new(Shared {
                pins: pins.clone(),
                handler: self.handler.clone(),
            }),
            options.limits(),
        )
        .await
        .map_err(|error| {
            failed(format!(
                "无法在 {}:{} 上监听：{}",
                options.bind,
                options.port,
                util::root_cause(error.as_ref())
            ))
        })?;
        let local_port = server.local_addr().port();
        let base_url = if self.connect {
            "https://127.0.0.1:19529".to_owned()
        } else {
            interfaces::preferred_lan_ipv4().map_or_else(String::new, |address| {
                format!("https://{address}:{local_port}")
            })
        };
        self.publish(identity.lan_identity(&base_url));
        if let Some(problem) = identity.problem_at(now) {
            // The channel starts all the same, and nothing else will say it: so it is said here for the log too.
            tracing::warn!(%problem, "this instance's certificate does not hold");
        }
        let record_task = tokio::spawn(keep_record(pins.clone()));
        let identity = Arc::new(identity);
        let relay = if self.connect {
            None
        } else {
            match storage::read(&options.data_dir.join("relay.json")) {
                Ok(bytes) => serde_json::from_slice::<RelayConfig>(&bytes)
                    .ok()
                    .filter(|c| c.validate().is_ok())
                    .map(|c| {
                        Arc::new(Relay::start(
                            c,
                            identity.clone(),
                            self.discovery.clone(),
                            local_port,
                            self.updates.clone(),
                            false,
                            None,
                        ))
                    }),
                Err(_) => None,
            }
        };
        Ok(Running {
            options,
            identity,
            pins,
            local_port,
            relay: Mutex::new(relay),
            clients: Mutex::new(HashMap::new()),
            server: Mutex::new(Some(server)),
            record_task: Mutex::new(Some(record_task)),
        })
    }

    /// Take the channel down, if it is up, and wait for it to have let go of
    /// the port.
    async fn stop_running(&self) {
        if let Some(tasks) = &self.tasks {
            tasks.revoke();
        }
        // Taken out of the state first, so that a request arriving meanwhile
        // finds no channel rather than one halfway down.
        let running = util::lock(&self.state).running.take();
        if let Some(running) = running {
            running.stop().await;
        }
    }

    /// Make `identity` the one [`identity`](PeerChannel::identity) gives out.
    fn publish(&self, identity: LanIdentity) {
        let link = Box::new(Link {
            identity,
            next: OnceLock::new(),
        });
        let Some(first) = self.identities.get() else {
            let _ = self.identities.set(*link);
            return;
        };
        let mut pending = link;
        loop {
            let mut last = first;
            while let Some(next) = last.next.get() {
                last = next;
            }
            // Starts are one at a time, but a link that lost a race is not dropped: it goes after whichever won.
            match last.next.set(pending) {
                Ok(()) => return,
                Err(taken_back) => pending = taken_back,
            }
        }
    }

    fn running(&self) -> Option<Arc<Running>> {
        util::lock(&self.state).running.clone()
    }

    /// Where `peer_id` is asked for, in the order it is asked: where the record
    /// says it last proved itself, then `known_url`, then where it says it is
    /// now, if it is announcing.
    ///
    /// Each has to be somewhere an instance may be reached, or it is passed
    /// over: the next may well be the one. No address is asked twice, whichever
    /// of the three named it first, and how it counts is the first one's to
    /// say: only where the record has the instance is an address it is known
    /// by. `known_url` is the caller's word for where it may have moved to,
    /// which another member of a group may have put there as well as the
    /// instance itself, so it is one more place to look and vouches for no
    /// more than the announcement does.
    fn candidates(&self, running: &Running, peer_id: &str, known_url: &str) -> Vec<Candidate> {
        let announcing = self
            .discovery
            .status()
            .peers
            .into_iter()
            .find(|peer| peer.instance_id == peer_id)
            .map(|peer| peer.base_url);
        let recorded = running.pins.base_url_of(peer_id).unwrap_or_default();
        let mut candidates: Vec<Candidate> = Vec::new();
        for (raw, known) in [
            (recorded.as_str(), true),
            (known_url, false),
            (announcing.as_deref().unwrap_or(""), false),
        ] {
            let Ok(target) = address::assert_lan_url(raw) else {
                continue;
            };
            if !candidates.iter().any(|asked| asked.target == target) {
                candidates.push(Candidate { target, known });
            }
        }
        candidates
    }

    /// The peers of one discovery status as the channel presents them: this
    /// instance left out, each with its link, newest announcement first.
    fn judged(&self, running: &Running, peers: Vec<DiscoveredPeer>) -> Vec<Judged> {
        let own = running.identity.instance_id();
        // The instances this one has talked to are looked at first: when there
        // are more than are looked at, theirs are the links worth having.
        let mut left = MAX_ANNOTATED;
        let mut looked_at = Vec::new();
        for pinned_first in [true, false] {
            for peer in &peers {
                if peer.instance_id == own
                    || pinned_first != running.pins.is_pinned(&peer.instance_id)
                {
                    continue;
                }
                let Some(remaining) = left.checked_sub(1) else {
                    break;
                };
                left = remaining;
                looked_at.push(peer.clone());
            }
        }
        // Newest first, as they came; stable, so that a pinned peer does not jump ahead of a newer one.
        looked_at.sort_by(|left, right| right.last_seen_at.cmp(&left.last_seen_at));
        // One moment for all of them, so that the links of one reading agree with each other.
        let now = Utc::now();
        looked_at
            .into_iter()
            .map(|mut peer| {
                let announced = self.read_announced(&peer.certificate, &peer.instance_id, now);
                // What the instance announces with counts only if it holds now and is its own: a certificate that names another instance is not evidence of anything about this one.
                let presented = announced.filter(|certificate| {
                    certificate.valid_at(now) && certificate.instance_id() == peer.instance_id
                });
                let link = link_of(presented.as_ref(), &running.pins, &peer);
                // What an older version still puts in its announcement under `groups` is not shown: the groups shown for a peer have been read over the channel or not at all.
                peer.groups.clear();
                // The link is written once, on the outside.
                peer.link = None;
                Judged {
                    peer,
                    link,
                    presented,
                }
            })
            .collect()
    }

    /// An announced certificate as read, remembered by its PEM so that a
    /// status read many times a second does not check a signature each time.
    /// What was read is kept for [`CACHED_FOR`]; after that the certificate
    /// is read again as of `now`.
    ///
    /// Of a certificate that reads and names another instance than the one
    /// announcing it, a word is said here, once per reading and not once per
    /// status read. Whether the peer can be talked to is not decided here:
    /// the window is only ever told that it cannot.
    fn read_announced(
        &self,
        pem: &str,
        announced_by: &str,
        now: DateTime<Utc>,
    ) -> Option<LanCertificate> {
        let mut cache = util::lock(&self.certificates);
        if let Some(read) = cache.by_pem.get(pem) {
            if now.signed_duration_since(read.at) < CACHED_FOR {
                return read.certificate.clone();
            }
        }
        let certificate = identity::examine_pem(pem, now).ok();
        if let Some(certificate) = &certificate {
            if certificate.instance_id() != announced_by {
                // Debug and no more, as for one that does not read: anybody on the LAN can announce somebody else's certificate under a name of their own, and it costs nothing.
                tracing::debug!(
                    announced_by,
                    names = certificate.instance_id(),
                    "an announced certificate names another instance than the one announcing it"
                );
            }
        }
        // One read again is not a new one: it costs nobody else their place.
        if cache.by_pem.len() >= MAX_CACHED_CERTIFICATES && !cache.by_pem.contains_key(pem) {
            cache.by_pem.clear();
        }
        cache.by_pem.insert(
            pem.to_string(),
            ReadCertificate {
                certificate: certificate.clone(),
                at: now,
            },
        );
        certificate
    }
}

impl Running {
    /// The client for `peer_id`, made on first use. One per instance, and
    /// never shared: see [`PeerClient`].
    fn client_for(&self, peer_id: &str) -> Result<Arc<PeerClient>, LanError> {
        if let Some(client) = util::lock(&self.clients).get(peer_id).cloned() {
            return Ok(client);
        }
        let client =
            PeerClient::new(&self.identity, self.pins.clone(), peer_id).map_err(|error| {
                LanError::Internal {
                    message: format!("无法建立到 {peer_id} 的加密连接：{error:#}"),
                }
            })?;
        // Under the lock only at the end: making a client is slow, and two
        // made at once are harmless, the second one simply unused.
        Ok(util::lock(&self.clients)
            .entry(peer_id.to_string())
            .or_insert(Arc::new(client))
            .clone())
    }

    async fn stop(&self) {
        util::lock(&self.relay).take();
        // The port is let go of first, and every connection on it with it.
        // Each taken out before anything is waited for, so that no lock is
        // held while there is waiting to do.
        let server = util::lock(&self.server).take();
        if let Some(server) = server {
            server.stop().await;
        }
        // Then the record as it stands is written, once more and in full.
        let task = util::lock(&self.record_task).take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
        self.pins.flush();
        // The connections a client kept open are closed with the client.
        util::lock(&self.clients).clear();
    }
}

/// Write the record of peer certificates out when it is due, for as long as
/// the channel runs. Instances can be recorded faster than the file should be
/// written, and the last of them must not wait for a later one.
async fn keep_record(pins: Arc<Pins>) {
    let mut tick = tokio::time::interval(super::pins::WRITE_INTERVAL / 5);
    loop {
        tick.tick().await;
        pins.flush_if_due();
    }
}

/// An announcing peer with what the channel makes of its announcement.
struct Judged {
    peer: DiscoveredPeer,
    link: PeerLink,
    /// The certificate it announces with, when that reads, holds now and
    /// names the instance announcing it. Nothing is vouched for by it: an
    /// announcement is anybody's to make. It is what the instance says it is,
    /// and that is what a person is shown a safety code of.
    presented: Option<LanCertificate>,
}

/// One place an instance is asked whether it is there.
struct Candidate {
    target: LanUrl,
    /// Whether the place is the one the record already had, where the instance
    /// last proved itself: the only address it is known by. The caller's word
    /// and the announcement are each no more than a place to look, so neither
    /// counts, even where the caller and the announcement say the same address.
    known: bool,
}

/// What an announcement says about whether its instance can be talked to.
///
/// `presented` is the announced certificate, and only when it holds and names
/// the instance announcing it; nothing is made of any other.
///
/// Nothing is written here: an announcement has proved nothing, so it can
/// only be compared with what a handshake recorded, never added to it.
fn link_of(presented: Option<&LanCertificate>, pins: &Pins, peer: &DiscoveredPeer) -> PeerLink {
    let encrypted = address::is_lan_https_url(&peer.base_url);
    match presented {
        Some(certificate) if encrypted => {
            match pins.check(certificate.instance_id(), certificate.fingerprint()) {
                Verdict::Other => PeerLink::Untrusted,
                // Not met, and not to be met while the record is full with nobody to give way. It is not trusted, and that is what a link is to say; why is said by the record's own warning, which every such instance shares.
                Verdict::NoRoom => PeerLink::Invalid,
                Verdict::Same | Verdict::First => PeerLink::Secure,
            }
        }
        // A certificate or an encrypted address means a version that means to talk over the channel, and cannot.
        _ if encrypted || !peer.certificate.trim().is_empty() => PeerLink::Invalid,
        _ => PeerLink::Outdated,
    }
}

/// An announcing peer as [`PeerChannel::peers`] gives it out: with its link,
/// and with what the record says the person should be shown of it.
fn announced(judged: Judged, pins: &Pins) -> AnnouncedPeer {
    let known = pins.known(&judged.peer.instance_id, Utc::now());
    AnnouncedPeer {
        link: judged.link,
        // Only of an instance that can be talked to. One whose link says something else has that said beside its name, and is not marked on top of it.
        freshness: match judged.link {
            PeerLink::Secure => known.and_then(|known| known.freshness),
            _ => None,
        },
        // Of the announced certificate whenever it reads, holds now and names
        // its instance, whatever the link: for an instance whose link is
        // `Untrusted` it is the very certificate the person is being asked to
        // trust, and nothing else can say what its safety code is. Any other
        // announced certificate has none.
        safety_code: judged
            .presented
            .as_ref()
            .map(|certificate| safety_code(certificate.fingerprint())),
        peer: judged.peer,
    }
}

/// One request, to one address of the instance it is for. `target` is
/// somewhere an instance may be reached, as the caller has already found.
async fn deliver(
    client: &PeerClient,
    method: &Method,
    request: &PeerRequest,
    target: &LanUrl,
    timeout: Duration,
) -> Result<PeerResponse, NoAnswer> {
    client
        .send(
            target,
            method.clone(),
            &request.path,
            request.access_token.as_deref(),
            request.body.as_ref(),
            timeout,
        )
        .await
}

/// An address said for an instance, where that is somewhere an instance may
/// be reached. A failure to find it so is one that left this instance with
/// nothing sent: no address was connected to at all.
fn somewhere(raw: &str) -> Result<LanUrl, NoAnswer> {
    address::assert_lan_url(raw.trim()).map_err(|said| NoAnswer {
        said,
        never_left: true,
    })
}

// Reopen an expired mobile stream once, without replaying a command, a
// disconnect or a group mutation. A failed certificate check is final.
fn retry_task_read(request: &PeerRequest, failure: &NoAnswer) -> bool {
    request.path == super::task_link::PATH
        && matches!(failure.said, LanError::Unreachable { .. })
        && matches!(
            request.body.as_ref().and_then(|body| body["op"].as_str()),
            Some("list" | "listWithTeam" | "rooms" | "room" | "receipt")
        )
}

async fn deliver_relay(
    relay: &Relay,
    client: &PeerClient,
    method: &Method,
    request: &PeerRequest,
    timeout: Duration,
) -> Result<PeerResponse, LanError> {
    if !matches!(*method, Method::GET | Method::POST) {
        return Err(LanError::Internal {
            message: METHOD_UNSUPPORTED.into(),
        });
    }
    let for_tasks = request.path == super::task_link::PATH;
    let busy = || LanError::Unreachable {
        message: "账号通道繁忙，请稍后再试。".into(),
    };
    let _sending = if relay.official && !for_tasks {
        Some(
            tokio::time::timeout(timeout, relay.sends.acquire())
                .await
                .map_err(|_| busy())?
                .map_err(|_| busy())?,
        )
    } else {
        None
    };
    let (proxy, pooled) = if relay.official {
        let version = if for_tasks {
            Some(
                request
                    .body
                    .as_ref()
                    .and_then(|b| b["grantVersion"].as_str())
                    .ok_or_else(|| LanError::Internal {
                        message: "缺少主机授权版本。".into(),
                    })?,
            )
        } else {
            None
        };
        relay.account_proxy(&request.peer_id, version).await
    } else {
        relay
            .proxy(&request.peer_id)
            .await
            .map(|p| (Arc::new(p), false))
    }
    .map_err(|e| LanError::Unreachable {
        message: e.to_string(),
    })?;
    let target = address::assert_lan_url(&format!("https://127.0.0.1:{}", proxy.port))?;
    let _serial = if pooled && !for_tasks {
        Some(
            tokio::time::timeout(timeout, proxy.serial.lock())
                .await
                .map_err(|_| busy())?,
        )
    } else {
        None
    };
    let started = tokio::time::Instant::now();
    let result = client
        .send_relay(&target, method.clone(), request, timeout, pooled)
        .await;
    if relay.official
        && pooled
        && result
            .as_ref()
            .is_err_and(|failure| retry_task_read(request, failure))
        && timeout.saturating_sub(started.elapsed()) > Duration::from_secs(2)
    {
        tokio::time::sleep(Duration::from_millis(250)).await;
        // Do not take back a tunnel if the phone already selected a different
        // device or the session was closed. Keep the original time budget.
        let remaining = timeout.saturating_sub(started.elapsed());
        if !remaining.is_zero() && relay.current_task_proxy(&proxy) {
            return client
                .send_relay(&target, method.clone(), request, remaining, pooled)
                .await
                .map_err(Into::into);
        }
    }
    result.map_err(Into::into)
}

/// One place an announcing instance is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Where {
    /// Where its announcement says it is.
    Announced,
    /// Where its record says it last proved itself.
    Recorded,
    /// Where the request says it may be reached.
    Asked,
}

impl Where {
    /// How the place is spoken of in an error, by what vouched for it.
    fn said(self) -> &'static str {
        match self {
            Self::Announced => "通告的地址也不通",
            Self::Recorded => "记录里的地址也不通",
            Self::Asked => "请求里的地址也不通",
        }
    }
}

/// Whether a failure is one that the next address could mend. Only a request
/// that never left this instance, and that was stopped by who answered or by
/// nobody at the address: a request that was sent may have been carried out
/// and is not sent again, and one that failed for a reason of its own, the
/// token it carries or the answer it got, would be no better somewhere else.
fn could_be_mended(failure: &NoAnswer) -> bool {
    failure.never_left && is_about_the_address(&failure.said)
}

/// Whether a failure is about who was at the address, or whether anybody
/// was. A request that timed out would be no better somewhere else.
fn is_about_the_address(failure: &LanError) -> bool {
    matches!(
        failure,
        LanError::Untrusted { .. } | LanError::Unreachable { .. } | LanError::InvalidAddress { .. }
    )
}

/// What to say when an announcing instance was nowhere to be had.
///
/// While its link is not [`PeerLink::Secure`], the link's own words: the
/// announcement was no place to look, and nowhere else had the instance, so
/// what is the matter with it is what was the matter before a place was
/// asked, and what the window says beside its name. Where each address failed
/// is in the log, since what a person can do about it is about the instance.
///
/// Otherwise, of the places asked, what was the matter where the record has
/// the instance comes first, since that is the address it is known by: the
/// others are each no more than a place to look. Then the others, each in the
/// order it was asked.
fn nowhere(link: PeerLink, tried: &[(Where, LanError)]) -> LanError {
    if link != PeerLink::Secure {
        return LanError::Untrusted {
            message: link_problem(link).unwrap_or(INVALID_PEER).to_string(),
        };
    }
    if tried.is_empty() {
        // Not had while the announcement is somewhere an instance may be
        // reached, which is what a `Secure` link says.
        return LanError::InvalidAddress {
            message: INVALID_ADDRESS.to_string(),
        };
    }
    let lead = tried
        .iter()
        .position(|(at, _)| *at == Where::Recorded)
        .unwrap_or(0);
    let said = &tried[lead].1;
    let others = tried
        .iter()
        .enumerate()
        .filter(|(n, _)| *n != lead)
        .map(|(_, (at, failure))| format!("{}：{failure}", at.said()))
        .collect::<Vec<_>>()
        .join("；");
    let message = if others.is_empty() {
        said.to_string()
    } else {
        format!("{said}（{others}）")
    };
    match said {
        LanError::Untrusted { .. } => LanError::Untrusted { message },
        LanError::Unreachable { .. } => LanError::Unreachable { message },
        LanError::InvalidAddress { .. } => LanError::InvalidAddress { message },
        other => other.clone(),
    }
}

fn as_json(status: ChannelStatus) -> Value {
    serde_json::to_value(status).unwrap_or(Value::Null)
}

#[async_trait]
impl PeerChannel for Channel {
    fn is_connect(&self) -> bool {
        self.connect
    }

    fn allows_group(&self, peer: &str, group: &str) -> bool {
        !self.connect
            || self.running().is_some_and(|r| {
                util::lock(&r.relay)
                    .as_ref()
                    .is_some_and(|relay| relay.allows_group(peer, group))
            })
    }

    fn identity(&self) -> &LanIdentity {
        self.identities.get().map_or(&EMPTY_IDENTITY, Link::newest)
    }

    fn discovery(&self) -> DiscoverySnapshot {
        let status = self.discovery.status();
        DiscoverySnapshot {
            running: status.running,
            enabled: status.enabled,
            multicast_address: status.multicast_address,
            port: status.port,
            error: status.error,
            error_kind: status.error_kind,
            channel_error: self.channel_error(),
        }
    }

    fn peers(&self) -> Vec<AnnouncedPeer> {
        let Some(running) = self.running() else {
            return Vec::new();
        };
        let mut peers = self.discovery.status().peers;
        if let Some(relay) = util::lock(&running.relay).as_ref() {
            for peer in relay.peers() {
                if !peers
                    .iter()
                    .any(|p| p.instance_id == peer.instance_id && p.online)
                {
                    peers.retain(|p| p.instance_id != peer.instance_id);
                    peers.push(peer);
                }
            }
        }
        self.judged(&running, peers)
            .into_iter()
            .map(|judged| announced(judged, &running.pins))
            .collect()
    }

    fn update_receiver(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        Some(self.updates.subscribe())
    }

    async fn send(&self, request: PeerRequest) -> Result<PeerResponse, LanError> {
        let running = self.running().ok_or_else(|| LanError::Internal {
            message: NOT_STARTED.to_string(),
        })?;
        let peer_id = request.peer_id.trim();
        if peer_id.is_empty() {
            return Err(LanError::Untrusted {
                message: NO_IDENTITY.to_string(),
            });
        }
        // What the instance is announcing decides where the request may go,
        // so it is read before anything else is looked at in the request.
        let announced = self
            .judged(&running, self.discovery.status().peers)
            .into_iter()
            .map(|p| announced(p, &running.pins))
            .find(|peer| peer.peer.instance_id == peer_id);
        // A version from before there were certificates cannot be talked to
        // anywhere, where it is known or anywhere else: there is nothing to
        // check whoever answers.
        if announced
            .as_ref()
            .is_some_and(|peer| peer.link == PeerLink::Outdated)
        {
            return Err(LanError::Unreachable {
                message: OUTDATED_PEER.to_string(),
            });
        }
        let timeout = Duration::from_millis(
            request
                .timeout_ms
                .unwrap_or_else(|| u64::try_from(DEFAULT_TIMEOUT.as_millis()).unwrap_or(u64::MAX)),
        );
        let method =
            Method::from_bytes(request.method.as_bytes()).map_err(|_| LanError::Internal {
                message: METHOD_UNSUPPORTED.to_string(),
            })?;
        address::assert_request_path(&request.path)?;
        let client = running.client_for(peer_id)?;
        let relay = util::lock(&running.relay).clone();
        if self.connect && relay.is_none() {
            return Err(LanError::Unreachable {
                message: "账号未连接".into(),
            });
        }
        if relay
            .as_ref()
            .is_some_and(|r| r.force() || r.hosts(peer_id))
        {
            return deliver_relay(relay.as_ref().unwrap(), &client, &method, &request, timeout)
                .await;
        }
        let Some(announced) = announced else {
            // Not announcing: only where the request says, which may be
            // nowhere, and may be somewhere an instance may not be reached.
            let failure = match somewhere(&request.base_url) {
                Ok(target) => match deliver(&client, &method, &request, &target, timeout).await {
                    Ok(answer) => return Ok(answer),
                    Err(failure) => failure,
                },
                Err(failure) => failure,
            };
            if could_be_mended(&failure) {
                if let Some(relay) = relay {
                    return deliver_relay(&relay, &client, &method, &request, timeout).await;
                }
            }
            return Err(failure.into());
        };
        // Where it is asked, in the order it is asked, and nowhere else.
        //
        // The announcement only when what it announced holds against the
        // record. A certificate that does not match is no word on where the
        // instance is, and a request sent there would be sent to whoever
        // announced. Then where the record has it, the one address the
        // instance is known by: it put itself there by proving itself there,
        // and it is checked against the record again at every address. Then
        // where the request says, which the instance may have said of itself
        // and somebody else may have put there.
        let recorded = running.pins.base_url_of(peer_id).unwrap_or_default();
        let places = [
            (
                Where::Announced,
                announced.peer.base_url.as_str(),
                announced.link == PeerLink::Secure,
            ),
            (Where::Recorded, recorded.as_str(), true),
            (Where::Asked, request.base_url.as_str(), true),
        ];
        let mut asked: Vec<LanUrl> = Vec::with_capacity(places.len());
        let mut tried: Vec<(Where, LanError)> = Vec::new();
        for (at, raw, wanted) in places {
            if !wanted {
                continue;
            }
            // Nowhere, somewhere already asked, or somewhere an instance may
            // not be reached: passed over, since the next may be the one.
            let Ok(target) = somewhere(raw) else {
                continue;
            };
            if asked.contains(&target) {
                continue;
            }
            asked.push(target);
            let failure = match deliver(&client, &method, &request, &target, timeout).await {
                Ok(answer) => return Ok(answer),
                Err(failure) => failure,
            };
            if !could_be_mended(&failure) {
                return Err(failure.into());
            }
            // Said at debug and no more: one line per request that went on to
            // the next place would be a flood on a LAN where an instance has
            // moved, and the error already says what was the matter where.
            tracing::debug!(
                instance = peer_id,
                place = ?at,
                address = %target.origin(),
                why = %failure.said,
                "the instance was not had where it was asked; the next place is tried"
            );
            tried.push((at, failure.into()));
        }
        if let Some(relay) = relay {
            return deliver_relay(&relay, &client, &method, &request, timeout).await;
        }
        Err(nowhere(announced.link, &tried))
    }

    async fn retrust(&self, peer_id: &str, known_url: &str) -> Result<RetrustOutcome, LanError> {
        // One at a time. The record is read before anything is asked and
        // changed after, and two asking at once would each go by what the
        // other might have changed in between.
        let _one_at_a_time = self.retrusting.lock().await;
        let running = self.running().ok_or_else(|| LanError::Internal {
            message: NOT_STARTED.to_string(),
        })?;
        if peer_id == running.identity.instance_id() {
            return Err(LanError::Internal {
                message: OWN_INSTANCE.to_string(),
            });
        }
        // Read once, here, and gone by from then on. Nothing below adds to the
        // record: what was found either leaves it as it is, or takes the
        // place of this certificate, and only this certificate's.
        let recorded = running
            .pins
            .fingerprint_of(peer_id)
            .ok_or_else(|| LanError::Untrusted {
                message: IDENTITY_UNCHANGED.to_string(),
            })?;

        // Why the instance is asked, and its announcement is not. Consider an
        // impostor announcing in `xiaoming`'s instance id, with the impostor's
        // own certificate and address, while xiaoming's machine is on the LAN
        // at the address it is known by. The announcement is not believed: the
        // known address is asked first, and xiaoming answers there with the
        // certificate he is recorded by. That is `Kept`, and the impostor's
        // certificate is not trusted for all that it was announced in
        // xiaoming's name.
        //
        // It is only when nothing answering at the address xiaoming is known
        // by, nor at the one the caller gives, proves to be him that the
        // announced address is asked, and then what is found there is taken to
        // be him on his word alone. Two cases look the same from here: xiaoming
        // has made a new certificate and moved, and xiaoming is away and
        // somebody is answering in his name. Nothing on the wire tells them
        // apart, so that case is not passed over quietly: the record made then
        // is marked `IdentityChanged`, and shown with its new safety code until
        // the person says they know it.
        //
        // The caller's address is no better vouched for: another member of a
        // group may have put it there, and with xiaoming away it could be the
        // impostor's as much as the announced address is. So the outcome says a
        // new certificate was found where xiaoming is known only when that was
        // the record's own address, and says not for the other two.
        let relay = util::lock(&running.relay).clone();
        let force = relay.as_ref().is_some_and(|r| r.force());
        let mut candidates = if force {
            Vec::new()
        } else {
            self.candidates(&running, peer_id, known_url)
        }
        .into_iter()
        .map(|c| (c, None))
        .collect::<Vec<_>>();
        if let Some(relay) = relay {
            if let Ok(proxy) = relay.proxy(peer_id).await {
                let target = address::assert_lan_url(&format!("https://127.0.0.1:{}", proxy.port))?;
                candidates.push((
                    Candidate {
                        target,
                        known: false,
                    },
                    Some(proxy),
                ));
            }
        }
        for (candidate, proxy) in candidates {
            let origin = if proxy.is_some() {
                running.pins.base_url_of(peer_id).unwrap_or_default()
            } else {
                candidate.target.origin()
            };
            let found = probe::probe(&running.identity, peer_id, &candidate.target).await;
            let certificate = match found {
                Ok(Answer::It(certificate)) => certificate,
                // Something answered in the instance's name with a certificate that does not hold or cannot be checked. No other address is asked: the instance says it is here and in no state to prove it, and what is elsewhere may well be somebody else.
                Ok(Answer::Unusable) => {
                    return Err(LanError::Untrusted {
                        message: CERTIFICATE_UNUSABLE.to_string(),
                    });
                }
                // Another instance, or nothing: on to the next address.
                Ok(Answer::Another) => continue,
                Err(error) => {
                    return Err(LanError::Internal {
                        message: format!(
                            "无法以本实例的身份去问 {} 是谁：{error:#}",
                            candidate.target.origin()
                        ),
                    });
                }
            };
            // The channel may have been stopped, or stopped and started again,
            // while the address was being asked. Then this run's record is no
            // longer the channel's, and nothing more is written to it.
            if !self
                .running()
                .is_some_and(|now| Arc::ptr_eq(&now, &running))
            {
                return Err(LanError::Internal {
                    message: NOT_STARTED.to_string(),
                });
            }
            let fingerprint = certificate.fingerprint();
            if fingerprint == recorded {
                // Nothing is swapped. Only where it has just proved itself is kept, as after any handshake that proves an instance.
                running.pins.pin(peer_id, fingerprint, &origin);
                return Ok(RetrustOutcome::Kept);
            }
            if !running.pins.replace(peer_id, fingerprint, &origin) {
                // Not gone by under the one at a time: there is no record now where there was one.
                return Err(LanError::Untrusted {
                    message: IDENTITY_UNCHANGED.to_string(),
                });
            }
            if let Some(tasks) = &self.tasks {
                tasks.revoke_peer(peer_id);
            }
            // The client kept a connection that was verified against the certificate before, and would carry requests on it. Without it the next request proves itself against the record as it stands now.
            util::lock(&running.clients).remove(peer_id);
            return Ok(RetrustOutcome::Replaced {
                at_known_address: candidate.known,
            });
        }
        Err(LanError::Untrusted {
            message: INSTANCE_NOT_FOUND.to_string(),
        })
    }

    fn known(&self, peer_id: &str) -> Option<KnownPeer> {
        let running = self.running()?;
        // In the record, this instance is, and for a reason of its own: it is not a device anybody has to say they know.
        if peer_id == running.identity.instance_id() {
            return None;
        }
        running.pins.known(peer_id, Utc::now())
    }

    async fn acknowledge(&self, peer_id: &str) -> Result<(), LanError> {
        let running = self.running().ok_or_else(|| LanError::Internal {
            message: NOT_STARTED.to_string(),
        })?;
        if peer_id == running.identity.instance_id() {
            return Ok(());
        }
        // For an instance that was never recorded nothing comes of it, and no
        // record is made: saying one knows an instance is not meeting it.
        running.pins.acknowledge(peer_id);
        Ok(())
    }

    fn set_handler(&self, handler: PeerHandler) {
        let handler: PeerHandler = if let Some(tasks) = self.tasks.clone() {
            Arc::new(move |request| {
                if request.path == super::task_link::PATH {
                    let tasks = tasks.clone();
                    Box::pin(async move { Ok(tasks.answer(request).await) })
                } else {
                    handler(request)
                }
            })
        } else {
            handler
        };
        *util::write(&self.handler) = Some(handler);
    }
}

#[cfg(test)]
mod tests {
    use super::super::address::{self, assert_lan_url};
    use super::super::api::{Freshness, NEW_INSTANCE_WINDOW};
    use super::super::pins::MAX_PINS;
    use super::super::testing::{self, get, RawClient, Scripted};
    use super::super::BoxFuture;
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::path::Path;
    use std::sync::atomic::Ordering;
    use std::time::Instant;
    use tokio::io::{AsyncRead, AsyncReadExt};
    use tokio::net::{TcpListener, TcpStream};

    /// When an announcement in these tests says it was made. The moment is
    /// nothing; what matters is which came before which.
    const AT: &str = "2026-01-01T00:00:00.000Z";
    const PROFILE: &str = "/api/online-groups/profile";
    const HTTPS: &str = "https://192.168.1.20:19529";
    const HTTP: &str = "http://192.168.1.20:19527";
    const LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
    /// A reply that says nothing: `200`, and an empty JSON object.
    const NOTHING: &str = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";

    /// An identity made now, for an instance called `id`.
    fn who(id: &str) -> TlsIdentity {
        TlsIdentity::make(id, Utc::now()).expect("an identity")
    }

    /// What is running, and the test fails if the channel is not.
    fn running(channel: &Channel) -> Arc<Running> {
        channel.running().expect("the channel is running")
    }

    /// A file as JSON.
    fn json_in(path: &Path) -> Value {
        let bytes =
            std::fs::read(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        serde_json::from_slice(&bytes).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
    }

    /// An instance heard from as though just now, saying that it is at
    /// `base_url` and that `certificate` is its certificate.
    fn announce(discovery: &DiscoveryService, id: &str, base_url: &str, certificate: &str) {
        discovery.inject_peer(testing::peer(id, base_url, certificate, AT));
    }

    /// A `GET` for `path`, sent over the channel to `peer_id` at `base_url`.
    async fn ask(
        channel: &Channel,
        peer_id: &str,
        base_url: &str,
        path: &str,
    ) -> Result<PeerResponse, LanError> {
        channel
            .send(PeerRequest::get(peer_id, base_url, path))
            .await
    }

    /// A `GET` for `path` to `base_url` on the channel's client for `peer_id`,
    /// whatever the instance is announcing: only the certificate shown there
    /// is looked at, against the record. For what is the record's to decide.
    async fn ask_anyway(
        channel: &Channel,
        peer_id: &str,
        base_url: &str,
        path: &str,
    ) -> Result<PeerResponse, LanError> {
        let client = running(channel).client_for(peer_id).expect("a client");
        said(
            client
                .send(&at(base_url), Method::GET, path, None, None, testing::SOON)
                .await,
        )
    }

    /// What a failure of the client alone says. The client also tells whether
    /// the request left this instance, for the channel to go by in looking
    /// somewhere else; here nothing else is looked at, so only the words are
    /// kept.
    fn said(result: Result<PeerResponse, NoAnswer>) -> Result<PeerResponse, LanError> {
        result.map_err(LanError::from)
    }

    /// What an older version still puts in an announcement under `groups`.
    fn a_group() -> crate::DiscoveryGroupSummary {
        crate::DiscoveryGroupSummary {
            id: "g1".to_string(),
            name: "A group from an older version".to_string(),
            icon: None,
            member_count: 2,
            owner_name: "somebody".to_string(),
            join_policy: "open".to_string(),
        }
    }

    #[test]
    fn mobile_stream_retry_is_read_only_and_does_not_retry_identity_errors() {
        let req = |op| {
            PeerRequest::post(
                "host",
                "",
                super::super::task_link::PATH,
                serde_json::json!({"op":op}),
            )
        };
        let lost = NoAnswer {
            said: LanError::Unreachable {
                message: "closed".into(),
            },
            never_left: false,
        };
        for op in ["list", "listWithTeam", "rooms", "room", "receipt"] {
            assert!(retry_task_read(&req(op), &lost));
        }
        for op in ["command", "disconnect", "unknown"] {
            assert!(!retry_task_read(&req(op), &lost));
        }
        for said in [
            LanError::Untrusted {
                message: "changed".into(),
            },
            LanError::Timeout,
        ] {
            assert!(!retry_task_read(
                &req("list"),
                &NoAnswer {
                    said,
                    never_left: true
                }
            ));
        }
        let mut other = req("list");
        other.path = "/api/online-groups/other".into();
        assert!(!retry_task_read(&other, &lost));
    }

    /// The answer of a handler that gives up with `error`, whatever it is asked.
    fn giving_up(error: LanError) -> BoxFuture<'static, Result<PeerResponse, LanError>> {
        Box::pin(async move { Err(error) })
    }

    /// A handler that gives up with `error`, whatever it is asked.
    fn refusing(error: LanError) -> PeerHandler {
        Arc::new(move |_request| giving_up(error.clone()))
    }

    /// How long the server took to let go of the connection, and that it did,
    /// without a word.
    async fn let_go_of(stream: impl AsyncRead + Unpin) -> Duration {
        let mut stream = stream;
        let mut heard = Vec::new();
        let began = Instant::now();
        let to_the_end = tokio::time::timeout(testing::SOON, stream.read_to_end(&mut heard)).await;
        assert!(
            to_the_end.is_ok(),
            "the connection was not let go of: {heard:?}"
        );
        assert!(heard.is_empty());
        began.elapsed()
    }

    /// A record as the channel keeps it, with `peers` in it and nothing else,
    /// written under `dir` before the channel starts: as a run before, or the
    /// version that ran under Node, might have left it.
    fn write_record(dir: &Path, peers: Value) {
        std::fs::create_dir_all(dir).expect("the data directory");
        std::fs::write(
            dir.join(PINS_FILE),
            serde_json::to_vec_pretty(&json!({ "version": 1, "peers": peers })).expect("JSON"),
        )
        .expect("write the record");
    }

    /// A moment `days` ago, as the record writes one.
    fn days_ago(days: u64) -> String {
        ago(Duration::from_secs(days * 24 * 60 * 60))
    }

    /// A moment `by` ago, as the record writes one.
    fn ago(by: Duration) -> String {
        (Utc::now() - chrono::TimeDelta::from_std(by).expect("a span chrono can hold"))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    /// A moment half way through the time an instance stays new, ago: inside
    /// it, however long that is.
    fn within_new() -> String {
        ago(NEW_INSTANCE_WINDOW / 2)
    }

    /// A moment a day past the time an instance stays new, ago.
    fn past_new() -> String {
        ago(NEW_INSTANCE_WINDOW + Duration::from_secs(24 * 60 * 60))
    }

    /// An address on the loopback, as the channel takes one.
    fn at(url: &str) -> LanUrl {
        assert_lan_url(url).expect("the loopback is somewhere an instance may be")
    }

    /// The refusal of a handshake that shows a certificate other than the one
    /// `id` is recorded by.
    fn another_certificate(id: &str) -> LanError {
        LanError::Untrusted {
            message: format!("对方自称“{id}”，但证书和之前记录的不一致，已拒绝连接。"),
        }
    }

    /// Long enough for a connection made to a test's server to have completed
    /// its handshake and been counted. For saying that nothing was asked of it.
    async fn counted() {
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    #[tokio::test]
    async fn before_the_first_start_there_is_no_channel_at_all() {
        let harness = testing::Harness::new("service-idle", "alice");
        let channel = &harness.channel;
        let not_started = || LanError::Internal {
            message: NOT_STARTED.to_string(),
        };

        let status = channel.status();
        assert_eq!(
            status,
            ChannelStatus {
                listening: false,
                port: 0,
                error: None,
                record_warning: None,
                identity: LanIdentity {
                    instance_id: String::new(),
                    certificate: String::new(),
                    fingerprint: String::new(),
                    base_url: String::new(),
                },
            }
        );
        // The same to the host, and with no key for anything there is nothing to say of.
        assert_eq!(
            serde_json::to_value(&status).expect("JSON"),
            json!({
                "listening": false,
                "port": 0,
                "identity": { "instanceId": "", "certificate": "", "fingerprint": "", "baseUrl": "" },
            })
        );
        assert_eq!(
            channel.discovery(),
            DiscoverySnapshot {
                channel_error: Some(NOT_STARTED.to_string()),
                ..DiscoverySnapshot::idle()
            }
        );

        // Whoever is announcing is not presented: with nothing running there is nothing to say of whether they can be talked to.
        let mut heard = testing::peer("bob", HTTPS, "", AT);
        heard.groups.push(a_group());
        harness.discovery.inject_peer(heard);
        assert!(channel.peers().is_empty());
        let mut status = harness.discovery.status();
        assert_eq!(status.peers.len(), 1);
        // The peers of discovery are left alone otherwise, but for what an older version announced under `groups`: a group is shown only once it has been read over the channel.
        channel.annotate(&mut status);
        assert_eq!(status.peers.len(), 1);
        assert!(status.peers[0].groups.is_empty());
        assert_eq!(status.peers[0].link, None);

        // Nothing is sent, nothing is trusted anew and nobody is acknowledged: said as what it is, and not as a refusal of whoever was named.
        assert_eq!(
            ask(channel, "bob", HTTPS, PROFILE).await,
            Err(not_started())
        );
        assert_eq!(channel.retrust("bob", "").await, Err(not_started()));
        assert_eq!(channel.acknowledge("bob").await, Err(not_started()));
        assert_eq!(channel.known("bob"), None);
        assert_eq!(channel.status().error, None);
        assert_eq!(
            channel.discovery().channel_error.as_deref(),
            Some(NOT_STARTED)
        );
    }

    #[tokio::test]
    async fn started_on_the_loopback_it_listens_and_says_what_it_is() {
        let running = testing::started("service-start", "alice").await;
        let channel = &running.harness.channel;
        let status = channel.status();
        assert!(status.listening);
        assert_eq!(status.port, running.address.port());
        assert_eq!((status.error, status.record_warning), (None, None));
        assert_eq!(channel.discovery().channel_error, None);

        // This instance as it is announced: the id asked for, a certificate that reads and names it, and that certificate's fingerprint.
        let identity = channel.identity().clone();
        assert_eq!(status.identity, identity);
        assert_eq!(identity.instance_id, "alice");
        let certificate = identity::examine_pem(&identity.certificate, Utc::now())
            .expect("the certificate reads");
        assert_eq!(certificate.instance_id(), "alice");
        assert!(certificate.valid_now());
        let der =
            identity::der_from_certificate_pem(&identity.certificate).expect("the PEM is one");
        let digest: [u8; 32] = Sha256::digest(&der).into();
        let expected: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(identity.fingerprint, expected);

        // Where the others reach it: a private address of this machine and the port, or nothing if it has none they could reach.
        if !identity.base_url.is_empty() {
            let address =
                assert_lan_url(&identity.base_url).expect("an address an instance may be at");
            assert_eq!(address.port(), status.port);
            assert!(
                !identity.base_url.contains("127.0.0.1"),
                "the loopback is no use to anybody else: {}",
                identity.base_url
            );
        }

        // On disk, under the data directory, for this user alone: the identity, and a record with this instance in it and nobody else.
        let dir = &running.harness.dir;
        let kept = |name: &str| {
            let path = dir.join(name);
            let bytes =
                std::fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    std::fs::metadata(&path)
                        .expect("the file")
                        .permissions()
                        .mode()
                        & 0o777,
                    0o600,
                    "{}",
                    path.display()
                );
            }
            bytes
        };
        let identity_file: Value =
            serde_json::from_slice(&kept(identity::IDENTITY_FILE)).expect("JSON");
        for key in ["instanceId", "certificate", "privateKey", "fingerprint"] {
            assert!(identity_file[key].is_string(), "{key}");
        }
        assert_eq!(identity_file["fingerprint"], identity.fingerprint);
        assert!(identity_file["privateKey"]
            .as_str()
            .is_some_and(|key| key.starts_with("-----BEGIN PRIVATE KEY-----")));
        let record: Value = serde_json::from_slice(&kept(PINS_FILE)).expect("JSON");
        assert_eq!(record["version"], 1);
        let recorded = record["peers"].as_object().expect("the instances recorded");
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded["alice"]["fingerprint"], identity.fingerprint);
        assert!(recorded["alice"]["firstSeenAt"].is_string());
    }

    #[tokio::test]
    async fn the_identity_survives_a_restart_and_so_does_what_was_made_of_it() {
        let harness = testing::Harness::new("service-restart", "alice");
        harness.start_with(|_| {}).await;
        let channel = &harness.channel;
        // Taken while the channel ran, as the announcement of this instance is.
        let held = channel.identity();
        let was = held.clone();

        let stopped = channel.stop().await;

        assert_eq!(
            (
                stopped.listening,
                stopped.port,
                stopped.error,
                stopped.record_warning
            ),
            (false, 0, None, None)
        );
        // Still this instance, but reached nowhere.
        assert_eq!(stopped.identity.base_url, "");
        assert_eq!(
            stopped.identity,
            LanIdentity {
                base_url: String::new(),
                ..was.clone()
            }
        );
        assert_eq!(channel.identity().base_url, "");

        let again = harness.start_with(|_| {}).await;

        // The same instance by the same certificate, reached where it listens now.
        let now = channel.identity();
        assert_eq!(now.fingerprint, was.fingerprint);
        assert_eq!(now.certificate, was.certificate);
        if !now.base_url.is_empty() {
            assert!(now
                .base_url
                .ends_with(&format!(":{}", again.address.port())));
        }
        // The reference taken before is good still, and says what it said then: nothing was changed under it.
        assert_eq!(held.fingerprint, was.fingerprint);
        assert_eq!(held.base_url, was.base_url);
    }

    #[tokio::test]
    async fn a_port_that_cannot_be_had_is_said_of_and_the_next_start_really_listens() {
        let harness = testing::Harness::new("service-port", "alice");
        let channel = &harness.channel;
        let held = TcpListener::bind(SocketAddr::new(LOOPBACK, 0))
            .await
            .expect("a port for the test");
        let port = held.local_addr().expect("where").port();
        let options = harness.options_with(|options| options.port = port);

        let refused = channel.start(options.clone()).await;

        assert!(!refused.listening);
        assert_eq!(refused.port, port);
        let error = refused.error.expect("why it is not listening");
        assert!(error.contains("无法在"), "{error}");
        assert!(error.contains(&format!("127.0.0.1:{port}")), "{error}");
        assert_eq!(refused.record_warning, None);
        // The instance is this one whether or not it is listening, and whoever looks at the LAN is told the same.
        assert_eq!(refused.identity.instance_id, "alice");
        assert_eq!(refused.identity.certificate, channel.identity().certificate);
        assert_eq!(
            channel.discovery().channel_error.as_deref(),
            Some(error.as_str())
        );
        // Nothing is left half-made: nothing runs, so nothing is sent and nobody is presented.
        assert_eq!(
            channel.status(),
            ChannelStatus {
                listening: false,
                port,
                error: Some(error.clone()),
                record_warning: None,
                identity: refused.identity.clone(),
            }
        );
        assert!(channel.peers().is_empty());
        assert_eq!(
            ask(channel, "bob", HTTPS, PROFILE).await,
            Err(LanError::Internal {
                message: NOT_STARTED.to_string()
            })
        );

        drop(held);
        channel.set_handler(testing::echo_handler());
        let listening = channel.start(options).await;

        // The port, free now, is really listened on: a handshake is done on it and a request answered.
        assert!(listening.listening, "{listening:?}");
        assert_eq!(listening.port, port);
        assert_eq!((listening.error, listening.record_warning), (None, None));
        assert_eq!(channel.status().error, None);
        assert_eq!(channel.discovery().channel_error, None);
        let at = SocketAddr::new(LOOPBACK, port);
        let mut client = RawClient::connect(at, Some(&who("bob"))).await;
        assert_eq!(client.ask(&get(PROFILE)).await.status, 200);
    }

    #[tokio::test]
    async fn starting_again_changes_nothing_unless_the_options_are_other_ones() {
        let harness = testing::Harness::new("service-again", "alice");
        let channel = &harness.channel;
        channel.set_handler(testing::echo_handler());
        let first = harness.start_with(|_| {}).await;
        let mut client = RawClient::connect(first.address, Some(&who("bob"))).await;
        assert_eq!(client.ask(&get(PROFILE)).await.status, 200);
        let identity = channel.identity() as *const LanIdentity;

        let again = channel.start(harness.options()).await;

        // The same options: the port, the identity and the connection open at the time are all left as they are.
        assert_eq!(again, channel.status());
        assert_eq!(again.port, first.address.port());
        assert_eq!(channel.identity() as *const LanIdentity, identity);
        assert_eq!(client.ask(&get(PROFILE)).await.status, 200);

        let over = channel
            .start(harness.options_with(|options| options.max_connections = Some(3)))
            .await;

        // Other options: the channel is started over, and what was open before is closed without a word.
        assert!(over.listening, "{over:?}");
        assert_eq!(over.port, channel.status().port);
        assert_eq!(
            running(channel).options.max_connections,
            Some(3),
            "the channel still runs under the old options"
        );
        let_go_of(client.into_stream()).await;
        // It is the same instance, reached where it listens now.
        assert_eq!(channel.identity().fingerprint, over.identity.fingerprint);
        assert_eq!(channel.identity().base_url, over.identity.base_url);
        if !over.identity.base_url.is_empty() {
            assert!(over.identity.base_url.ends_with(&format!(":{}", over.port)));
        }
    }

    #[tokio::test]
    async fn stopping_lets_go_of_everything_but_what_was_set_up() {
        let harness = testing::Harness::new("service-stop", "alice");
        let channel = &harness.channel;
        let (handler, requests) = testing::counting_echo();
        channel.set_handler(handler);
        let started = harness.start_with(|_| {}).await;
        let address = started.address;
        // The same bob before and after the restart: what was recorded of him is compared with it.
        let bob = who("bob");
        let mut client = RawClient::connect(address, Some(&bob)).await;
        assert_eq!(client.ask(&get(PROFILE)).await.status, 200);
        let before = channel.identity().clone();

        let stopped = channel.stop().await;

        assert_eq!(
            stopped,
            ChannelStatus {
                listening: false,
                port: 0,
                error: None,
                record_warning: None,
                identity: LanIdentity {
                    base_url: String::new(),
                    ..before.clone()
                },
            }
        );
        // The port is anybody's again, and the connection is let go of without a word.
        let again = TcpListener::bind(address)
            .await
            .expect("the port was not let go of");
        let_go_of(client.into_stream()).await;
        drop(again);
        assert!(channel.peers().is_empty());
        assert_eq!(
            channel.discovery().channel_error.as_deref(),
            Some(NOT_STARTED)
        );
        // What was recorded is on disk by now.
        let record = json_in(&harness.dir.join(PINS_FILE));
        let recorded = record["peers"]["bob"]["fingerprint"]
            .as_str()
            .expect("bob is recorded");

        let restarted = harness.start_with(|_| {}).await;

        // The handler set before is the one that answers after: it belongs to the channel, not to one run of it.
        assert!(channel.status().listening);
        let mut client = RawClient::connect(restarted.address, Some(&bob)).await;
        assert_eq!(client.ask(&get(PROFILE)).await.status, 200);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        // And the instance talked to before is known still, by the certificate it proved then.
        let pins = running(channel).pins.clone();
        assert_eq!(
            pins.fingerprint_of("bob").as_deref(),
            Some(recorded),
            "bob was not remembered across the restart"
        );
    }

    #[tokio::test]
    async fn two_instances_in_one_process_talk_to_each_other_over_the_loopback() {
        let alice = testing::Harness::new("service-alice", "alice");
        alice.channel.set_handler(refusing(LanError::Refused {
            status: 403,
            message: "访问令牌不对。".to_string(),
        }));
        let bob = testing::started("service-bob", "bob").await;
        bob.harness.channel.set_handler(testing::echo_handler());
        let alice = alice.start_with(|_| {}).await;
        let (a, b) = (alice.harness.channel.clone(), bob.harness.channel.clone());

        // Alice asks bob, and bob's service is handed the request as it went: who it is for, how it goes, and what it carries. With the sender's safety code, of the certificate alice proved herself with on the connection: nothing says it on the wire.
        let answer = a
            .send(PeerRequest {
                peer_id: "bob".to_string(),
                base_url: bob.url(),
                method: "POST".to_string(),
                path: "/api/online-groups/join?group=g1".to_string(),
                access_token: Some("s3cr3t=tok".to_string()),
                body: Some(json!({ "group": "g1" })),
                timeout_ms: None,
                sender_safety_code: None,
            })
            .await
            .expect("bob answered");

        assert_eq!(
            answer,
            PeerResponse {
                status: 200,
                body: json!({
                    "peerId": "alice",
                    "baseUrl": "",
                    "method": "POST",
                    "path": "/api/online-groups/join?group=g1",
                    "accessToken": "s3cr3t=tok",
                    "body": { "group": "g1" },
                    "timeoutMs": null,
                    "senderSafetyCode": safety_code(a.identity().fingerprint.as_str()),
                }),
            }
        );
        // Each has the other in its record, from the handshake. Alice knows where bob answered; a request does not say where its sender is, so bob does not.
        let (a_pins, b_pins) = (running(&a).pins.clone(), running(&b).pins.clone());
        assert_eq!(
            a_pins.fingerprint_of("bob").as_deref(),
            Some(b.identity().fingerprint.as_str())
        );
        assert_eq!(
            a_pins.base_url_of("bob").as_deref(),
            Some(bob.url().as_str())
        );
        assert_eq!(
            b_pins.fingerprint_of("alice").as_deref(),
            Some(a.identity().fingerprint.as_str())
        );
        assert_eq!(b_pins.base_url_of("alice").as_deref(), Some(""));

        // Bob asks alice, and alice's service refuses: that is an answer, with the status and the words of the refusal, and not a failure of the channel.
        let answer = ask(&b, "alice", &alice.url(), "/api/online-groups/groups")
            .await
            .expect("alice answered");

        assert_eq!(
            answer,
            PeerResponse {
                status: 403,
                body: json!({ "error": "访问令牌不对。" }),
            }
        );

        // What is not sent at all: a method that is not one, a request for nobody, and a path that would take the request somewhere else.
        let to_bob = |method: &str, peer_id: &str, path: &str| PeerRequest {
            peer_id: peer_id.to_string(),
            base_url: bob.url(),
            method: method.to_string(),
            path: path.to_string(),
            access_token: None,
            body: None,
            timeout_ms: None,
            sender_safety_code: None,
        };
        assert_eq!(
            a.send(to_bob("GE T", "bob", PROFILE)).await,
            Err(LanError::Internal {
                message: METHOD_UNSUPPORTED.to_string()
            })
        );
        assert_eq!(
            a.send(to_bob("", "bob", PROFILE)).await,
            Err(LanError::Internal {
                message: METHOD_UNSUPPORTED.to_string()
            })
        );
        // A method that is one, but not one the channel answers, is the other side's refusal to make: it comes back as that.
        assert_eq!(
            a.send(to_bob("PUT", "bob", PROFILE)).await,
            Ok(PeerResponse {
                status: 405,
                body: json!({ "error": "只支持 GET 和 POST。" }),
            })
        );
        assert_eq!(
            a.send(to_bob("GET", "  ", PROFILE)).await,
            Err(LanError::Untrusted {
                message: NO_IDENTITY.to_string()
            })
        );
        let not_a_path = LanError::InvalidAddress {
            message: "无效的请求路径。".to_string(),
        };
        for path in [
            "example.com/x",
            "http://127.0.0.1/x",
            "//elsewhere/x",
            "/a\\b",
            "/a#b",
            "/a b",
            "/a\nb",
            "/群组",
            "",
            &format!("/{}", "a".repeat(2048)),
        ] {
            assert_eq!(
                a.send(to_bob("GET", "bob", path)).await,
                Err(not_a_path.clone()),
                "{path:?}"
            );
        }
    }

    #[tokio::test]
    async fn the_host_s_requests_are_answered_and_no_other_is_taken() {
        let harness = testing::Harness::new("service-dispatch", "alice");
        let channel = &harness.channel;
        let dir = harness.dir.to_string_lossy().into_owned();

        // A method that is not the channel's is somebody else's to answer, however near it sounds.
        for method in [
            "",
            "lan.channel",
            "lan.channel.started",
            "lan.discovery.status",
            "lan/channel/status",
        ] {
            assert!(
                channel.dispatch(method, json!({})).await.is_none(),
                "{method}"
            );
        }

        let Some(Ok(said)) = channel.dispatch(STATUS, json!({})).await else {
            panic!("the status is the channel's to answer");
        };
        assert_eq!(said["listening"], false);
        assert_eq!(said["port"], 0);
        assert!(
            said.get("error").is_none() && said.get("recordWarning").is_none(),
            "{said}"
        );

        let start =
            json!({ "dataDir": dir, "instanceId": "alice", "bind": "127.0.0.1", "port": 0 });
        let started = channel
            .dispatch(START, start.clone())
            .await
            .expect("the start is the channel's to answer")
            .expect("started");

        assert_eq!(
            started,
            serde_json::to_value(channel.status()).expect("JSON")
        );
        assert_eq!(started["listening"], true);
        assert_ne!(started["port"], 0);
        assert_eq!(started["identity"]["instanceId"], "alice");
        assert!(
            started.get("error").is_none() && started.get("recordWarning").is_none(),
            "{started}"
        );

        // Again with the same parameters: nothing changes.
        let again = channel
            .dispatch(START, start)
            .await
            .expect("the channel's")
            .expect("started");
        assert_eq!(again, started);

        let stopped = channel
            .dispatch(STOP, json!({}))
            .await
            .expect("the channel's")
            .expect("stopped");
        assert_eq!(
            stopped,
            json!({
                "listening": false,
                "port": 0,
                "identity": {
                    "instanceId": "alice",
                    "certificate": started["identity"]["certificate"],
                    "fingerprint": started["identity"]["fingerprint"],
                    "baseUrl": "",
                },
            })
        );
        assert_eq!(
            channel.dispatch(STATUS, json!({})).await,
            Some(Ok(stopped.clone()))
        );
        let on_disk = || {
            let mut names: Vec<String> = std::fs::read_dir(&harness.dir)
                .expect("the directory")
                .map(|entry| {
                    entry
                        .expect("an entry")
                        .file_name()
                        .to_string_lossy()
                        .into_owned()
                })
                .collect();
            names.sort();
            names
        };
        let before = on_disk();

        // Parameters that are not ones: said so, and nothing is started.
        let not_ones = [
            (json!({}), "missing field `dataDir`"),
            (
                json!({ "dataDir": "   ", "instanceId": "alice" }),
                "没有数据目录。",
            ),
            (json!({ "dataDir": dir }), "missing field `instanceId`"),
            (
                json!({ "dataDir": dir, "instanceId": "alice", "port": 70000 }),
                "70000",
            ),
            (
                json!({ "dataDir": dir, "instanceId": "alice", "bind": "nowhere" }),
                "invalid",
            ),
            (
                json!({ "dataDir": dir, "instanceId": "alice", "maxConnections": 0 }),
                "连接数上限不能是 0。",
            ),
            (
                json!({ "dataDir": dir, "instanceId": "alice", "handshakeTimeoutMs": -1 }),
                "-1",
            ),
            (
                json!({ "dataDir": dir, "instanceId": "alice", "requestTimeoutMs": "soon" }),
                "soon",
            ),
            (json!("nothing"), "参数无效"),
        ];
        for (more, why) in not_ones {
            let Some(Err(failure)) = channel.dispatch(START, more.clone()).await else {
                panic!("{more} was taken for parameters");
            };
            let LanError::Internal { message } = &failure else {
                panic!("{more}: {failure:?}");
            };
            assert!(
                message.starts_with(&format!("{START} 的参数无效：")) && message.contains(why),
                "{more}: {message}"
            );
        }
        assert!(!channel.status().listening);
        assert_eq!(
            on_disk(),
            before,
            "something was written for parameters that were not ones"
        );

        // An instance id that is not one is no fault of the request either: the parameters are taken, and it is a channel that cannot start, which the status says why.
        let not_an_id = channel
            .dispatch(
                START,
                json!({ "dataDir": dir, "instanceId": "not an id", "bind": "127.0.0.1", "port": 0 }),
            )
            .await
            .expect("the channel's")
            .expect("an answer");
        assert_eq!(not_an_id["listening"], false);
        let error = not_an_id["error"].as_str().expect("why");
        assert!(error.contains("本实例的加密身份建立不起来"), "{error}");
        assert!(not_an_id.get("recordWarning").is_none(), "{not_an_id}");
        assert!(!channel.status().listening);
    }

    #[tokio::test]
    async fn the_limits_the_host_asks_for_are_the_ones_held() {
        let harness = testing::Harness::new("service-limits", "alice");
        let channel = &harness.channel;
        channel.set_handler(testing::echo_handler());
        // Far enough apart that what let go of a connection can be told by when it happened.
        let started = channel
            .dispatch(
                START,
                json!({
                    "dataDir": harness.dir.to_string_lossy(),
                    "instanceId": "alice",
                    "bind": "127.0.0.1",
                    "port": 0,
                    "handshakeTimeoutMs": 300,
                    "headerTimeoutMs": 3000,
                    "requestTimeoutMs": 1000,
                    "maxConnections": 1,
                }),
            )
            .await
            .expect("the channel's")
            .expect("started");
        assert_eq!(started["listening"], true);
        let port = u16::try_from(started["port"].as_u64().expect("a port")).expect("a port");
        let address = SocketAddr::new(LOOPBACK, port);
        let limits = running(channel).options.limits();
        assert_eq!(
            limits,
            Limits {
                handshake_timeout: Duration::from_millis(300),
                header_timeout: Duration::from_secs(3),
                request_timeout: Duration::from_secs(1),
                handler_timeout: Limits::default().handler_timeout,
                max_connections: 1,
            }
        );

        // One connection at a time: a second is let go of before its handshake can be done.
        let config = Arc::new(testing::trusting_config(Some(&who("bob"))));
        let first = testing::try_connect(config.clone(), address)
            .await
            .expect("the first connection");
        assert!(
            testing::try_connect(config.clone(), address).await.is_err(),
            "a second connection was held"
        );
        drop(first);
        let until = tokio::time::Instant::now() + testing::SOON;
        let third = loop {
            match testing::try_connect(config.clone(), address).await {
                Ok(third) => break third,
                Err(_) if tokio::time::Instant::now() < until => {
                    tokio::time::sleep(Duration::from_millis(20)).await
                }
                Err(error) => panic!("no room was made again: {error}"),
            }
        };
        drop(third);

        // A connection that says nothing is let go of near the time a handshake may take: not held for the longer ones.
        // The one connection allowed is the last one's until the other end has seen it go, and one that arrives in that moment is let go of at once, as one too many is. So this is tried until one is held.
        let until = tokio::time::Instant::now() + testing::SOON;
        let took = loop {
            let silent = TcpStream::connect(address).await.expect("connect");
            let held = let_go_of(silent).await;
            if held >= Duration::from_millis(250) || tokio::time::Instant::now() >= until {
                break held;
            }
        };
        assert!(
            Duration::from_millis(250) <= took && took < Duration::from_millis(700),
            "held for {took:?}"
        );

        // Let go of by the other end, its task is only just over with: the next connection is the one allowed a moment after.
        tokio::time::sleep(Duration::from_millis(50)).await;
        // A request whose body stops coming is answered near the time a request may take, and not before.
        let mut slow = RawClient::connect(address, Some(&who("bob"))).await;
        slow.say(&testing::post(PROFILE, 100, "")).await;
        slow.say(b"{\"a\":").await;
        let began = Instant::now();
        let reply = slow.reply().await;
        assert_eq!(
            (reply.status, reply.text().as_str()),
            (400, r#"{"error":"请求没有读完。"}"#)
        );
        let took = began.elapsed();
        assert!(
            Duration::from_millis(800) <= took && took < Duration::from_secs(2),
            "held for {took:?}"
        );
    }

    #[tokio::test]
    async fn whoever_is_announcing_is_shown_with_what_can_be_made_of_it() {
        let alice = testing::started("service-links", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        // Known from a handshake: the certificate each was first seen with.
        let (bob, carol, other_carol) = (who("bob"), who("carol"), who("carol"));
        assert_eq!(pins.pin("bob", bob.fingerprint(), ""), Verdict::First);
        assert_eq!(
            pins.pin("carol", other_carol.fingerprint(), ""),
            Verdict::First
        );
        let now = Utc::now();
        let expired =
            TlsIdentity::make("expired", now - chrono::Duration::days(4000)).expect("an identity");
        let early =
            TlsIdentity::make("early", now + chrono::Duration::days(3)).expect("an identity");
        let unreadable = "-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----";
        let said: [(&str, &str, &str); 11] = [
            // Well made, in force, naming bob, and the certificate bob is known by.
            ("bob", HTTPS, bob.certificate_pem()),
            // Well made, in force, and naming carol: just not the certificate carol is known by.
            ("carol", HTTPS, carol.certificate_pem()),
            // A certificate that names another instance than the announcement does.
            ("dave", HTTPS, bob.certificate_pem()),
            ("expired", HTTPS, expired.certificate_pem()),
            ("early", HTTPS, early.certificate_pem()),
            // No certificate, and an address that says there should be one.
            ("frank", HTTPS, ""),
            // A certificate, and an address in the clear.
            ("gina", HTTP, bob.certificate_pem()),
            // Neither: a version from before there were any.
            ("hank", HTTP, ""),
            ("iris", "", ""),
            // A certificate that does not read at all.
            ("jack", HTTPS, unreadable),
            // This instance itself: left out, whoever it is announced by.
            ("alice", HTTPS, bob.certificate_pem()),
        ];
        for (id, base_url, certificate) in said {
            let mut peer = testing::peer(id, base_url, certificate, AT);
            peer.groups.push(a_group());
            alice.harness.discovery.inject_peer(peer);
        }

        let peers = channel.peers();

        // What can be made of each, by id: everything above is in it but this instance.
        let links: BTreeMap<String, PeerLink> = peers
            .iter()
            .map(|peer| (peer.peer.instance_id.clone(), peer.link))
            .collect();
        assert_eq!(
            links,
            BTreeMap::from([
                ("bob".to_string(), PeerLink::Secure),
                ("carol".to_string(), PeerLink::Untrusted),
                ("dave".to_string(), PeerLink::Invalid),
                ("expired".to_string(), PeerLink::Invalid),
                ("early".to_string(), PeerLink::Invalid),
                ("frank".to_string(), PeerLink::Invalid),
                ("gina".to_string(), PeerLink::Invalid),
                ("hank".to_string(), PeerLink::Outdated),
                ("iris".to_string(), PeerLink::Outdated),
                ("jack".to_string(), PeerLink::Invalid),
            ])
        );
        // The announcement says what it says; only the link is the channel's, and the groups of an older version are left out.
        for peer in &peers {
            assert!(peer.peer.groups.is_empty(), "{}", peer.peer.instance_id);
            assert_eq!(peer.peer.link, None, "the link is put on the outside");
        }
        // Spelled for the window the way it spells them.
        let shown = serde_json::to_value(&peers).expect("JSON");
        let spelled: BTreeMap<String, String> = shown
            .as_array()
            .expect("a list")
            .iter()
            .map(|peer| {
                (
                    peer["instanceId"].as_str().expect("an id").to_string(),
                    peer["link"].as_str().expect("a link").to_string(),
                )
            })
            .collect();
        assert_eq!(spelled.len(), 10);
        assert_eq!(spelled["bob"], "secure");
        assert_eq!(spelled["carol"], "untrusted");
        assert_eq!(spelled["dave"], "invalid");
        assert_eq!(spelled["hank"], "outdated");

        // The same is put on a status of discovery: as [`PeerChannel::peers`] gives it, this instance left out and nothing else in an announcement touched.
        let mut status = alice.harness.discovery.status();
        assert_eq!(status.peers.len(), 11);
        channel.annotate(&mut status);
        assert_eq!(status.peers.len(), 10);
        for peer in &status.peers {
            assert!(peer.groups.is_empty(), "{}", peer.instance_id);
            assert_eq!(
                peer.link,
                links.get(&peer.instance_id).copied(),
                "{}",
                peer.instance_id
            );
        }
        // Nothing of this was recorded: an announcement has proved nothing, whoever sent it.
        for id in [
            "dave", "expired", "early", "frank", "gina", "hank", "iris", "jack",
        ] {
            assert!(
                !pins.is_pinned(id),
                "{id} was recorded from an announcement"
            );
        }
        assert_eq!(
            pins.fingerprint_of("carol").as_deref(),
            Some(other_carol.fingerprint())
        );
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some(""),
            "an announcement said where bob is"
        );
    }

    #[test]
    fn an_announced_certificate_is_read_again_once_the_reading_is_old() {
        let harness = testing::Harness::new("service-cached", "alice");
        let channel = &harness.channel;
        // Made to start in a day. By a clock half a minute slow of that moment, it has not taken effect yet.
        let early =
            TlsIdentity::make("bob", Utc::now() + chrono::TimeDelta::days(1)).expect("an identity");
        let starts = early.certificate().not_before();
        let slow = starts - chrono::TimeDelta::seconds(30);
        let pem = early.certificate_pem();
        let remembered = |channel: &Channel| util::lock(&channel.certificates).by_pem.len();

        // Not gone by, and read as of the moment asked of.
        assert_eq!(channel.read_announced(pem, "bob", slow), None);
        assert_eq!(remembered(channel), 1);
        // The clock is put right half a minute later, but the reading is not a minute old: gone by for that long and no longer, it is what is gone by.
        let right = starts + chrono::TimeDelta::seconds(1);
        assert_eq!(channel.read_announced(pem, "bob", right), None);
        // A minute after it was read, it is read again, and this time it holds.
        assert_eq!(
            channel
                .read_announced(pem, "bob", slow + CACHED_FOR)
                .map(|certificate| certificate.fingerprint().to_string()),
            Some(early.fingerprint().to_string())
        );
        assert_eq!(remembered(channel), 1);

        // When full, emptied whole rather than grown, and the one read again is no new one. With the one above, this fills it.
        let at = Utc::now();
        for n in 0..MAX_CACHED_CERTIFICATES - 1 {
            let not_one = format!("not a certificate, {n}");
            assert_eq!(channel.read_announced(&not_one, "nobody", at), None);
        }
        assert_eq!(remembered(channel), MAX_CACHED_CERTIFICATES);
        channel.read_announced(pem, "bob", at + CACHED_FOR + chrono::TimeDelta::days(3));
        assert_eq!(remembered(channel), MAX_CACHED_CERTIFICATES);
        assert_eq!(channel.read_announced("one more", "nobody", at), None);
        assert_eq!(remembered(channel), 1);
    }

    #[tokio::test]
    async fn an_announcement_writes_nothing_into_the_record() {
        let alice = testing::started("service-forged", "alice").await;
        let channel = &alice.harness.channel;
        let path = alice.harness.dir.join(PINS_FILE);
        let pins = running(channel).pins.clone();
        // One that is known, announcing another certificate than the one it is known by.
        let bob = who("bob");
        assert_eq!(pins.pin("bob", bob.fingerprint(), ""), Verdict::First);
        pins.flush();
        let before = std::fs::read(&path).expect("the record");

        // An instance never talked to, announcing a certificate made now for its id: it is as good as any first sight, and that is how it looks.
        announce(
            &alice.harness.discovery,
            "mallory",
            HTTPS,
            who("mallory").certificate_pem(),
        );
        announce(
            &alice.harness.discovery,
            "bob",
            HTTPS,
            who("bob").certificate_pem(),
        );
        let links: BTreeMap<String, PeerLink> = channel
            .peers()
            .into_iter()
            .map(|peer| (peer.peer.instance_id, peer.link))
            .collect();
        assert_eq!(
            links,
            BTreeMap::from([
                ("bob".to_string(), PeerLink::Untrusted),
                ("mallory".to_string(), PeerLink::Secure),
            ])
        );

        // Read as many times as a status is read in an evening, and written out.
        for _ in 0..20 {
            assert_eq!(channel.peers().len(), 2);
            let mut status = alice.harness.discovery.status();
            channel.annotate(&mut status);
            assert_eq!(status.peers.len(), 2);
        }
        pins.flush();

        assert_eq!(
            std::fs::read(&path).expect("the record"),
            before,
            "an announcement was written into the record"
        );
        assert!(!pins.is_pinned("mallory"));
        assert_eq!(
            pins.fingerprint_of("bob").as_deref(),
            Some(bob.fingerprint())
        );
        assert_eq!(pins.len(), 2);
    }

    #[tokio::test]
    async fn no_more_peers_are_looked_at_than_said_and_the_known_ones_first() {
        let alice = testing::started("service-128", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        // Three that have been talked to, and that announced before anybody else: looked at in order, they would be the first to go.
        let known = ["known-a", "known-b", "known-c"];
        let mut certificates = Vec::new();
        for id in known {
            let certificate = who(id);
            assert_eq!(pins.pin(id, certificate.fingerprint(), ""), Verdict::First);
            certificates.push(certificate.certificate_pem().to_string());
        }
        let at = |n: usize| format!("2026-01-01T00:00:{:02}.{:03}Z", n / 1000, n % 1000);
        for n in 0..500usize {
            let (id, base_url, certificate) = match n {
                0..=2 => (
                    known[n].to_string(),
                    HTTPS.to_string(),
                    certificates[n].clone(),
                ),
                _ => (format!("peer-{n:04}"), HTTP.to_string(), String::new()),
            };
            alice.harness.discovery.inject_peer(testing::peer(
                &id,
                &base_url,
                &certificate,
                &at(n),
            ));
        }
        assert_eq!(alice.harness.discovery.status().peers.len(), 500);

        let peers = channel.peers();

        // The most that are looked at, no more, and the three that are known among them.
        assert_eq!(peers.len(), MAX_ANNOTATED);
        let ids: Vec<&str> = peers
            .iter()
            .map(|peer| peer.peer.instance_id.as_str())
            .collect();
        for id in known {
            assert!(ids.contains(&id), "{id} was left out");
        }
        // Newest first, as they came: the three known ones announced before all the rest, so they are last among those looked at.
        let expected: Vec<String> = (375..=499)
            .rev()
            .map(|n| format!("peer-{n:04}"))
            .chain((0..3).rev().map(|n| known[n].to_string()))
            .collect();
        assert_eq!(ids, expected);
        assert_eq!(peers[0].link, PeerLink::Outdated);
        assert_eq!(peers[125].link, PeerLink::Secure);
        assert_eq!(peers[126].link, PeerLink::Secure);

        // A status of discovery gets the same, and no more of it: the rest are left out there too, and not cut down in the table.
        let links: BTreeMap<&str, Option<PeerLink>> = peers
            .iter()
            .map(|peer| (peer.peer.instance_id.as_str(), Some(peer.link)))
            .collect();
        let mut status = alice.harness.discovery.status();
        assert_eq!(status.peers.len(), 500);
        channel.annotate(&mut status);
        assert_eq!(status.peers.len(), MAX_ANNOTATED);
        let annotated: Vec<&str> = status
            .peers
            .iter()
            .map(|peer| peer.instance_id.as_str())
            .collect();
        assert_eq!(annotated, ids);
        assert!(status
            .peers
            .iter()
            .all(|peer| peer.groups.is_empty() && peer.link == links[peer.instance_id.as_str()]));
        assert_eq!(alice.harness.discovery.status().peers.len(), 500);
    }

    #[tokio::test]
    async fn this_instance_cannot_be_trusted_anew_and_nothing_comes_of_an_instance_that_was_never_met(
    ) {
        let alice = testing::started("service-retrust-refused", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        let path = alice.harness.dir.join(PINS_FILE);
        pins.flush();
        let before = std::fs::read(&path).expect("the record");

        // This instance itself.
        assert_eq!(
            channel.retrust("alice", "").await,
            Err(LanError::Internal {
                message: OWN_INSTANCE.to_string()
            })
        );
        assert_eq!(OWN_INSTANCE, "不能重新信任本实例自己。");
        assert!(pins.is_pinned("alice"));

        // One never met: its identity has not changed, as far as this instance can tell. Not even an announcement in its name, and an address to go with it, gets it asked.
        let there = Scripted::answering(&who("nobody"), NOTHING).await;
        announce(
            &alice.harness.discovery,
            "nobody",
            &there.url(),
            who("nobody").certificate_pem(),
        );
        assert_eq!(
            channel.retrust("nobody", &there.url()).await,
            Err(LanError::Untrusted {
                message: IDENTITY_UNCHANGED.to_string()
            })
        );
        assert_eq!(
            IDENTITY_UNCHANGED,
            "这台设备的身份没有变更，不需要重新信任。"
        );
        counted().await;
        assert_eq!(there.handshakes(), 0, "an instance never met was asked for");

        // Saying one knows this instance, or one never met, comes to nothing, and makes no record.
        assert_eq!(channel.acknowledge("alice").await, Ok(()));
        assert_eq!(channel.acknowledge("nobody").await, Ok(()));
        assert_eq!(channel.known("alice"), None);
        assert_eq!(channel.known("nobody"), None);
        assert!(!pins.is_pinned("nobody"));

        pins.flush();
        assert_eq!(std::fs::read(&path).expect("the record"), before);
        assert_eq!(pins.len(), 1);
    }

    #[tokio::test]
    async fn an_announcement_in_an_instance_s_name_is_not_believed_while_the_instance_answers_where_it_is_known(
    ) {
        let alice = testing::started("service-retrust-kept", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();

        // Xiaoming, met where he is: the address he answered at is the one he is known by.
        let xiaoming = testing::started("service-retrust-kept-xiaoming", "xiaoming").await;
        let (handler, requests) = testing::counting_echo();
        xiaoming.harness.channel.set_handler(handler);
        ask(channel, "xiaoming", &xiaoming.url(), PROFILE)
            .await
            .expect("answered");
        let known_by = pins.fingerprint_of("xiaoming").expect("recorded");
        assert_eq!(
            pins.base_url_of("xiaoming").as_deref(),
            Some(xiaoming.url().as_str())
        );
        assert_eq!(requests.load(Ordering::SeqCst), 1);

        // An impostor announcing in xiaoming's name, with a certificate made for the name and an address of the impostor's own.
        let impostor = who("xiaoming");
        let den = Scripted::answering(&impostor, NOTHING).await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &den.url(),
            impostor.certificate_pem(),
        );
        assert_eq!(channel.peers()[0].link, PeerLink::Untrusted);

        // Trusted anew: xiaoming is asked where he is known, and answers with the certificate he is known by. Nothing is swapped.
        assert_eq!(
            channel.retrust("xiaoming", "").await,
            Ok(RetrustOutcome::Kept)
        );
        assert_eq!(
            pins.fingerprint_of("xiaoming").as_deref(),
            Some(known_by.as_str())
        );
        assert_eq!(
            pins.base_url_of("xiaoming").as_deref(),
            Some(xiaoming.url().as_str())
        );

        // He was asked who he is by a handshake and by nothing else: his service was handed no request.
        counted().await;
        assert_eq!(
            requests.load(Ordering::SeqCst),
            1,
            "the asking was handed to the service as a request"
        );
        // The impostor was not asked at all.
        assert_eq!(den.handshakes(), 0);

        // The impostor's certificate is not xiaoming's for having been announced in his name: a handshake showing it is refused, before a word of HTTP.
        let client = running(channel).client_for("xiaoming").expect("a client");
        assert_eq!(
            said(
                client
                    .send(
                        &at(&den.url()),
                        Method::GET,
                        PROFILE,
                        None,
                        None,
                        testing::SOON
                    )
                    .await
            ),
            Err(another_certificate("xiaoming"))
        );
        assert_eq!(den.received(), 0);
        assert!(den.asked().is_empty());

        // And xiaoming goes on being talked to where he is, by the channel's own choice of address too: the announcement is passed over as a place to look, since it is not believed, and where he is known has him.
        assert_eq!(
            ask(channel, "xiaoming", "", PROFILE)
                .await
                .expect("answered again")
                .status,
            200
        );
        assert_eq!(den.received(), 0, "the impostor was sent HTTP");
    }

    #[tokio::test]
    async fn an_address_now_held_by_another_instance_is_passed_over_and_the_next_one_asked() {
        let alice = testing::started("service-retrust-moved", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();

        // Known at an address that another instance answers at now.
        let taken_over = Scripted::answering(&who("xiaoming"), NOTHING).await;
        ask(channel, "xiaoming", &taken_over.url(), PROFILE)
            .await
            .expect("answered");
        taken_over.settled_at(1).await;
        taken_over.show(who("mallory"));
        let (asked, said) = (taken_over.handshakes(), taken_over.received());

        // And at the address the caller gives, with another certificate. It is asked, and what is found there is taken, since the instance proved itself there. The address is the caller's word and not one the record had, so the outcome does not say the instance was found where it is known.
        let anew = who("xiaoming");
        let given = Scripted::answering(&anew, NOTHING).await;
        assert_eq!(
            channel.retrust("xiaoming", &given.url()).await,
            Ok(RetrustOutcome::Replaced {
                at_known_address: false
            })
        );

        // The address on record was asked once, by a handshake, and nothing was said on it: whoever is there is not asked anything.
        taken_over.settled_at(asked + 1).await;
        assert_eq!(taken_over.handshakes(), asked + 1);
        assert_eq!(taken_over.received(), said);
        given.settled_at(1).await;
        assert_eq!(given.handshakes(), 1);
        assert_eq!(given.received(), 0);
        assert_eq!(
            pins.fingerprint_of("xiaoming").as_deref(),
            Some(anew.fingerprint())
        );
        // Where it proved itself is where it is known from then on, the same as after any address.
        assert_eq!(
            pins.base_url_of("xiaoming").as_deref(),
            Some(at(&given.url()).origin().as_str())
        );
    }

    #[tokio::test]
    async fn where_only_the_announcement_has_the_instance_its_new_certificate_is_taken_on_the_announcement_s_word(
    ) {
        let harness = testing::Harness::new("service-retrust-announced", "alice");
        let before = who("xiaoming");
        // Known at an address nothing answers at now.
        let gone = testing::url_of(testing::refused_address());
        write_record(
            &harness.dir,
            json!({ "xiaoming": { "fingerprint": before.fingerprint(), "firstSeenAt": AT, "baseUrl": gone } }),
        );
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        let path = alice.harness.dir.join(PINS_FILE);

        // Announcing another certificate for the name, from somewhere else.
        let anew = who("xiaoming");
        let den = Scripted::answering(&anew, NOTHING).await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &den.url(),
            anew.certificate_pem(),
        );
        assert_eq!(channel.peers()[0].link, PeerLink::Untrusted);

        let began = Utc::now();
        assert_eq!(
            channel.retrust("xiaoming", "").await,
            Ok(RetrustOutcome::Replaced {
                at_known_address: false
            })
        );
        den.settled_at(1).await;
        assert_eq!(den.handshakes(), 1);
        assert_eq!(den.received(), 0);

        // Recorded by the new certificate, where it proved itself, and marked as changed from then on.
        assert_eq!(
            pins.fingerprint_of("xiaoming").as_deref(),
            Some(anew.fingerprint())
        );
        assert_eq!(
            pins.base_url_of("xiaoming").as_deref(),
            Some(at(&den.url()).origin().as_str())
        );
        assert_eq!(
            channel.known("xiaoming"),
            Some(KnownPeer {
                safety_code: safety_code(anew.fingerprint()),
                freshness: Some(Freshness::IdentityChanged)
            })
        );
        // First seen when it was, trusted when replaced, and not known since.
        pins.flush();
        let pin = json_in(&path)["peers"]["xiaoming"].clone();
        assert_eq!(pin["firstSeenAt"], AT);
        let trusted = pin["trustedAt"]
            .as_str()
            .and_then(|said| said.parse::<DateTime<Utc>>().ok())
            .unwrap_or_else(|| panic!("not said when it was trusted: {pin}"));
        assert!(began <= trusted && trusted <= Utc::now(), "{trusted}");
        assert!(pin.get("acknowledgedAt").is_none(), "{pin}");

        // Talked to now where it announced, under the certificate it is recorded by. The one before is somebody else's.
        assert_eq!(
            ask(channel, "xiaoming", &den.url(), PROFILE)
                .await
                .expect("answered under the new certificate")
                .status,
            200
        );
        let former = Scripted::answering(&before, NOTHING).await;
        assert_eq!(
            ask_anyway(channel, "xiaoming", &former.url(), PROFILE).await,
            Err(another_certificate("xiaoming"))
        );
        assert_eq!(former.received(), 0);

        // The person's word clears the mark and nothing else: it is still the new certificate the instance is known by.
        assert_eq!(channel.acknowledge("xiaoming").await, Ok(()));
        assert_eq!(
            channel.known("xiaoming"),
            Some(KnownPeer {
                safety_code: safety_code(anew.fingerprint()),
                freshness: None
            })
        );
    }

    #[tokio::test]
    async fn the_connection_opened_under_the_certificate_before_is_not_kept_once_the_instance_is_trusted_anew(
    ) {
        let alice = testing::started("service-retrust-same-address", "alice").await;
        let channel = &alice.harness.channel;
        let state = running(channel);
        let pins = &state.pins;

        // The same address, answering first with one certificate and then with another, both made for xiaoming, and keeping a connection for whoever holds it.
        let (before, after) = (who("xiaoming"), who("xiaoming"));
        let there = Scripted::keeping(&before, NOTHING).await;
        ask(channel, "xiaoming", &there.url(), PROFILE)
            .await
            .expect("answered");
        // One client is kept for the instance, the same one every time and never another instance's, and the connection it opened carries the next request too.
        let client = state.client_for("xiaoming").expect("a client");
        assert!(state
            .client_for("xiaoming")
            .is_ok_and(|again| Arc::ptr_eq(&client, &again)));
        assert!(state
            .client_for("carol")
            .is_ok_and(|other| !Arc::ptr_eq(&client, &other)));
        assert_eq!(
            ask(channel, "xiaoming", &there.url(), PROFILE)
                .await
                .expect("answered again")
                .status,
            200
        );
        there.settled_at(2).await;
        assert_eq!(
            there.handshakes(),
            1,
            "the second request came on a handshake of its own"
        );
        assert_eq!(there.asked().len(), 2);
        let said = there.received();

        there.show(after.clone());
        // The address on record and the one the caller gives are the same one: asked once. Nothing is said on it but the handshake, and nothing of a safety code goes on the wire in any case.
        assert_eq!(
            channel.retrust("xiaoming", &there.url()).await,
            Ok(RetrustOutcome::Replaced {
                at_known_address: true
            })
        );
        there.settled_at(3).await;
        assert_eq!(there.handshakes(), 2);
        assert_eq!(there.received(), said);
        assert!(there
            .asked()
            .iter()
            .all(|request| !request.to_ascii_lowercase().contains("safety")));

        // The next request is not carried on the connection that was verified against the certificate before: it comes on a handshake of its own, with the record as it stands now.
        assert_eq!(
            ask(channel, "xiaoming", &there.url(), PROFILE)
                .await
                .expect("answered under the new certificate")
                .status,
            200
        );
        there.settled_at(4).await;
        assert_eq!(there.handshakes(), 3);
        assert!(state
            .client_for("xiaoming")
            .is_ok_and(|afresh| !Arc::ptr_eq(&client, &afresh)));
        assert_eq!(
            pins.fingerprint_of("xiaoming").as_deref(),
            Some(after.fingerprint())
        );

        // The certificate before is somebody else now, wherever it answers.
        let former = Scripted::answering(&before, NOTHING).await;
        assert_eq!(
            ask(channel, "xiaoming", &former.url(), PROFILE).await,
            Err(another_certificate("xiaoming"))
        );
        assert_eq!(former.received(), 0);
    }

    #[tokio::test]
    async fn an_address_the_caller_and_the_announcement_name_alike_is_asked_once_and_does_not_count_as_known(
    ) {
        let alice = testing::started("service-retrust-twice-named", "alice").await;
        let channel = &alice.harness.channel;

        // Known at an address that another instance answers at now.
        let taken_over = Scripted::answering(&who("xiaoming"), NOTHING).await;
        ask(channel, "xiaoming", &taken_over.url(), PROFILE)
            .await
            .expect("answered");
        taken_over.settled_at(1).await;
        taken_over.show(who("mallory"));

        // Announcing another certificate for the name, from an address the caller gives too. Asked once, for all that it is named twice, and found there. But it is the caller's word and the announcement's, and neither is an address the record had, so the outcome does not say the instance was found where it is known.
        let anew = who("xiaoming");
        let den = Scripted::answering(&anew, NOTHING).await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &den.url(),
            anew.certificate_pem(),
        );
        assert_eq!(
            channel.retrust("xiaoming", &den.url()).await,
            Ok(RetrustOutcome::Replaced {
                at_known_address: false
            })
        );
        taken_over.settled_at(2).await;
        den.settled_at(1).await;
        assert_eq!((taken_over.handshakes(), den.handshakes()), (2, 1));
    }

    #[tokio::test]
    async fn an_address_that_is_nowhere_an_instance_may_be_reached_is_passed_over() {
        let harness = testing::Harness::new("service-retrust-unreachable", "alice");
        // Known by a record that says nowhere it was met, as one written under Node may.
        let before = who("xiaoming");
        write_record(
            &harness.dir,
            json!({ "xiaoming": { "fingerprint": before.fingerprint(), "firstSeenAt": days_ago(30) } }),
        );
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        assert_eq!(pins.base_url_of("xiaoming").as_deref(), Some(""));

        // Announcing with another certificate, from somewhere it can be reached.
        let anew = who("xiaoming");
        let den = Scripted::answering(&anew, NOTHING).await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &den.url(),
            anew.certificate_pem(),
        );

        // What the caller gives is no address an instance may be reached at: nothing at all, and plain HTTP. Neither is so much as tried, so all that is left is where it says it is.
        let not_somewhere = ["", "http://127.0.0.1:1"];
        for raw in not_somewhere {
            assert!(address::assert_lan_url(raw).is_err(), "{raw}");
        }
        assert_eq!(
            channel.retrust("xiaoming", not_somewhere[0]).await,
            Ok(RetrustOutcome::Replaced {
                at_known_address: false
            })
        );
        // From then on the record says where it proved itself, which is where it announces: one address, asked once, and what is known by it.
        assert_eq!(
            channel.retrust("xiaoming", not_somewhere[1]).await,
            Ok(RetrustOutcome::Kept)
        );
        den.settled_at(2).await;
        assert_eq!(den.handshakes(), 2);
        assert_eq!(den.received(), 0);
        assert_eq!(
            pins.base_url_of("xiaoming").as_deref(),
            Some(at(&den.url()).origin().as_str())
        );
        assert_eq!(
            pins.fingerprint_of("xiaoming").as_deref(),
            Some(anew.fingerprint())
        );
    }

    #[tokio::test]
    async fn an_instance_found_nowhere_leaves_the_record_as_it_was() {
        let alice = testing::started("service-retrust-nowhere", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        let path = alice.harness.dir.join(PINS_FILE);

        // Met at an address that another instance answers at now.
        let xiaoming = who("xiaoming");
        let taken_over = Scripted::answering(&xiaoming, NOTHING).await;
        ask(channel, "xiaoming", &taken_over.url(), PROFILE)
            .await
            .expect("answered");
        taken_over.show(who("mallory"));
        // And announcing in xiaoming's name from an address that is somebody else's too, with a certificate that is.
        let mallory = who("mallory");
        let den = Scripted::answering(&mallory, NOTHING).await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &den.url(),
            mallory.certificate_pem(),
        );
        pins.flush();
        let before = std::fs::read(&path).expect("the record");
        let shown = channel.known("xiaoming");
        let nowhere = testing::url_of(testing::refused_address());

        assert_eq!(
            channel.retrust("xiaoming", &nowhere).await,
            Err(LanError::Untrusted {
                message: INSTANCE_NOT_FOUND.to_string()
            })
        );
        assert_eq!(
            INSTANCE_NOT_FOUND,
            "没有找到这台设备，没有改动：它原来的地址和现在通告的地址上，都没有能证明是它的应答。"
        );
        // Each address that could have been it was asked once, by a handshake and by nothing else.
        taken_over.settled_at(2).await;
        den.settled_at(1).await;
        assert_eq!((taken_over.handshakes(), den.handshakes()), (2, 1));
        assert_eq!(den.received(), 0);

        // The record is as it was, field for field.
        pins.flush();
        assert_eq!(
            std::fs::read(&path).expect("the record"),
            before,
            "a failed call changed the record"
        );
        assert_eq!(channel.known("xiaoming"), shown);

        // So the certificate xiaoming is known by goes on being accepted where he is, and another is refused.
        taken_over.show(xiaoming);
        assert_eq!(
            ask_anyway(channel, "xiaoming", &taken_over.url(), PROFILE)
                .await
                .expect("answered after all")
                .status,
            200
        );
        let other = Scripted::answering(&who("xiaoming"), NOTHING).await;
        assert_eq!(
            ask_anyway(channel, "xiaoming", &other.url(), PROFILE).await,
            Err(another_certificate("xiaoming"))
        );
        assert_eq!(other.received(), 0);
    }

    #[tokio::test]
    async fn an_instance_showing_a_certificate_that_is_no_good_ends_the_asking_where_it_is() {
        let harness = testing::Harness::new("service-retrust-run-out", "alice");
        // Known at an address where xiaoming's certificate has run out.
        let run_out = TlsIdentity::make("xiaoming", Utc::now() - chrono::TimeDelta::days(4000))
            .expect("an identity");
        let there = Scripted::answering(&run_out, NOTHING).await;
        write_record(
            &harness.dir,
            json!({ "xiaoming": {
                "fingerprint": who("xiaoming").fingerprint(),
                "firstSeenAt": days_ago(30),
                "baseUrl": there.url(),
            } }),
        );
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        let path = alice.harness.dir.join(PINS_FILE);

        // Announcing with a certificate that is as good as any, from somewhere else. Not to be asked.
        let anew = who("xiaoming");
        let den = Scripted::answering(&anew, NOTHING).await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &den.url(),
            anew.certificate_pem(),
        );
        pins.flush();
        let before = std::fs::read(&path).expect("the record");

        assert_eq!(
            channel.retrust("xiaoming", &den.url()).await,
            Err(LanError::Untrusted {
                message: CERTIFICATE_UNUSABLE.to_string()
            })
        );
        assert_eq!(
            CERTIFICATE_UNUSABLE,
            "这台设备的证书不在有效期内或无法核对，没有改动。"
        );
        // Asked once where it is known, by a handshake and by nothing more.
        there.settled_at(1).await;
        assert_eq!(there.handshakes(), 1);
        assert_eq!(there.received(), 0);
        // And nowhere else, though the other address was both announced and given by the caller.
        counted().await;
        assert_eq!(den.handshakes(), 0, "another address was asked");

        pins.flush();
        assert_eq!(
            std::fs::read(&path).expect("the record"),
            before,
            "a failed call changed the record"
        );
    }

    #[tokio::test]
    async fn an_instance_is_marked_new_while_it_is_new_and_known_once_the_person_says_they_know_it()
    {
        let harness = testing::Harness::new("service-marks", "alice");
        // Three as a record has them, whatever wrote it: met past the time an instance stays new, met within it and said to be known since, and met within it and not.
        let (old, known, new) = (who("old"), who("known"), who("new"));
        write_record(
            &harness.dir,
            json!({
                "old": { "fingerprint": old.fingerprint(), "firstSeenAt": past_new(), "baseUrl": HTTPS },
                "known": { "fingerprint": known.fingerprint(), "firstSeenAt": within_new(), "acknowledgedAt": within_new() },
                "new": { "fingerprint": new.fingerprint(), "firstSeenAt": within_new() },
            }),
        );
        // With nothing running there is no record to read.
        assert_eq!(harness.channel.known("new"), None);
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        let marked = |id: &str| channel.known(id).and_then(|known| known.freshness);
        assert_eq!(marked("old"), None);
        assert_eq!(marked("known"), None);
        assert_eq!(
            channel.known("new"),
            Some(KnownPeer {
                safety_code: safety_code(new.fingerprint()),
                freshness: Some(Freshness::NewDevice)
            })
        );
        // As it is handed over, for an instance that is not announcing itself: the same two things the announcing one carries.
        assert_eq!(
            serde_json::to_value(channel.known("new")).expect("JSON"),
            json!({ "safetyCode": safety_code(new.fingerprint()), "freshness": "newDevice" })
        );
        assert_eq!(
            serde_json::to_value(channel.known("old")).expect("JSON"),
            json!({ "safetyCode": safety_code(old.fingerprint()), "freshness": null })
        );
        // This instance is in its own record, and is not one to be shown.
        assert!(pins.is_pinned("alice"));
        assert_eq!(channel.known("alice"), None);
        assert_eq!(channel.known("nobody"), None);

        // Met now: marked from the moment it is recorded, and not before.
        let met = who("met");
        let there = Scripted::answering(&met, NOTHING).await;
        assert_eq!(marked("met"), None);
        ask(channel, "met", &there.url(), PROFILE)
            .await
            .expect("answered");
        assert_eq!(marked("met"), Some(Freshness::NewDevice));

        // A request going out carries no sender's safety code of its own: it is made without one, and the one coming in is put there by the receiver's end.
        let going_out = PeerRequest::get("met", there.url(), PROFILE);
        assert_eq!(going_out.sender_safety_code, None);
        assert!(serde_json::to_value(&going_out)
            .expect("JSON")
            .get("senderSafetyCode")
            .is_none());

        // What is shown of whoever is announcing.
        let mallory = who("mallory");
        // Made for `known`, and not the certificate it is known by.
        let another = who("known");
        let run_out = TlsIdentity::make("run-out", Utc::now() - chrono::TimeDelta::days(4000))
            .expect("an identity");
        let said: [(&str, &str, &str); 7] = [
            // Talked to, and met within the time an instance stays new.
            ("new", HTTPS, new.certificate_pem()),
            // Talked to, and met past it.
            ("old", HTTPS, old.certificate_pem()),
            // Announcing a certificate other than the one it is known by.
            ("known", HTTPS, another.certificate_pem()),
            // Never met, announcing as good a certificate as any.
            ("mallory", HTTPS, mallory.certificate_pem()),
            // Announcing a certificate that has run out.
            ("run-out", HTTPS, run_out.certificate_pem()),
            // Announcing somebody else's certificate.
            ("dave", HTTPS, new.certificate_pem()),
            // A version from before there were any.
            ("erin", HTTP, ""),
        ];
        for (id, base_url, certificate) in said {
            announce(&alice.harness.discovery, id, base_url, certificate);
        }
        let peers = channel.peers();
        let shown = |id: &str| {
            peers
                .iter()
                .find(|peer| peer.peer.instance_id == id)
                .unwrap_or_else(|| panic!("{id} is not shown"))
        };
        assert_eq!(shown("new").link, PeerLink::Secure);
        assert_eq!(shown("new").freshness, Some(Freshness::NewDevice));
        assert_eq!(
            shown("new").safety_code.as_deref(),
            Some(safety_code(new.fingerprint()).as_str())
        );
        // Of any other link no mark, whatever the record says: what is the matter with it is said beside its name already.
        for (id, link) in [
            ("known", PeerLink::Untrusted),
            ("run-out", PeerLink::Invalid),
            ("dave", PeerLink::Invalid),
            ("erin", PeerLink::Outdated),
        ] {
            assert_eq!(shown(id).link, link, "{id}");
            assert_eq!(shown(id).freshness, None, "{id}");
        }
        // Met past the time an instance stays new, and never met at all.
        assert_eq!(shown("old").freshness, None);
        assert_eq!(shown("mallory").link, PeerLink::Secure);
        assert_eq!(shown("mallory").freshness, None);
        // The safety code is of the announced certificate whenever that reads, holds and names its instance, whatever the link: for this one it is the certificate the person is being asked to trust.
        assert_eq!(
            shown("known").safety_code.as_deref(),
            Some(safety_code(another.fingerprint()).as_str())
        );
        assert_eq!(
            shown("mallory").safety_code.as_deref(),
            Some(safety_code(mallory.fingerprint()).as_str())
        );
        assert_eq!(
            shown("old").safety_code.as_deref(),
            Some(safety_code(old.fingerprint()).as_str())
        );
        // Of any other announced certificate, none.
        for id in ["run-out", "dave", "erin"] {
            assert_eq!(shown(id).safety_code, None, "{id}");
        }
        // Spelled for the window the way it spells them, and nothing spelled where there is nothing to say.
        let spelled = |id: &str| serde_json::to_value(shown(id)).expect("JSON");
        assert_eq!(spelled("new")["freshness"], "newDevice");
        assert_eq!(
            spelled("known")["safetyCode"],
            safety_code(another.fingerprint())
        );
        assert!(spelled("known").get("freshness").is_none());
        assert!(spelled("old").get("freshness").is_none());
        assert!(spelled("mallory").get("freshness").is_none());
        assert!(spelled("run-out").get("safetyCode").is_none());
        assert!(spelled("dave").get("safetyCode").is_none());
        assert!(spelled("erin").get("safetyCode").is_none());

        // Said to be known, and not marked from then on. For one never met it comes to nothing, and makes no record.
        assert_eq!(channel.acknowledge("new").await, Ok(()));
        assert_eq!(channel.acknowledge("met").await, Ok(()));
        assert_eq!(marked("new"), None);
        assert_eq!(marked("met"), None);
        assert_eq!(channel.acknowledge("nobody").await, Ok(()));
        assert!(!pins.is_pinned("nobody"));
    }

    #[tokio::test]
    async fn an_instance_trusted_anew_is_marked_changed_until_the_person_says_they_know_it() {
        let harness = testing::Harness::new("service-changed", "alice");
        // As the version that ran under Node left it after its "trust the new identity": it says when the instance was trusted, and nothing of the person knowing it since.
        let xiaoming = who("xiaoming");
        let trusted_at = days_ago(2);
        write_record(
            &harness.dir,
            json!({ "xiaoming": {
                "fingerprint": xiaoming.fingerprint(),
                "firstSeenAt": days_ago(30),
                "trustedAt": trusted_at,
            } }),
        );
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let marked = || channel.known("xiaoming").and_then(|known| known.freshness);
        assert_eq!(marked(), Some(Freshness::IdentityChanged));
        assert_eq!(
            channel.known("xiaoming"),
            Some(KnownPeer {
                safety_code: safety_code(xiaoming.fingerprint()),
                freshness: Some(Freshness::IdentityChanged)
            })
        );

        // Announcing with the certificate it is recorded by: talked to, and marked all the same. That it was trusted on the person's word does not mean the person has seen it since.
        announce(
            &alice.harness.discovery,
            "xiaoming",
            HTTPS,
            xiaoming.certificate_pem(),
        );
        assert_eq!(channel.peers()[0].link, PeerLink::Secure);
        assert_eq!(
            channel.peers()[0].freshness,
            Some(Freshness::IdentityChanged)
        );
        assert_eq!(
            serde_json::to_value(&channel.peers()[0]).expect("JSON")["freshness"],
            "identityChanged"
        );

        // The person's word is what clears it.
        assert_eq!(channel.acknowledge("xiaoming").await, Ok(()));
        assert_eq!(marked(), None);
        assert_eq!(channel.peers()[0].freshness, None);

        // And the word is kept: written with the rest of the record, and read again by the next start.
        running(channel).pins.flush();
        let pin = json_in(&harness.dir.join(PINS_FILE))["peers"]["xiaoming"].clone();
        assert_eq!(pin["trustedAt"], trusted_at);
        assert!(
            pin["acknowledgedAt"]
                .as_str()
                .is_some_and(|said| said.parse::<DateTime<Utc>>().is_ok()),
            "{pin}"
        );
        // Stopped and started again: the record is read anew, and the word with it.
        assert!(!channel.stop().await.listening);
        assert!(channel.start(harness.options()).await.listening);
        assert_eq!(marked(), None);
    }

    #[tokio::test]
    async fn an_announcement_cannot_cut_an_instance_off_from_where_it_was_last_known() {
        let alice = testing::Harness::new("service-announced", "alice");
        let bob = testing::started("service-known", "bob").await;
        let (handler, requests) = testing::counting_echo();
        bob.harness.channel.set_handler(handler);
        let alice = alice.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let discovery = &alice.harness.discovery;
        let heard = || requests.load(Ordering::SeqCst);
        // What is said when nowhere has an instance that was believed: what was
        // the matter where it is known, and then at each other place.
        let said_of = |failure: &LanError| match failure {
            LanError::Unreachable { message }
            | LanError::Untrusted { message }
            | LanError::InvalidAddress { message } => message.clone(),
            other => panic!("{other:?}"),
        };
        let of_the_impostor = "（通告的地址也不通：对方自称“mallory”";

        // Talked to where bob is while he is not announcing: that is what
        // records the certificate, and where it was proved.
        ask(channel, "bob", &bob.url(), PROFILE)
            .await
            .expect("answered");
        assert_eq!(heard(), 1);
        let bobs = bob.harness.channel.identity().certificate.clone();
        assert_eq!(
            running(channel).pins.base_url_of("bob").as_deref(),
            Some(bob.url().as_str())
        );

        // Now an announcement in bob's name, with his real certificate, saying
        // that he is somewhere else: there, whoever answers proves to be
        // somebody else.
        let impostor = Scripted::answering(&who("mallory"), NOTHING).await;
        announce(discovery, "bob", &impostor.url(), &bobs);
        assert_eq!(channel.peers()[0].link, PeerLink::Secure);

        // The request says nothing of where he may be had. The announcement is
        // looked at first, since what it announced holds against the record,
        // and where he is known is asked next: there he is. Not a byte of HTTP
        // went to the impostor.
        let answer = ask(channel, "bob", "", PROFILE)
            .await
            .expect("reached by where he is known");
        assert_eq!(answer.status, 200);
        assert_eq!(heard(), 2);
        counted().await;
        assert_eq!(impostor.received(), 0, "the impostor was sent HTTP");
        assert!(impostor.asked().is_empty());

        // When the announcement is bob's own, where the request says is not
        // tried at all.
        let unused = testing::tripwire().await;
        announce(discovery, "bob", &bob.url(), &bobs);
        let answer = ask(channel, "bob", &unused.url(), PROFILE)
            .await
            .expect("answered");
        assert_eq!(answer.status, 200);
        assert_eq!(heard(), 3);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(unused.count(), 0, "the other address was tried");

        // Bob is gone from where he was known, and the impostor's announcement
        // is back: nowhere has him. What is said is what was the matter in
        // each place, where he is known first.
        bob.harness.channel.stop().await;
        let bob_again = bob.harness.start_with(|_| {}).await;
        announce(discovery, "bob", &impostor.url(), &bobs);
        let nowhere = testing::url_of(testing::refused_address());
        let message = said_of(
            &ask(channel, "bob", &nowhere, PROFILE)
                .await
                .expect_err("nobody answered"),
        );
        assert!(message.starts_with("无法连接到对方："), "{message}");
        assert!(message.contains(of_the_impostor), "{message}");
        assert!(
            message.contains("；请求里的地址也不通：无法连接到对方："),
            "{message}"
        );

        // A request with no address of its own, or with one that may not be
        // used, says nothing of one: no such place was asked.
        for saved in [
            "",
            "http://127.0.0.1:1",
            "https://8.8.8.8:1",
            "https://example.com:1",
        ] {
            let message = said_of(
                &ask(channel, "bob", saved, PROFILE)
                    .await
                    .expect_err("nobody answered"),
            );
            assert!(
                message.starts_with("无法连接到对方："),
                "{saved:?}: {message}"
            );
            assert!(message.contains(of_the_impostor), "{saved:?}: {message}");
            assert!(!message.contains("请求里的地址"), "{saved:?}: {message}");
        }
        assert_eq!(heard(), 3, "bob was reached somewhere");
        assert_eq!(impostor.received(), 0, "the impostor was sent HTTP");

        // Where the request says he is now is the last place asked, and has him.
        let answer = ask(channel, "bob", &bob_again.url(), PROFILE)
            .await
            .expect("reached where the request says");
        assert_eq!(answer.status, 200);
        assert_eq!(heard(), 4);
    }

    #[tokio::test]
    async fn an_announced_address_that_only_takes_the_connection_is_given_up_on_before_the_request_leaves(
    ) {
        let alice = testing::started("service-announced-dumb", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();

        // Bob's own certificate, known at an address that answers.
        let bobs = who("bob");
        let real = Scripted::answering(&bobs, NOTHING).await;
        assert_eq!(
            pins.pin("bob", bobs.fingerprint(), &real.url()),
            Verdict::First
        );

        // Announcing himself, with that certificate, where the connection is
        // taken and the handshake never answered.
        let dumb = testing::silent_port().await;
        announce(
            &alice.harness.discovery,
            "bob",
            &dumb.url(),
            bobs.certificate_pem(),
        );
        assert_eq!(channel.peers()[0].link, PeerLink::Secure);

        // Not waited on for as long as the request has. A connection that was
        // never made is no sign that the request was carried anywhere, so
        // where the record has him is asked next, with time to spare.
        let quick = PeerRequest {
            timeout_ms: Some(2_000),
            ..PeerRequest::get("bob", "", PROFILE)
        };
        let began = Instant::now();
        let answer = channel.send(quick).await.expect("had where he is known");
        assert_eq!(answer.status, 200);
        assert!(
            began.elapsed() >= Duration::from_millis(1_200),
            "{:?}",
            began.elapsed()
        );
        real.settled_at(1).await;
        assert_eq!(real.asked().len(), 1, "asked once where he is known");
        assert_eq!(
            dumb.connections(),
            1,
            "the announced address was connected to once"
        );
        // And he is known nowhere else for it.
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some(real.url().as_str())
        );
    }

    #[tokio::test]
    async fn a_request_sent_to_the_announced_address_and_not_answered_in_time_is_not_sent_anywhere_else(
    ) {
        let alice = testing::started("service-announced-stuck", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();

        // Bob's own certificate, known at an address that answers, and
        // announcing himself at another where his service hears each request
        // and says nothing.
        let bobs = who("bob");
        let known = Scripted::answering(&bobs, NOTHING).await;
        assert_eq!(
            pins.pin("bob", bobs.fingerprint(), &known.url()),
            Verdict::First
        );
        let stuck = Scripted::deaf(&bobs).await;
        announce(
            &alice.harness.discovery,
            "bob",
            &stuck.url(),
            bobs.certificate_pem(),
        );

        // Heard where he announced himself, and not answered in time. It may
        // have been carried out there: the timeout is final, and the same
        // request is not sent again where he is known, though the request
        // names that address too.
        let quick = PeerRequest {
            timeout_ms: Some(800),
            ..PeerRequest::get("bob", known.url(), PROFILE)
        };
        assert_eq!(channel.send(quick).await, Err(LanError::Timeout));
        stuck.settled_at(1).await;
        assert_eq!(
            stuck.asked().len(),
            1,
            "heard once where he announced himself"
        );
        assert_eq!(known.handshakes(), 0, "asked again where he is known");
        assert!(known.asked().is_empty());
    }

    #[tokio::test]
    async fn an_impostor_where_the_instance_is_known_is_not_sent_to_and_neither_is_the_announced_address(
    ) {
        let alice = testing::started("service-announced-taken", "alice").await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        let untrusted = || LanError::Untrusted {
            message: UNTRUSTED_PEER.to_string(),
        };

        // Xiaoming was known at an address, which somebody else answers at
        // now.
        let xiaoming = who("xiaoming");
        let taken_over = Scripted::answering(&xiaoming, NOTHING).await;
        assert_eq!(
            pins.pin("xiaoming", xiaoming.fingerprint(), &taken_over.url()),
            Verdict::First
        );
        taken_over.show(who("mallory"));

        // An announcement in his name with a certificate made for the name,
        // at an address of the impostor's own: not believed, and no place to
        // look.
        let announced_at = testing::tripwire().await;
        announce(
            &alice.harness.discovery,
            "xiaoming",
            &announced_at.url(),
            who("xiaoming").certificate_pem(),
        );
        assert_eq!(channel.peers()[0].link, PeerLink::Untrusted);

        // Where he is known has somebody else, and nowhere else is said: the
        // certificate shown there is refused before a word of HTTP, the
        // announced address is not so much as connected to, and what is said
        // is what is the matter with the instance.
        assert_eq!(
            ask(channel, "xiaoming", "", PROFILE).await,
            Err(untrusted())
        );
        // And with one more place in the request, where nobody is.
        let nowhere = testing::url_of(testing::refused_address());
        assert_eq!(
            ask(channel, "xiaoming", &nowhere, PROFILE).await,
            Err(untrusted())
        );
        counted().await;
        assert_eq!(taken_over.received(), 0, "the impostor was sent HTTP");
        assert!(
            taken_over.asked().iter().all(|request| request.is_empty()),
            "the impostor was sent HTTP"
        );
        assert_eq!(
            announced_at.count(),
            0,
            "the announced address was connected to"
        );
    }

    #[tokio::test]
    async fn an_instance_the_record_holds_no_address_for_is_asked_as_it_was() {
        let harness = testing::Harness::new("service-announced-no-address", "alice");
        // A record from before addresses were kept: xiaoming is known by his
        // certificate and by nowhere.
        let xiaoming = who("xiaoming");
        write_record(
            &harness.dir,
            json!({ "xiaoming": { "fingerprint": xiaoming.fingerprint(), "firstSeenAt": AT } }),
        );
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let discovery = &alice.harness.discovery;
        assert_eq!(
            running(channel).pins.base_url_of("xiaoming").as_deref(),
            Some(""),
            "known by the certificate and by no address"
        );

        // Announcing in a way that is not believed, and nowhere else to look:
        // what is said is what was the matter with the announcement.
        let announced_at = testing::tripwire().await;
        announce(
            discovery,
            "xiaoming",
            &announced_at.url(),
            who("xiaoming").certificate_pem(),
        );
        assert_eq!(
            ask(channel, "xiaoming", "", PROFILE).await,
            Err(LanError::Untrusted {
                message: UNTRUSTED_PEER.to_string()
            })
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            announced_at.count(),
            0,
            "the announced address was connected to"
        );

        // Believed, and somebody else there: what is said is what was the
        // matter there, and of no place that was not asked. The record holds
        // no address to speak of, so it says nothing of one.
        let impostor = Scripted::answering(&who("mallory"), NOTHING).await;
        announce(
            discovery,
            "xiaoming",
            &impostor.url(),
            xiaoming.certificate_pem(),
        );
        assert_eq!(
            ask(channel, "xiaoming", "", PROFILE).await,
            Err(LanError::Untrusted {
                message: "对方自称“mallory”，而不是要连接的“xiaoming”，已拒绝连接。".to_string(),
            })
        );
        assert_eq!(impostor.received(), 0, "the impostor was sent HTTP");

        // Believed, and there he is: had there, and known by it from now on.
        let real = Scripted::answering(&xiaoming, NOTHING).await;
        announce(
            discovery,
            "xiaoming",
            &real.url(),
            xiaoming.certificate_pem(),
        );
        assert_eq!(
            ask(channel, "xiaoming", "", PROFILE)
                .await
                .expect("answered")
                .status,
            200
        );
        assert_eq!(
            running(channel).pins.base_url_of("xiaoming").as_deref(),
            Some(real.url().as_str())
        );
    }

    #[tokio::test]
    async fn a_peer_whose_announcement_is_not_believed_is_asked_only_where_it_is_known() {
        let alice = testing::Harness::new("service-refused", "alice");
        let bob = testing::started("service-there", "bob").await;
        let (handler, requests) = testing::counting_echo();
        bob.harness.channel.set_handler(handler);
        let alice = alice.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let discovery = &alice.harness.discovery;
        let heard = || requests.load(Ordering::SeqCst);

        // Known from a handshake, with the certificate bob's channel shows.
        ask(channel, "bob", &bob.url(), PROFILE)
            .await
            .expect("answered");
        assert_eq!(heard(), 1);
        let bobs = bob.harness.channel.identity().certificate.clone();
        let another = who("bob").certificate_pem().to_string();

        let outdated = || LanError::Unreachable {
            message: OUTDATED_PEER.to_string(),
        };
        let untrusted = || LanError::Untrusted {
            message: UNTRUSTED_PEER.to_string(),
        };
        let eve = who("eve").certificate_pem().to_string();
        // Where these announcements say the instance is: an address that
        // closes every connection made to it, and counts them.
        let announced_at = testing::tripwire().await;

        // Announcing in a way that is not believed: the address in the
        // announcement is no place to look, and is not so much as connected
        // to. The instance is asked where it is known, and answers with the
        // certificate it is known by. Nothing more is believed of the
        // announcement for that: what a person and the groups are shown says
        // the same as before, so what they need `Secure` for is still refused.
        let not_believed: [(&str, &str, PeerLink, &str); 5] = [
            // Another certificate for the name.
            (HTTPS, another.as_str(), PeerLink::Untrusted, UNTRUSTED_PEER),
            // No certificate, and an address that says there should be one.
            (HTTPS, "", PeerLink::Invalid, INVALID_PEER),
            // A certificate, and an address in the clear.
            (HTTP, bobs.as_str(), PeerLink::Invalid, INVALID_PEER),
            // A certificate that names somebody else.
            (HTTPS, eve.as_str(), PeerLink::Invalid, INVALID_PEER),
            // A certificate that does not read.
            (HTTPS, "not a certificate", PeerLink::Invalid, INVALID_PEER),
        ];
        for (base_url, certificate, link, words) in not_believed {
            announce(discovery, "bob", base_url, certificate);
            assert_eq!(channel.peers()[0].link, link, "{certificate:?}");
            let answer = ask(channel, "bob", &announced_at.url(), PROFILE)
                .await
                .expect("asked where it is known");
            assert_eq!(answer.status, 200);
            assert_eq!(channel.peers()[0].link, link, "{certificate:?}");
            assert_eq!(link_problem(link), Some(words), "{certificate:?}");
        }
        assert_eq!(heard(), 6, "asked once for each announcement, where known");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            announced_at.count(),
            0,
            "the announced address was connected to"
        );

        // A version from before there were certificates: nothing encrypted can
        // be sent to it anywhere, where it is known or anywhere else.
        for base_url in [HTTP, ""] {
            announce(discovery, "bob", base_url, "");
            assert_eq!(channel.peers()[0].link, PeerLink::Outdated);
            assert_eq!(
                ask(channel, "bob", &bob.url(), PROFILE).await,
                Err(outdated()),
                "{base_url:?}"
            );
        }
        assert_eq!(heard(), 6, "a peer that cannot be talked to was sent to");

        // Gone from where it was known, and announcing in a way that is not
        // believed: nowhere has it. What is said is what is the matter with
        // the instance, as before any place was asked and as the window says
        // of it beside its name.
        bob.harness.channel.stop().await;
        announce(discovery, "bob", &announced_at.url(), another.as_str());
        let nowhere = testing::url_of(testing::refused_address());
        for saved in [
            "",
            "http://127.0.0.1:1",
            "https://8.8.8.8:1",
            nowhere.as_str(),
        ] {
            assert_eq!(
                ask(channel, "bob", saved, PROFILE).await,
                Err(untrusted()),
                "{saved:?}"
            );
        }
        assert_eq!(heard(), 6, "a peer that cannot be talked to was sent to");
        assert_eq!(
            announced_at.count(),
            0,
            "the announced address was connected to"
        );

        // Not announcing, and nowhere that may be used: refused before anything is connected, and a plain address said apart.
        let tripwire = testing::tripwire().await;
        let plain = format!("http://127.0.0.1:{}", tripwire.address.port());
        let refused = |message: &str| LanError::InvalidAddress {
            message: message.to_string(),
        };
        for (saved, message) in [
            (plain.as_str(), address::PLAINTEXT_ADDRESS),
            ("https://8.8.8.8:1", address::NOT_PRIVATE_ADDRESS),
            ("https://[fe80::1]:1", address::LINK_LOCAL_ADDRESS),
            ("https://example.com:1", address::INVALID_ADDRESS),
            ("https://127.0.0.1@8.8.8.8:1", address::INVALID_ADDRESS),
            ("nowhere", address::INVALID_ADDRESS),
            ("", address::INVALID_ADDRESS),
        ] {
            assert_eq!(
                ask(channel, "carol", saved, PROFILE).await,
                Err(refused(message)),
                "{saved:?}"
            );
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(tripwire.count(), 0, "something was connected to");
    }

    #[tokio::test]
    async fn a_record_that_cannot_be_read_is_said_of_and_started_over() {
        let harness = testing::Harness::new("service-corrupt", "alice");
        std::fs::create_dir_all(&harness.dir).expect("the directory");
        let not_a_record = b"{ this is not a record";
        std::fs::write(harness.dir.join(PINS_FILE), not_a_record).expect("write");
        let channel = &harness.channel;

        let status = channel.start(harness.options()).await;

        // It listens all the same.
        assert!(status.listening, "{status:?}");
        assert_eq!(status.error, None);
        let warning = status.record_warning.clone().expect("it is said of");
        assert!(warning.contains("固定记录文件不是有效的 JSON"), "{warning}");
        assert!(warning.contains("peer-certificates.corrupt-"), "{warning}");
        assert!(
            warning.contains("记录从空表开始，之前认识的实例要重新确认。"),
            "{warning}"
        );
        // The old file is there under the name it was set aside as, word for word, and nothing was written over it.
        let set_aside: Vec<std::path::PathBuf> = std::fs::read_dir(&harness.dir)
            .expect("the directory")
            .map(|entry| entry.expect("an entry").path())
            .filter(|path| {
                path.file_name().is_some_and(|name| {
                    name.to_string_lossy()
                        .starts_with("peer-certificates.corrupt-")
                })
            })
            .collect();
        assert_eq!(
            set_aside.len(),
            1,
            "the file that could not be read is gone"
        );
        assert_eq!(
            std::fs::read(&set_aside[0]).expect("what was set aside"),
            not_a_record
        );
        // What is read now is a record with this instance alone in it, and it works: somebody new is recorded in it.
        let record = json_in(&harness.dir.join(PINS_FILE));
        assert_eq!(record["peers"].as_object().expect("the instances").len(), 1);
        assert!(record["peers"]["alice"]["fingerprint"].is_string());
        let somebody = Scripted::answering(&who("carol"), NOTHING).await;
        ask(channel, "carol", &somebody.url(), PROFILE)
            .await
            .expect("answered");
        running(channel).pins.flush();
        let record = json_in(&harness.dir.join(PINS_FILE));
        assert!(record["peers"]["carol"]["fingerprint"].is_string());

        // Said to the host under its own key, and nothing else is.
        let said = channel
            .dispatch(STATUS, json!({}))
            .await
            .expect("the channel's")
            .expect("the status");
        assert_eq!(said["recordWarning"], warning);
        assert_eq!(said["listening"], true);
        assert!(said.get("error").is_none(), "{said}");

        // A run started again over a record that reads has nothing said of it.
        channel.stop().await;
        let again = harness.start_with(|_| {}).await;
        assert_eq!(
            (
                again.harness.channel.status().record_warning,
                again.harness.channel.status().error
            ),
            (None, None)
        );
    }

    #[tokio::test]
    async fn an_identity_file_that_cannot_be_read_keeps_the_channel_from_starting_and_this_instance_as_it_is(
    ) {
        let harness = testing::Harness::new("service-identity-unreadable", "alice");
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let path = harness.dir.join(identity::IDENTITY_FILE);
        let file = std::fs::read(&path).expect("the file");
        let fingerprint = channel.identity().fingerprint.clone();
        assert!(!fingerprint.is_empty());
        channel.stop().await;

        // A directory where the file should be: it cannot be read. Nothing is made in its place, and the channel does not start: started with another identity, this instance would be a stranger to everybody who ever recorded it.
        std::fs::remove_file(&path).expect("take the file out of the way");
        std::fs::create_dir(&path).expect("a directory in its place");
        let status = channel.start(harness.options()).await;
        assert!(!status.listening, "{status:?}");
        let error = status.error.clone().expect("why it is not listening");
        assert!(
            error.contains(&path.display().to_string()),
            "the file is not named: {error}"
        );
        assert!(error.contains("读不出来"), "{error}");
        assert!(status.record_warning.is_none(), "{status:?}");
        assert!(path.is_dir(), "something was written over it");
        assert!(channel.running().is_none());
        // And this is still the instance it was, to whoever asks.
        assert_eq!(status.identity.fingerprint, fingerprint);

        // Told to the host under its own key as well.
        let said = channel
            .dispatch(STATUS, json!({}))
            .await
            .expect("the channel's")
            .expect("the status");
        assert_eq!(said["error"], error);
        assert_eq!(said["listening"], false);

        // Readable again: the channel starts, it is the instance everybody knows, and nothing is said of it.
        std::fs::remove_dir(&path).expect("take the directory away");
        std::fs::write(&path, &file).expect("put the file back");
        let status = channel.start(harness.options()).await;
        assert!(status.listening, "{status:?}");
        assert_eq!(
            (status.error.clone(), status.record_warning.clone()),
            (None, None)
        );
        assert_eq!(status.identity.fingerprint, fingerprint);
        assert_eq!(std::fs::read(&path).expect("the file"), file);
    }

    #[tokio::test]
    async fn an_identity_file_that_is_no_identity_is_set_aside_said_of_and_the_channel_listens_anyway(
    ) {
        let harness = testing::Harness::new("service-identity-corrupt", "alice");
        std::fs::create_dir_all(&harness.dir).expect("the directory");
        let not_an_identity = b"{ this is not an identity";
        std::fs::write(harness.dir.join(identity::IDENTITY_FILE), not_an_identity).expect("write");
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let path = harness.dir.join(identity::IDENTITY_FILE);

        // It listens all the same, as an instance with a new identity, and says so.
        let status = channel.status();
        assert!(status.listening, "{status:?}");
        assert_eq!(status.error, None);
        let warning = status.record_warning.clone().expect("it is said of");
        assert!(
            warning.contains(&format!("本机的身份文件 {}", identity::IDENTITY_FILE)),
            "{warning}"
        );
        assert!(warning.contains("不是有效的身份文件"), "{warning}");
        assert!(warning.contains("tls-identity.corrupt-"), "{warning}");
        assert!(warning.contains("并生成了新的身份"), "{warning}");
        assert!(warning.contains("信任新身份"), "{warning}");

        // The old file is there under the name it was set aside as, word for word, and nothing was written over it.
        let set_aside: Vec<std::path::PathBuf> = std::fs::read_dir(&harness.dir)
            .expect("the directory")
            .map(|entry| entry.expect("an entry").path())
            .filter(|path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with("tls-identity.corrupt-"))
            })
            .collect();
        assert_eq!(set_aside.len(), 1, "the file that was no identity is gone");
        assert_eq!(
            std::fs::read(&set_aside[0]).expect("what was set aside"),
            not_an_identity
        );

        // What is in its place is this instance's identity, and the channel works under it.
        let fingerprint = status.identity.fingerprint.clone();
        assert!(!fingerprint.is_empty());
        let kept = json_in(&path);
        assert_eq!(kept["fingerprint"], fingerprint);
        let bob = Scripted::answering(&who("bob"), NOTHING).await;
        assert_eq!(
            ask(channel, "bob", &bob.url(), PROFILE)
                .await
                .expect("answered")
                .status,
            200
        );

        // Said to the host under its own key, and nothing else is.
        let said = channel
            .dispatch(STATUS, json!({}))
            .await
            .expect("the channel's")
            .expect("the status");
        assert_eq!(said["recordWarning"], warning);
        assert_eq!(said["listening"], true);
        assert!(said.get("error").is_none(), "{said}");

        // A run started again over an identity file that reads has nothing to say of it, and is the same instance.
        channel.stop().await;
        let again = harness.start_with(|_| {}).await;
        let status = again.harness.channel.status();
        assert_eq!(
            (status.record_warning.clone(), status.error.clone()),
            (None, None)
        );
        assert_eq!(status.identity.fingerprint, fingerprint);
    }

    #[tokio::test]
    async fn what_is_the_matter_with_the_identity_file_and_with_the_record_is_said_of_both() {
        let harness = testing::Harness::new("service-both-files", "alice");
        std::fs::create_dir_all(&harness.dir).expect("the directory");
        std::fs::write(
            harness.dir.join(identity::IDENTITY_FILE),
            b"{ not an identity",
        )
        .expect("write");
        std::fs::write(harness.dir.join(PINS_FILE), b"{ not a record").expect("write");
        let channel = &harness.channel;

        let status = channel.start(harness.options()).await;

        assert!(status.listening, "{status:?}");
        let warning = status.record_warning.clone().expect("it is said of");
        // The identity first: it is what changed this instance for everybody else.
        let of_the_identity = warning
            .find("本机的身份文件")
            .expect("said of the identity file");
        let of_the_record = warning.find("固定记录文件").expect("said of the record");
        assert!(of_the_identity < of_the_record, "{warning}");

        // A run started again over files that read has nothing to say.
        channel.stop().await;
        let again = harness.start_with(|_| {}).await;
        assert_eq!(again.harness.channel.status().record_warning, None);
    }

    #[tokio::test]
    async fn a_full_record_is_said_of_and_whoever_cannot_be_recorded_is_not_trusted() {
        let harness = testing::Harness::new("service-full", "alice");
        // A record already full, and everybody in it known for longer than a device stays new: as a run before, or whoever filled it, leaves it. Carol is one of them, by a certificate that exists.
        let carol = who("carol");
        let fingerprint = |n: usize| format!("{n:064x}");
        let mut peers = serde_json::Map::new();
        peers.insert(
            "carol".to_string(),
            json!({ "fingerprint": carol.fingerprint(), "firstSeenAt": days_ago(3) }),
        );
        for n in 0..MAX_PINS - 2 {
            peers.insert(
                format!("peer-{n:04}"),
                json!({ "fingerprint": fingerprint(n), "firstSeenAt": days_ago(3) }),
            );
        }
        write_record(&harness.dir, Value::Object(peers));
        let alice = harness.start_with(|_| {}).await;
        let channel = &alice.harness.channel;
        let pins = running(channel).pins.clone();
        assert!(pins.is_full());
        assert_eq!(pins.len(), MAX_PINS);

        // Said of in the status, under the host's own key, and nowhere else is anything the matter.
        let status = channel.status();
        assert!(status.listening, "{status:?}");
        assert_eq!(status.error, None);
        let warning = status.record_warning.clone().expect("said of");
        assert!(
            warning.contains(&format!("固定记录已满 {MAX_PINS} 条")),
            "{warning}"
        );
        assert!(
            warning.contains("腾不出位置时，新出现的设备不会被信任"),
            "{warning}"
        );
        let said = channel
            .dispatch(STATUS, json!({}))
            .await
            .expect("the channel's")
            .expect("the status");
        assert_eq!(said["recordWarning"], warning);
        assert_eq!(said["listening"], true);
        assert!(said.get("error").is_none(), "{said}");

        // A device seen for the first time now, announcing itself as well made an announcement as there is.
        let bob = Scripted::answering(&who("bob"), NOTHING).await;
        let bobs = bob.identity().certificate_pem().to_string();
        announce(&alice.harness.discovery, "bob", &bob.url(), &bobs);
        let shown = || {
            channel
                .peers()
                .into_iter()
                .find(|peer| peer.peer.instance_id == "bob")
                .expect("bob is announced")
        };

        // It is not one that can be talked to, and it is not talked to: its certificate is refused in the handshake, and it is not asked anything. Coming in, it gets the refusal whoever cannot prove who they are gets.
        assert_eq!(shown().link, PeerLink::Invalid);
        assert_eq!(shown().freshness, None);
        assert_eq!(link_problem(shown().link), Some(INVALID_PEER));
        assert_eq!(
            channel
                .send(PeerRequest::get("bob", bob.url(), PROFILE))
                .await,
            Err(LanError::Untrusted {
                message: INVALID_PEER.to_string()
            })
        );
        assert_eq!(bob.received(), 0, "bob was sent HTTP");
        assert!(!pins.is_pinned("bob"));
        assert_eq!(pins.len(), MAX_PINS);

        // Whoever is recorded is talked to all the same, on that record.
        let hers = Scripted::answering(&carol, NOTHING).await;
        let answer = ask(channel, "carol", &hers.url(), PROFILE)
            .await
            .expect("carol is known");
        assert_eq!(answer.status, 200);
        assert_eq!(pins.len(), MAX_PINS);
    }

    #[tokio::test]
    async fn an_instance_whose_certificate_does_not_hold_is_told_why_nobody_will_talk_to_it() {
        let harness = testing::Harness::new("service-clock", "alice");
        // The identity was made when the clock said three days from now: by the true time it has not come into force yet.
        std::fs::create_dir_all(&harness.dir).expect("the directory");
        let made = identity::load_or_create(
            &harness.dir,
            "alice",
            Utc::now() + chrono::Duration::days(3),
        )
        .expect("an identity")
        .identity;

        let status = harness.channel.start(harness.options()).await;

        // It listens all the same, and it is the instance it was: a clock that is wrong is no reason to become a stranger.
        assert!(status.listening, "{status:?}");
        assert_eq!(status.error, None);
        assert_eq!(status.identity.fingerprint, made.fingerprint());
        // But no instance that goes by the clock will take its certificate, and whoever is shown the LAN is told why, and what to do about it.
        let why = harness.channel.channel_error().expect("it is said of");
        assert!(why.contains("本实例的证书在当前系统时间下无效"), "{why}");
        assert!(why.contains("请检查系统时间"), "{why}");
        assert_eq!(
            harness.channel.discovery().channel_error.as_deref(),
            Some(why.as_str())
        );
    }
}
