//! The fixes asked for after the second review of the move into Rust
//! (`.fangyang/lan-rust/review-2-a.md`), in the order of the task that lists
//! them.
//!
//! Each test is named for the one thing it holds, and kept under the item of
//! the task it came from, so that what is covered can be read off the list of
//! tests. They go in as the others do: calls as the host makes them, requests
//! as another instance sends them, over a channel that is a function call.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use worldbase_lan::channel::LanError;

use super::routes::{logged, says};
use super::{
    agent_of, at, delegated, get, group_on, held, invite_into, list, member_row, message,
    message_post, named, node_over, post, read_file_of, row, said_on, text, view_of,
};
use crate::error::code;
use crate::messages::{self as msg, to_peer};
use crate::service::Shared;
use crate::testing::host::{RecordingHost, Reply};
use crate::testing::node::{read_json, write_json, Node};
use crate::testing::Network;
use crate::types::{
    AccessRole, DelegationStatus, InboxStatus, InboxType, JoinPolicy, Member,
    DEFAULT_SYNC_INTERVAL, MAX_ATTACHMENTS_PER_MESSAGE, MAX_FILE_BYTES, MAX_MEMBERS_PER_GROUP,
    MAX_MESSAGES_PER_GROUP, MAX_MESSAGE_CHARS, MAX_PENDING_DELEGATIONS, MAX_SYNC_INTERVAL,
    MAX_TOTAL_UPLOAD_BYTES,
};

/// A time so far ahead that no clock is wrong by that much.
const YEARS_AHEAD: &str = "2999-01-01T00:00:00.000Z";

/// The ids of the groups a state or a profile lists.
fn group_ids(value: &Value) -> Vec<&str> {
    list(value, "groups")
        .iter()
        .filter_map(|group| group["id"].as_str())
        .collect()
}

/// Whether the host was told of `action` for that group, once.
fn told_once(node: &Node, action: &str, group: &str) -> bool {
    let told = node.host.changed(action);
    told.len() == 1 && told[0].get("groupId").and_then(Value::as_str) == Some(group)
}

// ---- G1: a group dissolved while this instance was away ----------------

#[tokio::test]
async fn a_group_dissolved_while_a_member_was_away_is_archived_when_it_next_reads_the_owner() {
    let network = Network::new();
    let owner = network.node("owner");
    let away = network.node("away");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &away, &group, "研发").await;
    // Something only the member's copy says, to know the archived copy for
    // the one the member had.
    away.call(
        "sendMessage",
        json!([group, "Said before the group was dissolved"]),
    )
    .await;
    owner.settle().await;
    let was = away.group_file(&group);
    let snapshot = Shared::group_path(&group, "/snapshot");
    assert_eq!(network.count("owner", "GET", &snapshot), 0);
    let profile = || get("/api/online-groups/profile", None);
    let (status, shown) = owner.request(&away, profile()).await;
    assert_eq!(status, 200, "{shown}");
    assert!(group_ids(&shown).contains(&group.as_str()), "{shown}");

    // Away when the owner dissolves the group: the telling of it reaches
    // nobody, and nothing is kept to try it again. The group stays, unread.
    away.channel.go_offline();
    assert_eq!(owner.call("delete", json!([group])).await, true);
    assert!(
        network.sent().iter().any(|sent| {
            sent.to == "away"
                && sent.path == Shared::group_path(&group, "/delete")
                && sent.error.is_some()
        }),
        "the member was not told"
    );
    assert!(away.group(&group).is_some());
    assert!(!away.dir.join("archive").exists());

    // Back, and reading the group again: it is the owner's instance that is
    // asked what became of the group, and it answers that there is no such
    // group.
    away.channel.come_online();
    let gone = away
        .ask("sync", json!([group]))
        .await
        .expect_err("a group nobody holds any more is not one to hand back");
    assert_eq!(gone.message, to_peer::GROUP_NOT_FOUND);
    assert_eq!(network.count("owner", "GET", &snapshot), 1);

    // No longer listed, no longer kept as a group, and the host told under the
    // action after which it lets go of what it ran for the group.
    away.settle().await;
    assert!(away.groups().is_empty());
    assert!(group_ids(&away.state().await).is_empty());
    assert!(told_once(&away, "group-deleted", &group));

    // Not thrown away: the record as the member had it, under its own id.
    assert_eq!(
        read_json(&away.dir.join(format!("archive/{group}.json"))),
        was
    );
    assert!(!away.dir.join(format!("groups/{group}.json")).exists());
    assert!(!away.dir.join(format!("files/{group}")).exists());

    // Shown to nobody, and nothing is let in to it: a request to join is
    // refused as for a group that is not there.
    let (status, shown) = owner.request(&away, profile()).await;
    assert_eq!(status, 200, "{shown}");
    assert!(!group_ids(&shown).contains(&group.as_str()), "{shown}");
    let asked = owner
        .request(
            &away,
            post(
                "/api/online-groups/join-requests",
                json!({
                    "requestId": "asked-too-late",
                    "groupId": group,
                    "requesterPeerId": owner.id(),
                    "baseUrl": owner.url(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(asked, (404, json!({ "error": to_peer::GROUP_NOT_FOUND })));

    // There is nothing left to read.
    assert!(away.ask("sync", json!([group])).await.is_err());
}

#[tokio::test]
async fn only_the_owner_saying_there_is_no_such_group_ends_a_group_here() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "成员").await;
    // Until Bob's copy has Cara's row, she is nobody it can read the group
    // from.
    bob.wait_for("Cara's row on Bob's copy", || {
        bob.the_group(&group)
            .member_of(&cara.id())
            .is_some_and(|row| !row.base_url.is_empty())
    })
    .await;
    let snapshot = Shared::group_path(&group, "/snapshot");

    // Another member's copy saying there is no such group: it is not asked
    // that, and nothing comes of its saying it.
    cara.channel
        .answer_next_under(&snapshot, 404, json!({ "error": to_peer::GROUP_NOT_FOUND }));
    bob.call("sync", json!([group])).await;
    assert!(bob.group(&group).is_some());

    // The owner's instance saying this one is not in the group. That is the
    // owner not having a row an admin only just let in, not a group that is
    // gone.
    owner.channel.answer_next_under(
        &snapshot,
        403,
        json!({ "error": to_peer::ACCESS_TOKEN_INVALID }),
    );
    bob.call("sync", json!([group])).await;
    assert!(bob.group(&group).is_some());

    // Nor anything else it might answer.
    owner
        .channel
        .answer_next_under(&snapshot, 503, json!({ "error": "busy" }));
    bob.call("sync", json!([group])).await;
    assert!(bob.group(&group).is_some());

    // Nor nobody answering: that is a sync that failed, and the group waits
    // to be read again.
    owner.channel.go_offline();
    cara.channel.fail_next_with(LanError::Unreachable {
        message: "对端没有应答".to_string(),
    });
    assert!(bob.ask("sync", json!([group])).await.is_err());
    assert!(bob.group(&group).is_some());

    // Through all of it: nothing archived, and the host not told the group is
    // gone.
    bob.settle().await;
    assert!(bob.host.changed("group-deleted").is_empty());
    assert!(!bob.dir.join("archive").exists());
}

// ---- G8: a copy is no more trusted than the member it is read from --------

/// Waits until every instance in `copies` holds a row for each of `who` in
/// the group. The rows of whoever joined are announced on their own, and a
/// copy can only be read from somebody the reader has a row for.
async fn each_holds(copies: &[&Node], group: &str, who: &[&Node]) {
    for copy in copies {
        for other in who {
            let peer_id = other.id();
            copy.wait_for(
                &format!("{}'s row on {}'s copy", other.name, copy.name),
                || {
                    copy.group(group)
                        .is_some_and(|kept| kept.member_of(&peer_id).is_some())
                },
            )
            .await;
        }
    }
}

/// A snapshot as `holder`'s instance would answer it if its copy of the group
/// were as `made` leaves it.
fn a_copy_of(holder: &Node, group: &str, made: impl FnOnce(&mut Value)) -> Value {
    let mut copy = holder.group_file(group);
    made(&mut copy);
    json!({ "group": copy, "serverTime": crate::text::now_iso() })
}

/// Writes `said` over the fields of `value`.
fn saying(value: &mut Value, said: Value) {
    if let (Some(fields), Some(said)) = (value.as_object_mut(), said.as_object()) {
        for (key, value) in said {
            fields.insert(key.clone(), value.clone());
        }
    }
}

/// The row of the person `peer_id` in a group as JSON, to change. Fails the
/// test where there is none.
#[track_caller]
fn person<'a>(group: &'a mut Value, peer_id: &str) -> &'a mut Value {
    group["members"]
        .as_array_mut()
        .and_then(|rows| {
            rows.iter_mut()
                .find(|row| row["kind"] == "human" && row["peerId"] == peer_id)
        })
        .expect("the person has a row in this copy")
}

/// Adds `row` to the roster of a group as JSON.
fn joined(group: &mut Value, row: Value) {
    group["members"]
        .as_array_mut()
        .expect("the roster is a list")
        .push(row);
}

/// A moment in time, as a time is written.
fn at_ms(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

/// Now moved by `ms`, as a time is written.
fn shifted(ms: i64) -> String {
    at_ms(crate::text::now_ms() + ms)
}

#[tokio::test]
async fn a_plain_members_copy_is_not_asked_what_the_group_says_of_itself_whatever_time_it_puts_on_it(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(
        &owner,
        json!({ "name": "As the owner says", "description": "As first written" }),
    )
    .await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let was = bob.the_group(&group);
    let snapshot = Shared::group_path(&group, "/snapshot");
    let cara_id = cara.id();

    // Cara's copy, as one written into would have it: all four changed, once
    // with a time years ahead and once with one that is simply now. Her own
    // row is hers to change and is seen to change, so the copy is known to
    // have been read, for all that nothing else was taken from it.
    for stamp in [YEARS_AHEAD.to_string(), crate::text::now_iso()] {
        cara.channel.answer_next_under(
            &snapshot,
            200,
            a_copy_of(&cara, &group, |copy| {
                saying(
                    copy,
                    json!({
                        "name": "As Cara says",
                        "icon": "clip",
                        "description": "Written over by Cara",
                        "joinPolicy": "open",
                        "settingsUpdatedAt": stamp,
                    }),
                );
                saying(
                    person(copy, &cara_id),
                    json!({ "peerName": "Cara renamed", "updatedAt": crate::text::now_iso() }),
                );
            }),
        );
        bob.call("sync", json!([group])).await;
        let kept = bob.the_group(&group);
        assert_eq!(kept.name, was.name);
        assert_eq!(kept.icon, was.icon);
        assert_eq!(kept.description, was.description);
        assert_eq!(kept.join_policy, was.join_policy);
        assert_eq!(
            kept.settings_updated_at, was.settings_updated_at,
            "not even the time of the edit is taken from a plain member's copy"
        );
        assert_eq!(row(&kept, &cara_id).peer_name, "Cara renamed");
    }
    assert_eq!(network.count("cara", "GET", &snapshot), 2);
}

#[tokio::test]
async fn an_admins_copy_carries_the_name_but_not_who_may_join() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "As first named" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    let bob_id = bob.id();
    owner
        .call("setMemberAccessRole", json!([group, bob_id, "admin"]))
        .await;
    cara.wait_for("the promotion on Cara's copy", || {
        member_row(&cara, &group, &bob_id).access_role == AccessRole::Admin
    })
    .await;
    owner.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");

    // Bob's copy, as it would be after an edit of his that Cara never heard
    // pushed: the name changed, and with it a way of joining that an admin
    // has no call over.
    bob.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&bob, &group, |copy| {
            saying(
                copy,
                json!({
                    "name": "Renamed by admin",
                    "joinPolicy": "open",
                    "settingsUpdatedAt": crate::text::now_iso(),
                }),
            );
        }),
    );
    cara.call("sync", json!([group])).await;
    let kept = cara.the_group(&group);
    assert_eq!(kept.name, "Renamed by admin");
    assert_eq!(
        kept.join_policy,
        JoinPolicy::Approval,
        "who may join is not read off an admin's copy"
    );
    // What a copy said of the admin is not written on the admin's own.
    assert_eq!(bob.the_group(&group).name, "As first named");
}

#[tokio::test]
async fn the_owners_copy_carries_who_may_join_to_a_member_that_missed_the_change() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Guarded" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let settings = Shared::group_path(&group, "/settings");

    cara.channel.drop_next_under(&settings);
    owner
        .call("update", json!([group, { "joinPolicy": "open" }]))
        .await;
    cara.settle().await;
    assert_eq!(
        cara.the_group(&group).join_policy,
        JoinPolicy::Approval,
        "the telling of it was missed"
    );

    cara.call("sync", json!([group])).await;
    assert_eq!(cara.the_group(&group).join_policy, JoinPolicy::Open);
}

#[tokio::test]
async fn an_admins_copy_with_a_time_years_ahead_is_no_word_on_the_group_and_the_owners_next_edit_wins_for_good(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "As first named" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    let bob_id = bob.id();
    owner
        .call("setMemberAccessRole", json!([group, bob_id, "admin"]))
        .await;
    cara.wait_for("the promotion on Cara's copy", || {
        member_row(&cara, &group, &bob_id).access_role == AccessRole::Admin
    })
    .await;
    owner.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let settings = Shared::group_path(&group, "/settings");
    let from_far_ahead = |copy: &mut Value| {
        saying(
            copy,
            json!({ "name": "Said from 2999", "settingsUpdatedAt": YEARS_AHEAD }),
        );
        // His own row is his to change, and is seen to change.
        saying(
            person(copy, &bob_id),
            json!({ "peerName": "Bob renamed", "updatedAt": crate::text::now_iso() }),
        );
    };

    bob.channel
        .answer_next_under(&snapshot, 200, a_copy_of(&bob, &group, from_far_ahead));
    cara.call("sync", json!([group])).await;
    let kept = cara.the_group(&group);
    assert_eq!(
        kept.name, "As first named",
        "a time years ahead buys nothing"
    );
    assert_eq!(
        row(&kept, &bob_id).peer_name,
        "Bob renamed",
        "and the rest of the copy was read all the same"
    );
    assert!(
        crate::text::date_parse_ms(&kept.settings_updated_at).unwrap_or(i64::MAX)
            <= crate::text::now_ms(),
        "no time ahead of this clock is stored: {}",
        kept.settings_updated_at
    );

    // The owner renames the group for real. Cara misses the telling of it.
    cara.channel.drop_next_under(&settings);
    owner
        .call("update", json!([group, { "name": "Renamed for real" }]))
        .await;
    cara.settle().await;
    assert_eq!(cara.the_group(&group).name, "As first named");

    // Read from the owner and from the admin in one round, the owner's edit is
    // what is kept: the first time, and every time after that the same copy
    // is read again.
    for _ in 0..2 {
        bob.channel
            .answer_next_under(&snapshot, 200, a_copy_of(&bob, &group, from_far_ahead));
        cara.call("sync", json!([group])).await;
        let kept = cara.the_group(&group);
        assert_eq!(kept.name, "Renamed for real");
        assert_eq!(
            kept.settings_updated_at,
            owner.the_group(&group).settings_updated_at
        );
    }
}

#[tokio::test]
async fn settings_pushed_by_an_admin_with_a_time_years_ahead_are_kept_as_heard_and_the_owners_next_edit_wins(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "As first named" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    let bob_id = bob.id();
    owner
        .call("setMemberAccessRole", json!([group, bob_id, "admin"]))
        .await;
    cara.wait_for("the promotion on Cara's copy", || {
        member_row(&cara, &group, &bob_id).access_role == AccessRole::Admin
    })
    .await;
    owner.settle().await;
    let settings = Shared::group_path(&group, "/settings");
    let token = bob.the_group(&group).access_token;

    // An edit of the admin's that says it was made in the year 2999.
    let heard_from = crate::text::now_ms();
    let pushed = bob
        .request(
            &cara,
            post(
                settings.as_str(),
                json!({ "name": "Said from 2999", "settingsUpdatedAt": YEARS_AHEAD }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(pushed.0, 200, "{}", pushed.1);
    let kept = cara.the_group(&group);
    assert_eq!(kept.name, "Said from 2999");
    let stored = crate::text::date_parse_ms(&kept.settings_updated_at).unwrap_or(i64::MIN);
    assert!(
        (heard_from..=crate::text::now_ms()).contains(&stored),
        "the time kept is the moment the edit arrived, not {}",
        kept.settings_updated_at
    );

    // The owner renames for real after that moment. Cara misses the telling
    // of it, and reads it off the owner's copy.
    tokio::time::sleep(Duration::from_millis(5)).await;
    cara.channel.drop_next_under(&settings);
    owner
        .call("update", json!([group, { "name": "Renamed for real" }]))
        .await;
    cara.settle().await;
    assert_eq!(cara.the_group(&group).name, "Said from 2999");
    cara.call("sync", json!([group])).await;
    assert_eq!(cara.the_group(&group).name, "Renamed for real");
}

#[tokio::test]
async fn a_plain_member_writing_itself_up_as_an_admin_in_its_own_copy_stays_a_member_on_a_members_copy_and_on_the_owners(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Roles are given" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let (bob_id, cara_id) = (bob.id(), cara.id());
    let was = bob.the_group(&group);
    let snapshot = Shared::group_path(&group, "/snapshot");
    let said = |copy: &mut Value| {
        saying(
            person(copy, &cara_id),
            json!({ "accessRole": "admin", "roleUpdatedAt": YEARS_AHEAD, "updatedAt": crate::text::now_iso() }),
        );
        // Bob's own row too, as Cara's copy would have it if she could write
        // it: renamed, and an admin.
        saying(
            person(copy, &bob_id),
            json!({ "peerName": "Bob, as Cara would have him", "accessRole": "admin", "roleUpdatedAt": YEARS_AHEAD, "updatedAt": crate::text::now_iso() }),
        );
    };

    // On Bob's copy: Cara stays a member, and Bob's own row is his alone.
    cara.channel
        .answer_next_under(&snapshot, 200, a_copy_of(&cara, &group, said));
    bob.call("sync", json!([group])).await;
    let kept = bob.the_group(&group);
    assert_eq!(row(&kept, &cara_id).access_role, AccessRole::Member);
    assert_eq!(row(&kept, &cara_id).role_updated_at, None);
    assert_eq!(row(&kept, &bob_id).access_role, AccessRole::Member);
    assert_eq!(row(&kept, &bob_id).peer_name, row(&was, &bob_id).peer_name);
    assert_eq!(at(&view_of(&bob, &group).await, "accessRole"), "member");

    // The same read on the owner's instance: this instance takes a role from
    // no copy at all.
    cara.channel
        .answer_next_under(&snapshot, 200, a_copy_of(&cara, &group, said));
    owner.call("sync", json!([group])).await;
    let kept = owner.the_group(&group);
    assert_eq!(row(&kept, &cara_id).access_role, AccessRole::Member);
    assert_eq!(row(&kept, &bob_id).access_role, AccessRole::Member);
    assert_eq!(at(&view_of(&owner, &group).await, "accessRole"), "owner");
}

#[tokio::test]
async fn two_members_each_writing_the_other_up_as_an_admin_in_their_own_copy_make_no_admin() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Roles are given" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let (bob_id, cara_id) = (bob.id(), cara.id());
    let snapshot = Shared::group_path(&group, "/snapshot");

    // Cara's copy: herself an admin, and Bob one too, both with a time on the
    // role later than any real one.
    cara.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&cara, &group, |copy| {
            for peer_id in [&cara_id, &bob_id] {
                saying(
                    person(copy, peer_id),
                    json!({
                        "accessRole": "admin",
                        "roleUpdatedAt": shifted(200_000),
                        "updatedAt": crate::text::now_iso(),
                    }),
                );
            }
        }),
    );
    bob.call("sync", json!([group])).await;
    let kept = bob.the_group(&group);
    assert_eq!(row(&kept, &cara_id).access_role, AccessRole::Member);
    assert_eq!(row(&kept, &bob_id).access_role, AccessRole::Member);
    assert_eq!(row(&kept, &cara_id).role_updated_at, None);
}

#[tokio::test]
async fn a_copy_from_before_a_demotion_with_later_times_on_it_does_not_give_the_role_back() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Roles are given" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    let (bob_id, cara_id) = (bob.id(), cara.id());
    owner
        .call("setMemberAccessRole", json!([group, bob_id, "admin"]))
        .await;
    for node in [&bob, &cara] {
        node.wait_for("the promotion", || {
            member_row(node, &group, &bob_id).access_role == AccessRole::Admin
        })
        .await;
    }
    owner.settle().await;

    // Both away when the owner takes the role back: each holds what it held.
    bob.channel.go_offline();
    cara.channel.go_offline();
    owner
        .call("setMemberAccessRole", json!([group, bob_id, "member"]))
        .await;
    assert_eq!(
        member_row(&bob, &group, &bob_id).access_role,
        AccessRole::Admin
    );
    // Cara's copy from before, with times on the admin's row later than the
    // demotion. Her own row is changed too, so the copy is known to be read.
    let old_roster = |copy: &mut Value| {
        saying(
            person(copy, &bob_id),
            json!({ "accessRole": "admin", "roleUpdatedAt": shifted(200_000), "updatedAt": shifted(200_000) }),
        );
        saying(
            person(copy, &cara_id),
            json!({ "peerName": "Cara renamed", "updatedAt": crate::text::now_iso() }),
        );
    };
    let snapshot = Shared::group_path(&group, "/snapshot");
    cara.channel.come_online();
    cara.channel
        .answer_next_under(&snapshot, 200, a_copy_of(&cara, &group, old_roster));
    bob.channel.come_online();
    bob.call("sync", json!([group])).await;
    let kept = bob.the_group(&group);
    assert_eq!(row(&kept, &bob_id).access_role, AccessRole::Member);
    assert_eq!(
        row(&kept, &bob_id).role_updated_at,
        member_row(&owner, &group, &bob_id).role_updated_at,
        "the demotion is the owner's, taken as the owner's copy has it"
    );
    assert_eq!(row(&kept, &cara_id).peer_name, "Cara renamed");
    assert_eq!(at(&view_of(&bob, &group).await, "accessRole"), "member");

    // Later, with the owner away and only the old copy to be read: still a
    // member.
    owner.channel.go_offline();
    cara.channel
        .answer_next_under(&snapshot, 200, a_copy_of(&cara, &group, old_roster));
    bob.call("sync", json!([group])).await;
    assert_eq!(
        member_row(&bob, &group, &bob_id).access_role,
        AccessRole::Member
    );
}

#[tokio::test]
async fn the_owners_name_is_read_off_nobody_but_the_owner_and_a_members_own_row_is_read_off_its_holder(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Whose group" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let (owner_id, cara_id) = (owner.id(), cara.id());
    let was = bob.the_group(&group);
    let snapshot = Shared::group_path(&group, "/snapshot");

    // Cara's copy with the owner's row under another name, and her own row
    // renamed as she would push it.
    cara.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&cara, &group, |copy| {
            saying(
                person(copy, &owner_id),
                json!({ "peerName": "Not the owner", "updatedAt": crate::text::now_iso() }),
            );
            saying(
                person(copy, &cara_id),
                json!({ "peerName": "Cara renamed", "updatedAt": crate::text::now_iso() }),
            );
        }),
    );
    bob.call("sync", json!([group])).await;
    let kept = bob.the_group(&group);
    assert_eq!(kept.owner_name, was.owner_name);
    assert_eq!(
        row(&kept, &owner_id).peer_name,
        row(&was, &owner_id).peer_name
    );
    assert_eq!(row(&kept, &cara_id).peer_name, "Cara renamed");
}

#[tokio::test]
async fn a_person_this_copy_has_no_row_for_comes_in_from_an_admins_copy_as_a_member_and_from_no_other_copy(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let dan = network.node("dan");
    let group = group_on(&owner, json!({ "name": "Growing" })).await;
    for node in [&bob, &cara, &dan] {
        invite_into(&owner, node, &group, "研发").await;
    }
    each_holds(&[&bob, &cara, &dan], &group, &[&owner, &bob, &cara, &dan]).await;
    let (bob_id, cara_id) = (bob.id(), cara.id());
    let snapshot = Shared::group_path(&group, "/snapshot");

    // Bob is made an admin; Dan hears of it and Cara does not.
    cara.channel
        .drop_next_under(&Shared::group_path(&group, "/members/access-role"));
    owner
        .call("setMemberAccessRole", json!([group, bob_id, "admin"]))
        .await;
    dan.wait_for("the promotion on Dan's copy", || {
        member_row(&dan, &group, &bob_id).access_role == AccessRole::Admin
    })
    .await;
    owner.settle().await;
    assert_eq!(
        member_row(&cara, &group, &bob_id).access_role,
        AccessRole::Member,
        "Cara missed the promotion"
    );

    // A person nobody has a row for, as an admin who let them in would hold
    // them: and, in a copy written into, an admin from the start.
    let stranger = || {
        json!({
            "id": "worldbase-stranger:human",
            "peerId": "worldbase-stranger",
            "peerName": "Stranger",
            "kind": "human",
            "role": "成员",
            "accessRole": "admin",
            "roleUpdatedAt": YEARS_AHEAD,
            "baseUrl": "https://192.168.50.99:19999",
            "joinedAt": crate::text::now_iso(),
            "updatedAt": crate::text::now_iso(),
        })
    };

    // From a plain member's copy the person is not let in. Her own row is
    // changed too, so the copy is known to be read.
    cara.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&cara, &group, |copy| {
            joined(copy, stranger());
            saying(
                person(copy, &cara_id),
                json!({ "peerName": "Cara renamed", "updatedAt": crate::text::now_iso() }),
            );
        }),
    );
    dan.call("sync", json!([group])).await;
    let kept = dan.the_group(&group);
    assert!(kept.member_of("worldbase-stranger").is_none());
    assert_eq!(
        row(&kept, &cara_id).peer_name,
        "Cara renamed",
        "the copy was read all the same"
    );

    // From the admin's copy the person comes in, and as a plain member
    // whatever the copy says of their role. Cara's roster said Bob was no
    // admin when this reading began: the owner's copy, merged first in the
    // same round, is what made him one by the time his copy is judged.
    bob.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&bob, &group, |copy| joined(copy, stranger())),
    );
    cara.call("sync", json!([group])).await;
    assert_eq!(
        member_row(&cara, &group, &bob_id).access_role,
        AccessRole::Admin
    );
    let kept = cara.the_group(&group);
    let came_in = row(&kept, "worldbase-stranger");
    assert_eq!(came_in.peer_name, "Stranger");
    assert_eq!(came_in.access_role, AccessRole::Member);
    assert_eq!(came_in.role_updated_at, None);
}

/// In an open group a plain member may let somebody in. That member's push
/// carries the new row to the others, and the task the newcomer hands to an
/// Agent reaches its owner: a person this copy has no row for yet cannot be
/// the sender of either.
#[tokio::test]
async fn an_open_group_lets_a_plain_member_admit_someone_and_the_agent_they_name_gets_the_task() {
    let network = Network::new();
    let owner = network.node("owner");
    let admitter = network.node("admitter");
    let bob = network.node_with(
        "bob",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let group = group_on(
        &owner,
        json!({ "name": "Open doors", "joinPolicy": "open" }),
    )
    .await;
    invite_into(&owner, &admitter, &group, "研发").await;
    invite_into(&owner, &bob, &group, "研发").await;
    admitter
        .wait_for("Bob's row on the admitter's copy", || {
            admitter.the_group(&group).human_of(&bob.id()).is_some()
        })
        .await;
    bob.call("addAgent", json!([group, "agent_b"])).await;
    let agent = agent_of(&bob, &group, &bob.id(), "agent_b");
    admitter
        .wait_for("Bob's Agent on the admitter's copy", || {
            admitter
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.id == agent.id)
        })
        .await;

    let newcomer = network.node("newcomer");
    newcomer.see(&[&admitter]);
    let admitted = newcomer
        .call("requestJoin", json!([admitter.id(), group, "研发"]))
        .await;
    assert_eq!(text(&admitted, "status"), "accepted", "{admitted}");
    let newcomer_id = newcomer.id();
    bob.wait_for("the newcomer's row on Bob's copy", || {
        bob.group(&group)
            .is_some_and(|kept| kept.member_of(&newcomer_id).is_some())
    })
    .await;

    newcomer
        .call(
            "sendMessage",
            json!([group, "@Analyst B Price the launch plan"]),
        )
        .await;
    bob.wait_for("the task the newcomer handed to Bob's Agent", || {
        bob.the_group(&group).delegations.iter().any(|delegation| {
            delegation.from_peer_id == newcomer_id && delegation.to_agent_member_id == agent.id
        })
    })
    .await;
    let handed = bob
        .the_group(&group)
        .delegations
        .into_iter()
        .find(|delegation| {
            delegation.from_peer_id == newcomer_id && delegation.to_agent_member_id == agent.id
        })
        .expect("the task is there");
    assert_eq!(handed.status, DelegationStatus::PendingOwnerApproval);
    assert_eq!(handed.task, "Price the launch plan");
}

/// A push that missed every copy is mended by a reading of an open group's
/// plain member, because it was that member's right to let the person in.
/// The task that person handed to an Agent travels with the row: it was being
/// refused as coming from somebody this copy had no row for.
#[tokio::test]
async fn an_open_groups_plain_members_copy_brings_in_a_new_person_and_the_task_they_handed_over() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node_with(
        "bob",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Open sync", "joinPolicy": "open" })).await;
    for node in [&bob, &cara] {
        invite_into(&owner, node, &group, "研发").await;
    }
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    bob.call("addAgent", json!([group, "agent_b"])).await;
    let agent = agent_of(&bob, &group, &bob.id(), "agent_b");
    cara.wait_for("Bob's Agent on Cara's copy", || {
        cara.the_group(&group)
            .members
            .iter()
            .any(|row| row.id == agent.id)
    })
    .await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let now = crate::text::now_iso();
    cara.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&cara, &group, |copy| {
            joined(copy, a_person("worldbase-stranger", "Stranger"));
            copy["delegations"]
                .as_array_mut()
                .expect("the tasks are a list")
                .push(json!({
                    "id": "task-from-stranger",
                    "groupId": group,
                    "fromPeerId": "worldbase-stranger",
                    "fromName": "Stranger",
                    "toAgentMemberId": agent.id,
                    "toAgentName": "Analyst B",
                    "toOwnerPeerId": bob.id(),
                    "task": "Price the launch plan",
                    "status": "pending_owner_approval",
                    "createdAt": now,
                    "updatedAt": now,
                }));
        }),
    );
    bob.call("sync", json!([group])).await;
    let kept = bob.the_group(&group);
    let came_in = row(&kept, "worldbase-stranger");
    assert_eq!(came_in.peer_name, "Stranger");
    assert_eq!(came_in.access_role, AccessRole::Member);
    let task = delegated(&bob, &group, "task-from-stranger");
    assert_eq!(task.from_peer_id, "worldbase-stranger");
    assert_eq!(task.status, DelegationStatus::PendingOwnerApproval);
}

/// Joining an open group is not reported as having reached everybody when it
/// did not: the answer names the members that were not told, and the person is
/// in all the same, to be caught up by the next reading.
#[tokio::test]
async fn an_open_join_reports_the_member_it_could_not_tell() {
    let network = Network::new();
    let owner = network.node("owner");
    let admitter = network.node("admitter");
    let bob = network.node("bob");
    let group = group_on(
        &owner,
        json!({ "name": "Open doors", "joinPolicy": "open" }),
    )
    .await;
    invite_into(&owner, &admitter, &group, "研发").await;
    invite_into(&owner, &bob, &group, "研发").await;
    each_holds(&[&admitter], &group, &[&owner, &bob]).await;

    let newcomer = network.node("newcomer");
    newcomer.see(&[&admitter]);
    let row = Shared::group_path(&group, "/members");
    bob.channel.drop_next_under(&row);
    let joined = newcomer
        .call("requestJoin", json!([admitter.id(), group, "研发"]))
        .await;
    assert_eq!(text(&joined, "status"), "accepted", "{joined}");
    assert!(joined.get("group").is_some(), "{joined}");
    let errors = list(&joined, "deliveryErrors");
    assert_eq!(errors.len(), 1, "{joined}");
    assert!(
        errors[0]
            .as_str()
            .is_some_and(|said| said.contains(&bob.id())),
        "{joined}"
    );
    assert!(newcomer
        .the_group(&group)
        .human_of(&newcomer.id())
        .is_some());
    assert!(bob.the_group(&group).human_of(&newcomer.id()).is_none());
}

/// The same for an Agent: it is in the group here, and the add call says which
/// other members have not heard of it yet.
#[tokio::test]
async fn adding_an_agent_reports_the_member_it_could_not_tell() {
    let network = Network::new();
    let owner = network.node_with(
        "owner",
        Arc::new(RecordingHost::with_agents(&[("agent_o", "Owner Agent")])),
    );
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "With an Agent" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    bob.wait_for("the owner's row on Bob's copy", || {
        bob.the_group(&group).human_of(&owner.id()).is_some()
    })
    .await;

    bob.channel
        .drop_next_under(&Shared::group_path(&group, "/members"));
    let added = owner.call("addAgent", json!([group, "agent_o"])).await;
    let errors = list(&added, "deliveryErrors");
    assert_eq!(errors.len(), 1, "{added}");
    assert!(
        errors[0]
            .as_str()
            .is_some_and(|said| said.contains(&bob.id())),
        "{added}"
    );
    assert!(
        added["members"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["agentName"] == "Owner Agent")),
        "{added}"
    );
}

#[tokio::test]
async fn an_agents_row_is_read_off_its_owners_own_copy_alone_and_from_no_other_copy() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "With Agents" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let (owner_id, bob_id, cara_id) = (owner.id(), bob.id(), cara.id());
    let snapshot = Shared::group_path(&group, "/snapshot");
    let agent = |holder: &str, agent_id: &str| {
        json!({
            "id": format!("{holder}:agent:{agent_id}"),
            "peerId": holder,
            "peerName": "Whoever holds it",
            "kind": "agent",
            "role": "助手",
            "agentId": agent_id,
            "agentName": "Helper",
            "updatedAt": crate::text::now_iso(),
        })
    };

    // Cara's copy with three Agents in it that nobody has put in: hers, the
    // owner's, and Bob's.
    cara.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&cara, &group, |copy| {
            joined(copy, agent(&cara_id, "helper"));
            joined(copy, agent(&owner_id, "ghost"));
            joined(copy, agent(&bob_id, "mine"));
        }),
    );
    bob.call("sync", json!([group])).await;
    let kept = bob.the_group(&group);
    let helper = kept
        .members
        .iter()
        .find(|member| member.agent_id.as_deref() == Some("helper"));
    assert_eq!(
        helper.map(|member| member.peer_id.as_str()),
        Some(cara_id.as_str()),
        "Cara's own Agent comes in from her copy"
    );
    assert!(
        kept.members
            .iter()
            .all(|member| member.agent_id.as_deref() != Some("ghost")),
        "nobody else's Agent does"
    );
    assert!(
        kept.members
            .iter()
            .all(|member| member.agent_id.as_deref() != Some("mine")),
        "and not an Agent of this instance's own"
    );

    // Not even from the owner's copy: what this instance put in the group is
    // what it put in, and nobody's copy adds an Agent of its own to it.
    owner.channel.answer_next_under(
        &snapshot,
        200,
        a_copy_of(&owner, &group, |copy| joined(copy, agent(&bob_id, "mine"))),
    );
    bob.call("sync", json!([group])).await;
    assert!(bob
        .the_group(&group)
        .members
        .iter()
        .all(|member| member.agent_id.as_deref() != Some("mine")));
    assert_eq!(network.count("owner", "GET", &snapshot), 2);
}

// ---- G2: another file under an attachment id the group already has -------

/// A file as a message lists it over the wire.
fn file_listed(id: &str, name: &str, data: &[u8]) -> Value {
    json!({
        "id": id,
        "name": name,
        "mimeType": "text/plain",
        "size": data.len(),
        "sha256": crate::text::sha256_hex(data),
    })
}

/// The same file as it is carried with the message.
fn file_carried(id: &str, data: &[u8]) -> Value {
    json!({ "id": id, "dataBase64": crate::text::encode_base64(data) })
}

/// A message pushed to `to`'s instance by `from`, with the files it lists
/// and the files it carries.
async fn pushed(
    from: &Node,
    to: &Node,
    group: &str,
    content: &str,
    listed: Vec<Value>,
    carried: Vec<Value>,
) -> (u16, Value) {
    let token = text(&to.group_file(group), "accessToken").to_string();
    from.request(
        to,
        post(
            Shared::group_path(group, "/messages"),
            message_post(
                group,
                &from.id(),
                "whoever",
                content,
                json!({ "attachments": listed }),
                json!(carried),
            ),
            Some(&token),
        ),
    )
    .await
}

/// A message as `sender`'s own in a copy of the group, carrying `listed`.
fn in_a_copy(sender: &Node, group: &str, content: &str, listed: Vec<Value>, at: &str) -> Value {
    json!({
        "id": crate::text::random_uuid(),
        "groupId": group,
        "senderPeerId": sender.id(),
        "senderName": "whoever",
        "kind": "human",
        "content": content,
        "attachments": listed,
        "createdAt": at,
    })
}

/// Where a node keeps the cached file of a group.
fn cache_file(node: &Node, group: &str, id: &str) -> std::path::PathBuf {
    node.dir.join(format!("files/{group}/{id}"))
}

/// The files a node keeps for a group, by name.
fn cached_files(node: &Node, group: &str) -> Vec<String> {
    let mut kept: Vec<String> = std::fs::read_dir(node.dir.join(format!("files/{group}")))
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok())
                .filter(|entry| !entry.path().is_dir())
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    kept.sort();
    kept
}

/// What a node's copy of the group says, by what each message says, sorted so
/// that the order a copy keeps is not what is being looked at.
fn contents_of(node: &Node, group: &str) -> Vec<String> {
    let mut contents: Vec<String> = node
        .the_group(group)
        .messages
        .iter()
        .map(|message| message.content.clone())
        .collect();
    contents.sort();
    contents
}

/// The owner, two members, and a message of the owner's with one file in it:
/// where every test of this item starts. The file reaches the two members
/// with the message.
async fn group_with_a_file(
    name: &str,
) -> (Arc<Network>, Node, Node, Node, String, String, Vec<u8>) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": name })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&owner, &bob, &cara], &group, &[&owner, &bob, &cara]).await;
    let notes = b"the notes, as first sent".to_vec();
    owner
        .call(
            "sendMessage",
            json!([
                group,
                "the file",
                [json!({
                    "name": "notes.txt",
                    "mimeType": "text/plain",
                    "dataBase64": crate::text::encode_base64(&notes),
                })]
            ]),
        )
        .await;
    let file_id = message(&owner.the_group(&group), "the file").attachments[0]
        .id
        .clone();
    (network, owner, bob, cara, group, file_id, notes)
}

/// Delivers an invitation to `guest` the way the owner's instance does, and
/// leaves it waiting. The id of the entry in the guest's inbox.
pub(crate) async fn deliver_invitation(owner: &Node, guest: &Node, group_id: &str) -> String {
    let group = owner.the_group(group_id);
    let delivered = owner
        .request(
            guest,
            post(
                "/api/online-groups/invitations",
                json!({
                    "invitationId": format!("invite-{}-{}", guest.name, crate::text::random_uuid()),
                    "groupId": group_id,
                    "groupName": group.name,
                    "groupIcon": group.icon,
                    "groupDescription": group.description,
                    "inviterPeerId": owner.id(),
                    "inviterName": group.owner_name,
                    "inviterRole": row(&group, &owner.id()).role,
                    "inviterAvatar": row(&group, &owner.id()).avatar,
                    "inviterBackground": row(&group, &owner.id()).background,
                    "inviterTags": row(&group, &owner.id()).tags,
                    "role": "研发",
                    "inviteToken": group.invite_token,
                    "baseUrl": owner.url(),
                    "createdAt": crate::text::now_iso(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(delivered.0, 200, "{}", delivered.1);
    guest
        .inbox()
        .into_iter()
        .find(|item| item.r#type == InboxType::Invitation && item.status == InboxStatus::Pending)
        .map(|item| item.id)
        .unwrap_or_else(|| panic!("{} did not receive the invitation", guest.name))
}

#[tokio::test]
async fn a_message_that_puts_another_file_under_an_attachment_id_the_group_already_has_is_refused_whole(
) {
    let (network, _owner, bob, cara, group, file_id, notes) =
        group_with_a_file("Shared files").await;
    bob.settle().await;
    let fetch = Shared::group_path(&group, &format!("/files/{file_id}"));
    let original = json!({ "dataBase64": crate::text::encode_base64(&notes) });
    let kept_file = format!("files/{group}/{file_id}");
    assert_eq!(read_file_of(&bob, &kept_file), original);

    // Cara makes a message of her own that lists the owner's id, with another
    // file behind it.
    let other = b"put in the place of the notes".to_vec();
    let refused = pushed(
        &cara,
        &bob,
        &group,
        "under another message's id",
        vec![file_listed(&file_id, "notes.txt", &other)],
        vec![file_carried(&file_id, &other)],
    )
    .await;
    assert_eq!(
        refused,
        (400, json!({ "error": to_peer::ATTACHMENT_ID_REUSED }))
    );
    assert_eq!(
        to_peer::status_for_error(to_peer::ATTACHMENT_ID_REUSED),
        400
    );
    assert!(to_peer::is_refusal(to_peer::ATTACHMENT_ID_REUSED));
    assert_eq!(contents_of(&bob, &group), ["the file"]);
    assert_eq!(
        read_file_of(&bob, &kept_file),
        original,
        "the first message's file is not written over"
    );

    // Refused before any file is written: a sound file sent along with it is
    // not kept either.
    let sound = b"sound".to_vec();
    let both = pushed(
        &cara,
        &bob,
        &group,
        "with a sound file too",
        vec![
            file_listed("sound-file", "sound.bin", &sound),
            file_listed(&file_id, "notes.txt", &other),
        ],
        vec![
            file_carried("sound-file", &sound),
            file_carried(&file_id, &other),
        ],
    )
    .await;
    assert_eq!(both.0, 400, "{}", both.1);
    assert_eq!(cached_files(&bob, &group), vec![file_id.clone()]);

    // Twice in one message is the same thing: what would be kept under the id
    // is not what the message lists first.
    let twice = pushed(
        &cara,
        &bob,
        &group,
        "twice in one message",
        vec![
            file_listed("twice", "first.bin", b"the first file"),
            file_listed("twice", "second.bin", b"the second file"),
        ],
        vec![file_carried("twice", b"the second file")],
    )
    .await;
    assert_eq!(
        twice,
        (400, json!({ "error": to_peer::ATTACHMENT_ID_REUSED }))
    );
    assert_eq!(cached_files(&bob, &group), vec![file_id.clone()]);
    assert_eq!(contents_of(&bob, &group), ["the file"]);

    // And what Bob has is what he is given, without asking anybody for it.
    let read = bob.call("readAttachment", json!([group, &file_id])).await;
    assert_eq!(at(&read, "dataBase64"), &crate::text::encode_base64(&notes));
    assert_eq!(network.count("owner", "GET", &fetch), 0);
}

#[tokio::test]
async fn the_same_file_under_an_attachment_id_the_group_already_has_is_a_resend_and_is_taken() {
    let (network, _owner, bob, cara, group, file_id, notes) = group_with_a_file("Resends").await;
    bob.settle().await;
    let fetch = Shared::group_path(&group, &format!("/files/{file_id}"));
    let listed = file_listed(&file_id, "notes.txt", &notes);

    // Cara's message of her own, listing the owner's file as it is.
    let resent = pushed(
        &cara,
        &bob,
        &group,
        "the same file again",
        vec![listed.clone()],
        vec![file_carried(&file_id, &notes)],
    )
    .await;
    assert_eq!(resent.0, 200, "{}", resent.1);
    assert_eq!(
        said_on(&bob, &group, "the same file again").attachments[0].id,
        file_id
    );

    // Listed again with nothing carried: a resend needs no bytes to be sound.
    let listed_only = pushed(
        &cara,
        &bob,
        &group,
        "listed again, carrying nothing",
        vec![listed],
        vec![],
    )
    .await;
    assert_eq!(listed_only.0, 200, "{}", listed_only.1);
    assert_eq!(
        contents_of(&bob, &group),
        [
            "listed again, carrying nothing",
            "the file",
            "the same file again"
        ]
    );

    // Both are read as the first message's file, and it is the file.
    let read = bob.call("readAttachment", json!([group, &file_id])).await;
    assert_eq!(at(&read, "dataBase64"), &crate::text::encode_base64(&notes));
    assert_eq!(network.count("owner", "GET", &fetch), 0);
}

#[tokio::test]
async fn a_copy_is_read_without_the_messages_that_put_another_file_under_an_attachment_id_and_with_the_rest(
) {
    let (network, _owner, bob, cara, group, file_id, notes) =
        group_with_a_file("Read from copies").await;
    let snapshot = Shared::group_path(&group, "/snapshot");

    // What Cara's copy would say had she written it herself: a message with a
    // file of its own; one that puts another file under the owner's id and
    // says it is older than the owner's message; one that lists the owner's
    // file as it is; and two that list one new id with two files. The same
    // messages both times, as a copy is the same from one reading to the next.
    let written = json!([
        in_a_copy(
            &cara,
            &group,
            "the sound file",
            vec![file_listed("sound", "sound.bin", b"sound")],
            &crate::text::now_iso(),
        ),
        in_a_copy(
            &cara,
            &group,
            "under the owner's id, and saying it is older",
            vec![file_listed(&file_id, "notes.txt", b"another file")],
            "2020-01-01T00:00:00.000Z",
        ),
        in_a_copy(
            &cara,
            &group,
            "the owner's file as it is",
            vec![file_listed(&file_id, "notes.txt", &notes)],
            &crate::text::now_iso(),
        ),
        in_a_copy(
            &cara,
            &group,
            "said first",
            vec![file_listed(
                "one-new-id",
                "first.bin",
                b"the first of two files"
            )],
            &shifted(-1000),
        ),
        in_a_copy(
            &cara,
            &group,
            "said second",
            vec![file_listed(
                "one-new-id",
                "second.bin",
                b"the second of two files"
            )],
            &crate::text::now_iso(),
        ),
    ]);
    for reading in 1..=2 {
        cara.channel.answer_next_under(
            &snapshot,
            200,
            a_copy_of(&cara, &group, |copy| copy["messages"] = written.clone()),
        );
        bob.call("sync", json!([group])).await;
        assert_eq!(
            contents_of(&bob, &group),
            [
                "said first",
                "the file",
                "the owner's file as it is",
                "the sound file",
            ],
            "reading {reading}"
        );
    }
    assert_eq!(network.count("cara", "GET", &snapshot), 2);
}

#[tokio::test]
async fn a_whole_record_handed_over_on_being_let_in_comes_without_the_messages_that_put_another_file_under_an_attachment_id(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(
        &owner,
        json!({ "name": "Handed over", "joinPolicy": "open" }),
    )
    .await;
    let notes = b"the notes, as first sent".to_vec();
    owner
        .call(
            "sendMessage",
            json!([
                group,
                "the file",
                [json!({
                    "name": "notes.txt",
                    "mimeType": "text/plain",
                    "dataBase64": crate::text::encode_base64(&notes),
                })]
            ]),
        )
        .await;
    let file_id = message(&owner.the_group(&group), "the file").attachments[0]
        .id
        .clone();
    let token = text(&owner.group_file(&group), "accessToken").to_string();

    // The record as whoever lets somebody in hands it over: with the person's
    // own row in it, and with four messages this instance does not have.
    let handed_over = |to: &Node| {
        let mut record = owner.group_file(&group);
        let mut mine = record["members"]
            .as_array()
            .expect("the roster is a list")
            .iter()
            .find(|member| member["peerId"] == owner.id().as_str())
            .cloned()
            .expect("the owner has a row");
        mine["id"] = json!(format!("{}:human", to.id()));
        mine["peerId"] = json!(to.id());
        mine["accessRole"] = json!("member");
        record["members"]
            .as_array_mut()
            .expect("the roster is a list")
            .push(mine);
        for (content, listed, at) in [
            (
                "the sound file",
                vec![file_listed("sound", "sound.bin", b"sound")],
                crate::text::now_iso(),
            ),
            (
                "under the owner's id, a moment after it",
                vec![file_listed(&file_id, "notes.txt", b"another file")],
                shifted(1000),
            ),
            (
                "said first",
                vec![file_listed(
                    "one-new-id",
                    "first.bin",
                    b"the first of two files",
                )],
                shifted(-1000),
            ),
            (
                "said second",
                vec![file_listed(
                    "one-new-id",
                    "second.bin",
                    b"the second of two files",
                )],
                crate::text::now_iso(),
            ),
        ] {
            record["messages"]
                .as_array_mut()
                .expect("messages are a list")
                .push(in_a_copy(&owner, &group, content, listed, &at));
        }
        record
    };
    let taken = ["said first", "the file", "the sound file"];

    // Open: the instance asked answers with the group itself.
    bob.see(&[&owner]);
    owner.channel.answer_next_under(
        "/api/online-groups/join-requests",
        200,
        json!({ "approved": true, "group": handed_over(&bob), "accessToken": token }),
    );
    let walked_in = bob
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    assert_eq!(at(&walked_in, "group.id"), &group.as_str(), "{walked_in}");
    assert_eq!(contents_of(&bob, &group), taken);

    // Invitation: the record the inviter hands over is read the same way.
    let invitation = deliver_invitation(&owner, &cara, &group).await;
    owner.channel.answer_next_under(
        &Shared::group_path(&group, "/accept-invite"),
        200,
        json!({ "group": handed_over(&cara), "accessToken": token }),
    );
    let accepted = cara
        .call("acceptInvitation", json!([invitation, "研发"]))
        .await;
    assert_eq!(at(&accepted, "id"), &group.as_str(), "{accepted}");
    assert_eq!(contents_of(&cara, &group), taken);
    assert!(!cache_file(&cara, &group, "one-new-id").exists());
}

#[tokio::test]
async fn a_cached_file_that_is_not_the_file_the_message_lists_is_asked_for_again() {
    let (network, _owner, bob, _cara, group, file_id, notes) =
        group_with_a_file("Swapped cache").await;
    bob.settle().await;
    let fetch = Shared::group_path(&group, &format!("/files/{file_id}"));
    let original = json!({ "dataBase64": crate::text::encode_base64(&notes) });

    // The file on disk is changed by hand.
    write_json(
        &cache_file(&bob, &group, &file_id),
        &json!({ "dataBase64": crate::text::encode_base64(b"swapped by hand") }),
    );

    // Not given out: the file is asked for, and what is given is the file.
    let read = bob.call("readAttachment", json!([group, &file_id])).await;
    assert_eq!(at(&read, "dataBase64"), &crate::text::encode_base64(&notes));
    assert_eq!(network.count("owner", "GET", &fetch), 1);
    assert_eq!(
        read_file_of(&bob, &format!("files/{group}/{file_id}")),
        original,
        "and kept in its place"
    );
    // Once is enough: the copy kept is the file.
    bob.call("readAttachment", json!([group, &file_id])).await;
    assert_eq!(network.count("owner", "GET", &fetch), 1);
}

#[tokio::test]
async fn a_file_asked_for_that_is_not_what_the_message_lists_is_not_kept_or_given_out() {
    let (_network, owner, bob, cara, group, file_id, _notes) =
        group_with_a_file("A wrong source").await;
    bob.settle().await;
    cara.settle().await;
    let fetch = Shared::group_path(&group, &format!("/files/{file_id}"));
    let swapped = json!({ "dataBase64": crate::text::encode_base64(b"swapped by hand") });
    write_json(&cache_file(&bob, &group, &file_id), &swapped);

    // The one asked has another file under the id as well.
    let wrong = b"not the notes, from the source";
    owner.channel.answer_next_under(
        &fetch,
        200,
        json!({
            "name": "notes.txt",
            "mimeType": "text/plain",
            "dataBase64": crate::text::encode_base64(wrong),
        }),
    );
    let failed = bob
        .ask("readAttachment", json!([group, &file_id]))
        .await
        .expect_err("a file that is not the message's is not handed over");
    assert_eq!(
        (failed.code.as_str(), failed.message.as_str()),
        (code::UNAVAILABLE, msg::ATTACHMENT_WRONG_CONTENT)
    );
    assert_eq!(
        read_file_of(&bob, &format!("files/{group}/{file_id}")),
        swapped,
        "nothing of what came back is kept"
    );

    // The source's own copy changed by hand: it hands out nothing, rather
    // than the wrong file under the message's name. The one asking is told
    // there is nothing kept there, in the words it always was.
    write_json(
        &cache_file(&owner, &group, &file_id),
        &json!({ "dataBase64": crate::text::encode_base64(b"swapped on the source") }),
    );
    std::fs::remove_file(cache_file(&cara, &group, &file_id))
        .expect("the copy that came with the message is removed");
    let not_handed_out = cara
        .ask("readAttachment", json!([group, &file_id]))
        .await
        .expect_err("a source with another file under the id gives nothing");
    assert_eq!(not_handed_out.code, code::UNAVAILABLE);
    assert_eq!(
        not_handed_out.message,
        format!("HTTP 400: {}", to_peer::ATTACHMENT_NOT_CACHED)
    );
    assert!(!cache_file(&cara, &group, &file_id).exists());
    assert_eq!(
        read_file_of(&owner, &format!("files/{group}/{file_id}")),
        json!({ "dataBase64": crate::text::encode_base64(b"swapped on the source") }),
        "the source's file is not written over either"
    );
}

// ---- G4: the limits hold wherever a record comes from ----------------------

/// A message pushed to `to`'s instance by `from`, with `said` written over
/// what the message says of itself.
async fn pushed_as(
    from: &Node,
    to: &Node,
    group: &str,
    content: &str,
    said: Value,
) -> (u16, Value) {
    let token = text(&to.group_file(group), "accessToken").to_string();
    from.request(
        to,
        post(
            Shared::group_path(group, "/messages"),
            message_post(group, &from.id(), "whoever", content, said, json!([])),
            Some(&token),
        ),
    )
    .await
}

/// A roster row pushed to `to`'s instance by `from`.
async fn pushed_row(from: &Node, to: &Node, group: &str, row: Value) -> (u16, Value) {
    let token = text(&to.group_file(group), "accessToken").to_string();
    from.request(
        to,
        post(Shared::group_path(group, "/members"), row, Some(&token)),
    )
    .await
}

/// A person's row as a copy of the group may list them.
fn a_person(peer_id: &str, name: &str) -> Value {
    json!({
        "id": format!("{peer_id}:human"),
        "peerId": peer_id,
        "peerName": name,
        "kind": "human",
        "role": "成员",
        "avatar": "Ex",
        "background": "aurora",
        "tags": [],
        "accessRole": "member",
        "baseUrl": "",
        "joinedAt": "2026-11-01T00:00:00.000Z",
        "updatedAt": "2026-11-01T00:00:00.000Z",
    })
}

/// A file as a message lists it, saying it is `size` bytes.
fn a_listing(id: &str, size: usize) -> Value {
    json!({
        "id": id,
        "name": format!("{id}.bin"),
        "mimeType": "application/octet-stream",
        "size": size,
        "sha256": crate::text::sha256_hex(id.as_bytes()),
    })
}

/// How many times the host has been told a group was read again.
fn times_synced(node: &Node) -> usize {
    node.host.changed("group-synced").len()
}

/// What a message of a group is kept as: its id and the time on it.
fn kept_times(node: &Node, group: &str) -> Vec<(String, String)> {
    node.the_group(group)
        .messages
        .iter()
        .map(|message| (message.id.clone(), message.created_at.clone()))
        .collect()
}

#[tokio::test]
async fn a_copy_with_three_thousand_messages_leaves_the_newest_two_thousand_here_as_they_came() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "A long history" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob]).await;
    bob.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");

    // Three thousand messages over the hour before, each a millisecond after
    // the last.
    let first = crate::text::now_ms() - 3_600_000;
    let copy = a_copy_of(&owner, &group, |copy| {
        let messages = copy["messages"]
            .as_array_mut()
            .expect("messages are a list");
        for said in 0..3000 {
            messages.push(in_a_copy(
                &owner,
                &group,
                &format!("said {said}"),
                vec![],
                &at_ms(first + said),
            ));
        }
    });
    let told = times_synced(&bob);
    owner
        .channel
        .answer_next_under(&snapshot, 200, copy.clone());
    bob.call("sync", json!([group])).await;
    bob.settle().await;

    let kept = bob.the_group(&group);
    assert_eq!(kept.messages.len(), MAX_MESSAGES_PER_GROUP);
    let said: Vec<String> = kept
        .messages
        .iter()
        .map(|message| message.content.clone())
        .collect();
    assert_eq!(said[0], "said 1000");
    assert_eq!(said.last().unwrap(), "said 2999");
    // Under the ids and at the times they came with.
    for message in &kept.messages {
        let sent = list(&copy, "group.messages")
            .iter()
            .find(|sent| sent["content"] == message.content)
            .expect("said in the copy");
        assert_eq!(message.id.as_str(), text(sent, "id"));
        assert_eq!(message.created_at.as_str(), text(sent, "createdAt"));
    }
    let written = bob.group_file(&group);
    assert_eq!(list(&written, "messages").len(), MAX_MESSAGES_PER_GROUP);
    assert_eq!(text(&written, "messages.0.content"), "said 1000");
    assert_eq!(times_synced(&bob), told + 1);

    // Read again from the same copy: all that is in it is already here, and
    // nothing is written or announced a second time.
    let was = bob.group_file(&group);
    owner.channel.answer_next_under(&snapshot, 200, copy);
    bob.call("sync", json!([group])).await;
    bob.settle().await;
    assert_eq!(times_synced(&bob), told + 1);
    assert_eq!(bob.group_file(&group), was);
}

#[tokio::test]
async fn a_message_stamped_years_ahead_is_kept_as_said_now_however_it_arrives_and_stays_where_it_was_put(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Clocks apart" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob, &cara]).await;

    // Pushed straight here: at this moment, and what is said after it comes
    // after it.
    let before = crate::text::now_ms();
    let pushed = pushed_as(
        &cara,
        &bob,
        &group,
        "from the year 2999",
        json!({ "createdAt": YEARS_AHEAD }),
    )
    .await;
    assert_eq!(pushed.0, 200, "{}", pushed.1);
    let landed = said_on(&bob, &group, "from the year 2999");
    let moment = crate::text::date_parse_ms(&landed.created_at).expect("a time");
    assert!(before <= moment && moment <= crate::text::now_ms());
    bob.call("sendMessage", json!([group, "said here before"]))
        .await;
    let local = said_on(&bob, &group, "said here before");
    assert!(local.created_at >= landed.created_at);

    // Read from a copy: the same, and a message with no time on it at all.
    // What was said here stays as it was.
    bob.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let copy = a_copy_of(&owner, &group, |copy| {
        let messages = copy["messages"]
            .as_array_mut()
            .expect("messages are a list");
        for n in 0..50 {
            messages.push(in_a_copy(
                &owner,
                &group,
                &format!("from the future {n}"),
                vec![],
                YEARS_AHEAD,
            ));
        }
        messages.push(in_a_copy(
            &owner,
            &group,
            "with no time on it",
            vec![],
            "not a time at all",
        ));
    });
    let before = crate::text::now_ms();
    owner
        .channel
        .answer_next_under(&snapshot, 200, copy.clone());
    bob.call("sync", json!([group])).await;
    let after = crate::text::now_ms();
    let kept = bob.the_group(&group);
    assert_eq!(kept.messages.len(), 53);
    for content in ["from the future 7", "with no time on it"] {
        let moment =
            crate::text::date_parse_ms(&message(&kept, content).created_at).expect("a time");
        assert!(before <= moment && moment <= after, "{content}");
    }
    assert_eq!(
        message(&kept, "said here before").created_at,
        local.created_at
    );
    assert_eq!(message(&kept, "from the year 2999"), &landed);

    // Read a second time: none of it moves.
    let was = kept_times(&bob, &group);
    owner.channel.answer_next_under(&snapshot, 200, copy);
    bob.call("sync", json!([group])).await;
    assert_eq!(kept_times(&bob, &group), was);
    // What is said after them comes after them.
    bob.call("sendMessage", json!([group, "said since"])).await;
    assert_eq!(
        bob.the_group(&group).messages.last().unwrap().content,
        "said since"
    );

    // Handed over whole on being let in.
    let dan = network.node("dan");
    dan.see(&[&owner]);
    let mut record = owner.group_file(&group);
    record["messages"]
        .as_array_mut()
        .expect("messages are a list")
        .push(in_a_copy(
            &owner,
            &group,
            "handed over from 2999",
            vec![],
            YEARS_AHEAD,
        ));
    let token = text(&record, "accessToken").to_string();
    owner.channel.answer_next_under(
        "/api/online-groups/join-requests",
        200,
        json!({ "approved": true, "group": record, "accessToken": token }),
    );
    let before = crate::text::now_ms();
    let walked_in = dan
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    let after = crate::text::now_ms();
    assert_eq!(at(&walked_in, "group.id"), &group.as_str(), "{walked_in}");
    let moment =
        crate::text::date_parse_ms(&said_on(&dan, &group, "handed over from 2999").created_at)
            .expect("a time");
    assert!(before <= moment && moment <= after);
}

#[tokio::test]
async fn a_message_from_a_clock_two_minutes_fast_keeps_the_time_on_it() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "A little fast" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob, &cara]).await;

    let fast = shifted(2 * 60_000);
    let pushed = pushed_as(
        &cara,
        &bob,
        &group,
        "said on a fast clock",
        json!({ "createdAt": fast }),
    )
    .await;
    assert_eq!(pushed.0, 200, "{}", pushed.1);
    assert_eq!(
        said_on(&bob, &group, "said on a fast clock").created_at,
        fast
    );

    bob.settle().await;
    let copy = a_copy_of(&owner, &group, |copy| {
        copy["messages"]
            .as_array_mut()
            .expect("messages are a list")
            .push(in_a_copy(
                &owner,
                &group,
                "read on a fast clock",
                vec![],
                &fast,
            ));
    });
    owner
        .channel
        .answer_next_under(&Shared::group_path(&group, "/snapshot"), 200, copy);
    bob.call("sync", json!([group])).await;
    assert_eq!(
        said_on(&bob, &group, "read on a fast clock").created_at,
        fast
    );
}

#[tokio::test]
async fn a_group_filled_with_messages_stamped_years_ahead_takes_what_is_said_after_them() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Full of the future" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob]).await;
    bob.settle().await;

    let full = a_copy_of(&owner, &group, |copy| {
        let messages = copy["messages"]
            .as_array_mut()
            .expect("messages are a list");
        for n in 0..MAX_MESSAGES_PER_GROUP {
            messages.push(in_a_copy(
                &owner,
                &group,
                &format!("from the future {n}"),
                vec![],
                YEARS_AHEAD,
            ));
        }
    });
    owner
        .channel
        .answer_next_under(&Shared::group_path(&group, "/snapshot"), 200, full);
    bob.call("sync", json!([group])).await;
    assert_eq!(bob.the_group(&group).messages.len(), MAX_MESSAGES_PER_GROUP);

    // Left at 2999, every one of them would be newer than this, and this
    // would be the oldest of the group: the one to go.
    let said = bob.call("sendMessage", json!([group, "said since"])).await;
    let messages = list(&said, "group.messages");
    assert_eq!(messages.len(), MAX_MESSAGES_PER_GROUP);
    assert_eq!(messages.last().unwrap()["content"], "said since");
    assert!(text(messages.last().unwrap(), "createdAt") != YEARS_AHEAD);
}

#[tokio::test]
async fn a_roster_longer_than_a_group_keeps_is_cut_to_it_the_owners_row_stays_and_a_full_group_takes_nobody_more(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "A crowd" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob]).await;
    bob.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let (owner_id, bob_id) = (owner.id(), bob.id());

    // The owner's copy, with six hundred people more in it.
    let crowd = a_copy_of(&owner, &group, |copy| {
        let rows = copy["members"]
            .as_array_mut()
            .expect("the roster is a list");
        for n in 0..600 {
            rows.push(a_person(
                &format!("worldbase-extra-{n}"),
                &format!("Extra {n}"),
            ));
        }
    });
    let told = times_synced(&bob);
    owner
        .channel
        .answer_next_under(&snapshot, 200, crowd.clone());
    bob.call("sync", json!([group])).await;
    bob.settle().await;
    let kept = bob.the_group(&group);
    assert_eq!(kept.members.len(), MAX_MEMBERS_PER_GROUP);
    assert!(kept.human_of(&owner_id).is_some());
    assert!(kept.human_of(&bob_id).is_some());
    let extras = |kept: &crate::types::GroupRecord| {
        kept.members
            .iter()
            .filter(|row| row.peer_id.starts_with("worldbase-extra-"))
            .count()
    };
    assert_eq!(extras(&kept), MAX_MEMBERS_PER_GROUP - 2);
    assert_eq!(times_synced(&bob), told + 1);

    // Read again: the ninety that are over are not taken, and do not read as
    // a change every time.
    let was = bob.group_file(&group);
    owner.channel.answer_next_under(&snapshot, 200, crowd);
    bob.call("sync", json!([group])).await;
    bob.settle().await;
    assert_eq!(times_synced(&bob), told + 1);
    assert_eq!(bob.group_file(&group), was);

    // On the owner's own instance: a group that has as many rows as it keeps
    // takes no more, and whoever adds one is told so.
    for n in 0..(MAX_MEMBERS_PER_GROUP - 2) {
        let added = pushed_row(
            &owner,
            &owner,
            &group,
            a_person(&format!("worldbase-extra-{n}"), &format!("Extra {n}")),
        )
        .await;
        assert_eq!(added.0, 200, "{}", added.1);
    }
    assert_eq!(owner.the_group(&group).members.len(), MAX_MEMBERS_PER_GROUP);
    let one_more = pushed_row(
        &owner,
        &owner,
        &group,
        a_person("worldbase-one-too-many", "One too many"),
    )
    .await;
    assert_eq!(
        one_more,
        (400, json!({ "error": msg::GROUP_FULL })),
        "and that is a refusal, not a failure"
    );
    assert!(to_peer::is_refusal(msg::GROUP_FULL));
    assert_eq!(owner.the_group(&group).members.len(), MAX_MEMBERS_PER_GROUP);

    // So a request to join it is not approved, and stays to be answered.
    cara.see(&[&owner]);
    let asked = cara
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();
    assert_eq!(
        owner
            .refused(
                "decideJoinRequest",
                json!([asked_id, true]),
                msg::GROUP_FULL
            )
            .await,
        code::INVALID_ARGUMENT
    );
    assert!(to_peer::is_refusal(msg::GROUP_FULL));
    assert_eq!(held(&owner, &asked_id).status, InboxStatus::Pending);
    assert_eq!(owner.the_group(&group).members.len(), MAX_MEMBERS_PER_GROUP);

    // Handed over whole with the owner's row last: the owner's row is kept,
    // in place of the row that would have been.
    let dan = network.node("dan");
    dan.see(&[&owner]);
    let mut record = owner.group_file(&group);
    let rows = record["members"]
        .as_array_mut()
        .expect("the roster is a list");
    let owner_row = rows
        .iter()
        .position(|row| row["peerId"] == owner_id.as_str())
        .expect("the owner has a row");
    let owner_row = rows.remove(owner_row);
    let mut mine = owner_row.clone();
    mine["id"] = json!(format!("{}:human", dan.id()));
    mine["peerId"] = json!(dan.id());
    mine["accessRole"] = json!("member");
    rows.push(mine);
    rows.push(owner_row);
    let token = text(&record, "accessToken").to_string();
    owner.channel.answer_next_under(
        "/api/online-groups/join-requests",
        200,
        json!({ "approved": true, "group": record, "accessToken": token }),
    );
    let walked_in = dan
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    assert_eq!(at(&walked_in, "group.id"), &group.as_str(), "{walked_in}");
    let kept = dan.the_group(&group);
    assert_eq!(kept.members.len(), MAX_MEMBERS_PER_GROUP);
    assert_eq!(kept.members.last().unwrap().peer_id, owner_id);
    assert_eq!(extras(&kept), MAX_MEMBERS_PER_GROUP - 2);
}

#[tokio::test]
async fn a_message_over_what_a_message_may_be_is_refused_as_it_arrives_and_nothing_of_it_is_kept() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Within the limits" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob, &cara]).await;

    // The length itself goes through.
    let limit = "字".repeat(MAX_MESSAGE_CHARS);
    let at_the_limit = pushed_as(&cara, &bob, &group, &limit, json!({})).await;
    assert_eq!(at_the_limit.0, 200, "{}", at_the_limit.1);
    // Not a character more: refused, and not cut.
    let too_long = pushed_as(&cara, &bob, &group, &format!("{limit}字"), json!({})).await;
    assert_eq!(
        too_long,
        (400, json!({ "error": to_peer::MESSAGE_TOO_LONG }))
    );
    // An id longer than a record keeps one.
    let long_id = pushed_as(
        &cara,
        &bob,
        &group,
        "under a long id",
        json!({ "id": "m".repeat(500) }),
    )
    .await;
    assert_eq!(
        long_id,
        (400, json!({ "error": to_peer::MESSAGE_ID_TOO_LONG }))
    );
    // One file more than go.
    let seven: Vec<Value> = (0..=MAX_ATTACHMENTS_PER_MESSAGE)
        .map(|n| file_listed(&format!("seven-{n}"), &format!("seven-{n}.bin"), b"small"))
        .collect();
    let too_many = pushed(&cara, &bob, &group, "one file too many", seven, vec![]).await;
    assert_eq!(
        too_many,
        (400, json!({ "error": to_peer::TOO_MANY_ATTACHMENTS }))
    );
    // A file larger than a file may be, as the message says of it: said
    // before any file is read, since one is not always sent along.
    let oversized = pushed(
        &cara,
        &bob,
        &group,
        "an oversized file",
        vec![a_listing("too-big", MAX_FILE_BYTES + 1)],
        vec![],
    )
    .await;
    assert_eq!(
        oversized,
        (400, json!({ "error": to_peer::FILE_TOO_LARGE }))
    );
    // More together than a message may carry.
    let half_and_over = MAX_TOTAL_UPLOAD_BYTES / 2 + 1;
    let over_budget = pushed(
        &cara,
        &bob,
        &group,
        "over the budget",
        vec![
            a_listing("one", half_and_over),
            a_listing("two", half_and_over),
        ],
        vec![],
    )
    .await;
    assert_eq!(
        over_budget,
        (400, json!({ "error": to_peer::FILES_OVER_BUDGET }))
    );

    // Each is said in words that are this crate's own, as a refusal.
    for said in [
        to_peer::MESSAGE_TOO_LONG,
        to_peer::MESSAGE_ID_TOO_LONG,
        to_peer::TOO_MANY_ATTACHMENTS,
        to_peer::FILE_TOO_LARGE,
        to_peer::FILES_OVER_BUDGET,
    ] {
        assert!(to_peer::is_refusal(said), "{said}");
        assert_eq!(to_peer::status_for_error(said), 400, "{said}");
    }
    // Nothing of any of them stayed.
    let kept = bob.the_group(&group);
    assert_eq!(kept.messages.len(), 1);
    assert_eq!(kept.messages[0].content, limit);
    assert!(!bob.dir.join(format!("files/{group}")).exists());
}

#[tokio::test]
async fn a_copy_with_messages_over_what_a_message_may_be_is_read_with_them_cut_to_it() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Cut to size" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    each_holds(&[&bob], &group, &[&owner, &bob]).await;
    bob.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");

    let seven: Vec<Value> = (0..=MAX_ATTACHMENTS_PER_MESSAGE)
        .map(|n| a_listing(&format!("seven-{n}"), 10))
        .collect();
    let half_and_over = MAX_TOTAL_UPLOAD_BYTES / 2 + 1;
    let said = crate::text::now_iso();
    let over = a_copy_of(&owner, &group, |copy| {
        let messages = copy["messages"]
            .as_array_mut()
            .expect("messages are a list");
        messages.push(in_a_copy(
            &owner,
            &group,
            &"x".repeat(MAX_MESSAGE_CHARS + 500),
            vec![],
            &said,
        ));
        messages.push(in_a_copy(
            &owner,
            &group,
            "one file too many",
            seven.clone(),
            &said,
        ));
        messages.push(in_a_copy(
            &owner,
            &group,
            "an oversized file",
            vec![a_listing("too-big", MAX_FILE_BYTES + 1)],
            &said,
        ));
        messages.push(in_a_copy(
            &owner,
            &group,
            "over the budget",
            vec![
                a_listing("one", half_and_over),
                a_listing("two", half_and_over),
            ],
            &said,
        ));
    });
    let told = times_synced(&bob);
    owner
        .channel
        .answer_next_under(&snapshot, 200, over.clone());
    bob.call("sync", json!([group])).await;
    bob.settle().await;

    let kept = bob.the_group(&group);
    assert_eq!(kept.messages.len(), 4);
    assert_eq!(
        message(&kept, &"x".repeat(MAX_MESSAGE_CHARS))
            .content
            .chars()
            .count(),
        MAX_MESSAGE_CHARS
    );
    let files = |content: &str| -> Vec<String> {
        message(&kept, content)
            .attachments
            .iter()
            .map(|file| file.id.clone())
            .collect()
    };
    assert_eq!(
        files("one file too many"),
        (0..MAX_ATTACHMENTS_PER_MESSAGE)
            .map(|n| format!("seven-{n}"))
            .collect::<Vec<_>>()
    );
    assert!(files("an oversized file").is_empty());
    assert_eq!(files("over the budget"), ["one"]);
    assert_eq!(times_synced(&bob), told + 1);

    // What is on the disk is what was read.
    let written = bob.group_file(&group);
    let said_on_disk = |content: &str| -> &Value {
        list(&written, "messages")
            .iter()
            .find(|message| message["content"] == content)
            .unwrap_or_else(|| panic!("nobody said {content:?} on the disk"))
    };
    assert_eq!(
        text(said_on_disk("one file too many"), "content"),
        "one file too many"
    );
    assert_eq!(
        list(said_on_disk("one file too many"), "attachments").len(),
        MAX_ATTACHMENTS_PER_MESSAGE
    );
    assert_eq!(
        list(said_on_disk("an oversized file"), "attachments").len(),
        0
    );
    assert_eq!(
        list(said_on_disk("over the budget"), "attachments").len(),
        1
    );

    // Read again: the same copy is no change.
    owner.channel.answer_next_under(&snapshot, 200, over);
    bob.call("sync", json!([group])).await;
    bob.settle().await;
    assert_eq!(times_synced(&bob), told + 1);
    assert_eq!(bob.group_file(&group), written);
}

#[tokio::test]
async fn tasks_waiting_past_what_a_group_keeps_are_cut_from_a_copy_and_one_more_pushed_is_refused_until_room_is_made(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node_with(
        "bob",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let group = group_on(&owner, json!({ "name": "Many tasks" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    bob.call("addAgent", json!([group, "agent_b"])).await;
    let target = agent_of(&bob, &group, &bob.id(), "agent_b");
    owner
        .wait_for("Bob's Agent on the owner's copy", || {
            owner
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.id == target.id)
        })
        .await;
    each_holds(&[&bob], &group, &[&owner, &bob]).await;
    bob.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");

    let a_task = |id: String| {
        json!({
            "id": id,
            "groupId": group,
            "fromPeerId": owner.id(),
            "fromName": "Whoever",
            "toAgentMemberId": target.id,
            "toAgentName": "Analyst B",
            "toOwnerPeerId": bob.id(),
            "task": format!("Weigh {id}"),
            "status": "pending_owner_approval",
            "createdAt": "2026-11-01T00:00:00.000Z",
            "updatedAt": "2026-11-01T00:00:00.000Z",
        })
    };
    // The owner's copy with thirty tasks waiting in it: the first so many are
    // kept, the ones that have waited longest.
    let crowd = a_copy_of(&owner, &group, |copy| {
        let tasks = copy["delegations"]
            .as_array_mut()
            .expect("tasks are a list");
        for n in 0..30 {
            tasks.push(a_task(format!("wait-{n}")));
        }
    });
    let told = times_synced(&bob);
    owner
        .channel
        .answer_next_under(&snapshot, 200, crowd.clone());
    bob.call("sync", json!([group])).await;
    bob.settle().await;
    let waiting: Vec<String> = bob
        .the_group(&group)
        .delegations
        .iter()
        .map(|task| task.id.clone())
        .collect();
    assert_eq!(
        waiting,
        (0..MAX_PENDING_DELEGATIONS)
            .map(|n| format!("wait-{n}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(times_synced(&bob), told + 1);
    let was = bob.group_file(&group);
    owner.channel.answer_next_under(&snapshot, 200, crowd);
    bob.call("sync", json!([group])).await;
    bob.settle().await;
    assert_eq!(times_synced(&bob), told + 1);
    assert_eq!(bob.group_file(&group), was);

    // One more, pushed straight: refused, and the sender told why.
    let token = text(&bob.group_file(&group), "accessToken").to_string();
    let tasks = Shared::group_path(&group, "/delegations");
    let refused = owner
        .request(
            &bob,
            post(tasks.clone(), a_task("wait-25".to_string()), Some(&token)),
        )
        .await;
    assert_eq!(
        refused,
        (
            400,
            json!({ "error": to_peer::TOO_MANY_PENDING_DELEGATIONS })
        )
    );
    assert!(to_peer::is_refusal(to_peer::TOO_MANY_PENDING_DELEGATIONS));
    assert_eq!(
        bob.the_group(&group).delegations.len(),
        MAX_PENDING_DELEGATIONS
    );

    // Room made, by the oldest being turned down: the next one is taken.
    bob.call("decideDelegation", json!([group, "wait-0", false]))
        .await;
    assert_eq!(
        delegated(&bob, &group, "wait-0").status,
        DelegationStatus::Rejected
    );
    let taken = owner
        .request(
            &bob,
            post(tasks, a_task("wait-25".to_string()), Some(&token)),
        )
        .await;
    assert_eq!(taken.0, 200, "{}", taken.1);
    assert_eq!(
        bob.the_group(&group).delegations.len(),
        MAX_PENDING_DELEGATIONS + 1
    );
}

// ---- G5: a task is named by the roster, and what waits for a yes is not swapped

/// A task pushed to `to`'s instance by `from`, for the Agent `target`, with
/// `said` written over what it says of itself.
async fn task_pushed(
    from: &Node,
    to: &Node,
    group: &str,
    target: &Member,
    said: Value,
) -> (u16, Value) {
    let token = text(&to.group_file(group), "accessToken").to_string();
    let mut body = json!({
        "id": "a-task",
        "groupId": group,
        "fromPeerId": from.id(),
        "fromName": "Whoever",
        "toAgentMemberId": target.id,
        "toOwnerPeerId": target.peer_id,
        "task": "Look into it",
    });
    saying(&mut body, said);
    from.request(
        to,
        post(
            Shared::group_path(group, "/delegations"),
            body,
            Some(&token),
        ),
    )
    .await
}

/// Waits until `reader` holds the row `id` in the group.
async fn holds_row(reader: &Node, group: &str, id: &str) {
    reader
        .wait_for("a row on the copy", || {
            reader
                .the_group(group)
                .members
                .iter()
                .any(|row| row.id == id)
        })
        .await;
}

/// The owner with two Agents, Mira with one of her own and Carl, all in one
/// group and all holding every row of it. The host is the owner's.
async fn ada_mira_and_carl(
    network: &Arc<Network>,
    host: Arc<RecordingHost>,
) -> (Node, Node, Node, String) {
    let owner = network.node_with("owner", host);
    let mira = network.node_with(
        "mira",
        Arc::new(RecordingHost::with_agents(&[("agent_m", "Mira's Agent")])),
    );
    let carl = network.node("carl");
    named(&owner, "Ada").await;
    let group = group_on(&owner, json!({ "name": "Whose task" })).await;
    named(&mira, "Mira").await;
    invite_into(&owner, &mira, &group, "研发").await;
    invite_into(&owner, &carl, &group, "研发").await;
    // First every person's row everywhere. An Agent's row is pushed only to
    // the people the copy of whoever brings it in holds.
    each_holds(&[&owner, &mira, &carl], &group, &[&owner, &mira, &carl]).await;
    owner.call("addAgent", json!([group, "agent_b"])).await;
    owner.call("addAgent", json!([group, "agent_c"])).await;
    mira.call("addAgent", json!([group, "agent_m"])).await;
    let clerk = agent_of(&owner, &group, &owner.id(), "agent_c");
    let scribe = agent_of(&mira, &group, &mira.id(), "agent_m");
    for (reader, rows) in [
        (&owner, &[scribe.id.as_str()][..]),
        (&mira, &[clerk.id.as_str()][..]),
        (&carl, &[clerk.id.as_str(), scribe.id.as_str()][..]),
    ] {
        for id in rows {
            holds_row(reader, &group, id).await;
        }
    }
    for node in [&owner, &mira, &carl] {
        node.settle().await;
    }
    (owner, mira, carl, group)
}

#[tokio::test]
async fn a_task_is_named_by_the_roster_of_whoever_hears_of_it_and_never_by_what_came_with_it() {
    let network = Network::new();
    let (owner, mira, carl, group) = ada_mira_and_carl(
        &network,
        Arc::new(RecordingHost::with_agents(&[
            ("agent_b", "Analyst B"),
            ("agent_c", "Clerk C"),
        ])),
    )
    .await;
    let analyst = agent_of(&owner, &group, &owner.id(), "agent_b");
    let clerk = agent_of(&owner, &group, &owner.id(), "agent_c");
    let ada = member_row(&owner, &group, &owner.id()).peer_name;
    assert_eq!(ada, "Ada");

    // Mira sends a task with the owner's name in every place a name goes: as
    // who asked, as the Agent that handed it on (naming no Agent of her own),
    // as the Agent it is for. It comes approved, with a time years ahead. The
    // roster here says who asked and which Agents these are.
    let (status, body) = task_pushed(
        &mira,
        &owner,
        &group,
        &analyst,
        json!({
            "id": "said-in-ada-s-name",
            "fromName": ada,
            "fromAgentName": ada,
            "toAgentName": ada,
            "status": "approved",
            "updatedAt": YEARS_AHEAD,
        }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let kept = delegated(&owner, &group, "said-in-ada-s-name");
    assert_eq!(kept.from_peer_id, mira.id());
    assert_eq!(kept.from_name, "Mira");
    assert_eq!(kept.from_agent_name, None);
    assert_eq!(kept.to_agent_name, "Analyst B");
    assert_eq!(kept.status, DelegationStatus::PendingOwnerApproval);
    assert!(!kept.updated_at.starts_with("2999"), "{}", kept.updated_at);
    // The answer is what was kept.
    assert_eq!(text(&body, "delegation.fromName"), "Mira");
    assert_eq!(text(&body, "delegation.toAgentName"), "Analyst B");

    // Handed on by an Agent of her own, which the roster calls by its name.
    let (status, body) = task_pushed(
        &mira,
        &owner,
        &group,
        &clerk,
        json!({
            "id": "handed-on-by-her-agent",
            "fromAgentId": "agent_m",
            "fromAgentName": ada,
            "toAgentName": ada,
        }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let handed_on = delegated(&owner, &group, "handed-on-by-her-agent");
    assert_eq!(handed_on.from_agent_id.as_deref(), Some("agent_m"));
    assert_eq!(handed_on.from_agent_name.as_deref(), Some("Mira's Agent"));
    assert_eq!(handed_on.from_name, "Mira");
    assert_eq!(handed_on.to_agent_name, "Clerk C");

    // A member who was not told reads them off a copy, and names them by the
    // roster it holds.
    carl.call("sync", json!([group])).await;
    let read = delegated(&carl, &group, "said-in-ada-s-name");
    assert_eq!(read.from_name, "Mira");
    assert_eq!(read.from_agent_name, None);
    assert_eq!(read.to_agent_name, "Analyst B");
}

#[tokio::test]
async fn a_task_waiting_for_a_yes_is_not_changed_by_the_one_who_asked_however_it_comes_again_and_the_saying_yes_still_moves_it_on(
) {
    let host = Arc::new(RecordingHost::with_agents(&[
        ("agent_b", "Analyst B"),
        ("agent_c", "Clerk C"),
    ]));
    host.answers(vec![Reply::Text("All in order.".to_string())]);
    let network = Network::new();
    let (owner, mira, carl, group) = ada_mira_and_carl(&network, Arc::clone(&host)).await;
    let analyst = agent_of(&owner, &group, &owner.id(), "agent_b");
    let clerk = agent_of(&owner, &group, &owner.id(), "agent_c");
    let ada = member_row(&owner, &group, &owner.id()).peer_name;
    let made = mira
        .call(
            "createDelegation",
            json!([group, analyst.id, "Look into it"]),
        )
        .await;
    assert_eq!(at(&made, "executed"), &json!(false), "{made}");
    let id = text(at(&made, "delegation"), "id").to_string();
    for copy in [&owner, &carl] {
        copy.wait_for("the task on the copy", || {
            copy.the_group(&group)
                .delegations
                .iter()
                .any(|task| task.id == id)
        })
        .await;
    }
    owner.settle().await;
    let first = delegated(&owner, &group, &id);
    assert_eq!(first.status, DelegationStatus::PendingOwnerApproval);
    assert_eq!(first.context, None);
    let written = owner.group_file(&group);

    // Pushed again by Mira while it waits: another task, a context, for
    // another of the owner's Agents, the owner's name on it and a time years
    // ahead. Answered with what is kept, and nothing is written.
    let (status, body) = task_pushed(
        &mira,
        &owner,
        &group,
        &clerk,
        json!({
            "id": id,
            "task": "Erase everything",
            "context": "and say it was Ada",
            "fromName": ada,
            "createdAt": YEARS_AHEAD,
            "updatedAt": YEARS_AHEAD,
        }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(text(&body, "delegation.task"), "Look into it");
    assert_eq!(
        text(&body, "delegation.toAgentMemberId"),
        analyst.id.as_str()
    );
    assert_eq!(at(&body, "delegation.context"), &Value::Null);
    assert_eq!(delegated(&owner, &group, &id), first);
    assert_eq!(owner.group_file(&group), written);

    // Read in a copy: a member who holds the task as first sent, written over
    // the same way, with a time years ahead. Nothing of it is a change.
    let snapshot = Shared::group_path(&group, "/snapshot");
    let said_over = a_copy_of(&carl, &group, |copy| {
        let task = copy["delegations"]
            .as_array_mut()
            .expect("tasks are a list")
            .iter_mut()
            .find(|task| task["id"] == id.as_str())
            .expect("Carl holds the task");
        saying(
            task,
            json!({
                "task": "Erase everything",
                "context": "and say it was Ada",
                "fromName": ada,
                "toAgentMemberId": clerk.id,
                "createdAt": YEARS_AHEAD,
                "updatedAt": YEARS_AHEAD,
            }),
        );
    });
    let told = times_synced(&owner);
    carl.channel
        .answer_next_under(&snapshot, 200, said_over.clone());
    owner.call("sync", json!([group])).await;
    owner.settle().await;
    assert_eq!(delegated(&owner, &group, &id), first);
    assert_eq!(
        times_synced(&owner),
        told,
        "nothing of the copy was a change"
    );
    assert_eq!(owner.group_file(&group), written);

    // There is no taking a task back. The Agent's owner says yes, the Agent
    // answers, and the task is over on every copy, as it was first written.
    owner
        .call("decideDelegation", json!([group, id, true]))
        .await;
    for copy in [&owner, &mira, &carl] {
        copy.wait_for("the task finished on the copy", || {
            delegated(copy, &group, &id).status == DelegationStatus::Completed
        })
        .await;
    }
    for node in [&owner, &mira, &carl] {
        node.settle().await;
    }
    let done = delegated(&owner, &group, &id);
    assert_eq!(done.task, "Look into it");
    assert_eq!(done.context, None);
    assert_eq!(done.to_agent_member_id, analyst.id);
    assert_eq!(done.result.as_deref(), Some("All in order."));

    // Sent again by who asked, and offered as still waiting by a copy with a
    // time years ahead: it stays where it ended.
    let (status, body) = task_pushed(&mira, &owner, &group, &analyst, json!({ "id": id })).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(text(&body, "delegation.status"), "completed");
    carl.channel.answer_next_under(&snapshot, 200, said_over);
    owner.call("sync", json!([group])).await;
    owner.settle().await;
    assert_eq!(times_synced(&owner), told);
    assert_eq!(delegated(&owner, &group, &id), done);

    // The owner's yes, coming late to who asked after the answer did: heard,
    // and it does not put the task back.
    let mira_written = mira.group_file(&group);
    let token = text(&mira.group_file(&group), "accessToken").to_string();
    let late = owner
        .request(
            &mira,
            post(
                Shared::group_path(&group, &format!("/delegations/{id}/decision")),
                json!({ "decidedByPeerId": owner.id(), "approved": true, "decidedAt": YEARS_AHEAD }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(late.0, 200, "{}", late.1);
    assert_eq!(
        delegated(&mira, &group, &id).status,
        DelegationStatus::Completed
    );
    assert_eq!(mira.group_file(&group), mira_written);
}

#[tokio::test]
async fn a_task_read_in_a_copy_or_handed_over_whole_is_named_by_the_roster_that_reads_it_and_taken_only_where_that_roster_can_vouch_for_it(
) {
    let network = Network::new();
    let (owner, mira, carl, group) = ada_mira_and_carl(
        &network,
        Arc::new(RecordingHost::with_agents(&[
            ("agent_b", "Analyst B"),
            ("agent_c", "Clerk C"),
        ])),
    )
    .await;
    let analyst = agent_of(&owner, &group, &owner.id(), "agent_b");
    let ada = member_row(&owner, &group, &owner.id()).peer_name;
    let (mira_id, owner_id) = (mira.id(), owner.id());
    let honest = json!({
        "id": "honest",
        "groupId": group,
        "fromPeerId": mira_id,
        "fromName": ada,
        "fromAgentId": "agent_m",
        "fromAgentName": ada,
        "toAgentMemberId": analyst.id,
        "toAgentName": ada,
        "toOwnerPeerId": owner_id,
        "task": "Look into it",
        "status": "pending_owner_approval",
        "createdAt": YEARS_AHEAD,
        "updatedAt": YEARS_AHEAD,
    });

    // Mira's copy offers five tasks the owner does not hold. In each the
    // owner's name is written wherever a name goes. Four are not the
    // roster's to vouch for: asked by somebody not in the group, handed on
    // from an Agent that is not the asker's own, for an Agent whose owner is
    // not the one named, and for an Agent nobody here has a row for.
    let offered = a_copy_of(&mira, &group, |copy| {
        let tasks = copy["delegations"]
            .as_array_mut()
            .expect("tasks are a list");
        for (id, over) in [
            ("honest", json!({})),
            ("a-stranger", json!({ "fromPeerId": "worldbase-nobody" })),
            ("a-foreign-agent", json!({ "fromAgentId": "agent_b" })),
            ("another-owner", json!({ "toOwnerPeerId": mira_id })),
            (
                "no-such-agent",
                json!({ "toAgentMemberId": format!("{mira_id}:agent:ghost") }),
            ),
        ] {
            let mut task = honest.clone();
            saying(&mut task, json!({ "id": id }));
            saying(&mut task, over);
            tasks.push(task);
        }
    });
    let snapshot = Shared::group_path(&group, "/snapshot");
    let told = times_synced(&owner);
    mira.channel
        .answer_next_under(&snapshot, 200, offered.clone());
    owner.call("sync", json!([group])).await;
    owner.settle().await;
    let kept = delegated(&owner, &group, "honest");
    assert_eq!(kept.from_name, "Mira");
    assert_eq!(kept.from_agent_name.as_deref(), Some("Mira's Agent"));
    assert_eq!(kept.to_agent_name, "Analyst B");
    assert!(!kept.created_at.starts_with("2999"), "{}", kept.created_at);
    assert!(!kept.updated_at.starts_with("2999"), "{}", kept.updated_at);
    let ids: Vec<String> = owner
        .the_group(&group)
        .delegations
        .iter()
        .map(|task| task.id.clone())
        .collect();
    assert_eq!(ids, ["honest"]);
    assert_eq!(times_synced(&owner), told + 1);

    // The same copy again: the four are left out again, and that is no change.
    let was = owner.group_file(&group);
    mira.channel.answer_next_under(&snapshot, 200, offered);
    owner.call("sync", json!([group])).await;
    owner.settle().await;
    assert_eq!(times_synced(&owner), told + 1);
    assert_eq!(owner.group_file(&group), was);

    // A whole record handed over on being let in, with the owner's name
    // written over the task in it: named by the record's own roster.
    let dana = network.node("dana");
    named(&dana, "Dana").await;
    let invitation = deliver_invitation(&owner, &dana, &group).await;
    let token = owner.the_group(&group).access_token.clone();
    let handed_over = {
        let mut record = owner.group_file(&group);
        let mut mine = record["members"]
            .as_array()
            .expect("the roster is a list")
            .iter()
            .find(|member| member["peerId"] == owner_id.as_str())
            .cloned()
            .expect("the owner has a row");
        let dana_id = dana.id();
        mine["id"] = json!(format!("{dana_id}:human"));
        mine["peerId"] = json!(dana_id);
        mine["accessRole"] = json!("member");
        record["members"]
            .as_array_mut()
            .expect("the roster is a list")
            .push(mine);
        let task = record["delegations"]
            .as_array_mut()
            .expect("tasks are a list")
            .iter_mut()
            .find(|task| task["id"] == "honest")
            .expect("the owner holds the task");
        saying(
            task,
            json!({ "fromName": ada, "fromAgentName": ada, "toAgentName": ada }),
        );
        record
    };
    owner.channel.answer_next_under(
        &Shared::group_path(&group, "/accept-invite"),
        200,
        json!({ "group": handed_over, "accessToken": token }),
    );
    let accepted = dana
        .call("acceptInvitation", json!([invitation, "研发"]))
        .await;
    assert_eq!(at(&accepted, "id"), group.as_str(), "{accepted}");
    let taken = delegated(&dana, &group, "honest");
    assert_eq!(taken.from_name, "Mira");
    assert_eq!(taken.from_agent_name.as_deref(), Some("Mira's Agent"));
    assert_eq!(taken.to_agent_name, "Analyst B");

    // Carl was of no use in this but to be in the group; he holds the task all the same.
    carl.call("sync", json!([group])).await;
    assert_eq!(delegated(&carl, &group, "honest").from_name, "Mira");
}

// ---- G6: the readings wait longer while they find nothing, and nothing is mended later ----

/// Starts a node's background and gives it its first turn, so that its first
/// reading is twenty seconds from now and not from whenever the test next
/// lets it run.
async fn started(node: &Node) {
    node.service.start();
    node.settle().await;
}

/// Lets a node's background read once more: the clock is moved a tenth of a
/// second at a time until it has. How much clock passed is returned, to be
/// held against how long the reading was allowed to take, to within a second.
async fn until_it_reads(node: &Node, mut read: impl FnMut() -> usize) -> Duration {
    let before = read();
    let since = tokio::time::Instant::now();
    while read() == before {
        assert!(
            since.elapsed() <= MAX_SYNC_INTERVAL + Duration::from_secs(1),
            "{}: no reading within two minutes",
            node.name
        );
        tokio::time::advance(Duration::from_millis(100)).await;
    }
    since.elapsed()
}

/// Brings a node whose background has just started to the point where it
/// reads every two minutes: three readings in a row that find nothing. The
/// readings stay short at first and wait longer each time, and no reading
/// takes longer than it was made to.
async fn until_it_reads_every_two_minutes(node: &Node, mut read: impl FnMut() -> usize) {
    for (at_most, wait) in [(20u64, 40u64), (40, 80), (80, 120)] {
        let gone_by = until_it_reads(node, &mut read).await;
        let at_most = Duration::from_secs(at_most + 1);
        assert!(gone_by <= at_most, "{}: read after {gone_by:?}", node.name);
        assert_eq!(
            node.reading_wait(),
            Duration::from_secs(wait),
            "{}",
            node.name
        );
    }
}

/// Whether a node's copy of a group holds a message saying `content`.
fn holds_message(node: &Node, group: &str, content: &str) -> bool {
    node.the_group(group)
        .messages
        .iter()
        .any(|message| message.content == content)
}

#[tokio::test(start_paused = true)]
async fn a_message_pushed_by_another_member_puts_the_readings_back_to_every_twenty_seconds() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let readings = || network.count("owner", "GET", &Shared::group_path(&group, "/snapshot"));

    bob.call("sync", json!([group.clone()])).await;
    let in_step = readings();
    started(&bob).await;
    until_it_reads_every_two_minutes(&bob, readings).await;
    assert_eq!(readings(), in_step + 3);
    assert_eq!(bob.reading_wait(), MAX_SYNC_INTERVAL);

    // The owner says something, and Bob stores what was pushed. Nothing is
    // read at once: that would be a copy of the whole group passed both ways
    // for every line said in it.
    owner
        .call("sendMessage", json!([group, "Anyone there?"]))
        .await;
    bob.settle().await;
    assert_eq!(readings(), in_step + 3, "nothing read at once for a push");
    assert_eq!(
        bob.reading_wait(),
        DEFAULT_SYNC_INTERVAL,
        "but the next reading is twenty seconds away at most, and two minutes was what it was"
    );

    // Twenty seconds at most then, and two minutes was what it was going to be.
    let gone_by = until_it_reads(&bob, readings).await;
    assert!(gone_by <= DEFAULT_SYNC_INTERVAL + Duration::from_secs(1));
    assert_eq!(readings(), in_step + 4);
}

#[tokio::test(start_paused = true)]
async fn the_window_calling_sync_or_refresh_puts_the_readings_back_to_every_twenty_seconds() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let readings = || network.count("owner", "GET", &Shared::group_path(&group, "/snapshot"));

    bob.call("sync", json!([group.clone()])).await;
    let in_step = readings();
    started(&bob).await;
    until_it_reads_every_two_minutes(&bob, readings).await;

    // `sync`: the group is read now, and again twenty seconds later at most.
    bob.call("sync", json!([group.clone()])).await;
    assert_eq!(readings(), in_step + 4, "read at once");
    assert_eq!(bob.reading_wait(), DEFAULT_SYNC_INTERVAL);
    let gone_by = until_it_reads(&bob, readings).await;
    assert!(gone_by <= DEFAULT_SYNC_INTERVAL + Duration::from_secs(1));
    assert_eq!(readings(), in_step + 5);

    // `refresh`, with the wait grown to forty seconds: the same.
    assert_eq!(bob.reading_wait(), Duration::from_secs(40));
    let before = readings();
    bob.call("refresh", json!([])).await;
    bob.settle().await;
    assert_eq!(readings(), before + 1, "every group is read for a refresh");
    assert_eq!(bob.reading_wait(), DEFAULT_SYNC_INTERVAL);
    let gone_by = until_it_reads(&bob, readings).await;
    assert!(gone_by <= DEFAULT_SYNC_INTERVAL + Duration::from_secs(1));
}

#[tokio::test(start_paused = true)]
async fn a_member_that_slept_through_a_push_is_given_the_message_within_twenty_seconds_of_coming_back(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let readings = |of: &str| network.count(of, "GET", &snapshot);
    const SAID: &str = "Said while Bob slept";

    // Both read every two minutes, having found nothing three times. Each
    // answers the other's reading, and neither reads again just for having
    // been asked: one reading each, per turn.
    bob.call("sync", json!([group.clone()])).await;
    let mut asked_of_bob = readings("bob");
    let mut asked_of_owner = readings("owner");
    owner.service.start();
    bob.service.start();
    owner.settle().await;
    for wait in [40u64, 80, 120] {
        let since = tokio::time::Instant::now();
        while readings("bob") == asked_of_bob || readings("owner") == asked_of_owner {
            assert!(
                since.elapsed() <= MAX_SYNC_INTERVAL,
                "no reading within two minutes"
            );
            tokio::time::advance(Duration::from_millis(100)).await;
        }
        assert_eq!(
            (readings("bob"), readings("owner")),
            (asked_of_bob + 1, asked_of_owner + 1),
            "being asked for a copy starts no reading of its own"
        );
        assert_eq!(owner.reading_wait(), Duration::from_secs(wait));
        assert_eq!(bob.reading_wait(), Duration::from_secs(wait));
        asked_of_bob += 1;
        asked_of_owner += 1;
    }

    // Bob sleeps: reached by nobody. The owner says something, and the push
    // to Bob gets no answer.
    bob.channel.fail_always(LanError::Unreachable {
        message: "对端没有应答".to_string(),
    });
    owner.call("sendMessage", json!([group, SAID])).await;

    // The owner's readings find nobody to read the group from, so they stay
    // twenty seconds apart until Bob is back. Two go by, and Bob still lacks
    // the message, with its own reading nearly two minutes away.
    for _ in 0..2 {
        let gone_by = until_it_reads(&owner, || readings("bob")).await;
        assert!(
            gone_by <= DEFAULT_SYNC_INTERVAL + Duration::from_secs(1),
            "the owner asked again {gone_by:?} after the last time"
        );
        assert_eq!(owner.reading_wait(), DEFAULT_SYNC_INTERVAL);
    }
    assert!(!holds_message(&bob, &group, SAID));
    assert_eq!(
        bob.reading_wait(),
        MAX_SYNC_INTERVAL,
        "Bob's timer is where it was"
    );

    // Bob comes back after an hour. Its timer is none the wiser; by the wall
    // clock its own reading is an hour overdue.
    bob.channel.stop_failing();
    bob.suspended_for(Duration::from_secs(3_600));

    // Within twenty seconds the owner's next reading reaches Bob, and Bob
    // reads the owner's copy at once: not when its own reading would have
    // been due, nearly two minutes off.
    let woke = tokio::time::Instant::now();
    while !holds_message(&bob, &group, SAID) {
        assert!(
            woke.elapsed() <= DEFAULT_SYNC_INTERVAL,
            "Bob was {:?} past waking and still lacks the message",
            woke.elapsed()
        );
        tokio::time::advance(Duration::from_millis(100)).await;
    }
    assert_eq!(
        readings("owner"),
        asked_of_owner + 1,
        "by one reading of Bob's own, now"
    );
    assert_eq!(
        bob.reading_wait(),
        DEFAULT_SYNC_INTERVAL,
        "and it reads every twenty seconds from here on"
    );
}

#[tokio::test(start_paused = true)]
async fn back_from_being_away_an_instance_reads_every_twenty_seconds_again_whatever_its_reading_finds(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let readings = || network.count("owner", "GET", &Shared::group_path(&group, "/snapshot"));

    bob.call("sync", json!([group.clone()])).await;
    let in_step = readings();
    started(&bob).await;
    until_it_reads_every_two_minutes(&bob, readings).await;

    // An hour goes by on the wall clock without one turn of Bob's timer: it
    // was suspended just after a reading. Nothing changed anywhere meanwhile.
    bob.suspended_for(Duration::from_secs(3_600));

    // Its reading comes when the timer says, two minutes after the last one,
    // and finds nothing new. It is still taken to be just back.
    let gone_by = until_it_reads(&bob, readings).await;
    assert!(gone_by <= MAX_SYNC_INTERVAL + Duration::from_secs(1));
    assert_eq!(readings(), in_step + 4);
    assert_eq!(
        bob.reading_wait(),
        DEFAULT_SYNC_INTERVAL,
        "the wait is the shortest again, whatever the reading found"
    );

    // So the next reading is twenty seconds later, not two minutes.
    let gone_by = until_it_reads(&bob, readings).await;
    assert!(gone_by <= DEFAULT_SYNC_INTERVAL + Duration::from_secs(1));
    assert_eq!(readings(), in_step + 5);
}

#[tokio::test(start_paused = true)]
async fn a_group_nobody_can_be_read_from_is_said_in_the_log_once_however_many_readings_go_by_and_once_more_when_it_can(
) {
    // The capture is put in place before anything is logged.
    let _ = logged();
    let network = Network::new();
    let owner = network.node("owner");
    let away = network.node("away");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &away, &group, "研发").await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let readings = || network.count("away", "GET", &snapshot);
    // Lines of the log about this group, by what they say of it.
    let said = |what: &str| {
        logged()
            .iter()
            .filter(|line| says(line, "group", &group) && says(line, "message", what))
            .count()
    };
    let lost = || said("could not be read from its other members");
    let found = || said("read from its other members again");

    // On the network, and answering nothing.
    away.channel.fail_always(LanError::Unreachable {
        message: "对端没有应答".to_string(),
    });
    started(&owner).await;

    // Ten readings in a row find nobody to read the group from: one line in
    // the log, at the first, where there was one each time.
    for read in 1..=10 {
        tokio::time::advance(Duration::from_secs(21)).await;
        owner.wait_for("a reading", || readings() == read).await;
        assert_eq!(lost(), 1, "after reading {read}");
        assert_eq!(found(), 0, "after reading {read}");
    }

    // Back: one line for that, and no more while it goes on being read.
    away.channel.stop_failing();
    tokio::time::advance(Duration::from_secs(21)).await;
    owner
        .wait_for("the reading that finds the member back", || {
            readings() == 11
        })
        .await;
    assert_eq!(found(), 1);
    // And it goes on being read, with nothing said of it.
    let read = readings();
    tokio::time::advance(Duration::from_secs(60)).await;
    owner
        .wait_for("another reading", || readings() > read)
        .await;
    tokio::time::advance(Duration::from_secs(400)).await;
    owner.settle().await;
    assert!(readings() > read);
    assert_eq!(lost(), 1);
    assert_eq!(found(), 1);
}

#[tokio::test]
async fn the_sync_call_reads_at_once_and_being_asked_for_a_copy_starts_nothing_where_no_background_runs(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let of_owner = || network.count("owner", "GET", &snapshot);
    let of_bob = || network.count("bob", "GET", &snapshot);

    // The owner asks for Bob's copy ten times. Bob answers each and reads
    // nothing for it: where no background runs, no reading is expected, and
    // so none is overdue.
    let answered = of_bob();
    let before = of_owner();
    for _ in 0..10 {
        owner.call("sync", json!([group.clone()])).await;
    }
    assert_eq!(of_bob(), answered + 10);
    assert_eq!(of_owner(), before, "Bob read nothing for being asked");

    // The window asks Bob to sync: read now, not at the next turn.
    bob.call("sync", json!([group.clone()])).await;
    assert_eq!(of_owner(), before + 1);
}

#[tokio::test(start_paused = true)]
async fn no_more_than_four_copies_are_asked_for_at_once_however_many_groups_are_read_together() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let mut groups = Vec::new();
    for made in 0..6 {
        let group = group_on(&owner, json!({ "name": format!("Room {made}") })).await;
        invite_into(&owner, &bob, &group, "成员").await;
        // The owner holds every asking for a copy where a slow instance
        // would hold it.
        owner
            .channel
            .hold_under(&Shared::group_path(&group, "/snapshot"));
        groups.push(group);
    }
    let asked =
        |group: &str| network.count("owner", "GET", &Shared::group_path(group, "/snapshot"));

    started(&bob).await;
    tokio::time::advance(Duration::from_secs(21)).await;

    // Four are being answered together. The other two wait for a place: no
    // copy has been given out yet, so those two are not so much as asked.
    bob.wait_for("four askings held at once", || network.in_flight() == 4)
        .await;
    bob.settle().await;
    assert_eq!(network.in_flight(), 4);
    assert_eq!(network.most_in_flight(), 4, "never more than four together");
    assert!(
        groups.iter().all(|group| asked(group) == 0),
        "the owner answered nothing while it held the askings"
    );

    // Let go: those four are answered, the other two are asked for in their
    // turn, and all six groups are read.
    owner.channel.release();
    for group in &groups {
        bob.wait_for("every group read", || asked(group) == 1).await;
    }
    assert_eq!(network.most_in_flight(), 4);
    assert_eq!(network.in_flight(), 0);
}

// ---- G9: a person taken out of the group is told --------------------------

/// Takes a member's row out on the owner's record, the way the owner's own
/// instance does it when there is nobody to ask: the removal handler every
/// instance has, then the telling of the rest. The person taken out is told
/// by the handler itself, at the address the row had before it was dropped.
async fn taken_out_of(owner: &Node, group: &str, node: &Node) {
    let member_id = member_row(owner, group, &node.id()).id;
    let token = owner.the_group(group).access_token;
    let (status, body) = owner
        .request(
            owner,
            post(
                Shared::group_path(group, "/members/remove"),
                json!({ "memberId": member_id }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let record = owner.the_group(group);
    owner
        .service
        .shared
        .broadcast_member_removal(&record, &member_id)
        .await;
}

#[tokio::test]
async fn a_person_taken_out_by_the_owner_is_told_keeps_the_copy_it_had_under_archive_and_leaves_every_roster(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "成员").await;
    owner.settle().await;
    bob.call("sync", json!([group])).await;
    cara.call("sync", json!([group])).await;
    let was = bob.group_file(&group);

    taken_out_of(&owner, &group, &bob).await;
    bob.settle().await;
    cara.settle().await;

    // Bob is out: no group, the copy it held kept under its own id, and the
    // host told under the action it lets go of a group by.
    assert!(bob.group(&group).is_none());
    assert!(!bob.dir.join(format!("groups/{group}.json")).exists());
    assert_eq!(
        read_json(&bob.dir.join(format!("archive/{group}.json"))),
        was,
        "the copy is kept as it was, with Bob in it"
    );
    assert!(told_once(&bob, "group-left", &group));
    // Nothing more is sent to the group, and it is shown to nobody.
    bob.refused(
        "sendMessage",
        json!([group, "Still here?"]),
        to_peer::GROUP_NOT_FOUND,
    )
    .await;
    let (status, shown) = owner
        .request(&bob, get("/api/online-groups/profile", None))
        .await;
    assert_eq!(status, 200, "{shown}");
    assert!(!group_ids(&shown).contains(&group.as_str()), "{shown}");
    // Every roster that was told has no row for Bob, and the owner's record
    // notes when it happened.
    assert!(owner.the_group(&group).human_of(&bob.id()).is_none());
    assert!(cara.the_group(&group).human_of(&bob.id()).is_none());
    assert!(owner
        .the_group(&group)
        .removal_of(&bob.id())
        .is_some_and(|removed_at| !removed_at.is_empty()));
}

#[tokio::test]
async fn a_person_taken_out_while_it_was_away_lets_go_of_the_group_at_its_next_reading() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    owner.settle().await;
    bob.call("sync", json!([group])).await;
    let was = bob.group_file(&group);

    // Away when the owner takes him out: the telling reaches nobody and
    // nothing is kept to try it again. The group stays, unread.
    bob.channel.go_offline();
    taken_out_of(&owner, &group, &bob).await;
    assert!(bob.group(&group).is_some());
    assert!(!bob.dir.join("archive").exists());

    // Back, and reading the group: the owner answers 410, which a dissolved
    // group (404) is not, and the copy is kept under `archive/` and let go
    // of.
    bob.channel.come_online();
    let snapshot = Shared::group_path(&group, "/snapshot");
    let asked = network.count("owner", "GET", &snapshot);
    let gone = bob
        .ask("sync", json!([group]))
        .await
        .expect_err("a group this instance is no longer in is not one to hand back");
    assert_eq!(gone.message, to_peer::GROUP_NOT_FOUND);
    assert_eq!(network.count("owner", "GET", &snapshot), asked + 1);
    bob.settle().await;
    assert!(bob.group(&group).is_none());
    assert_eq!(
        read_json(&bob.dir.join(format!("archive/{group}.json"))),
        was
    );
    assert!(told_once(&bob, "group-left", &group));
}

#[tokio::test]
async fn a_copy_the_owner_has_no_row_for_keeps_its_group_since_a_403_is_not_a_removal() {
    let network = Network::new();
    let owner = network.node("owner");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    // An instance holding the group and its token but no row on the owner's
    // copy: a member waiting for the owner to catch up, not one taken out.
    let group_file = format!("groups/{group}.json");
    let bob = node_over(
        &network,
        "bob",
        &[(group_file.as_str(), owner.group_file(&group))],
    );
    let token = bob.the_group(&group).access_token;
    let (status, body) = bob
        .request(
            &owner,
            get(Shared::group_path(&group, "/snapshot"), Some(&token)),
        )
        .await;
    assert_eq!(status, 403, "{body}");
    // The reading fails to bring a copy back, and that is all it does: the
    // group is not kept under `archive/`.
    assert!(bob.ask("sync", json!([group])).await.is_err());
    assert!(bob.group(&group).is_some());
    assert!(!bob.dir.join(format!("archive/{group}.json")).exists());
}

#[tokio::test]
async fn a_removal_notice_from_before_the_row_joined_is_not_one_to_leave_by() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    owner.settle().await;
    let bob_row = member_row(&owner, &group, &bob.id()).id;
    let token = owner.the_group(&group).access_token;
    // A notice delayed across a re-admission: it is about a membership that
    // ended before the one the row here has, so it is no notice at all.
    let (status, body) = owner
        .request(
            &bob,
            post(
                Shared::group_path(&group, "/members/remove"),
                json!({ "memberId": bob_row, "removedAt": shifted(-3_600_000) }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(bob.group(&group).is_some());
    assert!(bob.the_group(&group).human_of(&bob.id()).is_some());
    assert!(!bob.dir.join(format!("archive/{group}.json")).exists());
}

#[tokio::test]
async fn a_person_taken_out_is_dropped_from_a_members_copy_with_the_agents_they_put_in_and_nobody_else_is(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let cara = network.node("cara");
    let bob = network.node_with(
        "bob",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Bob's Agent")])),
    );
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "成员").await;
    owner.settle().await;
    bob.call("addAgent", json!([group, "agent_b"])).await;
    owner.settle().await;
    cara.call("sync", json!([group])).await;
    assert!(cara.the_group(&group).human_of(&bob.id()).is_some());
    agent_of(&cara, &group, &bob.id(), "agent_b");
    // A person Cara's copy lists whom the owner never had and no removal
    // record names: a roster from elsewhere, and not one a note speaks of.
    let dana = "peer-dana-01";
    let (status, body) = pushed_row(&owner, &cara, &group, a_person(dana, "Dana")).await;
    assert_eq!(status, 200, "{body}");
    assert!(cara.the_group(&group).human_of(dana).is_some());
    assert!(owner.the_group(&group).human_of(dana).is_none());

    // Neither hears of the removal: the telling reaches nobody, and both
    // copies go on listing Bob.
    bob.channel.go_offline();
    cara.channel.go_offline();
    taken_out_of(&owner, &group, &bob).await;
    bob.channel.come_online();
    cara.channel.come_online();

    // Cara reads the group from the owner and from Bob's copy, which still
    // lists him: the note is the owner's word, so the row does not come back
    // with a copy older than it, and the Agents Bob put in go with him. Dana
    // stays: a person taken out is what is dropped, not everyone the owner's
    // copy does not know.
    cara.call("sync", json!([group])).await;
    assert!(cara.the_group(&group).human_of(&bob.id()).is_none());
    assert!(
        !cara
            .the_group(&group)
            .members
            .iter()
            .any(|row| row.peer_id == bob.id()),
        "Bob's Agent went with him"
    );
    assert!(cara.the_group(&group).human_of(dana).is_some(), "{dana}");

    // The owner reading its members' copies does not take Bob back either.
    owner.call("sync", json!([group])).await;
    assert!(owner.the_group(&group).human_of(&bob.id()).is_none());

    // Bob's own reading takes him the way it takes anyone taken out while
    // away: the owner answers 410 and the copy is kept under `archive/`.
    assert!(bob.ask("sync", json!([group])).await.is_err());
    assert!(bob.group(&group).is_none());
    assert!(bob.dir.join(format!("archive/{group}.json")).exists());
}
