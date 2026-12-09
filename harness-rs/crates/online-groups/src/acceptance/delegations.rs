//! Tasks handed to Agents: who may hand one over, whose word is needed before
//! an Agent of somebody else's runs, what the host's answer turns into, and a
//! run cut off by a restart.
//!
//! Ports the TypeScript suite's scenarios of a delegation that cannot arrive
//! approved, of an Agent handing a task on to another of the same owner's, of
//! a command-line platform as a group member and as the one answering an
//! @-name, and of an Agent given no note. The host's answers and the restart
//! are this crate's own: the suite ran a real command-line stand-in for them.

use std::sync::Arc;

use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::Notify;
use worldbase_lan::bridge::request;

use super::{
    agent_member, agent_of, at, delegated, display_name, group_on, has_keys_with, invite_into,
    list, member_row, post, said, said_on, text,
};
use crate::error::code;
use crate::messages::{self as msg, to_peer};
use crate::service::Shared;
use crate::testing::host::{agent_card, RecordingHost, Reply};
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{
    AgentRuntime, Delegation, DelegationStatus, MemberKind, MessageKind, AGENT_DESCRIPTION_MAX,
    AGENT_NAME_MAX,
};

/// The keys a delegation has (`OnlineGroupDelegation`), the optional ones
/// left out.
const DELEGATION_KEYS: &[&str] = &[
    "id",
    "groupId",
    "fromPeerId",
    "fromName",
    "toAgentMemberId",
    "toAgentName",
    "toOwnerPeerId",
    "task",
    "status",
    "createdAt",
    "updatedAt",
];

/// Puts an instance into the group the way the suite's remote instance was
/// put in: by the invitation credential, saying which instance it is.
async fn admitted(node: &Node, owner: &Node, group: &str, name: &str, role: &str) {
    let record = owner.group_file(group);
    let answer = sent(
        node,
        owner,
        format!("/api/online-groups/{group}/accept-invite"),
        json!({
            "inviteToken": text(&record, "inviteToken"),
            "peerId": node.id(),
            "displayName": name,
            "role": role,
            "baseUrl": node.url(),
        }),
        None,
    )
    .await;
    assert_eq!(answer.0, 200, "{}", answer.1);
}

/// Says something to another instance as the TypeScript suite spelled it, and
/// returns the status and the body.
async fn sent(
    from: &Node,
    to: &Node,
    path: String,
    body: Value,
    token: Option<&str>,
) -> (u16, Value) {
    from.request(to, post(path, body, token)).await
}

/// The card of a command-line platform, as the suite's host knew it.
fn cli_card(id: &str, name: &str) -> Value {
    let mut card = agent_card(id, name);
    let fields = card.as_object_mut().expect("a card is an object");
    fields.insert("providerId".to_string(), json!("local-cli"));
    fields.insert("modelId".to_string(), json!("claude"));
    fields.insert("icon".to_string(), json!("⌘"));
    card
}

/// Says `content` in `group` as `speaker`, sure that it reached everybody.
async fn say(speaker: &Node, group: &str, content: &str) {
    let said = speaker.call("sendMessage", json!([group, content])).await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{}", said);
}

/// The task handed to `target` by the newest message, as `node` has it.
#[track_caller]
fn hand_over(node: &Node, group: &str, target: &str) -> Delegation {
    node.the_group(group)
        .delegations
        .into_iter()
        .find(|delegation| delegation.to_agent_member_id == target)
        .unwrap_or_else(|| panic!("{} has no task for {target}", node.name))
}

/// A test pattern, compiled.
fn pattern(text: &str) -> Regex {
    Regex::new(text).unwrap_or_else(|error| panic!("{text:?} is not a pattern: {error}"))
}

/// Asserts that every one of these patterns is in `context`, naming the one
/// that is not.
#[track_caller]
fn all_in(context: &str, patterns: &[&str]) {
    for wanted in patterns {
        assert!(
            pattern(wanted).is_match(context),
            "the Agent was not told {wanted:?}: {context}"
        );
    }
}

#[tokio::test]
async fn a_dropped_mention_message_is_recovered_before_its_approval() {
    let network = Network::new();
    let owner = network.node_with(
        "owner",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let peer = network.node("peer");
    let group = group_on(&owner, json!({ "name": "Message recovery" })).await;
    invite_into(&owner, &peer, &group, "Member").await;
    owner.call("addAgent", json!([group, "agent_b"])).await;
    let agent = agent_member(&owner, &group, "agent_b");
    peer.wait_for("the invited Agent", || {
        peer.the_group(&group).member_by_id(&agent.id).is_some()
    })
    .await;
    let messages_path = Shared::group_path(&group, "/messages");
    owner.channel.answer_next_under(
        &messages_path,
        503,
        json!({ "error": "message delivery unavailable" }),
    );
    let content = "@Analyst B please recover this message";
    let sent = peer.call("sendMessage", json!([group, content])).await;
    assert_eq!(list(&sent, "deliveryErrors").len(), 1);
    owner
        .wait_for("the approval", || {
            !owner.the_group(&group).delegations.is_empty()
        })
        .await;
    let message = said_on(&owner, &group, content);
    assert_eq!(message.id, text(&sent, "messageId"));
    assert_eq!(message.sender_peer_id, peer.id());
    assert_eq!(
        hand_over(&owner, &group, &agent.id).status,
        DelegationStatus::PendingOwnerApproval
    );
    assert!(owner.host.asked(request::RUN_AGENT).is_empty());
}

#[tokio::test]
async fn standing_agent_grants_are_private_scoped_and_revocable() {
    let network = Network::new();
    let host = Arc::new(RecordingHost::with_agents(&[
        ("agent_b", "Analyst B"),
        ("agent_c", "Analyst C"),
    ]));
    host.answers(vec![Reply::Text("A reply".to_string())]);
    let owner = network.node_with("owner", host.clone());
    let peer = network.node("peer");
    let other = network.node("other");
    let group = group_on(&owner, json!({ "name": "Standing access" })).await;
    invite_into(&owner, &peer, &group, "Member").await;
    invite_into(&owner, &other, &group, "Member").await;
    for agent_id in ["agent_b", "agent_c"] {
        owner.call("addAgent", json!([group, agent_id])).await;
    }
    let agent = agent_member(&owner, &group, "agent_b");
    let another_agent = agent_member(&owner, &group, "agent_c");
    assert_eq!(
        owner
            .call("setAgentGrants", json!([group, agent.id, [peer.id()]]))
            .await,
        json!([peer.id()])
    );
    let reopened = crate::store::Store::open(&network.root().join("owner")).unwrap();
    assert_eq!(reopened.agent_grants(&group).unwrap()[0].peer_id, peer.id());
    assert!(!owner
        .group_file(&group)
        .to_string()
        .contains("grantedPeerIds"));
    assert_eq!(
        owner
            .call("getAgentGrants", json!([group, another_agent.id]))
            .await,
        json!([])
    );

    let create = |member: &Node, agent_id: &str, task: &str| {
        json!([group, agent_id, task, null, member.id()])
    };
    let first = peer
        .call("createDelegation", create(&peer, &agent.id, "Allowed"))
        .await;
    let first_id = text(&first, "delegation.id");
    owner
        .wait_for("the authorized reply", || {
            delegated(&owner, &group, first_id).status == DelegationStatus::Completed
        })
        .await;
    assert_eq!(
        at(&host.asked(request::RUN_AGENT)[0], "standingGrant"),
        &json!(true)
    );

    let ungranted = other
        .call(
            "createDelegation",
            create(&other, &agent.id, "Needs approval"),
        )
        .await;
    assert_eq!(
        delegated(&owner, &group, text(&ungranted, "delegation.id")).status,
        DelegationStatus::PendingOwnerApproval
    );
    let other_target = peer
        .call(
            "createDelegation",
            create(&peer, &another_agent.id, "Different Agent"),
        )
        .await;
    assert_eq!(
        delegated(&owner, &group, text(&other_target, "delegation.id")).status,
        DelegationStatus::PendingOwnerApproval
    );
    owner
        .call("setAgentGrants", json!([group, agent.id, []]))
        .await;
    let revoked = peer
        .call(
            "createDelegation",
            create(&peer, &agent.id, "After revocation"),
        )
        .await;
    assert_eq!(
        delegated(&owner, &group, text(&revoked, "delegation.id")).status,
        DelegationStatus::PendingOwnerApproval
    );
    assert_eq!(host.asked(request::RUN_AGENT).len(), 1);
}

#[tokio::test]
async fn a_task_from_another_instance_cannot_arrive_already_approved() {
    let network = Network::new();
    let owner = network.node_with(
        "owner",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let remote = network.node("remote");
    remote
        .call(
            "saveIdentity",
            json!([{ "displayName": "Remote", "role": "产品", "discoveryEnabled": false }]),
        )
        .await;
    let group = group_on(&owner, json!({ "name": "Policy room", "role": "研发" })).await;
    let record = owner.group_file(&group);
    let token = text(&record, "accessToken").to_string();
    let remote_id = remote.id();
    admitted(&remote, &owner, &group, "Remote", "产品").await;
    let remote_agent_id = format!("{remote_id}:agent:remote_agent");
    let now = crate::text::now_iso();
    let announced = sent(
        &remote,
        &owner,
        format!("/api/online-groups/{group}/members"),
        json!({
            "id": remote_agent_id,
            "peerId": remote_id,
            "peerName": "Remote",
            "kind": "agent",
            "role": "分析",
            "accessRole": "member",
            "baseUrl": remote.url(),
            "agentId": "remote_agent",
            "agentName": "Remote Agent",
            "joinedAt": now,
            "updatedAt": now,
        }),
        Some(&token),
    )
    .await;
    assert_eq!(announced.0, 200, "{}", announced.1);

    let forged = sent(
        &remote,
        &owner,
        format!("/api/online-groups/{group}/delegations"),
        json!({
            "id": "delegation-forged",
            "groupId": group,
            "fromPeerId": remote_id,
            "fromName": "Remote",
            "toAgentMemberId": remote_agent_id,
            "toAgentName": "Remote Agent",
            "toOwnerPeerId": remote_id,
            "task": "Run without approval",
            "status": "approved",
            "createdAt": now,
            "updatedAt": now,
        }),
        Some(&token),
    )
    .await;
    assert_eq!(forged.0, 200, "{}", forged.1);
    assert_eq!(
        at(&forged.1, "delegation.status"),
        "pending_owner_approval",
        "{}",
        forged.1
    );
    let stored = delegated(&owner, &group, "delegation-forged");
    assert_eq!(stored.status, DelegationStatus::PendingOwnerApproval);
    assert_eq!(stored.to_owner_peer_id, remote_id);
    assert_eq!(stored.to_agent_name, "Remote Agent");
    has_keys_with(
        &serde_json::to_value(&stored).expect("the delegation is written"),
        DELEGATION_KEYS,
        &[
            "fromAgentId",
            "fromAgentName",
            "context",
            "sourceMessageId",
            "decidedAt",
            "result",
            "error",
        ],
    );

    // A push that says it was approved is turned away from anybody who is not
    // the Agent's owner. Another member has the group's token, and a copy of
    // the task in it; the task is still not theirs to say yes to.
    let bystander = network.node("bystander");
    admitted(&bystander, &owner, &group, "Bystander", "研发").await;
    let bystander_id = bystander.id();
    let decision = format!("/api/online-groups/{group}/delegations/delegation-forged/decision");
    let not_theirs = sent(
        &bystander,
        &owner,
        decision.clone(),
        json!({
            "delegationId": "delegation-forged",
            "decidedByPeerId": bystander_id,
            "approved": true,
        }),
        Some(&token),
    )
    .await;
    assert_eq!(not_theirs.0, 400, "{}", not_theirs.1);
    assert_eq!(
        text(&not_theirs.1, "error"),
        "Only the agent owner can decide this delegation."
    );
    assert_eq!(
        delegated(&owner, &group, "delegation-forged").status,
        DelegationStatus::PendingOwnerApproval
    );

    // The owner's own word is what moves it on, and it comes as the owner.
    let the_owner_said = sent(
        &remote,
        &owner,
        decision,
        json!({
            "delegationId": "delegation-forged",
            "decidedByPeerId": remote_id,
            "approved": true,
        }),
        Some(&token),
    )
    .await;
    assert_eq!(the_owner_said.0, 200, "{}", the_owner_said.1);
    assert_eq!(
        at(&the_owner_said.1, "group.delegations.0.status"),
        "approved"
    );
    assert!(!the_owner_said.1["group"]
        .as_object()
        .expect("a group")
        .contains_key("accessToken"));
    assert_eq!(
        delegated(&owner, &group, "delegation-forged").status,
        DelegationStatus::Approved
    );
    // Nothing ran for it here: the Agent is the other instance's, and this
    // copy only keeps the record.
    assert!(owner.host.asked(request::RUN_AGENT).is_empty());
}

#[tokio::test]
async fn a_delegation_is_only_taken_from_who_it_says_it_is_from_and_for_an_agent_of_the_group() {
    let network = Network::new();
    let owner = network.node_with(
        "owner",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let other = network.node_with(
        "other",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let group = group_on(&owner, json!({ "name": "By certificate" })).await;
    invite_into(&owner, &other, &group, "研发").await;
    // The task is for the owner's Agent; the other instance's Agent is not in
    // the group, so nothing of its own could be handed on.
    owner.call("addAgent", json!([group, "agent_b"])).await;
    let token = owner.the_group(&group).access_token;
    let (owner_id, other_id) = (owner.id(), other.id());
    let owner_agent_id = format!("{owner_id}:agent:agent_b");
    let path = format!("/api/online-groups/{group}/delegations");
    let a_delegation = |id: &str, from: &str| {
        json!({
            "id": id,
            "groupId": group,
            "fromPeerId": from,
            "fromName": "Whoever",
            "toAgentMemberId": owner_agent_id,
            "toAgentName": "Analyst B",
            "toOwnerPeerId": owner_id,
            "task": "Look into it",
        })
    };
    let the_error = |answer: &(u16, Value)| (answer.0, text(&answer.1, "error").to_string());

    // Sent by the other instance, saying the owner sent it.
    let mimicking = sent(
        &other,
        &owner,
        path.clone(),
        a_delegation("d-mimic", &owner_id),
        Some(&token),
    )
    .await;
    assert_eq!(
        the_error(&mimicking),
        (
            400,
            "Delegation sender identity does not match the requesting peer.".to_string()
        )
    );
    // For a row that is a person, and naming an owner other than the row has.
    let to_a_person = sent(
        &other,
        &owner,
        path.clone(),
        json!({
            "id": "d-person",
            "groupId": group,
            "fromPeerId": other_id,
            "toAgentMemberId": member_row(&owner, &group, &owner_id).id,
            "toOwnerPeerId": owner_id,
            "task": "Look into it",
        }),
        Some(&token),
    )
    .await;
    assert_eq!(
        the_error(&to_a_person),
        (400, "Delegation target is not a group agent.".to_string())
    );
    let mut wrong_owner = a_delegation("d-owner", &other_id);
    wrong_owner["toOwnerPeerId"] = json!(other_id);
    let to_wrong_owner = sent(&other, &owner, path.clone(), wrong_owner, Some(&token)).await;
    assert_eq!(
        the_error(&to_wrong_owner),
        (400, "Delegation target is not a group agent.".to_string())
    );
    // Said to come from an Agent the sender does not own.
    let mut foreign = a_delegation("d-foreign", &other_id);
    foreign["fromAgentId"] = json!("agent_b");
    let from_foreign = sent(&other, &owner, path.clone(), foreign, Some(&token)).await;
    assert_eq!(
        the_error(&from_foreign),
        (
            400,
            "Delegation source Agent does not belong to the sending peer.".to_string()
        )
    );
    // For another group than the one in the path.
    let mut elsewhere = a_delegation("d-elsewhere", &other_id);
    elsewhere["groupId"] = json!("another-group");
    let wrong_group = sent(&other, &owner, path, elsewhere, Some(&token)).await;
    assert_eq!(
        the_error(&wrong_group),
        (400, "Invalid delegation payload.".to_string())
    );
    assert!(owner.the_group(&group).delegations.is_empty());

    // The honest one is made the way an instance makes one, so that the one
    // who asked keeps it too. It waits for the owner, and nothing runs while
    // it does.
    let made = other
        .call(
            "createDelegation",
            json!([group, owner_agent_id, "Look into it"]),
        )
        .await;
    assert_eq!(at(&made, "executed"), &json!(false), "{made}");
    let real_id = text(at(&made, "delegation"), "id").to_string();
    owner
        .wait_for("the task on the owner's copy", || {
            owner.group(&group).is_some_and(|group| {
                group
                    .delegations
                    .iter()
                    .any(|delegation| delegation.id == real_id)
            })
        })
        .await;
    let waiting = delegated(&owner, &group, &real_id);
    assert_eq!(waiting.status, DelegationStatus::PendingOwnerApproval);
    assert_eq!(waiting.from_peer_id, other_id);
    assert_eq!(waiting.to_owner_peer_id, owner_id);
    assert!(owner.host.asked(request::RUN_AGENT).is_empty());

    // Only the owner of the Agent says yes, and only as itself.
    let decision = format!("/api/online-groups/{group}/delegations/{real_id}/decision");
    let say_yes =
        |by: &str| json!({ "delegationId": real_id, "decidedByPeerId": by, "approved": true });
    let not_mine = sent(
        &other,
        &owner,
        decision.clone(),
        say_yes(&owner_id),
        Some(&token),
    )
    .await;
    assert_eq!(
        the_error(&not_mine),
        (
            400,
            "Delegation decision identity does not match the requesting peer.".to_string()
        )
    );
    let unknown = sent(
        &other,
        &owner,
        format!("/api/online-groups/{group}/delegations/no-such-one/decision"),
        say_yes(&other_id),
        Some(&token),
    )
    .await;
    // There is no such task: the words say so, and they go by the status
    // that says it.
    assert_eq!(
        the_error(&unknown),
        (404, "Delegation not found.".to_string())
    );

    // The owner says no. The other instance misses the news, so its copy still
    // has the task waiting until it reads the group again.
    network
        .channel("other")
        .expect("the other instance is on the network")
        .drop_next_under(&Shared::group_path(
            &group,
            &format!("/delegations/{real_id}/decision"),
        ));
    owner
        .call("decideDelegation", json!([group, real_id, false]))
        .await;
    assert_eq!(
        delegated(&owner, &group, &real_id).status,
        DelegationStatus::Rejected
    );
    other.settle().await;
    assert_eq!(
        delegated(&other, &group, &real_id).status,
        DelegationStatus::PendingOwnerApproval
    );
    other.call("sync", json!([group])).await;
    assert_eq!(
        delegated(&other, &group, &real_id).status,
        DelegationStatus::Rejected
    );
    assert!(owner.host.asked(request::RUN_AGENT).is_empty());
    // Answered once, it is not answered again.
    assert_eq!(
        owner
            .refused(
                "decideDelegation",
                json!([group, real_id, true]),
                msg::DELEGATION_ALREADY_DECIDED
            )
            .await,
        code::INVALID_ARGUMENT
    );
    // Nor is a task of somebody else's Agent for this instance to answer.
    let elsewhere = group_on(&other, json!({ "name": "Theirs" })).await;
    invite_into(&other, &owner, &elsewhere, "研发").await;
    other.call("addAgent", json!([elsewhere, "agent_b"])).await;
    let theirs = agent_of(&other, &elsewhere, &other.id(), "agent_b");
    owner
        .wait_for("the other instance's Agent on the owner's copy", || {
            owner
                .the_group(&elsewhere)
                .members
                .iter()
                .any(|row| row.id == theirs.id)
        })
        .await;
    let made = other
        .call(
            "createDelegation",
            json!([elsewhere, theirs.id, "Look into it"]),
        )
        .await;
    let waiting_id = text(at(&made, "delegation"), "id").to_string();
    owner
        .wait_for("the task on the owner's copy", || {
            owner
                .the_group(&elsewhere)
                .delegations
                .iter()
                .any(|delegation| delegation.id == waiting_id)
        })
        .await;
    assert_eq!(
        owner
            .refused(
                "decideDelegation",
                json!([elsewhere, waiting_id, true]),
                msg::DELEGATION_OWNER_DECIDES
            )
            .await,
        code::FORBIDDEN
    );
}

#[tokio::test]
async fn an_agent_that_names_another_of_the_same_owner_s_agents_hands_the_task_over_and_that_one_answers(
) {
    let network = Network::new();
    let host = Arc::new(RecordingHost::with_agents(&[
        ("agent_a", "Planner A"),
        ("agent_b", "Analyst B"),
    ]));
    host.answers(vec![
        Reply::Text("@Analyst B 请接手：整理发布风险".to_string()),
        Reply::Text("Analyst B 已接手并整理完成".to_string()),
    ]);
    let owner = network.node_with("owner", Arc::clone(&host));
    let group = group_on(
        &owner,
        json!({ "name": "Agent handoff room", "role": "研发" }),
    )
    .await;
    owner.call("addAgent", json!([group, "agent_a"])).await;
    let with_both = owner.call("addAgent", json!([group, "agent_b"])).await;
    let planner = agent_member(&owner, &group, "agent_a");
    let analyst = agent_member(&owner, &group, "agent_b");
    assert!(list(&with_both, "members")
        .iter()
        .any(|member| member["agentId"] == "agent_a"));

    let sent = owner
        .call("runAgentMessage", json!([group, planner.id, "请先做规划"]))
        .await;
    assert!(list(&sent, "group.messages").iter().any(|message| {
        message["kind"] == "agent" && text(message, "content").contains("@Analyst B")
    }));

    // Both Agents are the owner's, so the hand-over is made and run at once,
    // and the answer goes into the timeline as the second Agent's message.
    owner
        .wait_for("the hand-over and its answer", || {
            let stored = owner.the_group(&group);
            stored.messages.iter().any(|message| {
                message.kind == MessageKind::Agent
                    && message.sender_name == "Analyst B"
                    && message.content.contains("已接手")
            }) && stored.delegations.iter().any(|delegation| {
                delegation.from_agent_id.as_deref() == Some("agent_a")
                    && delegation.to_agent_member_id == analyst.id
                    && delegation.status == DelegationStatus::Completed
            })
        })
        .await;

    let ran: Vec<Value> = host
        .requests()
        .into_iter()
        .filter(|(kind, _)| kind == request::RUN_AGENT)
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(
        ran.iter()
            .map(|payload| at(payload, "agentId").clone())
            .collect::<Vec<_>>(),
        vec![json!("agent_a"), json!("agent_b")]
    );
    all_in(text(&ran[0], "context"), &[r"直接在回复中用 @Agent名称"]);
    all_in(text(&ran[1], "task"), &[r"整理发布风险"]);
    let hand_over = delegated(&owner, &group, &hand_over(&owner, &group, &analyst.id).id);
    assert_eq!(hand_over.from_peer_id, owner.id());
    assert_eq!(hand_over.from_agent_name.as_deref(), Some("Planner A"));
    assert_eq!(hand_over.to_owner_peer_id, owner.id());
    assert_eq!(hand_over.status, DelegationStatus::Completed);
    assert!(hand_over
        .result
        .as_deref()
        .is_some_and(|result| result.contains("已接手")));
    // The answer names nobody else, so nothing further was handed over.
    assert_eq!(owner.the_group(&group).delegations.len(), 1);
}

#[tokio::test]
async fn two_instances_of_one_cli_are_distinct_members_and_run_by_their_own_ids() {
    let network = Network::new();
    let host = Arc::new(RecordingHost::with_cards(&[cli_card(
        "local_cli_codex",
        "Codex CLI",
    )]));
    host.answers(vec![
        Reply::Text("Reviewed".to_string()),
        Reply::Text("Planned".to_string()),
    ]);
    let owner = network.node_with("owner", host.clone());
    let peer = network.node("peer");
    let group = group_on(&owner, json!({ "name": "Several Codex roles" })).await;
    invite_into(&owner, &peer, &group, "Member").await;
    let reviewer = "11111111111111111111111111111111";
    let planner = "22222222222222222222222222222222";
    let invite =
        |label: &str, key: &str| json!([group, "local_cli_codex", null, "CLI role", label, key]);
    owner.call("addAgent", invite("Reviewer", reviewer)).await;
    owner.call("addAgent", invite("Planner", planner)).await;
    let reviewer = agent_member(&owner, &group, &format!("local_worker_codex_{reviewer}"));
    let planner = agent_member(&owner, &group, &format!("local_worker_codex_{planner}"));
    assert_ne!(reviewer.id, planner.id);
    peer.wait_for("both CLI rows", || {
        let copy = peer.the_group(&group);
        [&reviewer, &planner].into_iter().all(|row| {
            copy.member_by_id(&row.id)
                .is_some_and(|member| member.agent_runtime == Some(AgentRuntime::LocalCli))
        })
    })
    .await;
    assert_eq!(
        owner
            .refused(
                "addAgent",
                invite("Reviewer", "33333333333333333333333333333333"),
                msg::AGENT_NAME_TAKEN
            )
            .await,
        code::INVALID_ARGUMENT
    );
    for (row, question, reply) in [
        (&reviewer, "@Reviewer check the draft", "Reviewed"),
        (&planner, "@Planner plan the work", "Planned"),
    ] {
        say(&owner, &group, question).await;
        owner
            .wait_for("the reply from the addressed instance", || {
                owner.the_group(&group).delegations.iter().any(|task| {
                    task.to_agent_member_id == row.id && task.result.as_deref() == Some(reply)
                })
            })
            .await;
    }
    let runs = host.asked(request::RUN_AGENT);
    assert_eq!(runs[0]["agentId"], json!(reviewer.agent_id));
    assert_eq!(runs[1]["agentId"], json!(planner.agent_id));
    owner.call("removeAgent", json!([group, reviewer.id])).await;
    assert!(owner.the_group(&group).member_by_id(&reviewer.id).is_none());
    assert!(peer.the_group(&group).member_by_id(&planner.id).is_some());
}

#[tokio::test]
async fn an_installed_local_cli_platform_joins_as_an_agent_that_the_others_can_recognise() {
    let network = Network::new();
    let cards = [
        agent_card("agent_b", "Analyst B"),
        cli_card("local_cli_claude", "Claude Code CLI"),
    ];
    let owner = network.node_with("owner", Arc::new(RecordingHost::with_cards(&cards)));
    let peer = network.node("peer");
    let group = group_on(&owner, json!({ "name": "CLI in the group" })).await;
    invite_into(&owner, &peer, &group, "研发").await;
    let owner_id = owner.id();

    let with_cli = owner
        .call("addAgent", json!([group, "local_cli_claude"]))
        .await;
    let cli_member = agent_of(&owner, &group, &owner_id, "local_cli_claude");
    let shown = list(&with_cli, "members")
        .iter()
        .find(|member| member["kind"] == "agent")
        .expect("the platform is in the group");
    assert_eq!(at(shown, "agentName"), "Claude Code CLI");
    assert_eq!(at(shown, "agentRuntime"), "local-cli");
    assert_eq!(at(shown, "agentDescription"), "Claude Code CLI description");
    assert_eq!(at(shown, "agentIcon"), "⌘");
    peer.wait_for("the platform on the peer's copy", || {
        agent_of(&peer, &group, &owner_id, "local_cli_claude").agent_runtime
            == Some(AgentRuntime::LocalCli)
    })
    .await;

    // A built-in Agent names no platform, and what its owner writes for it is
    // kept to the length a row can hold.
    let long_note = format!("长{}", "字".repeat(600));
    let with_both = owner
        .call(
            "addAgent",
            json!([group, "agent_b", Value::Null, long_note]),
        )
        .await;
    let built_in = agent_of(&owner, &group, &owner_id, "agent_b");
    assert!(built_in.agent_runtime.is_none());
    assert_eq!(
        built_in
            .agent_description
            .as_deref()
            .map(|note| note.chars().count()),
        Some(AGENT_DESCRIPTION_MAX)
    );
    assert!(list(&with_both, "members")
        .iter()
        .any(|member| member["agentId"] == "agent_b" && at(member, "agentRuntime").is_null()));
    assert_eq!(cli_member.agent_runtime, Some(AgentRuntime::LocalCli));
    peer.wait_for("the note on the peer's copy", || {
        agent_of(&peer, &group, &owner_id, "agent_b").agent_description
            == built_in.agent_description
    })
    .await;

    // Somebody with a copy of the group file is not in the group, and an
    // Agent this machine does not have cannot be put in.
    let record = owner.group_file(&group);
    let outsider = network.node_with_files(
        "outsider",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
        |dir| {
            crate::testing::node::write_json(&dir.join(format!("groups/{group}.json")), &record);
        },
    );
    assert_eq!(
        outsider
            .refused("addAgent", json!([group, "agent_b"]), "不是该群组的成员")
            .await,
        code::FORBIDDEN
    );
    assert_eq!(
        owner
            .refused("addAgent", json!([group, "local_cli_unknown"]), "不存在")
            .await,
        code::NOT_FOUND
    );
    // The two people and the two Agents.
    assert_eq!(peer.the_group(&group).members.len(), 4);
}

#[tokio::test]
async fn an_agent_joins_under_the_name_its_owner_gives_it_and_no_two_in_a_group_go_by_one_name() {
    let network = Network::new();
    let cards = [
        agent_card("agent_b", "Analyst B"),
        agent_card("agent_c", "Analyst C"),
        cli_card("local_cli_claude", "Claude Code CLI"),
    ];
    let owner = network.node_with("owner", Arc::new(RecordingHost::with_cards(&cards)));
    let member = network.node_with("member", Arc::new(RecordingHost::with_cards(&cards)));
    for (node, name) in [(&owner, "Mac Owner"), (&member, "Mac Member")] {
        node.call(
            "saveIdentity",
            json!([{ "displayName": name, "discoveryEnabled": false }]),
        )
        .await;
    }
    let group = group_on(&owner, json!({ "name": "By name" })).await;
    invite_into(&owner, &member, &group, "研发").await;
    let (owner_id, member_id) = (owner.id(), member.id());

    // The member's platform went in under the name it has on its machine: so
    // a window that cannot give a name sends it.
    member
        .call("addAgent", json!([group, "local_cli_claude"]))
        .await;
    assert!(owner
        .the_group(&group)
        .members
        .iter()
        .any(|row| row.kind == MemberKind::Agent && row.peer_id == member_id));

    // The owner's goes in under a name of the owner's choosing. That is what
    // it is called here, and so what an `@` names; the name it has on the
    // machine is what it is, and stays on the row as that.
    let with_cli = owner
        .call(
            "addAgent",
            json!([group, "local_cli_claude", Value::Null, "负责审稿", "审稿员"]),
        )
        .await;
    let mine = agent_of(&owner, &group, &owner_id, "local_cli_claude");
    assert_eq!(mine.agent_name.as_deref(), Some("审稿员"));
    assert_eq!(mine.role, "Claude Code CLI");
    assert_eq!(mine.agent_description.as_deref(), Some("负责审稿"));
    assert_eq!(mine.agent_runtime, Some(AgentRuntime::LocalCli));
    let shown = list(&with_cli, "members")
        .iter()
        .find(|row| row["id"] == mine.id)
        .expect("the platform is in the group");
    assert_eq!(at(shown, "agentName"), "审稿员");
    assert_eq!(at(shown, "role"), "Claude Code CLI");
    member
        .wait_for("the name on the member's copy", || {
            member
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.id == mine.id && row.agent_name.as_deref() == Some("审稿员"))
        })
        .await;

    // A name the group goes by already is refused: another Agent's, the
    // platform's own, or a person's. Alike whatever the case and the spaces.
    owner.call("addAgent", json!([group, "agent_b"])).await;
    for taken in [
        "Claude Code CLI",
        "claude code  cli",
        "Mac Owner",
        "Mac Member",
        "Analyst B",
    ] {
        let refused = owner
            .refused(
                "addAgent",
                json!([group, "agent_c", Value::Null, Value::Null, taken]),
                msg::AGENT_NAME_TAKEN,
            )
            .await;
        assert_eq!(refused, code::INVALID_ARGUMENT, "{taken}");
    }
    assert!(!owner
        .the_group(&group)
        .members
        .iter()
        .any(|row| row.agent_id.as_deref() == Some("agent_c")));

    // Brackets and punctuation alone are nothing an `@` could ever match.
    assert_eq!(
        owner
            .refused(
                "addAgent",
                json!([group, "agent_c", Value::Null, Value::Null, "【！】"]),
                msg::AGENT_NAME_UNUSABLE
            )
            .await,
        code::INVALID_ARGUMENT
    );

    // A name of spaces only is no name, and the Agent goes by the name it has
    // on the machine. That is not held against it, whatever else the group
    // goes by: nothing was chosen.
    owner
        .call(
            "addAgent",
            json!([group, "agent_c", Value::Null, Value::Null, "  "]),
        )
        .await;
    let plain = agent_of(&owner, &group, &owner_id, "agent_c");
    assert_eq!(plain.agent_name.as_deref(), Some("Analyst C"));
    assert_eq!(plain.role, "Analyst C");
    owner.call("removeAgent", json!([group, plain.id])).await;

    // Put in again under the name it has is no clash with itself, and a new
    // name replaces the old one everywhere. With the old one gone it is free.
    owner
        .call(
            "addAgent",
            json!([
                group,
                "local_cli_claude",
                Value::Null,
                Value::Null,
                "审稿员"
            ]),
        )
        .await;
    owner
        .call(
            "addAgent",
            json!([group, "local_cli_claude", Value::Null, Value::Null, "小码"]),
        )
        .await;
    assert_eq!(
        agent_of(&owner, &group, &owner_id, "local_cli_claude")
            .agent_name
            .as_deref(),
        Some("小码")
    );
    member
        .wait_for("the new name on the member's copy", || {
            member
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.id == mine.id && row.agent_name.as_deref() == Some("小码"))
        })
        .await;
    owner
        .call(
            "addAgent",
            json!([group, "agent_c", Value::Null, Value::Null, "审稿员"]),
        )
        .await;

    // Kept to the length a row keeps a name, and told which argument is wrong.
    let long = format!("长{}", "字".repeat(100));
    owner
        .call(
            "addAgent",
            json!([group, "agent_c", Value::Null, Value::Null, long]),
        )
        .await;
    assert_eq!(
        agent_of(&owner, &group, &owner_id, "agent_c")
            .agent_name
            .as_deref()
            .map(|name| name.chars().count()),
        Some(AGENT_NAME_MAX)
    );
    assert_eq!(
        owner
            .refused(
                "addAgent",
                json!([group, "agent_c", Value::Null, Value::Null, 7]),
                "name must be a string."
            )
            .await,
        code::INVALID_ARGUMENT
    );
}

#[tokio::test]
async fn a_local_cli_agent_answers_a_name_from_another_member_once_its_owner_says_yes() {
    let network = Network::new();
    let host = Arc::new(RecordingHost::with_cards(&[cli_card(
        "local_cli_claude",
        "Claude Code CLI",
    )]));
    host.answers(vec![Reply::Text("pong".to_string())]);
    let owner = network.node_with("owner", Arc::clone(&host));
    owner
        .call(
            "saveIdentity",
            json!([{ "displayName": "Mac Owner", "discoveryEnabled": false }]),
        )
        .await;
    let peer = network.node("peer");
    let group = group_on(&owner, json!({ "name": "CLI at work" })).await;
    invite_into(&owner, &peer, &group, "研发").await;
    let role = "负责评估方案风险，只读，不改任何文件。";
    let with_cli = owner
        .call(
            "addAgent",
            json!([group, "local_cli_claude", Value::Null, role]),
        )
        .await;
    let cli = agent_of(&owner, &group, &owner.id(), "local_cli_claude");
    assert_eq!(
        list(&with_cli, "members")
            .iter()
            .find(|member| member["kind"] == "agent")
            .map(|member| at(member, "agentRuntime").clone()),
        Some(json!("local-cli"))
    );
    assert_eq!(cli.agent_description.as_deref(), Some(role));

    say(&peer, &group, "@Claude Code CLI 这个方案有什么风险？").await;
    let cli_id = cli.id.clone();
    peer.wait_for("the hand-over on the peer's copy", || {
        peer.the_group(&group)
            .delegations
            .iter()
            .any(|delegation| delegation.to_agent_member_id == cli_id)
    })
    .await;
    let asked = hand_over(&peer, &group, &cli.id);
    assert_eq!(asked.status, DelegationStatus::PendingOwnerApproval);
    owner
        .wait_for("the task on the owner's copy", || {
            owner.group(&group).is_some_and(|group| {
                group.delegations.iter().any(|delegation| {
                    delegation.id == asked.id
                        && delegation.status == DelegationStatus::PendingOwnerApproval
                })
            })
        })
        .await;
    // Before the owner says yes, nothing has run.
    assert!(host.asked(request::RUN_AGENT).is_empty());

    owner
        .call("decideDelegation", json!([group, asked.id, true]))
        .await;
    peer.wait_for("the answer on the peer's copy", || {
        peer.the_group(&group)
            .messages
            .iter()
            .any(|message| message.kind == MessageKind::Agent && message.content == "pong")
    })
    .await;
    let answer = said_on(&peer, &group, "pong");
    assert_eq!(answer.kind, MessageKind::Agent);
    assert_eq!(answer.sender_name, "Claude Code CLI");
    // Nothing was passed for the Agent's role in the group, so its name
    // stands in; what its owner wrote is the note it is told by, not a role.
    assert_eq!(answer.sender_role, "Claude Code CLI");
    assert_eq!(answer.sender_peer_id, owner.id());
    assert_eq!(answer.delegation_id.as_deref(), Some(asked.id.as_str()));
    let finished = delegated(&peer, &group, &asked.id);
    assert_eq!(finished.status, DelegationStatus::Completed);
    assert_eq!(finished.result.as_deref(), Some("pong"));

    // The Agent is told what group it is in, whose it is, and what its owner
    // wants of it here.
    let ran = host.asked(request::RUN_AGENT);
    assert_eq!(ran.len(), 1);
    assert_eq!(at(&ran[0], "agentId"), "local_cli_claude");
    assert_eq!(text(&ran[0], "task"), "这个方案有什么风险？");
    assert_eq!(text(&ran[0], "groupName"), "CLI at work");
    let context = text(&ran[0], "context");
    all_in(
        context,
        &[
            r"你正在参与局域网在线群组「CLI at work」。",
            r"你是本群里的 Agent「Claude Code CLI」[^\n]*你的主人（所有者）是「Mac Owner」。",
            r"是这个主人把你加进这个群的：你在这里只代表主人，不代表其他成员",
            r"群里的真人：\n- Mac Owner（群主）\n- ",
        ],
    );
    assert!(
        context.contains(&format!("主人给你的角色说明：{role}")),
        "{context}"
    );
}

#[tokio::test]
async fn a_follow_up_named_while_the_agent_is_working_waits_then_runs_with_the_latest_group_context(
) {
    let network = Network::new();
    let host = Arc::new(RecordingHost::with_agents(&[("agent_a", "Planner A")]));
    let release = Arc::new(Notify::new());
    host.answers(vec![
        Reply::Held {
            release: Arc::clone(&release),
            text: "first answer".to_string(),
        },
        Reply::Text("second answer".to_string()),
    ]);
    let owner = network.node_with("owner", Arc::clone(&host));
    let group = group_on(&owner, json!({ "name": "Follow ups" })).await;
    owner.call("addAgent", json!([group, "agent_a"])).await;

    say(&owner, &group, "@Planner A first question").await;
    owner
        .wait_for("the first turn to be under way", || {
            owner
                .the_group(&group)
                .delegations
                .iter()
                .any(|delegation| {
                    delegation.task == "first question"
                        && delegation.status == DelegationStatus::Running
                })
        })
        .await;

    say(&owner, &group, "@Planner A second question").await;
    owner
        .wait_for("the follow-up to be queued", || {
            owner
                .the_group(&group)
                .delegations
                .iter()
                .any(|delegation| {
                    delegation.task == "second question"
                        && delegation.status == DelegationStatus::Queued
                })
        })
        .await;
    assert_eq!(
        host.asked(request::RUN_AGENT).len(),
        1,
        "the follow-up must not start while the first turn is running"
    );

    release.notify_one();
    owner
        .wait_for("the follow-up to finish", || {
            owner
                .the_group(&group)
                .delegations
                .iter()
                .any(|delegation| {
                    delegation.task == "second question"
                        && delegation.status == DelegationStatus::Completed
                })
        })
        .await;

    let asked = host.asked(request::RUN_AGENT);
    assert_eq!(asked.len(), 2);
    assert_eq!(text(&asked[1], "task"), "second question");
    assert!(
        text(&asked[1], "context").contains("first answer"),
        "the follow-up was not given the first answer: {}",
        text(&asked[1], "context")
    );
    assert_eq!(
        said_on(&owner, &group, "first answer").kind,
        MessageKind::Agent
    );
    assert_eq!(
        said_on(&owner, &group, "second answer").kind,
        MessageKind::Agent
    );
}

#[tokio::test]
async fn a_follow_up_from_another_instance_queues_behind_the_owner_s_running_turn() {
    let network = Network::new();
    let host = Arc::new(RecordingHost::with_agents(&[("agent_a", "Planner A")]));
    let release = Arc::new(Notify::new());
    host.answers(vec![
        Reply::Held {
            release: Arc::clone(&release),
            text: "first answer".to_string(),
        },
        Reply::Text("second answer".to_string()),
    ]);
    let owner = network.node_with("owner", Arc::clone(&host));
    let peer = network.node("peer");
    let group = group_on(&owner, json!({ "name": "Remote follow ups" })).await;
    invite_into(&owner, &peer, &group, "研发").await;
    owner.call("addAgent", json!([group, "agent_a"])).await;

    let named = |node: &Node, task: &str| {
        node.the_group(&group)
            .delegations
            .into_iter()
            .find(|delegation| delegation.task == task)
    };

    say(&peer, &group, "@Planner A first question").await;
    peer.wait_for("the first task to arrive", || {
        named(&peer, "first question").is_some()
    })
    .await;
    owner
        .wait_for("the first task to wait for its owner", || {
            named(&owner, "first question").is_some_and(|delegation| {
                delegation.status == DelegationStatus::PendingOwnerApproval
            })
        })
        .await;
    let first = named(&owner, "first question").expect("the first task");
    owner
        .call("decideDelegation", json!([group, first.id, true]))
        .await;
    owner
        .wait_for("the first turn to be under way", || {
            named(&owner, "first question")
                .is_some_and(|delegation| delegation.status == DelegationStatus::Running)
        })
        .await;

    say(&peer, &group, "@Planner A second question").await;
    peer.wait_for("the follow-up to arrive", || {
        named(&peer, "second question").is_some()
    })
    .await;
    owner
        .wait_for("the follow-up to wait for its owner", || {
            named(&owner, "second question").is_some_and(|delegation| {
                delegation.status == DelegationStatus::PendingOwnerApproval
            })
        })
        .await;
    let second = named(&owner, "second question").expect("the follow-up");
    owner
        .call("decideDelegation", json!([group, second.id, true]))
        .await;
    owner
        .wait_for("the follow-up to be queued", || {
            named(&owner, "second question")
                .is_some_and(|delegation| delegation.status == DelegationStatus::Queued)
        })
        .await;
    peer.wait_for("the queued follow-up on the peer's copy", || {
        named(&peer, "second question")
            .is_some_and(|delegation| delegation.status == DelegationStatus::Queued)
    })
    .await;
    assert_eq!(
        host.asked(request::RUN_AGENT).len(),
        1,
        "the follow-up must wait for the turn already running"
    );

    release.notify_one();
    peer.wait_for("the follow-up to finish", || {
        named(&peer, "second question")
            .is_some_and(|delegation| delegation.status == DelegationStatus::Completed)
    })
    .await;
    assert_eq!(host.asked(request::RUN_AGENT).len(), 2);
    assert_eq!(
        said_on(&peer, &group, "first answer").kind,
        MessageKind::Agent
    );
    assert_eq!(
        said_on(&peer, &group, "second answer").kind,
        MessageKind::Agent
    );
}

#[tokio::test]
async fn an_agent_that_was_given_no_note_is_told_whose_it_is_and_to_go_by_the_messages_that_name_it(
) {
    let network = Network::new();
    let mut bare = agent_card("agent_bare", "Bare");
    bare["description"] = json!("");
    let host = Arc::new(RecordingHost::with_cards(&[bare]));
    host.answers(vec![Reply::Text("done".to_string())]);
    let owner = network.node_with("owner", Arc::clone(&host));
    owner
        .call(
            "saveIdentity",
            json!([{ "displayName": "Mac A", "discoveryEnabled": false }]),
        )
        .await;
    let group = group_on(&owner, json!({ "name": "Quiet room" })).await;
    owner.call("addAgent", json!([group, "agent_bare"])).await;
    // As the version before the move kept it: an empty note, and not no note.
    assert_eq!(
        agent_member(&owner, &group, "agent_bare")
            .agent_description
            .as_deref(),
        Some("")
    );
    say(&owner, &group, "@Bare 帮我看下").await;
    let contexts = || {
        host.asked(request::RUN_AGENT)
            .iter()
            .map(|payload| text(payload, "context").to_string())
            .collect::<Vec<_>>()
    };
    owner
        .wait_for("the Agent to be asked", || !contexts().is_empty())
        .await;
    assert_eq!(contexts().len(), 1);
    all_in(
        &contexts()[0],
        &[
            r"你正在参与局域网在线群组「Quiet room」。",
            r"你的主人（所有者）是「Mac A」。",
            r"主人没有为你另写角色说明，按点名你的消息去做。",
            r"群里的真人：\n- Mac A（群主）\n",
        ],
    );
    owner
        .wait_for("the Agent's answer in the group", || {
            owner
                .the_group(&group)
                .messages
                .iter()
                .any(|message| message.kind == MessageKind::Agent && message.content == "done")
        })
        .await;
    let asked = host.asked(request::RUN_AGENT);
    assert_eq!(text(&asked[0], "task"), "帮我看下");
}

#[tokio::test]
async fn what_the_host_says_of_a_run_is_what_the_group_is_told() {
    let network = Network::new();
    let known = [("agent_a", "Planner A"), ("agent_b", "Analyst B")];
    let host = Arc::new(RecordingHost::with_agents(&known));
    let owner = network.node_with("owner", Arc::clone(&host));
    // The member's Agent goes by another name: a message that @-names one
    // Agent must not have two to choose from.
    let member = network.node_with(
        "member",
        Arc::new(RecordingHost::with_agents(&[("agent_m", "Reviewer M")])),
    );
    let group = group_on(&owner, json!({ "name": "Host answers" })).await;
    invite_into(&owner, &member, &group, "研发").await;
    owner.call("addAgent", json!([group, "agent_a"])).await;
    owner.call("addAgent", json!([group, "agent_b"])).await;
    member.call("addAgent", json!([group, "agent_m"])).await;
    let (owner_id, member_id) = (owner.id(), member.id());
    owner
        .wait_for("the member's Agent on the owner's copy", || {
            owner
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.peer_id == member_id && row.kind == MemberKind::Agent)
        })
        .await;
    let theirs = agent_of(&owner, &group, &member_id, "agent_m");
    let mine = agent_of(&owner, &group, &owner_id, "agent_b");
    let run = |prompt: &str, agent: &str| json!([group, agent, prompt]);

    // Only one of this instance's own Agents can be made to speak, and not
    // with nothing to say.
    owner
        .refused(
            "runAgentMessage",
            run("hello", &theirs.id),
            msg::RUN_OWN_AGENTS_ONLY,
        )
        .await;
    let human = member_row(&owner, &group, &owner_id);
    owner
        .refused(
            "runAgentMessage",
            run("hello", &human.id),
            msg::RUN_OWN_AGENTS_ONLY,
        )
        .await;
    owner
        .refused(
            "runAgentMessage",
            json!([group, mine.id, "   "]),
            msg::AGENT_PROMPT_EMPTY,
        )
        .await;

    // The host's own words for what went wrong are the person's.
    host.answers(vec![Reply::Error(
        "Agent runtime exited with code 1.".to_string(),
    )]);
    let failed = owner
        .ask("runAgentMessage", run("hello", &mine.id))
        .await
        .expect_err("the run failed");
    assert_eq!(
        (failed.code.as_str(), failed.message.as_str()),
        (code::UNAVAILABLE, "Agent runtime exited with code 1.")
    );
    // An Agent that said nothing, and a host that had nothing to say of it.
    host.answers(vec![Reply::Silent]);
    owner
        .refused(
            "runAgentMessage",
            run("hello", &mine.id),
            msg::AGENT_NO_RESULT,
        )
        .await;
    host.answers(vec![Reply::Text("   ".to_string())]);
    owner
        .refused(
            "runAgentMessage",
            run("hello", &mine.id),
            msg::AGENT_NO_RESULT,
        )
        .await;
    // A host that did not answer at all.
    host.answers(vec![Reply::Unanswered]);
    assert_eq!(
        owner
            .refused(
                "runAgentMessage",
                run("hello", &mine.id),
                msg::AGENT_EXECUTOR_NOT_READY
            )
            .await,
        code::UNAVAILABLE
    );
    // Nothing of that reached the group.
    assert!(owner.the_group(&group).messages.is_empty());
    assert!(member.host.asked(request::RUN_AGENT).is_empty());

    // Spoken for: what it said is its message, as the others get it.
    host.answers(vec![Reply::Text("Here is what I found.".to_string())]);
    let spoken_for = owner.call("runAgentMessage", run("look", &mine.id)).await;
    let spoken = said(at(&spoken_for, "group"), "Here is what I found.");
    assert_eq!(at(&spoken, "kind"), "agent");
    member
        .wait_for("the Agent's message on the member's copy", || {
            member
                .the_group(&group)
                .messages
                .iter()
                .any(|message| message.content == "Here is what I found.")
        })
        .await;
    let received = said_on(&member, &group, "Here is what I found.");
    assert_eq!(received.kind, MessageKind::Agent);
    // The row says of itself what was given for it, and nothing was: the
    // Agent's name stands in for its role.
    assert_eq!(received.sender_name, "Analyst B");
    assert_eq!(received.sender_role, "Analyst B");
    assert_eq!(received.sender_peer_id, owner_id);
    assert!(received.delegation_id.is_none());

    host.answers(vec![Reply::TextWithAttachments {
        text: "Generated the requested image.".to_string(),
        attachments: vec![json!({
            "name": "generated.png",
            "mimeType": "image/png",
            "dataBase64": "aW1hZ2U="
        })],
    }]);
    let generated = owner
        .call("runAgentMessage", run("draw a small icon", &mine.id))
        .await;
    let generated_message = owner
        .the_group(&group)
        .messages
        .into_iter()
        .find(|message| message.content == "Generated the requested image.")
        .expect("the Agent image reply is in the timeline");
    assert_eq!(generated_message.attachments.len(), 1);
    let attachment_id = generated_message.attachments[0].id.clone();
    let image = owner
        .call("readAttachment", json!([group, &attachment_id]))
        .await;
    assert_eq!(text(&image, "name"), "generated.png");
    assert_eq!(text(&image, "mimeType"), "image/png");
    assert_eq!(text(&image, "dataBase64"), "aW1hZ2U=");
    member
        .wait_for("the Agent image reply on the member's copy", || {
            member.the_group(&group).messages.iter().any(|message| {
                message.content == "Generated the requested image."
                    && message.attachments.len() == 1
            })
        })
        .await;
    let received_image = said_on(&member, &group, "Generated the requested image.");
    let remote_image = member
        .call(
            "readAttachment",
            json!([group, &received_image.attachments[0].id]),
        )
        .await;
    assert_eq!(text(&remote_image, "dataBase64"), "aW1hZ2U=");
    assert!(list(&generated, "group.messages")
        .iter()
        .any(|message| message["content"] == "Generated the requested image."));

    // A task that comes in by an @-name ends the same way, on the task's own
    // record. A failed one does not stand in the way of the next ask.
    let naming = format!("@{}", mine.agent_name.clone().unwrap_or_default());
    let failed_tasks = || {
        owner
            .the_group(&group)
            .delegations
            .iter()
            .filter(|delegation| {
                delegation.to_agent_member_id == mine.id
                    && delegation.status == DelegationStatus::Failed
            })
            .count()
    };
    for (reply, expected) in [
        (
            Reply::Error("Agent runtime exited with code 1.".to_string()),
            "Agent runtime exited with code 1.".to_string(),
        ),
        (
            Reply::Unanswered,
            msg::AGENT_EXECUTOR_UNAVAILABLE.to_string(),
        ),
        (Reply::Silent, msg::AGENT_NO_RESULT.to_string()),
    ] {
        let before = failed_tasks();
        host.answers(vec![reply]);
        say(&owner, &group, &format!("{naming} look again")).await;
        owner
            .wait_for("the task to be marked as failed", || {
                failed_tasks() == before + 1
            })
            .await;
        let failed = owner
            .the_group(&group)
            .delegations
            .iter()
            .filter(|delegation| delegation.to_agent_member_id == mine.id)
            .find(|delegation| {
                delegation.status == DelegationStatus::Failed
                    && delegation.error.as_deref() == Some(expected.as_str())
            })
            .cloned()
            .unwrap_or_else(|| panic!("no failed task saying {expected:?}"));
        assert!(failed.result.is_none());
    }
    // Told of as one change that makes the window read its lists again:
    // what came of each task was folded into the last word of it.
    owner.settle().await;
    let told: Vec<Value> = host
        .changes()
        .into_iter()
        .filter(|change| at(change, "groupId") == &json!(group))
        .map(|change| at(&change, "action").clone())
        .collect();
    assert_eq!(told.last(), Some(&json!("delegation-failed")), "{told:?}");
    assert!(
        told.iter().all(|action| {
            action == &json!("agent-message")
                || crate::messages::CATALOG_ACTIONS.contains(&action.as_str().unwrap_or(""))
        }),
        "{told:?}"
    );
    // Only the two successful Agent messages made it into the group.
    assert_eq!(
        owner
            .the_group(&group)
            .messages
            .iter()
            .filter(|message| message.kind == MessageKind::Agent)
            .count(),
        2
    );

    // An Agent this machine does not have.
    assert_eq!(
        owner
            .refused(
                "addAgent",
                json!([group, "agent_unknown"]),
                msg::AGENT_NOT_FOUND
            )
            .await,
        code::NOT_FOUND
    );
    // The host cannot say which Agents this machine has: said in its words.
    host.registry_down("Agent registry is not open yet.");
    assert_eq!(
        owner
            .refused(
                "addAgent",
                json!([group, "agent_a"]),
                "Agent registry is not open yet."
            )
            .await,
        code::UNAVAILABLE
    );
    // Only this instance's own Agents are taken out by it.
    owner
        .refused(
            "removeAgent",
            json!([group, theirs.id]),
            msg::REMOVE_OWN_AGENTS_ONLY,
        )
        .await;
    owner.call("removeAgent", json!([group, mine.id])).await;
    assert!(owner
        .the_group(&group)
        .members
        .iter()
        .all(|row| !(row.kind == MemberKind::Agent
            && row.agent_id.as_deref() == Some("agent_b")
            && row.peer_id == owner_id)));
    member
        .wait_for("the row gone on the member's copy", || {
            member
                .the_group(&group)
                .members
                .iter()
                .all(|row| row.id != mine.id)
        })
        .await;
}

#[tokio::test]
async fn the_host_s_tool_hands_a_task_to_an_agent_of_this_instance_at_once_and_to_another_s_waiting_for_a_yes(
) {
    let network = Network::new();
    let known = [("agent_a", "Planner A"), ("agent_b", "Analyst B")];
    let host = Arc::new(RecordingHost::with_agents(&known));
    host.answers(vec![Reply::Text("Planned.".to_string())]);
    let owner = network.node_with("owner", Arc::clone(&host));
    let peer = network.node_with("peer", Arc::new(RecordingHost::with_agents(&known)));
    let group = group_on(&owner, json!({ "name": "Handed over" })).await;
    invite_into(&owner, &peer, &group, "研发").await;
    owner.call("addAgent", json!([group, "agent_a"])).await;
    peer.call("addAgent", json!([group, "agent_b"])).await;
    let planner = agent_member(&owner, &group, "agent_a");

    // Whoever is not in the group hands nothing over in it. An instance that
    // has a copy of the group but no row of its own in it is told so; one
    // that has never heard of the group, that there is no such group.
    let record = owner.group_file(&group);
    let outsider = network.node_with_files("outsider", Arc::new(RecordingHost::default()), |dir| {
        crate::testing::node::write_json(&dir.join(format!("groups/{group}.json")), &record);
    });
    assert_eq!(
        outsider
            .refused(
                "createDelegation",
                json!([group, planner.id, "Look into it"]),
                msg::NOT_A_MEMBER
            )
            .await,
        code::FORBIDDEN
    );
    let stranger = network.node("stranger");
    assert_eq!(
        stranger
            .refused(
                "createDelegation",
                json!([group, planner.id, "Look into it"]),
                to_peer::GROUP_NOT_FOUND
            )
            .await,
        code::NOT_FOUND
    );
    // Nor is a task for a row that is not an Agent of the group, or with
    // nothing in it.
    let human = member_row(&owner, &group, &owner.id());
    owner
        .refused(
            "createDelegation",
            json!([group, human.id, "Look into it"]),
            msg::DELEGATION_TARGET_MISSING,
        )
        .await;
    owner
        .refused(
            "createDelegation",
            json!([group, "no-such-row", "Look into it"]),
            msg::DELEGATION_TARGET_MISSING,
        )
        .await;
    owner
        .refused(
            "createDelegation",
            json!([group, planner.id, "  "]),
            msg::DELEGATION_TASK_EMPTY,
        )
        .await;
    assert!(owner.the_group(&group).delegations.is_empty());

    // One of this instance's own: run without asking.
    let own = owner
        .call(
            "createDelegation",
            json!([group, planner.id, "Plan the release"]),
        )
        .await;
    assert_eq!(at(&own, "executed"), &json!(true));
    let own_id = text(at(&own, "delegation"), "id").to_string();
    owner
        .wait_for("the task to be run", || {
            delegated(&owner, &group, &own_id).status == DelegationStatus::Completed
        })
        .await;
    assert_eq!(
        delegated(&owner, &group, &own_id).result.as_deref(),
        Some("Planned.")
    );
    let ran = host.asked(request::RUN_AGENT);
    assert_eq!(ran.len(), 1);
    assert_eq!(at(&ran[0], "agentId"), "agent_a");
    assert_eq!(text(&ran[0], "task"), "Plan the release");
    assert_eq!(text(&ran[0], "groupId"), group);

    // One of the peer's: it waits in the peer's copy, and only the number of
    // tasks that may wait do.
    peer.wait_for("the first task on the peer's copy", || {
        peer.the_group(&group)
            .delegations
            .iter()
            .any(|delegation| delegation.id == own_id)
    })
    .await;
    let theirs = agent_of(&peer, &group, &peer.id(), "agent_b");
    owner
        .wait_for("the peer's Agent on the owner's copy", || {
            owner
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.id == theirs.id)
        })
        .await;
    let mut waiting = Vec::new();
    for _ in 0..crate::types::MAX_PENDING_DELEGATIONS {
        let made = owner
            .call(
                "createDelegation",
                json!([group, theirs.id, "Weigh the risks"]),
            )
            .await;
        assert_eq!(at(&made, "executed"), &json!(false));
        waiting.push(text(at(&made, "delegation"), "id").to_string());
    }
    let first = delegated(&owner, &group, &waiting[0]);
    assert_eq!(first.status, DelegationStatus::PendingOwnerApproval);
    assert_eq!(first.from_peer_id, owner.id());
    assert_eq!(first.from_name, display_name(&owner).await);
    assert_eq!(first.to_owner_peer_id, peer.id());
    assert!(first.from_agent_id.is_none());
    assert_eq!(
        owner
            .refused(
                "createDelegation",
                json!([group, theirs.id, "One more"]),
                msg::TOO_MANY_PENDING_DELEGATIONS
            )
            .await,
        code::INVALID_ARGUMENT
    );
    peer.wait_for("every task on the peer's copy", || {
        waiting.iter().all(|id| {
            peer.the_group(&group)
                .delegations
                .iter()
                .any(|delegation| &delegation.id == id)
        })
    })
    .await;
    assert!(peer.host.asked(request::RUN_AGENT).is_empty());
    // Decided, they no longer count.
    peer.call("decideDelegation", json!([group, waiting[0], false]))
        .await;
    owner
        .wait_for("the refusal on the owner's copy", || {
            delegated(&owner, &group, &waiting[0]).status == DelegationStatus::Rejected
        })
        .await;
    let made = owner
        .call("createDelegation", json!([group, theirs.id, "One more"]))
        .await;
    assert_eq!(at(&made, "executed"), &json!(false));
}

#[test]
fn a_run_cut_off_by_a_restart_is_closed_with_the_reason_and_is_not_taken_up_again() {
    let network = Network::new();
    let known = [("agent_a", "Planner A"), ("agent_b", "Analyst B")];
    // The first life of the instance, on a runtime of its own that is ended
    // the way a process is: with the Agent still working.
    let first = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("the first runtime");
    let host = Arc::new(RecordingHost::with_agents(&known));
    host.answers(vec![Reply::Hangs, Reply::Text("Far too late".to_string())]);
    let dir = network.root().join("owner");
    let (group, delegation_id) = first.block_on(async {
        let owner = network.node_as("owner", dir.clone(), Arc::clone(&host) as _);
        let group = group_on(&owner, json!({ "name": "Cut short" })).await;
        owner.call("addAgent", json!([group, "agent_a"])).await;
        let planner = agent_of(&owner, &group, &owner.id(), "agent_a");
        say(&owner, &group, "@Planner A look into this").await;
        let planner_id = planner.id.clone();
        owner
            .wait_for("the hand-over", || {
                owner.group(&group).is_some_and(|group| {
                    group
                        .delegations
                        .iter()
                        .any(|task| task.to_agent_member_id == planner_id)
                })
            })
            .await;
        let task = hand_over(&owner, &group, &planner.id).id;
        owner
            .wait_for("the run to be under way", || {
                delegated(&owner, &group, &task).status == DelegationStatus::Running
            })
            .await;
        (group, task)
    });
    assert_eq!(host.asked(request::RUN_AGENT).len(), 1);
    drop(first);
    // Nothing more came of it: the answer that was on its way never arrived.
    assert_eq!(
        serde_json::from_str::<Value>(
            &std::fs::read_to_string(dir.join(format!("groups/{group}.json")))
                .expect("the group file is there")
        )
        .expect("the group file is JSON")["delegations"][0]["status"],
        "running"
    );

    // The next life finds it and closes it.
    let again = Arc::new(RecordingHost::with_agents(&known));
    let second = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("the second runtime");
    second.block_on(async {
        let owner = network.node_as("owner", dir, Arc::clone(&again) as _);
        owner.service.start();
        let cut = delegated(&owner, &group, &delegation_id);
        assert_eq!(cut.status, DelegationStatus::Failed);
        assert_eq!(cut.error.as_deref(), Some(msg::DELEGATION_INTERRUPTED));
        assert!(cut.result.is_none());
        assert!(again.asked(request::RUN_AGENT).is_empty());
        assert!(owner
            .the_group(&group)
            .messages
            .iter()
            .all(|message| message.kind != MessageKind::Agent));
        // As before the move, nobody is told of it on their own: the others
        // read it off the group the next time they sync.
        owner.settle().await;
        assert!(again.changed("delegation-failed").is_empty());
        assert!(network.sent().is_empty());
        assert_eq!(
            list(&owner.group_file(&group), "delegations")[0]["status"],
            "failed"
        );

        // The work stopped and begun again is not a restart, and a start that
        // begins nothing is not one either: what is running all along is left
        // to finish, and is neither closed nor run a second time.
        again.answers(vec![Reply::Hangs]);
        let planner = agent_of(&owner, &group, &owner.id(), "agent_a");
        let made = owner
            .call("createDelegation", json!([group, planner.id, "Once more"]))
            .await;
        let live = text(&made, "delegation.id").to_string();
        owner
            .wait_for("another run to be under way", || {
                delegated(&owner, &group, &live).status == DelegationStatus::Running
            })
            .await;
        owner.service.stop();
        owner.service.start();
        owner.service.start();
        assert_eq!(
            delegated(&owner, &group, &live).status,
            DelegationStatus::Running,
            "{live}"
        );
        assert_eq!(again.asked(request::RUN_AGENT).len(), 1);
        assert_eq!(
            delegated(&owner, &group, &delegation_id).status,
            DelegationStatus::Failed,
            "the one that was cut off stays closed"
        );
        owner.service.stop();
    });
}
