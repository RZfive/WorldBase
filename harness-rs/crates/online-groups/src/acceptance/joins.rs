//! Joining a group: the three ways in, and the handshake at the end of each.
//!
//! Ports the four joining scenarios of the TypeScript suite, the turning down
//! of an invitation, which the suite only touched in passing, and the refusing
//! of an address nothing can reach, which the TypeScript did wherever one
//! arrived with a request to be let in.

use serde_json::json;

use super::{at, display_name, entry, group_on, humans, list, post, row, text};
use crate::testing::Network;
use crate::types::{InboxStatus, InboxType, JoinPolicy};

#[tokio::test]
async fn an_open_group_admits_on_the_spot_an_approved_request_needs_no_second_acceptance_and_an_invite_only_group_turns_people_away(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let joiner = network.node("joiner");
    let open = group_on(
        &owner,
        json!({ "name": "Open studio", "joinPolicy": "open" }),
    )
    .await;
    let reviewed = group_on(&owner, json!({ "name": "Design review" })).await;
    let closed = group_on(
        &owner,
        json!({ "name": "Private", "joinPolicy": "invite-only" }),
    )
    .await;
    // The announcement names no groups; the joiner reads the owner's over the channel.
    joiner.see(&[&owner]);

    // Open: asking is joining.
    let walked_in = joiner
        .call("requestJoin", json!([owner.id(), open, "研发"]))
        .await;
    assert_eq!(text(&walked_in, "status"), "accepted");
    assert!(walked_in.get("group").is_some(), "{walked_in}");
    assert_eq!(joiner.pending().len(), 0);
    assert_eq!(owner.inbox().len(), 0);
    let open_on_owner = owner.the_group(&open);
    assert_eq!(humans(&open_on_owner).len(), 2);
    assert_eq!(super::row(&open_on_owner, &joiner.id()).role, "研发");

    // Invite-only: turned away, and nothing is left for anyone to deal with.
    joiner
        .refused_like("requestJoin", json!([owner.id(), closed]), "仅限邀请")
        .await;
    assert_eq!(owner.inbox().len(), 0);
    let closed_on_owner = owner.the_group(&closed);
    assert_eq!(closed_on_owner.members.len(), 1);
    assert_eq!(closed_on_owner.join_policy, JoinPolicy::InviteOnly);

    // Reviewed: the owner's yes is the whole handshake.
    let asked = joiner
        .call("requestJoin", json!([owner.id(), reviewed, "研发"]))
        .await;
    assert_eq!(text(&asked, "status"), "pending");
    assert!(asked.get("group").is_none(), "{asked}");
    assert!(joiner.group(&reviewed).is_none());
    let pending = owner.pending();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].direct_join, Some(true));
    owner
        .call("decideJoinRequest", json!([text(&asked, "id"), true]))
        .await;
    let admitted = joiner.the_group(&reviewed);
    assert_eq!(admitted.access_role, crate::types::AccessRole::Member);
    assert_eq!(
        entry(&joiner.inbox(), text(&asked, "id")).status,
        InboxStatus::Accepted
    );
    assert_eq!(
        joiner
            .inbox()
            .iter()
            .filter(|item| item.r#type == InboxType::Invitation)
            .count(),
        0
    );
    assert_eq!(
        entry(&owner.inbox(), text(&asked, "id")).status,
        InboxStatus::Approved
    );
    assert_eq!(humans(&owner.the_group(&reviewed)).len(), 2);
    // Membership is real: the joiner's message reaches the owner.
    let sent = joiner
        .call("sendMessage", json!([reviewed, "Hello from the joiner"]))
        .await;
    assert_eq!(at(&sent, "deliveryErrors"), &json!([]));
    let arrived = reviewed.clone();
    owner
        .wait_for("the joiner's message", || {
            owner
                .the_group(&arrived)
                .messages
                .iter()
                .any(|message| message.content == "Hello from the joiner")
        })
        .await;

    // A no is final as well: the asker is told and stays out.
    let again = network.node("again");
    again.see(&[&owner]);
    let refused = again
        .call("requestJoin", json!([owner.id(), reviewed]))
        .await;
    assert_eq!(text(&refused, "status"), "pending");
    owner
        .call("decideJoinRequest", json!([text(&refused, "id"), false]))
        .await;
    assert_eq!(
        entry(&again.inbox(), text(&refused, "id")).status,
        InboxStatus::Rejected
    );
    assert!(again.group(&reviewed).is_none());
    assert_eq!(humans(&owner.the_group(&reviewed)).len(), 2);
}

#[tokio::test]
async fn requesters_on_an_older_version_still_get_an_invitation_and_one_that_answers_a_request_is_accepted_for_them(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let old = network.node("old");
    let fresh = network.node("fresh");
    let group = group_on(&owner, json!({ "name": "Mixed versions" })).await;

    // An old requester does not say it wants to be admitted, so it is not: it
    // gets the invitation its version is waiting for.
    let old_name = display_name(&old).await;
    let delivered = old
        .request(
            &owner,
            post(
                "/api/online-groups/join-requests",
                json!({
                    "requestId": "legacy-request",
                    "groupId": group,
                    "requesterPeerId": old.id(),
                    "requesterName": old_name,
                    "baseUrl": old.url(),
                    "createdAt": crate::text::now_iso(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(delivered.0, 200, "{}", delivered.1);
    let held = owner.inbox();
    assert_eq!(held.len(), 1, "one request, and nothing else to deal with");
    assert_eq!(held[0].direct_join, None);
    owner
        .call("decideJoinRequest", json!([held[0].id, true]))
        .await;
    assert_eq!(old.groups().len(), 0);
    let invitation = old
        .inbox()
        .into_iter()
        .find(|item| item.r#type == InboxType::Invitation)
        .expect("the old requester is invited");
    assert_eq!(invitation.status, InboxStatus::Pending);
    old.call("acceptInvitation", json!([invitation.id])).await;
    assert_eq!(humans(&old.the_group(&group)).len(), 2);

    // The other way round: a new requester asks, and an owner on an old
    // version answers by sending an invitation. The person already said yes,
    // so it is taken as the answer and nothing is left for them to click.
    fresh.see(&[&owner]);
    let asked = fresh
        .call("requestJoin", json!([owner.id(), group, "设计"]))
        .await;
    assert_eq!(text(&asked, "status"), "pending");
    let record = owner.group_file(&group);
    let owner_copy = owner.the_group(&group);
    let owner_row = super::row(&owner_copy, &owner.id());
    let old_style = owner
        .request(
            &fresh,
            post(
                "/api/online-groups/invitations",
                json!({
                    "invitationId": "old-style-invitation",
                    "groupId": group,
                    "groupName": text(&record, "name"),
                    "inviterPeerId": owner.id(),
                    "inviterName": owner_row.peer_name,
                    "inviterRole": owner_row.role,
                    "inviteToken": text(&record, "inviteToken"),
                    "role": "设计",
                    "baseUrl": owner.url(),
                    "createdAt": crate::text::now_iso(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(old_style.0, 200, "{}", old_style.1);
    let asked_id = text(&asked, "id").to_string();
    fresh
        .wait_for("the request and the invitation to be settled", || {
            let inbox = fresh.inbox();
            fresh.group(&group).is_some()
                && inbox
                    .iter()
                    .filter(|item| {
                        ["old-style-invitation", asked_id.as_str()].contains(&item.id.as_str())
                    })
                    .all(|item| item.status == InboxStatus::Accepted)
        })
        .await;
    let fresh_inbox = fresh.inbox();
    assert_eq!(
        fresh_inbox
            .iter()
            .filter(|item| item.status == InboxStatus::Pending)
            .count(),
        0
    );
    assert_eq!(humans(&fresh.the_group(&group)).len(), 3);
    owner
        .wait_for("the newcomer on the owner's copy", || {
            humans(&owner.the_group(&group)).len() == 3
        })
        .await;
}

#[tokio::test]
async fn an_approval_that_cannot_be_delivered_falls_back_to_an_invitation_instead_of_stranding_the_person(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let flaky = network.node("flaky");
    let group = group_on(&owner, json!({ "name": "Flaky link" })).await;
    flaky.see(&[&owner]);
    let asked = flaky.call("requestJoin", json!([owner.id(), group])).await;
    // The admission is dropped once, as it would be by an instance that is
    // restarting; the instance is reachable again right after.
    flaky
        .channel
        .drop_next_under("/api/online-groups/join-responses");

    owner
        .call("decideJoinRequest", json!([text(&asked, "id"), true]))
        .await;

    assert_eq!(
        network
            .sent()
            .iter()
            .filter(|sent| sent.to == "flaky" && sent.error.is_some())
            .count(),
        1,
        "the admission was dropped once: {:?}",
        network.sent()
    );
    flaky
        .wait_for("to be in the group after all", || {
            flaky.group(&group).is_some()
        })
        .await;
    assert_eq!(humans(&owner.the_group(&group)).len(), 2);
    assert_eq!(humans(&flaky.the_group(&group)).len(), 2);
    assert_eq!(flaky.pending().len(), 0);
}

#[tokio::test]
async fn an_approval_nobody_can_receive_leaves_the_request_pending_and_the_roster_untouched() {
    let network = Network::new();
    let owner = network.node("owner");
    let gone = network.node("gone");
    let group = group_on(&owner, json!({ "name": "Offline asker" })).await;
    gone.see(&[&owner]);
    let asked = gone.call("requestJoin", json!([owner.id(), group])).await;
    // The asker goes away before the owner gets to the request.
    gone.channel.go_offline();

    let refused = owner
        .ask("decideJoinRequest", json!([text(&asked, "id"), true]))
        .await
        .expect_err("nobody can be let in by an approval nobody receives");
    assert_eq!(refused.code, crate::error::code::UNAVAILABLE, "{refused}");

    assert_eq!(
        entry(&owner.inbox(), text(&asked, "id")).status,
        InboxStatus::Pending
    );
    assert_eq!(humans(&owner.the_group(&group)).len(), 1);
    assert!(network
        .channel("gone")
        .is_some_and(|gone| !gone.is_online()));
}

#[tokio::test]
async fn an_invitation_turned_down_stays_in_the_inbox_marked_declined_and_cannot_be_taken_up_afterwards(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let guest = network.node("guest");
    let group = group_on(&owner, json!({ "name": "Declined" })).await;
    let delivered = owner
        .request(
            &guest,
            post(
                "/api/online-groups/invitations",
                json!({
                    "invitationId": "invitation-to-decline",
                    "groupId": group,
                    "groupName": "Declined",
                    "inviterPeerId": owner.id(),
                    "inviterName": display_name(&owner).await,
                    "role": "成员",
                    "inviteToken": owner.the_group(&group).invite_token,
                    "baseUrl": owner.url(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(delivered.0, 200, "{}", delivered.1);

    guest
        .call("declineInvitation", json!(["invitation-to-decline"]))
        .await;
    assert_eq!(
        entry(&guest.inbox(), "invitation-to-decline").status,
        InboxStatus::Declined
    );
    assert!(guest.group(&group).is_none());
    owner.settle().await;
    assert_eq!(humans(&owner.the_group(&group)).len(), 1);
    // Marked, it is no longer waiting for an answer.
    guest
        .refused(
            "acceptInvitation",
            json!(["invitation-to-decline"]),
            crate::messages::INVITATION_GONE,
        )
        .await;
    guest
        .refused(
            "declineInvitation",
            json!(["invitation-to-decline"]),
            crate::messages::INVITATION_GONE,
        )
        .await;
    assert!(list(&guest.state().await, "groups").is_empty());
}

#[tokio::test]
async fn an_address_nothing_can_reach_an_instance_at_is_refused_when_it_arrives_and_nothing_is_kept_of_it(
) {
    use worldbase_lan::channel::api;
    let network = Network::new();
    let owner = network.node("owner");
    let asker = network.node("asker");
    let reviewed = group_on(&owner, json!({ "name": "Reviewed" })).await;
    let open = group_on(&owner, json!({ "name": "Open", "joinPolicy": "open" })).await;
    let ask_to_join = |base_url: &str| {
        json!({
            "requestId": "from-elsewhere",
            "groupId": open,
            "requesterPeerId": asker.id(),
            "baseUrl": base_url,
            "directJoin": true,
        })
    };

    // An invitation: nothing of it is left in the inbox, to be taken up and
    // found unreachable.
    let invitation = owner
        .request(
            &asker,
            post(
                "/api/online-groups/invitations",
                json!({
                    "invitationId": "from-elsewhere",
                    "groupId": reviewed,
                    "groupName": "Reviewed",
                    "inviterPeerId": owner.id(),
                    "inviteToken": owner.the_group(&reviewed).invite_token,
                    "baseUrl": "http://192.168.50.9:19529",
                }),
                None,
            ),
        )
        .await;
    assert_eq!(
        invitation,
        (400, json!({ "error": api::PLAINTEXT_ADDRESS }))
    );
    assert!(asker.inbox().is_empty());

    // A request to join, in the channel's words for each kind of address. It
    // is not left with whoever says yes; in an open group it is not admitted
    // either, which would put a row nobody can reach on every member's copy.
    for (base_url, said) in [
        ("", api::INVALID_ADDRESS),
        ("https://8.8.8.8:19529", api::NOT_PRIVATE_ADDRESS),
    ] {
        let asked = asker
            .request(
                &owner,
                post(
                    "/api/online-groups/join-requests",
                    ask_to_join(base_url),
                    None,
                ),
            )
            .await;
        assert_eq!(asked, (400, json!({ "error": said })), "{base_url:?}");
    }
    assert!(owner.inbox().is_empty());
    assert_eq!(humans(&owner.the_group(&open)).len(), 1);
    assert!(asker.group(&open).is_none());

    // Taking up an invitation: the credential is good and the asker is who it
    // says, and the row is still not written.
    let taken_up = asker
        .request(
            &owner,
            post(
                format!("/api/online-groups/{reviewed}/accept-invite"),
                json!({
                    "inviteToken": owner.the_group(&reviewed).invite_token,
                    "peerId": asker.id(),
                    "baseUrl": "https://169.254.1.2:19529",
                }),
                None,
            ),
        )
        .await;
    assert_eq!(taken_up, (400, json!({ "error": api::LINK_LOCAL_ADDRESS })));
    assert_eq!(humans(&owner.the_group(&reviewed)).len(), 1);

    // With an address that can be reached, the same request is let in.
    let let_in = asker
        .request(
            &owner,
            post(
                "/api/online-groups/join-requests",
                ask_to_join(&asker.url()),
                None,
            ),
        )
        .await;
    assert_eq!(let_in.0, 200, "{}", let_in.1);
    assert_eq!(humans(&owner.the_group(&open)).len(), 2);
    assert_eq!(
        row(&owner.the_group(&open), &asker.id()).base_url,
        asker.url()
    );
}
