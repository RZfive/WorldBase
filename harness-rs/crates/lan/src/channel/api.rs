//! What the online-group service needs from the channel between instances.
//!
//! The trait here is the whole of the seam between the two. The channel is
//! implemented once for the LAN and once more wherever groups are tested
//! without a network, so nothing in the group service may name a socket, a
//! certificate or an address rule: only what is in this file.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use crate::{DiscoveredPeer, DiscoveryErrorKind, DISCOVERY_PORT, MULTICAST_ADDR};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The channel's rule for where an instance may be reached, for whoever keeps
/// an address that arrived from the network. An address that does not pass
/// here is one no request will ever be sent to, so it is refused before it is
/// kept anywhere. The words of a refusal are the ones the window shows.
pub use super::address::{
    assert_lan_url, is_lan_https_url, INVALID_ADDRESS, LINK_LOCAL_ADDRESS, NOT_PRIVATE_ADDRESS,
    PLAINTEXT_ADDRESS,
};

/// This instance on the network: the id it goes by, the certificate it shows
/// and where the channel that goes with it listens.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LanIdentity {
    pub instance_id: String,
    /// PEM. Public: it is announced with every discovery packet.
    pub certificate: String,
    /// Lower-case hex SHA-256 of the DER certificate.
    pub fingerprint: String,
    /// `https://<address>:<port>` on the LAN address of this machine that the
    /// others are most likely to reach. Empty when the machine has none.
    #[serde(default)]
    pub base_url: String,
}

/// How long an instance that has been recorded counts as new: a day. Long
/// enough for somebody to have seen it in the list, short enough that a device
/// is not pointed at for days.
///
/// When the record of peer certificates is full, the same span decides who
/// makes room for a device seen for the first time: only devices still new do,
/// and the one recorded earliest among them.
pub const NEW_INSTANCE_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);

/// Why an instance is one the person has not said they know.
///
/// Every instance is trusted when it is first met, and nobody is asked first:
/// a network where each device has to be approved before it can talk is not
/// what this is. This is how the person is told which ones to look at. It is
/// only ever a mark: nothing is refused an instance for being new.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Freshness {
    /// Recorded for the first time within [`NEW_INSTANCE_WINDOW`], and not
    /// acknowledged since.
    NewDevice,
    /// Recorded by [`PeerChannel::retrust`] after its certificate had
    /// changed, and not acknowledged since.
    IdentityChanged,
}

/// The bytes of the hash a safety code is read from: twelve hex digits.
const SAFETY_CODE_BYTES: usize = 6;

/// What a person compares with what the owner of an instance reads off their
/// own screen, to tell an instance from another one going by the same name.
///
/// Counted from the fingerprint of the instance's certificate, as its owner's
/// own instance counts it from theirs. Anybody can make an instance with a
/// name of their choosing. One with a chosen safety code takes months of
/// work per code, and the code of the instance being imitated is the only one
/// worth choosing.
pub fn safety_code(fingerprint: &str) -> String {
    let digest = Sha256::digest(fingerprint.as_bytes());
    let mut digits = String::with_capacity(SAFETY_CODE_BYTES * 2 + 2);
    for byte in &digest.as_slice()[..SAFETY_CODE_BYTES] {
        use std::fmt::Write as _;
        let _ = write!(digits, "{byte:02X}");
    }
    format!("{} {} {}", &digits[0..4], &digits[4..8], &digits[8..12])
}

/// Whether an instance on the LAN can be talked to, and if not what is the
/// matter. The names are what the window is shown, so they are spelled the
/// way the renderer spells them.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PeerLink {
    /// The certificate is valid, names the instance the announcement names
    /// and is the one this instance is known by.
    Secure,
    /// Neither a certificate nor an encrypted address: a version from before
    /// there were any.
    Outdated,
    /// A certificate that does not read, or that names another instance.
    Invalid,
    /// A certificate other than the one this instance was first seen with.
    /// [`PeerChannel::retrust`] is the way out of it.
    Untrusted,
}

/// A peer as it last announced itself, with what the channel makes of it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnnouncedPeer {
    #[serde(flatten)]
    pub peer: DiscoveredPeer,
    pub link: PeerLink,
    /// Set while the instance can be talked to ([`PeerLink::Secure`]) and the
    /// person has not said they know it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freshness: Option<Freshness>,
    /// Of the certificate the instance announces with, when that reads, is
    /// valid and names it: an instance whose link is [`PeerLink::Untrusted`]
    /// has one too, and it is the certificate the person is being asked to
    /// trust. `None` for any other certificate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_code: Option<String>,
}

/// An instance as this one's record has it, apart from what it announces.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KnownPeer {
    /// Of the certificate the instance is recorded by.
    pub safety_code: String,
    /// The same as [`AnnouncedPeer::freshness`], for an instance that is not
    /// announcing itself at the moment.
    pub freshness: Option<Freshness>,
}

/// How discovery itself is doing, apart from who it has found: the peers are
/// [`PeerChannel::peers`]. `channel_error` is set when the channel between
/// instances could not be opened, in which case other instances may find this
/// one and still not be able to talk to it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverySnapshot {
    pub running: bool,
    pub enabled: bool,
    pub multicast_address: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<DiscoveryErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_error: Option<String>,
}

impl DiscoverySnapshot {
    /// Discovery that is switched off and has nothing to report.
    pub fn idle() -> Self {
        Self {
            running: false,
            enabled: false,
            multicast_address: MULTICAST_ADDR.to_string(),
            port: DISCOVERY_PORT,
            error: None,
            error_kind: None,
            channel_error: None,
        }
    }
}

/// A request between two instances.
///
/// Going out it is made by the online-group service and names the instance
/// the request is for. Coming in it is made by the channel, and `peer_id` is
/// whoever the certificate on the connection proved itself to be.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerRequest {
    pub peer_id: String,
    /// Where the peer was when a group saved it. Only used when the peer is
    /// not announcing itself on the LAN at the moment, or when it is and it
    /// was not to be had where its record has it: an announcement is a few
    /// seconds old, a saved address can be weeks old. See
    /// [`PeerChannel::send`] for the order the addresses are asked in.
    #[serde(default)]
    pub base_url: String,
    pub method: String,
    pub path: String,
    /// A group's access token, which is the receiving instance's to check.
    /// Going out it is sent as `Authorization: Bearer`; coming in it is what
    /// that header carried, or `None` where there was none.
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub body: Option<Value>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// Coming in: the sender's safety code, of the certificate the request
    /// came in on. It is what the sender was when it sent, for a record that
    /// is kept of the request. `None` going out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_safety_code: Option<String>,
}

impl PeerRequest {
    pub fn get(
        peer_id: impl Into<String>,
        base_url: impl Into<String>,
        path: impl Into<String>,
    ) -> Self {
        Self {
            peer_id: peer_id.into(),
            base_url: base_url.into(),
            method: "GET".into(),
            path: path.into(),
            access_token: None,
            body: None,
            timeout_ms: None,
            sender_safety_code: None,
        }
    }

    pub fn post(
        peer_id: impl Into<String>,
        base_url: impl Into<String>,
        path: impl Into<String>,
        body: Value,
    ) -> Self {
        Self {
            method: "POST".into(),
            body: Some(body),
            ..Self::get(peer_id, base_url, path)
        }
    }
}

/// An answer from another instance. Any status: what a status means is the
/// caller's business, since a group has its own refusals to phrase. Bounded:
/// the channel gives up with a `LanError::Internal` that says so rather than
/// read more of an answer than a profile or a group could ever need.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PeerResponse {
    pub status: u16,
    pub body: Value,
}

impl PeerResponse {
    pub fn ok(body: Value) -> Self {
        Self { status: 200, body }
    }
}

/// Why a request did not get its answer.
///
/// The words in it are shown to the person, so they are theirs to read and
/// not a stack trace. `code` is for the host to tell one from another.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LanError {
    /// The certificate the other side showed is not the one its instance is
    /// known by, is not a certificate at all, or names somebody else.
    Untrusted {
        message: String,
    },
    /// The address is not one an instance may be reached on.
    InvalidAddress {
        message: String,
    },
    /// Nothing answered, or what answered was not an instance.
    Unreachable {
        message: String,
    },
    Timeout,
    /// The other instance answered, and said no.
    Refused {
        status: u16,
        message: String,
    },
    Internal {
        message: String,
    },
}

impl LanError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Untrusted { .. } => "ELANPEER",
            Self::InvalidAddress { .. } => "ELANADDRESS",
            Self::Unreachable { .. } => "ELANUNREACHABLE",
            Self::Timeout => "ELANTIMEOUT",
            Self::Refused { .. } => "ELANREFUSED",
            Self::Internal { .. } => "ELANINTERNAL",
        }
    }

    /// Whether the fault is in who the other side turned out to be, as
    /// opposed to its being away or unwilling.
    pub fn is_untrusted(&self) -> bool {
        matches!(self, Self::Untrusted { .. })
    }
}

impl std::fmt::Display for LanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Untrusted { message }
            | Self::InvalidAddress { message }
            | Self::Unreachable { message }
            | Self::Internal { message } => write!(f, "{message}"),
            Self::Timeout => write!(f, "连接对方超时。"),
            Self::Refused { status, message } => write!(f, "HTTP {status}: {message}"),
        }
    }
}

impl std::error::Error for LanError {}

/// What came of [`PeerChannel::retrust`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetrustOutcome {
    /// The instance answered, at one of the addresses asked, with the
    /// certificate already recorded. No other certificate was taken: the one
    /// it announced with is not its, whoever's it is. The address it answered
    /// at is written to its record, as after any handshake that proves an
    /// instance.
    Kept,
    /// The instance answered with another certificate, which is now the one
    /// it is recorded by. `at_known_address` is true only when that was the
    /// address its record already had, the one it last proved itself at. When
    /// it is false, the address was the caller's word or the instance's own
    /// announcement, and neither of those vouches for anything.
    Replaced { at_known_address: bool },
}

/// What the channel does with a request another instance sends in. It must
/// answer with a status, or give up with a `LanError`; it may take its time,
/// the instance on the other side is waiting.
pub type PeerHandler =
    Arc<dyn Fn(PeerRequest) -> BoxFuture<'static, Result<PeerResponse, LanError>> + Send + Sync>;

/// The channel between this instance and the others, as the online-group
/// service sees it.
///
/// Every request goes inside TLS with a certificate at both ends. Before
/// anything of a request leaves this instance, the certificate on the other
/// side has had to sign itself, name the instance the request is for and be
/// the one that instance is known by here. That is the channel's to see to;
/// a caller only ever learns that it did not work out, and why.
///
/// As it is for the LAN:
///
/// - [`identity`](Self::identity) is empty until the channel has been started
///   once.
/// - Only `GET` and `POST` are carried; another method is
///   [`LanError::Internal`].
/// - A request that ran out of [`timeout_ms`](PeerRequest::timeout_ms) is
///   [`LanError::Timeout`], and no second address is tried for it: a request
///   that took that long may well have been carried out. One whose connection
///   could not be made in time is [`LanError::Unreachable`] saying so; it
///   never left, and the next address is tried.
#[async_trait]
pub trait PeerChannel: Send + Sync {
    /// This instance, for putting in what it announces.
    fn identity(&self) -> &LanIdentity;

    /// How discovery is doing.
    fn discovery(&self) -> DiscoverySnapshot;

    /// The instances announcing themselves on the LAN right now, this one
    /// left out, newest announcement first. Whatever an older version still
    /// puts in its announcement under `groups` is left out: the groups shown
    /// for a peer have been read over the channel or not at all.
    fn peers(&self) -> Vec<AnnouncedPeer>;

    /// A Connect profile uses its own identity and a private, restricted roster.
    /// Ordinary LAN/private-relay channels keep their existing discovery rules.
    fn is_connect(&self) -> bool {
        false
    }

    fn allows_group(&self, _peer: &str, _group: &str) -> bool {
        !self.is_connect()
    }

    /// A transport notification only prompts authenticated snapshot reads.
    fn update_receiver(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        None
    }

    /// What the record says of `peer_id`, whether or not it is announcing
    /// itself: for showing who a request that is still waiting came from.
    /// `None` for an instance that was never recorded, and for this one.
    fn known(&self, peer_id: &str) -> Option<KnownPeer>;

    /// Sends a request and returns the answer, whatever its status.
    ///
    /// A peer that is not announcing itself is asked only where the request
    /// says it may be reached, if anywhere.
    ///
    /// One that is announcing itself is asked, in this order: where its
    /// announcement says it is, but only when what it announced is its
    /// recorded certificate, since otherwise the announcement is no word on
    /// where the instance is; where its record says it last proved itself;
    /// and where the request says it may be reached. No address is asked
    /// twice, and each one is checked against the record the same way. The
    /// next is tried only when the one before failed with nothing sent, by
    /// nobody answering there or by somebody else answering: so an announcement
    /// cannot make an instance unreachable, nothing is sent where an
    /// announcement that does not hold against the record says, and no request
    /// is sent twice. When nowhere had it, the error says what was the matter.
    ///
    /// A link that is not `Secure` stays that way whatever is answered where
    /// the instance is known, and a peer whose link is `Outdated` is not sent
    /// to at all: that fails before anything leaves.
    async fn send(&self, request: PeerRequest) -> Result<PeerResponse, LanError>;

    /// The person's word that `peer_id` is still who its id says, now that it
    /// shows a certificate other than the one recorded for it.
    ///
    /// The certificate is taken from the instance, not from its announcement:
    /// an announcement can be made by anybody. The instance is looked for
    /// where its record says it last proved itself, then at `known_url`, then
    /// where it announces, and the first address where it answers is the one
    /// gone by. `known_url` is the caller's word for where it may be reached,
    /// which another member of a group may have put there as well as the
    /// instance itself: it is asked because the instance may well have moved
    /// there, and it vouches for no more than the announcement does. An
    /// address counts only if what answers there completes a handshake as
    /// `peer_id`, with a certificate that reads, is valid and names `peer_id`;
    /// nothing but the handshake is sent to an address before that holds.
    ///
    /// What was recorded is never dropped. Either a certificate that proved
    /// itself replaces it, and the instance is [`Freshness::IdentityChanged`]
    /// until acknowledged, or the call fails with [`LanError::Untrusted`] and
    /// leaves the record as it was. [`RetrustOutcome::Replaced`] says with
    /// `at_known_address` whether it was replaced on the strength of the
    /// record's own address, which is true for the first of the three only.
    /// [`LanError::Internal`] when the channel is not running.
    async fn retrust(&self, peer_id: &str, known_url: &str) -> Result<RetrustOutcome, LanError>;

    /// The person's word that they know `peer_id` as it is recorded. It is
    /// not marked new from then on, until its certificate changes again.
    /// Nothing comes of it for an instance that is not recorded, or is this
    /// one. [`LanError::Internal`] when the channel is not running.
    async fn acknowledge(&self, peer_id: &str) -> Result<(), LanError>;

    /// From now on, a request another instance sends in is answered by
    /// `handler`. There is one handler: the online-group service.
    fn set_handler(&self, handler: PeerHandler);
}
