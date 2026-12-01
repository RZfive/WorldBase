//! The scenarios of the TypeScript suite, run against the Rust service.
//!
//! Each test is named after the one scenario it ports, or after the few that
//! share a setup, so that what is covered can be read off the list of tests.
//! The calls go in as the host makes them and the answers are compared as the
//! window reads them; files are read off the disk where what was written is
//! the point.
//!
//! What was asked of the port after the suite, in the two addenda to its task,
//! is covered the same way, each in the module named for where it came from.
//!
//! Nothing here is a check of what the channel does itself (certificates,
//! addresses, TLS): the suite's tests of that belong to the crate that owns
//! the channel. What is asked of the service is that it takes who sent a
//! request from the channel and from nowhere else, and that it keeps no
//! address the channel would refuse to send to. Most of the scenarios below
//! ask that with a channel that is a function call. `real` asks it over the
//! real encrypted channel: twenty scenarios, every instance in one process
//! and listening on the loopback interface, made known to each other by hand
//! and never by multicast.

mod addendum;
mod admins;
mod answered;
mod compat;
mod delegations;
mod discovery;
mod files;
mod fixes;
mod identity;
mod joins;
mod marks;
mod mentions;
mod messaging;
mod real;
mod routes;

use std::sync::Arc;

use serde_json::{json, Value};
use worldbase_lan::channel::PeerRequest;

use crate::testing::node::Node;
use crate::testing::node::{read_json, write_json};
use crate::testing::Network;
use crate::types::{
    Delegation, GroupRecord, InboxItem, InboxStatus, InboxType, Member, MemberKind, Message,
};

/// What is at `path` in a JSON value: keys joined by `.`, a number for the
/// item of an array. Nothing, as `null`, where there is nothing.
pub(crate) fn at<'a>(value: &'a Value, path: &str) -> &'a Value {
    let mut found = value;
    for part in path.split('.').filter(|part| !part.is_empty()) {
        found = match (found, part.parse::<usize>()) {
            (Value::Object(fields), _) => fields.get(part).unwrap_or(&Value::Null),
            (Value::Array(items), Ok(index)) => items.get(index).unwrap_or(&Value::Null),
            _ => &Value::Null,
        };
    }
    found
}

/// A string at `path`. Fails the test where there is none.
#[track_caller]
pub(crate) fn text<'a>(value: &'a Value, path: &str) -> &'a str {
    at(value, path)
        .as_str()
        .unwrap_or_else(|| panic!("no string at {path}: {value}"))
}

/// A list at `path`, empty where there is none.
pub(crate) fn list<'a>(value: &'a Value, path: &str) -> &'a [Value] {
    at(value, path).as_array().map_or(&[][..], Vec::as_slice)
}

/// A true-or-false at `path`. Fails the test where there is none.
#[track_caller]
pub(crate) fn flag(value: &Value, path: &str) -> bool {
    at(value, path)
        .as_bool()
        .unwrap_or_else(|| panic!("no true-or-false at {path}: {value}"))
}

/// A whole number at `path`. Fails the test where there is none.
#[track_caller]
pub(crate) fn number(value: &Value, path: &str) -> i64 {
    at(value, path)
        .as_i64()
        .unwrap_or_else(|| panic!("no number at {path}: {value}"))
}

/// The keys of a JSON object, sorted.
pub(crate) fn keys_of(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value
        .as_object()
        .map(|fields| fields.keys().map(String::as_str).collect())
        .unwrap_or_default();
    keys.sort_unstable();
    keys
}

/// Fails the test unless `value` is an object with exactly these keys.
#[track_caller]
pub(crate) fn has_keys(value: &Value, expected: &[&str]) {
    has_keys_with(value, expected, &[]);
}

/// The same, with keys that may or may not be there: everything that is there
/// is either required or optional, and every required one is there. What a
/// TypeScript type says of an object with optional fields.
#[track_caller]
pub(crate) fn has_keys_with(value: &Value, required: &[&str], optional: &[&str]) {
    let mut wanted = required.to_vec();
    wanted.sort_unstable();
    let found = keys_of(value);
    let missing: Vec<&str> = wanted
        .iter()
        .filter(|key| !found.contains(key))
        .copied()
        .collect();
    let unlooked_for: Vec<&str> = found
        .iter()
        .filter(|key| !required.contains(key) && !optional.contains(key))
        .copied()
        .collect();
    assert!(
        missing.is_empty() && unlooked_for.is_empty(),
        "the keys of {value}\nare missing {missing:?}\nand have what nobody asked for: {unlooked_for:?}"
    );
}

/// A `GET` request with the path as the TypeScript suite spelled it.
pub(crate) fn get(path: impl Into<String>, token: Option<&str>) -> PeerRequest {
    PeerRequest {
        access_token: token.map(str::to_string),
        ..PeerRequest::get("", "", path.into())
    }
}

/// A `POST` request.
pub(crate) fn post(path: impl Into<String>, body: Value, token: Option<&str>) -> PeerRequest {
    PeerRequest {
        access_token: token.map(str::to_string),
        ..PeerRequest::post("", "", path.into(), body)
    }
}

/// The people in the group.
pub(crate) fn humans(group: &GroupRecord) -> Vec<&Member> {
    group
        .members
        .iter()
        .filter(|member| member.kind == MemberKind::Human)
        .collect()
}

/// Somebody's row, person or Agent. Fails the test where there is none.
#[track_caller]
pub(crate) fn row<'a>(group: &'a GroupRecord, peer_id: &str) -> &'a Member {
    group
        .member_of(peer_id)
        .unwrap_or_else(|| panic!("{} is not in {}", peer_id, group.name))
}

/// The Agent with that id, in the group. Fails the test where there is none.
#[track_caller]
pub(crate) fn agent_row<'a>(group: &'a GroupRecord, agent_id: &str) -> &'a Member {
    group
        .members
        .iter()
        .find(|member| member.agent_id.as_deref() == Some(agent_id))
        .unwrap_or_else(|| panic!("no Agent {agent_id} in {}", group.name))
}

/// A message by what it says. Fails the test where there is none.
#[track_caller]
pub(crate) fn message<'a>(group: &'a GroupRecord, content: &str) -> &'a Message {
    group
        .messages
        .iter()
        .find(|message| message.content == content)
        .unwrap_or_else(|| panic!("nobody said {content:?} in {}", group.name))
}

/// A delegation by id. Fails the test where there is none.
#[track_caller]
pub(crate) fn delegation<'a>(group: &'a GroupRecord, id: &str) -> &'a Delegation {
    group
        .delegations
        .iter()
        .find(|delegation| delegation.id == id)
        .unwrap_or_else(|| panic!("no delegation {id} in {}", group.name))
}

/// An inbox entry by id. Fails the test where there is none.
#[track_caller]
pub(crate) fn entry<'a>(inbox: &'a [InboxItem], id: &str) -> &'a InboxItem {
    inbox
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("no inbox entry {id}"))
}

/// A file of an instance's directory, as it was written.
#[track_caller]
pub(crate) fn read_file_of(node: &Node, relative: &str) -> Value {
    read_json(&node.dir.join(relative))
}

/// The same, off an instance's disk, to keep.
#[track_caller]
pub(crate) fn held(node: &Node, id: &str) -> InboxItem {
    entry(&node.inbox(), id).clone()
}

/// The row of an Agent in a group as the instance has it on disk, to keep.
/// Fails the test where there is none.
#[track_caller]
pub(crate) fn agent_member(node: &Node, group_id: &str, agent_id: &str) -> Member {
    agent_row(&node.the_group(group_id), agent_id).clone()
}

/// The row of the Agent `agent_id` that belongs to `peer_id`, as `node` has
/// it on disk, to keep. Two members can each have an Agent by the same id, so
/// the owner is named too. Fails the test where there is none.
#[track_caller]
pub(crate) fn agent_of(node: &Node, group_id: &str, peer_id: &str, agent_id: &str) -> Member {
    node.the_group(group_id)
        .members
        .into_iter()
        .find(|member| {
            member.kind == MemberKind::Agent
                && member.peer_id == peer_id
                && member.agent_id.as_deref() == Some(agent_id)
        })
        .unwrap_or_else(|| panic!("{} has no Agent {agent_id} of {peer_id}", node.name))
}

/// The entry of a group's timeline by what it says, off an instance's disk, to
/// keep. Fails the test where there is none.
#[track_caller]
pub(crate) fn said_on(node: &Node, group_id: &str, content: &str) -> Message {
    message(&node.the_group(group_id), content).clone()
}

/// A delegation by id as the instance has it on disk, to keep. Fails the test
/// where there is none.
#[track_caller]
pub(crate) fn delegated(node: &Node, group_id: &str, id: &str) -> Delegation {
    delegation(&node.the_group(group_id), id).clone()
}

/// Somebody's row in a group as the instance has it on disk, to keep. Fails
/// the test where there is none.
#[track_caller]
pub(crate) fn member_row(node: &Node, group_id: &str, peer_id: &str) -> Member {
    row(&node.the_group(group_id), peer_id).clone()
}

/// What this instance is called, as it would announce itself.
pub(crate) async fn display_name(node: &Node) -> String {
    text(&node.state().await, "identity.displayName").to_string()
}

/// Makes a group on `owner` and returns its id.
pub(crate) async fn group_on(owner: &Node, input: Value) -> String {
    text(&owner.call("create", json!([input])).await, "id").to_string()
}

/// A message by what it says, in a group as the window reads it. Fails the
/// test where there is none.
#[track_caller]
pub(crate) fn said(group: &Value, content: &str) -> Value {
    list(group, "messages")
        .iter()
        .find(|message| message["content"] == content)
        .cloned()
        .unwrap_or_else(|| panic!("nobody said {content:?} in {}", group["name"]))
}

/// A group as the window reads it: with this instance's own role read off
/// its row. What `groupOf` returned in the TypeScript suite.
pub(crate) async fn view_of(node: &Node, group_id: &str) -> Value {
    at(&node.call("getGroup", json!([group_id])).await, "group").clone()
}

/// Names an instance and switches its announcing off, as the suite's
/// instances were: they are found by being handed to `see`, never by a
/// discovery.
pub(crate) async fn named(node: &Node, name: &str) {
    node.call(
        "saveIdentity",
        json!([{ "displayName": name, "discoveryEnabled": false }]),
    )
    .await;
}

/// Puts `guest` into one of the owner's groups the way an invitation does,
/// and returns the group as the guest now has it.
pub(crate) async fn invite_into(
    owner: &Node,
    guest: &Node,
    group_id: &str,
    role: &str,
) -> GroupRecord {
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
                    "role": role,
                    "inviteToken": group.invite_token,
                    "baseUrl": owner.url(),
                    "createdAt": crate::text::now_iso(),
                }),
                None,
            ),
        )
        .await;
    assert_eq!(delivered.0, 200, "{}", delivered.1);
    let invitation = guest
        .inbox()
        .into_iter()
        .find(|item| item.r#type == InboxType::Invitation && item.status == InboxStatus::Pending)
        .unwrap_or_else(|| panic!("{} did not receive the invitation", guest.name));
    guest
        .call("acceptInvitation", json!([invitation.id, role]))
        .await;
    guest.the_group(group_id)
}

/// The body of a `POST /:groupId/messages`, as the TypeScript suite spelled
/// it: the message, with anything `extra` adds to it or replaces, and the
/// files that go with it.
pub(crate) fn message_post(
    group_id: &str,
    sender: &str,
    sender_name: &str,
    content: &str,
    extra: Value,
    files: Value,
) -> Value {
    let mut message = json!({
        "id": crate::text::random_uuid(),
        "groupId": group_id,
        "senderPeerId": sender,
        "senderName": sender_name,
        "kind": "human",
        "content": content,
        "attachments": [],
        "createdAt": crate::text::now_iso(),
    });
    if let Some(fields) = extra.as_object() {
        for (key, value) in fields {
            message[key] = value.clone();
        }
    }
    json!({ "message": message, "files": files })
}

/// Writes an instance's files as the version before this one left them, then
/// opens it over them.
pub(crate) fn node_over(network: &Arc<Network>, name: &str, files: &[(&str, Value)]) -> Node {
    network.node_with_files(
        name,
        Arc::new(crate::testing::host::RecordingHost::default()),
        |dir| {
            for (file, value) in files {
                write_json(&dir.join(file), value);
            }
        },
    )
}
