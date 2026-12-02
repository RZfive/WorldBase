//! LAN discovery and the encrypted channel for WorldBase instances.
//!
//! Discovery is intentionally self-contained: a small UDP multicast protocol
//! advertises the local WorldBase instance and collects other instances on the
//! same LAN. HTTP collaboration APIs stay in the host  -  this crate only owns
//! the network identity/probe layer so every harness client observes the same
//! peer snapshot.
//!
//! [`channel`] is how the instances talk once they have found each other:
//! requests between them over TLS, each side showing the certificate that says
//! which instance it is.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub mod bridge;
pub mod channel;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MULTICAST_ADDR: Ipv4Addr = Ipv4Addr::new(239, 255, 76, 87);
pub const DISCOVERY_PORT: u16 = 19528;
pub const ANNOUNCE_INTERVAL: Duration = Duration::from_secs(3);
pub const PEER_TTL: Duration = Duration::from_secs(12);
pub const MAX_PACKET_BYTES: usize = 16 * 1024;
/// The most peers kept at once. A LAN has fewer, and a table that anybody on
/// the network adds to by announcing is not left to grow without end. One
/// more than this makes room by the oldest entry going: the instance that has
/// gone longest without announcing.
pub const MAX_PEERS: usize = 256;
/// The most interfaces discovery joins and announces on. A laptop with a
/// handful is the point; a table that keeps growing is not.
const MAX_DISCOVERY_INTERFACES: usize = 8;

// How much of an announcement is kept, in characters. An announcement is
// shown in a window, and it is written by whoever sends it: anything longer
// than its place on the window is cut when it is read, not carried around and
// cut again each time it is shown.
/// Display name, role, and the names of groups.
const MAX_TEXT_CHARS: usize = 80;
/// An avatar is a few characters. Several emoji, each of them a few code points, still fit.
const MAX_AVATAR_CHARS: usize = 16;
/// A background is the name of a preset.
const MAX_BACKGROUND_CHARS: usize = 32;
const MAX_HOSTNAME_CHARS: usize = 128;
const MAX_APP_VERSION_CHARS: usize = 32;
/// The same as the channel lets an address be long.
const MAX_URL_CHARS: usize = 2048;
const MAX_TAGS: usize = 6;
const MAX_TAG_CHARS: usize = 16;
const MAX_CAPABILITIES: usize = 16;
const MAX_CAPABILITY_CHARS: usize = 64;
/// The same as the channel reads of a certificate. More than this is not a
/// certificate anybody could talk to.
const MAX_CERTIFICATE_CHARS: usize = 4096;
const MAX_GROUPS: usize = 16;
const MAX_GROUP_ID_CHARS: usize = 128;
const MAX_GROUP_ICON_CHARS: usize = 64;

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

/// The first `most` characters of `text`. Characters and not bytes: half of
/// one must not be left at the end.
fn head(text: String, most: usize) -> String {
    text.chars().take(most).collect()
}

/// Public identity advertised on the LAN. It must not contain secrets: the
/// packet is visible to every host on the local network.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryIdentity {
    pub instance_id: String,
    pub display_name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub avatar: String,
    #[serde(default)]
    pub background: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// Public half of the instance's TLS identity, as a PEM certificate. It is
    /// what the instance is checked against whenever another one connects to
    /// it; the key behind it is never announced.
    #[serde(default)]
    pub certificate: String,
    #[serde(default)]
    pub groups: Vec<DiscoveryGroupSummary>,
}

impl DiscoveryIdentity {
    fn normalized(mut self) -> Self {
        self.instance_id = self.instance_id.trim().to_string();
        if self.instance_id.is_empty() {
            self.instance_id = format!("worldbase-{}", uuid::Uuid::new_v4().simple());
        }
        self.display_name = self.display_name.trim().to_string();
        if self.display_name.is_empty() {
            self.display_name = self.hostname.trim().to_string();
        }
        if self.display_name.is_empty() {
            self.display_name = "WorldBase".to_string();
        }
        self.role = self.role.trim().to_string();
        self.avatar = self.avatar.trim().to_string();
        self.background = self.background.trim().to_string();
        self.tags = self
            .tags
            .into_iter()
            .map(|tag| tag.trim().to_string())
            .filter(|tag| !tag.is_empty())
            .take(6)
            .collect();
        self.base_url = self.base_url.trim().trim_end_matches('/').to_string();
        self.certificate = self.certificate.trim().to_string();
        self.groups.sort_by(|left, right| left.id.cmp(&right.id));
        self.groups.dedup_by(|left, right| left.id == right.id);
        self
    }

    /// The announcement with nothing longer in it than is kept. See the
    /// `MAX_*_CHARS` constants. A certificate past its limit is dropped
    /// whole, and the instance is then one that announced no certificate.
    fn clipped(&mut self) {
        self.display_name = head(std::mem::take(&mut self.display_name), MAX_TEXT_CHARS);
        self.role = head(std::mem::take(&mut self.role), MAX_TEXT_CHARS);
        self.avatar = head(std::mem::take(&mut self.avatar), MAX_AVATAR_CHARS);
        self.background = head(std::mem::take(&mut self.background), MAX_BACKGROUND_CHARS);
        self.hostname = head(std::mem::take(&mut self.hostname), MAX_HOSTNAME_CHARS);
        self.app_version = head(std::mem::take(&mut self.app_version), MAX_APP_VERSION_CHARS);
        self.base_url = head(std::mem::take(&mut self.base_url), MAX_URL_CHARS);
        self.tags = std::mem::take(&mut self.tags)
            .into_iter()
            .map(|tag| head(tag, MAX_TAG_CHARS))
            .take(MAX_TAGS)
            .collect();
        self.capabilities = std::mem::take(&mut self.capabilities)
            .into_iter()
            .map(|capability| head(capability, MAX_CAPABILITY_CHARS))
            .take(MAX_CAPABILITIES)
            .collect();
        if self.certificate.chars().count() > MAX_CERTIFICATE_CHARS {
            self.certificate = String::new();
        }
        self.groups = std::mem::take(&mut self.groups)
            .into_iter()
            .take(MAX_GROUPS)
            .map(|group| DiscoveryGroupSummary {
                id: head(group.id, MAX_GROUP_ID_CHARS),
                name: head(group.name, MAX_TEXT_CHARS),
                icon: group.icon.map(|icon| head(icon, MAX_GROUP_ICON_CHARS)),
                member_count: group.member_count,
                owner_name: head(group.owner_name, MAX_TEXT_CHARS),
                join_policy: head(group.join_policy, MAX_BACKGROUND_CHARS),
            })
            .collect();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryGroupSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub member_count: u32,
    #[serde(default)]
    pub owner_name: String,
    #[serde(default)]
    pub join_policy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPeer {
    pub instance_id: String,
    pub display_name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub avatar: String,
    #[serde(default)]
    pub background: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub certificate: String,
    #[serde(default)]
    pub groups: Vec<DiscoveryGroupSummary>,
    /// Source address of the UDP packet, useful for diagnostics when the
    /// advertised URL contains an unreachable interface.
    pub address: String,
    pub last_seen_at: String,
    pub online: bool,
    /// What the channel makes of the announcement: whether the peer can be
    /// talked to over the encrypted channel. The channel's verdict and nobody
    /// else's, so it is never read off a packet, and it is left out while the
    /// channel is not running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<channel::PeerLink>,
}

/// Why discovery is failing, in terms a host can explain. `DiscoveryStatus`
/// carries the raw text next to it for diagnostics.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DiscoveryErrorKind {
    /// An announcement could not be sent, so no other instance can see this
    /// one however long discovery runs. On macOS this is how a missing Local
    /// Network permission shows up.
    SendFailed,
    /// A datagram could not be read.
    ReceiveFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryStatus {
    pub running: bool,
    pub enabled: bool,
    pub local: Option<DiscoveryIdentity>,
    pub peers: Vec<DiscoveredPeer>,
    pub multicast_address: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Category of `error`, so a host can give advice for its platform instead
    /// of showing the OS text on its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<DiscoveryErrorKind>,
}

#[derive(Debug, Clone)]
struct DiscoveryFailure {
    kind: DiscoveryErrorKind,
    message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryPacket {
    version: u32,
    kind: String,
    sent_at_ms: u64,
    identity: DiscoveryIdentity,
}

impl DiscoveryPacket {
    fn new(kind: &str, identity: DiscoveryIdentity) -> Self {
        Self {
            version: PROTOCOL_VERSION,
            kind: kind.to_string(),
            sent_at_ms: now_ms(),
            identity,
        }
    }

    fn encode(&self) -> Result<Vec<u8>> {
        serde_json::to_vec(self).context("encode discovery packet")
    }

    fn decode(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > MAX_PACKET_BYTES {
            anyhow::bail!("discovery packet is too large");
        }
        let mut packet: Self = serde_json::from_slice(bytes).context("decode discovery packet")?;
        if packet.version != PROTOCOL_VERSION {
            anyhow::bail!("unsupported discovery protocol version {}", packet.version);
        }
        if packet.kind != "announce" && packet.kind != "probe" {
            anyhow::bail!("unsupported discovery packet kind");
        }
        packet.admit()?;
        Ok(packet)
    }

    /// Take the announcement as one from an instance, or say it is not one.
    ///
    /// An announcement names an instance by its id, and everything it is used
    /// for goes by that id: the certificate in it has to name the same one,
    /// and it is the key of the table of peers. An id that is not one (empty,
    /// too long, or with anything but letters, digits, `_` and `-` in it)
    /// makes the whole announcement one to drop. It is not given an id of this
    /// side's choosing, as the announcement of this instance is: that would
    /// put a new instance in the table for every packet.
    ///
    /// Everything else is cut to what is kept of it, here, as it is read.
    fn admit(&mut self) -> Result<()> {
        if !channel::identity::is_valid_instance_id(self.identity.instance_id.trim()) {
            anyhow::bail!("an announcement does not name an instance");
        }
        self.identity.clipped();
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct PeerEntry {
    peer: DiscoveredPeer,
    seen_at: Instant,
}

#[derive(Default)]
struct DiscoveryState {
    running: bool,
    enabled: bool,
    identity: Option<DiscoveryIdentity>,
    peers: HashMap<String, PeerEntry>,
    error: Option<DiscoveryFailure>,
}

/// Thread-safe discovery service owned by one harness process.
pub struct DiscoveryService {
    state: Mutex<DiscoveryState>,
    generation: AtomicU64,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Default for DiscoveryService {
    fn default() -> Self {
        Self::new()
    }
}

impl DiscoveryService {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DiscoveryState::default()),
            generation: AtomicU64::new(0),
            thread: Mutex::new(None),
        }
    }

    pub fn start(self: &Arc<Self>, identity: DiscoveryIdentity) -> Result<DiscoveryStatus> {
        let identity = identity.normalized();
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.stop_thread();
        {
            let mut state = self.state.lock().unwrap();
            state.running = false;
            state.error = None;
        }
        let socket = bind_discovery_socket()?;
        let interfaces = join_discovery_group(&socket)?;
        socket
            .set_read_timeout(Some(Duration::from_millis(400)))
            .context("configure discovery read timeout")?;
        {
            let mut state = self.state.lock().unwrap();
            state.running = true;
            state.enabled = true;
            state.identity = Some(identity.clone());
            state.peers.clear();
            state.error = None;
        }
        send_and_report(&self.state, &socket, "probe", &identity, &interfaces);
        send_and_report(&self.state, &socket, "announce", &identity, &interfaces);

        let service = self.clone();
        let thread = match std::thread::Builder::new()
            .name("worldbase-lan-discovery".into())
            .spawn(move || {
                let mut buffer = vec![std::mem::MaybeUninit::<u8>::uninit(); MAX_PACKET_BYTES];
                loop {
                    if service.generation.load(Ordering::SeqCst) != generation {
                        break;
                    }
                    let identity = {
                        let state = service.state.lock().unwrap();
                        if !state.running || !state.enabled {
                            None
                        } else {
                            state.identity.clone()
                        }
                    };
                    let Some(identity) = identity else {
                        break;
                    };

                    send_and_report(&service.state, &socket, "announce", &identity, &interfaces);
                    let deadline = Instant::now() + ANNOUNCE_INTERVAL;
                    while Instant::now() < deadline {
                        if service.generation.load(Ordering::SeqCst) != generation {
                            break;
                        }
                        match socket.recv_from(&mut buffer) {
                            Ok((size, address)) => {
                                let Some(address) = address.as_socket() else {
                                    continue;
                                };
                                // SAFETY: `recv_from` initialized exactly the first `size` bytes of the buffer.
                                let received = unsafe {
                                    std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), size)
                                };
                                let Ok(packet) = DiscoveryPacket::decode(received) else {
                                    continue;
                                };
                                let should_answer_probe = packet.kind == "probe";
                                {
                                    let mut state = service.state.lock().unwrap();
                                    record_packet(&mut state, packet, address, Instant::now());
                                }
                                clear_failure(&service.state, DiscoveryErrorKind::ReceiveFailed);
                                if should_answer_probe {
                                    send_and_report(
                                        &service.state,
                                        &socket,
                                        "announce",
                                        &identity,
                                        &interfaces,
                                    );
                                }
                            }
                            Err(error)
                                if matches!(
                                    error.kind(),
                                    std::io::ErrorKind::WouldBlock
                                        | std::io::ErrorKind::TimedOut
                                        | std::io::ErrorKind::Interrupted
                                ) => {}
                            Err(error) => {
                                record_failure(
                                    &service.state,
                                    DiscoveryErrorKind::ReceiveFailed,
                                    error.to_string(),
                                );
                                std::thread::sleep(Duration::from_millis(200));
                            }
                        }
                    }
                }
            }) {
            Ok(thread) => thread,
            Err(error) => {
                record_failure(
                    &self.state,
                    DiscoveryErrorKind::SendFailed,
                    format!("{error:#}"),
                );
                self.state.lock().unwrap().running = false;
                return Err(error).context("spawn LAN discovery thread");
            }
        };
        *self.thread.lock().unwrap() = Some(thread);
        Ok(self.status())
    }

    /// Replace the advertised identity without dropping known peers.
    pub fn update(&self, identity: DiscoveryIdentity) -> Result<DiscoveryStatus> {
        let identity = identity.normalized();
        {
            let mut state = self.state.lock().unwrap();
            state.identity = Some(identity);
            state.enabled = true;
        }
        Ok(self.status())
    }

    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        {
            let mut state = self.state.lock().unwrap();
            state.running = false;
            state.enabled = false;
            state.error = None;
        }
        self.stop_thread();
    }

    /// Return the current snapshot. The discovery loop already announces every
    /// few seconds, so a UI refresh does not need to block on network I/O.
    pub fn refresh(&self) -> DiscoveryStatus {
        self.status()
    }

    /// Put a peer in the table as though it had just announced itself, with
    /// nothing sent and nothing heard. For tests: it is the only way to have
    /// peers without the multicast socket. The peer grows stale like any
    /// other, twelve seconds later.
    #[doc(hidden)]
    pub fn inject_peer(&self, peer: DiscoveredPeer) {
        let mut state = self.state.lock().unwrap();
        state.peers.insert(
            peer.instance_id.clone(),
            PeerEntry {
                peer,
                seen_at: Instant::now(),
            },
        );
    }

    pub fn status(&self) -> DiscoveryStatus {
        let mut state = self.state.lock().unwrap();
        expire_peers(&mut state.peers);
        let mut peers = state
            .peers
            .values()
            .map(|entry| entry.peer.clone())
            .collect::<Vec<_>>();
        peers.sort_by(|left, right| {
            right
                .last_seen_at
                .cmp(&left.last_seen_at)
                .then_with(|| left.display_name.cmp(&right.display_name))
        });
        DiscoveryStatus {
            running: state.running,
            enabled: state.enabled,
            local: state.identity.clone(),
            peers,
            multicast_address: MULTICAST_ADDR.to_string(),
            port: DISCOVERY_PORT,
            error: state.error.as_ref().map(|failure| failure.message.clone()),
            error_kind: state.error.as_ref().map(|failure| failure.kind),
        }
    }

    fn stop_thread(&self) {
        if let Some(handle) = self.thread.lock().unwrap().take() {
            let _ = handle.join();
        }
    }
}

fn bind_discovery_socket() -> Result<Socket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
        .context("create LAN discovery socket")?;
    socket
        .set_reuse_address(true)
        .context("enable discovery address reuse")?;
    #[cfg(unix)]
    socket
        .set_reuse_port(true)
        .context("enable discovery port reuse")?;
    socket
        .set_nonblocking(false)
        .context("configure discovery socket mode")?;
    socket
        .set_multicast_loop_v4(true)
        .context("enable discovery multicast loopback")?;
    socket
        .bind(&SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, DISCOVERY_PORT).into())
        .context("bind LAN discovery port")?;
    Ok(socket)
}

/// Join the WorldBase group on every private IPv4 address this machine has.
///
/// Joining on the wildcard address lets Windows choose one adapter for the
/// whole machine, often a virtual one. The answer is the addresses whose join
/// worked, best first; sending goes out over each of them.
fn join_discovery_group(socket: &Socket) -> Result<Vec<Ipv4Addr>> {
    let mut candidates = channel::interfaces::lan_ipv4_addresses();
    candidates.truncate(MAX_DISCOVERY_INTERFACES);
    if candidates.is_empty() {
        // A machine with no private address can still receive and send on the
        // system's chosen interface, which is what this did before the
        // per-interface joins.
        candidates.push(Ipv4Addr::UNSPECIFIED);
    }
    let mut joined = Vec::new();
    let mut first_error = None;
    for interface in candidates {
        match socket.join_multicast_v4(&MULTICAST_ADDR, &interface) {
            Ok(()) => joined.push(interface),
            Err(error) => {
                tracing::debug!(
                    %interface,
                    %error,
                    "the WorldBase multicast group could not be joined on this interface"
                );
                first_error.get_or_insert((interface, error));
            }
        }
    }
    if joined.is_empty() {
        let (interface, error) = first_error.expect("at least one interface was tried");
        return Err(error)
            .with_context(|| format!("join the WorldBase multicast group on {interface}"));
    }
    Ok(joined)
}

fn send_packet(socket: &Socket, packet: &DiscoveryPacket, interfaces: &[Ipv4Addr]) -> Result<()> {
    let bytes = packet.encode()?;
    if bytes.len() > MAX_PACKET_BYTES {
        anyhow::bail!("discovery packet exceeds LAN budget");
    }
    let destination = SocketAddrV4::new(MULTICAST_ADDR, DISCOVERY_PORT);
    let mut sent = 0;
    let mut first_error = None;
    for interface in interfaces {
        if *interface != Ipv4Addr::UNSPECIFIED {
            if let Err(error) = socket.set_multicast_if_v4(interface) {
                tracing::debug!(%interface, %error, "a LAN discovery interface could not be selected");
                first_error.get_or_insert((*interface, error));
                continue;
            }
        }
        match socket.send_to(&bytes, &SockAddr::from(destination)) {
            Ok(_) => sent += 1,
            Err(error) => {
                tracing::debug!(%interface, %error, "a LAN discovery packet could not be sent");
                first_error.get_or_insert((*interface, error));
            }
        }
    }
    if sent == 0 {
        let Some((interface, error)) = first_error else {
            anyhow::bail!("no interface could send the LAN discovery packet");
        };
        return Err(error)
            .with_context(|| format!("send the LAN discovery packet from {interface}"));
    }
    Ok(())
}

/// Send one packet and keep the outcome in the shared state. A refused send is
/// the only way a host can learn that the OS is dropping its announcements,
/// so it must never be silent.
fn send_and_report(
    state: &Mutex<DiscoveryState>,
    socket: &Socket,
    kind: &str,
    identity: &DiscoveryIdentity,
    interfaces: &[Ipv4Addr],
) {
    match send_packet(
        socket,
        &DiscoveryPacket::new(kind, identity.clone()),
        interfaces,
    ) {
        Ok(()) => clear_failure(state, DiscoveryErrorKind::SendFailed),
        Err(error) => {
            record_failure(state, DiscoveryErrorKind::SendFailed, format!("{error:#}"));
        }
    }
}

/// Record a failure. The loop retries every few seconds, so an unchanged
/// failure is logged once instead of on every attempt.
fn record_failure(state: &Mutex<DiscoveryState>, kind: DiscoveryErrorKind, message: String) {
    let Ok(mut state) = state.lock() else {
        return;
    };
    // Spelled out rather than `is_none_or`: that is newer than the Rust this
    // crate is built on.
    let changed = match state.error.as_ref() {
        None => true,
        Some(failure) => failure.kind != kind || failure.message != message,
    };
    state.error = Some(DiscoveryFailure {
        kind,
        message: message.clone(),
    });
    if changed {
        tracing::warn!(?kind, %message, "LAN discovery is not working");
    }
}

/// Drop the failure once the side that failed succeeds again. A failure on the
/// other side (sending versus receiving) is independent and stays visible.
fn clear_failure(state: &Mutex<DiscoveryState>, kind: DiscoveryErrorKind) {
    let Ok(mut state) = state.lock() else {
        return;
    };
    if state
        .error
        .as_ref()
        .is_some_and(|failure| failure.kind == kind)
    {
        state.error = None;
        tracing::debug!("LAN discovery recovered");
    }
}

fn record_packet(
    state: &mut DiscoveryState,
    mut packet: DiscoveryPacket,
    address: SocketAddr,
    now: Instant,
) {
    let lan_source = match address.ip() {
        std::net::IpAddr::V4(ip) => {
            let octets = ip.octets();
            ip.is_loopback()
                || octets[0] == 10
                || (octets[0] == 172 && (16..=31).contains(&octets[1]))
                || (octets[0] == 192 && octets[1] == 168)
                || (octets[0] == 169 && octets[1] == 254)
        }
        std::net::IpAddr::V6(_) => false,
    };
    if !lan_source {
        return;
    }
    let Some(local) = state.identity.as_ref() else {
        return;
    };
    // Again, whatever way the packet came by: one that names no instance is not one from an instance.
    if packet.admit().is_err() {
        return;
    }
    let identity = packet.identity.normalized();
    if identity.instance_id == local.instance_id {
        return;
    }
    let last_seen_at =
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(packet.sent_at_ms as i64)
            .unwrap_or_else(chrono::Utc::now)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let peer = DiscoveredPeer {
        instance_id: identity.instance_id.clone(),
        display_name: identity.display_name.clone(),
        role: identity.role.clone(),
        avatar: identity.avatar.clone(),
        background: identity.background.clone(),
        tags: identity.tags.clone(),
        base_url: identity.base_url.clone(),
        app_version: identity.app_version.clone(),
        hostname: identity.hostname.clone(),
        capabilities: identity.capabilities.clone(),
        certificate: identity.certificate.clone(),
        groups: identity.groups.clone(),
        address: address.ip().to_string(),
        last_seen_at,
        online: true,
        link: None,
    };
    if !state.peers.contains_key(&identity.instance_id) && state.peers.len() >= MAX_PEERS {
        // The instance that has gone longest without announcing. One that has
        // stopped announcing is the oldest of all, so it goes before any other.
        if let Some(oldest) = state
            .peers
            .iter()
            .min_by_key(|(_, entry)| entry.seen_at)
            .map(|(id, _)| id.clone())
        {
            state.peers.remove(&oldest);
        }
    }
    state
        .peers
        .insert(identity.instance_id, PeerEntry { peer, seen_at: now });
}

fn expire_peers(peers: &mut HashMap<String, PeerEntry>) {
    let now = Instant::now();
    peers.retain(|_, entry| now.duration_since(entry.seen_at) <= PEER_TTL);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(name: &str) -> DiscoveryIdentity {
        DiscoveryIdentity {
            instance_id: format!("id-{name}"),
            display_name: name.into(),
            role: "研发".into(),
            avatar: "🧑‍💻".into(),
            background: "aurora".into(),
            tags: vec!["AI".into()],
            base_url: "http://192.168.1.10:19527".into(),
            app_version: "1.7.6".into(),
            hostname: "studio-mac".into(),
            capabilities: vec!["online-group/v1".into()],
            certificate: String::new(),
            groups: vec![],
        }
    }

    /// What is done to an announcement as it is read, before anything is shown
    /// of it. Only the functions that do it are called: nothing is sent, and
    /// the table is one made for the test.
    mod channel_rules {
        use super::*;
        use serde_json::{json, Value};
        use std::collections::BTreeSet;
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        /// Where every announcement in these tests says it came from: a
        /// private address, so that it is one the table takes.
        const FROM: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)), 40000);

        /// A service whose table holds what is left of these announcements,
        /// each heard a millisecond after the one before, in the order given,
        /// and all of them in the last moment. They are read the way the loop
        /// reads them, so one that does not read as a packet is never heard.
        fn hearing(announced: &[DiscoveryIdentity]) -> DiscoveryService {
            let service = DiscoveryService::new();
            {
                let mut state = service.state.lock().unwrap();
                state.identity = Some(identity("local"));
                let first = Instant::now() - Duration::from_millis(announced.len() as u64 + 100);
                for (n, announced) in announced.iter().enumerate() {
                    let heard = DiscoveryPacket::new("announce", announced.clone())
                        .encode()
                        .ok()
                        .and_then(|bytes| DiscoveryPacket::decode(&bytes).ok());
                    if let Some(heard) = heard {
                        record_packet(
                            &mut state,
                            heard,
                            FROM,
                            first + Duration::from_millis(n as u64),
                        );
                    }
                }
            }
            service
        }

        /// What is in the table for the one instance announced, and what the
        /// status shows of it.
        fn kept(said: DiscoveryIdentity) -> (DiscoveredPeer, Value) {
            let service = hearing(&[said]);
            let in_table = service
                .state
                .lock()
                .unwrap()
                .peers
                .get("id-remote")
                .expect("the announcement was heard")
                .peer
                .clone();
            let shown = serde_json::to_value(service.status()).expect("JSON")["peers"][0].clone();
            (in_table, shown)
        }

        fn chars(text: &str) -> usize {
            text.chars().count()
        }

        /// The longest piece of text anywhere in `value`.
        fn longest_text(value: &Value) -> usize {
            match value {
                Value::String(text) => chars(text),
                Value::Array(items) => items.iter().map(longest_text).max().unwrap_or(0),
                Value::Object(items) => items
                    .iter()
                    .map(|(name, value)| chars(name).max(longest_text(value)))
                    .max()
                    .unwrap_or(0),
                _ => 0,
            }
        }

        #[test]
        fn an_announcement_is_cut_to_what_is_kept_as_it_is_read() {
            // Three announcements, since everything said too long here does not fit in one packet.
            let text = |size: usize| "字".repeat(size);
            let mut words = identity("remote");
            // The id is trimmed, and so is the instance known: it is the key of the table.
            words.instance_id = " id-remote ".to_string();
            words.display_name = text(300);
            words.role = text(300);
            words.avatar = text(60);
            words.background = text(100);
            words.hostname = "h".repeat(300);
            words.app_version = text(60);
            words.base_url = format!("https://{}.lan:19529", "a".repeat(3000));
            words.tags = (0..7).map(|n| format!("{n}-{}", text(60))).collect();
            words.capabilities = (0..17).map(|n| format!("{n}/{}", text(100))).collect();

            let mut with_groups = identity("remote");
            with_groups.groups = (0..MAX_GROUPS + 8)
                .map(|n| DiscoveryGroupSummary {
                    id: format!("{n:02}-{}", "g".repeat(150)),
                    name: "n".repeat(100),
                    icon: Some("i".repeat(70)),
                    member_count: n as u32,
                    owner_name: "o".repeat(100),
                    join_policy: "p".repeat(50),
                })
                .collect();

            let mut with_certificate = identity("remote");
            with_certificate.certificate = "c".repeat(MAX_CERTIFICATE_CHARS + 2000);
            let mut small_certificate = identity("remote");
            small_certificate.certificate = format!(" {} ", "c".repeat(MAX_CERTIFICATE_CHARS - 2));

            // In the table, and by characters: half of one is not left at the end.
            let (in_table, shown) = kept(words);
            assert_eq!(in_table.instance_id, "id-remote");
            assert_eq!(chars(&in_table.display_name), MAX_TEXT_CHARS);
            assert_eq!(in_table.display_name, text(MAX_TEXT_CHARS));
            assert_eq!(chars(&in_table.role), MAX_TEXT_CHARS);
            assert_eq!(in_table.role, text(MAX_TEXT_CHARS));
            assert_eq!(chars(&in_table.avatar), MAX_AVATAR_CHARS);
            assert_eq!(chars(&in_table.background), MAX_BACKGROUND_CHARS);
            assert_eq!(chars(&in_table.hostname), MAX_HOSTNAME_CHARS);
            assert_eq!(chars(&in_table.app_version), MAX_APP_VERSION_CHARS);
            assert_eq!(in_table.base_url.len(), MAX_URL_CHARS);
            assert!(in_table.base_url.starts_with("https://aaaa"));
            assert_eq!(in_table.tags.len(), MAX_TAGS);
            assert!(in_table.tags.iter().all(|tag| chars(tag) == MAX_TAG_CHARS));
            assert_eq!(in_table.capabilities.len(), MAX_CAPABILITIES);
            assert!(in_table
                .capabilities
                .iter()
                .all(|capability| chars(capability) == MAX_CAPABILITY_CHARS));
            // And so it is shown: the address, the longest of it, is the longest piece of text in the whole status.
            assert_eq!(shown["instanceId"], "id-remote");
            assert_eq!(
                chars(shown["displayName"].as_str().expect("text")),
                MAX_TEXT_CHARS
            );
            assert_eq!(
                chars(shown["avatar"].as_str().expect("text")),
                MAX_AVATAR_CHARS
            );
            assert_eq!(
                chars(shown["background"].as_str().expect("text")),
                MAX_BACKGROUND_CHARS
            );
            assert_eq!(
                chars(shown["baseUrl"].as_str().expect("text")),
                MAX_URL_CHARS
            );
            assert_eq!(shown["tags"].as_array().expect("a list").len(), MAX_TAGS);
            assert_eq!(
                shown["capabilities"].as_array().expect("a list").len(),
                MAX_CAPABILITIES
            );
            assert_eq!(longest_text(&shown), MAX_URL_CHARS);
            // A link is the channel's to put on, and no channel is running.
            assert!(shown.get("link").is_none(), "{shown}");

            let (in_table, shown) = kept(with_groups);
            assert_eq!(in_table.groups.len(), MAX_GROUPS);
            for group in &in_table.groups {
                assert_eq!(chars(&group.id), MAX_GROUP_ID_CHARS);
                assert_eq!(chars(&group.name), MAX_TEXT_CHARS);
                assert_eq!(
                    chars(group.icon.as_deref().expect("an icon")),
                    MAX_GROUP_ICON_CHARS
                );
                assert_eq!(chars(&group.owner_name), MAX_TEXT_CHARS);
                assert_eq!(chars(&group.join_policy), MAX_BACKGROUND_CHARS);
            }
            // What was not too long is not touched.
            assert_eq!(in_table.groups[0].member_count, 0);
            assert_eq!(
                in_table.groups[MAX_GROUPS - 1].member_count,
                (MAX_GROUPS - 1) as u32
            );
            let groups = shown["groups"].as_array().expect("a list");
            assert_eq!(groups.len(), MAX_GROUPS);
            assert!(groups.iter().all(|group| group["icon"].is_string()));
            assert_eq!(longest_text(&shown), MAX_GROUP_ID_CHARS);

            // A certificate past its limit is dropped whole, and the instance is then one that announced none. Up to the limit it is kept as it is.
            let (in_table, shown) = kept(with_certificate);
            assert!(in_table.certificate.is_empty());
            assert_eq!(shown["certificate"], "");
            let (in_table, _) = kept(small_certificate);
            assert_eq!(in_table.certificate, "c".repeat(MAX_CERTIFICATE_CHARS - 2));
        }

        #[test]
        fn a_field_that_is_not_what_it_should_be_drops_the_announcement_quietly() {
            let bytes = DiscoveryPacket::new("announce", identity("remote"))
                .encode()
                .unwrap();
            let whole: Value = serde_json::from_slice(&bytes).unwrap();
            // A certificate is a piece of text, and nothing else reads as one: whatever else is under its name, the whole announcement is one to drop.
            let not_text = [
                json!(42),
                json!({ "pem": "-----BEGIN CERTIFICATE-----" }),
                json!(["-----BEGIN CERTIFICATE-----"]),
                json!(null),
                json!(true),
            ];
            for certificate in &not_text {
                let mut said = whole.clone();
                said["identity"]["certificate"] = certificate.clone();
                let said = serde_json::to_vec(&said).unwrap();
                assert!(DiscoveryPacket::decode(&said).is_err(), "{certificate}");
            }
            // The same for the rest of an announcement.
            for (field, said_instead) in [
                ("tags", json!("a")),
                ("groups", json!(3)),
                ("appVersion", json!({})),
                ("avatar", json!([1])),
                ("instanceId", json!(7)),
            ] {
                let mut said = whole.clone();
                said["identity"][field] = said_instead;
                assert!(
                    DiscoveryPacket::decode(&serde_json::to_vec(&said).unwrap()).is_err(),
                    "{field}"
                );
            }
            // Bytes that are not a packet at all.
            let oversized = vec![b'x'; MAX_PACKET_BYTES + 1];
            for bytes in [
                &b""[..],
                b"{",
                b"\0\0\0",
                br#"{"version":1,"kind":"announce","sentAtMs":0,"identity":"x"}"#,
                oversized.as_slice(),
            ] {
                assert!(DiscoveryPacket::decode(bytes).is_err());
            }
        }

        #[test]
        fn an_announcement_that_names_no_instance_is_dropped_and_the_table_does_not_grow() {
            let limit = "x".repeat(64);
            let ids = [
                ("", false),
                ("   ", false),
                ("has space", false),
                ("slash/id", false),
                ("dot.id", false),
                ("群组", false),
                ("a:b", false),
                // Up to 64 characters of letters, digits, `_` and `-`, with nothing else around them but space.
                (&limit, true),
                ("Az09_-", true),
                (" x ", true),
            ];
            for (id, is_one) in ids {
                let mut said = identity("remote");
                said.instance_id = id.to_string();
                // Read the way the loop reads it.
                let bytes = DiscoveryPacket::new("announce", said.clone())
                    .encode()
                    .unwrap();
                assert_eq!(DiscoveryPacket::decode(&bytes).is_ok(), is_one, "{id:?}");
                // And so the table grows for it, or does not.
                let service = hearing(&[said]);
                assert_eq!(service.status().peers.len(), usize::from(is_one), "{id:?}");
            }
            // One character past the limit is past it.
            let mut said = identity("remote");
            said.instance_id = "x".repeat(65);
            let service = hearing(&[said]);
            assert!(service.status().peers.is_empty());
            assert!(service.state.lock().unwrap().peers.is_empty());

            // One that was never read as a packet, put before the table directly: it is looked at again there, whatever way it came by.
            let mut never_read = DiscoveryPacket::new("announce", identity("remote"));
            never_read.identity.instance_id = "not an id".to_string();
            let service = DiscoveryService::new();
            let mut state = service.state.lock().unwrap();
            state.identity = Some(identity("local"));
            record_packet(&mut state, never_read, FROM, Instant::now());
            assert!(state.peers.is_empty());
        }

        #[test]
        fn no_more_instances_are_kept_than_said_and_the_one_heard_longest_ago_goes() {
            let announced: Vec<DiscoveryIdentity> =
                (0..300).map(|n| identity(&format!("{n:03}"))).collect();
            let service = hearing(&announced);
            let kept: BTreeSet<String> = service
                .state
                .lock()
                .unwrap()
                .peers
                .keys()
                .cloned()
                .collect();
            let newest: BTreeSet<String> = (44..300).map(|n| format!("id-{n:03}")).collect();
            assert_eq!(kept, newest);
            // What is shown is the table, and no more.
            assert_eq!(service.status().peers.len(), MAX_PEERS);

            // Which one goes is by when it was last heard, and not by when it came.
            let service = DiscoveryService::new();
            let mut state = service.state.lock().unwrap();
            state.identity = Some(identity("local"));
            let base = Instant::now() - Duration::from_secs(600);
            let say = |state: &mut DiscoveryState, name: &str, seconds: u64| {
                let packet = DiscoveryPacket::decode(
                    &DiscoveryPacket::new("announce", identity(name))
                        .encode()
                        .unwrap(),
                )
                .unwrap();
                record_packet(state, packet, FROM, base + Duration::from_secs(seconds));
            };
            for n in 0..MAX_PEERS {
                say(&mut state, &format!("{n:03}"), n as u64);
            }
            // Heard again, the first two are not the oldest any more.
            say(&mut state, "000", 300);
            say(&mut state, "001", 301);
            // Another instance announces: room is made by the one heard longest ago.
            say(&mut state, "new", 302);
            assert_eq!(state.peers.len(), MAX_PEERS);
            for id in ["id-000", "id-001", "id-003", "id-new"] {
                assert!(state.peers.contains_key(id), "{id} was let go of");
            }
            assert!(
                !state.peers.contains_key("id-002"),
                "the one heard longest ago is still there"
            );
            // An instance announcing again takes nothing from anybody.
            say(&mut state, "004", 303);
            assert_eq!(state.peers.len(), MAX_PEERS);
            assert!(state.peers.contains_key("id-003"));
        }
    }

    #[test]
    fn packet_round_trip_requires_supported_version() {
        let packet = DiscoveryPacket::new("announce", identity("A"));
        let bytes = packet.encode().unwrap();
        let decoded = DiscoveryPacket::decode(&bytes).unwrap();
        assert_eq!(decoded.identity.display_name, "A");

        let mut value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        value["version"] = serde_json::json!(99);
        let bad = serde_json::to_vec(&value).unwrap();
        assert!(DiscoveryPacket::decode(&bad).is_err());
    }

    #[test]
    fn a_packet_carries_the_certificate_and_tolerates_one_without() {
        let certificate = "-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----";
        let mut announced = identity("remote");
        announced.certificate = format!(" {certificate} \n");
        let bytes = DiscoveryPacket::new("announce", announced)
            .encode()
            .unwrap();
        // As sent: tidying up is done when a packet is heard, not when it is read.
        let decoded = DiscoveryPacket::decode(&bytes).unwrap();
        assert_eq!(decoded.identity.certificate, format!(" {certificate} \n"));

        // A version from before certificates were announced sends none.
        let mut value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        value["identity"]
            .as_object_mut()
            .unwrap()
            .remove("certificate");
        let older = DiscoveryPacket::decode(&serde_json::to_vec(&value).unwrap()).unwrap();
        assert!(older.identity.certificate.is_empty());

        let service = DiscoveryService::new();
        let mut state = service.state.lock().unwrap();
        state.identity = Some(identity("local"));
        record_packet(
            &mut state,
            decoded,
            "192.168.1.20:19528".parse().unwrap(),
            Instant::now(),
        );
        let peer = state.peers.get("id-remote").unwrap();
        assert_eq!(peer.peer.certificate, certificate);
    }

    #[test]
    fn peer_snapshot_ignores_self_and_expires_stale_entries() {
        let service = DiscoveryService::new();
        let mut state = service.state.lock().unwrap();
        state.identity = Some(identity("local"));

        record_packet(
            &mut state,
            DiscoveryPacket::new("announce", identity("remote")),
            "192.168.1.20:19528".parse().unwrap(),
            Instant::now(),
        );
        record_packet(
            &mut state,
            DiscoveryPacket::new("announce", identity("local")),
            "192.168.1.10:19528".parse().unwrap(),
            Instant::now(),
        );
        assert_eq!(state.peers.len(), 1);

        state.peers.get_mut("id-remote").unwrap().seen_at =
            Instant::now() - PEER_TTL - Duration::from_secs(1);
        expire_peers(&mut state.peers);
        assert!(state.peers.is_empty());
    }

    #[test]
    fn identity_normalization_is_stable() {
        let mut value = identity("  ");
        value.instance_id = "  ".into();
        value.base_url = " http://192.168.1.10:19527/ ".into();
        let normalized = value.normalized();
        assert!(!normalized.instance_id.is_empty());
        assert_eq!(normalized.display_name, "studio-mac");
        assert_eq!(normalized.base_url, "http://192.168.1.10:19527");
    }

    #[test]
    fn a_failure_clears_only_when_its_own_side_recovers() {
        let service = DiscoveryService::new();
        record_failure(
            &service.state,
            DiscoveryErrorKind::SendFailed,
            "refused".into(),
        );
        // Hearing from the LAN says nothing about whether our announcements leave.
        clear_failure(&service.state, DiscoveryErrorKind::ReceiveFailed);
        assert_eq!(service.status().error.as_deref(), Some("refused"));
        assert_eq!(
            service.status().error_kind,
            Some(DiscoveryErrorKind::SendFailed)
        );

        record_failure(
            &service.state,
            DiscoveryErrorKind::ReceiveFailed,
            "closed".into(),
        );
        assert_eq!(
            service.status().error_kind,
            Some(DiscoveryErrorKind::ReceiveFailed)
        );
        clear_failure(&service.state, DiscoveryErrorKind::ReceiveFailed);
        let status = service.status();
        assert!(status.error.is_none() && status.error_kind.is_none());
        let json = serde_json::to_value(&status).unwrap();
        assert!(json.get("error").is_none() && json.get("errorKind").is_none());
    }

    #[test]
    fn a_refused_send_reaches_the_status_until_a_send_succeeds() {
        let service = Arc::new(DiscoveryService::new());
        let mut oversized = identity("local");
        oversized.display_name = "x".repeat(MAX_PACKET_BYTES);
        let status = service.start(oversized).expect("start discovery");
        assert!(status.running);
        assert_eq!(
            status.error.as_deref(),
            Some("discovery packet exceeds LAN budget")
        );
        assert_eq!(status.error_kind, Some(DiscoveryErrorKind::SendFailed));
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["errorKind"], "send-failed");

        // The loop keeps retrying; once an announcement goes out the failure is gone.
        service.update(identity("local")).unwrap();
        let deadline = Instant::now() + 3 * ANNOUNCE_INTERVAL;
        loop {
            let status = service.status();
            if status.error.is_none() && status.error_kind.is_none() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "send failure was not cleared: {status:?}"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        service.stop();
    }

    #[test]
    fn two_services_discover_each_other_over_multicast() {
        let first = Arc::new(DiscoveryService::new());
        let second = Arc::new(DiscoveryService::new());
        let mut first_identity = identity("first");
        first_identity.base_url = "http://127.0.0.1:19527".into();
        let mut second_identity = identity("second");
        second_identity.base_url = "http://127.0.0.1:19528".into();

        first.start(first_identity).expect("start first discovery");
        second
            .start(second_identity)
            .expect("start second discovery");
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let first_peers = first.status().peers;
            let second_peers = second.status().peers;
            if first_peers
                .iter()
                .any(|peer| peer.instance_id == "id-second")
                && second_peers
                    .iter()
                    .any(|peer| peer.instance_id == "id-first")
            {
                break;
            }
            if Instant::now() >= deadline {
                first.stop();
                second.stop();
                panic!(
                    "multicast discovery did not converge: first={first_peers:?} second={second_peers:?}"
                );
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        // A discovery that reaches the LAN reports no failure.
        let status = first.status();
        assert!(
            status.error.is_none() && status.error_kind.is_none(),
            "{status:?}"
        );
        first.stop();
        second.stop();
    }
}
