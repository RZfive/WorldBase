//! Every path another instance can ask of this one: who is answered what,
//! how a path is matched, and what is said when something goes wrong on this
//! side.
//!
//! The scenarios are the second addendum's. G3: that who sent a request is
//! what the channel proved and nothing else, on every path, and that a
//! request naming no sender is answered nothing. G2: that reading a whole
//! group or a file takes being in the group, and not only holding its token.
//! G5: that a file that is not there is always said the same way, that a
//! parameter missing or of the wrong kind is a steady refusal in the words it
//! always used, and that a failure on this side is told as nothing more than
//! that, with the reason written down here. One scenario of the TypeScript
//! suite belongs here too, being about the service and not the window: an
//! admin edits what the group says of itself, but not who may join.
//!
//! The table has one request on a row: who sends it, what the body says of
//! who sent it, and the status and the whole body that have to come back. The
//! sender is always who the channel says it is, so a row whose body names
//! somebody else is exactly somebody impersonating them.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Value};
use worldbase_lan::channel::PeerRequest;

use super::{
    agent_of, at, get, group_on, has_keys, invite_into, message_post, named, post, row, text,
};
use crate::error::GroupResult;
use crate::messages::{self as msg, to_peer};
use crate::service::Shared;
use crate::testing::host::RecordingHost;
use crate::testing::node::{read_json, write_json, Node};
use crate::testing::Network;
use crate::text::{encode_base64, now_iso, random_uuid, sha256_hex};
use crate::types::{
    AccessRole, DelegationStatus, GroupRecord, InboxItem, InboxStatus, JoinPolicy, MemberKind,
};

/// The instances the paths are asked of, and what each of them holds.
struct Stage {
    /// Owns the room, and has an Agent in it.
    owner: Node,
    /// An admin of the room.
    admin: Node,
    /// A member of the room with an Agent of its own in it.
    member: Node,
    /// In no group, knowing the room and its token all the same: what a
    /// leaked token is.
    outsider: Node,
    /// In no group either, and invited in the course of the scenarios.
    newcomer: Node,
    room: String,
    token: String,
    invite_token: String,
    /// The row ids of the two Agents, a task waiting for the owner's yes,
    /// and the file of a message.
    agent_of_member: String,
    agent_of_owner: String,
    delegation: String,
    attachment: String,
}

/// Makes the instances and the room, with an admin, a member and both Agents
/// in it, a file in a message, and a task handed to the owner's Agent.
async fn stage(network: &Arc<Network>) -> Stage {
    let owner = network.node_with(
        "owner",
        Arc::new(RecordingHost::with_agents(&[("agent-o", "Owner's Agent")])),
    );
    let admin = network.node("admin");
    let member = network.node_with(
        "member",
        Arc::new(RecordingHost::with_agents(&[("agent-m", "Member's Agent")])),
    );
    let outsider = network.node("outsider");
    let newcomer = network.node("newcomer");
    for (node, name) in [
        (&owner, "Owner"),
        (&admin, "Admin"),
        (&member, "Member"),
        (&outsider, "Outsider"),
        (&newcomer, "Newcomer"),
    ] {
        named(node, name).await;
    }
    let room = group_on(
        &owner,
        json!({ "name": "The room", "description": "As it was" }),
    )
    .await;
    invite_into(&owner, &admin, &room, "研发").await;
    owner
        .call("setMemberAccessRole", json!([room, admin.id(), "admin"]))
        .await;
    invite_into(&owner, &member, &room, "研发").await;
    member
        .call("addAgent", json!([room, "agent-m", "核对员"]))
        .await;
    owner.call("addAgent", json!([room, "agent-o"])).await;
    owner.settle().await;
    let on_owner = owner.the_group(&room);
    let token = on_owner.access_token.clone();
    let invite_token = on_owner.invite_token.clone();
    let agent_of_member = agent_of(&owner, &room, &member.id(), "agent-m").id;
    let agent_of_owner = agent_of(&owner, &room, &owner.id(), "agent-o").id;

    // A message with a file, and a task for the owner's Agent.
    let attachment = "notes.txt".to_string();
    let with_file = message_post(
        &room,
        &member.id(),
        "Member",
        "The notes",
        json!({
            "attachments": [{
                "id": attachment,
                "name": "notes.txt",
                "mimeType": "text/plain",
                "size": 5,
                "sha256": sha256_hex(b"notes"),
                "sourcePeerId": member.id(),
            }],
        }),
        json!([{ "id": attachment, "dataBase64": encode_base64(b"notes") }]),
    );
    let (status, body) = member
        .request(
            &owner,
            post(
                Shared::group_path(&room, "/messages"),
                with_file,
                Some(&token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let delegation = "handover-1".to_string();
    let handed = json!({
        "id": delegation,
        "groupId": room,
        "fromPeerId": member.id(),
        "fromName": "Member",
        "fromAgentId": "agent-m",
        "fromAgentName": "Member's Agent",
        "toAgentMemberId": agent_of_owner,
        "toAgentName": "Owner's Agent",
        "toOwnerPeerId": owner.id(),
        "task": "Look into it",
        "createdAt": now_iso(),
    });
    let (status, body) = member
        .request(
            &owner,
            post(
                Shared::group_path(&room, "/delegations"),
                handed,
                Some(&token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(text(&body, "delegation.status"), "pending_owner_approval");
    Stage {
        owner,
        admin,
        member,
        outsider,
        newcomer,
        room,
        token,
        invite_token,
        agent_of_member,
        agent_of_owner,
        delegation,
        attachment,
    }
}

impl Stage {
    /// `rest` under the room, as the TypeScript suite spelled its paths.
    fn path(&self, rest: &str) -> String {
        Shared::group_path(&self.room, rest)
    }

    /// An invitation to the room, signed as its owner signs one and saying
    /// that `inviter` sent it.
    fn invitation(&self, inviter: &str) -> Value {
        let group = self.owner.the_group(&self.room);
        let own = row(&group, &self.owner.id());
        json!({
            "invitationId": format!("invite-{}", random_uuid()),
            "groupId": self.room,
            "groupName": group.name,
            "groupIcon": group.icon,
            "groupDescription": group.description,
            "inviterPeerId": inviter,
            "inviterName": group.owner_name,
            "inviterRole": own.role,
            "inviterAvatar": own.avatar,
            "inviterBackground": own.background,
            "inviterTags": own.tags,
            "role": "研发",
            "inviteToken": self.invite_token,
            "baseUrl": self.owner.url(),
            "createdAt": now_iso(),
        })
    }

    /// A request to join the room the way an older version sends it, saying
    /// that `requester` asked.
    fn ask_to_join(&self, requester: &str) -> Value {
        let group = self.owner.the_group(&self.room);
        json!({
            "requestId": format!("ask-{}", random_uuid()),
            "groupId": self.room,
            "groupName": group.name,
            "groupIcon": group.icon,
            "groupDescription": group.description,
            "requesterPeerId": requester,
            "requesterName": "Somebody",
            "requesterRole": "研发",
            "requesterAvatar": "",
            "requesterBackground": "aurora",
            "requesterTags": [],
            "baseUrl": self.outsider.url(),
            "requestedRole": "研发",
            "createdAt": now_iso(),
        })
    }

    /// Taking up an invitation as `peer` would, with the credential given.
    fn takes_up(&self, peer: &str, invite_token: Value) -> Value {
        json!({
            "invitationId": "made-up",
            "inviteToken": invite_token,
            "peerId": peer,
            "displayName": "Somebody",
            "avatar": "",
            "background": "aurora",
            "tags": [],
            "role": "研发",
            "baseUrl": self.outsider.url(),
        })
    }

    /// What `sender` says in the room, as the sender's own instance writes it.
    fn says(&self, sender: &str, content: &str, extra: Value) -> Value {
        message_post(&self.room, sender, "Somebody", content, extra, json!([]))
    }

    /// A person's roster row for `peer`, as a member's own instance would
    /// send it.
    fn row_of(&self, peer: &str) -> Value {
        let at = now_iso();
        json!({
            "id": format!("{peer}:human"),
            "peerId": peer,
            "peerName": "Somebody",
            "kind": "human",
            "role": "研发",
            "avatar": "",
            "background": "aurora",
            "tags": [],
            "accessRole": "member",
            "baseUrl": self.owner.url(),
            "joinedAt": at,
            "updatedAt": at,
        })
    }

    /// The row of the member's Agent, as the member would send it.
    fn agent_row_of_member(&self) -> Value {
        let at = now_iso();
        json!({
            "id": self.agent_of_member,
            "peerId": self.member.id(),
            "peerName": "Member",
            "kind": "agent",
            "role": "核对员",
            "avatar": "",
            "background": "aurora",
            "tags": [],
            "accessRole": "member",
            "baseUrl": self.member.url(),
            "agentId": "agent-m",
            "agentName": "Member's Agent",
            "joinedAt": at,
            "updatedAt": at,
        })
    }

    /// A task for the owner's Agent, saying that `from` hands it on.
    fn hands_on(&self, from: &str) -> Value {
        json!({
            "id": format!("handover-{}", random_uuid()),
            "groupId": self.room,
            "fromPeerId": from,
            "fromName": "Somebody",
            "toAgentMemberId": self.agent_of_owner,
            "toOwnerPeerId": self.owner.id(),
            "task": "Look into it",
            "createdAt": now_iso(),
        })
    }

    /// Saying that `decided_by` answered the task `delegation`.
    fn decision(&self, delegation: &str, decided_by: &str) -> Value {
        json!({ "delegationId": delegation, "decidedByPeerId": decided_by, "approved": true })
    }

    /// The id of a person's row in the room as the owner has it.
    fn human_row_of(&self, peer: &str) -> String {
        row(&self.owner.the_group(&self.room), peer).id.clone()
    }
}

/// What has to come back for one request of the table.
#[derive(Debug)]
enum Answer {
    /// The status and the whole body.
    Body(u16, Value),
    /// A refusal: the status and the `{ error }` of it.
    Refused(u16, &'static str),
    /// `200`, and under the key the room as its owner has it on disk once the
    /// request is answered.
    RoomUnder(&'static str),
    /// `200`, the room as its owner has it, and the moment it was read.
    Snapshot,
    /// `200`, the file of the message.
    File,
}

/// One request of the table.
struct Ask<'a> {
    /// What is asked, for when the answer is not what it has to be.
    route: String,
    sender: &'a Node,
    to: &'a Node,
    request: PeerRequest,
    answer: Answer,
}

/// A request that has to be refused, with exactly these words.
fn refused<'a>(
    sender: &'a Node,
    to: &'a Node,
    request: PeerRequest,
    status: u16,
    error: &'static str,
) -> Ask<'a> {
    asked(sender, to, request, Answer::Refused(status, error))
}

/// A request that has to be answered with exactly this.
fn answered<'a>(sender: &'a Node, to: &'a Node, request: PeerRequest, answer: Answer) -> Ask<'a> {
    asked(sender, to, request, answer)
}

/// One row of the table.
fn asked<'a>(sender: &'a Node, to: &'a Node, request: PeerRequest, answer: Answer) -> Ask<'a> {
    let route = format!("{} {}", request.method, request.path);
    Ask {
        route,
        sender,
        to,
        request,
        answer,
    }
}

/// Sends every request of the table the way the channel would carry it, from
/// the instance named as the sender and no other, and fails on the first
/// answer that is not what the row says.
async fn ask_all(stage: &Stage, table: &[Ask<'_>]) {
    for ask in table {
        let (status, body) = ask.sender.request(ask.to, ask.request.clone()).await;
        let what = format!(
            "{} asking {} for {} with {}",
            ask.sender.name,
            ask.to.name,
            ask.route,
            ask.request
                .body
                .as_ref()
                .map_or("-".to_string(), |body| body.to_string())
        );
        match &ask.answer {
            Answer::Body(wanted, whole) => {
                assert_eq!((status, body.clone()), (*wanted, whole.clone()), "{what}")
            }
            Answer::Refused(wanted, error) => assert_eq!(
                (status, body.clone()),
                (*wanted, json!({ "error": error })),
                "{what}"
            ),
            Answer::RoomUnder(key) => {
                assert_eq!(status, 200, "{what}: {body}");
                has_keys(&body, &[key]);
                assert_eq!(
                    at(&body, key),
                    &stage.owner.the_group(&stage.room).view(),
                    "{what}"
                );
            }
            Answer::Snapshot => {
                assert_eq!(status, 200, "{what}: {body}");
                has_keys(&body, &["group", "serverTime"]);
                assert_eq!(
                    at(&body, "group"),
                    &stage.owner.the_group(&stage.room).view(),
                    "{what}"
                );
                assert!(text(&body, "serverTime").starts_with("20"), "{what}");
            }
            Answer::File => {
                assert_eq!(status, 200, "{what}: {body}");
                assert_eq!(
                    body,
                    json!({
                        "name": "notes.txt",
                        "mimeType": "text/plain",
                        "dataBase64": encode_base64(b"notes"),
                    }),
                    "{what}"
                );
            }
        }
    }
}

/// The people of the group, sorted.
fn humans_of(group: &GroupRecord) -> Vec<String> {
    let mut found: Vec<String> = group
        .humans()
        .map(|member| member.peer_id.clone())
        .collect();
    found.sort();
    found
}

/// The same ids, sorted, to compare against.
fn sorted(ids: &[&String]) -> Vec<String> {
    let mut found: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
    found.sort();
    found
}

/// The status of an inbox entry, as it reads.
fn entry_status(node: &Node, id: &str) -> InboxStatus {
    node.inbox()
        .into_iter()
        .find(|item| item.id == id)
        .map(|item| item.status)
        .expect("the entry is there")
}

#[tokio::test]
async fn every_path_refuses_whoever_says_in_the_body_that_somebody_else_sent_it_and_keeps_nothing_of_the_request(
) {
    let network = Network::new();
    let stage = stage(&network).await;
    let Stage {
        owner,
        admin,
        member,
        outsider,
        newcomer,
        ..
    } = &stage;
    let (owner_id, admin_id, member_id, outsider_id, newcomer_id) = (
        owner.id(),
        admin.id(),
        member.id(),
        outsider.id(),
        newcomer.id(),
    );
    let token = stage.token.clone();
    let invitations = |body: Value| post("/api/online-groups/invitations", body, None);
    let join_requests = |body: Value| post("/api/online-groups/join-requests", body, None);
    let join_responses = |body: Value| post("/api/online-groups/join-responses", body, None);
    let to_room = |rest: &str, body: Value| post(stage.path(rest), body, Some(&token));
    let from_room = |rest: &str| get(stage.path(rest), Some(&token));
    let decided = "/join-requests/decided";
    let decision_of = format!("/delegations/{}/decision", stage.delegation);

    // An outsider asks to join both ways: as this version does, which leaves
    // a request on the owner that is waiting for the owner's own yes, and as
    // an older version does.
    outsider.see(&[owner]);
    let asked = outsider
        .call("requestJoin", json!([owner_id, stage.room]))
        .await;
    let own_ask = text(&asked, "id").to_string();
    let raw_ask = stage.ask_to_join(&outsider_id);
    let raw_ask_id = raw_ask["requestId"].as_str().expect("named").to_string();
    let files_before = owner.groups().len();

    let table: Vec<Ask> = vec![
        // ---- `POST /invitations`: the inviter named is who sent it -----------
        refused(
            member,
            newcomer,
            invitations(stage.invitation(&owner_id)),
            400,
            to_peer::INVITATION_SENDER_MISMATCH,
        ),
        {
            let mut unsigned = stage.invitation(&member_id);
            unsigned["inviteToken"] = json!("");
            refused(
                member,
                newcomer,
                invitations(unsigned),
                400,
                to_peer::INVITATION_INCOMPLETE,
            )
        },
        refused(
            member,
            newcomer,
            invitations(json!([])),
            400,
            to_peer::INVITATION_PAYLOAD,
        ),
        {
            let mut nameless = stage.invitation(&admin_id);
            nameless["groupId"] = json!(7);
            refused(
                member,
                newcomer,
                invitations(nameless),
                400,
                to_peer::INVITATION_INCOMPLETE,
            )
        },
        // The owner's own is taken.
        answered(
            owner,
            newcomer,
            invitations(stage.invitation(&owner_id)),
            Answer::Body(200, json!({ "accepted": true })),
        ),
        // ---- `POST /join-requests`: the requester, or whoever passed it on --
        refused(
            member,
            owner,
            join_requests(stage.ask_to_join(&outsider_id)),
            400,
            to_peer::JOIN_REQUEST_SENDER_MISMATCH,
        ),
        {
            let mut as_admin = stage.ask_to_join(&outsider_id);
            as_admin["forwardedBy"] = json!(admin_id);
            refused(
                member,
                owner,
                join_requests(as_admin),
                400,
                to_peer::JOIN_REQUEST_SENDER_MISMATCH,
            )
        },
        {
            // Passed on by somebody who is not in the group.
            let mut as_outsider = stage.ask_to_join(&newcomer_id);
            as_outsider["forwardedBy"] = json!(outsider_id);
            refused(
                outsider,
                owner,
                join_requests(as_outsider),
                400,
                to_peer::JOIN_REQUEST_SENDER_MISMATCH,
            )
        },
        refused(
            outsider,
            owner,
            join_requests(stage.ask_to_join("")),
            400,
            to_peer::JOIN_REQUEST_SENDER_MISMATCH,
        ),
        refused(
            outsider,
            owner,
            join_requests(json!("please")),
            400,
            to_peer::JOIN_REQUEST_PAYLOAD,
        ),
        refused(
            outsider,
            owner,
            join_requests(json!({})),
            404,
            to_peer::GROUP_NOT_FOUND,
        ),
        // As an older version asks: kept, and passed on to whoever may say yes.
        // The answer says who: the owner, then the admin.
        answered(
            outsider,
            owner,
            join_requests(raw_ask),
            Answer::Body(
                200,
                json!({ "accepted": true, "answerableBy": [owner_id, admin_id] }),
            ),
        ),
        // ---- `POST /join-responses`: only the instance that was asked -------
        refused(
            member,
            outsider,
            join_responses(json!({ "requestId": own_ask, "status": "approved" })),
            400,
            to_peer::JOIN_REQUEST_SENDER_MISMATCH,
        ),
        refused(
            member,
            outsider,
            join_responses(json!("no")),
            400,
            to_peer::JOIN_RESPONSE_PAYLOAD,
        ),
        answered(
            outsider,
            outsider,
            join_responses(json!({ "requestId": "nobody-asked", "status": "rejected" })),
            Answer::Body(200, json!({ "accepted": true })),
        ),
        // ---- `POST /:groupId/join-requests/decided`: owner or admin ----------
        refused(
            member,
            owner,
            to_room(
                decided,
                json!({ "requestId": raw_ask_id, "status": "approved" }),
            ),
            400,
            to_peer::JOIN_REQUEST_DECIDER_ONLY,
        ),
        refused(
            outsider,
            owner,
            to_room(
                decided,
                json!({ "requestId": raw_ask_id, "status": "rejected" }),
            ),
            400,
            to_peer::JOIN_REQUEST_DECIDER_ONLY,
        ),
        refused(
            newcomer,
            owner,
            post(
                stage.path(decided),
                json!({ "requestId": raw_ask_id, "status": "rejected" }),
                None,
            ),
            403,
            to_peer::ACCESS_TOKEN_INVALID,
        ),
        answered(
            admin,
            owner,
            to_room(
                decided,
                json!({ "requestId": raw_ask_id, "status": "approved" }),
            ),
            Answer::Body(200, json!({ "accepted": true })),
        ),
        // ---- `POST /:groupId/accept-invite`: signing in as oneself ----------
        refused(
            newcomer,
            owner,
            to_room(
                "/accept-invite",
                stage.takes_up(&outsider_id, json!(stage.invite_token)),
            ),
            400,
            to_peer::ACCEPT_INVITE_PEER_MISMATCH,
        ),
        refused(
            newcomer,
            owner,
            to_room(
                "/accept-invite",
                stage.takes_up(&newcomer_id, json!("made-up")),
            ),
            400,
            to_peer::INVITE_TOKEN_INVALID,
        ),
        refused(
            newcomer,
            owner,
            to_room("/accept-invite", stage.takes_up(&newcomer_id, json!(7))),
            400,
            to_peer::INVITE_TOKEN_INVALID,
        ),
        refused(
            newcomer,
            owner,
            to_room(
                "/accept-invite",
                stage.takes_up("", json!(stage.invite_token)),
            ),
            400,
            to_peer::PEER_ID_MISSING,
        ),
        refused(
            newcomer,
            owner,
            to_room("/accept-invite", json!([])),
            400,
            to_peer::ACCEPT_INVITE_PAYLOAD,
        ),
        refused(
            newcomer,
            owner,
            post(
                "/api/online-groups/no-such-room/accept-invite",
                stage.takes_up(&newcomer_id, json!(stage.invite_token)),
                None,
            ),
            404,
            to_peer::GROUP_NOT_FOUND,
        ),
        // ---- `GET /:groupId/snapshot`: a member, with the token --------------
        refused(
            outsider,
            owner,
            from_room("/snapshot"),
            403,
            to_peer::ACCESS_TOKEN_INVALID,
        ),
        refused(
            newcomer,
            owner,
            get(stage.path("/snapshot"), None),
            403,
            to_peer::ACCESS_TOKEN_INVALID,
        ),
        refused(
            newcomer,
            owner,
            get(stage.path("/snapshot"), Some("made-up")),
            403,
            to_peer::ACCESS_TOKEN_INVALID,
        ),
        answered(member, owner, from_room("/snapshot"), Answer::Snapshot),
        // ---- `GET /:groupId/invite-token`: owner or admin -------------------
        refused(
            member,
            owner,
            from_room("/invite-token"),
            400,
            to_peer::INVITE_TOKEN_ADMINS_ONLY,
        ),
        refused(
            outsider,
            owner,
            from_room("/invite-token"),
            400,
            to_peer::INVITE_TOKEN_ADMINS_ONLY,
        ),
        answered(
            admin,
            owner,
            from_room("/invite-token"),
            Answer::Body(200, json!({ "inviteToken": stage.invite_token })),
        ),
        // ---- `POST /:groupId/members/access-role`: the owner ----------------
        refused(
            admin,
            owner,
            to_room(
                "/members/access-role",
                json!({ "memberPeerId": member_id, "accessRole": "admin" }),
            ),
            400,
            msg::OWNER_SETS_ADMINS,
        ),
        refused(
            member,
            owner,
            to_room(
                "/members/access-role",
                json!({ "memberPeerId": member_id, "accessRole": "admin" }),
            ),
            400,
            msg::OWNER_SETS_ADMINS,
        ),
        refused(
            owner,
            owner,
            to_room(
                "/members/access-role",
                json!({ "memberPeerId": outsider_id, "accessRole": "admin" }),
            ),
            400,
            msg::MEMBER_NOT_IN_GROUP,
        ),
        refused(
            owner,
            owner,
            to_room(
                "/members/access-role",
                json!({ "memberPeerId": owner_id, "accessRole": "admin" }),
            ),
            400,
            msg::MEMBER_NOT_IN_GROUP,
        ),
        refused(
            owner,
            owner,
            to_room("/members/access-role", json!([])),
            400,
            msg::MEMBER_NOT_IN_GROUP,
        ),
        refused(
            owner,
            owner,
            to_room(
                "/members/access-role",
                json!({ "memberPeerId": 7, "accessRole": "admin" }),
            ),
            400,
            msg::MEMBER_NOT_IN_GROUP,
        ),
        // ---- `POST /:groupId/settings`: owner or admin ----------------------
        refused(
            member,
            owner,
            to_room("/settings", json!({ "name": "Said by a member" })),
            400,
            to_peer::SETTINGS_DECIDER_ONLY,
        ),
        refused(
            outsider,
            owner,
            to_room("/settings", json!({ "name": "Said by an outsider" })),
            400,
            to_peer::SETTINGS_DECIDER_ONLY,
        ),
        refused(
            admin,
            owner,
            to_room("/settings", json!([])),
            400,
            to_peer::SETTINGS_PAYLOAD,
        ),
        refused(
            admin,
            owner,
            to_room("/settings", json!({ "name": "" })),
            400,
            msg::GROUP_NAME_REQUIRED,
        ),
        refused(
            admin,
            owner,
            to_room("/settings", json!({ "name": 7 })),
            400,
            msg::GROUP_NAME_REQUIRED,
        ),
        // Who may join is the owner's call: the admin's word is not taken.
        answered(
            admin,
            owner,
            to_room(
                "/settings",
                json!({ "name": "Renamed by an admin", "icon": "room-icon", "description": "Said by an admin", "joinPolicy": "open" }),
            ),
            Answer::RoomUnder("group"),
        ),
        // ---- `POST /:groupId/messages`: the sender named is who sent it -----
        refused(
            member,
            owner,
            to_room(
                "/messages",
                stage.says(&admin_id, "As the admin", json!({})),
            ),
            400,
            to_peer::MESSAGE_SENDER_MISMATCH,
        ),
        refused(
            outsider,
            owner,
            to_room(
                "/messages",
                stage.says(&outsider_id, "Let me in", json!({})),
            ),
            400,
            to_peer::MESSAGE_SENDER_NOT_MEMBER,
        ),
        refused(
            member,
            owner,
            to_room(
                "/messages",
                stage.says(
                    &member_id,
                    "As the owner's Agent",
                    json!({ "kind": "agent", "senderName": "Owner's Agent" }),
                ),
            ),
            400,
            to_peer::AGENT_MESSAGE_FOREIGN_AGENT,
        ),
        refused(
            member,
            owner,
            to_room(
                "/messages",
                stage.says(&member_id, "Elsewhere", json!({ "groupId": "elsewhere" })),
            ),
            400,
            to_peer::MESSAGE_WRONG_GROUP,
        ),
        refused(
            member,
            owner,
            to_room("/messages", json!([])),
            400,
            to_peer::MESSAGE_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room("/messages", json!({ "message": 7 })),
            400,
            to_peer::MESSAGE_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room(
                "/messages",
                json!({ "message": { "groupId": stage.room, "senderPeerId": member_id } }),
            ),
            400,
            to_peer::MESSAGE_WRONG_GROUP,
        ),
        refused(
            member,
            owner,
            to_room(
                "/messages",
                message_post(
                    &stage.room,
                    &member_id,
                    "Somebody",
                    "With a file nobody listed",
                    json!({}),
                    json!([{ "id": "unlisted", "dataBase64": "YQ==" }]),
                ),
            ),
            400,
            to_peer::FILE_NOT_REFERENCED,
        ),
        // ---- `POST /:groupId/members`: a member's own row -------------------
        refused(
            outsider,
            owner,
            to_room("/members", stage.row_of(&outsider_id)),
            400,
            to_peer::MEMBER_SENDER_NOT_MEMBER,
        ),
        refused(
            member,
            owner,
            to_room("/members", stage.row_of(&admin_id)),
            400,
            to_peer::MEMBER_OWN_ROW_ONLY,
        ),
        refused(
            member,
            owner,
            to_room("/members", stage.row_of(&outsider_id)),
            400,
            to_peer::MEMBER_OWN_ROW_ONLY,
        ),
        {
            // The member's own Agent's row, saying it belongs to the admin.
            let mut foreign = stage.agent_row_of_member();
            foreign["peerId"] = json!(admin_id);
            refused(
                member,
                owner,
                to_room("/members", foreign),
                400,
                to_peer::MEMBER_OWN_ROW_ONLY,
            )
        },
        {
            let mut of_no_kind = stage.row_of(&member_id);
            of_no_kind["kind"] = json!("robot");
            refused(
                member,
                owner,
                to_room("/members", of_no_kind),
                400,
                to_peer::MEMBER_KIND_INVALID,
            )
        },
        {
            let mut of_no_kind = stage.row_of(&member_id);
            of_no_kind
                .as_object_mut()
                .expect("an object")
                .remove("kind");
            refused(
                member,
                owner,
                to_room("/members", of_no_kind),
                400,
                to_peer::MEMBER_KIND_INVALID,
            )
        },
        refused(
            member,
            owner,
            to_room("/members", json!([])),
            400,
            to_peer::MEMBER_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room("/members", json!({ "id": "x", "peerId": 7 })),
            400,
            to_peer::MEMBER_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room("/members", json!({ "peerId": member_id, "kind": "human" })),
            400,
            to_peer::MEMBER_PAYLOAD,
        ),
        {
            let mut renamed = stage.row_of(&member_id);
            renamed["peerName"] = json!("Member renamed");
            answered(
                member,
                owner,
                to_room("/members", renamed),
                Answer::RoomUnder("group"),
            )
        },
        // ---- `POST /:groupId/members/remove`: own Agents, or the owner -----
        refused(
            member,
            owner,
            to_room(
                "/members/remove",
                json!({ "memberId": stage.human_row_of(&owner_id) }),
            ),
            400,
            to_peer::OWNER_NOT_REMOVABLE,
        ),
        refused(
            member,
            owner,
            to_room(
                "/members/remove",
                json!({ "memberId": stage.human_row_of(&admin_id) }),
            ),
            400,
            to_peer::MEMBER_REMOVAL_NOT_ALLOWED,
        ),
        refused(
            member,
            owner,
            to_room(
                "/members/remove",
                json!({ "memberId": stage.agent_of_owner }),
            ),
            400,
            to_peer::MEMBER_REMOVAL_NOT_ALLOWED,
        ),
        refused(
            member,
            owner,
            to_room("/members/remove", json!({})),
            400,
            to_peer::MEMBER_ID_MISSING,
        ),
        refused(
            member,
            owner,
            to_room("/members/remove", json!({ "memberId": 7 })),
            400,
            to_peer::MEMBER_ID_MISSING,
        ),
        // ---- `POST /:groupId/delete`: the owner, as itself ------------------
        refused(
            admin,
            owner,
            to_room("/delete", json!({ "actorPeerId": admin_id })),
            400,
            to_peer::DELETE_OWNER_ONLY,
        ),
        refused(
            admin,
            owner,
            to_room("/delete", json!({ "actorPeerId": owner_id })),
            400,
            to_peer::DELETE_OWNER_ONLY,
        ),
        refused(
            admin,
            owner,
            to_room("/delete", json!({})),
            400,
            to_peer::DELETE_OWNER_ONLY,
        ),
        refused(
            outsider,
            owner,
            to_room("/delete", json!({ "actorPeerId": owner_id })),
            400,
            to_peer::DELETE_OWNER_ONLY,
        ),
        // ---- `POST /:groupId/delegations`: from a member, from their own Agent
        refused(
            member,
            owner,
            to_room("/delegations", stage.hands_on(&admin_id)),
            400,
            to_peer::DELEGATION_SENDER_MISMATCH,
        ),
        refused(
            outsider,
            owner,
            to_room("/delegations", stage.hands_on(&outsider_id)),
            400,
            to_peer::DELEGATION_SENDER_NOT_MEMBER,
        ),
        {
            // Handed on by the owner's Agent, which is not the member's.
            let mut foreign = stage.hands_on(&member_id);
            foreign["fromAgentId"] = json!("agent-o");
            refused(
                member,
                owner,
                to_room("/delegations", foreign),
                400,
                to_peer::DELEGATION_SOURCE_FOREIGN,
            )
        },
        {
            let mut of_nothing = stage.hands_on(&member_id);
            of_nothing["fromAgentId"] = json!(7);
            refused(
                member,
                owner,
                to_room("/delegations", of_nothing),
                400,
                to_peer::DELEGATION_SOURCE_FOREIGN,
            )
        },
        {
            // For a person, and not for an Agent.
            let mut for_a_person = stage.hands_on(&member_id);
            for_a_person["toAgentMemberId"] = json!(stage.human_row_of(&admin_id));
            refused(
                member,
                owner,
                to_room("/delegations", for_a_person),
                400,
                to_peer::DELEGATION_TARGET_NOT_AGENT,
            )
        },
        {
            let mut for_another = stage.hands_on(&member_id);
            for_another["toOwnerPeerId"] = json!(admin_id);
            refused(
                member,
                owner,
                to_room("/delegations", for_another),
                400,
                to_peer::DELEGATION_TARGET_NOT_AGENT,
            )
        },
        refused(
            member,
            owner,
            to_room("/delegations", json!([])),
            400,
            to_peer::DELEGATION_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room("/delegations", json!({ "id": "d", "groupId": "elsewhere" })),
            400,
            to_peer::DELEGATION_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room(
                "/delegations",
                json!({ "groupId": stage.room, "fromPeerId": member_id }),
            ),
            400,
            to_peer::DELEGATION_PAYLOAD,
        ),
        // ---- `POST /:groupId/delegations/:delegationId/decision`: the Agent's owner
        refused(
            member,
            owner,
            to_room(&decision_of, stage.decision(&stage.delegation, &member_id)),
            400,
            to_peer::DELEGATION_OWNER_ONLY,
        ),
        refused(
            owner,
            owner,
            to_room(&decision_of, stage.decision(&stage.delegation, &admin_id)),
            400,
            to_peer::DELEGATION_DECISION_MISMATCH,
        ),
        refused(
            member,
            owner,
            to_room(&decision_of, json!({ "approved": true })),
            400,
            to_peer::DELEGATION_DECISION_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room(&decision_of, json!([])),
            400,
            to_peer::DELEGATION_DECISION_PAYLOAD,
        ),
        refused(
            member,
            owner,
            to_room(
                "/delegations/nobody-handed-on/decision",
                stage.decision("nobody-handed-on", &member_id),
            ),
            404,
            to_peer::DELEGATION_NOT_FOUND,
        ),
        // ---- `GET /:groupId/files/:attachmentId`: a member, with the token ---
        refused(
            outsider,
            owner,
            from_room(&format!("/files/{}", stage.attachment)),
            403,
            to_peer::ACCESS_TOKEN_INVALID,
        ),
        refused(
            member,
            owner,
            from_room("/files/no-such-file"),
            404,
            to_peer::ATTACHMENT_NOT_FOUND,
        ),
        refused(
            member,
            owner,
            get(
                "/api/online-groups/no-such-room/files/notes.txt",
                Some(&token),
            ),
            404,
            to_peer::GROUP_NOT_FOUND,
        ),
        answered(
            member,
            owner,
            from_room(&format!("/files/{}", stage.attachment)),
            Answer::File,
        ),
    ];
    ask_all(&stage, &table).await;

    // Every path under a group, asked of a group that is not there.
    let not_there = "/api/online-groups/no-such-room";
    let mut of_no_group: Vec<Ask> = Vec::new();
    for rest in [
        "/accept-invite",
        "/join-requests/decided",
        "/members/access-role",
        "/settings",
        "/messages",
        "/members",
        "/members/remove",
        "/delete",
        "/delegations",
        "/delegations/none/decision",
    ] {
        of_no_group.push(refused(
            member,
            owner,
            post(format!("{not_there}{rest}"), json!({}), Some(&token)),
            404,
            to_peer::GROUP_NOT_FOUND,
        ));
    }
    for rest in ["/snapshot", "/invite-token", "/files/notes.txt"] {
        of_no_group.push(refused(
            member,
            owner,
            get(format!("{not_there}{rest}"), Some(&token)),
            404,
            to_peer::GROUP_NOT_FOUND,
        ));
    }
    ask_all(&stage, &of_no_group).await;

    // What was refused left nothing behind: the room is as the few answers
    // that were given left it, and nothing else is anywhere.
    assert_eq!(owner.groups().len(), files_before);
    let room = owner.the_group(&stage.room);
    assert_eq!(room.name, "Renamed by an admin");
    assert_eq!(room.icon.as_deref(), Some("room-icon"));
    assert_eq!(room.description, "Said by an admin");
    assert_eq!(room.join_policy, JoinPolicy::Approval);
    assert_eq!(row(&room, &member_id).peer_name, "Member renamed");
    assert_eq!(row(&room, &admin_id).access_role, AccessRole::Admin);
    assert_eq!(row(&room, &member_id).access_role, AccessRole::Member);
    // Nobody was let in by a body that named somebody else.
    assert_eq!(
        humans_of(&room),
        sorted(&[&owner_id, &admin_id, &member_id])
    );
    // Nobody's Agents grew or vanished.
    let agents: Vec<&str> = room
        .members
        .iter()
        .filter(|member| member.kind == MemberKind::Agent)
        .map(|agent| agent.id.as_str())
        .collect();
    assert_eq!(agents.len(), 2);
    assert!(agents.contains(&stage.agent_of_member.as_str()));
    assert!(agents.contains(&stage.agent_of_owner.as_str()));
    // The messages that arrived are the one with the file and nothing else.
    assert_eq!(room.messages.len(), 1);
    // The one task is waiting still, and nobody has answered it.
    assert_eq!(room.delegations.len(), 1);
    assert_eq!(
        room.delegations[0].status,
        DelegationStatus::PendingOwnerApproval
    );
    assert!(owner.group("elsewhere").is_none());
    // The inbox holds what the two honest requests left: the outsider's own,
    // still waiting, and the older one, which the admin approved.
    assert_eq!(owner.inbox().len(), 2);
    assert_eq!(entry_status(owner, &own_ask), InboxStatus::Pending);
    assert_eq!(entry_status(owner, &raw_ask_id), InboxStatus::Approved);
    // The outsider was told nothing by whoever was not asked.
    assert_eq!(entry_status(outsider, &own_ask), InboxStatus::Pending);
    assert!(outsider.group(&stage.room).is_none());
    // The newcomer has the owner's invitation and nothing else.
    let waiting: Vec<InboxItem> = newcomer
        .inbox()
        .into_iter()
        .filter(|item| item.status == InboxStatus::Pending)
        .collect();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].from_peer_id, owner_id);
    assert!(newcomer.group(&stage.room).is_none());

    // Which it now takes up as itself, and is let in: the refusals cost the
    // invitation nothing.
    newcomer
        .call("acceptInvitation", json!([waiting[0].id.clone()]))
        .await;
    assert_eq!(
        humans_of(&owner.the_group(&stage.room)),
        sorted(&[&owner_id, &admin_id, &member_id, &newcomer_id])
    );

    // A task handed on as the member's own Agent, for the owner's Agent, is
    // answered with what was kept: the task as it was sent, but named by the
    // roster here. The member has renamed itself since, and sends its old
    // name; the row says otherwise, and the row is what is believed.
    ask_all(
        &stage,
        &[answered(
            member,
            owner,
            to_room(
                "/delegations",
                json!({
                    "id": "handover-2",
                    "groupId": stage.room,
                    "fromPeerId": member_id,
                    "fromName": "Member",
                    "fromAgentId": "agent-m",
                    "fromAgentName": "Member's Agent",
                    "toAgentMemberId": stage.agent_of_owner,
                    "toAgentName": "Owner's Agent",
                    "toOwnerPeerId": owner_id,
                    "task": "Look into it",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z",
                }),
            ),
            Answer::Body(
                200,
                json!({ "delegation": {
                    "id": "handover-2",
                    "groupId": stage.room,
                    "fromPeerId": member_id,
                    "fromName": "Member renamed",
                    "fromAgentId": "agent-m",
                    "fromAgentName": "Member's Agent",
                    "toAgentMemberId": stage.agent_of_owner,
                    "toAgentName": "Owner's Agent",
                    "toOwnerPeerId": owner_id,
                    "task": "Look into it",
                    "status": "pending_owner_approval",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z",
                } }),
            ),
        )],
    )
    .await;
    assert_eq!(owner.the_group(&stage.room).delegations.len(), 2);
}

/// The statuses of a few answers, for where only those matter.
fn statuses(answers: &[(u16, Value)]) -> Vec<u16> {
    answers.iter().map(|(status, _)| *status).collect()
}

#[tokio::test]
async fn reading_the_whole_group_or_a_file_takes_being_in_the_group_and_not_only_holding_its_token()
{
    let network = Network::new();
    let stage = stage(&network).await;
    let both_refused = vec![
        (403u16, json!({ "error": to_peer::ACCESS_TOKEN_INVALID })),
        (403, json!({ "error": to_peer::ACCESS_TOKEN_INVALID })),
    ];

    /// What `sender` is answered asking for the whole group and then the file.
    async fn read_both(sender: &Node, stage: &Stage, token: &str) -> Vec<(u16, Value)> {
        vec![
            sender
                .request(&stage.owner, get(stage.path("/snapshot"), Some(token)))
                .await,
            sender
                .request(
                    &stage.owner,
                    get(
                        stage.path(&format!("/files/{}", stage.attachment)),
                        Some(token),
                    ),
                )
                .await,
        ]
    }

    // Somebody who was never let in, holding the right token all the same.
    assert_eq!(
        read_both(&stage.outsider, &stage, &stage.token).await,
        both_refused
    );
    assert_eq!(
        read_both(&stage.newcomer, &stage, &stage.token).await,
        both_refused
    );
    // A member is answered both.
    let (status, whole) = stage
        .member
        .request(
            &stage.owner,
            get(stage.path("/snapshot"), Some(&stage.token)),
        )
        .await;
    assert_eq!(status, 200, "{whole}");
    assert_eq!(at(&whole, "group.id"), &json!(stage.room));
    assert_eq!(
        at(&whole, "group.messages.0.content"),
        "The notes",
        "the whole timeline, file and all, is for members"
    );
    let (status, sent) = stage
        .member
        .request(
            &stage.owner,
            get(
                stage.path(&format!("/files/{}", stage.attachment)),
                Some(&stage.token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{sent}");
    assert_eq!(at(&sent, "dataBase64"), encode_base64(b"notes").as_str());
    let both_answered = vec![200u16, 200];
    // An admin is a member.
    assert_eq!(
        statuses(&read_both(&stage.admin, &stage, &stage.token).await),
        both_answered
    );
    // The owner needs no row of its own.
    assert_eq!(
        statuses(&read_both(&stage.owner, &stage, &stage.token).await),
        both_answered
    );

    // Taken out of the group: the group is told apart from a wrong token now,
    // as 410 with the moment, so that the person knows it is they who are
    // gone and not the group. A file is not: it is refused as for a wrong
    // token, as it always was.
    let taken_out = stage.human_row_of(&stage.member.id());
    let (status, body) = stage
        .owner
        .request(
            &stage.owner,
            post(
                stage.path("/members/remove"),
                json!({ "memberId": taken_out }),
                Some(&stage.token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(stage
        .owner
        .the_group(&stage.room)
        .human_of(&stage.member.id())
        .is_none());
    let read = read_both(&stage.member, &stage, &stage.token).await;
    assert_eq!(read[0].0, 410, "{read:?}");
    assert_eq!(read[0].1["error"], json!(to_peer::REMOVED_FROM_GROUP));
    assert!(
        read[0].1["removedAt"]
            .as_str()
            .is_some_and(|at| !at.is_empty()),
        "{read:?}"
    );
    assert_eq!(
        read[1],
        (403, json!({ "error": to_peer::ACCESS_TOKEN_INVALID })),
        "a file is refused as for a wrong token"
    );
    // A token that is not the group's tells nothing of the person either.
    assert_eq!(
        read_both(&stage.member, &stage, "made-up").await,
        both_refused
    );
    // Another member is still answered.
    assert_eq!(
        statuses(&read_both(&stage.admin, &stage, &stage.token).await),
        both_answered
    );
}

#[tokio::test]
async fn a_file_that_is_not_there_is_said_to_be_missing_the_same_way_whether_the_message_lists_none_nobody_has_spoken_or_only_that_file_is_unknown(
) {
    let network = Network::new();
    let stage = stage(&network).await;
    let (owner, member) = (&stage.owner, &stage.member);

    // A room with one message, written as a version before files had any
    // `attachments` to speak of: taken out of the file on disk, where nothing
    // else will put it back.
    let bare = group_on(owner, json!({ "name": "No files here" })).await;
    invite_into(owner, member, &bare, "研发").await;
    let (status, body) = member
        .request(
            owner,
            post(
                Shared::group_path(&bare, "/messages"),
                message_post(
                    &bare,
                    &member.id(),
                    "Member",
                    "Just words",
                    json!({}),
                    json!([]),
                ),
                Some(&owner.the_group(&bare).access_token),
            ),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let file_of_bare = owner.dir.join("groups").join(format!("{bare}.json"));
    let mut written = read_json(&file_of_bare);
    assert_eq!(written["messages"].as_array().map(Vec::len), Some(1));
    written["messages"][0]
        .as_object_mut()
        .expect("a message is an object")
        .remove("attachments");
    write_json(&file_of_bare, &written);
    let as_written = read_json(&file_of_bare);
    assert!(
        as_written["messages"][0].get("attachments").is_none(),
        "the message on disk says nothing of files"
    );
    assert_eq!(
        owner.the_group(&bare).messages.len(),
        1,
        "the message is still a message"
    );

    // A room where nobody has said anything.
    let quiet = group_on(owner, json!({ "name": "Nothing said yet" })).await;
    invite_into(owner, member, &quiet, "研发").await;
    assert!(owner.the_group(&quiet).messages.is_empty());
    // The room of the stage lists one file, under another id than the one
    // asked for.
    assert_eq!(owner.the_group(&stage.room).messages.len(), 1);
    assert_eq!(
        owner.the_group(&stage.room).messages[0].attachments.len(),
        1
    );

    let asked_for = [
        (
            Shared::group_path(&bare, "/files/notes.txt"),
            owner.the_group(&bare).access_token,
        ),
        (
            Shared::group_path(&quiet, "/files/notes.txt"),
            owner.the_group(&quiet).access_token,
        ),
        (
            Shared::group_path(&stage.room, "/files/absent.bin"),
            stage.token.clone(),
        ),
    ];
    let mut said = Vec::new();
    for (path, token) in asked_for {
        said.push(member.request(owner, get(path, Some(&token))).await);
    }
    // Three ways of there being no such file, and one answer for all.
    let missing = json!({ "error": to_peer::ATTACHMENT_NOT_FOUND });
    assert_eq!(
        said,
        vec![
            (404, missing.clone()),
            (404, missing.clone()),
            (404, missing)
        ]
    );

    // A file this instance lists but never kept: said so, and not as though
    // there were no such file. The cached copy is taken away to have one.
    // The file is kept under its id made safe for a name, as the store of
    // the TypeScript version kept it.
    let cached = owner
        .dir
        .join("files")
        .join(&stage.room)
        .join(crate::text::sanitize_id(&stage.attachment));
    assert!(cached.is_file());
    std::fs::remove_file(&cached).expect("the cached copy can be taken away");
    let (status, body) = member
        .request(
            owner,
            get(
                Shared::group_path(&stage.room, "/files/notes.txt"),
                Some(&stage.token),
            ),
        )
        .await;
    assert_eq!(
        (status, body),
        (400, json!({ "error": to_peer::ATTACHMENT_NOT_CACHED }))
    );
}

#[tokio::test]
async fn nothing_is_answered_to_a_request_that_names_no_sender_on_any_path_and_no_handler_takes_an_empty_one(
) {
    let network = Network::new();
    let stage = stage(&network).await;
    let (owner, outsider) = (&stage.owner, &stage.outsider);
    let (owner_id, member_id, outsider_id) = (owner.id(), stage.member.id(), outsider.id());
    let token = stage.token.as_str();
    // An outgoing request of the outsider's, so that the path that answers a
    // request has one to answer.
    outsider.see(&[owner]);
    let asked = outsider
        .call("requestJoin", json!([owner_id, stage.room]))
        .await;
    let own_ask = text(&asked, "id").to_string();
    let group_before = owner.group_file(&stage.room);
    let inbox_before = owner.record("inbox.json");
    let unverified = (401u16, json!({ "error": msg::PEER_UNVERIFIED }));

    // Every path, asked with a request that names no sender. The request is
    // good in every other way, so that only the missing sender can be what
    // refuses it.
    let valid: Vec<PeerRequest> = vec![
        get("/api/online-groups/profile", None),
        post(
            "/api/online-groups/invitations",
            stage.invitation(&owner_id),
            None,
        ),
        post(
            "/api/online-groups/join-requests",
            stage.ask_to_join(&outsider_id),
            None,
        ),
        post(
            "/api/online-groups/join-responses",
            json!({ "requestId": own_ask, "status": "approved" }),
            None,
        ),
        post(
            stage.path("/join-requests/decided"),
            json!({ "requestId": own_ask, "status": "approved" }),
            Some(token),
        ),
        post(
            stage.path("/accept-invite"),
            stage.takes_up(&outsider_id, json!(stage.invite_token)),
            None,
        ),
        get(stage.path("/snapshot"), Some(token)),
        get(stage.path("/invite-token"), Some(token)),
        post(
            stage.path("/members/access-role"),
            json!({ "memberPeerId": member_id, "accessRole": "admin" }),
            Some(token),
        ),
        post(
            stage.path("/settings"),
            json!({ "name": "Said by nobody" }),
            Some(token),
        ),
        post(
            stage.path("/messages"),
            stage.says(&member_id, "As nobody", json!({})),
            Some(token),
        ),
        post(
            stage.path("/members"),
            stage.row_of(&member_id),
            Some(token),
        ),
        post(
            stage.path("/members/remove"),
            json!({ "memberId": stage.human_row_of(&member_id) }),
            Some(token),
        ),
        post(
            stage.path("/delete"),
            json!({ "actorPeerId": owner_id }),
            Some(token),
        ),
        post(
            stage.path("/delegations"),
            stage.hands_on(&member_id),
            Some(token),
        ),
        post(
            stage.path(&format!("/delegations/{}/decision", stage.delegation)),
            stage.decision(&stage.delegation, &owner_id),
            Some(token),
        ),
        get(
            stage.path(&format!("/files/{}", stage.attachment)),
            Some(token),
        ),
    ];
    assert_eq!(valid.len(), 17, "every path of the router");
    for nobody in ["", "   "] {
        for request in &valid {
            let answer = outsider
                .request_as_written(
                    owner,
                    PeerRequest {
                        peer_id: nobody.to_string(),
                        ..request.clone()
                    },
                )
                .await;
            assert_eq!(
                (answer.status, answer.body.clone()),
                unverified,
                "named as {nobody:?}: {} {}",
                request.method,
                request.path
            );
        }
    }
    assert_eq!(owner.group_file(&stage.room), group_before);
    assert_eq!(owner.record("inbox.json"), inbox_before);

    // The handlers themselves take the sender as it was proved, and take an
    // empty one as nobody: each refuses in its own words, and none answers or
    // fails on this side.
    let shared = Arc::clone(&owner.service.shared);
    let (member_id, outsider_id) = (member_id.as_str(), outsider_id.as_str());
    for nobody in ["", "   "] {
        let refused_as_nobody = |outcome: GroupResult<Value>| match outcome {
            Ok(body) => panic!("answered as though nobody were somebody: {body}"),
            Err(error) => assert!(
                to_peer::is_refusal(&error.message),
                "not one of the refusals, so a failure on this side: {} {}",
                error.code,
                error.message
            ),
        };
        refused_as_nobody(
            shared
                .incoming_invitation(&stage.invitation(&owner_id), nobody, None)
                .await,
        );
        refused_as_nobody(
            shared
                .incoming_join_request(&stage.ask_to_join(outsider_id), nobody, None)
                .await,
        );
        refused_as_nobody(shared.incoming_join_request_decided(
            &stage.room,
            token,
            &json!({ "requestId": own_ask }),
            nobody,
        ));
        refused_as_nobody(outsider.service.shared.join_response(
            &json!({ "requestId": own_ask, "status": "approved" }),
            nobody,
        ));
        refused_as_nobody(
            shared
                .accept_invite(
                    &stage.room,
                    &stage.takes_up("somebody", json!(stage.invite_token)),
                    nobody,
                )
                .await,
        );
        refused_as_nobody(shared.group_snapshot(&stage.room, token, nobody));
        refused_as_nobody(shared.invite_token_request(&stage.room, token, nobody));
        refused_as_nobody(shared.incoming_access_role(
            &stage.room,
            token,
            &json!({ "memberPeerId": member_id, "accessRole": "admin" }),
            nobody,
        ));
        refused_as_nobody(shared.incoming_group_settings(
            &stage.room,
            token,
            &json!({ "name": "Said by nobody" }),
            nobody,
        ));
        refused_as_nobody(shared.incoming_message(
            &stage.room,
            token,
            &stage.says(member_id, "As nobody", json!({})),
            nobody,
        ));
        refused_as_nobody(shared.incoming_member(
            &stage.room,
            token,
            &stage.row_of(member_id),
            nobody,
        ));
        refused_as_nobody(
            shared
                .member_removal(
                    &stage.room,
                    token,
                    &json!({ "memberId": stage.human_row_of(member_id) }),
                    nobody,
                )
                .await,
        );
        refused_as_nobody(shared.remote_group_delete(
            &stage.room,
            token,
            &json!({ "actorPeerId": owner_id }),
            nobody,
        ));
        refused_as_nobody(shared.incoming_delegation(
            &stage.room,
            token,
            &stage.hands_on(member_id),
            nobody,
        ));
        refused_as_nobody(shared.incoming_delegation_decision(
            &stage.room,
            token,
            &stage.decision(&stage.delegation, &owner_id),
            nobody,
        ));
        refused_as_nobody(shared.attachment_download(
            &stage.room,
            token,
            &stage.attachment,
            nobody,
        ));
    }
    // The outsider's request is waiting still: nobody's "approved" was taken.
    assert_eq!(entry_status(outsider, &own_ask), InboxStatus::Pending);
    assert!(outsider.group(&stage.room).is_none());
    // And nothing of any of it was kept.
    assert_eq!(owner.group_file(&stage.room), group_before);
    assert_eq!(owner.record("inbox.json"), inbox_before);
}

/// One line as the crate logged it: every field by name and as text.
pub(super) type Line = Vec<(&'static str, String)>;

/// Keeps every line the crate logs. Set once for the whole test binary, so
/// that the other tests only ever add lines nobody reads.
#[derive(Default)]
struct Logged(Mutex<Vec<Line>>);

impl tracing::Subscriber for Logged {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.is_event()
    }

    // Nothing in this crate opens a span, so there is none to keep.
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        struct Fields(Line);

        impl tracing::field::Visit for Fields {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0.push((field.name(), format!("{value:?}")));
            }
        }

        let mut fields = Fields(Vec::new());
        event.record(&mut fields);
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(fields.0);
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

/// The lines logged so far, by every test in this binary.
pub(super) fn logged() -> Vec<Line> {
    static LINES: std::sync::OnceLock<Arc<Logged>> = std::sync::OnceLock::new();
    let logged = LINES.get_or_init(|| {
        let logged = Arc::new(Logged::default());
        // Fails only if something set a subscriber first, in which case the
        // lines are not here and the one test that looks at them fails.
        let _ = tracing::subscriber::set_global_default(Arc::clone(&logged));
        logged
    });
    logged
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

/// Whether a logged line has a field `name` whose text holds `wanted`.
pub(super) fn says(line: &Line, name: &str, wanted: &str) -> bool {
    line.iter()
        .any(|(field, text)| *field == name && text.contains(wanted))
}

/// The names under `dir` that are temporary files, which nothing may leave.
fn left_beside(dir: &std::path::Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .expect("the directory can be read")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.ends_with(".tmp"))
        .collect()
}

/// A directory made unwritable for as long as it is held.
struct Locked {
    path: PathBuf,
    mode: u32,
}

impl Locked {
    /// Makes `path` unwritable. `None` for a run as root, who writes where
    /// they like whatever the permissions say: nothing can be proven then.
    fn make(path: PathBuf) -> Option<Self> {
        use std::os::unix::fs::PermissionsExt;

        let mode = std::fs::metadata(&path).ok()?.permissions().mode() & 0o777;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode & !0o222)).ok()?;
        let probe = path.join(".writable-still");
        if std::fs::File::create(&probe).is_ok() {
            let _ = std::fs::remove_file(&probe);
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode));
            return None;
        }
        Some(Self { path, mode })
    }
}

impl Drop for Locked {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;

        let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(self.mode));
    }
}

#[tokio::test]
async fn a_failure_on_this_side_is_told_as_nothing_more_than_that_the_reason_is_written_down_and_the_instance_goes_on_answering(
) {
    let network = Network::new();
    let stage = stage(&network).await;
    let (owner, member, admin) = (&stage.owner, &stage.member, &stage.admin);
    let told = json!({ "error": msg::PEER_INTERNAL });
    let is_the_reason = |written: &[Line]| {
        written
            .iter()
            .any(|line| says(line, "code", "io") && says(line, "message", "os error"))
    };

    // The inbox of the member cannot be written: its directory is not one to
    // write in. It still reads, so nothing of the inbox is set aside for a
    // file that did read.
    let inbox_path = member.dir.join("inbox.json");
    let inbox_as_it_was = std::fs::read(&inbox_path).expect("the inbox file can be read");
    let Some(locked_inbox) = Locked::make(member.dir.clone()) else {
        // Said rather than failed: on such a run this half proves nothing.
        eprintln!("this test is run as root: the locked inbox is skipped");
        return;
    };
    let before = logged().len();
    let (status, body) = owner
        .request(
            member,
            post(
                "/api/online-groups/invitations",
                stage.invitation(&owner.id()),
                None,
            ),
        )
        .await;
    assert_eq!((status, body.clone()), (500, told.clone()));
    // The reason is written down here, under the code it went by, and is in
    // no part of the answer.
    let written = logged();
    assert!(
        is_the_reason(&written[before..]),
        "the reason is in the log: {:?}",
        &written[before..]
    );
    assert!(!body.to_string().contains("os error"));
    assert!(
        left_beside(&member.dir).is_empty(),
        "nothing is left beside the inbox"
    );
    assert_eq!(
        std::fs::read(&inbox_path).expect("the inbox file still reads"),
        inbox_as_it_was,
        "the inbox is as it was"
    );
    // It is only the writing: with the directory writable again, an
    // invitation is taken.
    drop(locked_inbox);
    let (status, body) = owner
        .request(
            member,
            post(
                "/api/online-groups/invitations",
                stage.invitation(&owner.id()),
                None,
            ),
        )
        .await;
    assert_eq!((status, body), (200, json!({ "accepted": true })));

    // The owner's groups cannot be written: an admin's edit has nowhere to go.
    let Some(locked) = Locked::make(owner.dir.join("groups")) else {
        // Said rather than failed: on such a run this half proves nothing.
        eprintln!("this test is run as root: the locked directory is skipped");
        return;
    };
    let before = logged().len();
    let edit = post(
        stage.path("/settings"),
        json!({ "name": "Said by an admin" }),
        Some(&stage.token),
    );
    let (status, body) = admin.request(owner, edit.clone()).await;
    assert_eq!((status, body.clone()), (500, told));
    let written = logged();
    assert!(
        is_the_reason(&written[before..]),
        "the reason is in the log: {:?}",
        &written[before..]
    );
    assert!(!body.to_string().contains("os error"));
    assert!(!body.to_string().contains("Permission"));
    assert_eq!(
        owner.the_group(&stage.room).name,
        "The room",
        "nothing of the edit was kept"
    );
    drop(locked);
    assert!(left_beside(&owner.dir.join("groups")).is_empty());
    // Writable again: the same edit goes through.
    let (status, body) = admin.request(owner, edit).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(owner.the_group(&stage.room).name, "Said by an admin");
}

/// The same request, with another method.
fn as_method(method: &str, request: PeerRequest) -> PeerRequest {
    PeerRequest {
        method: method.to_string(),
        ..request
    }
}

#[tokio::test]
async fn a_path_is_matched_as_the_typescript_router_matched_it_and_what_matches_nothing_is_said_so()
{
    let network = Network::new();
    let stage = stage(&network).await;
    let (owner, member) = (&stage.owner, &stage.member);
    let (room, token) = (stage.room.as_str(), stage.token.as_str());
    let member_id = member.id();
    let mut cases: Vec<(PeerRequest, (u16, Value))> = Vec::new();

    // Another case, a trailing slash, a query string: still the one route.
    let profile = member
        .request(owner, get("/api/online-groups/profile", None))
        .await;
    assert_eq!(profile.0, 200, "{}", profile.1);
    for path in [
        "/API/Online-Groups/Profile/",
        "/api/online-groups/PROFILE?x=1",
        "/Api/Online-Groups/profile/",
    ] {
        cases.push((get(path, None), profile.clone()));
    }
    let snapshot = member
        .request(owner, get(stage.path("/snapshot"), Some(token)))
        .await;
    assert_eq!(snapshot.0, 200, "{}", snapshot.1);
    // Another case and a trailing slash, and a query string that is no part
    // of the path. The moment of reading is the one thing that differs.
    for path in [
        format!("/API/Online-Groups/{room}/SNAPSHOT/"),
        stage.path("/snapshot?since=1"),
    ] {
        let (status, again) = member.request(owner, get(path, Some(token))).await;
        assert_eq!(status, 200, "{again}");
        assert_eq!(at(&again, "group"), at(&snapshot.1, "group"));
        has_keys(&again, &["group", "serverTime"]);
    }
    cases.push((
        post(
            format!("/api/online-groups/{room}/Messages/"),
            stage.says(&member_id, "In other words", json!({})),
            Some(token),
        ),
        (200, json!({ "accepted": true })),
    ));
    cases.push((
        post(
            format!(
                "/API/Online-Groups/{room}/Delegations/{}/DECISION/",
                stage.delegation
            ),
            stage.decision(&stage.delegation, &member_id),
            Some(token),
        ),
        (400, json!({ "error": to_peer::DELEGATION_OWNER_ONLY })),
    ));
    cases.push((
        post(
            format!("/api/online-groups/{room}/SETTINGS/"),
            json!({}),
            Some(token),
        ),
        (400, json!({ "error": to_peer::SETTINGS_DECIDER_ONLY })),
    ));

    // A param is one non-empty stretch of path, and is unescaped only there.
    cases.push((
        get(
            format!("/api/online-groups/{room}%2Fmore/snapshot"),
            Some(token),
        ),
        (404, json!({ "error": to_peer::GROUP_NOT_FOUND })),
    ));
    cases.push((
        get(
            "/api/online-groups/%E4%B8%AD%E6%96%87/snapshot",
            Some(token),
        ),
        (404, json!({ "error": to_peer::GROUP_NOT_FOUND })),
    ));
    // What a param catches has to unescape, or that is all that is answered.
    for escaped in ["%zz", "a%2", "%E4%B8"] {
        cases.push((
            get(
                format!("/api/online-groups/{escaped}/snapshot"),
                Some(token),
            ),
            (
                400,
                json!({ "error": format!("Failed to decode param '{escaped}'") }),
            ),
        ));
    }
    cases.push((
        get(stage.path("/files/%E4%B8"), Some(token)),
        (400, json!({ "error": "Failed to decode param '%E4%B8'" })),
    ));

    // Nothing matches: one of the paths is not half of another.
    let unknown = |method: &str, path: String| {
        let said = format!("Cannot {method} {path}");
        (
            as_method(method, get(path, Some(token))),
            (404, json!({ "error": said })),
        )
    };
    for (method, path) in [
        ("GET", "/api/online-groups//snapshot".to_string()),
        ("GET", format!("/api/online-groups/{room}")),
        ("GET", format!("/api/online-groups/{room}/")),
        ("GET", "/api/online-groups".to_string()),
        ("GET", "/api/online-groups/".to_string()),
        ("GET", "/api/online-groups/profile/extra".to_string()),
        ("GET", stage.path("/messages")),
        ("GET", stage.path("/files")),
        ("GET", "/api/online-groups/%zz".to_string()),
        ("DELETE", stage.path("/delete")),
        ("PUT", stage.path("/settings")),
        ("GET", "/api/elsewhere/profile".to_string()),
        ("GET", "/api/online-groupsX/profile".to_string()),
        // The root written with a character of more than one byte in it, so
        // placed that where the root would end is the middle of one. Whoever
        // sends a path spells it; nothing of this crate's is cut out of it.
        ("GET", "/api/online-gr在在在/profile".to_string()),
        (
            "POST",
            "/api/onli在线在线在线在线在线在线在线/profile".to_string(),
        ),
        ("POST", "/api/online-groups/profile".to_string()),
        ("POST", "/api/online-groups".to_string()),
        ("POST", "/api/online-groups/".to_string()),
    ] {
        cases.push(unknown(method, path));
    }
    let asked = cases.len();
    for (request, wanted) in cases {
        let (status, body) = member.request(owner, request.clone()).await;
        assert_eq!(
            (status, body),
            wanted,
            "{} {}",
            request.method,
            request.path
        );
    }
    assert_eq!(asked, 30, "the paths listed above");
    // The room is as the one message that was accepted left it, and no more.
    assert_eq!(
        owner.the_group(room).messages.len(),
        2,
        "the message of the stage and the one sent in another case"
    );
}

#[tokio::test]
async fn an_admin_edits_what_the_group_says_of_itself_but_not_who_may_join() {
    let network = Network::new();
    let stage = stage(&network).await;
    let (owner, admin, member) = (&stage.owner, &stage.admin, &stage.member);

    // Who may join is not the admin's to change: said so, and nothing changes.
    admin
        .refused(
            "update",
            json!([stage.room, { "name": "Said by an admin", "joinPolicy": "open" }]),
            msg::JOIN_POLICY_OWNER_ONLY,
        )
        .await;
    assert_eq!(admin.the_group(&stage.room).name, "The room");
    assert_eq!(
        admin.the_group(&stage.room).join_policy,
        JoinPolicy::Approval
    );

    // What the group says of itself is.
    let edited = admin
        .call(
            "update",
            json!([stage.room, { "name": "Said by an admin", "description": "In the admin's words" }]),
        )
        .await;
    assert_eq!(text(&edited, "name"), "Said by an admin");
    assert_eq!(text(&edited, "description"), "In the admin's words");
    assert_eq!(text(&edited, "joinPolicy"), "approval");
    assert_eq!(text(&edited, "accessRole"), "admin");
    // The rest of the group hears of it, the owner too, and the owner's copy
    // says the same and keeps the rule the owner chose.
    owner
        .wait_for("the owner to hear of the admin's edit", || {
            owner.the_group(&stage.room).name == "Said by an admin"
        })
        .await;
    assert_eq!(
        owner.the_group(&stage.room).description,
        "In the admin's words"
    );
    assert_eq!(
        owner.the_group(&stage.room).join_policy,
        JoinPolicy::Approval
    );
    member
        .wait_for("a member to hear of the admin's edit", || {
            member.the_group(&stage.room).name == "Said by an admin"
        })
        .await;

    // A plain member may not say anything of the group.
    member
        .refused(
            "update",
            json!([stage.room, { "name": "Said by a member" }]),
            msg::ADMINS_ONLY,
        )
        .await;
    assert_eq!(owner.the_group(&stage.room).name, "Said by an admin");

    // The owner's word on who may join is taken by everybody, admin included.
    let by_owner = owner
        .call(
            "update",
            json!([stage.room, { "joinPolicy": "open", "icon": "owner-icon" }]),
        )
        .await;
    assert_eq!(text(&by_owner, "joinPolicy"), "open");
    for node in [&stage.admin, &stage.member] {
        node.wait_for("the owner's rule", || {
            node.the_group(&stage.room).join_policy == JoinPolicy::Open
                && node.the_group(&stage.room).icon.as_deref() == Some("owner-icon")
        })
        .await;
    }
    // An admin's edit after that carries the rule it heard, and changes
    // nothing by it.
    admin
        .call(
            "update",
            json!([stage.room, { "name": "Said by an admin again", "joinPolicy": "open" }]),
        )
        .await;
    owner
        .wait_for("the admin's second edit", || {
            owner.the_group(&stage.room).name == "Said by an admin again"
        })
        .await;
    assert_eq!(owner.the_group(&stage.room).join_policy, JoinPolicy::Open);
}
