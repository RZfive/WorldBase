//! The business of the online groups over the real channel.
//!
//! Everything else in this directory runs the service over a channel that is
//! a function call, and says so at the top of its file. This is the
//! exception: two or three instances in one process, each with a channel of
//! its own, which find each other through announcements put into their
//! discovery by hand. Nothing is multicast and nothing listens anywhere but
//! the loopback, so these tests may run while the user's own WorldBase is on
//! the network without either seeing the other (see `crate::testing::real`).
//!
//! What only this can show: who a request is from is whatever certificate was
//! proved on the connection, which certificate an instance is known by is
//! what a handshake wrote down, and what becomes of a request when the two
//! disagree. The words the channel refuses by are written out below as the
//! person reads them, and what comes back is compared with them and with
//! nothing of the channel's own.
//!
//! Whatever crosses the channel is waited for until it is there, and nothing
//! is slept for. That a request was refused before it was sent is known by
//! the words it failed with: anything that had been sent would have come back
//! with the other side's. Where an instance announces itself is asked only
//! when what it announces holds against the record; `trust.rs` is where that
//! is shown.

mod channel;
mod flow;
mod hosted;
mod relay;
mod trust;

use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use worldbase_lan::channel::{LanError, PeerRequest};

use super::{at, list, message, text};
use crate::testing::real::Instance;
use crate::types::{InboxStatus, InboxType, Message};

/// The words the channel refuses and fails by, written out as the person
/// reads them.
mod said {
    use super::LanError;

    pub(crate) const UNTRUSTED_PEER: &str = "对方的身份证书和之前记录的不一致，已拒绝连接。";
    // The channel's own words, which the groups say of the same instance as
    // well: `crate::messages::LINK_OUTDATED` is this very sentence.
    pub(crate) const OUTDATED_PEER: &str =
        "对方的 WorldBase 版本过旧，不支持加密通信，无法互通。请让对方升级。";
    pub(crate) const INSTANCE_NOT_FOUND: &str =
        "没有找到这台设备，没有改动：它原来的地址和现在通告的地址上，都没有能证明是它的应答。";
    pub(crate) const OWN_INSTANCE: &str = "不能重新信任本实例自己。";
    // What this end of the channel answers an instance that comes with a
    // certificate other than the one it is recorded by here: said for the
    // person at that end, of what they have to do about it.
    pub(crate) const REPLACED_CERTIFICATE: &str =
        "对方的记录里是本机原来的证书。本机的证书换过了，请让对方在设备列表里核对安全码后点「信任新身份」。";

    /// How a request to an instance whose certificate is not the one on
    /// record is refused, before anything is sent: where it is known and
    /// where it says it is being one place, and nobody else having it.
    pub(crate) fn untrusted() -> LanError {
        LanError::Untrusted {
            message: UNTRUSTED_PEER.to_string(),
        }
    }

    /// The same, to one of a version that cannot talk over the channel.
    pub(crate) fn outdated() -> LanError {
        LanError::Unreachable {
            message: OUTDATED_PEER.to_string(),
        }
    }
}

/// One entry of the list of peers, by instance id, or nothing where there is
/// none.
fn entry_of<'a>(state: &'a Value, instance_id: &str) -> Option<&'a Value> {
    list(state, "discovery.peers")
        .iter()
        .find(|entry| at(entry, "instanceId") == instance_id)
}

/// The same, of an instance.
fn find<'a>(state: &'a Value, of: &Instance) -> Option<&'a Value> {
    entry_of(state, &of.id())
}

/// An instance's entry in the list of peers, as the window reads it. Fails
/// the test where it is not listed.
#[track_caller]
fn listed<'a>(state: &'a Value, of: &Instance) -> &'a Value {
    find(state, of).unwrap_or_else(|| {
        panic!(
            "{} is not in the list of peers: {}",
            of.name(),
            at(state, "discovery.peers")
        )
    })
}

/// One field of an instance's entry in the list of peers.
#[track_caller]
fn shown<'a>(state: &'a Value, of: &Instance, field: &str) -> &'a Value {
    at(listed(state, of), field)
}

/// How an instance may be talked to, as the word the window is given.
fn link_of(state: &Value, of: &Instance) -> String {
    text(listed(state, of), "link").to_string()
}

/// An inbox entry as the window shows it, by id. Fails the test where the
/// state shows none.
#[track_caller]
fn inbox_entry<'a>(state: &'a Value, id: &str) -> &'a Value {
    list(state, "inbox")
        .iter()
        .find(|item| at(item, "id") == id)
        .unwrap_or_else(|| panic!("no inbox entry {id} in {}", at(state, "inbox")))
}

/// The fingerprint of a certificate, counted here and by nothing of the
/// channel's: SHA-256 of the certificate exactly as it was signed, in
/// lowercase hex. Fails the test where the certificate does not read.
fn fingerprint_counted_here(certificate: &str) -> String {
    let body: String = certificate
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let signed = base64::engine::general_purpose::STANDARD
        .decode(body)
        .unwrap_or_else(|error| panic!("a certificate does not read as PEM: {error}"));
    Sha256::digest(&signed)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The safety code of a certificate, counted the same way: the fingerprint
/// above, hashed again, and the first six bytes of that in uppercase, in three
/// groups of four. What the list shows beside an instance is compared with
/// this, and never with the channel's own arithmetic.
fn code_counted_here(certificate: &str) -> String {
    let digest = Sha256::digest(fingerprint_counted_here(certificate).as_bytes());
    let digits: String = digest[..6]
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect();
    format!("{} {} {}", &digits[0..4], &digits[4..8], &digits[8..12])
}

/// What `instance`'s channel has written down of `of`, as its record of peer
/// certificates stands on the disk. Nothing where it has written none.
fn recorded(instance: &Instance, of: &Instance) -> Value {
    instance.record()["peers"][of.id()].clone()
}

/// Waits until what `instance` has on the disk says of `of` is what it holds
/// at the moment: `of` recorded by the certificate it has now, where it proved
/// itself last. The record is written at most twice a second, so the file is
/// waited for and not read on the strength of what went before. Returns the
/// entry as it was written.
///
/// The reading of the state that comes first is what has `of`'s list read,
/// and the list being read is the handshake that records `of`: an instance is
/// written down when it is talked to, and nothing talks to it until somebody
/// looks at who is on the network.
async fn written_down(instance: &Instance, of: &Instance) -> Value {
    let (fingerprint, at) = (of.fingerprint(), of.origin());
    instance.state().await;
    instance
        .wait_for("the record to be written out", || {
            let entry = recorded(instance, of);
            entry["fingerprint"] == fingerprint.as_str() && entry["baseUrl"] == at.as_str()
        })
        .await;
    recorded(instance, of)
}

/// Makes a group on `owner` and returns its id.
async fn group_on(owner: &Instance, input: Value) -> String {
    text(&owner.call("create", json!([input])).await, "id").to_string()
}

/// Names an instance, as a person does before anybody else sees it.
async fn named(node: &Instance, name: &str) {
    node.call("saveIdentity", json!([{ "displayName": name }]))
        .await;
}

/// Puts `guest` into one of `owner`'s groups the way a person joins: by
/// asking over the channel, let in by the owner's yes, with nothing to take
/// up afterwards. Returns the id of the request as both of them keep it.
async fn admitted(owner: &Instance, guest: &Instance, group: &str, role: &str) -> String {
    let asked = guest
        .call("requestJoin", json!([owner.id(), group, role]))
        .await;
    assert_eq!(text(&asked, "status"), "pending", "{asked}");
    let id = text(&asked, "id").to_string();
    owner
        .wait_for("the request to arrive", || {
            owner.inbox().iter().any(|item| item.id == id)
        })
        .await;
    owner.call("decideJoinRequest", json!([&id, true])).await;
    guest
        .wait_for("to be let in", || guest.group(group).is_some())
        .await;
    id
}

/// The message `content` in `group`, as `node` has it once it has arrived
/// there.
async fn arrived(node: &Instance, group: &str, content: &str) -> Message {
    node.wait_for("a message to arrive", || {
        node.group(group).is_some_and(|group| {
            group
                .messages
                .iter()
                .any(|message| message.content == content)
        })
    })
    .await;
    message(&node.the_group(group), content).clone()
}

/// The invitation credential on an instance's copy of a group, as it is on the
/// disk. Empty where the copy holds none.
fn credential(node: &Instance, group: &str) -> String {
    text(&node.group_file(group), "inviteToken").to_string()
}

/// The card of a command-line platform, as the host of the TypeScript suite
/// knew it.
fn cli_card(id: &str, name: &str) -> Value {
    let mut card = crate::testing::host::agent_card(id, name);
    let fields = card
        .as_object_mut()
        .unwrap_or_else(|| panic!("a card is an object"));
    fields.insert("providerId".to_string(), json!("local-cli"));
    fields.insert("modelId".to_string(), json!("claude"));
    fields.insert("icon".to_string(), json!("⌘"));
    card
}

/// A request for `of`'s list, as the service makes one when it reads it: for
/// that instance, at the address it announces.
fn asking(of: &Instance) -> PeerRequest {
    PeerRequest::get(of.id(), of.origin(), "/api/online-groups/profile")
}

/// Makes `instance` into another certificate: its channel is stopped and
/// started again over an empty directory of its own, so with the same id and
/// with another key and another certificate. Its groups are as they were.
/// `port` is where it listens from then on (`0`: wherever there is room).
async fn under_another_certificate(instance: &Instance, port: u16) {
    let anew = instance.dir().join("certificate-made-again");
    instance.stop().await;
    instance.start_channel(port, &anew).await;
}

/// Waits until `instance` lists `of` under a certificate other than the one it
/// is recorded by: as one that cannot be talked to, with the code of the
/// certificate `of` announces with now, and with neither a mark nor a list.
/// Returns the state as it was read.
async fn seen_changed(instance: &Instance, of: &Instance) -> Value {
    let code = code_counted_here(&of.certificate());
    let origin = of.origin();
    instance
        .wait_state(
            "the instance to be seen under its new certificate",
            |state| {
                text(listed(state, of), "link") == "untrusted"
                    && text(listed(state, of), "safetyCode") == code
                    && text(listed(state, of), "baseUrl") == origin
            },
        )
        .await;
    let seen = instance.state().await;
    let as_listed = listed(&seen, of);
    assert!(as_listed.get("freshness").is_none(), "{as_listed}");
    assert_eq!(at(as_listed, "groups"), &json!([]), "{as_listed}");
    assert!(
        instance.kept_of(&of.id()).is_none(),
        "nothing is kept of the list of an instance that cannot be talked to"
    );
    seen
}

/// Whether the inbox entry with that id is still waiting for an answer.
fn is_waiting(node: &Instance, id: &str) -> bool {
    node.inbox()
        .iter()
        .any(|item| item.id == id && item.status == InboxStatus::Pending)
}

/// Whether the inbox holds an invitation that is waiting to be taken up.
fn has_an_invitation(node: &Instance) -> bool {
    node.inbox()
        .iter()
        .any(|item| item.r#type == InboxType::Invitation && item.status == InboxStatus::Pending)
}
