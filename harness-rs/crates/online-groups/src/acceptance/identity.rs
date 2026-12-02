//! The identity, the shape of what the window reads, and the calls the host
//! makes.
//!
//! Ports the TypeScript suite's reading of `getState()`: the identity field
//! by field, the discovery state field by field (`OnlineGroupState`,
//! `LanDiscoverySnapshot`), and what every scenario took for granted of
//! `saveIdentity`, that only the fields sent are changed and the name is never
//! left empty.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use worldbase_lan::channel::PeerChannel;
use worldbase_lan::MULTICAST_ADDR;

use super::fixes::deliver_invitation;
use super::routes::{logged, says};
use super::{at, flag, group_on, has_keys, has_keys_with, list, node_over, number, row, text};
use crate::error::code;
use crate::messages as msg;
use crate::testing::host::RecordingHost;
use crate::testing::node::read_json;
use crate::testing::Network;
use crate::{OnlineGroups, OpenOptions};

/// The keys of `identity.json`, as the TypeScript store wrote them.
const IDENTITY_KEYS: &[&str] = &[
    "instanceId",
    "displayName",
    "role",
    "avatar",
    "background",
    "tags",
    "discoveryEnabled",
    "advertiseGroups",
    "createdAt",
    "updatedAt",
];

/// The keys of what `onlineGroups.state` returns (`OnlineGroupState`).
const STATE_KEYS: &[&str] = &[
    "identity",
    "discovery",
    "groups",
    "inbox",
    "mentionGroupIds",
    "localAddresses",
    "serverPort",
];

/// The keys of `discovery.local`, and of a peer in `discovery.peers` besides
/// `profileError`, `address`, `lastSeenAt`, `online` and `link`.
const ANNOUNCED_KEYS: &[&str] = &[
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
];

/// The keys a group has as the window reads it (`OnlineGroup`), tokens left
/// out: those never leave the main process.
const GROUP_KEYS: &[&str] = &[
    "id",
    "name",
    "icon",
    "description",
    "ownerPeerId",
    "ownerName",
    "accessRole",
    "joinPolicy",
    "createdAt",
    "updatedAt",
    "members",
    "messages",
    "delegations",
];

/// The keys a person's row has (`OnlineGroupMember`), the optional ones left
/// out.
const HUMAN_KEYS: &[&str] = &[
    "id",
    "peerId",
    "peerName",
    "kind",
    "role",
    "avatar",
    "background",
    "tags",
    "accessRole",
    "baseUrl",
    "joinedAt",
    "updatedAt",
];

#[tokio::test]
async fn a_first_start_makes_an_identity_named_after_the_machine_and_the_state_has_exactly_the_keys_the_window_reads(
) {
    let network = Network::new();
    let dir = network.root().join("first");
    let alone = OnlineGroups::open(OpenOptions {
        data_dir: dir.clone(),
        host: Arc::new(RecordingHost::default()),
    })
    .expect("the online groups open");
    // Opened, and nothing more: no channel, so there is nothing to hear and
    // nothing is said.
    let id = alone.instance_id().to_string();
    let tail = id
        .strip_prefix("worldbase-")
        .expect("the id is one WorldBase made");
    assert_eq!(tail.len(), 32, "{id}");
    assert!(tail.chars().all(|c| c.is_ascii_hexdigit()), "{id}");

    let written = read_json(&dir.join("identity.json"));
    has_keys(&written, IDENTITY_KEYS);
    assert_eq!(text(&written, "instanceId"), id);
    // With no name of its own it goes by the machine's.
    assert!(
        text(&written, "displayName").ends_with(" · WorldBase"),
        "{}",
        written
    );
    assert_eq!(text(&written, "role"), "成员");
    assert_eq!(text(&written, "avatar"), "");
    assert_eq!(text(&written, "background"), "aurora");
    assert_eq!(at(&written, "tags"), &json!([]));
    assert!(!flag(&written, "discoveryEnabled"));
    assert!(flag(&written, "advertiseGroups"));
    // Both made on the first start.
    assert!(
        text(&written, "createdAt").starts_with("20")
            && text(&written, "updatedAt").starts_with("20")
    );

    let state = alone.state().await.expect("the state is read");
    has_keys(&state, STATE_KEYS);
    // What the window is shown is what the file says.
    assert_eq!(at(&state, "identity"), &written);
    let discovery = at(&state, "discovery");
    has_keys(
        discovery,
        &[
            "running",
            "enabled",
            "local",
            "peers",
            "multicastAddress",
            "port",
            "error",
        ],
    );
    assert!(!flag(discovery, "running"));
    assert!(!flag(discovery, "enabled"));
    assert_eq!(text(discovery, "error"), msg::HARNESS_UNAVAILABLE);
    assert_eq!(
        text(discovery, "multicastAddress"),
        MULTICAST_ADDR.to_string()
    );
    assert_eq!(
        number(discovery, "port"),
        i64::from(worldbase_lan::DISCOVERY_PORT)
    );
    assert!(list(discovery, "peers").is_empty());
    let local = at(discovery, "local");
    has_keys(local, ANNOUNCED_KEYS);
    assert_eq!(text(local, "instanceId"), id);
    assert_eq!(text(local, "displayName"), text(&written, "displayName"));
    // A person's role is not offered to the whole network.
    assert_eq!(text(local, "role"), "");
    assert_eq!(text(local, "baseUrl"), "");
    assert_eq!(text(local, "certificate"), "");
    assert!(list(local, "capabilities")
        .iter()
        .any(|item| item == "worldbase.tls/v1"));
    assert_eq!(at(local, "groups"), &json!([]));
    assert_eq!(at(&state, "groups"), &json!([]));
    assert_eq!(at(&state, "inbox"), &json!([]));
    assert_eq!(at(&state, "mentionGroupIds"), &json!([]));
    // Nowhere to reach this instance while there is no channel.
    assert_eq!(at(&state, "localAddresses"), &json!([]));
    assert_eq!(number(&state, "serverPort"), 0);
    // The same, as the channel announces it: nothing it does not know.
    alone.set_host_facts("mac-a", "1.7.6-test");
    let announced = alone.discovery_identity();
    assert_eq!(announced.instance_id, id);
    assert_eq!(announced.hostname, "mac-a");
    assert_eq!(announced.app_version, "1.7.6-test");
    assert_eq!(announced.role, "");
    assert_eq!(announced.certificate, "");
    assert_eq!(announced.base_url, "");

    // Opened again over the same files: the same instance, and this time with
    // a channel under it. The name is not made from the machine's a second
    // time.
    let node = network.node_as("first", dir, Arc::new(RecordingHost::default()));
    assert_eq!(node.id(), id);
    let state = node.state().await;
    assert_eq!(
        text(&state, "identity.displayName"),
        text(&written, "displayName")
    );
    let discovery = at(&state, "discovery");
    has_keys(
        discovery,
        &[
            "running",
            "enabled",
            "local",
            "peers",
            "multicastAddress",
            "port",
        ],
    );
    // Whether discovery is on is the channel's to say now, not the card's.
    assert!(flag(discovery, "running"));
    assert!(flag(discovery, "enabled"));
    let local = at(discovery, "local");
    // With a channel under it, this instance has a safety code to show.
    let mut announced_with_code = ANNOUNCED_KEYS.to_vec();
    announced_with_code.push("safetyCode");
    has_keys(local, &announced_with_code);
    assert_eq!(
        text(local, "safetyCode"),
        worldbase_lan::channel::api::safety_code(&node.channel.identity().fingerprint)
    );
    assert_eq!(text(local, "baseUrl"), node.url());
    assert_eq!(
        text(local, "certificate"),
        node.channel.identity().certificate
    );
    // Found for itself on opening: the machine's name, and this build's version.
    assert!(!text(local, "hostname").is_empty());
    assert_eq!(text(local, "appVersion"), env!("CARGO_PKG_VERSION"));
    node.service.set_host_facts("mac-a", "1.7.6-test");
    let state = node.state().await;
    let local = at(&state, "discovery.local");
    assert_eq!(text(local, "hostname"), "mac-a");
    assert_eq!(text(local, "appVersion"), "1.7.6-test");
    // The one address the channel names, and its port.
    let url = node.url();
    let authority = url
        .rsplit_once("://")
        .map_or(url.as_str(), |(_, rest)| rest);
    let (host, port) = authority.rsplit_once(':').expect("the address has a port");
    assert_eq!(at(&state, "localAddresses"), &json!([host]));
    assert_eq!(
        number(&state, "serverPort"),
        port.parse::<i64>().expect("the port is a number")
    );

    // A group is shown in the profile, never in the announcement: that is
    // broadcast in plain sight.
    let made = node
        .call(
            "create",
            json!([{ "name": "Shown", "icon": "🎨", "description": "What is shown" }]),
        )
        .await;
    let group_id = text(&made, "id").to_string();
    has_keys_with(&made, GROUP_KEYS, &["settingsUpdatedAt"]);
    assert_eq!(at(&made, "accessRole"), "owner");
    assert_eq!(at(&made, "joinPolicy"), "approval");
    assert_eq!(text(&made, "ownerPeerId"), id);
    assert_eq!(text(&made, "ownerName"), text(&written, "displayName"));
    assert_eq!(at(&made, "messages"), &json!([]));
    assert_eq!(at(&made, "delegations"), &json!([]));
    let own = at(&made, "members.0");
    has_keys_with(own, HUMAN_KEYS, &["roleUpdatedAt"]);
    assert_eq!(text(own, "peerId"), id);
    assert_eq!(text(own, "kind"), "human");
    assert_eq!(at(own, "accessRole"), "owner");
    assert_eq!(text(own, "baseUrl"), node.url());
    assert!(node.service.discovery_identity().groups.is_empty());
    assert!(node.channel.announcement().groups.is_empty());
    let state = node.state().await;
    assert_eq!(
        at(&state, "discovery.local.groups"),
        &json!([{
            "id": group_id,
            "name": "Shown",
            "icon": "🎨",
            "memberCount": 1,
            "ownerName": text(&written, "displayName"),
            "joinPolicy": "approval",
        }]),
    );
    // What `getGroup` returns: the group, and the identity beside it.
    let got = node.call("getGroup", json!([group_id])).await;
    has_keys(&got, &["group", "identity"]);
    assert_eq!(at(&got, "group"), &made);
    assert_eq!(at(&got, "identity"), at(&state, "identity"));

    // Started twice, stopped twice, started again: nothing comes of calling
    // them out of turn, and the files are as they were.
    node.service.start();
    node.service.start();
    node.service.stop();
    node.service.stop();
    node.service.start();
    node.settle().await;
    assert_eq!(node.groups().len(), 1);
    assert_eq!(at(&node.state().await, "identity"), &written);
    node.service.stop();
}

#[tokio::test]
async fn an_identity_written_by_the_typescript_version_opens_as_it_was_and_a_damaged_one_is_read_as_well_as_it_can_be(
) {
    let network = Network::new();
    // What the TypeScript store wrote for a person who filled their card in.
    let written = json!({
        "instanceId": "worldbase-0123456789abcdef0123456789abcdef",
        "displayName": "Mac A",
        "role": "产品",
        "avatar": "🧑‍🚀",
        "background": "sunset",
        "tags": ["产品", "AI"],
        "discoveryEnabled": true,
        "advertiseGroups": true,
        "createdAt": "2026-11-01T08:00:00.000Z",
        "updatedAt": "2026-11-02T09:30:00.000Z"
    });
    let node = node_over(&network, "kept", &[("identity.json", written.clone())]);
    let state = node.state().await;
    assert_eq!(at(&state, "identity"), &written);
    assert!(flag(&state, "discovery.enabled"));
    // Only read: the file is as it was.
    assert_eq!(read_json(&node.dir.join("identity.json")), written);
    // And it is what the instance goes by on the network.
    let announced = node.service.discovery_identity();
    assert_eq!(
        announced.instance_id,
        "worldbase-0123456789abcdef0123456789abcdef"
    );
    assert_eq!(announced.display_name, "Mac A");
    assert_eq!(announced.avatar, "🧑‍🚀");
    assert_eq!(announced.tags, vec!["产品", "AI"]);
    assert_eq!(announced.role, "");

    // One that something else wrote altogether: each field read for what it
    // is, and the rest filled in as the store always filled it.
    let messy = json!({
        "instanceId": "worldbase-fedcba9876543210fedcba9876543210",
        "displayName": "   ",
        "role": 42,
        "avatar": { "icon": "yes" },
        "background": "lava",
        "tags": "产品",
        "discoveryEnabled": "yes",
        "advertiseGroups": 0,
        "favouriteColour": "blue",
        "createdAt": "2026-11-01T08:00:00.000Z"
    });
    let node = node_over(&network, "messy", &[("identity.json", messy)]);
    let state = node.state().await;
    let identity = at(&state, "identity");
    has_keys(identity, IDENTITY_KEYS);
    assert_eq!(
        text(identity, "instanceId"),
        "worldbase-fedcba9876543210fedcba9876543210"
    );
    // Nothing that reads as a name: the machine's, as on a first start.
    assert!(text(identity, "displayName").ends_with(" · WorldBase"));
    assert_eq!(text(identity, "role"), "成员");
    assert_eq!(text(identity, "avatar"), "");
    assert_eq!(text(identity, "background"), "aurora");
    assert_eq!(at(identity, "tags"), &json!([]));
    assert!(!flag(identity, "discoveryEnabled"));
    // Only the one word `false` ever meant that groups are not shown.
    assert!(flag(identity, "advertiseGroups"));
    assert_eq!(text(identity, "createdAt"), "2026-11-01T08:00:00.000Z");
    has_keys(&read_json(&node.dir.join("identity.json")), IDENTITY_KEYS);

    // A file cut off half way is kept as it was under another name, and the
    // instance starts with a new identity: a damaged file never kept it from
    // starting, but what was in it is not written over either.
    let _ = logged();
    let torn = "{\"instanceId\": \"worldbase-torn-off-here";
    let node = network.node_with_files("torn", Arc::new(RecordingHost::default()), |dir| {
        std::fs::write(dir.join("identity.json"), torn).expect("the torn file is written");
    });
    let state = node.state().await;
    let identity = at(&state, "identity");
    has_keys(identity, IDENTITY_KEYS);
    assert_eq!(text(identity, "instanceId"), node.id());
    assert!(node.id().starts_with("worldbase-") && node.id().len() == "worldbase-".len() + 32);
    has_keys(&read_json(&node.dir.join("identity.json")), IDENTITY_KEYS);
    let kept = aside_files(&node.dir, "identity");
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(
        std::fs::read_to_string(&kept[0]).expect("the kept file reads"),
        torn
    );
    let said = logged();
    assert!(
        said.iter().any(|line| says(
            line,
            "path",
            &node.dir.join("identity.json").display().to_string()
        ) && says(line, "kept", &kept[0].display().to_string())
            && says(line, "message", "the identity could not be parsed")),
        "{said:?}"
    );
}

/// The files set aside under `stem.unreadable-<when>.json` in `dir`, oldest
/// first.
fn aside_files(dir: &Path, stem: &str) -> Vec<PathBuf> {
    let wanted = format!("{stem}.unreadable-");
    let mut kept: Vec<PathBuf> = std::fs::read_dir(dir)
        .expect("the directory reads")
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&wanted))
        .map(|entry| entry.path())
        .collect();
    kept.sort();
    kept
}

#[tokio::test]
async fn an_identity_that_cannot_be_read_is_left_as_it_is_and_the_service_does_not_start() {
    let network = Network::new();
    // A directory where the file goes: there, and not to be read as a file.
    let dir = network.root().join("unreadable-identity");
    std::fs::create_dir_all(dir.join("identity.json")).expect("a directory is put in its place");

    let error = OnlineGroups::open(OpenOptions {
        data_dir: dir.clone(),
        host: Arc::new(RecordingHost::default()),
    })
    .expect_err("an identity that cannot be read is not one to start on");
    assert_eq!(error.code, code::IO, "{error}");
    assert!(error.message.contains("identity.json"), "{error}");
    // Nothing was made in its place, and it was not moved anywhere.
    assert!(dir.join("identity.json").is_dir(), "the file is as it was");
    assert!(aside_files(&dir, "identity").is_empty());
    let entries: Vec<String> = std::fs::read_dir(&dir)
        .expect("the directory reads")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        entries.len(),
        3,
        "only the two directories the store makes: {entries:?}"
    );
}

#[tokio::test]
async fn an_inbox_that_cannot_be_read_or_parsed_is_kept_under_another_name_and_the_inbox_starts_empty(
) {
    // The log capture is put in place before anything is logged.
    let _ = logged();
    let network = Network::new();

    // A file cut off half way: kept as it was, and the inbox starts empty.
    let torn = "{\"id\": \"invite-torn";
    let guest = network.node_with_files("torn-inbox", Arc::new(RecordingHost::default()), |dir| {
        std::fs::write(dir.join("inbox.json"), torn).expect("the torn inbox is written");
    });
    assert_eq!(at(&guest.state().await, "inbox"), &json!([]));
    let kept = aside_files(&guest.dir, "inbox");
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(
        std::fs::read_to_string(&kept[0]).expect("the kept inbox reads"),
        torn
    );
    assert!(
        !guest.dir.join("inbox.json").exists(),
        "no new inbox is written until there is something to put in it"
    );
    let said = logged();
    assert!(
        said.iter()
            .any(|line| says(line, "kept", &kept[0].display().to_string())
                && says(line, "message", "the inbox could not be read")),
        "{said:?}"
    );

    // What arrives next goes into a new inbox, and what was kept is not
    // written over.
    let owner = network.node("owner");
    let group = group_on(&owner, json!({ "name": "Room" })).await;
    let invitation = deliver_invitation(&owner, &guest, &group).await;
    let state = guest.state().await;
    let inbox = list(&state, "inbox");
    assert_eq!(inbox.len(), 1, "{inbox:?}");
    assert_eq!(text(&inbox[0], "id"), invitation);
    let written = read_json(&guest.dir.join("inbox.json"));
    assert_eq!(list(&written, "").len(), 1, "{written}");
    assert_eq!(
        std::fs::read_to_string(&kept[0]).expect("the kept inbox still reads"),
        torn,
        "what could not be read is still as it was"
    );

    // A directory where the file is: read not at all, and kept as it is
    // under another name.
    let other = network.node_with_files("wrong-inbox", Arc::new(RecordingHost::default()), |dir| {
        std::fs::create_dir(dir.join("inbox.json"))
            .expect("a directory can stand where the inbox goes");
    });
    assert_eq!(at(&other.state().await, "inbox"), &json!([]));
    let kept = aside_files(&other.dir, "inbox");
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert!(kept[0].is_dir(), "the directory is kept under another name");
    assert!(!other.dir.join("inbox.json").exists());
}

#[tokio::test]
async fn saving_an_identity_changes_only_what_was_sent_and_never_leaves_the_name_empty() {
    let network = Network::new();
    let node = network.node("a");
    let id = node.id();
    let group = group_on(&node, json!({ "name": "Room", "role": "产品" })).await;
    let before = at(&node.state().await, "identity").clone();
    // The moments on a record count milliseconds, and the identity was made
    // and written over in the same one. Wait one out on the clock itself:
    // Tokio's time, if held, does not move the clock the records are read from.
    std::thread::sleep(Duration::from_millis(5));

    // Everything at once.
    let state = node
        .call(
            "saveIdentity",
            json!([{
                "displayName": "  Mac B  ",
                "role": "研发",
                "avatar": "  🦊🧑‍🚀  ",
                "background": "ocean",
                "tags": [" 研发 ", "研发", 7, "远程", "", "c", "d", "e", "f"],
                "advertiseGroups": false,
            }]),
        )
        .await;
    let identity = at(&state, "identity");
    has_keys(identity, IDENTITY_KEYS);
    assert_eq!(text(identity, "displayName"), "Mac B");
    assert_eq!(text(identity, "role"), "研发");
    // Four characters of whatever kind, and not one more.
    assert_eq!(text(identity, "avatar"), "🦊🧑‍🚀");
    assert_eq!(text(identity, "background"), "ocean");
    assert_eq!(
        at(identity, "tags"),
        &json!(["研发", "远程", "c", "d", "e", "f"])
    );
    assert!(!flag(identity, "advertiseGroups"));
    // Not sent, so not changed.
    assert_eq!(text(identity, "instanceId"), id);
    assert!(!flag(identity, "discoveryEnabled"));
    assert_eq!(text(identity, "createdAt"), text(&before, "createdAt"));
    assert_ne!(text(identity, "updatedAt"), text(&before, "updatedAt"));
    // The file holds what the window was shown, and the host was told.
    assert_eq!(read_json(&node.dir.join("identity.json")), *identity);
    node.settle().await;
    assert_eq!(node.host.changed("identity").len(), 1);

    // The row this instance has in a group follows the card. The role in the
    // group is the group's own, and stays.
    let room = node.the_group(&group);
    let own = row(&room, &id);
    assert_eq!(own.peer_name, "Mac B");
    assert_eq!(own.role, "产品");
    assert_eq!(own.avatar, "🦊🧑‍🚀");
    assert_eq!(own.tags, vec!["研发", "远程", "c", "d", "e", "f"]);
    assert_eq!(node.the_group(&group).owner_name, "Mac B");
    let cut = node
        .call("saveIdentity", json!([{ "avatar": "🦊🧑‍🚀x👩‍💻" }]))
        .await;
    assert_eq!(text(&cut, "identity.avatar"), "🦊🧑‍🚀");

    // Nothing sent changes nothing but the moment.
    let before = read_json(&node.dir.join("identity.json"));
    for nothing in [json!({}), json!(null)] {
        let state = node.call("saveIdentity", json!([nothing.clone()])).await;
        assert_eq!(text(&state, "identity.displayName"), "Mac B");
        assert_eq!(text(&state, "identity.role"), "研发");
        assert_eq!(at(&state, "identity.tags"), &before["tags"]);
        assert!(!flag(&state, "identity.advertiseGroups"));
        has_keys(&read_json(&node.dir.join("identity.json")), IDENTITY_KEYS);
    }

    // A name that reads as nothing is refused, and nothing else in the same
    // call is kept either.
    for blank in [
        json!("   "),
        json!(""),
        json!(42),
        json!(["Mac"]),
        json!({ "name": "Mac" }),
    ] {
        let kept = read_json(&node.dir.join("identity.json"));
        let refused = node
            .refused(
                "saveIdentity",
                json!([{ "displayName": blank, "role": "不该留下" }]),
                msg::DISPLAY_NAME_REQUIRED,
            )
            .await;
        assert_eq!(refused, code::INVALID_ARGUMENT);
        assert_eq!(read_json(&node.dir.join("identity.json")), kept);
    }

    // Only `false` stops groups being shown, and only `true` switches
    // discovery on: anything else is what it was.
    let state = node
        .call(
            "saveIdentity",
            json!([{ "advertiseGroups": "no", "discoveryEnabled": 1, "background": "lava" }]),
        )
        .await;
    assert!(flag(&state, "identity.advertiseGroups"));
    assert!(!flag(&state, "identity.discoveryEnabled"));
    assert_eq!(text(&state, "identity.background"), "aurora");
    assert_eq!(
        row(&node.the_group(&group), &id).background.as_str(),
        "aurora"
    );

    // Discovery on: the state says so at once, and the announcement carries
    // what the card says.
    let state = node
        .call(
            "saveIdentity",
            json!([{ "discoveryEnabled": true, "tags": ["studio"] }]),
        )
        .await;
    assert!(flag(&state, "discovery.enabled"));
    let announced = node.channel.announcement();
    assert_eq!(announced.display_name, "Mac B");
    assert_eq!(announced.tags, vec!["studio"]);
    assert!(node.service.discovery_enabled());
}

#[tokio::test]
async fn a_call_that_is_not_one_of_the_crate_s_and_an_argument_of_the_wrong_kind_are_refused_by_name(
) {
    let network = Network::new();
    let node = network.node("a");
    let group = group_on(&node, json!({ "name": "Room" })).await;

    // A call there is no handler for, with the prefix and without.
    for method in [
        "nonsense",
        "onlineGroups.nonsense",
        "onlineGroups.nonsense:more",
    ] {
        let refused = node
            .service
            .dispatch(method, json!([]))
            .await
            .expect_err("there is no such call");
        assert_eq!(refused.code, code::UNKNOWN_METHOD);
        assert_eq!(
            refused.message,
            format!(
                "Unknown online groups method: {}",
                method.strip_prefix("onlineGroups.").unwrap_or(method)
            )
        );
    }
    // The arguments are the positional arguments of the IPC call, in an array.
    // One with none at all is an empty call.
    let bare = node
        .service
        .dispatch("state", Value::Null)
        .await
        .expect("the state is read");
    has_keys(&bare, STATE_KEYS);
    assert_eq!(at(&bare, "identity"), at(&node.state().await, "identity"));
    let not_an_array = node
        .service
        .dispatch("onlineGroups.state", json!({ "x": 1 }))
        .await
        .expect_err("the arguments are not an array");
    assert_eq!(not_an_array.code, code::INVALID_ARGUMENT);
    assert_eq!(
        not_an_array.message,
        "params must be an array of arguments."
    );
    let as_text = node
        .service
        .dispatch("onlineGroups.state", json!("[]"))
        .await
        .expect_err("the arguments are a string");
    assert_eq!(as_text.message, "params must be an array of arguments.");

    // Every argument by its position, and by what kind it has to be.
    for (method, args, message) in [
        ("getGroup", json!([1]), "groupId must be a string."),
        ("getGroup", json!([]), "groupId must be a string."),
        ("create", json!(["x"]), "input must be an object."),
        ("create", json!([{ "name": 7 }]), "群组名称不能为空。"),
        ("update", json!(["g", "x"]), "input must be an object."),
        ("update", json!(["g"]), "input must be an object."),
        ("invite", json!([group, "x"]), "peerIds must be an array."),
        ("invite", json!([group, [1]]), "peerIds must be strings."),
        ("requestJoin", json!([1, group]), "peerId must be a string."),
        ("acknowledgePeer", json!([1]), "peerId must be a string."),
        ("acknowledgePeer", json!([]), "peerId must be a string."),
        (
            "setMemberAccessRole",
            json!([group, 1]),
            "memberPeerId must be a string.",
        ),
        (
            "acceptInvitation",
            json!([1]),
            "invitationId must be a string.",
        ),
        (
            "decideJoinRequest",
            json!([1]),
            "requestId must be a string.",
        ),
        ("addAgent", json!([group, "a", 7]), "role must be a string."),
        (
            "addAgent",
            json!([group, "a", Value::Null, Value::Null, 7]),
            "name must be a string.",
        ),
        (
            "removeAgent",
            json!([group, 1]),
            "memberId must be a string.",
        ),
        (
            "sendMessage",
            json!([group, "hi", "x"]),
            "files must be an array.",
        ),
        (
            "sendMessage",
            json!([group, 7]),
            "content must be a string.",
        ),
        ("sync", json!([]), "groupId must be a string."),
        (
            "decideDelegation",
            json!([group, 1]),
            "delegationId must be a string.",
        ),
        (
            "runAgentMessage",
            json!([group, "a"]),
            "prompt must be a string.",
        ),
        (
            "readAttachment",
            json!([group, 1]),
            "attachmentId must be a string.",
        ),
        ("leave", json!([]), "groupId must be a string."),
        ("delete", json!([1]), "groupId must be a string."),
        (
            "createDelegation",
            json!([group, "a", 1]),
            "task must be a string.",
        ),
    ] {
        let kept = node.groups();
        let refused = node.refused(method, args, message).await;
        assert_eq!(refused, code::INVALID_ARGUMENT, "onlineGroups.{method}");
        assert_eq!(node.groups(), kept, "onlineGroups.{method} changed a group");
    }
    // A missing argument to a call that has none optional is not a string,
    // and a `null` where a string may be left out is left out.
    node.refused("trustPeer", json!([]), msg::TRUST_NO_CERTIFICATE)
        .await;
    node.refused(
        "acceptInvitation",
        json!([null]),
        "invitationId must be a string.",
    )
    .await;
    // What is not a group id there is no group.
    node.call("setViewedGroup", json!([7])).await;
    node.call("setViewedGroup", json!([null])).await;
    node.call("setViewedGroup", json!([])).await;

    // A group that is not there.
    let missing = node
        .ask("getGroup", json!(["no-such-group"]))
        .await
        .expect_err("there is no such group");
    assert_eq!(
        (missing.code.as_str(), missing.message.as_str()),
        (code::NOT_FOUND, "在线群组不存在。")
    );
    node.refused(
        "update",
        json!(["no-such-group", { "name": "No" }]),
        "在线群组不存在。",
    )
    .await;
    assert_eq!(node.groups().len(), 1);
}
