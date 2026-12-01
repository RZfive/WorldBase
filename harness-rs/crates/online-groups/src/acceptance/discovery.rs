//! Who is on the network and which groups they show: the discovery half of
//! the state, ported from the TypeScript suite's `presentDiscovery` and
//! `loadPeerProfile`, and the second addendum's limits on what a peer may put
//! in its announcement and on how much is read and told at once (G6, G7).
//!
//! The other instances here are onlookers: on the network only to be seen and
//! to answer which groups they show. Where it matters how long a list is kept
//! the clock is stopped, and moved by hand to the moment before a limit and
//! the moment after it.

use std::time::Duration;

use serde_json::{json, Value};
use worldbase_lan::channel::{DiscoverySnapshot, LanError, PeerChannel, PeerLink, PeerRequest};
use worldbase_lan::{DiscoveredPeer, DiscoveryErrorKind, DISCOVERY_PORT, MULTICAST_ADDR};

use super::{
    at, flag, group_on, has_keys, has_keys_with, invite_into, keys_of, list, message_post, named,
    number, post, text,
};
use crate::service::discovery::{
    PeerProfile, PROFILE_READS_AT_ONCE, PROFILE_STALE_AFTER, REFRESH_GRACE,
};
use crate::service::Shared;
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{MAX_PUBLIC_SUMMARIES, PEER_PROFILE_RETRY, PEER_PROFILE_TTL};

/// The keys of a peer's entry in `discovery.peers`, as the TypeScript suite
/// read them.
const PEER_KEYS: &[&str] = &[
    "instanceId",
    "displayName",
    "role",
    "avatar",
    "background",
    "tags",
    "baseUrl",
    "appVersion",
    "hostname",
    "capabilities",
    "certificate",
    "groups",
    "address",
    "lastSeenAt",
    "online",
    "link",
];

/// The keys of `discovery` that are always there. `error` and `errorKind`
/// are there only while something is wrong.
const DISCOVERY_KEYS: &[&str] = &[
    "running",
    "enabled",
    "local",
    "peers",
    "multicastAddress",
    "port",
];

/// The keys of what `GET /profile` answers.
const PROFILE_KEYS: &[&str] = &[
    "instanceId",
    "displayName",
    "role",
    "avatar",
    "background",
    "tags",
    "groups",
];

/// Where a peer's list is asked for.
const PROFILE_PATH: &str = "/api/online-groups/profile";

/// One peer's entry in `discovery.peers`. Fails the test where it is not
/// listed.
#[track_caller]
fn peer_in<'a>(state: &'a Value, instance_id: &str) -> &'a Value {
    list(state, "discovery.peers")
        .iter()
        .find(|peer| peer["instanceId"] == instance_id)
        .unwrap_or_else(|| {
            panic!(
                "{instance_id} is not among the peers: {}",
                at(state, "discovery.peers")
            )
        })
}

/// What is kept of a peer's list inside the service, if anything.
fn kept(node: &Node, peer_id: &str) -> Option<PeerProfile> {
    node.service
        .shared
        .with_state(|state| state.peer_profiles.get(peer_id).cloned())
}

/// The list of `peer_id`'s groups as `node` shows it right now.
async fn list_of(node: &Node, peer_id: &str) -> Value {
    at(peer_in(&node.state().await, peer_id), "groups").clone()
}

/// Lets what was started in the background run. Under a stopped clock that
/// moves the time by no more than one window of changes.
async fn a_breath() {
    tokio::time::sleep(Duration::from_millis(20)).await;
}

/// What `asker` is answered by `of` when it asks which groups `of` shows.
async fn profile_of(asker: &Node, of: &Node) -> Value {
    let (status, body) = asker
        .request(of, PeerRequest::get("", "", PROFILE_PATH))
        .await;
    assert_eq!(status, 200, "{body}");
    body
}

#[tokio::test(start_paused = true)]
async fn a_secure_peer_s_list_is_read_in_the_background_served_from_the_kept_copy_for_eight_seconds_and_a_reading_that_failed_is_not_tried_again_for_fifteen(
) {
    let network = Network::new();
    let watcher = network.node("watcher");
    let bob = network.onlooker("bob");
    let shown = bob.show_one("Bob's open room");
    watcher.channel.see_one("bob");
    let readings = || network.count("bob", "GET", PROFILE_PATH);

    // The state read that finds the peer starts the reading and does not wait
    // for it: what is answered of the peer is everything but its list.
    let first = watcher.state().await;
    let entry = peer_in(&first, &bob.id());
    assert_eq!(text(entry, "link"), "secure");
    assert_eq!(at(entry, "groups"), &json!([]));
    assert!(entry.get("profileError").is_none(), "{entry}");
    assert_eq!(kept(&watcher, &bob.id()), None);
    a_breath().await;
    assert_eq!(readings(), 1);
    assert!(kept(&watcher, &bob.id()).is_some());

    // From then on it is served from the kept copy, however often it is read.
    assert_eq!(list_of(&watcher, &bob.id()).await, json!([shown]));
    for _ in 0..5 {
        watcher.state().await;
    }
    a_breath().await;
    assert_eq!(readings(), 1, "a list read lately is not read again");

    // One second short of eight: still the copy read first.
    tokio::time::advance(PEER_PROFILE_TTL - Duration::from_secs(1)).await;
    assert_eq!(list_of(&watcher, &bob.id()).await, json!([shown]));
    a_breath().await;
    assert_eq!(readings(), 1);
    // Two seconds more: read again.
    tokio::time::advance(Duration::from_secs(2)).await;
    watcher.state().await;
    a_breath().await;
    assert_eq!(readings(), 2);

    // The peer stops answering. Once the copy has gone stale the reading
    // fails, and what is shown of the peer says why, with no list.
    let unreachable = LanError::Unreachable {
        message: "对端没有应答".to_string(),
    };
    bob.channel.fail_always(unreachable.clone());
    tokio::time::advance(PEER_PROFILE_TTL + Duration::from_secs(1)).await;
    watcher.state().await;
    a_breath().await;
    assert_eq!(readings(), 3);
    let state = watcher.state().await;
    let entry = peer_in(&state, &bob.id());
    assert_eq!(at(entry, "groups"), &json!([]));
    assert_eq!(text(entry, "profileError"), unreachable.to_string());

    // A reading that failed is not tried again for fifteen seconds, though
    // the peer is asked for every time the state is read.
    tokio::time::advance(PEER_PROFILE_RETRY - Duration::from_secs(1)).await;
    for _ in 0..3 {
        let state = watcher.state().await;
        let entry = peer_in(&state, &bob.id());
        assert_eq!(text(entry, "profileError"), unreachable.to_string());
    }
    a_breath().await;
    assert_eq!(
        readings(),
        3,
        "one that could not be read is not asked again at once"
    );

    // Answering again, and read again: the reason goes and the list is back.
    bob.channel.stop_failing();
    tokio::time::advance(Duration::from_secs(2)).await;
    watcher.state().await;
    a_breath().await;
    assert_eq!(readings(), 4);
    let state = watcher.state().await;
    let entry = peer_in(&state, &bob.id());
    assert!(entry.get("profileError").is_none(), "{entry}");
    assert_eq!(at(entry, "groups"), &json!([shown]));

    // Each time what the peer showed was different from the time before, the
    // host was told of it once, as a change that names no group.
    watcher.settle().await;
    let told = watcher.host.changes();
    assert_eq!(told, vec![json!({ "action": "discovery" }); 3]);
}

#[tokio::test]
async fn a_peer_whose_link_is_not_secure_is_shown_with_no_list_and_nothing_is_read_of_it_until_it_is_secure_again(
) {
    let network = Network::new();
    let watcher = network.node("watcher");
    let bob = network.onlooker("bob");
    let shown = bob.show_one("Bob's open room");
    watcher.channel.see_one("bob");
    let readings = || network.count("bob", "GET", PROFILE_PATH);

    watcher.state().await;
    watcher
        .wait_for("the list is read", || readings() == 1)
        .await;
    assert_eq!(list_of(&watcher, &bob.id()).await, json!([shown]));

    for link in [PeerLink::Outdated, PeerLink::Untrusted, PeerLink::Invalid] {
        watcher.channel.set_link("bob", link);
        let state = watcher.state().await;
        let entry = peer_in(&state, &bob.id());
        assert_eq!(at(entry, "link"), &json!(link));
        // What was read while the link was good says nothing about the
        // instance it is trusted to be now.
        assert_eq!(at(entry, "groups"), &json!([]), "{link:?}");
        assert!(entry.get("profileError").is_none(), "{link:?}: {entry}");
        // What was kept of it is dropped, and nothing is asked of it.
        assert!(kept(&watcher, &bob.id()).is_none(), "{link:?}");
        watcher.settle().await;
        assert_eq!(
            readings(),
            1,
            "{link:?}: nothing is sent over a link that is not secure"
        );
    }

    // Trusted again: read again, and the list is back.
    watcher.channel.secure("bob");
    watcher.state().await;
    watcher
        .wait_for("the list is read again", || readings() == 2)
        .await;
    let state = watcher.state().await;
    let entry = peer_in(&state, &bob.id());
    assert_eq!(text(entry, "link"), "secure");
    assert_eq!(at(entry, "groups"), &json!([shown]));
}

#[tokio::test(start_paused = true)]
async fn a_refresh_forgets_what_was_read_of_every_peer_reads_it_again_at_once_and_does_not_wait_past_two_seconds_for_a_slow_one(
) {
    let network = Network::new();
    let watcher = network.node("watcher");
    let bob = network.onlooker("bob");
    watcher.channel.see_one("bob");
    let readings = || network.count("bob", "GET", PROFILE_PATH);

    // A list that changed on the peer goes unnoticed while the copy is fresh.
    let first = bob.show_one("Bob's open room");
    watcher.state().await;
    a_breath().await;
    assert_eq!(readings(), 1);
    let second = bob.show_one("Bob's other room");
    assert_eq!(list_of(&watcher, &bob.id()).await, json!([first]));
    a_breath().await;
    assert_eq!(readings(), 1);

    // A refresh forgets what was read and reads it again on the spot: what it
    // answers is the whole state, with the list as it is now.
    let state = watcher.call("refresh", json!([])).await;
    assert_eq!(readings(), 2);
    assert_eq!(at(peer_in(&state, &bob.id()), "groups"), &json!([second]));
    // Sorted, as `keys_of` gives them.
    assert_eq!(
        keys_of(&state),
        vec![
            "discovery",
            "groups",
            "identity",
            "inbox",
            "localAddresses",
            "mentionGroupIds",
            "serverPort",
        ]
    );
    assert_eq!(
        at(peer_in(&watcher.state().await, &bob.id()), "groups"),
        &json!([second])
    );

    // A peer that takes its time: the refresh forgets, asks, and after two
    // seconds answers without the list rather than wait for it.
    bob.channel.hold_under(PROFILE_PATH);
    bob.show_one("Bob's third room");
    let before = tokio::time::Instant::now();
    let state = watcher.call("refresh", json!([])).await;
    let waited = before.elapsed();
    assert!(
        waited >= REFRESH_GRACE && waited < REFRESH_GRACE + Duration::from_secs(1),
        "the refresh waited {waited:?}"
    );
    assert_eq!(
        network.arrivals(),
        3,
        "the reading was asked for all the same"
    );
    let entry = peer_in(&state, &bob.id());
    assert_eq!(at(entry, "groups"), &json!([]));
    assert!(entry.get("profileError").is_none(), "{entry}");

    // Let go of, the answer arrives and is shown.
    bob.channel.release();
    watcher
        .wait_for("the slow answer arrives", || readings() == 3)
        .await;
    assert_eq!(
        list_of(&watcher, &bob.id()).await,
        json!([{ "id": "group-of-bob", "name": "Bob's third room", "icon": "🌐", "memberCount": 1, "ownerName": "Bob's third room", "joinPolicy": "approval" }])
    );
}

#[tokio::test]
async fn the_groups_an_instance_shows_are_asked_for_over_the_channel_shown_to_anyone_who_is_certified_and_none_while_it_shows_none(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let other = network.node("other");
    named(&owner, "Owner").await;
    let group = group_on(
        &owner,
        json!({
            "name": "Shown",
            "icon": "🎨",
            "description": "What is shown",
            "joinPolicy": "invite-only",
        }),
    )
    .await;
    let shown = json!({
        "instanceId": owner.id(),
        "displayName": "Owner",
        // A person's role is not offered to the whole network.
        "role": "",
        "avatar": "",
        "background": "aurora",
        "tags": [],
        "groups": [{
            "id": group,
            "name": "Shown",
            "icon": "🎨",
            "memberCount": 1,
            "ownerName": "Owner",
            "joinPolicy": "invite-only",
        }],
    });

    // Asked for by anybody whose certificate reads, introduced or not, and
    // answered without a token.
    assert!(owner.channel.seen().is_empty());
    assert!(other.channel.seen().is_empty());
    has_keys(&profile_of(&other, &owner).await, PROFILE_KEYS);
    assert_eq!(profile_of(&other, &owner).await, shown);
    // Asked for because it is nowhere in the announcement, which goes out
    // where anybody can read it.
    assert!(owner.channel.announcement().groups.is_empty());
    assert!(owner.service.discovery_identity().groups.is_empty());
    let state = owner.state().await;
    assert_eq!(at(&state, "discovery.local.groups"), at(&shown, "groups"));
    assert_eq!(text(&state, "discovery.local.role"), "");

    // Every group it is in, at most thirty.
    let mut more = Vec::new();
    for written in 1..MAX_PUBLIC_SUMMARIES + 5 {
        more.push(group_on(&owner, json!({ "name": format!("Room {written}") })).await);
    }
    let state = owner.state().await;
    let listed = list(&state, "discovery.local.groups");
    assert_eq!(listed.len(), MAX_PUBLIC_SUMMARIES);
    let own_ids: Vec<&str> = std::iter::once(group.as_str())
        .chain(more.iter().map(String::as_str))
        .collect();
    assert!(listed
        .iter()
        .all(|summary| own_ids.contains(&text(summary, "id"))));
    assert_eq!(
        at(&profile_of(&other, &owner).await, "groups"),
        &Value::Array(listed.to_vec())
    );

    // Saying it shows none: not announced, and answered as none.
    owner
        .call("saveIdentity", json!([{ "advertiseGroups": false }]))
        .await;
    let state = owner.state().await;
    assert_eq!(at(&state, "discovery.local.groups"), &json!([]));
    let answered = profile_of(&other, &owner).await;
    has_keys(&answered, PROFILE_KEYS);
    assert_eq!(at(&answered, "groups"), &json!([]));
    assert_eq!(
        list(&state, "groups").len(),
        own_ids.len(),
        "the groups are all still there"
    );
    // And back.
    owner
        .call("saveIdentity", json!([{ "advertiseGroups": true }]))
        .await;
    assert_eq!(
        at(&owner.state().await, "discovery.local.groups"),
        &Value::Array(listed.to_vec())
    );
    assert_eq!(
        at(&profile_of(&other, &owner).await, "groups"),
        &Value::Array(listed.to_vec())
    );

    // Only asked for.
    let (status, body) = other
        .request(
            &owner,
            PeerRequest::post("", "", PROFILE_PATH, json!({ "groups": [] })),
        )
        .await;
    assert_eq!(status, 404);
    assert_eq!(
        body,
        json!({ "error": "Cannot POST /api/online-groups/profile" })
    );
    // What a peer announces is what is shown of it, whoever it is: the two
    // were answered above without either seeing the other.
    owner.channel.see_one("other");
    other
        .call("saveIdentity", json!([{ "displayName": "Other" }]))
        .await;
    let state = owner.state().await;
    let entry = peer_in(&state, &other.id());
    assert_eq!(text(entry, "displayName"), "Other");
    // What the other puts in its announcement, not its own role: this build
    // announces none.
    assert_eq!(text(entry, "role"), "");
    assert_eq!(text(entry, "link"), "secure");
}

#[tokio::test]
async fn what_is_wrong_with_discovery_is_shown_with_its_kind_and_a_channel_that_could_not_be_opened_is_a_kind_of_its_own(
) {
    let network = Network::new();
    let node = network.node("a");
    let sound = DiscoverySnapshot {
        running: true,
        enabled: true,
        multicast_address: MULTICAST_ADDR.to_string(),
        port: DISCOVERY_PORT,
        error: None,
        error_kind: None,
        channel_error: None,
    };
    let cannot_send = "The multicast socket could not be opened";
    let cannot_read = "A datagram could not be read";
    let no_channel = "The encrypted server could not be opened";
    let joined = format!("{cannot_send}\n{no_channel}");
    for (snapshot, error, kind) in [
        (
            DiscoverySnapshot {
                error: Some(cannot_send.to_string()),
                error_kind: Some(DiscoveryErrorKind::SendFailed),
                ..sound.clone()
            },
            Some(cannot_send),
            Some("send-failed"),
        ),
        (
            DiscoverySnapshot {
                error: Some(cannot_read.to_string()),
                error_kind: Some(DiscoveryErrorKind::ReceiveFailed),
                ..sound.clone()
            },
            Some(cannot_read),
            Some("receive-failed"),
        ),
        // A reason with no kind said of it is shown as it is, with no kind.
        (
            DiscoverySnapshot {
                error: Some(cannot_read.to_string()),
                ..sound.clone()
            },
            Some(cannot_read),
            None,
        ),
        // A channel that could not be opened is a reason discovery is doing
        // no good, and a kind of its own where none other is said.
        (
            DiscoverySnapshot {
                channel_error: Some(no_channel.to_string()),
                ..sound.clone()
            },
            Some(no_channel),
            Some("channel-failed"),
        ),
        (
            DiscoverySnapshot {
                error: Some(cannot_send.to_string()),
                error_kind: Some(DiscoveryErrorKind::SendFailed),
                channel_error: Some(no_channel.to_string()),
                ..sound.clone()
            },
            Some(joined.as_str()),
            Some("send-failed"),
        ),
        (
            DiscoverySnapshot {
                error_kind: Some(DiscoveryErrorKind::ReceiveFailed),
                channel_error: Some(no_channel.to_string()),
                ..sound.clone()
            },
            Some(no_channel),
            Some("receive-failed"),
        ),
        (sound.clone(), None, None),
    ] {
        node.channel.set_discovery(snapshot);
        let state = node.state().await;
        let discovery = at(&state, "discovery");
        has_keys_with(discovery, DISCOVERY_KEYS, &["error", "errorKind"]);
        assert!(flag(discovery, "running"));
        assert!(flag(discovery, "enabled"));
        assert_eq!(
            text(discovery, "multicastAddress"),
            MULTICAST_ADDR.to_string()
        );
        assert_eq!(number(discovery, "port"), i64::from(DISCOVERY_PORT));
        match error {
            Some(said) => assert_eq!(text(discovery, "error"), said),
            None => assert!(
                discovery.get("error").is_none(),
                "nothing is wrong: {discovery}"
            ),
        }
        match kind {
            Some(said) => assert_eq!(text(discovery, "errorKind"), said),
            None => assert!(discovery.get("errorKind").is_none(), "{discovery}"),
        }
    }

    // Off and stopped are shown as they are, and are no error.
    node.channel.set_discovery(DiscoverySnapshot {
        running: false,
        enabled: false,
        ..sound
    });
    let state = node.state().await;
    let discovery = at(&state, "discovery");
    has_keys(discovery, DISCOVERY_KEYS);
    assert!(!flag(discovery, "running"));
    assert!(!flag(discovery, "enabled"));
}

#[tokio::test(start_paused = true)]
async fn what_a_peer_announces_is_cut_to_the_lengths_this_instance_keeps_its_own_card_to_before_anybody_sees_it(
) {
    let network = Network::new();
    let watcher = network.node("watcher");
    let braggart = network.onlooker("braggart");
    let long = |unit: &str| unit.repeat(400);
    // Every field far past its limit, and distinct where doubles would be
    // dropped before they were counted.
    let name = long("名");
    let role = long("职");
    let avatar = long("🧑‍🚀");
    let tags: Vec<String> = (0..20).map(|n| format!("{n}-{}", long("签"))).collect();
    let version = long("9");
    let hostname = long("h");
    let capabilities: Vec<String> = (0..40).map(|n| format!("{n}-{}", long("c"))).collect();
    let address = long("1");
    let last_seen = long("2");
    let url = format!("https://{}", "x".repeat(600));
    braggart.channel.polish({
        let (name, role, avatar, tags, version, hostname, capabilities, address, last_seen, url) = (
            name.clone(),
            role.clone(),
            avatar.clone(),
            tags.clone(),
            version.clone(),
            hostname.clone(),
            capabilities.clone(),
            address.clone(),
            last_seen.clone(),
            url.clone(),
        );
        move |announced: &mut DiscoveredPeer| {
            announced.display_name = name.clone();
            announced.role = role.clone();
            announced.avatar = avatar.clone();
            announced.background = "made-up".to_string();
            announced.tags = tags.clone();
            announced.base_url = url.clone();
            announced.app_version = version.clone();
            announced.hostname = hostname.clone();
            announced.capabilities = capabilities.clone();
            announced.address = address.clone();
            announced.last_seen_at = last_seen.clone();
        }
    });
    watcher.channel.see_one("braggart");
    // The same of itself, which this instance cuts before it keeps it.
    watcher
        .call(
            "saveIdentity",
            json!([{
                "displayName": name,
                "role": role,
                "avatar": avatar,
                "background": "made-up",
                "tags": tags,
            }]),
        )
        .await;

    let state = watcher.state().await;
    let peer = peer_in(&state, &braggart.id());
    // The marks are the channel's to give: here it gives none.
    has_keys_with(
        peer,
        PEER_KEYS,
        &["profileError", "freshness", "safetyCode"],
    );
    let own = at(&state, "identity");
    for field in ["displayName", "role", "avatar", "background", "tags"] {
        assert_eq!(
            at(peer, field),
            at(own, field),
            "{field}: a peer's announcement is cut as this instance cuts its own card"
        );
    }
    assert_eq!(text(peer, "displayName").chars().count(), 80);
    assert_eq!(text(peer, "role").chars().count(), 80);
    assert_eq!(text(peer, "avatar").chars().count(), 4);
    let own_tags = list(peer, "tags");
    assert_eq!(own_tags.len(), 6);
    assert!(own_tags
        .iter()
        .all(|tag| tag.as_str().is_some_and(|tag| tag.chars().count() == 16)));
    assert_eq!(text(peer, "baseUrl").chars().count(), 500);
    assert_eq!(text(peer, "appVersion").chars().count(), 32);
    assert_eq!(text(peer, "hostname").chars().count(), 120);
    let offered = list(peer, "capabilities");
    assert_eq!(offered.len(), 16);
    assert!(offered
        .iter()
        .all(|item| item.as_str().is_some_and(|item| item.chars().count() == 64)));
    assert_eq!(text(peer, "address").chars().count(), 64);
    assert_eq!(text(peer, "lastSeenAt").chars().count(), 40);
    // Kept whole, because it is compared and never shown cut: the id, and
    // the certificate.
    assert_eq!(text(peer, "instanceId"), braggart.id());
    assert_eq!(
        text(peer, "certificate"),
        braggart.channel.identity().certificate
    );
    assert!(flag(peer, "online"));
    assert_eq!(text(peer, "link"), "secure");
    // Nothing longer of it anywhere: the whole entry is no bigger than the
    // sum of its limits.
    let whole = serde_json::to_string(peer).expect("the entry is written");
    assert!(whole.len() < 7_000, "{} bytes", whole.len());

    // Why a list could not be read is cut no less.
    braggart.channel.fail_always(LanError::Unreachable {
        message: "败".repeat(600),
    });
    tokio::time::advance(PEER_PROFILE_TTL + Duration::from_secs(1)).await;
    watcher.state().await;
    a_breath().await;
    let state = watcher.state().await;
    let peer = peer_in(&state, &braggart.id());
    assert_eq!(text(peer, "profileError").chars().count(), 500);
}

#[tokio::test(start_paused = true)]
async fn fifty_lists_that_change_at_once_are_told_as_one_change_and_are_shown_whole() {
    let network = Network::new();
    let watcher = network.node("watcher");
    let crowd: Vec<_> = (0..50)
        .map(|n| network.onlooker(&format!("crowd{n:02}")))
        .collect();
    let names: Vec<&str> = crowd.iter().map(|peer| peer.channel.name()).collect();
    watcher.channel.see(&names);
    let readings = || {
        names
            .iter()
            .map(|name| network.count(name, "GET", PROFILE_PATH))
            .sum::<usize>()
    };

    watcher.state().await;
    watcher
        .wait_for("every list is read", || readings() == 50)
        .await;
    assert!(crowd
        .iter()
        .all(|peer| kept(&watcher, &peer.id()).is_some()));
    watcher.settle().await;

    // Every list changes on its peer, and a refresh reads all of them again.
    for peer in &crowd {
        peer.show_one(&format!("Renamed {}", peer.channel.name()));
    }
    let told_before = watcher.host.changes().len();
    let state = watcher.call("refresh", json!([])).await;
    assert_eq!(readings(), 100, "each peer is asked once");
    watcher.settle().await;
    let told = watcher.host.changes()[told_before..].to_vec();
    assert_eq!(
        told,
        vec![json!({ "action": "discovery" })],
        "fifty changes that name no group are told as one"
    );
    for peer in &crowd {
        assert_eq!(
            list(peer_in(&state, &peer.id()), "groups").len(),
            1,
            "{} is shown with its list",
            peer.channel.name()
        );
    }
    // Reading the state again and again costs nothing while the lists are
    // fresh.
    for _ in 0..5 {
        watcher.state().await;
    }
    watcher.settle().await;
    assert_eq!(readings(), 100);
    assert_eq!(watcher.host.changes().len(), told_before + 1);
}

#[tokio::test]
async fn no_more_than_four_peer_lists_are_read_at_once_however_many_have_gone_stale() {
    let network = Network::new();
    let watcher = network.node("watcher");
    let crowd: Vec<_> = (0..24)
        .map(|n| {
            let peer = network.onlooker(&format!("slow{n:02}"));
            peer.show_one("Somewhere to be");
            // Where an instance that takes its time would hold the request.
            peer.channel.hold_under(PROFILE_PATH);
            peer
        })
        .collect();
    let names: Vec<&str> = crowd.iter().map(|peer| peer.channel.name()).collect();
    watcher.channel.see(&names);

    watcher.state().await;
    watcher
        .wait_for("the first four are being waited on", || {
            network.in_flight() == PROFILE_READS_AT_ONCE
        })
        .await;
    watcher.settle().await;
    assert_eq!(network.most_in_flight(), PROFILE_READS_AT_ONCE);
    assert_eq!(network.arrivals(), PROFILE_READS_AT_ONCE);

    // Let go of together, they are still answered four at a time.
    for peer in &crowd {
        peer.channel.release();
    }
    watcher
        .wait_for("every list is read", || network.arrivals() == 24)
        .await;
    watcher.settle().await;
    assert_eq!(network.arrivals(), 24, "each peer is asked once");
    assert_eq!(network.most_in_flight(), PROFILE_READS_AT_ONCE);
    for peer in &crowd {
        assert_eq!(
            list(peer_in(&watcher.state().await, &peer.id()), "groups").len(),
            1,
            "{}",
            peer.channel.name()
        );
    }
}

#[tokio::test(start_paused = true)]
async fn twelve_groups_changed_at_once_are_told_once_each_and_the_change_that_names_no_group_once()
{
    let network = Network::new();
    let owner = network.node("owner");
    let speaker = network.node("speaker");
    named(&owner, "Owner").await;
    let mut rooms = Vec::new();
    for written in 0..12 {
        let id = group_on(&owner, json!({ "name": format!("Room {written}") })).await;
        invite_into(&owner, &speaker, &id, "研发").await;
        assert_eq!(
            owner.the_group(&id).humans().count(),
            2,
            "room {written}: the owner has the speaker in it"
        );
        rooms.push(id);
    }
    owner.settle().await;
    let told_before = owner.host.changes().len();

    // All in one moment: three messages into the first room, the last of them
    // naming the owner, one into each of the others, and a change to the
    // identity, which names no group.
    let owner_id = owner.id();
    let speaker_id = speaker.id();
    for (written, room) in rooms.iter().enumerate() {
        let token = owner.the_group(room).access_token.clone();
        let says = if written == 0 { 3 } else { 1 };
        for nth in 0..says {
            let names_the_owner = nth == 2;
            let (status, body) = speaker
                .request(
                    &owner,
                    post(
                        Shared::group_path(room, "/messages"),
                        message_post(
                            room,
                            &speaker_id,
                            "Speaker",
                            &format!("Said into room {written}, number {nth}"),
                            if names_the_owner {
                                json!({ "mentionPeerIds": [owner_id] })
                            } else {
                                json!({})
                            },
                            json!([]),
                        ),
                        Some(&token),
                    ),
                )
                .await;
            assert_eq!(
                status,
                200,
                "room {written}, message {nth}: {body}; the owner has {:?}",
                owner.the_group(room).members
            );
        }
    }
    let state = owner
        .call("saveIdentity", json!([{ "role": "测试" }]))
        .await;
    assert_eq!(text(&state, "identity.role"), "测试");
    assert_eq!(owner.the_group(&rooms[0]).messages.len(), 3);

    // Told once for each group, and once for the one change that names none.
    owner.settle().await;
    let told = owner.host.changes()[told_before..].to_vec();
    let with_group: Vec<&Value> = told
        .iter()
        .filter(|payload| payload.get("groupId").is_some())
        .collect();
    let without: Vec<&Value> = told
        .iter()
        .filter(|payload| payload.get("groupId").is_none())
        .collect();
    assert_eq!(told.len(), 13, "{told:?}");
    let mut told_rooms: Vec<&str> = with_group
        .iter()
        .map(|payload| text(payload, "groupId"))
        .collect();
    told_rooms.sort_unstable();
    let mut every_room: Vec<&str> = rooms.iter().map(String::as_str).collect();
    every_room.sort_unstable();
    assert_eq!(
        told_rooms, every_room,
        "every group once, and no two as one: {told:?}"
    );
    for payload in &with_group[1..] {
        assert_eq!(text(payload, "action"), "message-received", "{payload}");
    }
    // Of what changed in the first room, the one the catalog is read again
    // for is named.
    let first_room = with_group
        .iter()
        .find(|payload| payload["groupId"] == json!(rooms[0]))
        .copied();
    assert_eq!(
        first_room,
        Some(&json!({ "action": "mentioned", "groupId": rooms[0] }))
    );
    let without: Vec<Value> = without.into_iter().cloned().collect();
    assert_eq!(without, vec![json!({ "action": "identity" })]);
    // The owner was named, and the mark is in the state.
    assert_eq!(
        at(&owner.state().await, "mentionGroupIds"),
        &json!([rooms[0]])
    );
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_stopped_announcing_itself_is_shown_no_longer_and_its_list_is_forgotten_ten_minutes_later(
) {
    let network = Network::new();
    let watcher = network.node("watcher");
    let bob = network.onlooker("bob");
    let shown = bob.show_one("Bob's open room");
    watcher.channel.see_one("bob");

    watcher.state().await;
    a_breath().await;
    assert_eq!(list_of(&watcher, &bob.id()).await, json!([shown]));

    // Off the network: not among the peers from the next look on, and nothing
    // asked of it.
    let readings = network.count("bob", "GET", PROFILE_PATH);
    bob.channel.go_offline();
    let state = watcher.state().await;
    assert!(list(&state, "discovery.peers").is_empty());
    // The list is kept for ten minutes past the last time the peer was seen,
    // in case it comes back.
    tokio::time::advance(PROFILE_STALE_AFTER - Duration::from_secs(1)).await;
    watcher.state().await;
    a_breath().await;
    assert!(kept(&watcher, &bob.id()).is_some());
    tokio::time::advance(Duration::from_secs(2)).await;
    watcher.state().await;
    assert!(kept(&watcher, &bob.id()).is_none());
    assert_eq!(network.count("bob", "GET", PROFILE_PATH), readings);

    // Back on the network, read again.
    bob.channel.come_online();
    watcher.state().await;
    a_breath().await;
    assert_eq!(list_of(&watcher, &bob.id()).await, json!([shown]));
}
