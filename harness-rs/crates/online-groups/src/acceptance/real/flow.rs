//! Joining, talking, naming, handing a task over and letting people in, over
//! the real channel.
//!
//! The scenarios over the function-call channel (see `super`) are asked again
//! only where a certificate is what makes them so: the safety code shown
//! beside an instance, the code a request or an invitation comes with, what an
//! invitation is signed with, and what the first handshake writes down. What
//! is no different over a real channel is not asked again.

use std::sync::Arc;

use serde_json::{json, Value};
use worldbase_lan::bridge::request;
use worldbase_lan::channel::{PeerChannel, PeerRequest};

use super::{
    admitted, arrived, cli_card, code_counted_here, credential, find, fingerprint_counted_here,
    group_on, has_an_invitation, inbox_entry, is_waiting, listed, named, shown, written_down,
};
use crate::acceptance::{agent_row, at, entry, has_keys, humans, list, message, number, row, text};
use crate::error::code;
use crate::messages::{self as msg, to_peer};
use crate::testing::host::{RecordingHost, Reply};
use crate::testing::real::{Instance, Lan};
use crate::types::{
    AccessRole, AgentRuntime, DelegationStatus, InboxStatus, InboxType, MessageKind,
};

#[tokio::test]
async fn the_first_time_two_instances_meet_each_shows_the_other_as_secure_marked_as_a_new_device_with_the_safety_code_of_its_certificate(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;

    // What bob's announcement alone makes of it: an instance that can be
    // talked to, shown with the certificate it announces with, where it says
    // it is, and the code of that certificate. No mark yet, for nothing has
    // been proved; and no groups, for none have been read.
    let seen = alice.state().await;
    assert!(
        find(&seen, &alice).is_none(),
        "this instance is in its own list: {}",
        at(&seen, "discovery.peers")
    );
    assert_eq!(list(&seen, "discovery.peers").len(), 1, "{seen}");
    assert_eq!(shown(&seen, &bob, "link"), &json!("secure"));
    let bob_as_listed = listed(&seen, &bob);
    assert_eq!(text(bob_as_listed, "certificate"), bob.certificate());
    assert_eq!(text(bob_as_listed, "baseUrl"), bob.origin());
    assert_eq!(
        text(bob_as_listed, "safetyCode"),
        code_counted_here(&bob.certificate())
    );
    assert!(bob_as_listed.get("freshness").is_none(), "{bob_as_listed}");
    assert_eq!(at(bob_as_listed, "groups"), &json!([]));
    // The code is counted off a fingerprint of the certificate exactly as it
    // was signed, and of nothing else that came with it.
    assert_eq!(
        bob.fingerprint(),
        fingerprint_counted_here(&bob.certificate())
    );

    // The list is read over the channel, which is the first handshake between
    // them. That is what records bob, and marks it as a device met for the
    // first time, until the person says they know it.
    alice
        .wait_state("bob to be marked as met for the first time", |state| {
            shown(state, &bob, "freshness") == "newDevice"
        })
        .await;
    let seen = alice.state().await;
    assert_eq!(shown(&seen, &bob, "link"), &json!("secure"));
    assert_eq!(shown(&seen, &bob, "freshness"), &json!("newDevice"));
    assert_eq!(
        shown(&seen, &bob, "safetyCode"),
        &json!(code_counted_here(&bob.certificate()))
    );
    assert_eq!(shown(&seen, &bob, "groups"), &json!([]));
    assert!(
        listed(&seen, &bob).get("profileError").is_none(),
        "{}",
        listed(&seen, &bob)
    );

    // The same on bob's side, of alice.
    bob.wait_state("alice to be marked as met for the first time", |state| {
        shown(state, &alice, "freshness") == "newDevice"
    })
    .await;
    let seen = bob.state().await;
    assert!(
        find(&seen, &bob).is_none(),
        "{}",
        at(&seen, "discovery.peers")
    );
    assert_eq!(shown(&seen, &alice, "link"), &json!("secure"));
    assert_eq!(shown(&seen, &alice, "freshness"), &json!("newDevice"));
    assert_eq!(
        shown(&seen, &alice, "safetyCode"),
        &json!(code_counted_here(&alice.certificate()))
    );

    // This instance's own code, to be read off its screen by whoever asks for
    // it at the other one: counted here the same way, off this instance's
    // certificate.
    let seen = alice.state().await;
    assert_eq!(
        text(&seen, "discovery.local.safetyCode"),
        code_counted_here(&alice.certificate())
    );

    // Written down: that bob was met, by which certificate, and where it
    // proved itself. Nothing more, until the person says they know it or it
    // changes.
    let record = written_down(&alice, &bob).await;
    assert_eq!(text(&record, "fingerprint"), bob.fingerprint());
    assert_eq!(text(&record, "baseUrl"), bob.origin());
    assert!(!text(&record, "firstSeenAt").is_empty(), "{record}");
    has_keys(&record, &["baseUrl", "fingerprint", "firstSeenAt"]);

    lan.close().await;
}

#[tokio::test]
async fn the_groups_shown_of_an_instance_are_read_over_its_channel_and_are_none_once_it_shows_none()
{
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;
    named(&alice, "Mac Alice").await;
    let group = group_on(&alice, json!({ "name": "Shown to all" })).await;

    // The announcement says nothing of groups. What bob shows of alice was
    // asked of alice over the channel, and the answer says whose group it is
    // and how many are in it.
    bob.wait_state("alice's list to be read", |state| {
        at(listed(state, &alice), "groups")[0]["id"] == group.as_str()
    })
    .await;
    let seen = bob.state().await;
    let shown_of_alice = listed(&seen, &alice);
    let summaries = list(shown_of_alice, "groups");
    assert_eq!(summaries.len(), 1, "{shown_of_alice}");
    assert_eq!(text(&summaries[0], "id"), group);
    assert_eq!(text(&summaries[0], "name"), "Shown to all");
    assert_eq!(text(&summaries[0], "ownerName"), "Mac Alice");
    assert_eq!(number(&summaries[0], "memberCount"), 1);
    assert_eq!(text(&summaries[0], "joinPolicy"), "approval");
    assert!(
        shown_of_alice.get("profileError").is_none(),
        "{shown_of_alice}"
    );
    // And nothing of them was in what alice announced.
    let announced = bob
        .heard()
        .into_iter()
        .find(|peer| peer.instance_id == alice.id())
        .unwrap_or_else(|| panic!("alice is not heard of by bob"));
    assert!(announced.groups.is_empty(), "{announced:?}");
    assert!(alice.service().discovery_identity().groups.is_empty());

    // Said to show none: the list is asked for again, and answered with none.
    // When it was last read is kept by the service, so that the list bob
    // shows is known to have been read since alice said so, and is not merely
    // missing.
    alice
        .call("saveIdentity", json!([{ "advertiseGroups": false }]))
        .await;
    let said_at = tokio::time::Instant::now();
    bob.call("refresh", json!([])).await;
    bob.wait_for("alice's list to be read again", || {
        bob.kept_of(&alice.id())
            .is_some_and(|kept| kept.at >= said_at && kept.error.is_none())
    })
    .await;
    let kept = bob
        .kept_of(&alice.id())
        .unwrap_or_else(|| panic!("nothing is kept of alice's list"));
    assert!(kept.groups.is_empty(), "{:?}", kept.groups);
    let seen = bob.state().await;
    assert_eq!(shown(&seen, &alice, "groups"), &json!([]));
    assert!(
        listed(&seen, &alice).get("profileError").is_none(),
        "{}",
        listed(&seen, &alice)
    );
    // The group is all still there: it is who may see it that changed.
    let seen = alice.state().await;
    assert_eq!(list(&seen, "groups").len(), 1);
    assert_eq!(at(&seen, "discovery.local.groups"), &json!([]));

    // And shown again from the moment it says so.
    alice
        .call("saveIdentity", json!([{ "advertiseGroups": true }]))
        .await;
    let said_at = tokio::time::Instant::now();
    bob.call("refresh", json!([])).await;
    bob.wait_for("alice's list to be read a third time", || {
        bob.kept_of(&alice.id()).is_some_and(|kept| {
            kept.at >= said_at && kept.groups.iter().any(|summary| summary.id == group)
        })
    })
    .await;
    let seen = bob.state().await;
    assert_eq!(at(listed(&seen, &alice), "groups")[0]["id"], group.as_str());

    lan.close().await;
}

#[tokio::test]
async fn a_request_to_join_goes_over_the_channel_as_whoever_sent_it_and_the_owner_s_yes_lets_the_asker_in_at_once(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;
    named(&alice, "Mac Alice").await;
    named(&bob, "Mac Bob").await;
    let group = group_on(&alice, json!({ "name": "Design review" })).await;

    // Bob asks alice for the group over the channel, and is left waiting.
    let asked = bob
        .call("requestJoin", json!([alice.id(), group, "研发"]))
        .await;
    assert_eq!(text(&asked, "status"), "pending", "{asked}");
    assert!(asked.get("group").is_none(), "{asked}");
    assert!(bob.group(&group).is_none());
    let id = text(&asked, "id").to_string();

    // What reaches alice says who asked by the certificate the request came
    // in on, which is the only place its code can have come from: it is
    // bob's, as his own screen shows it. And that bob asked to be let in on
    // the yes, with nothing to take up afterwards.
    bob.wait_for("the request to arrive", || {
        alice.inbox().iter().any(|item| item.id == id)
    })
    .await;
    let request = entry(&alice.inbox(), &id).clone();
    assert_eq!(request.r#type, InboxType::JoinRequest);
    assert_eq!(request.from_peer_id, bob.id());
    assert_eq!(request.from_name, "Mac Bob");
    assert_eq!(
        request.from_safety_code.as_deref(),
        Some(code_counted_here(&bob.certificate()).as_str())
    );
    assert_eq!(request.role, "研发");
    assert_eq!(request.direct_join, Some(true));
    assert_eq!(request.status, InboxStatus::Pending);

    // Alice says yes: bob is in at once, and nothing is left for him to take
    // up.
    alice.call("decideJoinRequest", json!([&id, true])).await;
    bob.wait_for("to be let in", || bob.group(&group).is_some())
        .await;
    let joined = bob.the_group(&group);
    assert_eq!(row(&joined, &bob.id()).access_role, AccessRole::Member);
    assert_eq!(row(&joined, &bob.id()).role, "研发");
    assert_eq!(entry(&bob.inbox(), &id).status, InboxStatus::Accepted);
    assert!(
        bob.pending().is_empty(),
        "nothing is left for bob to take up: {:?}",
        bob.inbox()
    );
    // On alice's side the request is settled and the roster says two.
    assert_eq!(entry(&alice.inbox(), &id).status, InboxStatus::Approved);
    let held = alice.the_group(&group);
    assert_eq!(humans(&held).len(), 2);
    assert_eq!(row(&held, &bob.id()).access_role, AccessRole::Member);

    // And the two talk, both ways over the channel: what each one says is
    // kept by the other under the name it gave itself.
    let said = alice
        .call("sendMessage", json!([&group, "Welcome, Bob."]))
        .await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    let heard = arrived(&bob, &group, "Welcome, Bob.").await;
    assert_eq!(heard.sender_peer_id, alice.id());
    assert_eq!(heard.sender_name, "Mac Alice");
    assert_eq!(heard.kind, MessageKind::Human);

    let said = bob
        .call("sendMessage", json!([&group, "Thanks, Alice."]))
        .await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    let heard = arrived(&alice, &group, "Thanks, Alice.").await;
    assert_eq!(heard.sender_peer_id, bob.id());
    assert_eq!(heard.sender_name, "Mac Bob");

    // And it goes as whoever sent it, which is whoever the certificate on the
    // connection proved: what a request says of its sender is only checked
    // against that. The same request is sent twice. Over cara's own
    // connection it is taken, and cara is who alice sees as asking, by the
    // code of the certificate she came in on.
    let cara = lan.instance("cara").await;
    let asking = json!({
        "requestId": "cara-asks",
        "groupId": group,
        "requesterPeerId": cara.id(),
        "requesterName": "Mac Cara",
        "requestedRole": "研发",
        // Where the channel says this machine is reached, which is what the
        // service says in a request of its own.
        "baseUrl": cara.channel().identity().base_url,
        "directJoin": true,
    });
    let posted = |body: Value| PeerRequest {
        peer_id: String::new(),
        base_url: String::new(),
        method: "POST".to_string(),
        path: "/api/online-groups/join-requests".to_string(),
        access_token: None,
        body: Some(body),
        timeout_ms: None,
        sender_safety_code: None,
    };
    let (status, body) = cara.request(&alice, posted(asking.clone())).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(at(&body, "accepted"), &json!(true), "{body}");
    alice
        .wait_for("cara's request to arrive", || {
            alice.inbox().iter().any(|item| item.id == "cara-asks")
        })
        .await;
    let kept = entry(&alice.inbox(), "cara-asks").clone();
    assert_eq!(kept.from_peer_id, cara.id());
    assert_eq!(
        kept.from_safety_code.as_deref(),
        Some(code_counted_here(&cara.certificate()).as_str())
    );
    assert_eq!(kept.status, InboxStatus::Pending);

    // Over bob's connection, the same bytes say that cara asked. Alice reads
    // bob off the certificate, and the request names somebody else: it is
    // refused, with that said, and nothing is kept of it under either name.
    let (status, body) = bob.request(&alice, posted(asking)).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(text(&body, "error"), to_peer::JOIN_REQUEST_SENDER_MISMATCH);
    let inbox = alice.inbox();
    assert_eq!(
        inbox
            .iter()
            .filter(|item| item.from_peer_id == cara.id())
            .count(),
        1,
        "a second request was kept under cara's name: {inbox:?}"
    );
    assert_eq!(
        inbox
            .iter()
            .filter(|item| item.from_peer_id == bob.id())
            .count(),
        1,
        "the request bob sent was kept under his name: {inbox:?}"
    );
    assert_eq!(entry(&inbox, "cara-asks"), &kept);

    lan.close().await;
}

#[tokio::test]
async fn a_message_that_names_somebody_over_the_channel_marks_the_group_for_them_until_they_open_it(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;
    named(&alice, "Mac Alice").await;
    named(&bob, "Mac Bob").await;
    let group = group_on(&alice, json!({ "name": "Mentions" })).await;
    admitted(&alice, &bob, &group, "研发").await;

    let said = alice
        .call("sendMessage", json!([&group, "@Mac Bob 请看下这个"]))
        .await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    // Bob is named on both copies, the sender's own and the one that came
    // over the channel.
    assert_eq!(
        message(&alice.the_group(&group), "@Mac Bob 请看下这个")
            .mention_peer_ids
            .as_deref(),
        Some(&[bob.id()][..])
    );
    let heard = arrived(&bob, &group, "@Mac Bob 请看下这个").await;
    assert_eq!(heard.mention_peer_ids.as_deref(), Some(&[bob.id()][..]));

    // Which marks the group for bob, and for nobody else.
    bob.wait_state("the group to be marked", |state| {
        at(state, "mentionGroupIds") == &json!([group])
    })
    .await;
    assert_eq!(at(&alice.state().await, "mentionGroupIds"), &json!([]));

    // Until bob opens it.
    bob.call("setViewedGroup", json!([group])).await;
    assert_eq!(at(&bob.state().await, "mentionGroupIds"), &json!([]));

    lan.close().await;
}

#[tokio::test]
async fn an_invitation_comes_over_the_channel_with_the_code_of_who_sent_it_marked_new_and_taking_it_up_makes_the_guest_a_member(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let cara = lan.instance("cara").await;
    named(&alice, "Mac Alice").await;
    named(&cara, "Mac Cara").await;
    let group = group_on(
        &alice,
        json!({ "name": "By invitation", "joinPolicy": "invite-only" }),
    )
    .await;

    // Over the channel, to the instance itself: said by whom, in the body
    // and in the certificate alike.
    let sent = alice
        .call("invite", json!([&group, [cara.id()], "研发"]))
        .await;
    assert_eq!(sent, json!({ "invited": 1, "errors": [] }), "{sent}");
    cara.wait_for("the invitation to arrive", || has_an_invitation(&cara))
        .await;
    let invitation = cara
        .inbox()
        .into_iter()
        .find(|item| item.r#type == InboxType::Invitation)
        .unwrap_or_else(|| panic!("{} was not invited", cara.name()))
        .clone();
    assert_eq!(invitation.from_peer_id, alice.id());
    assert_eq!(
        invitation.from_safety_code.as_deref(),
        Some(code_counted_here(&alice.certificate()).as_str())
    );
    assert_eq!(invitation.status, InboxStatus::Pending);

    // As the window shows it, with the mark its sender is under now: alice
    // is a device cara has not said it knows.
    let seen = cara.state().await;
    let as_shown = inbox_entry(&seen, &invitation.id);
    assert_eq!(
        text(as_shown, "fromSafetyCode"),
        code_counted_here(&alice.certificate())
    );
    assert_eq!(at(as_shown, "fromFreshness"), &json!("newDevice"));

    // Taken up: asked of alice over the channel, and answered with the group.
    cara.call("acceptInvitation", json!([invitation.id, "研发"]))
        .await;
    let joined = cara.the_group(&group);
    assert_eq!(row(&joined, &cara.id()).access_role, AccessRole::Member);
    assert_eq!(row(&joined, &cara.id()).role, "研发");
    assert_eq!(
        entry(&cara.inbox(), &invitation.id).status,
        InboxStatus::Accepted
    );
    let held = alice.the_group(&group);
    assert_eq!(humans(&held).len(), 2);
    assert_eq!(row(&held, &cara.id()).role, "研发");

    // Once.
    cara.refused(
        "acceptInvitation",
        json!([invitation.id]),
        msg::INVITATION_GONE,
    )
    .await;

    lan.close().await;
}

#[tokio::test]
async fn a_task_handed_to_a_command_line_agent_of_another_instance_reaches_that_instance_s_host_over_the_channel_and_its_answer_comes_back_as_a_message(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let host = Arc::new(RecordingHost::with_cards(&[cli_card(
        "local_cli_claude",
        "Claude Code CLI",
    )]));
    host.answers(vec![Reply::Text("pong".to_string())]);
    let bob = lan.instance_with("bob", Arc::clone(&host)).await;
    named(&alice, "Mac Alice").await;
    named(&bob, "Mac Bob").await;
    let group = group_on(&alice, json!({ "name": "CLI at work" })).await;
    admitted(&alice, &bob, &group, "研发").await;

    // Bob brings its own command-line Agent in. The row reaches alice's copy
    // over the channel.
    bob.call(
        "addAgent",
        json!([
            &group,
            "local_cli_claude",
            Value::Null,
            "只读评估，不改任何文件。"
        ]),
    )
    .await;
    let bob_id = bob.id();
    alice
        .wait_for("the Agent on alice's copy", || {
            alice.group(&group).is_some_and(|held| {
                held.members.iter().any(|member| {
                    member.peer_id == bob_id && member.agent_runtime == Some(AgentRuntime::LocalCli)
                })
            })
        })
        .await;
    let cli = agent_row(&alice.the_group(&group), "local_cli_claude")
        .id
        .clone();

    // Alice hands the Agent a task. It is somebody else's Agent, so nothing
    // runs on her word: it waits for bob.
    let handed = alice
        .call(
            "createDelegation",
            json!([&group, &cli, "这个方案有什么风险？"]),
        )
        .await;
    assert_eq!(at(&handed, "executed"), &json!(false), "{handed}");
    assert_eq!(text(&handed, "delegation.status"), "pending_owner_approval");
    let delegation_id = text(&handed, "delegation.id").to_string();
    bob.wait_for("the task on bob's copy", || {
        bob.group(&group).is_some_and(|held| {
            held.delegations.iter().any(|delegation| {
                delegation.id == delegation_id
                    && delegation.status == DelegationStatus::PendingOwnerApproval
            })
        })
    })
    .await;
    assert!(bob.host().asked(request::RUN_AGENT).is_empty());

    // Bob says yes, and only then is the host of his instance asked.
    bob.call("decideDelegation", json!([&group, &delegation_id, true]))
        .await;
    let answer = arrived(&alice, &group, "pong").await;
    assert_eq!(answer.kind, MessageKind::Agent);
    assert_eq!(answer.sender_peer_id, bob.id());
    assert_eq!(answer.sender_name, "Claude Code CLI");
    assert_eq!(
        answer.delegation_id.as_deref(),
        Some(delegation_id.as_str())
    );
    let asked = bob.host().asked(request::RUN_AGENT);
    assert_eq!(asked.len(), 1);
    assert_eq!(text(&asked[0], "agentId"), "local_cli_claude");
    assert_eq!(text(&asked[0], "task"), "这个方案有什么风险？");
    assert_eq!(text(&asked[0], "groupName"), "CLI at work");
    // And the task is over on the copy it was handed from.
    alice
        .wait_for("the task to be finished on alice's copy", || {
            alice.group(&group).is_some_and(|held| {
                held.delegations.iter().any(|delegation| {
                    delegation.id == delegation_id
                        && delegation.status == DelegationStatus::Completed
                })
            })
        })
        .await;

    lan.close().await;
}

#[tokio::test]
async fn an_admin_s_yes_to_a_request_lets_the_asker_in_at_once_over_the_channel() {
    let lan = Lan::new();
    let owner = lan.instance("owner").await;
    let admin = lan.instance("admin").await;
    let asker = lan.instance("asker").await;
    named(&owner, "Mac Owner").await;
    named(&admin, "Mac Admin").await;
    named(&asker, "Mac Asker").await;
    let group = group_on(&owner, json!({ "name": "With an admin" })).await;
    admitted(&owner, &admin, &group, "研发").await;
    made_admin(&owner, &admin, &group).await;

    // The asker asks the admin, who is one of those whose yes settles a
    // request: the asked instance says which those are.
    let asked = asker
        .call("requestJoin", json!([admin.id(), group, "研发"]))
        .await;
    let id = text(&asked, "id").to_string();
    assert_eq!(
        at(&asked, "answerableBy"),
        &json!([owner.id(), admin.id()]),
        "{asked}"
    );
    admin
        .wait_for("the request on the admin's copy", || {
            is_waiting(&admin, &id)
        })
        .await;
    let held = entry(&admin.inbox(), &id).clone();
    assert_eq!(held.from_peer_id, asker.id());
    assert_eq!(
        held.from_safety_code.as_deref(),
        Some(code_counted_here(&asker.certificate()).as_str())
    );

    // The admin says yes: the asker is in at once, with nothing to take up.
    admin.call("decideJoinRequest", json!([&id, true])).await;
    asker
        .wait_for("to be let in", || asker.group(&group).is_some())
        .await;
    let joined = asker.the_group(&group);
    assert_eq!(row(&joined, &asker.id()).role, "研发");
    assert_eq!(row(&joined, &admin.id()).access_role, AccessRole::Admin);
    assert_eq!(entry(&asker.inbox(), &id).status, InboxStatus::Accepted);
    assert!(asker.pending().is_empty(), "{:?}", asker.inbox());

    // The request is closed on every copy that held it, and the owner's
    // roster has the asker.
    assert_eq!(entry(&admin.inbox(), &id).status, InboxStatus::Approved);
    owner
        .wait_for(
            "the owner's copy to be closed and its roster to grow",
            || {
                owner
                    .inbox()
                    .iter()
                    .any(|item| item.id == id && item.status == InboxStatus::Approved)
                    && owner
                        .group(&group)
                        .is_some_and(|held| humans(&held).len() == 3)
            },
        )
        .await;

    lan.close().await;
}

#[tokio::test]
async fn once_made_a_plain_member_again_an_admin_s_yes_to_a_request_is_refused_and_the_asker_keeps_waiting(
) {
    let lan = Lan::new();
    let owner = lan.instance("owner").await;
    let admin = lan.instance("admin").await;
    let asker = lan.instance("asker").await;
    let group = group_on(&owner, json!({ "name": "An admin for a while" })).await;
    admitted(&owner, &admin, &group, "研发").await;
    made_admin(&owner, &admin, &group).await;

    // A request waiting on the admin's copy, which the admin could say yes to.
    let asked = asker
        .call("requestJoin", json!([admin.id(), group, "研发"]))
        .await;
    let id = text(&asked, "id").to_string();
    admin
        .wait_for("the request on the admin's copy", || {
            is_waiting(&admin, &id)
        })
        .await;

    // The owner makes the admin a plain member again, and tells everyone so
    // over the channel. The admin's own copy says so.
    made_member(&owner, &admin, &group).await;

    // From then on the admin's yes is refused, on the admin's own instance
    // and in the owner's words.
    assert_eq!(
        admin
            .refused("decideJoinRequest", json!([&id, true]), msg::ADMINS_ONLY)
            .await,
        code::FORBIDDEN
    );
    // And the request is where it was: waiting on the admin's copy and on the
    // asker's, with the asker still outside.
    assert!(is_waiting(&admin, &id));
    assert!(is_waiting(&asker, &id));
    assert!(asker.group(&group).is_none());

    lan.close().await;
}

#[tokio::test]
async fn an_invitation_an_admin_signed_before_they_stopped_being_one_is_worth_nothing_once_they_are_a_plain_member_again(
) {
    let lan = Lan::new();
    let owner = lan.instance("owner").await;
    let admin = lan.instance("admin").await;
    let guest = lan.instance("guest").await;
    let group = group_on(&owner, json!({ "name": "Signed by an admin" })).await;
    admitted(&owner, &admin, &group, "研发").await;
    made_admin(&owner, &admin, &group).await;

    // An admin holds no credential of its own: the first time it invites
    // somebody it reads the owner's off the owner over the channel.
    let owners = credential(&owner, &group);
    assert!(!owners.is_empty());
    assert_eq!(credential(&admin, &group), "");
    let sent = admin
        .call("invite", json!([&group, [guest.id()], "研发"]))
        .await;
    assert_eq!(sent, json!({ "invited": 1, "errors": [] }), "{sent}");
    assert_eq!(credential(&admin, &group), owners);
    guest
        .wait_for("the invitation to arrive", || has_an_invitation(&guest))
        .await;
    let invitation = guest
        .inbox()
        .into_iter()
        .find(|item| item.r#type == InboxType::Invitation)
        .unwrap_or_else(|| panic!("{} was not invited", guest.name()))
        .clone();
    assert_eq!(invitation.from_peer_id, admin.id());
    assert_eq!(invitation.invite_token.as_deref(), Some(owners.as_str()));
    assert_eq!(
        invitation.from_safety_code.as_deref(),
        Some(code_counted_here(&admin.certificate()).as_str())
    );

    // The owner makes the admin a plain member again. Off the admin's copy
    // the credential it cached is gone, and it can no longer invite anybody.
    made_member(&owner, &admin, &group).await;
    assert_eq!(credential(&admin, &group), "");
    assert_eq!(
        admin
            .refused("invite", json!([&group, [guest.id()]]), msg::ADMINS_ONLY)
            .await,
        code::FORBIDDEN
    );
    // The owner made another, so the one the guest holds is honoured by
    // nobody: the admin's copy has none, and the owner's is no longer it.
    let now = credential(&owner, &group);
    assert!(!now.is_empty());
    assert_ne!(now, owners);

    // The guest takes it up: asked of the admin over the channel, and
    // refused there.
    assert_eq!(
        guest
            .refused(
                "acceptInvitation",
                json!([invitation.id]),
                &format!("HTTP 400: {}", to_peer::INVITE_TOKEN_INVALID),
            )
            .await,
        code::UNAVAILABLE
    );
    assert!(guest.group(&group).is_none());
    assert!(is_waiting(&guest, &invitation.id));

    lan.close().await;
}

/// Makes `member` an admin of one of `owner`'s groups, and waits for the
/// member's own copy to say so.
async fn made_admin(owner: &Instance, member: &Instance, group: &str) {
    owner
        .call("setMemberAccessRole", json!([group, member.id(), "admin"]))
        .await;
    member
        .wait_for("to be an admin on its own copy", || {
            member
                .group(group)
                .is_some_and(|held| row(&held, &member.id()).access_role == AccessRole::Admin)
        })
        .await;
}

/// The same, back to a plain member.
async fn made_member(owner: &Instance, member: &Instance, group: &str) {
    owner
        .call("setMemberAccessRole", json!([group, member.id(), "member"]))
        .await;
    member
        .wait_for("to be a plain member on its own copy", || {
            member
                .group(group)
                .is_some_and(|held| row(&held, &member.id()).access_role == AccessRole::Member)
        })
        .await;
}
