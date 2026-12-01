//! Whose yes lets a person into a group, what an admin who stopped being one
//! leaves behind, and taking up an invitation to a group this instance is in
//! already.
//!
//! The scenarios of the second addendum about the join handshake, the
//! invitation credential, and one invitation too many.
//!
//! Every member shows the group, so a request to join can land on somebody
//! with no say in it. Whoever keeps the request names, in the answer, whose
//! yes or no settles it; from then on an answer counts coming from the
//! instance asked or from one it named, and from nobody else. The yes is the
//! whole handshake.
//!
//! The credential invitations are signed with is one that every admin holds a
//! copy of. When an admin stops being one, the owner's copy of the group gets
//! a new credential and every other copy drops the one it cached.

use std::sync::Arc;

use serde_json::{json, Value};
use worldbase_lan::channel::{api, PeerChannel, PeerRequest};

use super::addendum::{invitation, invited_with, on_disk};
use super::{
    at, group_on, held, humans, invite_into, keys_of, list, member_row, node_over, post, row, text,
};
use crate::error::code;
use crate::messages::{self as msg, to_peer};
use crate::service::Shared;
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{AccessRole, InboxStatus, InboxType};

/// What is answered to an answer coming from an instance that has no say in
/// the request it is about.
fn not_answerable() -> (u16, Value) {
    (
        400,
        json!({ "error": to_peer::JOIN_REQUEST_SENDER_MISMATCH }),
    )
}

/// The answer to a request as a member of the group would word it: the real
/// roster and the real token, so that who sent it is the only thing wrong with
/// it where it is not theirs to give.
fn hand_over(holder: &Node, group_id: &str, request_id: &str, status: &str) -> PeerRequest {
    let group = holder.the_group(group_id);
    post(
        "/api/online-groups/join-responses",
        json!({
            "requestId": request_id,
            "status": status,
            "group": group.view(),
            "accessToken": group.access_token,
        }),
        None,
    )
}

/// The body of a request to join as this build sends it, written here instead:
/// it asks to be let in as soon as it is approved.
fn an_ask(asker: &Node, group_id: &str, request_id: &str) -> Value {
    json!({
        "requestId": request_id,
        "groupId": group_id,
        "groupName": "Passed on",
        "requesterPeerId": asker.id(),
        "requesterName": "Eager",
        "requesterRole": "研发",
        "requestedRole": "研发",
        "baseUrl": asker.url(),
        "directJoin": true,
        "createdAt": crate::text::now_iso(),
    })
}

/// A group of the owner's with an admin and a plain member: three places a
/// request to join can land, one of them with no say in it.
struct Room {
    owner: Node,
    admin: Node,
    member: Node,
    /// Another plain member: in the group, with the real roster and the real
    /// token, and no say in who joins.
    bystander: Node,
    group: String,
}

/// Makes admins of `admins` on the owner's record, sure first that every
/// copy has every row: a role sent to an instance that has not been given the
/// member's row yet is refused there, and that copy hears of the role only
/// from its next roster read.
async fn made_admins(owner: &Node, group_id: &str, admins: &[&Node], everyone: &[&Node]) {
    owner.settle().await;
    for admin in admins {
        owner
            .call(
                "setMemberAccessRole",
                json!([group_id, admin.id(), "admin"]),
            )
            .await;
    }
    owner.settle().await;
    for holder in everyone {
        for admin in admins {
            assert_eq!(
                member_row(holder, group_id, &admin.id()).access_role,
                AccessRole::Admin,
                "as {} has it, of {}",
                holder.name,
                admin.name
            );
        }
    }
}

/// Makes that group.
async fn passed_on(network: &Arc<Network>) -> Room {
    let owner = network.node("owner");
    let admin = network.node("admin");
    let member = network.node("member");
    let bystander = network.node("bystander");
    let group = group_on(&owner, json!({ "name": "Passed on" })).await;
    let everyone = [&admin, &member, &bystander];
    for guest in everyone {
        invite_into(&owner, guest, &group, "成员").await;
    }
    made_admins(&owner, &group, &[&admin], &everyone).await;
    Room {
        owner,
        admin,
        member,
        bystander,
        group,
    }
}

#[tokio::test]
async fn a_request_passed_on_to_the_owner_is_answered_with_whose_yes_counts_and_that_yes_lets_the_asker_in_at_once(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let first = network.node("first");
    let second = network.node("second");
    let answers = "/api/online-groups/join-responses";
    let invitations = "/api/online-groups/invitations";
    let before = humans(&owner.the_group(&group)).len();

    // The first is let in by the owner's yes and the second by the admin's:
    // the list is the same, and it is whoever of them that says it.
    for (let_in, (asker, role, decider)) in [(&first, "研发", &owner), (&second, "测试", &admin)]
        .into_iter()
        .enumerate()
    {
        asker.see(&[&member]);
        let asked = asker
            .call("requestJoin", json!([member.id(), group, role]))
            .await;
        assert_eq!(text(&asked, "status"), "pending", "{asked}");
        let asked_id = text(&asked, "id").to_string();
        // Whose yes counts came from the owner, through the member: the owner
        // first and the admin after, and not the member, which has no say.
        let whose = [owner.id(), admin.id()];
        let mine = held(asker, &asked_id);
        assert_eq!(mine.to_peer_id.as_deref(), Some(member.id().as_str()));
        assert_eq!(mine.answerable_by.as_deref(), Some(whose.as_slice()));
        let written = on_disk(asker, &asked_id);
        assert_eq!(at(&written, "toPeerId"), &json!(member.id()));
        assert_eq!(at(&written, "answerableBy"), &json!(whose));
        // The owner and the admin each hold a copy saying the asker asked to
        // be let in on the spot. The member keeps none: the owner's answer was
        // its own.
        for holder in [&owner, &admin] {
            let copy = held(holder, &asked_id);
            assert_eq!(copy.status, InboxStatus::Pending, "{}", holder.name);
            assert_eq!(copy.direct_join, Some(true), "{}", holder.name);
        }
        assert!(member.inbox().iter().all(|item| item.id != asked_id));

        let answers_before = network.count(&asker.name, "POST", answers);
        decider
            .call("decideJoinRequest", json!([asked_id, true]))
            .await;
        // Let in on the strength of that yes alone: the group arrives with it,
        // with the role asked for, and nothing is left to accept.
        assert_eq!(held(asker, &asked_id).status, InboxStatus::Accepted);
        assert!(asker.pending().is_empty(), "{}", asker.name);
        let joined = asker.the_group(&group);
        assert_eq!(row(&joined, &asker.id()).role, role);
        assert_eq!(humans(&joined).len(), before + let_in + 1);
        assert_eq!(
            network.count(&asker.name, "POST", answers),
            answers_before + 1
        );
        assert_eq!(network.count(&asker.name, "POST", invitations), 0);

        // Whoever did not say yes has their copy closed, and what was written
        // down with the request is written down still.
        owner.settle().await;
        for holder in [&owner, &admin] {
            assert_eq!(
                held(holder, &asked_id).status,
                InboxStatus::Approved,
                "{}",
                holder.name
            );
        }
        let mine = held(asker, &asked_id);
        assert_eq!(mine.to_peer_id.as_deref(), Some(member.id().as_str()));
        assert_eq!(mine.answerable_by.as_deref(), Some(whose.as_slice()));
        assert_eq!(
            at(&on_disk(asker, &asked_id), "answerableBy"),
            &json!(whose)
        );
    }
    for holder in [&owner, &admin, &member] {
        assert_eq!(
            humans(&holder.the_group(&group)).len(),
            before + 2,
            "{}",
            holder.name
        );
    }
}

#[tokio::test]
async fn an_answer_from_anybody_but_the_instance_asked_and_those_it_named_puts_nobody_in_and_changes_nothing(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        bystander,
        group,
    } = passed_on(&network).await;
    let outsider = network.node("outsider");
    let asker = network.node("asker");
    asker.see(&[&member]);
    let asked = asker
        .call("requestJoin", json!([member.id(), group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();
    let written = asker.record("inbox.json");

    // Another member is in the group, and holds the real roster and the real
    // token. But it is neither the instance asked nor one that instance
    // named: it has no say, in either direction.
    for status in ["approved", "rejected"] {
        let answer = bystander
            .request(&asker, hand_over(&bystander, &group, &asked_id, status))
            .await;
        assert_eq!(answer, not_answerable(), "{status} from the bystander");
    }
    // Nor has anybody outside the group at all, with the very same words.
    let answer = outsider
        .request(&asker, hand_over(&bystander, &group, &asked_id, "approved"))
        .await;
    assert_eq!(answer, not_answerable());
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Pending);
    assert!(asker.groups().is_empty(), "nobody was let in");
    assert_eq!(asker.record("inbox.json"), written, "nothing was written");

    // The admin was named by the member: its no is taken like its yes.
    let answer = admin
        .request(&asker, hand_over(&admin, &group, &asked_id, "rejected"))
        .await;
    assert_eq!(answer, (200, json!({ "accepted": true })));
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Rejected);

    // A request from before anybody was named: only the instance it was sent
    // to is listened to, as it was then.
    let old = "asked-before-anybody-was-named";
    let legacy = node_over(
        &network,
        "legacy",
        &[
            (
                "identity.json",
                json!({
                    "instanceId": "worldbase-askedbefore",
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
                    "id": old,
                    "type": "join-request",
                    "direction": "outgoing",
                    "groupId": group,
                    "groupName": "Passed on",
                    "groupIcon": "🌐",
                    "groupDescription": "",
                    "fromPeerId": "worldbase-askedbefore",
                    "fromName": "Legacy Asker",
                    "fromRole": "研发",
                    "fromAvatar": "",
                    "fromBackground": "aurora",
                    "fromTags": [],
                    "baseUrl": owner.url(),
                    "toPeerId": owner.id(),
                    "role": "研发",
                    "status": "pending",
                    "createdAt": "2026-11-03T08:00:00.000Z",
                    "updatedAt": "2026-11-03T08:00:00.000Z",
                }]),
            ),
        ],
    );
    let mine = held(&legacy, old);
    assert_eq!(mine.to_peer_id.as_deref(), Some(owner.id().as_str()));
    assert_eq!(mine.answerable_by, None);
    for from in [&admin, &member, &bystander] {
        let answer = from
            .request(&legacy, hand_over(from, &group, old, "approved"))
            .await;
        assert_eq!(answer, not_answerable(), "{}", from.name);
    }
    assert!(legacy.groups().is_empty());
    let answer = owner
        .request(&legacy, hand_over(&owner, &group, old, "approved"))
        .await;
    assert_eq!(answer, (200, json!({ "accepted": true })));
    assert_eq!(held(&legacy, old).status, InboxStatus::Accepted);
    // The group as the owner has it, the new member's own row not in it yet.
    assert_eq!(humans(&legacy.the_group(&group)).len(), 4);
    assert!(legacy.the_group(&group).human_of(&legacy.id()).is_none());
}

#[tokio::test]
async fn an_invitation_is_the_yes_to_a_request_coming_from_the_instance_asked_or_one_it_named_and_from_anybody_else_only_an_invitation(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let asker = network.node("asker");
    let outsider = network.node("outsider");
    let later = network.node("later");
    let sign_in = Shared::group_path(&group, "/accept-invite");
    // How many times each instance has been asked to sign somebody in.
    let signed_in = |name: &str| network.count(name, "POST", &sign_in);
    asker.see(&[&member]);
    let asked = asker
        .call("requestJoin", json!([member.id(), group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();

    // An invitation from an instance that is neither the one asked nor one it
    // named is an invitation like any other, whatever it says. The request
    // goes on waiting, and nobody is asked to sign anybody in.
    let mut made_up = invitation(&owner, &group, "not-the-answer", "研发");
    made_up["inviterPeerId"] = json!(outsider.id());
    made_up["baseUrl"] = json!(outsider.url());
    made_up["inviteToken"] = json!("made-up");
    let (by_owner, by_admin, by_outsider) = (
        signed_in("owner"),
        signed_in("admin"),
        signed_in("outsider"),
    );
    assert_eq!(
        invited_with(&outsider, &asker, made_up).await,
        (200, json!({ "accepted": true }))
    );
    assert_eq!(held(&asker, "not-the-answer").status, InboxStatus::Pending);
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Pending);
    assert!(asker.group(&group).is_none());
    asker.settle().await;
    assert_eq!(
        (
            signed_in("owner"),
            signed_in("admin"),
            signed_in("outsider")
        ),
        (by_owner, by_admin, by_outsider),
        "nobody was asked to sign anybody in"
    );

    // The owner says yes. The group, handed over with the yes, does not
    // arrive; the invitation sent in its place does, and is the answer all the
    // same: the asker is signed in without anything being accepted by hand.
    asker
        .channel
        .drop_next_under("/api/online-groups/join-responses");
    owner
        .call("decideJoinRequest", json!([asked_id, true]))
        .await;
    asker
        .wait_for("to be let in by the owner's invitation", || {
            asker.group(&group).is_some()
        })
        .await;
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Accepted);
    assert_eq!(row(&asker.the_group(&group), &asker.id()).role, "研发");
    assert_eq!(signed_in("owner"), by_owner + 1);
    assert_eq!(signed_in("outsider"), by_outsider);

    // The admin was named too, and has not held the credential until now: it
    // reads it off the owner for the invitation, which lets the asker in at
    // the admin's.
    later.see(&[&member]);
    let asked = later
        .call("requestJoin", json!([member.id(), group, "测试"]))
        .await;
    let later_id = text(&asked, "id").to_string();
    later
        .channel
        .drop_next_under("/api/online-groups/join-responses");
    admin
        .call("decideJoinRequest", json!([later_id, true]))
        .await;
    later
        .wait_for("to be let in by the admin's invitation", || {
            later.group(&group).is_some()
        })
        .await;
    assert_eq!(held(&later, &later_id).status, InboxStatus::Accepted);
    assert_eq!(row(&later.the_group(&group), &later.id()).role, "测试");
    assert_eq!(signed_in("admin"), by_admin + 1);
    assert_eq!(signed_in("outsider"), by_outsider);
    owner.settle().await;
    assert_eq!(humans(&owner.the_group(&group)).len(), 6);
}

#[tokio::test]
async fn a_member_that_cannot_pass_a_request_on_answers_with_whose_say_counts_and_that_say_lets_the_asker_in(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let asker = network.node("asker");
    let late = network.node("late");
    asker.see(&[&member]);
    late.see(&[&member]);
    let whose = json!([owner.id(), admin.id()]);
    owner.channel.go_offline();

    // The owner is away, so the member cannot pass the request on. It keeps
    // the request, and answers with the owner's list as its own: the owner in
    // it though out of reach, and the member not in it, having no say.
    let (status, body) = asker
        .request(
            &member,
            post(
                "/api/online-groups/join-requests",
                an_ask(&asker, &group, "eager-asks"),
                None,
            ),
        )
        .await;
    assert_eq!(
        (status, body),
        (200, json!({ "accepted": true, "answerableBy": whose }))
    );
    assert_eq!(held(&member, "eager-asks").status, InboxStatus::Pending);
    assert_eq!(held(&member, "eager-asks").direct_join, Some(true));
    admin
        .wait_for("its copy of the request", || {
            admin
                .inbox()
                .iter()
                .any(|item| item.id == "eager-asks" && item.status == InboxStatus::Pending)
        })
        .await;
    assert!(owner.inbox().iter().all(|item| item.id != "eager-asks"));

    // Asked the way the window asks, the same list is written down with the
    // request.
    let asked = asker
        .call("requestJoin", json!([member.id(), group, "研发"]))
        .await;
    assert_eq!(text(&asked, "status"), "pending", "{asked}");
    let asked_id = text(&asked, "id").to_string();
    let mine = held(&asker, &asked_id);
    assert_eq!(mine.to_peer_id.as_deref(), Some(member.id().as_str()));
    assert_eq!(
        mine.answerable_by.as_deref(),
        Some([owner.id(), admin.id()].as_slice())
    );
    assert_eq!(held(&member, &asked_id).status, InboxStatus::Pending);
    assert!(owner.inbox().iter().all(|item| item.id != asked_id));
    admin
        .wait_for("its copy of the request", || {
            admin.inbox().iter().any(|item| item.id == asked_id)
        })
        .await;

    // The admin's yes settles it, the owner away or not.
    admin
        .call("decideJoinRequest", json!([asked_id, true]))
        .await;
    assert_eq!(held(&asker, &asked_id).status, InboxStatus::Accepted);
    assert!(asker.the_group(&group).human_of(&asker.id()).is_some());

    // An instance on the version before this one says nothing of whose say
    // counts. Only its own is taken afterwards, as before: an admin's yes is
    // not, and the owner's is not.
    member.channel.answer_next_under(
        "/api/online-groups/join-requests",
        200,
        json!({ "accepted": true }),
    );
    let asked = late
        .call("requestJoin", json!([member.id(), group, "研发"]))
        .await;
    assert_eq!(text(&asked, "status"), "pending", "{asked}");
    let old_id = text(&asked, "id").to_string();
    let mine = held(&late, &old_id);
    assert_eq!(mine.to_peer_id.as_deref(), Some(member.id().as_str()));
    assert_eq!(mine.answerable_by, None);
    for from in [&admin, &owner] {
        let answer = from
            .request(&late, hand_over(from, &group, &old_id, "approved"))
            .await;
        assert_eq!(answer, not_answerable(), "{}", from.name);
    }
    assert_eq!(held(&late, &old_id).status, InboxStatus::Pending);
    assert!(late.groups().is_empty());
    let answer = member
        .request(&late, hand_over(&member, &group, &old_id, "approved"))
        .await;
    // Only the one asked: its word, though it could not have said it through
    // the calls the host makes, is taken as before, roster and all.
    assert_eq!(answer, (200, json!({ "accepted": true })));
    assert_eq!(held(&late, &old_id).status, InboxStatus::Accepted);
    assert!(late.group(&group).is_some());
}

/// The code of a node's own certificate, as the channel works it out.
fn own_code(node: &Node) -> String {
    api::safety_code(&node.channel.identity().fingerprint)
}

/// A request to join that `from` says a member passed on, about `requester`:
/// sent by that member, as a build that passes requests on would word it, and
/// with no code unless the caller puts one in.
fn a_pass(from: &Node, requester: &str, group_id: &str, request_id: &str) -> Value {
    let mut passed = an_ask(from, group_id, request_id);
    passed["requesterPeerId"] = json!(requester);
    passed["forwardedBy"] = json!(from.id());
    passed
}

/// Sends a passed-on request to a decider, as `from`.
async fn passed_to(from: &Node, decider: &Node, body: Value) -> (u16, Value) {
    from.request(
        decider,
        post("/api/online-groups/join-requests", body, None),
    )
    .await
}

/// What the owner and the admin hold of a request that came through the
/// member: the owner's copy was passed on by the member, and the admin's came
/// on from there through the owner. Both are about the requester, both carry
/// the same code, `code`, and each names the instance it came from.
fn copies_through_the_member(
    owner: &Node,
    admin: &Node,
    member: &Node,
    id: &str,
    code: Option<&str>,
) {
    let (owner_id, member_id) = (owner.id(), member.id());
    let on_the_owner = held(owner, id);
    assert_eq!(
        (
            on_the_owner.from_safety_code.as_deref(),
            on_the_owner.forwarded_by.as_deref()
        ),
        (code, Some(member_id.as_str())),
        "the owner's copy of {id}"
    );
    let on_the_admin = held(admin, id);
    assert_eq!(
        (
            on_the_admin.from_safety_code.as_deref(),
            on_the_admin.forwarded_by.as_deref()
        ),
        (code, Some(owner_id.as_str())),
        "the admin's copy of {id}"
    );
}

#[tokio::test]
async fn a_request_passed_on_by_a_member_carries_the_askers_own_code_as_that_member_relays_it_and_names_the_member(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let asker = network.node("asker");
    // The owner has met the asker, and has not said it knows the device.
    owner
        .channel
        .mark(&asker.id(), Some(api::Freshness::NewDevice));
    asker.see(&[&member, &owner]);
    let asked = asker
        .call("requestJoin", json!([member.id(), group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();
    let code = own_code(&asker);

    // Both copies are about the asker, and neither came from the asker. They
    // carry the asker's own code, as it was relayed, and each names the
    // instance it came from: a relay, to be read as that instance's word
    // about the asker and not as a code this instance saw for itself.
    assert_eq!(held(&owner, &asked_id).from_peer_id, asker.id());
    assert_eq!(held(&admin, &asked_id).from_peer_id, asker.id());
    copies_through_the_member(&owner, &admin, &member, &asked_id, Some(&code));
    // As written on both, and with a row for whoever each says passed it on,
    // so there is a name to show.
    for (holder, passer) in [(&owner, &member), (&admin, &owner)] {
        let written = on_disk(holder, &asked_id);
        assert_eq!(at(&written, "fromSafetyCode"), &json!(code));
        assert_eq!(at(&written, "forwardedBy"), &json!(passer.id()));
        let roster = holder.the_group(&group);
        let row = roster
            .human_of(&passer.id())
            .expect("the row of whoever passed it on");
        assert!(!row.peer_name.is_empty(), "{}", holder.name);
    }
    // The window is told the same, and the mark is read all the same: the
    // asker's, since the entry is about the asker.
    let state = owner.state().await;
    let shown = list(&state, "inbox")
        .iter()
        .find(|item| at(item, "id") == asked_id.as_str())
        .expect("the owner shows the request");
    assert_eq!(at(shown, "forwardedBy"), &json!(member.id()));
    assert_eq!(at(shown, "fromSafetyCode"), &json!(code));
    assert_eq!(at(shown, "fromFreshness"), &json!("newDevice"));
    // The member passed it on and kept nothing of its own.
    assert!(member.inbox().iter().all(|item| item.id != asked_id));
    // What the asker sent has neither.
    let mine = held(&asker, &asked_id);
    assert_eq!(mine.from_safety_code, None);
    assert_eq!(mine.forwarded_by, None);

    // Asked straight out, the same request carries the asker's own code and
    // names nobody as having passed it on.
    let asked = asker
        .call("requestJoin", json!([owner.id(), group, "研发"]))
        .await;
    let straight = text(&asked, "id").to_string();
    let straight_entry = held(&owner, &straight);
    assert_eq!(
        straight_entry.from_safety_code.as_deref(),
        Some(code.as_str())
    );
    assert_eq!(straight_entry.forwarded_by, None);
    let written = on_disk(&owner, &straight);
    assert_eq!(at(&written, "fromSafetyCode"), &json!(code));
    assert!(!keys_of(&written).contains(&"forwardedBy"), "{written}");
}

#[tokio::test]
async fn a_code_written_into_a_request_by_its_own_requester_is_never_the_one_kept_or_passed_on() {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let asker = network.node("asker");
    asker.see(&[&member, &owner]);
    let code = own_code(&asker);
    let made_up = "WWWW XXXX YYYY";

    // Through the member. The channel certified the asker to the member, and
    // what the member passes on is that code: the one in the body is dropped
    // there, and both copies that come of it hold the asker's own.
    let mut passed = an_ask(&asker, &group, "made-up-via-member");
    passed["requesterSafetyCode"] = json!(made_up);
    let (status, body) = asker
        .request(
            &member,
            post("/api/online-groups/join-requests", passed, None),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    copies_through_the_member(&owner, &admin, &member, "made-up-via-member", Some(&code));

    // Straight to the owner. The owner's copy has the certified code, and the
    // copy the owner passes to the admin carries the same one and names the
    // owner: not what the body said, which would have gone to the admin as
    // the asker's code on the owner's word.
    let mut straight = an_ask(&asker, &group, "made-up-straight");
    straight["requesterSafetyCode"] = json!(made_up);
    let (status, body) = asker
        .request(
            &owner,
            post("/api/online-groups/join-requests", straight, None),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let kept = held(&owner, "made-up-straight");
    assert_eq!(kept.from_safety_code.as_deref(), Some(code.as_str()));
    assert_eq!(kept.forwarded_by, None);
    let copy = held(&admin, "made-up-straight");
    assert_eq!(copy.from_safety_code.as_deref(), Some(code.as_str()));
    assert_eq!(copy.forwarded_by.as_deref(), Some(owner.id().as_str()));
}

#[tokio::test]
async fn a_request_passed_on_by_a_member_on_a_build_that_passed_no_code_names_the_member_and_carries_none(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let stranger = network.node("stranger");

    // No code at all, as the build before this one passed a request on: the
    // copy says who passed it, and says nothing of a code.
    let (status, body) = passed_to(
        &member,
        &owner,
        a_pass(&member, &stranger.id(), &group, "passed-without-code"),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    copies_through_the_member(&owner, &admin, &member, "passed-without-code", None);
    for (holder, passer) in [(&owner, &member), (&admin, &owner)] {
        let written = on_disk(holder, "passed-without-code");
        assert!(!keys_of(&written).contains(&"fromSafetyCode"), "{written}");
        assert_eq!(at(&written, "forwardedBy"), &json!(passer.id()));
    }

    // A relayed code that is no code at all is left out the same way.
    let said_to_be_codes = [json!(""), json!("   "), json!(7), json!(["ABCD EFGH IJKL"])];
    for (n, said) in said_to_be_codes.into_iter().enumerate() {
        let id = format!("passed-with-no-code-{n}");
        let mut passed = a_pass(&member, &stranger.id(), &group, &id);
        passed["requesterSafetyCode"] = said;
        let (status, body) = passed_to(&member, &owner, passed).await;
        assert_eq!(status, 200, "{body}");
        copies_through_the_member(&owner, &admin, &member, &id, None);
    }
}

#[tokio::test]
async fn a_plain_member_can_have_at_most_five_requests_waiting_on_the_deciders_whatever_requesters_it_names_and_the_room_taken_is_its_own(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;
    let stranger = network.node("stranger");
    let too_many = (429, json!({ "error": msg::RATE_LIMITED }));

    // The member itself, on a build that lets it write what it likes: six
    // requests, every one said to be the stranger's. The owner has not heard
    // from the stranger at all; the member has, six times.
    for n in 1..=6 {
        let passed = a_pass(&member, &stranger.id(), &group, &format!("passed-{n}"));
        let (status, body) = passed_to(&member, &owner, passed).await;
        if n < 6 {
            assert_eq!(status, 200, "{body}");
        } else {
            assert_eq!((status, body), too_many);
        }
    }
    // Five wait on the owner, passed on by the member, and the copies the
    // owner sent on wait on the admin. All are said to be the stranger's.
    for (holder, passer) in [(&owner, &member), (&admin, &owner)] {
        let mut waiting: Vec<String> = holder
            .pending()
            .iter()
            .filter(|item| item.forwarded_by.as_deref() == Some(passer.id().as_str()))
            .map(|item| item.id.clone())
            .collect();
        waiting.sort();
        assert_eq!(
            waiting,
            ["passed-1", "passed-2", "passed-3", "passed-4", "passed-5"],
            "{}",
            holder.name
        );
        assert!(
            holder
                .pending()
                .iter()
                .filter(|item| item.forwarded_by.is_some())
                .all(|item| item.from_peer_id == stranger.id()),
            "{}",
            holder.name
        );
        assert!(holder.inbox().iter().all(|item| item.id != "passed-6"));
    }

    // The room taken is the member's, and not the stranger's for being
    // named: the stranger's own request is taken.
    let (status, body) = stranger
        .request(
            &owner,
            post(
                "/api/online-groups/join-requests",
                an_ask(&stranger, &group, "stranger-asks"),
                None,
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(held(&owner, "stranger-asks").forwarded_by, None);
    // While the member's is still full, whoever else it names.
    let (status, body) = passed_to(
        &member,
        &owner,
        a_pass(&member, "worldbase-nobody", &group, "passed-about-nobody"),
    )
    .await;
    assert_eq!((status, body), too_many);

    // Dealt with, the room comes back: one of the five is turned down, and a
    // sixth passed-on request is taken.
    owner
        .call("decideJoinRequest", json!(["passed-1", false]))
        .await;
    let (status, body) = passed_to(
        &member,
        &owner,
        a_pass(
            &member,
            "worldbase-nobody",
            &group,
            "passed-after-room-came-back",
        ),
    )
    .await;
    assert_eq!(status, 200, "{body}");
}

#[tokio::test]
async fn a_sixth_asker_through_a_member_is_told_no_more_by_that_member_and_nothing_of_it_is_kept_anywhere(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        member,
        group,
        ..
    } = passed_on(&network).await;

    // Five askers ask the member, which passes each on to the owner, and the
    // owner sends each copy on to the admin: both hold the asker's own code.
    for n in 1..=6 {
        let asker = network.node(&format!("asker-{n}"));
        asker.see(&[&member]);
        let code = own_code(&asker);
        let asked = asker
            .ask("requestJoin", json!([member.id(), group, "研发"]))
            .await;
        if n < 6 {
            let asked = asked.expect("taken");
            let id = text(&asked, "id").to_string();
            copies_through_the_member(&owner, &admin, &member, &id, Some(&code));
            continue;
        }
        // The sixth: the owner's refusal, in the owner's words, is the
        // asker's answer. The member does not keep it and send it round to
        // the admins, which would be around the owner's no.
        let refused = asked.expect_err("the sixth request is not taken");
        assert_eq!(
            (refused.code.as_str(), refused.message.as_str()),
            (code::UNAVAILABLE, "HTTP 429: 请求过于频繁，请稍后再试。")
        );
        assert!(
            asker.inbox().is_empty(),
            "what the other side did not keep is not kept here either"
        );
    }
    // The member held no request at any point: each was the owner's to keep,
    // and the sixth was nobody's.
    let kept: Vec<String> = member
        .inbox()
        .iter()
        .filter(|item| item.r#type == InboxType::JoinRequest)
        .map(|item| item.id.clone())
        .collect();
    assert!(kept.is_empty(), "the member kept {kept:?}");
    for holder in [&owner, &admin] {
        let waiting = holder.pending();
        let passed_on: Vec<&str> = waiting
            .iter()
            .filter(|item| item.forwarded_by.is_some())
            .map(|item| item.from_peer_id.as_str())
            .collect();
        assert_eq!(passed_on.len(), 5, "{}", holder.name);
        let askers: std::collections::HashSet<&str> = passed_on.iter().copied().collect();
        assert_eq!(askers.len(), 5, "each about another asker, {}", holder.name);
    }
    // Nothing reached the admin round the owner's back: every copy there came
    // from the owner, none from the member.
    assert!(admin
        .pending()
        .iter()
        .all(|item| item.forwarded_by.as_deref() == Some(owner.id().as_str())));
}

#[tokio::test]
async fn requests_the_owner_passes_on_to_the_admin_are_counted_against_each_asker_so_a_sixth_is_taken(
) {
    let network = Network::new();
    let Room {
        owner,
        admin,
        group,
        ..
    } = passed_on(&network).await;

    // Six askers ask the owner straight out. The owner's copy came from the
    // asker; the admin's came through the owner, with the same code and the
    // owner named, and the sixth is taken on both sides: the owner is trusted
    // with who asks, and each asker has one waiting.
    for n in 1..=6 {
        let asker = network.node(&format!("asker-{n}"));
        asker.see(&[&owner]);
        let code = own_code(&asker);
        let asked = asker
            .call("requestJoin", json!([owner.id(), group, "研发"]))
            .await;
        let id = text(&asked, "id").to_string();
        assert_eq!(held(&owner, &id).forwarded_by, None);
        let copy = held(&admin, &id);
        assert_eq!(
            (
                copy.from_safety_code.as_deref(),
                copy.forwarded_by.as_deref()
            ),
            (Some(code.as_str()), Some(owner.id().as_str())),
            "asker {n}"
        );
    }
    assert_eq!(owner.pending().len(), 6);
    assert_eq!(admin.pending().len(), 6);
    // The owner has a row on the admin's copy, so the name of who passed them
    // on is there.
    assert!(admin.the_group(&group).human_of(&owner.id()).is_some());
}

/// A group of the owner's with two admins and three plain members. Each admin
/// has invited once since being made one, so each holds the invitation
/// credential; `invited` and `later` each have an invitation waiting that was
/// signed with it.
struct Admins {
    owner: Node,
    /// An admin that stays one.
    stays: Node,
    /// An admin that stops being one.
    goes: Node,
    plain: Node,
    spare: Node,
    brief: Node,
    /// Invited by `goes`.
    invited: Node,
    /// Invited by `stays`.
    later: Node,
    group: String,
}

/// The invitation credential on an instance's copy of a group, as it is on
/// the disk.
fn credential(node: &Node, group_id: &str) -> String {
    text(&node.group_file(group_id), "inviteToken").to_string()
}

/// The id of the invitation `from` sent `to` that is still waiting. Fails the
/// test where there is none.
#[track_caller]
fn invitation_from(to: &Node, from: &Node) -> String {
    let inbox = to.inbox();
    inbox
        .iter()
        .find(|item| {
            item.r#type == InboxType::Invitation
                && item.status == InboxStatus::Pending
                && item.from_peer_id == from.id()
        })
        .map(|item| item.id.clone())
        .unwrap_or_else(|| panic!("{} has no invitation waiting from {}", to.name, from.name))
}

/// Makes that group.
async fn with_admins(network: &Arc<Network>) -> Admins {
    let owner = network.node("owner");
    let stays = network.node("stays");
    let goes = network.node("goes");
    let plain = network.node("plain");
    let spare = network.node("spare");
    let brief = network.node("brief");
    let invited = network.node("invited");
    let later = network.node("later");
    let group = group_on(&owner, json!({ "name": "Two admins" })).await;
    let members = [&stays, &goes, &plain, &spare, &brief];
    for guest in members {
        invite_into(&owner, guest, &group, "成员").await;
    }
    made_admins(&owner, &group, &[&goes, &stays], &members).await;
    // An admin's copy reads the credential off the owner the first time it is
    // needed, and keeps it from then on.
    for (admin, guest) in [(&goes, &invited), (&stays, &later)] {
        admin.see(&[guest]);
        let sent = admin
            .call("invite", json!([group, [guest.id()], "成员"]))
            .await;
        assert_eq!(at(&sent, "errors"), &json!([]), "{sent}");
    }
    owner.settle().await;
    Admins {
        owner,
        stays,
        goes,
        plain,
        spare,
        brief,
        invited,
        later,
        group,
    }
}

impl Admins {
    /// Takes a member's row out on the owner's record and tells the rest of
    /// the group. The owner has no call of its own for that: what takes a row
    /// out on every copy is the handler each instance has, which the owner
    /// uses to take back an admission that did not go through.
    async fn taken_out(&self, node: &Node) {
        let member_id = member_row(&self.owner, &self.group, &node.id()).id;
        let token = self.owner.the_group(&self.group).access_token;
        let (status, body) = self
            .owner
            .request(
                &self.owner,
                post(
                    Shared::group_path(&self.group, "/members/remove"),
                    json!({ "memberId": member_id }),
                    Some(&token),
                ),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        let record = self.owner.the_group(&self.group);
        self.owner
            .service
            .shared
            .broadcast_member_removal(&record, &member_id)
            .await;
    }

    /// What holds however an admin came to stop being one, on every copy that
    /// is told of it: the owner's copy has a new credential, the other admin's
    /// copy dropped the one it cached, and the one signed with the old
    /// credential lets nobody in at either of them. `before` is the credential
    /// the admin held and `invitation` one it signed with it.
    async fn the_credential_went_with_it(&self, before: &str, invitation: &str, newcomer: &Node) {
        let after = credential(&self.owner, &self.group);
        assert!(
            !after.is_empty() && after != before,
            "the owner's copy has a new credential, not {after:?}"
        );
        assert_eq!(
            credential(&self.stays, &self.group),
            "",
            "the other admin's copy dropped the one it cached"
        );
        // The old credential lets nobody in, neither at the owner nor at the
        // admin that stayed.
        let with_old = json!({
            "invitationId": invitation,
            "inviteToken": before,
            "peerId": self.invited.id(),
            "displayName": "Invited",
            "role": "成员",
            "baseUrl": self.invited.url(),
        });
        for asked in [&self.owner, &self.stays] {
            let answer = self
                .invited
                .request(
                    asked,
                    post(
                        Shared::group_path(&self.group, "/accept-invite"),
                        with_old.clone(),
                        None,
                    ),
                )
                .await;
            assert_eq!(
                answer,
                (400, json!({ "error": to_peer::INVITE_TOKEN_INVALID })),
                "{}",
                asked.name
            );
        }
        assert!(self
            .owner
            .the_group(&self.group)
            .human_of(&self.invited.id())
            .is_none());

        // The next invitation the admin that stayed sends carries the new
        // one, read off the owner.
        self.stays.see(&[newcomer]);
        let sent = self
            .stays
            .call("invite", json!([self.group, [newcomer.id()], "成员"]))
            .await;
        assert_eq!(at(&sent, "errors"), &json!([]), "{sent}");
        assert_eq!(credential(&self.stays, &self.group), after);
        let fresh = invitation_from(newcomer, &self.stays);
        assert_eq!(
            held(newcomer, &fresh).invite_token.as_deref(),
            Some(after.as_str())
        );
    }

    /// The invitation an admin sent before it stopped being one lets the
    /// invitee in nowhere now that the instance that sent it has dropped what
    /// it would have honoured it with: taking it up is refused there with
    /// `said`, and it stays waiting.
    async fn the_invitation_is_worth_nothing_where_sent(&self, invitation: &str, said: &str) {
        let refused = self
            .invited
            .ask("acceptInvitation", json!([invitation]))
            .await
            .expect_err("the invitation is worth nothing now");
        assert_eq!(
            (refused.code.as_str(), refused.message.as_str()),
            (code::UNAVAILABLE, said)
        );
        assert!(self.invited.group(&self.group).is_none());
        assert_eq!(held(&self.invited, invitation).status, InboxStatus::Pending);
    }

    /// The credential is the same on every copy that holds one: nothing
    /// happened that need change it.
    fn the_credential_stayed(&self, token: &str) {
        for node in [&self.owner, &self.stays, &self.goes] {
            assert_eq!(credential(node, &self.group), token, "{}", node.name);
        }
    }
}

#[tokio::test]
async fn an_admin_that_is_demoted_takes_the_invitation_credential_with_it() {
    let network = Network::new();
    let admins = with_admins(&network).await;
    let first = credential(&admins.owner, &admins.group);
    let invitation = invitation_from(&admins.invited, &admins.goes);
    assert!(!first.is_empty());
    // Both admins hold it, nobody else does, and the invitation waiting was
    // signed with it.
    admins.the_credential_stayed(&first);
    assert_eq!(credential(&admins.plain, &admins.group), "");
    assert_eq!(
        held(&admins.invited, &invitation).invite_token.as_deref(),
        Some(first.as_str())
    );

    admins
        .owner
        .call(
            "setMemberAccessRole",
            json!([admins.group, admins.goes.id(), "member"]),
        )
        .await;
    assert_eq!(
        member_row(&admins.goes, &admins.group, &admins.goes.id()).access_role,
        AccessRole::Member
    );
    admins.owner.settle().await;
    let newcomer = network.node("newcomer");
    admins
        .the_credential_went_with_it(&first, &invitation, &newcomer)
        .await;
    // The invitation it sent before lets nobody in where it says to go, and
    // it has nothing left to invite anybody with.
    admins
        .the_invitation_is_worth_nothing_where_sent(
            &invitation,
            &format!("HTTP 400: {}", to_peer::INVITE_TOKEN_INVALID),
        )
        .await;
    assert_eq!(credential(&admins.goes, &admins.group), "");
    assert_eq!(
        admins
            .goes
            .refused(
                "invite",
                json!([admins.group, [admins.plain.id()]]),
                msg::ADMINS_ONLY
            )
            .await,
        code::FORBIDDEN
    );
}

#[tokio::test]
async fn an_admin_taken_out_of_the_group_takes_the_invitation_credential_with_it_from_every_copy_that_hears_of_it(
) {
    let network = Network::new();
    let admins = with_admins(&network).await;
    let first = credential(&admins.owner, &admins.group);
    let invitation = invitation_from(&admins.invited, &admins.goes);

    admins.taken_out(&admins.goes).await;
    admins.owner.settle().await;
    assert!(admins
        .stays
        .the_group(&admins.group)
        .human_of(&admins.goes.id())
        .is_none());
    admins
        .the_credential_went_with_it(&first, &invitation, &network.node("newcomer"))
        .await;

    // The instance taken out is told at the address its row had, which the
    // telling to the rest cannot use since the row is gone from the record
    // that is sent from: it keeps its copy under `archive/` and lets go of
    // the group, and the credential went with the copy.
    assert!(admins.goes.group(&admins.group).is_none());
    assert!(
        admins
            .goes
            .dir
            .join("archive")
            .join(format!("{}.json", admins.group))
            .is_file(),
        "the copy it held is kept under archive/"
    );
    assert_eq!(admins.goes.host.changed("group-left").len(), 1);
    // The invitation it sent goes nowhere now: where it says to go there is
    // no group any more, let alone one that would honour it.
    admins
        .the_invitation_is_worth_nothing_where_sent(
            &invitation,
            &format!("HTTP 404: {}", to_peer::GROUP_NOT_FOUND),
        )
        .await;
}

#[tokio::test]
async fn an_admin_leaving_the_group_takes_the_invitation_credential_with_it() {
    let network = Network::new();
    let admins = with_admins(&network).await;
    let first = credential(&admins.owner, &admins.group);
    let invitation = invitation_from(&admins.invited, &admins.goes);

    admins.goes.call("leave", json!([admins.group])).await;
    assert!(admins.goes.group(&admins.group).is_none());
    assert!(admins
        .stays
        .the_group(&admins.group)
        .human_of(&admins.goes.id())
        .is_none());
    admins
        .the_credential_went_with_it(&first, &invitation, &network.node("newcomer"))
        .await;
    // Where the invitation says to go there is no group any more, let alone
    // one that would honour it.
    admins
        .the_invitation_is_worth_nothing_where_sent(
            &invitation,
            &format!("HTTP 404: {}", to_peer::GROUP_NOT_FOUND),
        )
        .await;
}

#[tokio::test]
async fn an_admin_that_hears_of_losing_the_role_from_a_roster_read_takes_the_invitation_credential_with_it(
) {
    let network = Network::new();
    let admins = with_admins(&network).await;
    let first = credential(&admins.owner, &admins.group);
    let invitation = invitation_from(&admins.invited, &admins.goes);

    // Both admins are away when the owner demotes one of them, so nothing
    // reaches them: each holds what it held.
    admins.goes.channel.go_offline();
    admins.stays.channel.go_offline();
    admins
        .owner
        .call(
            "setMemberAccessRole",
            json!([admins.group, admins.goes.id(), "member"]),
        )
        .await;
    assert_eq!(credential(&admins.goes, &admins.group), first);
    assert_eq!(credential(&admins.stays, &admins.group), first);

    // Reading the group again brings the role, and with it the end of the
    // credential on every copy that reads it.
    admins.goes.channel.come_online();
    admins.stays.channel.come_online();
    admins.goes.call("sync", json!([admins.group])).await;
    admins.stays.call("sync", json!([admins.group])).await;
    assert_eq!(
        member_row(&admins.goes, &admins.group, &admins.goes.id()).access_role,
        AccessRole::Member
    );
    assert_eq!(credential(&admins.goes, &admins.group), "");
    admins
        .the_credential_went_with_it(&first, &invitation, &network.node("newcomer"))
        .await;
    admins
        .the_invitation_is_worth_nothing_where_sent(
            &invitation,
            &format!("HTTP 400: {}", to_peer::INVITE_TOKEN_INVALID),
        )
        .await;
}

#[tokio::test]
async fn a_plain_member_leaving_or_being_taken_out_and_another_admin_being_made_leave_the_credential_alone(
) {
    let network = Network::new();
    let admins = with_admins(&network).await;
    let first = credential(&admins.owner, &admins.group);
    let invitation = invitation_from(&admins.invited, &admins.goes);
    let from_stays = invitation_from(&admins.later, &admins.stays);

    admins.plain.call("leave", json!([admins.group])).await;
    admins.the_credential_stayed(&first);

    admins.taken_out(&admins.brief).await;
    admins.owner.settle().await;
    admins.the_credential_stayed(&first);

    // One more admin: its copy reads the credential off the owner the first
    // time it needs one, and it is the same one.
    admins
        .owner
        .call(
            "setMemberAccessRole",
            json!([admins.group, admins.spare.id(), "admin"]),
        )
        .await;
    admins.owner.settle().await;
    admins.the_credential_stayed(&first);
    assert_eq!(credential(&admins.spare, &admins.group), "");
    let outsider = network.node("outsider");
    admins.spare.see(&[&outsider]);
    let sent = admins
        .spare
        .call("invite", json!([admins.group, [outsider.id()], "成员"]))
        .await;
    assert_eq!(at(&sent, "errors"), &json!([]), "{sent}");
    assert_eq!(credential(&admins.spare, &admins.group), first);

    // So the invitations sent before all this let their invitees in still.
    for (invitee, waiting) in [(&admins.invited, &invitation), (&admins.later, &from_stays)] {
        invitee
            .call("acceptInvitation", json!([waiting, "成员"]))
            .await;
        assert!(invitee
            .the_group(&admins.group)
            .human_of(&invitee.id())
            .is_some());
    }
}

#[tokio::test]
async fn taking_up_an_invitation_to_a_group_this_instance_is_already_in_asks_for_nothing_and_leaves_the_record_as_it_is(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let guest = network.node("guest");
    let newcomer = network.node("newcomer");
    let group = group_on(&owner, json!({ "name": "Twice invited" })).await;
    invite_into(&owner, &guest, &group, "研发").await;
    owner.settle().await;
    // Invited once more, to the same group.
    let (status, body) = invited_with(
        &owner,
        &guest,
        invitation(&owner, &group, "once-more", "成员"),
    )
    .await;
    assert_eq!((status, body), (200, json!({ "accepted": true })));

    let record = guest.group_file(&group);
    let sent = network.sent().len();
    let told = guest.host.changes().len();
    let refused = guest
        .ask("acceptInvitation", json!(["once-more", "成员"]))
        .await
        .expect_err("an invitation to a group this instance is in is not taken up");
    assert_eq!(
        (refused.code.as_str(), refused.message.as_str()),
        (code::INVALID_ARGUMENT, msg::ALREADY_IN_GROUP)
    );
    // Nothing is asked of anybody, and the record is as it was, field for
    // field: the role it came in with stays, whatever the newer invitation
    // offered.
    assert_eq!(network.sent().len(), sent);
    assert_eq!(guest.group_file(&group), record);
    assert_eq!(row(&guest.the_group(&group), &guest.id()).role, "研发");
    // The invitation is settled all the same, so that it stops waiting, and
    // the window is told: it shows the refusal without reading the state
    // again.
    assert_eq!(held(&guest, "once-more").status, InboxStatus::Accepted);
    assert!(guest.pending().is_empty());
    guest.settle().await;
    let since: Vec<Value> = guest.host.changes().into_iter().skip(told).collect();
    assert_eq!(since.len(), 1, "{since:?}");
    assert_eq!(at(&since[0], "action"), &json!("invitation-received"));
    assert!(at(&since[0], "groupId").is_null(), "{since:?}");

    // The owner is in its own group too, whatever an invitation says.
    let mut to_own = invitation(&owner, &group, "your-own", "成员");
    to_own["inviterPeerId"] = json!(guest.id());
    to_own["baseUrl"] = json!(guest.url());
    to_own["inviteToken"] = json!("made-up");
    assert_eq!(
        invited_with(&guest, &owner, to_own).await,
        (200, json!({ "accepted": true }))
    );
    let record = owner.group_file(&group);
    let sent = network.sent().len();
    owner
        .refused(
            "acceptInvitation",
            json!(["your-own"]),
            msg::ALREADY_IN_GROUP,
        )
        .await;
    assert_eq!(network.sent().len(), sent);
    assert_eq!(owner.group_file(&group), record);
    assert_eq!(held(&owner, "your-own").status, InboxStatus::Accepted);

    // One who is not in the group is let in as before.
    invited_with(
        &owner,
        &newcomer,
        invitation(&owner, &group, "come-in", "成员"),
    )
    .await;
    newcomer
        .call("acceptInvitation", json!(["come-in", "成员"]))
        .await;
    assert_eq!(newcomer.humans_in(&group).len(), 3);
    assert_eq!(held(&newcomer, "come-in").status, InboxStatus::Accepted);
}
