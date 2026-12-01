//! Who may do what in a group: the owner, the admins the owner appoints, and
//! everybody else.
//!
//! Ports the TypeScript suite's three scenarios about admins, and the one
//! about an instance whose certificate changed.
//!
//! One thing in the first scenario is not what it was. Whoever holds a copy
//! of a request may say yes to it, the owner and the admins alike, and the
//! yes is the whole handshake: the instance that was asked named the others
//! as able to answer for it when it took the request.

use std::sync::Arc;

use serde_json::{json, Value};
use worldbase_lan::channel::{LanError, PeerLink};

use super::{at, get, group_on, held, invite_into, list, member_row, post, text, view_of};
use crate::error::code;
use crate::messages as msg;
use crate::service::Shared;
use crate::testing::host::RecordingHost;
use crate::testing::Network;
use crate::types::{AccessRole, InboxStatus, InboxType, JoinPolicy};
use crate::{OnlineGroups, OpenOptions};

#[tokio::test]
async fn the_owner_appoints_admins_and_owner_and_admins_alike_hold_requests_decide_them_and_invite()
{
    let network = Network::new();
    let owner = network.node("owner");
    let admin = network.node("admin");
    let member = network.node("member");
    let asker = network.node("asker");
    let direct = network.node("direct");
    let late = network.node("late");
    let group = group_on(&owner, json!({ "name": "With admins" })).await;
    invite_into(&owner, &admin, &group, "成员").await;
    invite_into(&owner, &member, &group, "成员").await;
    // Whoever joined is announced, so the earlier members' copies name them
    // without waiting for a sync.
    admin
        .wait_for("the member on the admin's copy", || {
            admin.humans_in(&group).len() == 3
        })
        .await;
    let owner_id = owner.id();
    let admin_id = admin.id();

    // Before the promotion a plain member can do none of it.
    admin
        .refused(
            "update",
            json!([group, { "name": "Not yet" }]),
            msg::ADMINS_ONLY,
        )
        .await;
    admin
        .refused(
            "setMemberAccessRole",
            json!([group, admin_id, "admin"]),
            msg::OWNER_SETS_ADMINS,
        )
        .await;
    member
        .refused(
            "setMemberAccessRole",
            json!([group, admin_id, "admin"]),
            msg::OWNER_SETS_ADMINS,
        )
        .await;
    // Nor can anyone be made an admin of a group they are not in, nor can
    // the owner be made anything else.
    owner
        .refused(
            "setMemberAccessRole",
            json!([group, "stranger", "admin"]),
            msg::MEMBER_NOT_IN_GROUP,
        )
        .await;
    owner
        .refused(
            "setMemberAccessRole",
            json!([group, owner_id, "admin"]),
            msg::MEMBER_NOT_IN_GROUP,
        )
        .await;
    assert_eq!(
        member_row(&owner, &group, &admin_id).access_role,
        AccessRole::Member
    );

    owner
        .call("setMemberAccessRole", json!([group, admin_id, "admin"]))
        .await;
    admin
        .wait_for("the promotion on the admin's copy", || {
            member_row(&admin, &group, &admin_id).access_role == AccessRole::Admin
        })
        .await;
    member
        .wait_for("the promotion on the member's copy", || {
            member_row(&member, &group, &admin_id).access_role == AccessRole::Admin
        })
        .await;
    // When it changed is written down with it, so that a copy from before
    // does not undo it.
    assert!(member_row(&owner, &group, &admin_id)
        .role_updated_at
        .is_some());
    assert_eq!(at(&view_of(&admin, &group).await, "accessRole"), "admin");

    // Admins handle the content and the members, not who may join or who else
    // is an admin.
    let renamed = admin
        .call("update", json!([group, { "name": "Renamed by admin" }]))
        .await;
    assert_eq!(text(&renamed, "name"), "Renamed by admin");
    admin
        .refused(
            "update",
            json!([group, { "joinPolicy": "open" }]),
            msg::JOIN_POLICY_OWNER_ONLY,
        )
        .await;
    admin
        .refused(
            "setMemberAccessRole",
            json!([group, admin_id, "member"]),
            msg::OWNER_SETS_ADMINS,
        )
        .await;
    assert_eq!(owner.the_group(&group).join_policy, JoinPolicy::Approval);
    owner
        .wait_for("the admin's rename on the owner's copy", || {
            owner.the_group(&group).name == "Renamed by admin"
        })
        .await;

    // Every member advertises the group, so a request can reach a plain
    // member. It is passed on to the owner...
    asker.see(&[&member]);
    let via = asker
        .call("requestJoin", json!([member.id(), group, "研发"]))
        .await;
    assert_eq!(text(&via, "status"), "pending");
    let via_id = text(&via, "id").to_string();
    owner
        .wait_for("the request passed on to the owner", || {
            owner.inbox().iter().any(|item| item.id == via_id)
        })
        .await;
    assert!(member.inbox().iter().all(|item| item.id != via_id));
    // ...and from there to the admin, so either can deal with it.
    admin
        .wait_for("the admin's copy of the request", || {
            admin
                .inbox()
                .iter()
                .any(|item| item.id == via_id && item.status == InboxStatus::Pending)
        })
        .await;
    // The asker wrote down who was asked, and who is able to answer for it:
    // the member passed the request on, and the owner's own list is what came
    // back with the answer, owner first and then the admin.
    let mine = held(&asker, &via_id);
    assert_eq!(mine.to_peer_id.as_deref(), Some(member.id().as_str()));
    assert_eq!(
        mine.answerable_by,
        Some(vec![owner_id.clone(), admin_id.clone()])
    );
    // Whoever holds a copy may say yes to it, and a yes carries the group.
    assert_eq!(held(&admin, &via_id).direct_join, Some(true));
    assert_eq!(held(&owner, &via_id).direct_join, Some(true));

    // The admin's decision settles every copy and lets the asker in there and
    // then: the group and the token come with the yes, and nobody has to take
    // up an invitation.
    admin.call("decideJoinRequest", json!([via_id, true])).await;
    asker
        .wait_for("to be let in by the admin's yes", || {
            asker.group(&group).is_some()
        })
        .await;
    assert_eq!(held(&asker, &via_id).status, InboxStatus::Accepted);
    assert_eq!(asker.pending().len(), 0);
    assert_eq!(
        asker
            .inbox()
            .iter()
            .filter(|item| item.r#type == InboxType::Invitation)
            .count(),
        0,
        "no invitation was needed"
    );
    assert_eq!(member_row(&asker, &group, &asker.id()).role, "研发");
    assert_eq!(held(&admin, &via_id).status, InboxStatus::Approved);
    owner
        .wait_for("the owner's copy closed", || {
            owner
                .inbox()
                .iter()
                .any(|item| item.id == via_id && item.status == InboxStatus::Approved)
        })
        .await;
    owner
        .wait_for("the newcomer on the owner's copy", || {
            owner.humans_in(&group).len() == 4
        })
        .await;
    assert_eq!(
        member_row(&asker, &group, &admin_id).access_role,
        AccessRole::Admin
    );

    // Asked of the admin directly, the admin's yes is the whole handshake, as
    // the owner's is: no invitation to take up, and the owner's copy, which
    // was passed on, is closed by it.
    direct.see(&[&admin]);
    let asked = direct
        .call("requestJoin", json!([admin_id, group, "研发"]))
        .await;
    let asked_id = text(&asked, "id").to_string();
    let with_admin = held(&admin, &asked_id);
    assert_eq!(with_admin.direct_join, Some(true));
    let mine = held(&direct, &asked_id);
    assert_eq!(mine.to_peer_id.as_deref(), Some(admin_id.as_str()));
    // The admin itself can answer, and so it is the one it named.
    assert_eq!(
        mine.answerable_by,
        Some(vec![owner_id.clone(), admin_id.clone()]),
        "the owner first, even though it was not asked"
    );
    owner
        .wait_for("the owner's copy of it", || {
            owner.inbox().iter().any(|item| item.id == asked_id)
        })
        .await;
    admin
        .call("decideJoinRequest", json!([asked_id, true]))
        .await;
    assert!(
        direct.group(&group).is_some(),
        "the admin's yes let the person in"
    );
    assert_eq!(held(&direct, &asked_id).status, InboxStatus::Accepted);
    assert_eq!(
        direct
            .inbox()
            .iter()
            .filter(|item| item.r#type == InboxType::Invitation)
            .count(),
        0
    );
    owner
        .wait_for("the owner's copy closed by the admin's yes", || {
            owner
                .inbox()
                .iter()
                .any(|item| item.id == asked_id && item.status == InboxStatus::Approved)
        })
        .await;
    owner
        .wait_for("the newcomer on the owner's copy", || {
            owner.humans_in(&group).len() == 5
        })
        .await;

    // Admins invite. They sign with the owner's credential, fetched the first
    // time it is needed.
    admin.see(&[&owner, &late]);
    let invited = admin
        .call("invite", json!([group, [late.id()], "研发"]))
        .await;
    assert_eq!(at(&invited, "errors"), &json!([]));
    assert_eq!(at(&invited, "invited"), 1);
    let invitation = late
        .inbox()
        .into_iter()
        .find(|item| item.r#type == InboxType::Invitation)
        .expect("late was invited");
    assert_eq!(invitation.from_peer_id, admin_id);
    assert_eq!(invitation.role, "研发");
    let taken = late.call("acceptInvitation", json!([invitation.id])).await;
    assert_eq!(text(&taken, "name"), "Renamed by admin");
    assert_eq!(late.humans_in(&group).len(), 6);
    assert_eq!(
        member_row(&late, &group, &admin_id).access_role,
        AccessRole::Admin
    );

    // Taking the role back takes the rights with it.
    owner
        .call("setMemberAccessRole", json!([group, admin_id, "member"]))
        .await;
    admin
        .wait_for("the demotion on the admin's copy", || {
            member_row(&admin, &group, &admin_id).access_role == AccessRole::Member
        })
        .await;
    admin
        .refused(
            "update",
            json!([group, { "name": "After demotion" }]),
            msg::ADMINS_ONLY,
        )
        .await;
    admin
        .refused("invite", json!([group, [late.id()]]), msg::ADMINS_ONLY)
        .await;
}

#[tokio::test]
async fn a_promotion_is_not_undone_by_an_identity_edit_made_before_the_admin_heard_of_it() {
    let network = Network::new();
    let owner = network.node("owner");
    let admin = network.node("admin");
    let group = group_on(&owner, json!({ "name": "Role merge" })).await;
    invite_into(&owner, &admin, &group, "成员").await;
    let admin_id = admin.id();

    // The push of the promotion never arrives.
    admin
        .channel
        .drop_next_under(&Shared::group_path(&group, "/members/access-role"));
    owner
        .call("setMemberAccessRole", json!([group, admin_id, "admin"]))
        .await;
    // The admin still holds the row from before.
    assert_eq!(
        member_row(&admin, &group, &admin_id).access_role,
        AccessRole::Member
    );
    assert!(member_row(&admin, &group, &admin_id)
        .role_updated_at
        .is_none());

    // The admin edits their name, which rewrites and republishes their own row.
    admin
        .call("saveIdentity", json!([{ "displayName": "Admin Renamed" }]))
        .await;
    owner
        .wait_for("the new name on the owner's copy", || {
            member_row(&owner, &group, &admin_id).peer_name == "Admin Renamed"
        })
        .await;

    // The owner's copy keeps the promotion, through that push and through a
    // sync from the admin's copy.
    assert_eq!(
        member_row(&owner, &group, &admin_id).access_role,
        AccessRole::Admin
    );
    owner.call("sync", json!([group])).await;
    assert_eq!(
        member_row(&owner, &group, &admin_id).access_role,
        AccessRole::Admin
    );
    assert_eq!(owner.the_group(&group).name, "Role merge");

    // A sync brings the admin's own copy up to date, role included.
    assert_eq!(at(&view_of(&admin, &group).await, "accessRole"), "member");
    admin.call("sync", json!([group])).await;
    assert_eq!(at(&view_of(&admin, &group).await, "accessRole"), "admin");
    assert_eq!(
        member_row(&admin, &group, &admin_id).role_updated_at,
        member_row(&owner, &group, &admin_id).role_updated_at
    );
    admin
        .call(
            "update",
            json!([group, { "description": "Now the admin can edit" }]),
        )
        .await;
    assert_eq!(
        owner.the_group(&group).description,
        "Now the admin can edit"
    );
}

#[tokio::test]
async fn only_an_owner_or_admin_instance_may_sign_a_newcomer_in_or_hand_out_the_invitation_credential(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let member = network.node("member");
    let outsider = network.node("outsider");
    let group = group_on(&owner, json!({ "name": "Guarded" })).await;
    invite_into(&owner, &member, &group, "成员").await;
    let owner_id = owner.id();
    let outsider_id = outsider.id();
    let invite_path = Shared::group_path(&group, "/accept-invite");

    // A member's record carries no invitation credential, so an empty one
    // signs nobody in.
    let forged = outsider
        .request(
            &member,
            post(
                &invite_path,
                json!({
                    "invitationId": "forged",
                    "inviteToken": "",
                    "peerId": outsider_id,
                    "displayName": "Outsider",
                    "baseUrl": outsider.url(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(forged.0, 400, "{}", forged.1);
    assert!(
        text(&forged.1, "error").contains("邀请码无效"),
        "{}",
        forged.1
    );
    assert!(forged.1.get("accessToken").is_none());
    assert_eq!(member.humans_in(&group).len(), 2);

    // The owner's real credential does not let an outsider sign the owner in
    // under the owner's name: whoever asks is whoever the certificate says.
    let real = owner.the_group(&group).invite_token;
    assert!(!real.is_empty());
    let named = outsider
        .request(
            &owner,
            post(
                &invite_path,
                json!({
                    "invitationId": "forged",
                    "inviteToken": real,
                    "peerId": owner_id,
                    "displayName": "Mac A",
                    "baseUrl": owner.url(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(named.0, 400, "{}", named.1);
    assert!(
        text(&named.1, "error").contains("identity does not match"),
        "{}",
        named.1
    );
    assert_eq!(owner.humans_in(&group).len(), 2);

    // Holding the access token does not make a plain member an inviter,
    // whoever the member says it is.
    let token = member.the_group(&group).access_token;
    let asked = member
        .request(
            &member,
            get(Shared::group_path(&group, "/invite-token"), Some(&token)),
        )
        .await;
    assert_eq!(asked.0, 400, "{}", asked.1);
    assert!(
        text(&asked.1, "error").contains("只有群主或管理员"),
        "{}",
        asked.1
    );
    // The same, asked of the owner, who would hand it out to an admin.
    let asked = member
        .request(
            &owner,
            get(Shared::group_path(&group, "/invite-token"), Some(&token)),
        )
        .await;
    assert_eq!(asked.0, 400, "{}", asked.1);
    assert!(asked.1.get("inviteToken").is_none(), "{}", asked.1);

    // Nor does knowing the token let anyone promote anyone.
    let promoted = member
        .request(
            &member,
            post(
                Shared::group_path(&group, "/members/access-role"),
                json!({ "memberPeerId": member.id(), "accessRole": "admin" }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(promoted.0, 400, "{}", promoted.1);
    assert_eq!(at(&view_of(&member, &group).await, "accessRole"), "member");
    assert_eq!(at(&view_of(&owner, &group).await, "accessRole"), "owner");
    // Not of the owner either, who holds the token like everybody.
    assert_eq!(
        member_row(&owner, &group, &member.id()).access_role,
        AccessRole::Member
    );
}

#[tokio::test]
async fn an_instance_whose_certificate_changed_is_turned_away_at_the_other_end_too_until_it_is_trusted(
) {
    let network = Network::new();
    let mut owner = network.node("owner");
    let alice = network.node("alice");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Trusted again" })).await;
    invite_into(&owner, &alice, &group, "成员").await;
    owner.see(&[&alice, &bob]);
    alice.see(&[&owner, &bob]);
    let owner_id = owner.id();
    let listed = |state: &Value| -> Value {
        list(state, "discovery.peers")
            .iter()
            .find(|peer| peer["instanceId"] == *owner_id)
            .cloned()
            .expect("the owner is announcing itself")
    };
    let away = |error: &LanError| matches!(error, LanError::Untrusted { .. });

    // Known by the certificate it has always had.
    assert_eq!(at(&listed(&alice.state().await), "link"), "secure");
    assert_eq!(
        alice
            .request(&owner, get("/api/online-groups/profile", None))
            .await
            .0,
        200
    );

    // The owner makes its certificate anew for the same name, and announces
    // with it. Alice has the first one on record, so this is not the instance
    // she knows.
    owner.recertificate(&network);
    assert_eq!(owner.id(), owner_id);
    alice.channel.distrust(&owner_id);
    assert_eq!(at(&listed(&alice.state().await), "link"), "untrusted");
    // Turned away at either end, before anything of the request is looked at.
    let refused = alice
        .try_request(&owner, get("/api/online-groups/profile", None))
        .await
        .expect_err("nothing is sent to an instance with another certificate");
    assert!(away(&refused), "{refused}");
    let back = owner
        .try_request(&alice, get("/api/online-groups/profile", None))
        .await
        .expect_err("an instance with another certificate is let in nowhere");
    assert!(away(&back), "{back}");
    // Its list is not read, and what it had shown is not kept.
    assert!(at(&listed(&alice.state().await), "groups")
        .as_array()
        .is_some_and(Vec::is_empty));
    assert!(at(&listed(&alice.state().await), "profileError").is_null());
    // So a message sent now does not arrive.
    let sent = owner
        .call("sendMessage", json!([group, "While Alice was away"]))
        .await;
    assert_eq!(
        at(&sent, "deliveryErrors").as_array().map(Vec::len),
        Some(1)
    );
    assert!(alice
        .the_group(&group)
        .messages
        .iter()
        .all(|message| message.content != "While Alice was away"));

    // Trusted: the new one is taken from then on, the list is read again over
    // it, and whatever was held back is caught up on. The channel is asked
    // where alice last knew the owner, which is the owner's own row.
    let read_before = network.count("owner", "GET", "/api/online-groups/profile");
    let state = alice.call("trustPeer", json!([owner_id.clone()])).await;
    assert_eq!(at(&state, "trustOutcome"), "replaced");
    assert_eq!(at(&listed(&state), "link"), "secure");
    assert_eq!(
        alice.channel.retrusted(),
        vec![(owner_id.clone(), owner.url())]
    );
    // Nothing else that comes back says how the trusting went: the outcome is
    // this call's answer alone.
    assert!(at(&alice.state().await, "trustOutcome").is_null());
    assert!(network.count("owner", "GET", "/api/online-groups/profile") > read_before);
    assert_eq!(
        alice
            .request(&owner, get("/api/online-groups/profile", None))
            .await
            .0,
        200
    );
    alice
        .wait_for(
            "the message missed while the certificate was in doubt",
            || {
                alice
                    .the_group(&group)
                    .messages
                    .iter()
                    .any(|message| message.content == "While Alice was away")
            },
        )
        .await;
    // Nobody else was told anything of the group: bob was asked for its list
    // alone, as it is on every read of the state.
    assert!(network
        .sent()
        .iter()
        .filter(|sent| sent.to == "bob")
        .all(|sent| sent.path == "/api/online-groups/profile"));

    // Nobody there by that name.
    alice
        .refused(
            "trustPeer",
            json!(["worldbase-nobody"]),
            msg::TRUST_NO_CERTIFICATE,
        )
        .await;
    // A certificate that does not read, or a version that has none, is not an
    // identity, however sure the person is of it.
    for link in [PeerLink::Invalid, PeerLink::Outdated] {
        alice.channel.set_link("bob", link);
        let bob_id = bob.id();
        alice
            .refused("trustPeer", json!([bob_id]), msg::TRUST_NO_CERTIFICATE)
            .await;
    }
    // Each of those was refused here: the channel was asked about the owner
    // alone.
    assert_eq!(
        alice.channel.retrusted(),
        vec![(owner_id.clone(), owner.url())]
    );
    // Without a channel there is nothing to trust anybody on.
    let alone = OnlineGroups::open(OpenOptions {
        data_dir: network.root().join("alone"),
        host: Arc::new(RecordingHost::default()),
    })
    .expect("the online groups open");
    let refused = alone
        .dispatch("onlineGroups.trustPeer", json!(["worldbase-nobody"]))
        .await
        .expect_err("no channel, no trusting");
    assert_eq!(refused.code, code::UNAVAILABLE);
    assert_eq!(refused.message, msg::CHANNEL_NOT_STARTED);
}
