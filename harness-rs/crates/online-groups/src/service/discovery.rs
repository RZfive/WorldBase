//! Who is on the network, and which groups they show.
//!
//! An announcement says who is there and where to reach them. It no longer
//! says which groups they have, because it is broadcast in plain sight; those
//! are asked for over the channel instead and kept for a few seconds, so that
//! the list on screen does not wait on every peer each time it is read.
//!
//! What a peer puts in its announcement is its own doing, so it is cut down
//! to the same lengths this instance keeps its own to before the host sees
//! it. Otherwise one long announcement would make every `state` larger by
//! as much, for as long as the peer stays on the network.

use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures::future::join_all;
use serde_json::{json, Map, Value};
use tokio::sync::watch;
use worldbase_lan::channel::{api, AnnouncedPeer, DiscoverySnapshot, PeerLink, PeerRequest};
use worldbase_lan::DiscoveryErrorKind;

use super::{spawn, Shared};
use crate::error::{GroupError, GroupResult};
use crate::messages as msg;
use crate::normalize::{normalize_avatar, normalize_background, normalize_tags};
use crate::text::{cut, date_parse_ms, sanitize_id, trim};
use crate::types::{
    Identity, Member, PublicSummary, PEER_PROFILE_RETRY, PEER_PROFILE_TTL, SHORT_REMOTE_TIMEOUT_MS,
};

/// How many peers' lists are read at the same time from the background. A
/// sweep over two hundred peers takes a while at four at a time, and costs
/// four connections at once at most.
pub(crate) const PROFILE_READS_AT_ONCE: usize = 4;

/// Lists kept at most. Beyond that the peer that has been off the network
/// longest is forgotten first.
const PROFILE_CACHE_MAX: usize = 256;

/// A list is kept for this long after the peer last announced itself.
pub(crate) const PROFILE_STALE_AFTER: Duration = Duration::from_secs(10 * 60);

/// How long a refresh waits for the lists it asked for. The rest arrive in
/// the background and are there on the next read.
pub(crate) const REFRESH_GRACE: Duration = Duration::from_secs(2);

/// The lengths an announcement is cut down to before it is shown. The first
/// five are what `saveIdentity` keeps of this instance's own card; the rest
/// are this crate's, for fields that have no counterpart.
mod announced {
    pub(crate) const DISPLAY_NAME: usize = 80;
    pub(crate) const ROLE: usize = 80;
    pub(crate) const BASE_URL: usize = 500;
    pub(crate) const APP_VERSION: usize = 32;
    pub(crate) const HOSTNAME: usize = 120;
    pub(crate) const CAPABILITY: usize = 64;
    pub(crate) const CAPABILITIES: usize = 16;
    pub(crate) const ADDRESS: usize = 64;
    pub(crate) const LAST_SEEN: usize = 40;
    /// Why a list could not be read: the other instance's own words, cut.
    pub(crate) const PROFILE_ERROR: usize = 500;
    /// The length of an instance id, as the store keeps it.
    pub(crate) const INSTANCE_ID: usize = 160;
    /// A safety code as announced. One as the channel counts it is fourteen
    /// characters, so this only bounds what a peer makes up.
    pub(crate) const SAFETY_CODE: usize = crate::types::SAFETY_CODE_MAX;
}

/// What a peer answered when asked which of its groups it shows the network.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PeerProfile {
    pub groups: Vec<PublicSummary>,
    /// Why the list could not be read, when it could not.
    pub error: Option<String>,
    /// When it was read, or last tried to.
    pub at: tokio::time::Instant,
    /// When the peer last announced itself. A peer that stops announcing is
    /// forgotten, list and all.
    pub seen: tokio::time::Instant,
}

/// A list that is being read. Whoever asks for the same list meanwhile waits
/// for this reading instead of starting another.
pub(crate) struct ProfileReading {
    /// What was read, once anything was: `None` only while it is under way.
    read: watch::Sender<Option<PeerProfile>>,
}

/// A peer as announced: who a request for its list names, and where it is.
#[derive(Debug, Clone)]
pub(crate) struct PeerKey {
    /// Its instance id, as it announced it.
    pub id: String,
    /// Where it said it could be reached.
    pub base_url: String,
}

/// A peer as the state shows it.
#[derive(Debug, Clone)]
pub(crate) struct PresentedPeer {
    pub id: String,
    pub display_name: String,
    pub base_url: String,
    pub link: PeerLink,
    /// The whole entry, as it goes into `discovery.peers`.
    pub value: Value,
}

impl PeerProfile {
    /// No list and no reason: what a reading that was stopped leaves.
    fn nothing() -> Self {
        let now = tokio::time::Instant::now();
        Self {
            groups: Vec::new(),
            error: None,
            at: now,
            seen: now,
        }
    }
}

impl Shared {
    /// The peers announcing themselves right now, this instance left out.
    /// Reading them starts a fresh look at the list of any whose copy has
    /// gone stale; the answer does not wait for it.
    pub(crate) fn present_peers(self: &Arc<Self>) -> Vec<PresentedPeer> {
        let Some((presented, reading)) = self.look_at_peers() else {
            return Vec::new();
        };
        if !reading.is_empty() {
            let shared = Arc::clone(self);
            spawn(shared.read_stale_lists(reading));
        }
        presented
    }

    /// Looks at the network once: what is shown of each peer announcing
    /// itself, and whose list has to be read for that. Nothing is sent: the
    /// caller sees to the readings, or leaves them to the background.
    fn look_at_peers(self: &Arc<Self>) -> Option<(Vec<PresentedPeer>, Vec<PeerKey>)> {
        let channel = self.channel()?;
        let announced = channel.peers();
        let now = tokio::time::Instant::now();
        let self_id = self.instance_id.clone();
        let mut presented: Vec<PresentedPeer> = Vec::with_capacity(announced.len());
        let mut reading: Vec<PeerKey> = Vec::new();
        self.with_state(|state| {
            forget_stale(state, now);
            for peer in announced {
                let id = cut(trim(&peer.peer.instance_id), announced::INSTANCE_ID).to_string();
                if id.is_empty() || id == self_id {
                    continue;
                }
                // Nothing is sent to a peer that is not secure, so nothing it
                // said before it stopped being one is worth showing.
                let cached = if peer.link == PeerLink::Secure {
                    if let Some(profile) = state.peer_profiles.get_mut(&id) {
                        profile.seen = now;
                    }
                    state.peer_profiles.get(&id).cloned()
                } else {
                    state.peer_profiles.remove(&id);
                    None
                };
                if let Some(profile) = &cached {
                    if still_good(profile, now) {
                        presented.push(present(&peer, Some(profile)));
                        continue;
                    }
                }
                // One that is being read right now is left to that reading.
                if !channel.is_connect()
                    && peer.link == PeerLink::Secure
                    && !state.profile_loads.contains_key(&id)
                {
                    reading.push(PeerKey {
                        id,
                        base_url: peer.peer.base_url.clone(),
                    });
                }
                presented.push(present(&peer, cached.as_ref()));
            }
        });
        Some((presented, reading))
    }

    /// Reads the lists that have gone stale, four at a time and the whole
    /// sweep in one task: a state read twice in one moment asks each peer
    /// once. Inside, a slot of the limiter is taken per peer, so no more than
    /// four are waited on at once however many peers there are, and whichever
    /// task started them.
    ///
    /// The entry that says a list is being read is put there by the reading
    /// itself and nowhere else. Whoever finds it waits for that reading to
    /// tell them, so a placeholder nobody reads from would have every caller
    /// wait for what never comes.
    async fn read_stale_lists(self: Arc<Self>, keys: Vec<PeerKey>) {
        for at_once in keys.chunks(PROFILE_READS_AT_ONCE) {
            join_all(at_once.iter().map(|key| {
                let shared = Arc::clone(&self);
                async move {
                    // Read in the meantime by somebody who was waiting for it.
                    let read_already = shared.with_state(|state| {
                        state
                            .peer_profiles
                            .get(&key.id)
                            .is_some_and(|profile| still_good(profile, tokio::time::Instant::now()))
                    });
                    if !read_already {
                        shared.load_peer_profile(key.clone(), true).await;
                    }
                }
            }))
            .await;
        }
    }

    /// Asks a peer which of its groups it shows the network, unless somebody
    /// already is. Returns what could be read, and why not otherwise, so that
    /// one peer being down costs nothing more than its own line in the list.
    ///
    /// `limited` says whether the read waits its turn among the background
    /// reads. One that a person is waiting for, as before joining a group,
    /// does not.
    pub(crate) async fn load_peer_profile(
        self: &Arc<Self>,
        key: PeerKey,
        limited: bool,
    ) -> PeerProfile {
        // Either this call is the one that reads the list, or another one is
        // reading it and this waits for that.
        let turn = self.with_state(|state| match state.profile_loads.entry(key.id.clone()) {
            Entry::Occupied(under_way) => Turn::Waiting(under_way.get().read.subscribe()),
            Entry::Vacant(free) => {
                let (read, _) = watch::channel(None);
                let reading = Arc::new(ProfileReading { read: read.clone() });
                free.insert(Arc::clone(&reading));
                Turn::Reading(Reading {
                    shared: Arc::clone(self),
                    id: key.id.clone(),
                    reading,
                    told: false,
                })
            }
        });
        match turn {
            // A reading is never left unfinished (see `Reading`), so there is
            // always something by the time this is answered.
            Turn::Waiting(mut told) => told
                .wait_for(|read| read.is_some())
                .await
                .ok()
                .map(|read| (*read).clone())
                .unwrap_or(None)
                .unwrap_or_else(PeerProfile::nothing),
            Turn::Reading(mut reading) => {
                let profile = self.read_peer_profile(key, limited).await;
                reading.tell(profile.clone());
                profile
            }
        }
    }

    async fn read_peer_profile(self: &Arc<Self>, key: PeerKey, limited: bool) -> PeerProfile {
        let _turn = if limited {
            Some(self.profile_slots.clone().acquire_owned().await)
        } else {
            None
        };
        let request = PeerRequest {
            timeout_ms: Some(SHORT_REMOTE_TIMEOUT_MS),
            ..PeerRequest::get(key.id.clone(), key.base_url, "/api/online-groups/profile")
        };
        let at = tokio::time::Instant::now();
        let (groups, error) = match self.send(request).await {
            Ok(body) => (
                PublicSummary::read_list(body.get("groups").unwrap_or(&Value::Null)),
                None,
            ),
            Err(error) => (Vec::new(), Some(error)),
        };
        let profile = PeerProfile {
            groups,
            error,
            at,
            seen: at,
        };
        // Only when what the list shows would be different, not on every read.
        let changed = self.with_state(|state| {
            let previous = state.peer_profiles.insert(key.id.clone(), profile.clone());
            // Spelled out rather than `is_none_or`: that is newer than the
            // Rust this crate is built on.
            match previous {
                None => true,
                Some(previous) => {
                    previous.error != profile.error || previous.groups != profile.groups
                }
            }
        });
        if changed {
            self.emit("discovery", None);
        }
        profile
    }

    /// Discovery as the rest of the app sees it: how it is doing, this
    /// instance as it announces itself with the groups it shows, and the
    /// peers with whatever has been read of their lists.
    pub(crate) fn discovery_state(self: &Arc<Self>) -> Value {
        let peers = self
            .present_peers()
            .into_iter()
            .map(|peer| peer.value)
            .collect::<Vec<_>>();
        let identity = self.identity();
        let Some(channel) = self.channel() else {
            let idle = DiscoverySnapshot::idle();
            return json!({
                "running": false,
                "enabled": identity.discovery_enabled,
                "local": self.local_as_announced(&identity),
                "peers": peers,
                "multicastAddress": idle.multicast_address,
                "port": idle.port,
                "error": msg::HARNESS_UNAVAILABLE,
            });
        };
        let snapshot = channel.discovery();
        let mut local = self.local_as_announced(&identity);
        // Of the certificate this instance is known by, for the person to
        // read off this screen where whoever is at the other one asks for it.
        // A channel that has not been started has none to show.
        if let Some(fields) = local.as_object_mut() {
            let fingerprint = channel.identity().fingerprint.as_str();
            if !fingerprint.is_empty() {
                fields.insert(
                    "safetyCode".to_string(),
                    Value::String(api::safety_code(fingerprint)),
                );
            }
        }
        let mut fields = Map::new();
        fields.insert("running".to_string(), Value::Bool(snapshot.running));
        fields.insert("enabled".to_string(), Value::Bool(snapshot.enabled));
        fields.insert("local".to_string(), local);
        fields.insert("peers".to_string(), Value::Array(peers));
        fields.insert(
            "multicastAddress".to_string(),
            Value::String(snapshot.multicast_address),
        );
        fields.insert("port".to_string(), json!(snapshot.port));
        // A channel that could not be opened is a reason discovery is not
        // doing any good, so it is said with the rest.
        let channel_failed = snapshot.channel_error.is_some();
        let error = match (snapshot.error, snapshot.channel_error) {
            (Some(error), Some(channel)) => Some(format!("{error}\n{channel}")),
            (Some(error), None) | (None, Some(error)) => Some(error),
            (None, None) => None,
        };
        // With nothing said of the kind, a channel that could not be opened
        // is a kind of its own.
        let error_kind = snapshot
            .error_kind
            .map(|kind| match kind {
                DiscoveryErrorKind::SendFailed => "send-failed",
                DiscoveryErrorKind::ReceiveFailed => "receive-failed",
            })
            .or_else(|| channel_failed.then_some("channel-failed"));
        if let Some(error) = error {
            fields.insert("error".to_string(), Value::String(error));
        }
        if let Some(kind) = error_kind {
            fields.insert("errorKind".to_string(), Value::String(kind.to_string()));
        }
        Value::Object(fields)
    }

    /// This instance as it announces itself, with the groups it shows the
    /// network. The announcement itself carries none.
    fn local_as_announced(&self, identity: &Identity) -> Value {
        let mut local = serde_json::to_value(self.discovery_identity()).unwrap_or(Value::Null);
        if let Some(fields) = local.as_object_mut() {
            let groups = self
                .with_state(|state| {
                    serde_json::to_value(super::public_group_summaries(identity, &state.store))
                })
                .unwrap_or(Value::Null);
            fields.insert("groups".to_string(), groups);
        }
        local
    }

    /// Forgets every list that was read and reads them again, so that the
    /// state shows the network as it is now and not as it was seconds ago.
    /// The groups are read again now as well, and read sooner for a while
    /// after: the window asked for things as they are. Not waited for, since
    /// a member that is away would hold the answer for as long as it takes
    /// to give up on it; the host is told when the reading changes anything.
    pub(crate) async fn refresh_discovery(self: &Arc<Self>) -> GroupResult<Value> {
        self.read_sooner();
        let groups = Arc::clone(self);
        spawn(groups.read_every_group());
        self.with_state(|state| state.peer_profiles.clear());
        let Some((_, reading)) = self.look_at_peers() else {
            return self.get_state().await;
        };
        // The sweep is what is waited for, and not the readings registered so
        // far: those are registered by the readings themselves, which have not
        // begun the moment the sweep is started.
        if let Some(sweep) = spawn(Arc::clone(self).read_stale_lists(reading)) {
            let _ = tokio::time::timeout(REFRESH_GRACE, sweep).await;
        }
        self.get_state().await
    }

    /// The person's word that an instance whose certificate has changed is
    /// still the one its id says it is. The channel takes a certificate from
    /// the instance itself, at an address this instance knew for it before,
    /// and either it is one that stands and is recorded from now on, or the
    /// record is left as it was.
    ///
    /// The state that comes back says which, as `trustOutcome`: `"kept"` when
    /// the instance answered with the certificate already recorded and nothing
    /// changed, `"replaced"` when another certificate stood at an address
    /// known for it, and `"replaced-elsewhere"` when one stood only at the
    /// address the instance announces. The link in the state says whether the
    /// instance can be talked to afterwards, and is to be read before the
    /// outcome is believed: what was recorded came from the instance, but the
    /// announcement that the list is read from is still the one that was
    /// refused.
    pub(crate) async fn trust_peer(self: &Arc<Self>, peer_id: &str) -> GroupResult<Value> {
        let id = sanitize_id(peer_id);
        let channel = self
            .channel()
            .ok_or_else(|| GroupError::unavailable(msg::CHANNEL_NOT_STARTED))?;
        let Some(peer) = channel
            .peers()
            .into_iter()
            .find(|peer| sanitize_id(&peer.peer.instance_id) == id)
        else {
            return Err(GroupError::invalid(msg::TRUST_NO_CERTIFICATE));
        };
        // Only a certificate that reads and names the instance can be trusted.
        // One that does not is not an identity, however sure the person is.
        if !matches!(peer.link, PeerLink::Secure | PeerLink::Untrusted) {
            return Err(GroupError::invalid(msg::TRUST_NO_CERTIFICATE));
        }
        let key = PeerKey {
            id: cut(trim(&peer.peer.instance_id), announced::INSTANCE_ID).to_string(),
            base_url: peer.peer.base_url.clone(),
        };
        let known_url = self.known_url(&peer.peer.instance_id);
        let outcome = channel.retrust(&peer.peer.instance_id, &known_url).await;
        // Nothing is changed on a failure, and the window is told nothing
        // either: a record that is as it was must not look like one that was
        // replaced.
        let (outcome, replaced) = match outcome {
            Ok(api::RetrustOutcome::Kept) => ("kept", false),
            Ok(api::RetrustOutcome::Replaced {
                at_known_address: true,
            }) => ("replaced", true),
            Ok(api::RetrustOutcome::Replaced {
                at_known_address: false,
            }) => ("replaced-elsewhere", true),
            Err(error) => return Err(GroupError::unavailable(error.to_string())),
        };
        // What was read over the certificate that was refused is not the
        // instance's to show now that it may be known by another one: read
        // again, now rather than when the last reading would have gone stale.
        self.with_state(|state| {
            state.peer_profiles.remove(&key.id);
        });
        self.emit("discovery", None);
        if replaced {
            // Whatever was refused while the certificate was in doubt is
            // caught up on now.
            let shared = Arc::clone(self);
            spawn(shared.read_every_group());
            let secure = channel.peers().into_iter().any(|peer| {
                sanitize_id(&peer.peer.instance_id) == id && peer.link == PeerLink::Secure
            });
            if secure {
                self.load_peer_profile(key, false).await;
            }
        }
        let mut state = self.get_state().await?;
        if let Some(fields) = state.as_object_mut() {
            fields.insert(
                "trustOutcome".to_string(),
                Value::String(outcome.to_string()),
            );
        }
        Ok(state)
    }

    /// Where an instance was last known to be reached at: of the rows that
    /// name it as a human member of a group this instance holds, the address
    /// of the one written most recently, by the time on the row. Empty when
    /// there is none, which tells the channel that this instance knows no
    /// address for it.
    fn known_url(&self, peer_id: &str) -> String {
        let rows: Vec<Member> = self
            .list_groups()
            .into_iter()
            .filter_map(|group| group.human_of(peer_id).cloned())
            .filter(|row| !row.base_url.is_empty())
            .collect();
        // By the time read off the row, and where that reads as nothing, by
        // the time as it is written.
        let written_at = |row: &Member| date_parse_ms(&row.updated_at).unwrap_or(0);
        rows.into_iter()
            .max_by(|left, right| {
                written_at(left)
                    .cmp(&written_at(right))
                    .then_with(|| left.updated_at.cmp(&right.updated_at))
            })
            .map(|row| row.base_url)
            .unwrap_or_default()
    }

    /// The person's word that they know an instance as it is recorded. From
    /// then on it is not marked new, until its certificate changes again.
    pub(crate) async fn acknowledge_peer(self: &Arc<Self>, peer_id: &str) -> GroupResult<Value> {
        let channel = self
            .channel()
            .ok_or_else(|| GroupError::unavailable(msg::CHANNEL_NOT_STARTED))?;
        let id = sanitize_id(peer_id);
        channel
            .acknowledge(&id)
            .await
            .map_err(|error| GroupError::unavailable(error.to_string()))?;
        // The mark is gone from the list, which the window reads again.
        self.emit("discovery", None);
        self.get_state().await
    }
}

/// Whether a list may be shown as it was last read, without being read again.
/// One that could not be read is tried again sooner than one that could.
fn still_good(profile: &PeerProfile, now: tokio::time::Instant) -> bool {
    let good_for = if profile.error.is_some() {
        PEER_PROFILE_RETRY
    } else {
        PEER_PROFILE_TTL
    };
    now.saturating_duration_since(profile.at) < good_for
}

/// Whether a call to [`Shared::load_peer_profile`] reads the list itself or
/// waits for a reading that is under way.
enum Turn {
    Reading(Reading),
    Waiting(watch::Receiver<Option<PeerProfile>>),
}

/// The reading one call is making, for as long as it makes it.
struct Reading {
    shared: Arc<Shared>,
    id: String,
    reading: Arc<ProfileReading>,
    told: bool,
}

impl Reading {
    fn tell(&mut self, profile: PeerProfile) {
        self.reading.read.send_replace(Some(profile));
        self.told = true;
    }
}

impl Drop for Reading {
    fn drop(&mut self) {
        if !self.told {
            // Stopped before the list was read. Whoever is waiting is let go
            // with nothing rather than left waiting for what will not come.
            let nothing = PeerProfile::nothing();
            self.tell(nothing);
        }
        // Over, read or not: the next ask reads again.
        self.shared.with_state(|state| {
            let is_this = state
                .profile_loads
                .get(&self.id)
                .is_some_and(|current| Arc::ptr_eq(current, &self.reading));
            if is_this {
                state.profile_loads.remove(&self.id);
            }
        });
    }
}

/// The entry for one peer in `discovery.peers`, cut down to size.
fn present(peer: &AnnouncedPeer, profile: Option<&PeerProfile>) -> PresentedPeer {
    let announced = &peer.peer;
    let text = |value: &str, limit: usize| Value::String(cut(trim(value), limit).to_string());
    let mut fields = Map::new();
    let id = cut(trim(&announced.instance_id), announced::INSTANCE_ID).to_string();
    let display_name = cut(trim(&announced.display_name), announced::DISPLAY_NAME).to_string();
    fields.insert("instanceId".to_string(), Value::String(id.clone()));
    fields.insert(
        "displayName".to_string(),
        Value::String(display_name.clone()),
    );
    fields.insert("role".to_string(), text(&announced.role, announced::ROLE));
    fields.insert(
        "avatar".to_string(),
        Value::String(normalize_avatar(&Value::String(announced.avatar.clone()))),
    );
    fields.insert(
        "background".to_string(),
        Value::String(
            normalize_background(&Value::String(announced.background.clone()))
                .as_str()
                .to_string(),
        ),
    );
    fields.insert(
        "tags".to_string(),
        Value::Array(
            normalize_tags(&Value::Array(
                announced.tags.iter().cloned().map(Value::String).collect(),
            ))
            .into_iter()
            .map(Value::String)
            .collect(),
        ),
    );
    let base_url = cut(trim(&announced.base_url), announced::BASE_URL).to_string();
    fields.insert("baseUrl".to_string(), Value::String(base_url.clone()));
    fields.insert(
        "appVersion".to_string(),
        text(&announced.app_version, announced::APP_VERSION),
    );
    fields.insert(
        "hostname".to_string(),
        text(&announced.hostname, announced::HOSTNAME),
    );
    fields.insert(
        "capabilities".to_string(),
        Value::Array(
            announced
                .capabilities
                .iter()
                .take(announced::CAPABILITIES)
                .map(|capability| text(capability, announced::CAPABILITY))
                .collect(),
        ),
    );
    // Kept whole: it is compared with the one the instance is known by, and
    // a certificate cut short would only fail to read.
    fields.insert(
        "certificate".to_string(),
        Value::String(announced.certificate.clone()),
    );
    fields.insert(
        "groups".to_string(),
        serde_json::to_value(profile.map_or(&[][..], |profile| profile.groups.as_slice()))
            .unwrap_or(Value::Null),
    );
    if let Some(error) = profile.and_then(|profile| profile.error.as_deref()) {
        fields.insert(
            "profileError".to_string(),
            text(error, announced::PROFILE_ERROR),
        );
    }
    fields.insert(
        "address".to_string(),
        text(&announced.address, announced::ADDRESS),
    );
    fields.insert(
        "lastSeenAt".to_string(),
        text(&announced.last_seen_at, announced::LAST_SEEN),
    );
    fields.insert("online".to_string(), Value::Bool(announced.online));
    fields.insert(
        "link".to_string(),
        serde_json::to_value(peer.link).unwrap_or(Value::Null),
    );
    // Marks for the person to see, and nothing more: nothing is refused an
    // instance for being new or for having changed. The code is the one of
    // the certificate the instance is being shown with, whatever is made of
    // the certificate, where the channel could count one.
    if let Some(freshness) = peer.freshness {
        fields.insert(
            "freshness".to_string(),
            serde_json::to_value(freshness).unwrap_or(Value::Null),
        );
    }
    let safety_code = cut(
        trim(peer.safety_code.as_deref().unwrap_or_default()),
        announced::SAFETY_CODE,
    );
    if !safety_code.is_empty() {
        fields.insert(
            "safetyCode".to_string(),
            Value::String(safety_code.to_string()),
        );
    }
    PresentedPeer {
        id,
        display_name,
        base_url,
        link: peer.link,
        value: Value::Object(fields),
    }
}

/// Forgets the lists of peers that have stopped announcing themselves, and
/// past the limit the ones that have been off the longest.
fn forget_stale(state: &mut super::State, now: tokio::time::Instant) {
    forget_stale_profiles(&mut state.peer_profiles, now);
}

/// The same, on the lists alone: keeps what was read for no longer than ten
/// minutes after the peer last announced itself, and no more than
/// [`PROFILE_CACHE_MAX`] lists, dropping the ones seen longest ago first.
pub(crate) fn forget_stale_profiles(
    profiles: &mut HashMap<String, PeerProfile>,
    now: tokio::time::Instant,
) {
    profiles
        .retain(|_, profile| now.saturating_duration_since(profile.seen) <= PROFILE_STALE_AFTER);
    let excess = profiles.len().saturating_sub(PROFILE_CACHE_MAX);
    if excess == 0 {
        return;
    }
    // Oldest first, so that those are the ones dropped.
    let mut by_age: Vec<(tokio::time::Instant, String)> = profiles
        .iter()
        .map(|(id, profile)| (profile.seen, id.clone()))
        .collect();
    by_age.sort();
    for (_, id) in by_age.into_iter().take(excess) {
        profiles.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A list read at `at`, good or not.
    fn list(at: tokio::time::Instant, error: bool) -> PeerProfile {
        PeerProfile {
            groups: Vec::new(),
            error: error.then(|| "对端没有应答".to_string()),
            at,
            seen: at,
        }
    }

    fn seconds(count: u64) -> Duration {
        Duration::from_secs(count)
    }

    #[test]
    fn a_list_is_kept_until_ten_minutes_after_its_peer_stopped_announcing_itself() {
        let now = tokio::time::Instant::now();
        let mut profiles = HashMap::from([
            (
                "lately".to_string(),
                PeerProfile {
                    seen: now - seconds(599),
                    ..list(now, false)
                },
            ),
            (
                "exactly-then".to_string(),
                PeerProfile {
                    seen: now - seconds(600),
                    ..list(now, false)
                },
            ),
            (
                "just-past".to_string(),
                PeerProfile {
                    seen: now - seconds(600) - Duration::from_millis(1),
                    ..list(now, false)
                },
            ),
        ]);
        forget_stale_profiles(&mut profiles, now);
        let mut left: Vec<&str> = profiles.keys().map(String::as_str).collect();
        left.sort_unstable();
        assert_eq!(left, ["exactly-then", "lately"]);
    }

    #[test]
    fn no_more_lists_are_kept_than_the_limit_and_the_ones_unseen_longest_go_first() {
        let now = tokio::time::Instant::now();
        let mut profiles = HashMap::new();
        // Each seen a second after the one before, all of them lately.
        for seen_seconds_ago in 0..300u64 {
            profiles.insert(
                format!("peer-{seen_seconds_ago}"),
                list(now - seconds(seen_seconds_ago), false),
            );
        }
        forget_stale_profiles(&mut profiles, now);
        assert_eq!(profiles.len(), PROFILE_CACHE_MAX);
        for seen_seconds_ago in 0..PROFILE_CACHE_MAX as u64 {
            assert!(
                profiles.contains_key(&format!("peer-{seen_seconds_ago}")),
                "seen {seen_seconds_ago} seconds ago: stays"
            );
        }
        for seen_seconds_ago in PROFILE_CACHE_MAX as u64..300 {
            assert!(
                !profiles.contains_key(&format!("peer-{seen_seconds_ago}")),
                "seen {seen_seconds_ago} seconds ago: goes"
            );
        }
        // At the limit already, the next look takes nothing more away.
        let before = profiles.clone();
        forget_stale_profiles(&mut profiles, now);
        assert_eq!(profiles, before);
    }

    #[test]
    fn a_list_that_could_not_be_read_is_kept_no_less_long_than_one_that_could() {
        let now = tokio::time::Instant::now();
        let mut profiles = HashMap::from([
            ("unreachable".to_string(), list(now - seconds(30), true)),
            ("read".to_string(), list(now - seconds(30), false)),
        ]);
        forget_stale_profiles(&mut profiles, now);
        assert_eq!(
            profiles.len(),
            2,
            "when it is read again is for another rule to say"
        );
    }
}
