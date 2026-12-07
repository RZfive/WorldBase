//! Messages between members, the files sent with them, and the whole of a
//! group's life from an invitation to its deletion.
//!
//! Ports the TypeScript suite's first scenario (invites, chat, files and an
//! Agent delegation the owner approves) and its scenario about who a request
//! is from. The two about reading a group again from its other members are
//! this crate's own: the suite only did it in passing, on every other step.
//! So is the one about a roster row under an address nothing can reach.

use std::sync::Arc;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};
use worldbase_lan::bridge::request;
use worldbase_lan::channel::{api, PeerChannel};

use super::{
    agent_member, at, delegated, display_name, get, group_on, has_keys_with, held, invite_into,
    list, member_row, message_post, named, post, read_file_of, said, said_on, text,
};
use crate::messages as msg;
use crate::service::Shared;
use crate::testing::host::{RecordingHost, Reply};
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{DelegationStatus, InboxType, MemberKind, MessageKind};

/// The keys of an inbox entry (`OnlineGroupInboxItem`), the optional ones
/// left out.
const INBOX_KEYS: &[&str] = &[
    "id",
    "type",
    "direction",
    "groupId",
    "groupName",
    "groupDescription",
    "fromPeerId",
    "fromName",
    "fromRole",
    "fromAvatar",
    "fromBackground",
    "fromTags",
    "baseUrl",
    "role",
    "status",
    "createdAt",
    "updatedAt",
];

/// The keys a message has (`OnlineGroupMessage`), the optional ones left out.
const MESSAGE_KEYS: &[&str] = &[
    "id",
    "groupId",
    "senderPeerId",
    "senderName",
    "senderRole",
    "kind",
    "content",
    "attachments",
    "createdAt",
];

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

fn base64_of(text: &str) -> String {
    crate::text::encode_base64(text.as_bytes())
}

#[tokio::test]
async fn lan_online_groups_support_invites_chat_files_and_owner_approved_agent_delegation() {
    let network = Network::new();
    // Both know the Agent; it is on B's machine that it is run.
    let known = [("agent_b", "Analyst B")];
    let a = network.node_with("a", Arc::new(RecordingHost::with_agents(&known)));
    let host = RecordingHost::with_agents(&known);
    host.answers(vec![Reply::Text(
        "Agent agent_b completed: Summarize the launch risks".to_string(),
    )]);
    let b = network.node_with("b", Arc::new(host));
    a.call(
        "saveIdentity",
        json!([{
            "displayName": "Mac A",
            "role": "产品",
            "avatar": "🧑‍🚀",
            "background": "aurora",
            "tags": ["产品", "AI"],
            "discoveryEnabled": false,
        }]),
    )
    .await;
    b.call(
        "saveIdentity",
        json!([{
            "displayName": "Mac B",
            "role": "研发",
            "avatar": "👩‍💻",
            "background": "ocean",
            "tags": ["研发"],
            "discoveryEnabled": false,
        }]),
    )
    .await;
    let created = a
        .call(
            "create",
            json!([{
                "name": "Lan product room",
                "icon": "🧪",
                "description": "Cross-device collaboration",
                "role": "产品",
            }]),
        )
        .await;
    let group = text(&created, "id").to_string();
    let record = a.group_file(&group);
    // The file keeps what is never shown: the two tokens of the group.
    assert_eq!(text(&record, "inviteToken").len(), 48);
    assert_eq!(text(&record, "accessToken").len(), 64);

    let delivered = a
        .request(
            &b,
            post(
                "/api/online-groups/invitations",
                json!({
                    "invitationId": "invite-1",
                    "groupId": group,
                    "groupName": "Lan product room",
                    "groupIcon": "🧪",
                    "groupDescription": "Cross-device collaboration",
                    "inviterPeerId": a.id(),
                    "inviterName": "Mac A",
                    "inviterRole": "产品",
                    "inviterAvatar": "🧑‍🚀",
                    "inviterBackground": "aurora",
                    "inviterTags": ["产品", "AI"],
                    "role": "研发",
                    "inviteToken": text(&record, "inviteToken"),
                    "baseUrl": a.url(),
                    "createdAt": crate::text::now_iso(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(delivered.0, 200, "{}", delivered.1);
    let invitation = held(&b, "invite-1");
    assert_eq!(invitation.r#type, InboxType::Invitation);
    assert_eq!(invitation.direction.as_str(), "incoming");
    assert_eq!(invitation.from_avatar, "🧑‍🚀");
    assert_eq!(invitation.from_tags, vec!["产品", "AI"]);
    assert_eq!(invitation.group_icon.as_deref(), Some("🧪"));
    assert_eq!(invitation.group_description, "Cross-device collaboration");
    let state = b.state().await;
    // What came in carries the sender's safety code; it is marked as nothing,
    // so nothing says why it would be looked at.
    has_keys_with(
        at(&state, "inbox.0"),
        INBOX_KEYS,
        &[
            "groupIcon",
            "inviteToken",
            "fromSafetyCode",
            "fromFreshness",
        ],
    );
    assert_eq!(
        text(at(&state, "inbox.0"), "fromSafetyCode"),
        api::safety_code(&a.channel.identity().fingerprint)
    );

    let joined = b
        .call("acceptInvitation", json!(["invite-1", "研发"]))
        .await;
    assert_eq!(
        list(&joined, "members")
            .iter()
            .filter(|member| member["kind"] == "human")
            .count(),
        2
    );
    assert_eq!(member_row(&b, &group, &a.id()).tags, vec!["产品", "AI"]);
    assert_eq!(at(&joined, "accessRole"), "member");
    // The owner's copy has the newcomer, and the newcomer has the token.
    assert_eq!(b.humans_in(&group).len(), 2);
    assert_eq!(a.humans_in(&group).len(), 2);
    assert_eq!(b.the_group(&group).access_token.len(), 64);

    let updated = a
        .call(
            "update",
            json!([group, {
                "name": "LAN product studio",
                "icon": "🧭",
                "description": "Updated group details",
            }]),
        )
        .await;
    assert_eq!(text(&updated, "name"), "LAN product studio");
    b.refused(
        "update",
        json!([group, { "name": "Unauthorized rename" }]),
        msg::ADMINS_ONLY,
    )
    .await;
    b.wait_for("the new description on B's copy", || {
        b.the_group(&group).description == "Updated group details"
    })
    .await;
    assert_eq!(b.the_group(&group).name, "LAN product studio");
    assert_eq!(b.the_group(&group).icon.as_deref(), Some("🧭"));
    assert_eq!(b.the_group(&group).join_policy.as_str(), "approval");

    // B puts one of its own Agents in.
    b.call("addAgent", json!([group, "agent_b", "分析"])).await;
    a.wait_for("the Agent on A's copy", || {
        a.the_group(&group)
            .members
            .iter()
            .any(|member| member.agent_id.as_deref() == Some("agent_b"))
    })
    .await;
    let agent = agent_member(&a, &group, "agent_b");
    assert_eq!(agent.kind, MemberKind::Agent);
    assert_eq!(agent.peer_id, b.id());
    assert_eq!(agent.peer_name, "Mac B");
    assert_eq!(agent.role, "分析");
    assert_eq!(agent.agent_name.as_deref(), Some("Analyst B"));
    assert_eq!(agent.agent_icon.as_deref(), Some("🤖"));
    assert_eq!(
        agent.agent_description.as_deref(),
        Some("Analyst B description")
    );
    assert_eq!(agent.id, format!("{}:agent:agent_b", b.id()));
    assert_eq!(agent.access_role.as_str(), "member");

    // A message with a file. The file goes with it, and B can read it back.
    let sent = a
        .call(
            "sendMessage",
            json!([group, "Hello from A", [{
                "name": "notes.txt",
                "mimeType": "text/plain",
                "dataBase64": base64_of("LAN file contents"),
            }]]),
        )
        .await;
    assert_eq!(at(&sent, "deliveryErrors"), &json!([]));
    b.wait_for("the message on B's copy", || {
        b.the_group(&group)
            .messages
            .iter()
            .any(|message| message.content == "Hello from A")
    })
    .await;
    let received = said_on(&b, &group, "Hello from A");
    has_keys_with(
        &serde_json::to_value(&received).expect("the message is written"),
        MESSAGE_KEYS,
        &[
            "senderAvatar",
            "senderBackground",
            "senderTags",
            "delegationId",
            "mentionPeerIds",
        ],
    );
    assert_eq!(received.sender_peer_id, a.id());
    assert_eq!(received.sender_name, "Mac A");
    assert_eq!(received.sender_role, "产品");
    assert_eq!(received.attachments.len(), 1);
    let attachment = &received.attachments[0];
    assert_eq!(attachment.name, "notes.txt");
    assert_eq!(attachment.mime_type, "text/plain");
    assert_eq!(attachment.size, 17);
    assert_eq!(attachment.source_peer_id, a.id());
    assert_eq!(
        attachment.sha256,
        crate::text::sha256_hex(b"LAN file contents")
    );
    let read = b
        .call("readAttachment", json!([group, attachment.id]))
        .await;
    assert_eq!(text(&read, "name"), "notes.txt");
    assert_eq!(text(&read, "mimeType"), "text/plain");
    assert_eq!(
        crate::text::decode_base64(text(&read, "dataBase64")),
        b"LAN file contents"
    );
    // The file is kept where the store always kept it.
    assert_eq!(
        read_file_of(&b, &format!("files/{group}/{}", attachment.id)),
        json!({ "dataBase64": base64_of("LAN file contents") })
    );

    // An edited card is followed by the row, and a message carries the card
    // of the moment it was sent.
    let b_id = b.id();
    b.call(
        "saveIdentity",
        json!([{
            "displayName": "Mac B Studio",
            "avatar": "🦊",
            "background": "sunset",
            "tags": ["设计", "远程"],
        }]),
    )
    .await;
    a.wait_for("B's new card on A's copy", || {
        let member = member_row(&a, &group, &b_id);
        member.peer_name == "Mac B Studio"
            && member.avatar == "🦊"
            && member.background.as_str() == "sunset"
            && member.tags.contains(&"设计".to_string())
    })
    .await;
    // The Agent's row is still B's, under B's new name.
    assert_eq!(
        agent_member(&a, &group, "agent_b").peer_name,
        "Mac B Studio"
    );
    let profile_message = b
        .call("sendMessage", json!([group, "Profile-aware hello"]))
        .await;
    assert_eq!(
        text(
            &said(at(&profile_message, "group"), "Profile-aware hello"),
            "senderAvatar"
        ),
        "🦊"
    );
    a.wait_for("B's message on A's copy", || {
        a.the_group(&group)
            .messages
            .iter()
            .any(|message| message.content == "Profile-aware hello")
    })
    .await;
    let received = said_on(&a, &group, "Profile-aware hello");
    assert_eq!(received.sender_name, "Mac B Studio");
    assert_eq!(received.sender_avatar.as_deref(), Some("🦊"));
    assert_eq!(
        received
            .sender_background
            .map(|background| background.as_str()),
        Some("sunset")
    );
    assert_eq!(
        received.sender_tags,
        Some(vec!["设计".to_string(), "远程".to_string()])
    );

    // A names B's Agent: a task handed to it, which B alone can approve.
    let target = agent_member(&b, &group, "agent_b");
    let naming = format!(
        "@{} Summarize the launch risks",
        target.agent_name.clone().unwrap_or_default()
    );
    let image_base64 = base64_of("image bytes for a vision-capable host");
    let mentioned = a
        .call(
            "sendMessage",
            json!([group, naming, [{
                "name": "launch-flow.png",
                "mimeType": "image/png",
                "dataBase64": image_base64,
            }]]),
        )
        .await;
    let source_message_id = text(&mentioned, "messageId").to_string();
    assert_eq!(at(&mentioned, "deliveryErrors"), &json!([]));
    b.wait_for("the delegation on B's copy", || {
        b.the_group(&group)
            .delegations
            .iter()
            .any(|delegation| delegation.to_agent_member_id == target.id)
    })
    .await;
    let pending_id = b
        .the_group(&group)
        .delegations
        .into_iter()
        .find(|delegation| delegation.to_agent_member_id == target.id)
        .expect("the task was handed over")
        .id;
    let pending = delegated(&b, &group, &pending_id);
    assert_eq!(pending.status, DelegationStatus::PendingOwnerApproval);
    assert_eq!(pending.task, "Summarize the launch risks");
    assert_eq!(pending.from_peer_id, a.id());
    assert_eq!(pending.from_name, "Mac A");
    assert_eq!(pending.to_owner_peer_id, b.id());
    assert_eq!(
        pending.source_message_id.as_deref(),
        Some(source_message_id.as_str())
    );
    has_keys_with(
        &serde_json::to_value(&pending).expect("the delegation is written"),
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
    // Nothing has run, and nothing runs without B.
    assert!(b.host.asked(request::RUN_AGENT).is_empty());

    b.call("decideDelegation", json!([group, pending_id, true]))
        .await;
    a.wait_for("the completed delegation on A's copy", || {
        delegated(&a, &group, &pending_id).status == DelegationStatus::Completed
    })
    .await;

    let ran = b.host.asked(request::RUN_AGENT);
    assert_eq!(ran.len(), 1);
    assert_eq!(at(&ran[0], "agentId"), "agent_b");
    assert_eq!(text(&ran[0], "task"), "Summarize the launch risks");
    assert_eq!(text(&ran[0], "groupId"), group);
    assert_eq!(text(&ran[0], "groupName"), "LAN product studio");
    assert_eq!(text(&ran[0], "images.0.name"), "launch-flow.png");
    assert_eq!(text(&ran[0], "images.0.mimeType"), "image/png");
    assert_eq!(text(&ran[0], "images.0.dataBase64"), image_base64);
    assert_eq!(text(&ran[0], "images.0.messageId"), source_message_id);
    let context = text(&ran[0], "context");
    for pattern in [
        r"你正在参与局域网在线群组「LAN product studio」。",
        r"跨用户委派",
        r"你是本群里的 Agent「Analyst B」.*你的主人（所有者）是「Mac B Studio」。",
        r"主人给你的角色说明：Analyst B description",
        r"群里的真人：\n- Mac A（群主）\n- Mac B Studio\n",
        r"群内 Agent：\n- @Analyst B（agentMemberId: ",
    ] {
        assert!(
            Regex::new(pattern)
                .expect("the pattern is valid")
                .is_match(context),
            "the Agent was not told {pattern:?}: {context}"
        );
    }
    // It is told whose it is. The owner wrote nothing further for it, so the
    // row keeps what the Agent says of itself, and that is what it is given.
    assert!(!context.contains("Mac B\n"), "{context}");
    assert!(context.contains(&format!(
        "launch-flow.png (image/png, id: {}",
        text(&ran[0], "images.0.attachmentId")
    )));
    let final_a = a.the_group(&group);
    let completed = delegated(&a, &group, &pending_id);
    assert!(completed
        .result
        .as_deref()
        .is_some_and(|result| result.contains("Agent agent_b completed")));
    assert!(completed.decided_at.is_some());
    assert!(final_a
        .messages
        .iter()
        .any(|message| message.kind == MessageKind::Agent
            && message.content.contains("Agent agent_b completed")));
    let answer = final_a
        .messages
        .iter()
        .find(|message| message.content.contains("Agent agent_b completed"))
        .expect("the Agent's answer is in the timeline");
    assert_eq!(answer.delegation_id.as_deref(), Some(pending_id.as_str()));

    // Dissolved: gone on both sides.
    assert_eq!(a.call("delete", json!([group])).await, true);
    assert!(a.groups().is_empty());
    assert!(b.groups().is_empty());
    assert!(!a.dir.join(format!("groups/{group}.json")).exists());
    // Neither instance has the group's files any more.
    assert!(!a.dir.join(format!("files/{group}")).exists());
    assert!(!b.dir.join(format!("files/{group}")).exists());
}

#[tokio::test]
async fn who_a_request_is_from_is_what_the_channel_says_not_what_the_request_claims() {
    let network = Network::new();
    let owner = network.node_with(
        "owner",
        Arc::new(RecordingHost::with_agents(&[("agent_b", "Analyst B")])),
    );
    let bob = network.node("bob");
    bob.call("saveIdentity", json!([{ "displayName": "Mac Bob" }]))
        .await;
    let group = group_on(&owner, json!({ "name": "By certificate" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let (owner_id, bob_id) = (owner.id(), bob.id());
    let token = bob.the_group(&group).access_token;
    let owner_name = display_name(&owner).await;
    // Says, as Bob, a message that claims the owner sent it. In the suite the
    // impostor sent a header naming the owner as well; a request has no such
    // field here, and no handler reads anything of the sender but what the
    // channel made of the certificate.
    async fn say(
        bob: &Node,
        owner: &Node,
        group: &str,
        token: &str,
        owner_name: &str,
        sender: &str,
    ) -> (u16, Value) {
        bob.request(
            owner,
            post(
                format!("/api/online-groups/{group}/messages"),
                message_post(
                    group,
                    sender,
                    owner_name,
                    "Signed as someone else",
                    json!({}),
                    json!([]),
                ),
                Some(token),
            ),
        )
        .await
    }
    let not_taken = (
        400,
        json!({ "error": "Message sender identity does not match the requesting peer." }),
    );
    assert_eq!(
        say(&bob, &owner, &group, &token, &owner_name, &owner_id).await,
        not_taken
    );
    assert!(owner.the_group(&group).messages.is_empty());

    // With no proved sender at all, nothing is answered.
    let bare = bob
        .request_as_written(&owner, get("/api/online-groups/profile", None))
        .await;
    assert_eq!(
        (bare.status, bare.body),
        (401, json!({ "error": "需要有效的实例证书。" }))
    );

    // As itself: kept, under its own name and not the one it claimed.
    let own = say(&bob, &owner, &group, &token, &owner_name, &bob_id).await;
    assert_eq!(own.0, 200, "{}", own.1);
    let stored = said_on(&owner, &group, "Signed as someone else");
    assert_eq!(stored.sender_peer_id, bob_id);
    assert_eq!(stored.sender_name, "Mac Bob");

    // A task Bob hands to the owner's Agent waits for the owner, and only the
    // owner says yes to it: as the owner it is not Bob's to say, and as Bob
    // it is not Bob's task to decide.
    owner.call("addAgent", json!([group, "agent_b"])).await;
    bob.wait_for("the owner's Agent on Bob's copy", || {
        bob.the_group(&group)
            .members
            .iter()
            .any(|member| member.agent_id.as_deref() == Some("agent_b"))
    })
    .await;
    let mentioned = bob
        .call(
            "sendMessage",
            json!([group, "@Analyst B Summarize the launch risks"]),
        )
        .await;
    assert_eq!(at(&mentioned, "deliveryErrors"), &json!([]));
    // Handing the task over is not waited for by the sending of the message.
    owner
        .wait_for("the task on the owner's copy", || {
            owner
                .group(&group)
                .is_some_and(|group| !group.delegations.is_empty())
        })
        .await;
    let pending = owner.the_group(&group).delegations[0].clone();
    assert_eq!(pending.status, DelegationStatus::PendingOwnerApproval);
    let decide =
        |by: &str| json!({ "delegationId": pending.id, "decidedByPeerId": by, "approved": true });
    let decision = format!(
        "/api/online-groups/{group}/delegations/{}/decision",
        pending.id
    );
    assert_eq!(
        bob.request(
            &owner,
            post(decision.clone(), decide(&owner_id), Some(&token))
        )
        .await,
        (
            400,
            json!({ "error": "Delegation decision identity does not match the requesting peer." })
        )
    );
    assert_eq!(
        bob.request(&owner, post(decision, decide(&bob_id), Some(&token)))
            .await,
        (
            400,
            json!({ "error": "Only the agent owner can decide this delegation." })
        )
    );
    assert_eq!(
        delegated(&owner, &group, &pending.id).status,
        DelegationStatus::PendingOwnerApproval
    );

    // Nor is the owner's Agent Bob's to take out.
    let analyst = agent_member(&owner, &group, "agent_b");
    let removed = bob
        .request(
            &owner,
            post(
                format!("/api/online-groups/{group}/members/remove"),
                json!({ "memberId": analyst.id }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(
        (removed.0, at(&removed.1, "error").clone()),
        (
            400,
            json!("Members can only remove their own group agents.")
        )
    );
    assert!(owner
        .the_group(&group)
        .members
        .iter()
        .any(|member| member.id == analyst.id));
}

#[tokio::test]
async fn a_member_that_was_away_is_brought_up_to_date_by_reading_the_group_again_and_nothing_arrives_twice(
) {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    for (node, name) in [(&owner, "Mac A"), (&bob, "Mac B"), (&cara, "Mac C")] {
        named(node, name).await;
    }
    let group = group_on(&owner, json!({ "name": "Catch up" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    for node in [&bob, &cara] {
        node.call("sync", json!([group])).await;
    }
    let snapshot = Shared::group_path(&group, "/snapshot");
    let readings = |of: &str| network.count(of, "GET", &snapshot);

    // Cara is away for all of it: three messages, one with a file, and a new
    // name for the group.
    cara.channel.go_offline();
    let mut missed = Vec::new();
    for step in 0..3 {
        let files = if step == 1 {
            vec![json!({
                "name": "while-away.txt",
                "mimeType": "text/plain",
                "dataBase64": base64_of("written while Cara was away"),
            })]
        } else {
            Vec::new()
        };
        let content = if step == 2 {
            "@Mac C said while away 2".to_string()
        } else {
            format!("Said while away {step}")
        };
        let sent = owner
            .call("sendMessage", json!([group, content, files]))
            .await;
        let errors = list(&sent, "deliveryErrors");
        assert_eq!(errors.len(), 1, "{sent}");
        assert!(text(&errors[0], "").starts_with(&cara.id()), "{sent}");
        missed.push(content);
    }
    owner
        .call("update", json!([group, { "name": "Catch up, renamed" }]))
        .await;
    let last = missed.last().cloned();
    bob.wait_for("the last message on Bob's copy", || {
        bob.the_group(&group)
            .messages
            .iter()
            .any(|message| Some(&message.content) == last.as_ref())
    })
    .await;
    assert_eq!(bob.the_group(&group).name, "Catch up, renamed");
    assert!(cara
        .the_group(&group)
        .messages
        .iter()
        .all(|message| !missed.contains(&message.content)));
    assert_eq!(cara.the_group(&group).name, "Catch up");

    // Back: one reading of the group brings all of it, asking each of the
    // others once, and the answer is the group as it is afterwards.
    cara.channel.come_online();
    let (from_owner, from_bob) = (readings("owner"), readings("bob"));
    let synced = cara.call("sync", json!([group])).await;
    assert_eq!(text(&synced, "name"), "Catch up, renamed");
    for content in &missed {
        assert!(
            list(&synced, "messages")
                .iter()
                .any(|message| message["content"] == *content),
            "{content}"
        );
    }
    assert_eq!(readings("owner"), from_owner + 1);
    assert_eq!(readings("bob"), from_bob + 1);

    // Reading it again, however often, adds nothing twice.
    for _ in 0..2 {
        cara.call("sync", json!([group])).await;
    }
    let ids: Vec<String> = cara
        .the_group(&group)
        .messages
        .iter()
        .map(|message| message.id.clone())
        .collect();
    let distinct: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    assert_eq!(ids.len(), distinct.len());
    for content in &missed {
        assert_eq!(
            cara.the_group(&group)
                .messages
                .iter()
                .filter(|message| message.content == *content)
                .count(),
            1
        );
    }
    assert_eq!(cara.the_group(&group).name, "Catch up, renamed");

    // The file was not pushed to Cara, so reading it asks whoever sent it,
    // and the copy that comes back is kept: the next reading asks nobody.
    let away = said_on(&cara, &group, "Said while away 1");
    assert_eq!(away.attachments.len(), 1);
    let (file_id, file_name) = (
        away.attachments[0].id.clone(),
        away.attachments[0].name.clone(),
    );
    let kept = cara.dir.join(format!("files/{group}/{file_id}"));
    assert!(!kept.exists());
    let fetch = Shared::group_path(&group, &format!("/files/{file_id}"));
    let fetches = network.count("owner", "GET", &fetch);
    let read = cara
        .call("readAttachment", json!([group, file_id.clone()]))
        .await;
    assert_eq!(text(&read, "name"), file_name);
    assert_eq!(
        crate::text::decode_base64(text(&read, "dataBase64")),
        b"written while Cara was away"
    );
    assert_eq!(network.count("owner", "GET", &fetch), fetches + 1);
    assert_eq!(
        read_file_of(&cara, &format!("files/{group}/{file_id}")),
        json!({
            "dataBase64": base64_of("written while Cara was away")
        })
    );
    cara.call("readAttachment", json!([group, file_id.clone()]))
        .await;
    assert_eq!(network.count("owner", "GET", &fetch), fetches + 1);

    // One of them named Cara. The mark comes with the reading, and the two
    // readings after it do not tell of it again.
    assert_eq!(readings("owner"), from_owner + 3);
    cara.settle().await;
    let state = cara.state().await;
    assert_eq!(at(&state, "mentionGroupIds"), &json!([group]));
    assert_eq!(cara.host.changed("mentioned").len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_group_in_which_nothing_changes_is_read_less_and_less_often_up_to_every_two_minutes_and_a_group_of_one_person_never(
) {
    use crate::types::{DEFAULT_SYNC_INTERVAL, MAX_SYNC_INTERVAL};
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Kept in step" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let alone = group_on(&bob, json!({ "name": "Only Bob" })).await;
    let readings =
        |group: &str| network.count("owner", "GET", &Shared::group_path(group, "/snapshot"));
    let seconds = Duration::from_secs;

    // In step before the background starts, so that what is read below is
    // only what the wait decides.
    bob.call("sync", json!([group.clone()])).await;
    let in_step = readings(&group);
    assert_eq!(bob.reading_wait(), DEFAULT_SYNC_INTERVAL);

    // Started, and given its first turn: the first reading is twenty seconds
    // from now.
    bob.service.start();
    bob.settle().await;
    assert_eq!(readings(&group), in_step);
    tokio::time::advance(seconds(19)).await;
    assert_eq!(
        readings(&group),
        in_step,
        "twenty seconds is the shortest wait"
    );
    tokio::time::advance(seconds(2)).await;
    bob.wait_for("the first reading", || readings(&group) == in_step + 1)
        .await;
    // A group nobody else is in is read from nobody.
    assert_eq!(readings(&alone), 0);
    assert_eq!(
        bob.reading_wait(),
        seconds(40),
        "nothing was found, so the next wait is twice as long"
    );

    // Nothing found again: forty seconds go by with no reading, where twenty
    // used to be the whole wait.
    tokio::time::advance(seconds(38)).await;
    assert_eq!(readings(&group), in_step + 1);
    tokio::time::advance(seconds(2)).await;
    bob.wait_for("the second reading, forty seconds after the first", || {
        readings(&group) == in_step + 2
    })
    .await;
    assert_eq!(bob.reading_wait(), seconds(80));

    tokio::time::advance(seconds(78)).await;
    assert_eq!(readings(&group), in_step + 2);
    tokio::time::advance(seconds(2)).await;
    bob.wait_for("the third reading, eighty seconds after the second", || {
        readings(&group) == in_step + 3
    })
    .await;
    assert_eq!(bob.reading_wait(), MAX_SYNC_INTERVAL);

    // And every two minutes from then on, which is as long as it gets.
    for read in 4..=5usize {
        tokio::time::advance(seconds(118)).await;
        assert_eq!(readings(&group), in_step + read - 1);
        tokio::time::advance(seconds(2)).await;
        bob.wait_for("a reading two minutes after the last", || {
            readings(&group) == in_step + read
        })
        .await;
        assert_eq!(bob.reading_wait(), MAX_SYNC_INTERVAL);
    }

    // Stopped, it is read no more.
    bob.service.stop();
    tokio::time::advance(seconds(600)).await;
    assert_eq!(readings(&group), in_step + 5);
}

#[tokio::test]
async fn a_roster_row_that_names_an_address_nothing_can_reach_is_refused_and_the_row_stands() {
    use worldbase_lan::channel::api;
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let newcomer = network.node("newcomer");
    let group = group_on(&owner, json!({ "name": "Addresses" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let token = bob.the_group(&group).access_token;
    let path = format!("/api/online-groups/{group}/members");
    let before = member_row(&owner, &group, &bob.id());
    assert!(!before.base_url.is_empty(), "{before:?}");
    let own_row = |base_url: &str| {
        json!({
            "id": before.id,
            "peerId": bob.id(),
            "kind": "human",
            "peerName": "Mac Bob",
            "baseUrl": base_url,
        })
    };

    // Somebody's own row, under an address nothing can reach.
    let said = bob
        .request(
            &owner,
            post(path.clone(), own_row("https://8.8.8.8:19529"), Some(&token)),
        )
        .await;
    assert_eq!(said, (400, json!({ "error": api::NOT_PRIVATE_ADDRESS })));
    assert_eq!(member_row(&owner, &group, &bob.id()), before);

    // No address is not a bad one: the row keeps the one it had, and the rest
    // of what was said is taken.
    let kept = bob
        .request(&owner, post(path.clone(), own_row(""), Some(&token)))
        .await;
    assert_eq!(kept.0, 200, "{}", kept.1);
    let renamed = member_row(&owner, &group, &bob.id());
    assert_eq!(renamed.peer_name, "Mac Bob");
    assert_eq!(renamed.base_url, before.base_url);

    // Whoever may let somebody in says that they have joined, under such an
    // address: they are not put in the group.
    owner
        .call("setMemberAccessRole", json!([group, bob.id(), "admin"]))
        .await;
    let announced = bob
        .request(
            &owner,
            post(
                path,
                json!({
                    "id": format!("{}:human", newcomer.id()),
                    "peerId": newcomer.id(),
                    "kind": "human",
                    "peerName": "Mac New",
                    "baseUrl": "http://192.168.50.9:19529",
                }),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(announced, (400, json!({ "error": api::PLAINTEXT_ADDRESS })));
    assert!(owner.the_group(&group).human_of(&newcomer.id()).is_none());
}

#[tokio::test]
async fn delivery_and_read_receipts_are_per_authenticated_member_and_read_never_regresses() {
    let network = Network::new();
    let a = network.node("receipt-a");
    let b = network.node("receipt-b");
    let c = network.node("receipt-c");
    let made = a.call("create", json!([{"name":"Receipts"}])).await;
    let group = text(&made, "id").to_string();
    invite_into(&a, &b, &group, "").await;
    invite_into(&a, &c, &group, "").await;
    let sent = a
        .call(
            "sendMessage",
            json!([&group,"hello",[],{"messageId":"client-message-1"}]),
        )
        .await;
    assert_eq!(text(&sent, "messageId"), "client-message-1");
    let original = said_on(&a, &group, "hello");
    assert_eq!(original.receipts.len(), 2);
    assert!(original.receipts.iter().all(|r| r.status == "delivered"));
    b.call("markMessagesRead", json!([&group, [original.id]]))
        .await;
    let after = said_on(&a, &group, "hello");
    assert_eq!(
        after
            .receipts
            .iter()
            .find(|r| r.peer_id == b.id())
            .unwrap()
            .status,
        "read"
    );
    assert_eq!(
        after
            .receipts
            .iter()
            .find(|r| r.peer_id == c.id())
            .unwrap()
            .status,
        "delivered"
    );
    // Claims in a body cannot acknowledge somebody else's reading.
    let token = a.the_group(&group).access_token;
    let response = b
        .request(
            &a,
            post(
                Shared::group_path(&group, "/receipts"),
                json!({"messageIds":[original.id],"peerId":c.id()}),
                Some(&token),
            ),
        )
        .await;
    assert_eq!(response.0, 200);
    assert_eq!(
        said_on(&a, &group, "hello")
            .receipts
            .iter()
            .find(|r| r.peer_id == c.id())
            .unwrap()
            .status,
        "delivered"
    );
    let outsider = network.node("receipt-outsider");
    assert!(
        outsider
            .request(
                &a,
                post(
                    Shared::group_path(&group, "/receipts"),
                    json!({"messageIds":[original.id]}),
                    Some(&token)
                )
            )
            .await
            .0
            >= 400
    );
    a.service
        .shared
        .update_message_receipt(
            &group,
            &original.id,
            &b.id(),
            "failed",
            Some("late timeout".into()),
        )
        .unwrap();
    assert_eq!(
        said_on(&a, &group, "hello")
            .receipts
            .iter()
            .find(|r| r.peer_id == b.id())
            .unwrap()
            .status,
        "read"
    );
    let reply = b
        .call(
            "sendMessage",
            json!([&group,"reply",[],{"messageId":"client-reply","replyTo":original.id}]),
        )
        .await;
    assert_eq!(text(&reply, "messageId"), "client-reply");
    assert_eq!(
        said_on(&a, &group, "reply").reply_to.as_deref(),
        Some("client-message-1")
    );
    assert!(a.group_file(&group)["messages"][0]["receipts"].is_array());
}

#[tokio::test]
async fn reactions_sync_toggle_persist_and_reject_spoofed_authors() {
    let network = Network::new();
    let a = network.node("reaction-a");
    let b = network.node("reaction-b");
    let c = network.node("reaction-c");
    let made = a.call("create", json!([{"name":"Reactions"}])).await;
    let group = text(&made, "id").to_string();
    invite_into(&a, &b, &group, "").await;
    invite_into(&a, &c, &group, "").await;
    a.call("sendMessage", json!([&group, "hello", []])).await;
    let id = said_on(&a, &group, "hello").id;
    for node in [&b, &c] {
        node.call("setMessageReaction", json!([&group, &id, "👍", true]))
            .await;
    }
    // Repeating a desired state is idempotent, not another vote.
    b.call("setMessageReaction", json!([&group, &id, "👍", true]))
        .await;
    for node in [&a, &b, &c] {
        let message = said_on(node, &group, "hello");
        assert_eq!(message.reactions.iter().filter(|r| r.active).count(), 2);
    }
    b.call("setMessageReaction", json!([&group, &id, "👍", false]))
        .await;
    let token = a.the_group(&group).access_token;
    let stale = json!({"messageId":id,"reaction":{"peerId":b.id(),"emoji":"👍","active":true,"revision":1}});
    assert_eq!(
        b.request(
            &a,
            post(
                Shared::group_path(&group, "/reactions"),
                stale,
                Some(&token)
            )
        )
        .await
        .0,
        200
    );
    let spoof = json!({"messageId":id,"reaction":{"peerId":c.id(),"emoji":"❤️","active":true,"revision":3}});
    assert!(
        b.request(
            &a,
            post(
                Shared::group_path(&group, "/reactions"),
                spoof,
                Some(&token)
            )
        )
        .await
        .0 >= 400
    );
    for node in [&a, &b, &c] {
        let message = said_on(node, &group, "hello");
        assert_eq!(message.reactions.iter().filter(|r| r.active).count(), 1);
        let persisted = node.group_file(&group);
        assert!(persisted["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == id && m["reactions"].as_array().unwrap().len() == 2));
    }
    assert!(b
        .ask(
            "setMessageReaction",
            json!([&group, &id, "plain text", true])
        )
        .await
        .is_err());
    assert!(b
        .ask("setMessageReaction", json!([&group, "missing", "👍", true]))
        .await
        .is_err());
    let outsider = network.node("reaction-outsider");
    let forbidden = json!({"messageId":id,"reaction":{"peerId":outsider.id(),"emoji":"👍","active":true,"revision":1}});
    assert!(
        outsider
            .request(
                &a,
                post(
                    Shared::group_path(&group, "/reactions"),
                    forbidden,
                    Some(&token)
                )
            )
            .await
            .0
            >= 400
    );
    // Snapshot reconciliation restores registers on existing message IDs.
    a.service.shared.with_state(|state| {
        let mut local = state.store.get_group(&group).unwrap();
        local
            .messages
            .iter_mut()
            .find(|m| m.id == id)
            .unwrap()
            .reactions
            .clear();
        state.store.save_group(&local).unwrap();
    });
    a.call("sync", json!([&group])).await;
    let after = said_on(&a, &group, "hello");
    assert_eq!(after.reactions.len(), 2);
    assert!(
        !after
            .reactions
            .iter()
            .find(|r| r.peer_id == b.id())
            .unwrap()
            .active
    );
}

#[tokio::test]
async fn group_context_search_returns_matching_messages_and_attachment_ids() {
    let network = Network::new();
    let node = network.node("context-search");
    let created = node.call("create", json!([{"name":"Search room"}])).await;
    let group = text(&created, "id").to_string();
    node.call(
        "sendMessage",
        json!([&group, "项目采用蓝绿发布，回滚窗口是十五分钟。", []]),
    )
    .await;
    node.call(
        "sendMessage",
        json!([&group, "补充：启动检查由研发负责人确认。", [{
            "name": "release-checklist.png",
            "mimeType": "image/png",
            "dataBase64": base64_of("image")
        }]]),
    )
    .await;

    let result = node
        .call("searchMessages", json!([&group, "蓝绿发布", 8]))
        .await;
    assert_eq!(list(&result, "messages").len(), 1);
    assert!(text(&result, "messages.0.content").contains("十五分钟"));

    let latest = node.call("searchMessages", json!([&group, "", 1])).await;
    assert_eq!(list(&latest, "messages").len(), 1);
    assert_eq!(
        text(&latest, "messages.0.attachments.0.name"),
        "release-checklist.png"
    );
    assert_eq!(
        text(&latest, "messages.0.attachments.0.mimeType"),
        "image/png"
    );
}
