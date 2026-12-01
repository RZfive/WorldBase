//! Who is new, and who came back under another certificate.
//!
//! The scenarios of the second addendum about the marks the channel puts on
//! an instance: the safety code beside every instance in the list of peers,
//! the code an inbox entry came with and the mark its sender is under at the
//! moment it is read, saying that an instance is known, and trusting one whose
//! certificate changed.
//!
//! What the channel counts off a certificate, and what it keeps on record of
//! an instance, is the channel's own doing, and the tests of that belong to
//! the crate that owns it. Here the test sets the record up; what is read is
//! what the service makes of it.

use std::sync::Arc;

use serde_json::{json, Value};
use worldbase_lan::channel::{api, LanError, PeerChannel};

use super::addendum::{invitation, invited_with, on_disk};
use super::{at, group_on, held, invite_into, keys_of, list, node_over, text};
use crate::error::code;
use crate::messages as msg;
use crate::testing::host::RecordingHost;
use crate::testing::node::{write_json, Node};
use crate::testing::Network;
use crate::types::{InboxStatus, SAFETY_CODE_MAX};
use crate::{OnlineGroups, OpenOptions};

/// One instance's entry in the list of peers, as the window reads it. Fails
/// the test where it is not listed.
#[track_caller]
fn listed(state: &Value, peer: &Node) -> Value {
    list(state, "discovery.peers")
        .iter()
        .find(|entry| at(entry, "instanceId") == peer.id().as_str())
        .cloned()
        .unwrap_or_else(|| panic!("{} is not in the list of peers", peer.name))
}

/// The safety code of the certificate an instance announces with, counted
/// here: what the service shows is compared with it, and never with anything
/// the service wrote itself.
fn code_of(node: &Node) -> String {
    api::safety_code(&node.channel.identity().fingerprint)
}

/// An inbox entry as the window reads it, by id. Fails the test where there
/// is none.
#[track_caller]
fn as_shown(node: &Node, state: &Value, id: &str) -> Value {
    list(state, "inbox")
        .iter()
        .find(|item| at(item, "id") == id)
        .cloned()
        .unwrap_or_else(|| panic!("{} is not shown with an inbox entry {id}", node.name))
}

/// An instance's inbox file as it was written, to the byte.
fn inbox_text(node: &Node) -> String {
    std::fs::read_to_string(node.dir.join("inbox.json")).expect("the inbox file reads")
}

/// Whether the entry has none of these keys.
fn has_none_of(entry: &Value, keys: &[&str]) -> bool {
    let found = keys_of(entry);
    keys.iter().all(|key| !found.contains(key))
}

/// The groups of an instance with no channel under it: the online groups
/// before the channel is attached.
fn alone(network: &Arc<Network>) -> OnlineGroups {
    OnlineGroups::open(OpenOptions {
        data_dir: network.root().join("alone"),
        host: Arc::new(RecordingHost::default()),
    })
    .expect("the online groups open")
}

#[tokio::test]
async fn a_new_device_and_a_changed_identity_are_marked_in_the_list_of_peers_with_their_safety_codes_and_this_instance_shows_its_own(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let newcomer = network.node("newcomer");
    let returned = network.node("returned");
    let known = network.node("known");
    owner.see(&[&newcomer, &returned, &known]);
    owner
        .channel
        .mark(&newcomer.id(), Some(api::Freshness::NewDevice));
    owner
        .channel
        .mark(&returned.id(), Some(api::Freshness::IdentityChanged));

    let state = owner.state().await;
    let newcomer_as_listed = listed(&state, &newcomer);
    assert_eq!(at(&newcomer_as_listed, "freshness"), &json!("newDevice"));
    assert_eq!(text(&newcomer_as_listed, "safetyCode"), code_of(&newcomer));
    let returned_as_listed = listed(&state, &returned);
    assert_eq!(
        at(&returned_as_listed, "freshness"),
        &json!("identityChanged")
    );
    assert_eq!(text(&returned_as_listed, "safetyCode"), code_of(&returned));
    // One the person has said they know is not marked, and has its code to
    // compare all the same.
    let known_as_listed = listed(&state, &known);
    assert!(at(&known_as_listed, "freshness").is_null());
    assert_eq!(text(&known_as_listed, "safetyCode"), code_of(&known));
    // And this instance's own, to read off this screen to whoever asks.
    assert_eq!(text(&state, "discovery.local.safetyCode"), code_of(&owner));

    // What the channel says is passed on as it says it, cut to the length
    // every other announced field is cut to. Where it could count none, none
    // is shown, and none is made up.
    owner
        .channel
        .say_code(&returned.id(), Some("Z".repeat(SAFETY_CODE_MAX * 3)));
    owner.channel.say_code(&newcomer.id(), None);
    let state = owner.state().await;
    assert_eq!(
        text(&listed(&state, &returned), "safetyCode"),
        "Z".repeat(SAFETY_CODE_MAX)
    );
    assert!(has_none_of(&listed(&state, &newcomer), &["safetyCode"]));
    assert!(has_none_of(&listed(&state, &known), &["freshness"]));

    // With no channel there is no certificate to count a code off.
    let state = alone(&network)
        .dispatch("onlineGroups.state", json!([]))
        .await
        .expect("the state is read");
    assert!(at(&state, "discovery.local.safetyCode").is_null());
}

#[tokio::test]
async fn what_came_from_another_instance_is_kept_with_the_code_it_came_with_and_shown_under_the_mark_its_sender_is_under_now(
) {
    let network = Network::new();
    let mut owner = network.node("owner");
    let asker = network.node("asker");
    let group = group_on(&owner, json!({ "name": "Asked about" })).await;
    let other = group_on(&owner, json!({ "name": "Invited to" })).await;
    owner.see(&[&asker]);
    asker.see(&[&owner]);
    let owner_code = code_of(&owner);
    let asker_code = code_of(&asker);

    // A request arrives from the asker, and an invitation from the owner.
    let asked = asker
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();
    invited_with(
        &owner,
        &asker,
        invitation(&owner, &other, "owner-invites", "研发"),
    )
    .await;
    // The code is written down once, with the entry.
    assert_eq!(
        held(&owner, &asked_id).from_safety_code.as_deref(),
        Some(asker_code.as_str())
    );
    assert_eq!(
        at(&on_disk(&owner, &asked_id), "fromSafetyCode"),
        &json!(asker_code)
    );
    assert_eq!(
        held(&asker, "owner-invites").from_safety_code.as_deref(),
        Some(owner_code.as_str())
    );
    assert_eq!(
        at(&on_disk(&asker, "owner-invites"), "fromSafetyCode"),
        &json!(owner_code)
    );
    // And never on what this instance sent itself.
    assert_eq!(held(&asker, &asked_id).from_safety_code, None);
    let state = asker.state().await;
    assert_eq!(
        text(&as_shown(&asker, &state, "owner-invites"), "fromSafetyCode"),
        owner_code
    );
    assert!(has_none_of(
        &as_shown(&asker, &state, &asked_id),
        &["fromSafetyCode", "fromFreshness"]
    ));
    assert!(has_none_of(
        &on_disk(&asker, &asked_id),
        &["fromSafetyCode"]
    ));

    // It stays through whatever is written over the entry afterwards.
    asker
        .call("declineInvitation", json!(["owner-invites"]))
        .await;
    owner
        .call("decideJoinRequest", json!([asked_id, false]))
        .await;
    asker
        .wait_for("to be told no", || {
            held(&asker, &asked_id).status == InboxStatus::Rejected
        })
        .await;
    assert_eq!(held(&asker, "owner-invites").status, InboxStatus::Declined);
    assert_eq!(held(&owner, &asked_id).status, InboxStatus::Rejected);
    assert_eq!(
        at(&on_disk(&owner, &asked_id), "fromSafetyCode"),
        &json!(asker_code)
    );
    assert_eq!(
        at(&on_disk(&asker, "owner-invites"), "fromSafetyCode"),
        &json!(owner_code)
    );

    // The mark is never written: it is read off the channel's record every
    // time the state is read, on an entry long settled as on one still
    // waiting.
    let inbox_before = inbox_text(&owner);
    owner
        .channel
        .mark(&asker.id(), Some(api::Freshness::NewDevice));
    let state = owner.state().await;
    assert_eq!(
        at(&as_shown(&owner, &state, &asked_id), "fromFreshness"),
        &json!("newDevice")
    );
    assert_eq!(text(&listed(&state, &asker), "freshness"), "newDevice");
    assert_eq!(inbox_text(&owner), inbox_before);
    assert!(!inbox_before.contains("fromFreshness"));

    // Said to be known: the mark is gone from the entry and from the list,
    // and the code is the one it was written with.
    let state = owner.call("acknowledgePeer", json!([asker.id()])).await;
    assert!(has_none_of(
        &as_shown(&owner, &state, &asked_id),
        &["fromFreshness"]
    ));
    assert!(at(&listed(&state, &asker), "freshness").is_null());
    assert_eq!(
        text(&as_shown(&owner, &state, &asked_id), "fromSafetyCode"),
        asker_code
    );
    assert_eq!(inbox_text(&owner), inbox_before);

    // The owner comes back under another certificate, and is trusted. What it
    // sent before is shown as changed, and still with the code it came with:
    // the one to have checked against the owner's screen at the time, not the
    // one the owner shows now.
    owner.recertificate(&network);
    assert_ne!(code_of(&owner), owner_code);
    asker.channel.distrust(&owner.id());
    let state = asker.call("trustPeer", json!([owner.id()])).await;
    assert_eq!(
        at(&as_shown(&asker, &state, "owner-invites"), "fromFreshness"),
        &json!("identityChanged")
    );
    assert_eq!(
        text(&as_shown(&asker, &state, "owner-invites"), "fromSafetyCode"),
        owner_code
    );
    assert_eq!(text(&listed(&state, &owner), "safetyCode"), code_of(&owner));
    assert_eq!(
        at(&listed(&state, &owner), "freshness"),
        &json!("identityChanged")
    );
    assert_eq!(
        at(&on_disk(&asker, "owner-invites"), "fromSafetyCode"),
        &json!(owner_code)
    );
    assert!(has_none_of(
        &on_disk(&asker, "owner-invites"),
        &["fromFreshness"]
    ));
    // What the asker sent itself has neither, whoever it is shown to be.
    assert!(has_none_of(
        &as_shown(&asker, &state, &asked_id),
        &["fromFreshness"]
    ));
    // Known again: the mark goes, the code stays.
    let state = asker.call("acknowledgePeer", json!([owner.id()])).await;
    assert!(has_none_of(
        &as_shown(&asker, &state, "owner-invites"),
        &["fromFreshness"]
    ));
    assert_eq!(
        text(&as_shown(&asker, &state, "owner-invites"), "fromSafetyCode"),
        owner_code
    );
}

#[tokio::test]
async fn saying_an_instance_is_known_goes_to_the_channel_tells_the_window_once_and_passes_the_channel_s_failure_on_in_its_words(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let newcomer = network.node("newcomer");
    owner.see(&[&newcomer]);
    owner
        .channel
        .mark(&newcomer.id(), Some(api::Freshness::NewDevice));
    owner.settle().await;
    assert_eq!(
        at(&listed(&owner.state().await, &newcomer), "freshness"),
        &json!("newDevice")
    );
    owner.settle().await;
    let told = owner.host.changed("discovery").len();

    // The channel cannot take the word: what it says is what the person
    // reads, and nothing comes of the call.
    owner.channel.acknowledgements_fail_with(vec![
        LanError::Internal {
            message: "加密通道尚未启动。".to_string(),
        },
        LanError::Timeout,
    ]);
    for words in ["加密通道尚未启动。", "连接对方超时。"] {
        let refused = owner
            .ask("acknowledgePeer", json!([newcomer.id()]))
            .await
            .expect_err("the channel could not take the word");
        assert_eq!(
            (refused.code.as_str(), refused.message.as_str()),
            (code::UNAVAILABLE, words)
        );
    }
    assert_eq!(
        at(&listed(&owner.state().await, &newcomer), "freshness"),
        &json!("newDevice"),
        "the instance is marked as it was"
    );
    owner.settle().await;
    assert_eq!(owner.host.changed("discovery").len(), told);

    // Taken: the mark is gone from the list, and the window is told to read
    // the list again, once.
    let state = owner.call("acknowledgePeer", json!([newcomer.id()])).await;
    assert!(at(&listed(&state, &newcomer), "freshness").is_null());
    assert_eq!(
        owner.channel.acknowledged(),
        vec![newcomer.id(); 3],
        "each call reached the channel, failed or not"
    );
    owner.settle().await;
    assert_eq!(
        owner.host.changed("discovery").len(),
        told + 1,
        "exactly one change tells of it"
    );

    // An inbox written by the version before says nothing of codes, and is
    // read as it was written. The mark is added all the same, since it is
    // read and never written.
    let legacy = node_over(
        &network,
        "legacy",
        &[
            (
                "identity.json",
                json!({
                    "instanceId": "worldbase-metlongago",
                    "displayName": "Legacy Owner",
                    "role": "研发",
                    "avatar": "",
                    "background": "aurora",
                    "tags": [],
                    "discoveryEnabled": true,
                    "advertiseGroups": true,
                    "createdAt": "2026-11-01T08:00:00.000Z",
                    "updatedAt": "2026-11-02T08:00:00.000Z",
                }),
            ),
            (
                "inbox.json",
                json!([{
                    "id": "asked-long-ago",
                    "type": "join-request",
                    "direction": "incoming",
                    "groupId": "worldbase-legacy-room",
                    "groupName": "Legacy room",
                    "groupIcon": "🌐",
                    "groupDescription": "",
                    "fromPeerId": newcomer.id(),
                    "fromName": "Newcomer",
                    "fromRole": "",
                    "fromAvatar": "",
                    "fromBackground": "aurora",
                    "fromTags": [],
                    "baseUrl": newcomer.url(),
                    "role": "成员",
                    "status": "pending",
                    "createdAt": "2026-11-01T08:00:00.000Z",
                    "updatedAt": "2026-11-01T08:00:00.000Z",
                }]),
            ),
        ],
    );
    legacy.see(&[&newcomer]);
    legacy
        .channel
        .mark(&newcomer.id(), Some(api::Freshness::NewDevice));
    let before = inbox_text(&legacy);
    let shown = as_shown(&legacy, &legacy.state().await, "asked-long-ago");
    assert!(has_none_of(&shown, &["fromSafetyCode"]));
    assert_eq!(at(&shown, "fromFreshness"), &json!("newDevice"));
    legacy.call("acknowledgePeer", json!([newcomer.id()])).await;
    let shown = as_shown(&legacy, &legacy.state().await, "asked-long-ago");
    assert!(has_none_of(&shown, &["fromFreshness"]));
    assert_eq!(inbox_text(&legacy), before);

    // Without a channel there is nobody to say it to.
    let refused = alone(&network)
        .dispatch("onlineGroups.acknowledgePeer", json!([newcomer.id()]))
        .await
        .expect_err("with no channel there is nobody to talk to");
    assert_eq!(
        (refused.code.as_str(), refused.message.as_str()),
        (code::UNAVAILABLE, msg::CHANNEL_NOT_STARTED)
    );
}

/// Says, on an instance's disk, where the row of one member of a group can be
/// reached and when it was last written.
fn row_says(node: &Node, group_id: &str, peer_id: &str, base_url: &str, written_at: &str) {
    let mut file = node.group_file(group_id);
    let row = file
        .get_mut("members")
        .and_then(Value::as_array_mut)
        .expect("the group file has a roster")
        .iter_mut()
        .find(|row| at(row, "peerId") == peer_id)
        .expect("the member has a row");
    row["baseUrl"] = json!(base_url);
    row["updatedAt"] = json!(written_at);
    write_json(&node.dir.join(format!("groups/{group_id}.json")), &file);
}

#[tokio::test]
async fn trusting_an_instance_whose_certificate_changed_says_how_it_went_and_a_trusting_that_failed_changes_nothing(
) {
    let network = Network::new();
    let mut owner = network.node("owner");
    let alice = network.node("alice");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Trusted again" })).await;
    let other = group_on(&owner, json!({ "name": "Asked later" })).await;
    invite_into(&owner, &alice, &group, "成员").await;
    invite_into(&owner, &alice, &other, "成员").await;
    alice.see(&[&owner, &bob]);
    owner.settle().await;
    alice.settle().await;
    let owner_id = owner.id();
    // What is asked of an instance: its list, and whatever else.
    let asked_of = |name: &str| {
        network
            .sent()
            .into_iter()
            .filter(|sent| sent.to == name)
            .count()
    };

    // Of an instance there is no doubt about there is nothing to replace. Its
    // list, read a moment ago and good for minutes, is read again all the
    // same; this instance has no row for bob, so no address is said to be
    // known for it.
    alice.state().await;
    alice.settle().await;
    alice
        .channel
        .retrust_answers(vec![Ok(api::RetrustOutcome::Kept)]);
    let asked_before = asked_of("bob");
    let state = alice.call("trustPeer", json!([bob.id()])).await;
    assert_eq!(at(&state, "trustOutcome"), "kept");
    assert_eq!(at(&listed(&state, &bob), "link"), "secure");
    assert_eq!(alice.channel.retrusted(), vec![(bob.id(), String::new())]);
    // The reading is started by the state that comes back, and is not waited
    // for.
    alice.settle().await;
    assert!(
        asked_of("bob") > asked_before,
        "the list is read again, not left as it was cached"
    );

    // The owner makes its certificate anew: not the one alice knows it by.
    owner.recertificate(&network);
    alice.channel.distrust(&owner_id);
    let link_of_owner = |state: &Value| at(&listed(state, &owner), "link").clone();

    // The instance answered with the certificate already on record. Nothing
    // changed, and the person is shown that it is still in doubt.
    alice
        .channel
        .retrust_answers(vec![Ok(api::RetrustOutcome::Kept)]);
    alice.settle().await;
    let told = alice.host.changed("discovery").len();
    let asked_before = asked_of("owner");
    let state = alice.call("trustPeer", json!([owner_id])).await;
    assert_eq!(at(&state, "trustOutcome"), "kept");
    assert_eq!(link_of_owner(&state), json!("untrusted"));
    alice.settle().await;
    assert_eq!(
        alice.host.changed("discovery").len(),
        told + 1,
        "the window is told once"
    );
    assert_eq!(
        asked_of("owner"),
        asked_before,
        "nothing is asked of an instance whose certificate is still in doubt"
    );
    // The address alice knew for the owner is the owner's own row.
    assert_eq!(
        alice.channel.retrusted().last(),
        Some(&(owner_id.clone(), owner.url()))
    );

    // Another certificate stood, at an address alice knew for the owner: it
    // is talked to again from here on, and whatever was held back is read.
    alice
        .channel
        .retrust_answers(vec![Ok(api::RetrustOutcome::Replaced {
            at_known_address: true,
        })]);
    let state = alice.call("trustPeer", json!([owner_id])).await;
    assert_eq!(at(&state, "trustOutcome"), "replaced");
    assert_eq!(link_of_owner(&state), json!("secure"));
    // Marked as changed until the person says they know it.
    assert_eq!(
        at(&listed(&state, &owner), "freshness"),
        &json!("identityChanged")
    );
    alice.settle().await;
    assert!(asked_of("owner") > asked_before);

    // Or at the address only its own announcement gives: the outcome says so,
    // and the rest is the same.
    alice.channel.distrust(&owner_id);
    alice
        .channel
        .retrust_answers(vec![Ok(api::RetrustOutcome::Replaced {
            at_known_address: false,
        })]);
    let state = alice.call("trustPeer", json!([owner_id])).await;
    assert_eq!(at(&state, "trustOutcome"), "replaced-elsewhere");
    assert_eq!(link_of_owner(&state), json!("secure"));
    alice.settle().await;

    // The channel could not take a certificate at all. The person hears why,
    // in the channel's own words; nothing is answered, changed, told or asked.
    for error in [
        LanError::Untrusted {
            message: "对方没有以原来的身份应答".to_string(),
        },
        LanError::Timeout,
        LanError::Refused {
            status: 409,
            message: "证书对不上".to_string(),
        },
    ] {
        alice.channel.distrust(&owner_id);
        alice.channel.retrust_answers(vec![Err(error.clone())]);
        alice.settle().await;
        let (told, asked_before) = (alice.host.changes().len(), asked_of("owner"));
        let refused = alice
            .ask("trustPeer", json!([owner_id]))
            .await
            .expect_err("no certificate stood");
        let words = error.to_string();
        assert_eq!(
            (refused.code.as_str(), refused.message.as_str()),
            (code::UNAVAILABLE, words.as_str())
        );
        assert_eq!(
            link_of_owner(&alice.state().await),
            json!("untrusted"),
            "the record is as it was"
        );
        alice.settle().await;
        assert_eq!(
            alice.host.changes().len(),
            told,
            "nothing is told that would look like a change"
        );
        assert_eq!(asked_of("owner"), asked_before);
    }

    // Where an instance was last known to be reached at: of the rows that
    // name it as a member, the address on the one written most recently.
    let row_of_owner = |in_group: &str, at: &str, written: &str| {
        row_says(&alice, in_group, &owner_id, at, written)
    };
    row_of_owner(
        &group,
        "https://192.168.50.66:19601",
        "2026-12-01T08:00:00.000Z",
    );
    row_of_owner(
        &other,
        "https://192.168.50.77:19777",
        "2026-11-01T08:00:00.000Z",
    );
    alice.channel.distrust(&owner_id);
    alice.call("trustPeer", json!([owner_id])).await;
    assert_eq!(
        alice.channel.retrusted().last(),
        Some(&(owner_id.clone(), "https://192.168.50.66:19601".to_string()))
    );
    alice.settle().await;
    row_of_owner(
        &other,
        "https://192.168.50.77:19777",
        "2027-01-02T08:00:00.000Z",
    );
    alice.channel.distrust(&owner_id);
    alice.call("trustPeer", json!([owner_id])).await;
    assert_eq!(
        alice.channel.retrusted().last(),
        Some(&(owner_id.clone(), "https://192.168.50.77:19777".to_string()))
    );

    // The outcome is this call's answer alone: a state read any other time
    // says nothing of how a trusting went.
    assert!(at(&alice.state().await, "trustOutcome").is_null());
}
