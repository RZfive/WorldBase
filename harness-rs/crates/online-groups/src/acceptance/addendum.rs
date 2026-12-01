//! The scenarios of the first addendum.
//!
//! An answer to a request, or an invitation that stands for one, counts only
//! coming from the instance the request was sent to. What may wait in the
//! inbox from one instance, and altogether, has a limit. And a sync that could
//! read the group from nobody says so, with every member's reason, instead of
//! passing for one that found nothing new.

use std::time::Duration;

use serde_json::{json, Value};
use worldbase_lan::channel::LanError;

use super::{
    at, entry, group_on, held, humans, invite_into, list, node_over, post, row, said_on, text,
};
use crate::error::code;
use crate::messages::{self as msg, to_peer};
use crate::service::Shared;
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{InboxDirection, InboxStatus, InboxType};

/// An inbox entry as it is on an instance's disk, by id. Fails the test where
/// there is none.
#[track_caller]
pub(super) fn on_disk(node: &Node, id: &str) -> Value {
    list(&node.record("inbox.json"), "")
        .iter()
        .find(|item| at(item, "id") == id)
        .cloned()
        .unwrap_or_else(|| panic!("{} has no inbox entry {id} on disk", node.name))
}

/// The body of an invitation for one of `from`'s groups, as its owner would
/// send it: signed with the group's own credential.
pub(super) fn invitation(from: &Node, group_id: &str, invitation_id: &str, role: &str) -> Value {
    let record = from.group_file(group_id);
    let group = from.the_group(group_id);
    let own = row(&group, &from.id());
    json!({
        "invitationId": invitation_id,
        "groupId": group_id,
        "groupName": text(&record, "name"),
        "groupIcon": at(&record, "icon"),
        "groupDescription": text(&record, "description"),
        "inviterPeerId": from.id(),
        "inviterName": own.peer_name,
        "inviterRole": own.role,
        "inviterAvatar": own.avatar,
        "inviterBackground": own.background,
        "inviterTags": own.tags,
        "role": role,
        "inviteToken": text(&record, "inviteToken"),
        "baseUrl": from.url(),
        "createdAt": crate::text::now_iso(),
    })
}

/// An invitation is delivered without anybody deciding anything: what an
/// instance on an older version does, and what one making an invitation up
/// does.
pub(super) async fn invited_with(from: &Node, to: &Node, body: Value) -> (u16, Value) {
    from.request(to, post("/api/online-groups/invitations", body, None))
        .await
}

/// The body of a request to join, sent by `asker` the way an instance on an
/// older version sent it: nothing in it asks to be admitted on the spot.
fn the_ask(asker: &Node, group_id: &str, request_id: &str) -> Value {
    json!({
        "requestId": request_id,
        "groupId": group_id,
        "requesterPeerId": asker.id(),
        "requesterName": "Eager",
        "baseUrl": asker.url(),
        "createdAt": crate::text::now_iso(),
    })
}

/// What `taker` answers to a request it keeps for whoever can say yes: that
/// it was taken, and that `taker` alone can answer it, there being nobody
/// else in its group with a say.
fn taken_by(taker: &Node) -> Value {
    json!({ "accepted": true, "answerableBy": [taker.id()] })
}

/// An inbox file as the TypeScript store wrote it after a busy spell: `waiting`
/// entries still pending, five from each of as many askers as it takes, after
/// `decided` that were said yes to.
fn busy_inbox(waiting: usize, decided: usize) -> Value {
    let mut items = Vec::with_capacity(waiting + decided);
    for n in 0..waiting + decided {
        items.push(json!({
            "id": format!("held-{n}"),
            "type": "join-request",
            "direction": "incoming",
            "groupId": "worldbase-busy-rooms-group",
            "groupName": "Busy room",
            "groupIcon": "🌐",
            "groupDescription": "",
            "fromPeerId": format!("worldbase-asker-{}", n / 5),
            "fromName": "Somebody",
            "fromRole": "",
            "fromAvatar": "",
            "fromBackground": "aurora",
            "fromTags": [],
            "baseUrl": "https://192.168.50.9:19601",
            "role": "成员",
            "status": if n < decided { "approved" } else { "pending" },
            "createdAt": "2026-11-01T08:00:00.000Z",
            "updatedAt": "2026-11-01T08:00:00.000Z",
        }));
    }
    Value::Array(items)
}

#[tokio::test]
async fn an_invitation_is_the_answer_to_a_request_only_coming_from_the_instance_the_request_was_sent_to(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let asker = network.node("asker");
    let other = network.node("other");
    let group = group_on(&owner, json!({ "name": "Answered by one" })).await;
    asker.see(&[&owner, &other]);
    let asked = asker
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    assert_eq!(text(&asked, "status"), "pending");
    let asked_id = text(&asked, "id").to_string();
    // Who was asked is written down with the request, and only there.
    assert_eq!(
        held(&asker, &asked_id).to_peer_id.as_deref(),
        Some(owner.id().as_str())
    );
    assert_eq!(
        at(&on_disk(&asker, &asked_id), "toPeerId"),
        &json!(owner.id())
    );
    assert_eq!(at(&asked, "toPeerId"), &json!(owner.id()));

    // Somebody else sends an invitation for that very group while the request
    // is waiting. It used to be taken as the yes; now it is an invitation.
    let (status, body) = invited_with(
        &other,
        &asker,
        json!({
            "invitationId": "from-somebody-else",
            "groupId": group,
            "groupName": "Answered by one",
            "inviterPeerId": other.id(),
            "inviterName": "Somebody else",
            "role": "研发",
            "inviteToken": "made-up-by-somebody-else",
            "baseUrl": other.url(),
        }),
    )
    .await;
    assert_eq!((status, body), (200, json!({ "accepted": true })));
    asker.settle().await;
    let theirs = held(&asker, "from-somebody-else");
    assert_eq!(theirs.r#type, InboxType::Invitation);
    assert_eq!(theirs.direction, InboxDirection::Incoming);
    assert_eq!(
        theirs.status,
        InboxStatus::Pending,
        "an invitation like any other, for the person to answer"
    );
    assert_eq!(theirs.from_peer_id, other.id());
    assert!(
        asker.groups().is_empty(),
        "no group came of it: {:?}",
        asker.groups()
    );
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Pending);
    assert_eq!(humans(&owner.the_group(&group)).len(), 1);
    assert_eq!(
        network.count(
            "owner",
            "POST",
            &Shared::group_path(&group, "/accept-invite")
        ),
        0,
        "nobody was asked to sign anybody in"
    );

    // The instance that was asked says yes by sending its invitation, as one
    // on an older version does. That one is the answer, and it is taken.
    let (status, body) = invited_with(
        &owner,
        &asker,
        invitation(&owner, &group, "from-the-one-asked", "研发"),
    )
    .await;
    assert_eq!((status, body), (200, json!({ "accepted": true })));
    asker
        .wait_for("the request and the invitation to be settled", || {
            asker.group(&group).is_some()
                && [asked_id.as_str(), "from-the-one-asked"].iter().all(|id| {
                    asker
                        .inbox()
                        .iter()
                        .any(|item| item.id == *id && item.status == InboxStatus::Accepted)
                })
        })
        .await;
    assert_eq!(humans(&asker.the_group(&group)).len(), 2);
    assert_eq!(row(&asker.the_group(&group), &asker.id()).role, "研发");
    owner
        .wait_for("the newcomer on the owner's copy", || {
            humans(&owner.the_group(&group)).len() == 2
        })
        .await;
    // The other invitation was not taken up along the way.
    assert_eq!(
        held(&asker, "from-somebody-else").status,
        InboxStatus::Pending
    );
    assert_eq!(asker.pending().len(), 1);

    // Even from the instance that was asked, an invitation is the answer only
    // to a request for that same group.
    let second = group_on(&owner, json!({ "name": "Asked about" })).await;
    let third = group_on(&owner, json!({ "name": "Not asked about" })).await;
    let asked_again = asker
        .call("requestJoin", json!([owner.id(), second, "研发"]))
        .await;
    let (status, body) = invited_with(
        &owner,
        &asker,
        invitation(&owner, &third, "another-group", "研发"),
    )
    .await;
    assert_eq!((status, body), (200, json!({ "accepted": true })));
    asker.settle().await;
    assert!(asker.group(&third).is_none());
    assert_eq!(held(&asker, "another-group").status, InboxStatus::Pending);
    assert_eq!(
        entry(&asker.inbox(), text(&asked_again, "id")).status,
        InboxStatus::Pending
    );
}

#[tokio::test]
async fn an_invitation_answered_with_another_group_is_refused_and_no_record_this_instance_has_is_touched(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let guest = network.node("guest");
    let invited_to = group_on(&owner, json!({ "name": "Invited to" })).await;
    let elsewhere = group_on(&owner, json!({ "name": "Somewhere else" })).await;
    group_on(&guest, json!({ "name": "Mine" })).await;
    let already_in = group_on(&owner, json!({ "name": "Already in" })).await;
    invite_into(&owner, &guest, &already_in, "成员").await;
    // Let everything the joining started be over with before the files are kept.
    owner.settle().await;
    guest.settle().await;

    let (status, body) = invited_with(
        &owner,
        &guest,
        invitation(&owner, &invited_to, "the-invitation", "研发"),
    )
    .await;
    assert_eq!((status, body), (200, json!({ "accepted": true })));
    let groups_before: Vec<Value> = guest
        .groups()
        .iter()
        .map(|group| guest.group_file(&group.id))
        .collect();
    assert_eq!(groups_before.len(), 2);
    let inbox_before = guest.record("inbox.json");
    let joined_before = guest.host.changed("group-joined").len();
    // The inbox as it stands when compared, beside the groups as they were
    // before any of this.
    let untouched = |inbox_as_it_stands: &Value| {
        let now: Vec<Value> = guest
            .groups()
            .iter()
            .map(|group| guest.group_file(&group.id))
            .collect();
        assert_eq!(
            now, groups_before,
            "every group file is as it was, to the letter"
        );
        assert_eq!(
            &guest.record("inbox.json"),
            inbox_as_it_stands,
            "the inbox file is as it was"
        );
        assert_eq!(guest.host.changed("group-joined").len(), joined_before);
    };
    let sign_in = Shared::group_path(&invited_to, "/accept-invite");

    // The inviter answers with another group altogether, and a token of its
    // own making: with that, everything said in that other group would flow
    // to it.
    owner.channel.answer_next_under(
        &sign_in,
        200,
        json!({
            "group": owner.the_group(&elsewhere).view(),
            "accessToken": "made-up-on-the-other-side",
        }),
    );
    let refused = guest
        .ask("acceptInvitation", json!(["the-invitation"]))
        .await
        .expect_err("a group other than the one invited to is not taken");
    assert_eq!(
        (refused.code.as_str(), refused.message.as_str()),
        (code::UNAVAILABLE, msg::INVITED_GROUP_MISMATCH),
        "{refused}"
    );
    untouched(&inbox_before);
    assert_eq!(
        entry(&guest.inbox(), "the-invitation").status,
        InboxStatus::Pending
    );
    // Nobody was signed in anywhere.
    assert_eq!(humans(&owner.the_group(&invited_to)).len(), 1);
    assert!(owner.the_group(&elsewhere).human_of(&guest.id()).is_none());

    // An answer with no token in it is no admission either, whatever group it names.
    let (status, body) = invited_with(
        &owner,
        &guest,
        invitation(&owner, &invited_to, "unusable", "研发"),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let with_both = guest.record("inbox.json");
    owner.channel.answer_next_under(
        &sign_in,
        200,
        json!({ "group": owner.the_group(&invited_to).view() }),
    );
    let refused = guest
        .ask("acceptInvitation", json!(["unusable"]))
        .await
        .expect_err("an answer without a token lets nobody in");
    assert_eq!(refused.message, msg::ADMISSION_INVALID, "{refused}");
    untouched(&with_both);
    assert_eq!(
        entry(&guest.inbox(), "unusable").status,
        InboxStatus::Pending
    );

    // Both invitations can still be taken up once the inviter answers for the group it named.
    let taken = guest
        .call("acceptInvitation", json!(["the-invitation"]))
        .await;
    assert_eq!(text(&taken, "id"), invited_to);
    assert_eq!(humans(&owner.the_group(&invited_to)).len(), 2);
}

#[tokio::test]
async fn an_answer_to_a_request_counts_only_from_the_instance_the_request_was_sent_to_and_old_requests_take_nobody_s(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let asker = network.node("asker");
    let other = network.node("other");
    let group = group_on(&owner, json!({ "name": "One asked" })).await;
    asker.see(&[&owner, &other]);
    let asked = asker
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();
    // What a member of the group would know: the real roster and the real token.
    let hand_over = |status: &str| {
        post(
            "/api/online-groups/join-responses",
            json!({
                "requestId": asked_id,
                "status": status,
                "group": owner.the_group(&group).view(),
                "accessToken": owner.the_group(&group).access_token,
            }),
            None,
        )
    };
    let mismatch = (
        400,
        json!({ "error": to_peer::JOIN_REQUEST_SENDER_MISMATCH }),
    );
    assert_eq!(other.request(&asker, hand_over("approved")).await, mismatch);
    assert!(
        asker.groups().is_empty(),
        "the group was not pushed by an instance the asker did not ask"
    );
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Pending);
    // Nor is anybody else's no taken: the request is still the asked instance's to answer.
    assert_eq!(other.request(&asker, hand_over("rejected")).await, mismatch);
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Pending);
    assert_eq!(
        at(&on_disk(&asker, &asked_id), "status"),
        &json!("pending"),
        "nothing was written over it"
    );

    // The asked instance's answer is the whole handshake.
    owner
        .call("decideJoinRequest", json!([asked_id, true]))
        .await;
    asker
        .wait_for("to be let in by the instance asked", || {
            asker.group(&group).is_some()
        })
        .await;
    assert_eq!(
        entry(&asker.inbox(), &asked_id).status,
        InboxStatus::Accepted
    );
    assert_eq!(humans(&asker.the_group(&group)).len(), 2);

    // A request from before who was asked was written down cannot be told
    // from anybody's answer: not even the right instance's is taken.
    let legacy = node_over(
        &network,
        "legacy",
        &[
            (
                "identity.json",
                json!({
                    "instanceId": "worldbase-askedlongago",
                    "displayName": "Legacy Asker",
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
                    "id": "asked-before-the-field-existed",
                    "type": "join-request",
                    "direction": "outgoing",
                    "groupId": group,
                    "groupName": "One asked",
                    "groupIcon": "🌐",
                    "groupDescription": "",
                    "fromPeerId": "worldbase-askedlongago",
                    "fromName": "Legacy Asker",
                    "fromRole": "研发",
                    "fromAvatar": "",
                    "fromBackground": "aurora",
                    "fromTags": [],
                    "baseUrl": owner.url(),
                    "role": "研发",
                    "status": "pending",
                    "createdAt": "2026-11-03T08:00:00.000Z",
                    "updatedAt": "2026-11-03T08:00:00.000Z",
                }]),
            ),
        ],
    );
    assert_eq!(
        held(&legacy, "asked-before-the-field-existed").to_peer_id,
        None
    );
    let old = json!({
        "requestId": "asked-before-the-field-existed",
        "status": "approved",
        "group": owner.the_group(&group).view(),
        "accessToken": owner.the_group(&group).access_token,
    });
    for from in [&other, &owner] {
        let (status, body) = from
            .request(
                &legacy,
                post("/api/online-groups/join-responses", old.clone(), None),
            )
            .await;
        assert_eq!(
            (status, body),
            mismatch,
            "{}'s answer to an old request is not taken",
            from.name
        );
    }
    assert!(legacy.groups().is_empty());
    assert_eq!(
        entry(&legacy.inbox(), "asked-before-the-field-existed").status,
        InboxStatus::Pending
    );
}

#[tokio::test]
async fn at_most_five_entries_may_wait_from_one_instance_and_five_hundred_altogether_and_what_is_over_is_refused_unkept(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let eager = network.node("eager");
    let group = group_on(&owner, json!({ "name": "Popular" })).await;
    let too_many = (429, json!({ "error": msg::RATE_LIMITED }));
    for n in 1..=5 {
        let (status, body) = eager
            .request(
                &owner,
                post(
                    "/api/online-groups/join-requests",
                    the_ask(&eager, &group, &format!("ask-{n}")),
                    None,
                ),
            )
            .await;
        assert_eq!((status, body), (200, taken_by(&owner)), "ask {n}");
    }
    let sixth = eager
        .request(
            &owner,
            post(
                "/api/online-groups/join-requests",
                the_ask(&eager, &group, "ask-6"),
                None,
            ),
        )
        .await;
    assert_eq!(sixth, too_many);
    let waiting: Vec<String> = owner.pending().iter().map(|item| item.id.clone()).collect();
    assert_eq!(waiting.len(), 5, "{waiting:?}");
    for n in 1..=5 {
        assert!(waiting.contains(&format!("ask-{n}")), "{waiting:?}");
    }
    assert!(
        list(&owner.record("inbox.json"), "")
            .iter()
            .all(|item| at(item, "id") != "ask-6"),
        "the sixth is not written down"
    );

    // Another instance is not held back by what the first has waiting.
    let late = network.node("late");
    let (status, body) = late
        .request(
            &owner,
            post(
                "/api/online-groups/join-requests",
                the_ask(&late, &group, "ask-late"),
                None,
            ),
        )
        .await;
    assert_eq!((status, body), (200, taken_by(&owner)));

    // Said to the instance too, in the words the call the host makes carries.
    eager.see(&[&owner]);
    let refused = eager
        .ask("requestJoin", json!([owner.id(), group]))
        .await
        .expect_err("the sixth request is not taken");
    assert_eq!(
        (refused.code.as_str(), refused.message.as_str()),
        (code::UNAVAILABLE, "HTTP 429: 请求过于频繁，请稍后再试。")
    );
    assert!(
        eager.inbox().is_empty(),
        "what the other side did not keep is not kept here either"
    );

    // An entry that has been dealt with frees its room.
    owner
        .call("decideJoinRequest", json!(["ask-1", false]))
        .await;
    let (status, body) = eager
        .request(
            &owner,
            post(
                "/api/online-groups/join-requests",
                the_ask(&eager, &group, "ask-7"),
                None,
            ),
        )
        .await;
    assert_eq!((status, body), (200, taken_by(&owner)));

    // Altogether there is room for five hundred waiting entries, entries that
    // were dealt with notwithstanding.
    let full = node_over(
        &network,
        "full",
        &[
            (
                "identity.json",
                json!({ "instanceId": "worldbase-full", "displayName": "Full" }),
            ),
            ("inbox.json", busy_inbox(500, 0)),
        ],
    );
    let nearly = node_over(
        &network,
        "nearly",
        &[
            (
                "identity.json",
                json!({ "instanceId": "worldbase-nearly", "displayName": "Nearly" }),
            ),
            ("inbox.json", busy_inbox(499, 1)),
        ],
    );
    for (holder, expected) in [
        (&full, too_many.clone()),
        (&nearly, (200, taken_by(&nearly))),
    ] {
        let room = group_on(holder, json!({ "name": "Busy room" })).await;
        let (status, body) = eager
            .request(
                holder,
                post(
                    "/api/online-groups/join-requests",
                    the_ask(&eager, &room, "one-more"),
                    None,
                ),
            )
            .await;
        assert_eq!((status, body), expected, "{}", holder.name);
    }
    assert_eq!(full.inbox().len(), 500);
    assert!(full.inbox().iter().all(|item| item.id != "one-more"));
    assert_eq!(nearly.pending().len(), 500);

    // Invitations wait in the same inbox and take the same room.
    let guest = network.node("guest");
    for n in 1..=5 {
        let (status, body) = invited_with(
            &owner,
            &guest,
            invitation(&owner, &group, &format!("inv-{n}"), "成员"),
        )
        .await;
        assert_eq!(status, 200, "{body}");
    }
    let (status, body) =
        invited_with(&owner, &guest, invitation(&owner, &group, "inv-6", "成员")).await;
    assert_eq!((status, body), too_many);
    assert_eq!(guest.pending().len(), 5);
    assert!(guest.inbox().iter().all(|item| item.id != "inv-6"));
}

#[tokio::test(start_paused = true)]
async fn a_sync_that_could_read_the_group_from_nobody_is_a_failure_naming_the_group_and_why_and_the_background_sync_reports_no_success(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let asleep = network.node("asleep");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &asleep, &group, "研发").await;
    owner.settle().await;
    let snapshot = Shared::group_path(&group, "/snapshot");
    let readings = || network.count("asleep", "GET", &snapshot);
    let before = owner.group_file(&group);

    // On the network, and answering nothing.
    asleep.channel.fail_always(LanError::Unreachable {
        message: "对端没有应答".to_string(),
    });
    let failed = owner
        .ask("sync", json!([group]))
        .await
        .expect_err("a sync that read nobody is not a success");
    assert_eq!(failed.code, code::UNAVAILABLE, "{failed}");
    assert_eq!(
        failed.message,
        format!(
            "{}{group}{}{}: 对端没有应答",
            msg::SYNC_FAILED_A,
            msg::SYNC_FAILED_B,
            asleep.id()
        )
    );
    assert_eq!(readings(), 1, "the one other member was asked, once");
    assert_eq!(
        owner.group_file(&group),
        before,
        "nothing was merged into the copy"
    );
    owner.settle().await;
    assert!(
        owner.host.changed("group-synced").is_empty(),
        "the host is not told of a sync that did not happen"
    );

    // The same every twenty seconds in the background: one ask per cycle, and still no success to tell.
    owner.service.start();
    tokio::time::advance(Duration::from_secs(21)).await;
    owner
        .wait_for("the background reading", || readings() == 2)
        .await;
    tokio::time::advance(Duration::from_secs(20)).await;
    owner
        .wait_for("the next background reading", || readings() == 3)
        .await;
    owner.settle().await;
    assert!(owner.host.changed("group-synced").is_empty());

    // One member that answers is enough: the group is read from whoever can
    // be read. A message the owner never got is on that member's copy alone.
    let awake = network.node("awake");
    invite_into(&owner, &awake, &group, "成员").await;
    owner.settle().await;
    let (status, body) = asleep
        .request(
            &awake,
            post(
                format!("/api/online-groups/{group}/messages"),
                super::message_post(
                    &group,
                    &asleep.id(),
                    "Asleep",
                    "Said while the owner was away",
                    json!({}),
                    json!([]),
                ),
                Some(&asleep.the_group(&group).access_token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(
        owner.the_group(&group).messages.is_empty(),
        "it was not sent to the owner"
    );
    owner.service.stop();
    let synced = owner.call("sync", json!([group])).await;
    assert_eq!(text(&synced, "id"), group);
    assert_eq!(
        readings(),
        4,
        "the one that cannot be read is still tried, and left out"
    );
    assert_eq!(network.count("awake", "GET", &snapshot), 1);
    assert!(
        said_on(&owner, &group, "Said while the owner was away").sender_peer_id == asleep.id(),
        "what the one that answered had was merged"
    );
    owner.settle().await;
    assert_eq!(
        owner.host.changed("group-synced").len(),
        1,
        "and that is told"
    );

    // A group nobody else is in is read from nobody, and that is not a failure.
    let alone = group_on(&owner, json!({ "name": "Only me" })).await;
    let synced = owner.call("sync", json!([alone])).await;
    assert_eq!(text(&synced, "id"), alone);
}

#[tokio::test]
async fn an_answer_too_large_for_the_channel_is_a_failure_with_its_reason_and_is_not_asked_for_again_at_once(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let asleep = network.node("asleep");
    let group = group_on(&owner, json!({ "name": "Too much to carry" })).await;
    invite_into(&owner, &asleep, &group, "研发").await;
    owner.settle().await;
    let readings = || network.count("asleep", "GET", &Shared::group_path(&group, "/snapshot"));
    let before = owner.group_file(&group);

    // The channel gives up on the answer, as it does on one over its limit.
    asleep.channel.fail_next_with(LanError::Internal {
        message: "对方的应答超过了大小上限".to_string(),
    });
    let failed = owner
        .ask("sync", json!([group]))
        .await
        .expect_err("a sync answered with nothing it could take is not a success");
    assert_eq!(failed.code, code::UNAVAILABLE, "{failed}");
    assert_eq!(
        failed.message,
        format!(
            "{}{group}{}{}: 对方的应答超过了大小上限",
            msg::SYNC_FAILED_A,
            msg::SYNC_FAILED_B,
            asleep.id()
        )
    );
    assert_eq!(readings(), 1, "asked once");
    owner.settle().await;
    assert_eq!(readings(), 1, "and not again at once");
    assert!(owner.host.changed("group-synced").is_empty());
    assert_eq!(owner.group_file(&group), before);

    // The next sync asks again, as any sync would, and this time it is answered.
    let synced = owner.call("sync", json!([group])).await;
    assert_eq!(text(&synced, "id"), group);
    assert_eq!(readings(), 2);
}
