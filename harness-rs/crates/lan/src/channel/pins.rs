//! Which certificate each instance on the LAN is known by.
//!
//! There is nobody on a LAN who can say which certificate an instance id
//! belongs to, so the first certificate that proves itself for an id is the
//! one that id is known by from then on, and a different one under the same
//! id is refused. It cannot tell the real instance from an impostor that is
//! seen first: the first sight of one is an act of faith, and everything
//! after it is not.
//!
//! Judging and recording are two things here. [`Pins::check`] only says what
//! the record holds, and [`Pins::pin`] is what changes it, so that who gets
//! recorded, and when, is one policy in the callers and can be changed there
//! without the record knowing. Fingerprints get recorded from one place only:
//! a handshake at which the certificate proved it held its key. What an
//! announcement says is never recorded, or anybody could put a certificate
//! under anybody's id by saying so.
//!
//! A record is dropped in one case only. The record holds so many and no
//! more, and a first sight must leave a record: an instance that cannot be
//! recorded has not been met. So when the record is full and an instance with
//! no record proves itself, the instance first recorded earliest among those
//! first recorded less than [`NEW_INSTANCE_WINDOW`] ago gives way to it, and
//! is new again when it is next seen. One known for longer than that is never
//! taken out to make room, and neither is this instance's own entry. When
//! there is nobody to give way, the newcomer is [`Verdict::NoRoom`] and is not
//! accepted.
//!
//! Otherwise a record is never dropped. Once an instance is in it, it stays in
//! it until another certificate for it takes its place ([`Pins::replace`]),
//! and that is done only for a certificate that proved itself, on the
//! person's word that the instance is still who its id says. So there is never
//! a moment at which the next certificate to come along under an id is
//! trusted for nothing.
//! The record also keeps the person's word that they know an instance as it
//! is recorded ([`Pins::acknowledge`]), from which [`Pins::known`] says
//! whether it is one they have not been shown yet.
//!
//! The file is plain JSON with public certificates' fingerprints in it, and
//! is local to this machine like everything else under the data directory.
//! It is written at most twice a second however many instances are recorded
//! in between, and once more when the channel stops. A file that cannot be
//! read is set aside and said of, never written over: for everybody it lists
//! to become a stranger without a word is how an impostor gets recorded.

use anyhow::{ensure, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::api::{safety_code, Freshness, KnownPeer, NEW_INSTANCE_WINDOW};
use super::identity;
use super::storage;
use super::util;

/// The file the record is kept in, under the data directory.
pub const PINS_FILE: &str = "peer-certificates.json";

/// The most instances that are recorded, this one included. A LAN does not
/// have this many, and it keeps a file full of other people's instance ids
/// from growing without end.
pub const MAX_PINS: usize = 2000;

/// How little time there is between two writes of the file.
pub const WRITE_INTERVAL: Duration = Duration::from_millis(500);

/// What the record says about a certificate that names an instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// The certificate is the one the instance is recorded with.
    Same,
    /// The instance has no record yet. Nothing is wrong with the certificate:
    /// everybody is new once. [`pin`](Pins::pin) makes it the record, and
    /// [`check`](Pins::check) only says so. In a full record that is the
    /// place of an instance first recorded less than
    /// [`NEW_INSTANCE_WINDOW`] ago, which is forgotten for it.
    First,
    /// The instance has no record and cannot get one: the record is full, and
    /// everybody in it but this instance itself has been known for
    /// [`NEW_INSTANCE_WINDOW`] or longer, or for as long as the record says.
    /// Not accepted, the same as [`Other`](Verdict::Other): an instance that
    /// cannot be recorded has not been met, and to take its certificate for
    /// nothing would let anybody fill the record and then be anybody.
    NoRoom,
    /// The certificate is not the one the instance is recorded with, or it is
    /// not something that could be a fingerprint or an instance id.
    Other,
}

impl Verdict {
    /// Whether the record has nothing against the certificate, and there is a
    /// record to be had for it. What to do about a `First` is the caller's: it
    /// is the one deciding who is recorded.
    pub fn is_accepted(self) -> bool {
        matches!(self, Verdict::Same | Verdict::First)
    }
}

/// One instance in the record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Pin {
    fingerprint: String,
    /// When the instance was first recorded. Kept when the certificate is
    /// replaced: the first sight does not happen twice, and an instance is
    /// not new again because its certificate changed.
    #[serde(default)]
    first_seen_at: String,
    /// Where the instance answered the last handshake that proved it. Empty
    /// when that is not known, and then not written.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    base_url: String,
    /// When the instance came to be recorded by a certificate other than the
    /// first, on the person's word. From then on the instance is
    /// [`Freshness::IdentityChanged`] until it is acknowledged, however much
    /// time goes by. The version that ran under Node wrote this too, after
    /// its "trust the new identity", and such a record is read the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trusted_at: Option<String>,
    /// When the person last said they know the instance as it is recorded.
    /// Cleared when the certificate is replaced: what they said they know is
    /// the instance as it was, and it is another one now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    acknowledged_at: Option<String>,
}

/// The record of peer certificates: one fingerprint per instance id.
///
/// The same record serves both ends of every connection. Going out, it is
/// what the other side's certificate is checked against; coming in, it is
/// what the certificate on the connection is recorded in.
pub struct Pins {
    /// `None` keeps the record in memory only.
    path: Option<PathBuf>,
    /// This instance's own id. Its entry is the one that never gives way to
    /// make room: whoever claims this instance's id with another key is
    /// always refused, however full the record is.
    own_id: String,
    state: Mutex<Stored>,
    /// The saying in the log of devices refused for want of room.
    refusals: Refusals,
    /// How many times the file has been written. For the tests.
    #[cfg(test)]
    writes: AtomicUsize,
}

/// Who gives way in a full record, as it was last found out.
struct GivesWay {
    instance: String,
    /// When that instance stops being new, which is when what was found out
    /// stops holding.
    until: DateTime<Utc>,
}

/// Everything that can change while the record is in use.
#[derive(Default)]
struct Stored {
    peers: BTreeMap<String, Pin>,
    /// Whether the file is behind the table.
    dirty: bool,
    /// When the file was last written, or last tried to be.
    last_write: Option<Instant>,
    /// Who gives way in a full record, as last found out. It is asked for on
    /// every reading of who is announcing, and finding it out means looking
    /// at every entry, so it is kept until it cannot still be true: the
    /// instance is no longer new, or who is recorded has changed.
    gives_way: Option<GivesWay>,
    /// Why the file could not be read when the record was opened, and what
    /// became of it.
    unreadable: Option<String>,
    /// Why the file could not be written the last time. Nothing once one has
    /// been written since.
    unwritable: Option<String>,
    /// The file could not be moved out of the way, so it is left exactly as
    /// it is and nothing is ever written over it.
    file_left_alone: bool,
}

impl fmt::Debug for Pins {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Not the table: it is other people's instance ids, and long.
        f.debug_struct("Pins")
            .field("path", &self.path)
            .field("recorded", &self.len())
            .finish_non_exhaustive()
    }
}

impl Pins {
    /// The record kept in `path`, read from it if it is there, or in memory
    /// only when `path` is `None`.
    ///
    /// This instance's own fingerprint is put in the record here and now,
    /// whatever else is in it: a peer that shows up claiming this instance's
    /// id with another key is refused like any other impostor.
    pub fn open(path: Option<PathBuf>, own_id: &str, own_fingerprint: &str) -> Result<Self> {
        ensure!(
            identity::is_valid_instance_id(own_id),
            "an instance id is needed to keep the record of peer certificates"
        );
        ensure!(
            is_fingerprint(own_fingerprint),
            "a fingerprint is needed to keep the record of peer certificates"
        );
        let mut state = match &path {
            Some(path) => read_file(path),
            None => Stored::default(),
        };
        match state.peers.get_mut(own_id) {
            Some(pin) if pin.fingerprint == own_fingerprint => {}
            // Another key for this instance was recorded: this one is the one that is true now.
            Some(pin) => {
                pin.fingerprint = own_fingerprint.to_string();
                state.dirty = true;
            }
            // In whether the record is full or not. Nothing gives way to it:
            // it is the one entry that never does.
            None => {
                state.peers.insert(
                    own_id.to_string(),
                    Pin {
                        fingerprint: own_fingerprint.to_string(),
                        first_seen_at: now_iso(),
                        base_url: String::new(),
                        trusted_at: None,
                        acknowledged_at: None,
                    },
                );
                state.dirty = true;
            }
        }
        let pins = Self {
            path,
            own_id: own_id.to_string(),
            state: Mutex::new(state),
            refusals: Refusals::default(),
            #[cfg(test)]
            writes: AtomicUsize::new(0),
        };
        pins.flush_if_due();
        Ok(pins)
    }

    /// What the record says about a certificate. Written down nowhere.
    pub fn check(&self, id: &str, fingerprint: &str) -> Verdict {
        let mut state = util::lock(&self.state);
        compare(&mut state, &self.own_id, id, fingerprint, Utc::now())
    }

    /// What the record says about a certificate that proved itself in a
    /// handshake, with the record brought up to date where it is the caller's
    /// word that it should be.
    ///
    /// An instance with no record yet is remembered as this certificate from
    /// now on, and is [`Freshness::NewDevice`] until the person says they
    /// know it. In a full record it is remembered all the same, in the place
    /// of the instance first recorded earliest among those first recorded
    /// less than [`NEW_INSTANCE_WINDOW`] ago, which is forgotten. That is one
    /// new device making room for another; a device known for longer is never
    /// forgotten for it. When there is no such instance, the newcomer is
    /// [`Verdict::NoRoom`]: not accepted, and nothing is changed.
    ///
    /// A certificate that is not the one recorded changes nothing: only
    /// [`replace`](Self::replace) changes a record, and only on the person's
    /// word.
    ///
    /// `base_url` is where the instance was reached, when that is known: the
    /// record keeps the last such place, and nothing is changed by an empty
    /// one.
    pub fn pin(&self, id: &str, fingerprint: &str, base_url: &str) -> Verdict {
        let now = Utc::now();
        let mut state = util::lock(&self.state);
        let verdict = compare(&mut state, &self.own_id, id, fingerprint, now);
        match verdict {
            Verdict::First => {
                if state.peers.len() >= MAX_PINS {
                    // Said to be `First` only because there was somebody to forget for it, under this same hold of the record: so there still is.
                    if let Some(forgotten) = forgotten_for_room(&mut state, &self.own_id, now) {
                        // Debug and no more: whoever shows a new certificate gets one forgotten for it, and showing certificates costs nothing.
                        tracing::debug!(
                            instance = %forgotten,
                            "the record of peer certificates is full; the instance recorded earliest among those still new is forgotten for another"
                        );
                        state.peers.remove(&forgotten);
                    }
                }
                // Who gives way is not what it was, whether anything was forgotten or not.
                state.gives_way = None;
                state.peers.insert(
                    id.to_string(),
                    Pin {
                        fingerprint: fingerprint.to_string(),
                        first_seen_at: now_iso(),
                        base_url: base_url.to_string(),
                        trusted_at: None,
                        acknowledged_at: None,
                    },
                );
                state.dirty = true;
            }
            Verdict::Same if !base_url.is_empty() => {
                if let Some(pin) = state.peers.get_mut(id) {
                    if pin.base_url != base_url {
                        pin.base_url = base_url.to_string();
                        state.dirty = true;
                    }
                }
            }
            _ => {}
        }
        if verdict == Verdict::NoRoom {
            // Here and not in `check`: reading who is announcing goes by `check` many times a second and refuses nobody.
            self.refusals.refused(id);
        }
        drop(state);
        self.flush_if_due();
        verdict
    }

    /// Record `id` by another certificate: the one the instance was known by
    /// gives way to `fingerprint`, where it proved itself at `base_url`.
    ///
    /// Only to be called for a certificate that proved itself in a handshake
    /// to be `id`'s, on the person's word that `id` is still who it says.
    /// The record is changed in place and never without: `first_seen_at` is
    /// kept, since the first sight does not happen twice, `trusted_at` is now
    /// and `acknowledged_at` is cleared, so the instance is
    /// [`Freshness::IdentityChanged`] until the person says they know it
    /// again. The connection that was opened to the instance under the
    /// certificate before is the caller's to let go of.
    ///
    /// Whether there was a record to change. There is nothing to change for
    /// an instance that has none, and none is made: who is recorded is still
    /// [`pin`](Self::pin)'s to decide. Nor for one that is not recorded by
    /// another certificate: `fingerprint` being the one recorded already is
    /// no change, and leaves everything as it is.
    pub fn replace(&self, id: &str, fingerprint: &str, base_url: &str) -> bool {
        if !identity::is_valid_instance_id(id) || !is_fingerprint(fingerprint) {
            return false;
        }
        let mut state = util::lock(&self.state);
        let Some(pin) = state.peers.get_mut(id) else {
            return false;
        };
        if pin.fingerprint == fingerprint {
            return false;
        }
        pin.fingerprint = fingerprint.to_string();
        pin.base_url = base_url.to_string();
        pin.trusted_at = Some(now_iso());
        pin.acknowledged_at = None;
        state.dirty = true;
        drop(state);
        self.flush_if_due();
        true
    }

    /// The person's word that they know `id` as it is recorded: it is not
    /// one they have not been shown from then on, until its certificate
    /// changes again.
    ///
    /// Whether the record said so. An instance that has no record gets none
    /// from this and `false` is returned: knowing an instance is not meeting
    /// it.
    pub fn acknowledge(&self, id: &str) -> bool {
        let mut state = util::lock(&self.state);
        let Some(pin) = state.peers.get_mut(id) else {
            return false;
        };
        pin.acknowledged_at = Some(now_iso());
        state.dirty = true;
        drop(state);
        self.flush_if_due();
        true
    }

    /// What the record says of `id` to show the person: the safety code of
    /// the certificate it is recorded by, and whether it is one they have
    /// not said they know. `None` for an instance that was never recorded.
    ///
    /// It is all read off the record, as of `now`. An instance that has not
    /// been acknowledged is [`Freshness::NewDevice`] for
    /// [`NEW_INSTANCE_WINDOW`] from when it was first recorded, and one whose
    /// certificate was replaced is [`Freshness::IdentityChanged`] for as long
    /// as it is not acknowledged: time does not make a changed identity
    /// something the person has seen. When it was first seen is not a time
    /// that reads, nothing is said of whether it is new.
    pub fn known(&self, id: &str, now: DateTime<Utc>) -> Option<KnownPeer> {
        let state = util::lock(&self.state);
        let pin = state.peers.get(id)?;
        Some(KnownPeer {
            safety_code: safety_code(&pin.fingerprint),
            freshness: freshness(pin, now),
        })
    }

    /// Whether the instance has a record.
    pub fn is_pinned(&self, id: &str) -> bool {
        util::lock(&self.state).peers.contains_key(id)
    }

    /// The fingerprint the instance is recorded with, if it is.
    pub fn fingerprint_of(&self, id: &str) -> Option<String> {
        util::lock(&self.state)
            .peers
            .get(id)
            .map(|pin| pin.fingerprint.clone())
    }

    /// Where the instance last proved itself, if it is recorded and that is
    /// known.
    pub fn base_url_of(&self, id: &str) -> Option<String> {
        util::lock(&self.state)
            .peers
            .get(id)
            .map(|pin| pin.base_url.clone())
    }

    /// How many instances are recorded, this one included.
    pub fn len(&self) -> usize {
        util::lock(&self.state).peers.len()
    }

    /// Whether nothing is recorded, which never lasts: this instance is.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Whether the record is full: from then on an instance is recorded only
    /// in the place of one first seen less than
    /// [`NEW_INSTANCE_WINDOW`](super::api::NEW_INSTANCE_WINDOW) ago.
    pub fn is_full(&self) -> bool {
        self.len() >= MAX_PINS
    }

    /// Where the record is kept, when it is kept anywhere.
    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// What is the matter with the record as a file, for the person to be
    /// told: a file that could not be read, one that could not be written, or
    /// a record that is full. `None` when all is well.
    pub fn problem(&self) -> Option<String> {
        let state = util::lock(&self.state);
        let mut problems = Vec::new();
        if let Some(unreadable) = &state.unreadable {
            problems.push(unreadable.clone());
        }
        if let Some(unwritable) = &state.unwritable {
            problems.push(unwritable.clone());
        }
        if state.peers.len() >= MAX_PINS {
            problems.push(format!(
                "固定记录已满 {MAX_PINS} 条：认识不满 {} 的设备之间会互相腾位置，被忘掉的设备下次出现时会重新记下，并重新标成“新设备”；腾不出位置时，新出现的设备不会被信任。",
                still_new_for()
            ));
        }
        (!problems.is_empty()).then(|| problems.join(" "))
    }

    /// Write the file if the table has changed and [`WRITE_INTERVAL`] has
    /// passed since the last time it was written, or tried to be. Called as
    /// instances are recorded and every so often besides, so that the last
    /// change is never left waiting for a later one.
    pub fn flush_if_due(&self) {
        let due = {
            let state = util::lock(&self.state);
            state.dirty
                // Spelled out rather than `is_none_or`: that is newer than the
                // Rust this crate is built on.
                && match state.last_write {
                    None => true,
                    Some(at) => at.elapsed() >= WRITE_INTERVAL,
                }
        };
        if due {
            self.flush();
        }
    }

    /// Write the file now if the table has changed. A file that cannot be
    /// written is not an error to the person using the instance: the table
    /// stays as it is, the next [`flush_if_due`] tries again, and
    /// [`problem`](Self::problem) says so until one of them succeeds.
    pub fn flush(&self) {
        let mut state = util::lock(&self.state);
        if !state.dirty || state.file_left_alone {
            return;
        }
        let Some(path) = &self.path else {
            // Nowhere to write it to, and so nothing left to write.
            state.dirty = false;
            return;
        };
        // Counted from the attempt: one that fails is not retried at once, over and over.
        state.last_write = Some(Instant::now());
        let stored = StoredFile {
            version: 1,
            peers: &state.peers,
        };
        let written = serde_json::to_string_pretty(&stored)
            .map_err(|error| io_error(error.to_string()))
            .and_then(|json| storage::write_private(path, json.as_bytes()));
        match written {
            Ok(()) => {
                state.dirty = false;
                state.unwritable = None;
                #[cfg(test)]
                self.writes.fetch_add(1, Ordering::Relaxed);
            }
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "the record of peer certificates could not be saved; it is tried again");
                state.unwritable = Some(format!(
                    "固定记录写不进去（{error}），会自动重试；写成功之前新认识的实例重启以后要重新确认。"
                ));
            }
        }
    }

    /// How many times the file has been written.
    #[cfg(test)]
    pub(crate) fn writes(&self) -> usize {
        self.writes.load(Ordering::Relaxed)
    }
}

/// The file, as it is written.
#[derive(Serialize)]
struct StoredFile<'a> {
    version: u32,
    peers: &'a BTreeMap<String, Pin>,
}

fn compare(
    stored: &mut Stored,
    own_id: &str,
    id: &str,
    fingerprint: &str,
    now: DateTime<Utc>,
) -> Verdict {
    match stored.peers.get(id) {
        Some(pin) if pin.fingerprint == fingerprint => Verdict::Same,
        Some(_) => Verdict::Other,
        None if identity::is_valid_instance_id(id) && is_fingerprint(fingerprint) => {
            if stored.peers.len() >= MAX_PINS && forgotten_for_room(stored, own_id, now).is_none() {
                // Full, and nobody in it may be forgotten for the newcomer. It is not recorded, and so not met.
                Verdict::NoRoom
            } else {
                Verdict::First
            }
        }
        None => Verdict::Other,
    }
}

/// The instance that gives way for one seen for the first time to be
/// recorded into a full record: the one first recorded earliest among those
/// first recorded less than [`NEW_INSTANCE_WINDOW`] ago, as of `now`. `None`
/// when there is none.
///
/// This instance's own entry is never one, and neither is an entry whose
/// first sight the record does not say a time for: what cannot be told to be
/// new may be long known, and a known device is not forgotten to make room.
fn forgotten_for_room(stored: &mut Stored, own_id: &str, now: DateTime<Utc>) -> Option<String> {
    if let Some(found) = &stored.gives_way {
        if now < found.until {
            return Some(found.instance.clone());
        }
    }
    let found = stored
        .peers
        .iter()
        .filter(|(id, _)| id.as_str() != own_id)
        .filter_map(|(id, pin)| {
            let first_seen = DateTime::parse_from_rfc3339(&pin.first_seen_at).ok()?;
            (now.signed_duration_since(first_seen) < new_instance_window())
                .then_some((first_seen, id))
        })
        // Of two first recorded at the same moment, the one whose id comes first: it is never a matter of chance which one is forgotten.
        .min_by_key(|(first_seen, _)| *first_seen)
        .map(|(first_seen, id)| (first_seen.with_timezone(&Utc), id.clone()));
    stored.gives_way = found.as_ref().map(|(first_seen, instance)| GivesWay {
        instance: instance.clone(),
        until: *first_seen + new_instance_window(),
    });
    found.map(|(_, instance)| instance)
}

/// How long an instance that has been recorded counts as new, as chrono
/// counts time.
fn new_instance_window() -> chrono::TimeDelta {
    chrono::TimeDelta::from_std(NEW_INSTANCE_WINDOW).unwrap_or_else(|error| {
        tracing::warn!(%error, "how long an instance is new for is longer than time is counted here; nothing is new");
        chrono::TimeDelta::zero()
    })
}

/// [`NEW_INSTANCE_WINDOW`] in words a person reads, so that what they are told
/// never says a number that the constant no longer does: whole days where
/// there are any, and hours otherwise.
fn still_new_for() -> String {
    let hours = NEW_INSTANCE_WINDOW.as_secs() / 3600;
    // Divided by hand rather than asked of `is_multiple_of`: that is newer
    // than the Rust this crate is built on, and clippy would rather it here.
    #[allow(clippy::manual_is_multiple_of)]
    let whole_days = hours % 24 == 0;
    if whole_days {
        format!("{} 天", hours / 24)
    } else {
        format!("{hours} 小时")
    }
}

/// How little there is between two sayings in the log of devices refused for
/// want of room in the record.
pub const REFUSAL_LOG_INTERVAL: Duration = Duration::from_secs(60);

/// The saying in the log of devices refused because the record is full and
/// nobody in it can give way.
///
/// Such a record refuses every new device there is, and whoever is refused can
/// come back as often as they like for nothing: said of each time, it would be
/// a line a connection. So it is said of at most once a
/// [`REFUSAL_LOG_INTERVAL`], whichever device is refused and whichever way it
/// came, in or out.
#[derive(Default)]
pub(crate) struct Refusals {
    last_said: Mutex<Option<Instant>>,
}

impl Refusals {
    /// Whether this one is to be said of, as of `now`. The one that is sets
    /// the time the next is counted from, whether or not the saying reaches
    /// anybody: it is the saying that is spaced out, not its being heard.
    fn due(&self, now: Instant) -> bool {
        let mut last_said = util::lock(&self.last_said);
        // Spelled out rather than `is_none_or`: that is newer than the Rust
        // this crate is built on.
        let due = match *last_said {
            None => true,
            Some(at) => now.duration_since(at) >= REFUSAL_LOG_INTERVAL,
        };
        if due {
            *last_said = Some(now);
        }
        due
    }

    /// When it was last said of. For the tests.
    #[cfg(test)]
    fn said_at(&self) -> Option<Instant> {
        *util::lock(&self.last_said)
    }

    /// Said of in the log, if it is time: `instance` was seen for the first
    /// time and refused, the record being full with nobody in it to give way.
    /// Nothing is said of the certificate: the log is no place for what a
    /// person is to compare by eye.
    fn refused(&self, instance: &str) {
        if !self.due(Instant::now()) {
            return;
        }
        tracing::warn!(
            instance,
            "a device seen for the first time is refused: the record of peer certificates is full, and nothing in it can be given up to record it"
        );
    }
}

/// Lower-case hex, 64 characters: what a SHA-256 is written as, and nothing
/// else has ever been written in the record.
fn is_fingerprint(fingerprint: &str) -> bool {
    fingerprint.len() == 64
        && fingerprint
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn io_error(message: String) -> std::io::Error {
    std::io::Error::other(message)
}

/// The file as it was left.
///
/// Entries that are not a usable instance id with a usable fingerprint are
/// left out, and with them gone from memory they are gone from the file the
/// next time it is written. An entry that has those two is kept whatever else
/// is wrong with it: its other fields are tidied. Dropping a pin over a field
/// nobody checks would make an instance new again, and the next certificate
/// for it trusted.
///
/// A file that cannot be read at all is another matter. Everybody it lists
/// would be new, and the next certificate for any of them trusted, so the
/// file is set aside rather than replaced and [`Pins::problem`] says what
/// happened.
fn read_file(path: &Path) -> Stored {
    let mut state = Stored::default();
    let bytes = match storage::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return state,
        Err(error) => {
            set_aside(
                path,
                &mut state,
                format!("读不出来（{}）", util::root_cause(&error)),
            );
            return state;
        }
    };
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(error) => {
            set_aside(path, &mut state, format!("不是有效的 JSON（{error}）"));
            return state;
        }
    };
    let Some(stored) = value.as_object().and_then(|stored| stored.get("peers")) else {
        set_aside(path, &mut state, "内容不是一份记录".to_string());
        return state;
    };
    let Some(stored) = stored.as_object() else {
        set_aside(path, &mut state, "内容不是一份记录".to_string());
        return state;
    };
    state.peers = stored
        .iter()
        .filter_map(|(id, entry)| {
            if !identity::is_valid_instance_id(id) {
                return None;
            }
            let fingerprint = entry.get("fingerprint")?.as_str()?;
            if !is_fingerprint(fingerprint) {
                return None;
            }
            let text = |field: &str| {
                entry
                    .get(field)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string()
            };
            Some((
                id.clone(),
                Pin {
                    fingerprint: fingerprint.to_string(),
                    first_seen_at: text("firstSeenAt"),
                    base_url: text("baseUrl"),
                    trusted_at: entry
                        .get("trustedAt")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    // Not written by the version that ran under Node, nor before it was known here: absent is never acknowledged, which is what such a record is.
                    acknowledged_at: entry
                        .get("acknowledgedAt")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                },
            ))
        })
        .collect();
    state
}

/// Whether an instance is one the person has not said they know, by the
/// record alone.
///
/// A certificate that was replaced is what is looked for first, and it is
/// [`Freshness::IdentityChanged`] until acknowledged however long ago it was
/// replaced: only the person's word makes it otherwise. After that, an
/// instance first recorded within [`NEW_INSTANCE_WINDOW`] of `now` is
/// [`Freshness::NewDevice`], unless it has been acknowledged. When it was
/// first recorded is not a time that reads, or the window is not one chrono
/// can hold, nothing is said of its being new.
fn freshness(pin: &Pin, now: DateTime<Utc>) -> Option<Freshness> {
    if pin.trusted_at.is_some() {
        return pin
            .acknowledged_at
            .is_none()
            .then_some(Freshness::IdentityChanged);
    }
    if pin.acknowledged_at.is_some() {
        return None;
    }
    let first_seen = DateTime::parse_from_rfc3339(&pin.first_seen_at).ok()?;
    // A clock that has gone back since makes an instance no older: it was first seen less than no time ago, as far as this clock can tell.
    (now.signed_duration_since(first_seen) < new_instance_window()).then_some(Freshness::NewDevice)
}

/// A file that cannot be understood: moved out of the way if that can be
/// done, and said of either way.
fn set_aside(path: &Path, state: &mut Stored, why: String) {
    match storage::set_aside(path) {
        Ok(kept) => {
            let kept = kept
                .file_name()
                .map(|name: &std::ffi::OsStr| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            tracing::warn!(
                path = %path.display(),
                %kept,
                %why,
                "the record of peer certificates could not be read; it is set aside and the record starts over"
            );
            state.unreadable = Some(format!(
                "固定记录文件{why}，已不再使用：原文件改名为 {kept} 保留，记录从空表开始，之前认识的实例要重新确认。"
            ));
        }
        Err(error) => {
            tracing::warn!(
                path = %path.display(),
                %why,
                %error,
                "the record of peer certificates could not be read, nor moved out of the way; nothing is written over it"
            );
            state.file_left_alone = true;
            state.unreadable = Some(format!(
                "固定记录文件{why}，也挪不开（{error}）：原文件原样保留，这次的记录只放在内存里，不会写进文件。"
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::super::testing::Scratch;

    /// A fingerprint: 64 hex digits, different for every `byte`.
    fn fp(byte: u8) -> String {
        format!("{byte:02x}").repeat(32)
    }

    /// A fingerprint with a number in it, for when there have to be thousands.
    fn fp_of(number: usize) -> String {
        format!("{number:064x}")
    }

    /// The names in a directory, in order.
    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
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
    }

    /// The record as it is on disk.
    fn saved(path: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(path).expect("the file")).expect("JSON")
    }

    /// A directory made unwritable for a while, and writable again whatever
    /// becomes of the test: it is removed afterwards, and could not be otherwise.
    #[cfg(unix)]
    struct Locked(PathBuf);

    #[cfg(unix)]
    impl Locked {
        fn lock(dir: &Path) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let mut closed = std::fs::metadata(dir).expect("the directory").permissions();
            closed.set_mode(0o500);
            std::fs::set_permissions(dir, closed).expect("close the directory");
            Self(dir.to_path_buf())
        }
    }

    #[cfg(unix)]
    impl Drop for Locked {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let mut open = std::fs::metadata(&self.0)
                .expect("the directory")
                .permissions();
            open.set_mode(0o700);
            let _ = std::fs::set_permissions(&self.0, open);
        }
    }

    #[test]
    fn judging_is_not_recording() {
        let scratch = Scratch::new("pins-verdict");
        let path = scratch.path().join(PINS_FILE);
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");

        // This instance is in it from the start, under its own certificate.
        assert_eq!(pins.len(), 1);
        assert_eq!(pins.check("alice", &fp(0x11)), Verdict::Same);
        assert_eq!(pins.check("alice", &fp(0x12)), Verdict::Other);
        let written_at_open = pins.writes();
        assert_eq!(saved(&path)["peers"]["alice"]["fingerprint"], fp(0x11));

        // Somebody new is said to be new, and written down nowhere.
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::First);
        assert!(!pins.is_pinned("bob"));
        assert_eq!(pins.fingerprint_of("bob"), None);
        pins.flush();
        assert_eq!(pins.writes(), written_at_open);
        assert!(saved(&path)["peers"].get("bob").is_none());

        // Nothing that could not be an id or a fingerprint is ever new.
        for (id, fingerprint) in [
            (String::new(), fp(0x22)),
            ("bob".to_string(), String::new()),
            ("bob".to_string(), "abc".to_string()),
            ("carol".to_string(), fp(0xab).to_uppercase()),
            ("bob".to_string(), format!("{}0", fp(0x22))),
            ("bad id".to_string(), fp(0x22)),
            ("阿".to_string(), fp(0x22)),
        ] {
            assert_eq!(pins.check(&id, &fingerprint), Verdict::Other, "{id:?}");
            assert_eq!(pins.pin(&id, &fingerprint, ""), Verdict::Other, "{id:?}");
        }
        assert_eq!(pins.len(), 1);

        // Pinning is what records, and only the first certificate.
        assert_eq!(pins.pin("bob", &fp(0x22), ""), Verdict::First);
        assert!(pins.is_pinned("bob"));
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
        assert_eq!(pins.check("bob", &fp(0x23)), Verdict::Other);
        assert_eq!(
            pins.pin("bob", &fp(0x23), "https://192.168.1.9:19529"),
            Verdict::Other
        );
        assert_eq!(
            pins.fingerprint_of("bob").as_deref(),
            Some(fp(0x22).as_str())
        );
        assert_eq!(pins.base_url_of("bob").as_deref(), Some(""));

        // Where it proved itself is kept from the last handshake that did, and an unknown place changes nothing.
        assert_eq!(
            pins.pin("bob", &fp(0x22), "https://192.168.1.5:19529"),
            Verdict::Same
        );
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some("https://192.168.1.5:19529")
        );
        pins.pin("bob", &fp(0x22), "");
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some("https://192.168.1.5:19529")
        );
        assert_eq!(pins.base_url_of("nobody"), None);

        // Only `pin` records, so an instance that was never recorded does not become recorded by a word that its certificate changed.
        assert!(!pins.is_pinned("carol"));
        assert!(!pins.replace("carol", &fp(0x34), "https://192.168.1.5:19529"));
        assert!(!pins.acknowledge("carol"));
        assert!(!pins.is_pinned("carol"));
        assert_eq!(pins.check("carol", &fp(0x34)), Verdict::First);
        assert_eq!(pins.check("carol", &fp(0x33)), Verdict::First);
        assert_eq!(pins.len(), 2);
        assert!(!pins.is_empty());
        assert_eq!(pins.problem(), None);
        assert_eq!(pins.path(), Some(path.as_path()));
    }

    #[test]
    fn a_thousand_instances_reach_the_file_in_a_few_writes() {
        let scratch = Scratch::new("pins-writes");
        let path = scratch.path().join(PINS_FILE);
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        let before = pins.writes();

        for n in 0..1000 {
            assert_eq!(
                pins.pin(&format!("peer-{n}"), &fp_of(n + 1), ""),
                Verdict::First
            );
        }
        // All of them are held at once, and the file is not written for each.
        assert_eq!(pins.len(), 1001);
        assert!(
            pins.writes() - before <= 1,
            "{} writes for 1000 instances",
            pins.writes() - before
        );

        // Written once more when the channel stops, and nothing is lost by reopening.
        pins.flush();
        assert!(
            pins.writes() - before <= 2,
            "{} writes in all",
            pins.writes() - before
        );
        let again = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("the record again");
        assert_eq!(again.len(), 1001);
        for n in 0..1000 {
            assert_eq!(
                again.check(&format!("peer-{n}"), &fp_of(n + 1)),
                Verdict::Same
            );
        }

        // Later ones wait for the interval, unless there has been no write to wait from.
        let written = again.writes();
        assert_eq!(again.pin("late", &fp_of(0xabc), ""), Verdict::First);
        assert_eq!(again.writes(), written + 1);
        again.pin("later", &fp_of(0xabd), "");
        again.flush_if_due();
        assert_eq!(again.writes(), written + 1);
        std::thread::sleep(WRITE_INTERVAL + Duration::from_millis(50));
        again.flush_if_due();
        assert_eq!(again.writes(), written + 2);
        let file = saved(&path);
        assert_eq!(file["peers"]["late"]["fingerprint"], fp_of(0xabc));
        assert_eq!(file["peers"]["later"]["fingerprint"], fp_of(0xabd));
        // With nothing new to write, there is no writing.
        again.flush_if_due();
        again.flush();
        assert_eq!(again.writes(), written + 2);
    }

    /// A fingerprint for an id, that could be nobody's but is one for each:
    /// the id hashed and spelled as the record spells one.
    fn fp_for(id: &str) -> String {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hasher = DefaultHasher::new();
        id.hash(&mut hasher);
        format!("{:064x}", hasher.finish())
    }

    /// A moment `hours` ago, as the record writes one.
    fn hours_ago(hours: i64) -> String {
        (Utc::now() - chrono::TimeDelta::hours(hours))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    /// The record file written as an earlier version left it: everybody in
    /// `peers` with when they were first seen, and nothing else.
    fn write_record(path: &Path, peers: Vec<(String, String)>) {
        let peers: serde_json::Map<String, Value> = peers
            .into_iter()
            .map(|(id, first_seen)| {
                (
                    id.clone(),
                    json!({ "fingerprint": fp_for(&id), "firstSeenAt": first_seen }),
                )
            })
            .collect();
        std::fs::write(
            path,
            serde_json::to_vec(&json!({ "version": 1, "peers": peers })).expect("JSON"),
        )
        .expect("write the file");
    }

    #[test]
    fn a_full_record_takes_a_new_instance_in_the_place_of_the_least_recent_new_one() {
        let scratch = Scratch::new("pins-full");
        let path = scratch.path().join(PINS_FILE);
        // A file that is already full. This instance is the earliest of those still new, which is to make no difference. Then two others still new, one before the other, and long-known instances for the rest.
        let mut peers: Vec<(String, String)> = [("alice", 23), ("oldest-new", 20), ("newer", 2)]
            .into_iter()
            .map(|(id, hours)| (id.to_string(), hours_ago(hours)))
            .collect();
        peers.extend((0..MAX_PINS - 3).map(|n| (format!("old-{n}"), hours_ago(48))));
        write_record(&path, peers);
        let pins = Pins::open(Some(path.clone()), "alice", &fp_for("alice")).expect("a record");
        assert!(pins.is_full());
        assert_eq!(pins.len(), MAX_PINS);
        let problem = pins.problem().expect("it is said to be full");
        assert!(problem.contains("固定记录已满 2000 条"), "{problem}");
        assert!(problem.contains("互相腾位置"), "{problem}");
        assert!(problem.contains("重新标成“新设备”"), "{problem}");
        assert!(
            problem.contains("腾不出位置时，新出现的设备不会被信任"),
            "{problem}"
        );
        // How long a device stays new is the constant's, said in whole days, and not a number of its own.
        assert!(
            problem.contains(&format!(
                "认识不满 {} 天",
                NEW_INSTANCE_WINDOW.as_secs() / (24 * 60 * 60)
            )),
            "{problem}"
        );

        // A new instance is new, and is recorded: in the place of the one still new that was recorded earliest. Not this instance's place, though this instance was recorded earlier than that one.
        assert_eq!(pins.check("newcomer", &fp_of(0xabc)), Verdict::First);
        assert_eq!(
            pins.pin("newcomer", &fp_of(0xabc), "https://192.168.1.9:19529"),
            Verdict::First
        );
        assert_eq!(pins.len(), MAX_PINS);
        assert!(pins.is_pinned("newcomer"));
        assert_eq!(
            pins.fingerprint_of("newcomer").as_deref(),
            Some(fp_of(0xabc).as_str())
        );
        assert_eq!(
            pins.base_url_of("newcomer").as_deref(),
            Some("https://192.168.1.9:19529")
        );
        assert_eq!(
            pins.known("newcomer", Utc::now())
                .and_then(|known| known.freshness),
            Some(Freshness::NewDevice)
        );
        assert!(!pins.is_pinned("oldest-new"));
        assert!(pins.is_pinned("newer"));
        assert_eq!(
            pins.fingerprint_of("alice").as_deref(),
            Some(fp_for("alice").as_str())
        );
        for id in ["old-0", "old-1000", "old-1996"] {
            assert_eq!(pins.check(id, &fp_for(id)), Verdict::Same, "{id}");
        }

        // As the file has it, and nothing else gone.
        pins.flush();
        let kept = saved(&path)["peers"]
            .as_object()
            .expect("the peers")
            .clone();
        assert_eq!(kept.len(), MAX_PINS);
        assert!(kept.get("oldest-new").is_none());
        assert_eq!(kept["newcomer"]["fingerprint"], fp_of(0xabc));
        assert_eq!(kept["old-1996"]["fingerprint"], fp_for("old-1996"));

        // The one forgotten is new again when it comes, and takes the place of the next one still new: the one recorded before the newcomer was.
        assert_eq!(
            pins.check("oldest-new", &fp_for("oldest-new")),
            Verdict::First
        );
        assert_eq!(
            pins.pin("oldest-new", &fp_for("oldest-new"), ""),
            Verdict::First
        );
        assert!(!pins.is_pinned("newer"));
        assert!(pins.is_pinned("newcomer"));
        assert_eq!(pins.len(), MAX_PINS);

        // The place is the instance's and nobody else's: another certificate under its name is refused, as for anybody recorded.
        assert_eq!(pins.pin("newcomer", &fp_of(0xabd), ""), Verdict::Other);
        assert_eq!(
            pins.fingerprint_of("newcomer").as_deref(),
            Some(fp_of(0xabc).as_str())
        );

        // Changing a record takes the place of one, and so takes no more room, in a full record as in any other.
        assert!(pins.replace("old-7", &fp_of(0xabc), "https://192.168.1.7:19529"));
        assert_eq!(pins.check("old-7", &fp_of(0xabc)), Verdict::Same);
        assert_eq!(pins.check("old-7", &fp_for("old-7")), Verdict::Other);
        assert_eq!(pins.len(), MAX_PINS);
        assert!(pins.is_full());

        // This instance is recorded whether the file is full or not.
        write_record(
            &path,
            (1..=MAX_PINS)
                .map(|n| (format!("instance-{n}"), hours_ago(48)))
                .collect(),
        );
        let over = Pins::open(Some(path.clone()), "instance-0", &fp_of(0)).expect("a record");
        assert_eq!(over.len(), MAX_PINS + 1);
        assert_eq!(over.check("instance-0", &fp_of(0)), Verdict::Same);
        assert_eq!(over.check("instance-0", &fp_of(1)), Verdict::Other);
    }

    #[test]
    fn a_full_record_of_long_known_instances_takes_nobody_new() {
        let scratch = Scratch::new("pins-full-old");
        let path = scratch.path().join(PINS_FILE);
        // Full, and everybody in it known for longer than the window. One was first seen exactly a window ago, which is to be no longer new; of two the record does not say when they were first seen at all.
        let mut peers: Vec<(String, String)> = (0..MAX_PINS - 3)
            .map(|n| (format!("old-{n}"), hours_ago(48)))
            .collect();
        peers.push(("a-window-ago".to_string(), hours_ago(24)));
        peers.push(("no-time".to_string(), String::new()));
        peers.push(("no-time-either".to_string(), "yesterday".to_string()));
        write_record(&path, peers);
        let pins = Pins::open(Some(path.clone()), "old-0", &fp_for("old-0")).expect("a record");
        assert!(pins.is_full());
        assert_eq!(pins.len(), MAX_PINS);

        // A new instance is not taken: not accepted, and nothing is changed.
        assert_eq!(pins.check("newcomer", &fp_of(0xabc)), Verdict::NoRoom);
        assert!(!Verdict::NoRoom.is_accepted());
        assert_eq!(
            pins.pin("newcomer", &fp_of(0xabc), "https://192.168.1.9:19529"),
            Verdict::NoRoom
        );
        assert!(!pins.is_pinned("newcomer"));
        assert_eq!(pins.len(), MAX_PINS);
        pins.flush();
        let kept = saved(&path)["peers"]
            .as_object()
            .expect("the peers")
            .clone();
        assert_eq!(kept.len(), MAX_PINS);
        assert!(kept.get("newcomer").is_none());
        for id in [
            "old-0",
            "old-1",
            "old-1996",
            "a-window-ago",
            "no-time",
            "no-time-either",
        ] {
            assert!(kept.contains_key(id), "{id}: gone");
        }

        // Another certificate for it is no more taken than the first, and what is recorded still is.
        assert_eq!(pins.pin("newcomer", &fp_of(0xabd), ""), Verdict::NoRoom);
        assert_eq!(pins.check("old-5", &fp_for("old-5")), Verdict::Same);
        assert_eq!(pins.check("old-5", &fp(0x55)), Verdict::Other);

        // And the person is told what happens.
        let problem = pins.problem().expect("it is said to be full");
        assert!(problem.contains("固定记录已满"), "{problem}");
        assert!(problem.contains("腾不出位置"), "{problem}");
        assert!(problem.contains("不会被信任"), "{problem}");
    }

    #[test]
    fn this_instance_s_own_record_never_gives_way() {
        let scratch = Scratch::new("pins-full-own");
        let path = scratch.path().join(PINS_FILE);
        // Full, and the only one in it still new is this instance itself.
        write_record(
            &path,
            (1..MAX_PINS)
                .map(|n| (format!("old-{n}"), hours_ago(48)))
                .collect(),
        );
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        assert_eq!(pins.len(), MAX_PINS);
        assert_eq!(pins.pin("newcomer", &fp(0x22), ""), Verdict::NoRoom);
        assert!(!pins.is_pinned("newcomer"));
        assert_eq!(pins.len(), MAX_PINS);
        assert_eq!(pins.check("alice", &fp(0x11)), Verdict::Same);
        // The entry is what whoever claims this instance's id with another key is refused by, full record or not.
        assert_eq!(pins.check("alice", &fp(0x12)), Verdict::Other);
        assert_eq!(pins.pin("alice", &fp(0x12), ""), Verdict::Other);
    }

    #[test]
    fn a_real_newcomer_is_recorded_after_the_record_has_been_filled() {
        let scratch = Scratch::new("pins-filled");
        let path = scratch.path().join(PINS_FILE);
        // Two thousand certificates shown within the hour, none of them a device anybody has: what filling the record looks like. A moment apart each, and in their order: of two recorded at the same moment the one whose id comes first gives way, and "filler-10" comes before "filler-2".
        let an_hour_ago = Utc::now() - chrono::TimeDelta::hours(1);
        let seen = |n: usize| {
            (an_hour_ago + chrono::TimeDelta::milliseconds(n as i64))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        };
        write_record(
            &path,
            (0..MAX_PINS - 1)
                .map(|n| (format!("filler-{n}"), seen(n)))
                .collect(),
        );
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        assert_eq!(pins.len(), MAX_PINS);
        assert!(pins.is_full());

        // A device seen for the first time after that is met, and marked new, in the place of the earliest of the fill. So is the next, and the one after.
        for (id, fingerprint, place) in [
            ("bob", 0x22, "https://192.168.1.5:19529"),
            ("carol", 0x33, "https://192.168.1.6:19529"),
            ("dave", 0x44, ""),
        ] {
            assert_eq!(
                pins.pin(id, &fp(fingerprint), place),
                Verdict::First,
                "{id}"
            );
            assert_eq!(pins.check(id, &fp(fingerprint)), Verdict::Same, "{id}");
            assert_eq!(
                pins.known(id, Utc::now()).and_then(|known| known.freshness),
                Some(Freshness::NewDevice),
                "{id}"
            );
            assert_eq!(pins.len(), MAX_PINS);
        }
        assert_eq!(
            pins.base_url_of("carol").as_deref(),
            Some("https://192.168.1.6:19529")
        );
        for gone in ["filler-0", "filler-1", "filler-2"] {
            assert_eq!(pins.check(gone, &fp_for(gone)), Verdict::First, "{gone}");
        }
        assert_eq!(pins.check("filler-3", &fp_for("filler-3")), Verdict::Same);
    }

    #[test]
    fn a_refusal_for_want_of_room_is_said_of_at_most_once_a_minute() {
        let refusals = Refusals::default();
        let start = Instant::now();
        assert!(refusals.due(start));
        // Not again until the interval has gone by, and then once.
        assert!(!refusals.due(start + REFUSAL_LOG_INTERVAL - Duration::from_millis(1)));
        assert!(!refusals.due(start + REFUSAL_LOG_INTERVAL / 2));
        assert!(refusals.due(start + REFUSAL_LOG_INTERVAL));
        assert!(!refusals.due(start + REFUSAL_LOG_INTERVAL + Duration::from_secs(1)));
        assert!(refusals.due(start + 2 * REFUSAL_LOG_INTERVAL));

        // Said of by the pin that refuses, and by nothing else the record does: not by the reading that goes on many times a second.
        let scratch = Scratch::new("pins-refused");
        let path = scratch.path().join(PINS_FILE);
        write_record(
            &path,
            (0..MAX_PINS)
                .map(|n| (format!("old-{n}"), hours_ago(48)))
                .collect(),
        );
        let pins = Pins::open(Some(path), "old-0", &fp_for("old-0")).expect("a record");
        assert_eq!(pins.refusals.said_at(), None);
        assert_eq!(pins.check("newcomer", &fp_of(0xabc)), Verdict::NoRoom);
        assert_eq!(pins.check("another", &fp_of(0xabd)), Verdict::NoRoom);
        assert_eq!(pins.known("newcomer", Utc::now()), None);
        assert_eq!(pins.refusals.said_at(), None);
        assert_eq!(pins.pin("newcomer", &fp_of(0xabc), ""), Verdict::NoRoom);
        let said = pins.refusals.said_at().expect("said of");
        assert!(said.elapsed() < REFUSAL_LOG_INTERVAL);
        // However many are refused after it, in a minute: the time is not moved.
        assert_eq!(pins.pin("newcomer", &fp_of(0xabc), ""), Verdict::NoRoom);
        assert_eq!(pins.pin("another", &fp_of(0xabd), ""), Verdict::NoRoom);
        assert_eq!(pins.refusals.said_at(), Some(said));
    }

    #[test]
    fn the_record_file_is_this_instance_s_alone() {
        let scratch = Scratch::new("pins-file");
        let path = scratch.path().join(PINS_FILE);
        Pins::open(Some(path.clone()), "alice", &fp(0x11))
            .expect("a record")
            .flush();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("the file")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(entries(scratch.path()), [PINS_FILE]);
        let file = saved(&path);
        assert_eq!(file["version"], 1);
        let alice = &file["peers"]["alice"];
        assert_eq!(alice["fingerprint"], fp(0x11));
        assert!(!alice["firstSeenAt"].as_str().unwrap_or("").is_empty());
        // Nothing is written for what is not known.
        assert!(alice.get("baseUrl").is_none());
        assert!(alice.get("trustedAt").is_none());

        // A record kept nowhere is still a record.
        let nowhere = Pins::open(None, "alice", &fp(0x11)).expect("a record");
        assert_eq!(nowhere.path(), None);
        nowhere.pin("bob", &fp(0x22), "");
        assert_eq!(nowhere.check("bob", &fp(0x22)), Verdict::Same);

        // This instance recorded under another key is this instance under its own.
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "version": 1,
                "peers": { "alice": { "fingerprint": fp(0x99) }, "bob": { "fingerprint": fp(0x22) } }
            }))
            .expect("JSON"),
        )
        .expect("write the file");
        let again = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        assert_eq!(again.check("alice", &fp(0x11)), Verdict::Same);
        assert_eq!(again.check("alice", &fp(0x99)), Verdict::Other);
        assert_eq!(again.check("bob", &fp(0x22)), Verdict::Same);

        // Without an identity there is no record: an impostor could not be told from this instance.
        assert!(Pins::open(Some(path.clone()), "bad id", &fp(0x11)).is_err());
        assert!(Pins::open(Some(path.clone()), "alice", "not a fingerprint").is_err());
    }

    #[test]
    fn a_replaced_instance_keeps_its_first_sight_and_is_no_longer_known() {
        let scratch = Scratch::new("pins-replaced");
        let path = scratch.path().join(PINS_FILE);
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        pins.pin("bob", &fp(0x22), "https://192.168.1.5:19529");
        assert!(pins.acknowledge("bob"));
        pins.flush();
        let bob = saved(&path)["peers"]["bob"].clone();
        let first_sight = bob["firstSeenAt"]
            .as_str()
            .expect("when it was first seen")
            .to_string();
        assert_eq!(bob["baseUrl"], "https://192.168.1.5:19529");
        assert!(bob.get("trustedAt").is_none());
        assert!(
            bob["acknowledgedAt"]
                .as_str()
                .is_some_and(|said| said.parse::<DateTime<Utc>>().is_ok()),
            "{bob}"
        );

        // Under another certificate, and where that one proved itself: still first seen when it was, trusted when replaced, and not known any more.
        std::thread::sleep(Duration::from_millis(20));
        assert!(pins.replace("bob", &fp(0x23), "https://192.168.1.9:19529"));
        pins.flush();
        let bob = saved(&path)["peers"]["bob"].clone();
        assert_eq!(bob["fingerprint"], fp(0x23));
        assert_eq!(bob["firstSeenAt"], first_sight);
        assert_eq!(bob["baseUrl"], "https://192.168.1.9:19529");
        let trusted = bob["trustedAt"]
            .as_str()
            .expect("when it came to be trusted")
            .to_string();
        assert!(
            trusted.parse::<DateTime<Utc>>().expect("a time")
                > first_sight.parse::<DateTime<Utc>>().expect("a time")
        );
        assert!(bob.get("acknowledgedAt").is_none());
        assert_eq!(entries(scratch.path()), [PINS_FILE]);
        assert_eq!(pins.check("bob", &fp(0x23)), Verdict::Same);
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Other);

        // The certificate that is recorded already is no other one: nothing is changed, and the file is not written.
        let written = pins.writes();
        assert!(!pins.replace("bob", &fp(0x23), "https://192.168.1.10:19529"));
        assert_eq!(saved(&path)["peers"]["bob"], bob);
        pins.flush();
        assert_eq!(pins.writes(), written);

        // Nor is there anything to change for what is not recorded, or could not be.
        for (id, fingerprint) in [
            ("nobody", fp(0x33).as_str()),
            ("bob", "abc"),
            ("bad id", fp(0x33).as_str()),
        ] {
            assert!(!pins.replace(id, fingerprint, ""), "{id:?}");
        }
        assert_eq!(pins.len(), 2);
        assert!(!pins.is_pinned("nobody"));
        assert_eq!(saved(&path)["peers"]["bob"], bob);

        // Read again, it is all still there, and the instance is one whose identity changed until the person says they know it, however much time goes by.
        drop(pins);
        let again = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("the record again");
        assert_eq!(
            again.fingerprint_of("bob").as_deref(),
            Some(fp(0x23).as_str())
        );
        let marked = |at: DateTime<Utc>| again.known("bob", at).and_then(|known| known.freshness);
        assert_eq!(marked(Utc::now()), Some(Freshness::IdentityChanged));
        assert_eq!(
            marked(Utc::now() + chrono::TimeDelta::days(4000)),
            Some(Freshness::IdentityChanged)
        );
        // Said to be known, and it is not marked any more: the record as it stands is what they said they know.
        assert!(again.acknowledge("bob"));
        assert_eq!(marked(Utc::now()), None);
        assert_eq!(marked(Utc::now() + chrono::TimeDelta::days(4000)), None);
        // Which is written, and read back: when it was said to be known is later than when it came to be trusted, and both are still in the file.
        again.flush();
        let file = saved(&path);
        let when = |field: &str| {
            file["peers"]["bob"][field]
                .as_str()
                .and_then(|said| said.parse::<DateTime<Utc>>().ok())
                .unwrap_or_else(|| panic!("{field} does not say when: {file}"))
        };
        assert!(when("acknowledgedAt") > when("trustedAt"));
        let read_again = Pins::open(Some(path), "alice", &fp(0x11)).expect("the record once more");
        assert_eq!(
            read_again
                .known("bob", Utc::now() + chrono::TimeDelta::days(4000))
                .and_then(|known| known.freshness),
            None
        );
    }

    #[test]
    fn an_instance_is_new_for_a_day_and_known_once_the_person_says_so() {
        let scratch = Scratch::new("pins-new");
        let path = scratch.path().join(PINS_FILE);
        let at = "2026-12-01T12:00:00.000Z"
            .parse::<DateTime<Utc>>()
            .expect("a moment");
        let window = chrono::TimeDelta::from_std(NEW_INSTANCE_WINDOW).expect("a day is not long");
        assert_eq!(window, chrono::TimeDelta::days(1));
        let write = |peers: Value| {
            std::fs::write(
                &path,
                serde_json::to_vec(&json!({ "version": 1, "peers": peers })).expect("JSON"),
            )
            .expect("write the file")
        };
        let read = || Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        let marked = |pins: &Pins, now: DateTime<Utc>| {
            pins.known("bob", now).and_then(|known| known.freshness)
        };

        // Nothing is said of an instance that was never recorded, and saying it is known does not make it one.
        {
            let pins = read();
            assert_eq!(pins.known("bob", at), None);
            assert!(!pins.acknowledge("bob"));
            assert!(!pins.is_pinned("bob"));
            assert_eq!(pins.known("bob", at), None);
            assert_eq!(pins.len(), 1);
        }

        // A record with a first sight written down, so that the window is measured from a moment and not from now.
        let first_sight = "2026-01-01T00:00:00.000Z"
            .parse::<DateTime<Utc>>()
            .expect("a moment");
        write(
            json!({ "bob": { "fingerprint": fp(0x22), "firstSeenAt": "2026-01-01T00:00:00.000Z" } }),
        );
        let pins = read();
        assert_eq!(marked(&pins, first_sight), Some(Freshness::NewDevice));
        assert_eq!(
            marked(
                &pins,
                first_sight + window - chrono::TimeDelta::milliseconds(1)
            ),
            Some(Freshness::NewDevice)
        );
        assert_eq!(marked(&pins, first_sight + window), None);
        assert_eq!(
            marked(&pins, first_sight + chrono::TimeDelta::days(365)),
            None
        );
        // A clock that has gone back since: no older for that.
        assert_eq!(
            marked(&pins, first_sight - chrono::TimeDelta::days(30)),
            Some(Freshness::NewDevice)
        );
        assert_eq!(
            pins.known("bob", at).map(|known| known.safety_code),
            Some(safety_code(&fp(0x22)))
        );

        // Known, by the person's word: not new from then on, today or in ten years. It is still the same instance by the same certificate.
        assert!(pins.acknowledge("bob"));
        assert_eq!(marked(&pins, first_sight), None);
        assert_eq!(marked(&pins, at), None);
        assert_eq!(marked(&pins, at + chrono::TimeDelta::days(3650)), None);
        assert_eq!(
            pins.known("bob", at).map(|known| known.safety_code),
            Some(safety_code(&fp(0x22)))
        );
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
        drop(pins);

        // When it was first seen is not a time that reads: whether it is new is not said.
        for said in ["", "yesterday", "2026-13-45T00:00:00Z", "1764571200"] {
            write(json!({ "bob": { "fingerprint": fp(0x22), "firstSeenAt": said } }));
            let pins = read();
            assert_eq!(marked(&pins, at), None, "{said:?}");
            assert_eq!(marked(&pins, first_sight), None, "{said:?}");
            // A certificate that was replaced is known as that whatever the record says of when the instance was first seen: only the person's word makes it otherwise.
            write(
                json!({ "bob": { "fingerprint": fp(0x22), "firstSeenAt": said, "trustedAt": "2026-06-01T00:00:00.000Z" } }),
            );
            let pins = read();
            assert_eq!(
                marked(&pins, at),
                Some(Freshness::IdentityChanged),
                "{said:?}"
            );
            assert!(pins.acknowledge("bob"));
            assert_eq!(marked(&pins, at), None, "{said:?}");
        }
    }

    #[test]
    fn a_record_trusted_by_the_version_before_is_changed_until_the_person_knows_it() {
        let scratch = Scratch::new("pins-trusted");
        let path = scratch.path().join(PINS_FILE);
        let at = "2026-12-08T12:00:00.000Z"
            .parse::<DateTime<Utc>>()
            .expect("a moment");
        let write = |peers: Value| {
            std::fs::write(
                &path,
                serde_json::to_vec(&json!({ "version": 1, "peers": peers })).expect("JSON"),
            )
            .expect("write the file")
        };
        let read = || Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        let marked = |pins: &Pins, id: &str, now: DateTime<Utc>| {
            pins.known(id, now).and_then(|known| known.freshness)
        };

        // What the version that ran under Node wrote: `trustedAt` after its "trust the new identity", and nothing to say the person has seen the instance since.
        write(json!({
            "bob": { "fingerprint": fp(0x22), "firstSeenAt": "2025-01-01T00:00:00.000Z", "trustedAt": "2026-06-01T00:00:00.000Z" },
            "carol": { "fingerprint": fp(0x33), "firstSeenAt": "2026-12-08T00:00:00.000Z" },
            "dave": { "fingerprint": fp(0x44), "baseUrl": "https://192.168.1.7:19529" },
        }));
        let pins = read();
        // The one trusted anew is shown as changed, however long ago that was and however long ago it was first met: nobody has said they know it since.
        assert_eq!(marked(&pins, "bob", at), Some(Freshness::IdentityChanged));
        assert_eq!(
            marked(&pins, "bob", at + chrono::TimeDelta::days(3650)),
            Some(Freshness::IdentityChanged)
        );
        // The other was only met that morning, and is a new device for exactly as long as the window lasts from when.
        assert_eq!(marked(&pins, "carol", at), Some(Freshness::NewDevice));
        assert_eq!(
            marked(&pins, "carol", at + chrono::TimeDelta::days(4)),
            None
        );
        // One met at a time the record does not say: nothing is said of its being new.
        assert_eq!(marked(&pins, "dave", at), None);
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
        assert_eq!(
            pins.base_url_of("dave").as_deref(),
            Some("https://192.168.1.7:19529")
        );

        // Once the person says they know it, it is known.
        assert!(pins.acknowledge("bob"));
        assert_eq!(marked(&pins, "bob", at), None);
        assert_eq!(
            marked(&pins, "bob", at + chrono::TimeDelta::days(3650)),
            None
        );
        // And written as such: `trustedAt` is kept, and `acknowledgedAt` is there from then on.
        pins.flush();
        let bob = &saved(&path)["peers"]["bob"];
        assert_eq!(bob["trustedAt"], "2026-06-01T00:00:00.000Z");
        assert!(
            bob["acknowledgedAt"]
                .as_str()
                .is_some_and(|said| said.parse::<DateTime<Utc>>().is_ok()),
            "{bob}"
        );
        let again = read();
        assert_eq!(marked(&again, "bob", at), None);
        assert_eq!(marked(&again, "carol", at), Some(Freshness::NewDevice));
        assert!(saved(&path)["peers"]["carol"]
            .get("acknowledgedAt")
            .is_none());
        // The file still says what the version before wrote of where dave is, and nothing else of him but when he was first seen, which it says of everybody.
        let dave = saved(&path)["peers"]["dave"].clone();
        assert_eq!(dave["baseUrl"], "https://192.168.1.7:19529");
        assert_eq!(dave.as_object().expect("an entry").len(), 3);
        assert!(
            dave.get("trustedAt").is_none() && dave.get("acknowledgedAt").is_none(),
            "{dave}"
        );
    }

    #[test]
    fn an_older_file_without_addresses_loads_and_addresses_are_written_only_when_known() {
        let scratch = Scratch::new("pins-older");
        let path = scratch.path().join(PINS_FILE);
        // What an earlier version wrote: no addresses at all.
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "version": 1,
                "peers": {
                    "bob": { "fingerprint": fp(0x22), "firstSeenAt": "2026-01-01T00:00:00.000Z" }
                }
            }))
            .expect("JSON"),
        )
        .expect("write the file");
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
        assert_eq!(pins.base_url_of("bob").as_deref(), Some(""));
        pins.flush();
        assert!(saved(&path)["peers"]["bob"].get("baseUrl").is_none());

        pins.pin("bob", &fp(0x22), "https://192.168.1.5:19529");
        pins.flush();
        assert_eq!(
            saved(&path)["peers"]["bob"]["baseUrl"],
            "https://192.168.1.5:19529"
        );
        // The file of before, read again, knows it.
        let again = Pins::open(Some(path), "alice", &fp(0x11)).expect("a record");
        assert_eq!(
            again.base_url_of("bob").as_deref(),
            Some("https://192.168.1.5:19529")
        );
    }

    #[test]
    fn entries_that_do_not_make_sense_are_left_out_and_the_rest_are_kept() {
        let scratch = Scratch::new("pins-entries");
        let path = scratch.path().join(PINS_FILE);
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "version": 1,
                "peers": {
                    "bob": { "fingerprint": fp(0x22) },
                    "carol": { "fingerprint": fp(0x33), "firstSeenAt": 7, "baseUrl": false, "trustedAt": "2026-02-02T00:00:00.000Z", "acknowledgedAt": 7 },
                    "dave": { "fingerprint": fp(0x44).to_uppercase() },
                    "not an id": { "fingerprint": fp(0x55) },
                    "erin": { "fingerprint": "zz" },
                    "frank": { "fingerprint": "" },
                    "grace": {},
                    "heidi": "nothing",
                    "ivan": { "fingerprint": fp_of(0x66), "acknowledgedAt": "2026-03-03T00:00:00.000Z", "extra": [1, 2, 3] }
                }
            }))
            .expect("JSON"),
        )
        .expect("write the file");
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        assert_eq!(pins.len(), 5);
        assert_eq!(pins.check("alice", &fp(0x11)), Verdict::Same);
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
        assert_eq!(pins.check("carol", &fp(0x33)), Verdict::Same);
        // A fingerprint in the other case is still the fingerprint it is: the instance is not new.
        assert_eq!(pins.check("dave", &fp(0x44)), Verdict::Same);
        assert_eq!(pins.check("ivan", &fp_of(0x66)), Verdict::Same);
        // Those left out are new again, which is why only what cannot be understood at all is.
        for gone in ["erin", "frank", "grace", "heidi"] {
            assert_eq!(pins.check(gone, &fp_of(0x77)), Verdict::First, "{gone}");
        }
        assert_eq!(pins.check("not an id", &fp_of(0x77)), Verdict::Other);
        assert_eq!(pins.problem(), None);
        // A field nobody checks is tidied, and what the person approved is kept.
        pins.flush();
        let file = saved(&path);
        assert_eq!(file["peers"].as_object().expect("the peers").len(), 5);
        assert_eq!(file["peers"]["dave"]["fingerprint"], fp(0x44));
        let carol = &file["peers"]["carol"];
        assert_eq!(carol["firstSeenAt"], "");
        assert!(carol.get("baseUrl").is_none());
        assert_eq!(carol["trustedAt"], "2026-02-02T00:00:00.000Z");
        // What is not a time said of the person's word is no word at all; one that is a time is kept.
        assert!(carol.get("acknowledgedAt").is_none());
        assert_eq!(
            file["peers"]["ivan"]["acknowledgedAt"],
            "2026-03-03T00:00:00.000Z"
        );
        assert!(file["peers"]["ivan"].get("extra").is_none());
        // And read as what it is: the one is known, the other is one whose certificate changed and nobody has said they know it since.
        let at = "2026-12-01T00:00:00.000Z"
            .parse::<DateTime<Utc>>()
            .expect("a moment");
        let marked = |id: &str| pins.known(id, at).and_then(|known| known.freshness);
        assert_eq!(marked("carol"), Some(Freshness::IdentityChanged));
        assert_eq!(marked("ivan"), None);
        assert_eq!(
            marked("bob"),
            None,
            "met long enough ago not to be new any more, if it ever said when"
        );
        assert_eq!(marked("dave"), None);
        assert_eq!(marked("erin"), None, "not in the record");
    }

    #[test]
    fn the_safety_code_is_counted_from_the_fingerprint_and_from_nothing_else() {
        // Three groups of four upper-case hex digits, with a space between the groups and nothing else.
        let well_spelled = |code: &str| {
            let groups: Vec<&str> = code.split(' ').collect();
            code.len() == 14
                && groups.len() == 3
                && groups.iter().all(|group| {
                    group.len() == 4
                        && group
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'A'..=b'F').contains(&byte))
                })
        };

        let fingerprint = "0123456789abcdef".repeat(4);
        // Counted here from the bytes of the fingerprint, and spelled by hand: the first six bytes, upper case, in three groups.
        let digest: [u8; 32] = Sha256::digest(fingerprint.as_bytes()).into();
        let digits: String = digest.iter().map(|byte| format!("{byte:02X}")).collect();
        let counted = format!("{} {} {}", &digits[0..4], &digits[4..8], &digits[8..12]);
        let code = safety_code(&fingerprint);
        assert_eq!(code, counted);
        // The same as `shasum` says of the same text, spelled the same way.
        assert_eq!(code, "A8AE 6E6E E929");
        assert!(well_spelled(&code), "{code}");

        // One digit of the fingerprint different is another code altogether: the last digit of the first block.
        let other = format!("{}e{}", &fingerprint[..15], &fingerprint[16..]);
        assert_eq!(other.len(), fingerprint.len());
        assert_ne!(other, fingerprint);
        assert_eq!(
            other
                .bytes()
                .zip(fingerprint.bytes())
                .filter(|(a, b)| a != b)
                .count(),
            1
        );
        let digest: [u8; 32] = Sha256::digest(other.as_bytes()).into();
        let digits: String = digest.iter().map(|byte| format!("{byte:02X}")).collect();
        let code_of_other = safety_code(&other);
        assert_eq!(
            code_of_other,
            format!("{} {} {}", &digits[0..4], &digits[4..8], &digits[8..12])
        );
        // As `shasum` says of it too.
        assert_eq!(code_of_other, "CF3F 9123 603E");
        assert!(well_spelled(&code_of_other), "{code_of_other}");
        // Upper case is another fingerprint, and so another code: the fingerprint is taken as it is written.
        assert_ne!(safety_code(&fingerprint.to_uppercase()), code);

        // And it is the code of the certificate an instance is known by, and of nothing else about the instance.
        let pins = Pins::open(None, "alice", &fp(0x11)).expect("a record");
        pins.pin("bob", &fingerprint, "https://192.168.1.5:19529");
        assert_eq!(
            pins.known("bob", Utc::now()).map(|known| known.safety_code),
            Some("A8AE 6E6E E929".to_string())
        );
        pins.replace("bob", &other, "https://192.168.1.6:19529");
        assert_eq!(
            pins.known("bob", Utc::now()).map(|known| known.safety_code),
            Some("CF3F 9123 603E".to_string())
        );
    }

    #[test]
    fn a_file_that_cannot_be_read_is_set_aside_and_never_written_over() {
        let not_a_record: [(&str, Vec<u8>); 7] = [
            ("not-json", b"{ not json".to_vec()),
            ("empty", Vec::new()),
            ("array", b"[]".to_vec()),
            ("string", b"\"a string\"".to_vec()),
            ("no-peers", b"{\"nope\":1}".to_vec()),
            ("peers-list", b"{\"peers\":[]}".to_vec()),
            ("nothing", b"null".to_vec()),
        ];
        for (said, content) in not_a_record {
            let scratch = Scratch::new(&format!("pins-corrupt-{said}"));
            let path = scratch.path().join(PINS_FILE);
            std::fs::write(&path, &content).expect("write the file");

            let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
            pins.flush();
            let problem = pins.problem().expect("it is said of");
            assert!(problem.contains("固定记录文件"), "{said}: {problem}");
            assert!(problem.contains("已不再使用"), "{said}: {problem}");
            assert!(problem.contains("记录从空表开始"), "{said}: {problem}");
            assert!(
                problem.contains("之前认识的实例要重新确认"),
                "{said}: {problem}"
            );

            // The file is there under a name that says what it is, exactly as it was.
            let names = entries(scratch.path());
            let kept: Vec<&String> = names
                .iter()
                .filter(|name| name.starts_with("peer-certificates.corrupt-"))
                .collect();
            assert_eq!(kept.len(), 1, "{said}: {names:?}");
            let kept_name = kept[0];
            assert!(kept_name.ends_with(".json"), "{kept_name}");
            assert_eq!(
                std::fs::read(scratch.path().join(kept_name)).expect("what was kept"),
                content,
                "{said}"
            );
            // And a new file holds a record with this instance alone.
            assert!(names.contains(&PINS_FILE.to_string()), "{names:?}");
            let file = saved(&path);
            assert_eq!(
                file["peers"].as_object().expect("the peers").len(),
                1,
                "{said}"
            );
            assert_eq!(file["peers"]["alice"]["fingerprint"], fp(0x11));
            assert_eq!(pins.check("bob", &fp(0x22)), Verdict::First);
        }

        // A directory where the file should be reads as nothing.
        let scratch = Scratch::new("pins-corrupt-directory");
        let path = scratch.path().join(PINS_FILE);
        std::fs::create_dir(&path).expect("a directory");
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        pins.flush();
        let problem = pins.problem().expect("it is said of");
        assert!(problem.contains("固定记录文件读不出来"), "{problem}");
        let names = entries(scratch.path());
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(names
            .iter()
            .any(|name| name.starts_with("peer-certificates.corrupt-")));
        assert!(path.is_file());

        // Two in a row are both kept.
        let scratch = Scratch::new("pins-corrupt-twice");
        let path = scratch.path().join(PINS_FILE);
        for content in [b"one".to_vec(), b"two".to_vec()] {
            std::fs::write(&path, &content).expect("write the file");
            Pins::open(Some(path.clone()), "alice", &fp(0x11))
                .expect("a record")
                .flush();
        }
        let kept: Vec<String> = entries(scratch.path())
            .into_iter()
            .filter(|name| name.starts_with("peer-certificates.corrupt-"))
            .collect();
        assert_eq!(kept.len(), 2, "{kept:?}");
        let mut contents: Vec<Vec<u8>> = kept
            .iter()
            .map(|name| std::fs::read(scratch.path().join(name)).expect("what was kept"))
            .collect();
        contents.sort();
        assert_eq!(contents, [b"one".to_vec(), b"two".to_vec()]);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_because_of_its_permissions_is_set_aside_too() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = Scratch::new("pins-corrupt-closed");
        let path = scratch.path().join(PINS_FILE);
        std::fs::write(&path, b"{ not json").expect("write the file");
        let mut closed = std::fs::metadata(&path).expect("the file").permissions();
        closed.set_mode(0o000);
        std::fs::set_permissions(&path, closed).expect("close the file");
        if std::fs::read(&path).is_ok() {
            // Run as somebody who is allowed anything: nothing to test here.
            return;
        }
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        pins.flush();
        let problem = pins.problem().expect("it is said of");
        assert!(problem.contains("固定记录文件读不出来"), "{problem}");
        assert!(problem.contains("记录从空表开始"), "{problem}");
        let names = entries(scratch.path());
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(path.is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_nor_moved_is_left_exactly_as_it_is() {
        let scratch = Scratch::new("pins-stuck");
        let path = scratch.path().join(PINS_FILE);
        let corrupt = b"{ not json".to_vec();
        std::fs::write(&path, &corrupt).expect("write the file");
        let pins = {
            let _locked = Locked::lock(scratch.path());
            let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
            let problem = pins.problem().expect("it is said of");
            assert!(problem.contains("固定记录文件"), "{problem}");
            assert!(problem.contains("也挪不开"), "{problem}");
            assert!(problem.contains("原文件原样保留"), "{problem}");
            assert!(problem.contains("只放在内存里"), "{problem}");
            pins
        };
        // Nothing is ever written over it, whatever is recorded.
        pins.pin("bob", &fp(0x22), "");
        pins.flush();
        pins.flush_if_due();
        assert_eq!(std::fs::read(&path).expect("the file"), corrupt);
        assert_eq!(entries(scratch.path()), [PINS_FILE]);
        // And the record still works, for as long as this instance runs.
        assert_eq!(pins.check("alice", &fp(0x11)), Verdict::Same);
        assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
        assert_eq!(pins.check("bob", &fp(0x23)), Verdict::Other);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_written_is_tried_again_until_it_can() {
        let scratch = Scratch::new("pins-unwritable");
        let path = scratch.path().join(PINS_FILE);
        let pins = Pins::open(Some(path.clone()), "alice", &fp(0x11)).expect("a record");
        pins.flush();
        let original = std::fs::read(&path).expect("the file");
        let written = pins.writes();

        let problem = {
            let _locked = Locked::lock(scratch.path());
            assert_eq!(pins.pin("bob", &fp(0x22), ""), Verdict::First);
            pins.flush();
            let problem = pins.problem().expect("it is said of");
            assert!(problem.contains("固定记录写不进去"), "{problem}");
            assert!(problem.contains("会自动重试"), "{problem}");
            // The table is as it was made, and the file as it was.
            assert_eq!(pins.check("bob", &fp(0x22)), Verdict::Same);
            assert_eq!(std::fs::read(&path).expect("the file"), original);
            assert_eq!(pins.writes(), written);
            // Said of once however many times it is tried, and nothing is left behind by the trying.
            pins.pin("carol", &fp(0x33), "");
            pins.flush();
            assert_eq!(pins.problem().as_deref(), Some(problem.as_str()));
            assert_eq!(entries(scratch.path()), [PINS_FILE]);
            problem
        };

        // Writable again: the next time it is due, it is written, and nothing is the matter any more.
        std::thread::sleep(WRITE_INTERVAL + Duration::from_millis(50));
        pins.flush_if_due();
        assert_eq!(pins.writes(), written + 1);
        assert_eq!(pins.problem(), None, "{problem} was the matter");
        let file = saved(&path);
        assert_eq!(file["peers"]["bob"]["fingerprint"], fp(0x22));
        assert_eq!(file["peers"]["carol"]["fingerprint"], fp(0x33));
        assert_eq!(file["peers"].as_object().expect("the peers").len(), 3);
    }

    #[test]
    fn a_record_in_memory_only_is_never_written() {
        let pins = Pins::open(None, "alice", &fp(0x11)).expect("a record");
        pins.pin("bob", &fp(0x22), "https://192.168.1.5:19529");
        pins.flush();
        assert_eq!(pins.writes(), 0);
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some("https://192.168.1.5:19529")
        );
        assert_eq!(pins.problem(), None);
        assert!(
            !format!("{pins:?}").contains("bob"),
            "the table is not printed"
        );
    }
}
