//! The files the version before this one left behind.
//!
//! The TypeScript implementation wrote `identity.json`, `groups/<id>.json`,
//! `inbox.json` and `files/<groupId>/<attachmentId>` under the data directory,
//! and kept its certificate and the certificates it had seen beside them. The
//! files here are written by hand in that shape and that field order, holding
//! what an installation that has been in use a while would have gathered: the
//! old word for the way of joining, messages from before files and identity
//! fields existed, rows and entries that name nothing, an entry of another
//! group, a file that is not JSON.
//!
//! Each file is opened over, read as the window reads it, changed once, and
//! what is written back is compared with what was there, field for field.
//! Only the moments of writing may differ, and anything else that does is
//! named in the test that allows it.
//!
//! The order of the keys is not compared: no reader goes by it, and which
//! order this build writes depends on nothing it says itself. What is said of
//! the text is that it is written as before, indented by two spaces, with no
//! newline at the end and nothing written as `null`.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};

use super::{at, keys_of, list, node_over, text};
use crate::messages::{self as msg, DELEGATION_INTERRUPTED};
use crate::testing::host::RecordingHost;
use crate::testing::node::{write_json, Node};
use crate::testing::Network;
use crate::text::encode_base64;
use crate::types::JoinPolicy;

/// The instance the files belong to, as the version before this one named it.
const SELF: &str = "worldbase-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
/// A group this instance owns.
const OWNED: &str = "online-group-7c1f3a2e9b8d4e60a1b2c3d4e5f60718";
/// A group this instance is only a member of.
const JOINED: &str = "online-group-9a8b7c6d5e4f3a21b0c9d8e7f6a5b4c3";
/// The file of a message of the owned group, and what is in it.
const FILE: &str = "legacy-file-1";
const FILE_TEXT: &[u8] = "第一项：旧文件\n第二项：还在\n".as_bytes();
/// What the version before this one kept in the same directory and said
/// nothing else about: this build neither reads nor writes it.
const NOT_OURS: [(&str, &str); 2] = [
    (
        "tls-identity.json",
        "{\n  \"instanceId\": \"stand-in\",\n  \"certificate\": \"not a certificate, only a stand-in\",\n  \"privateKey\": \"not a key, only a stand-in\"\n}",
    ),
    (
        "peer-certificates.json",
        "{\n  \"peer-admin-01\": {\n    \"fingerprint\": \"stand-in\"\n  }\n}",
    ),
];
/// A group file that stopped being JSON half way.
const DAMAGED: (&str, &str) = ("groups/broken.json", "{ this stopped being JSON half way");

/// The identity of somebody who filled their card in, a while ago.
fn identity_file() -> Value {
    json!({
        "instanceId": SELF,
        "displayName": "旧世界的名字",
        "role": "设计师",
        "avatar": "旧世界",
        "background": "sunset",
        "tags": ["远端", "旧版"],
        "discoveryEnabled": true,
        "advertiseGroups": false,
        "createdAt": "2025-11-01T08:00:00.000Z",
        "updatedAt": "2025-11-02T09:30:00.000Z"
    })
}

/// A group this instance owns, with an admin, a plain member, an Agent of each
/// kind, messages of every kind, two tasks, and the credentials.
fn owned_group_file() -> Value {
    json!({
        "id": OWNED,
        "name": "旧版的群",
        "icon": "🌐",
        "description": "由 TS 版创建的群",
        "ownerPeerId": SELF,
        "ownerName": "旧世界的名字",
        "accessRole": "owner",
        // The word for asking to join, before the way of joining could be
        // chosen.
        "joinPolicy": "request",
        "createdAt": "2025-11-01T08:10:00.000Z",
        "updatedAt": "2025-11-20T10:00:00.000Z",
        "settingsUpdatedAt": "2025-11-05T09:00:00.000Z",
        "members": [
            {
                "id": format!("{SELF}:human"),
                "peerId": SELF,
                "peerName": "旧世界的名字",
                "kind": "human",
                "role": "设计师",
                "avatar": "旧世界",
                "background": "sunset",
                "tags": ["远端", "旧版"],
                "accessRole": "owner",
                "baseUrl": "https://192.168.1.10:19529",
                "joinedAt": "2025-11-01T08:10:00.000Z",
                "updatedAt": "2025-11-02T09:30:00.000Z"
            },
            {
                "id": "peer-admin-01:human",
                "peerId": "peer-admin-01",
                "peerName": "阿甲",
                "kind": "human",
                "role": "前端",
                "avatar": "阿甲",
                "background": "ocean",
                "tags": ["React", "Vue"],
                "accessRole": "admin",
                "baseUrl": "https://192.168.1.11:19529",
                "roleUpdatedAt": "2025-11-06T09:00:00.000Z",
                "joinedAt": "2025-11-02T09:00:00.000Z",
                "updatedAt": "2025-11-06T09:00:00.000Z"
            },
            {
                "id": "peer-plain-02:human",
                "peerId": "peer-plain-02",
                "peerName": "小乙",
                "kind": "human",
                "role": "测试",
                "avatar": "",
                "background": "aurora",
                "tags": [],
                "accessRole": "member",
                "baseUrl": "https://192.168.1.12:19529",
                "joinedAt": "2025-11-03T09:00:00.000Z",
                "updatedAt": "2025-11-03T09:00:00.000Z"
            },
            {
                "id": "peer-admin-01:agent:cli-7f2e",
                "peerId": "peer-admin-01",
                "peerName": "阿甲",
                "kind": "agent",
                "role": "命令行助手",
                "avatar": "🤖",
                "background": "aurora",
                "tags": [],
                "accessRole": "member",
                "baseUrl": "https://192.168.1.11:19529",
                "agentId": "cli-7f2e",
                "agentRuntime": "local-cli",
                "agentName": "CLI 7f2e",
                "agentIcon": "🤖",
                "agentDescription": "在阿甲的机器上跑命令",
                "joinedAt": "2025-11-06T09:05:00.000Z",
                "updatedAt": "2025-11-06T09:05:00.000Z"
            },
            {
                "id": format!("{SELF}:agent:builtin-reviewer"),
                "peerId": SELF,
                "peerName": "旧世界的名字",
                "kind": "agent",
                "role": "审阅",
                "avatar": "🤖",
                "background": "aurora",
                "tags": [],
                "accessRole": "member",
                "baseUrl": "https://192.168.1.10:19529",
                "agentId": "builtin-reviewer",
                "agentName": "审阅助手",
                "joinedAt": "2025-11-09T09:00:00.000Z",
                "updatedAt": "2025-11-09T09:00:00.000Z"
            },
            // A row that names nobody: it cannot be reconciled with any copy
            // of the roster, and is left out.
            {
                "id": "ghost:human",
                "kind": "human",
                "peerName": "无主之行",
                "joinedAt": "2025-11-10T09:00:00.000Z",
                "updatedAt": "2025-11-10T09:00:00.000Z"
            }
        ],
        "messages": [
            {
                // From before a message said anything of files or of who sent it.
                "id": "msg-legacy-0001",
                "groupId": OWNED,
                "senderPeerId": "peer-plain-02",
                "senderName": "小乙",
                "senderRole": "测试",
                "kind": "human",
                "content": "旧版留下的第一条消息",
                "createdAt": "2025-11-03T09:05:00.000Z"
            },
            {
                "id": "msg-legacy-0002",
                "groupId": OWNED,
                "senderPeerId": "peer-admin-01",
                "senderName": "阿甲",
                "senderRole": "前端",
                "senderAvatar": "阿甲",
                "senderBackground": "ocean",
                "senderTags": ["React", "Vue"],
                "kind": "human",
                "content": "带身份的第二条，@小乙 看一下附件",
                "attachments": [{
                    "id": FILE,
                    "name": "清单.txt",
                    "mimeType": "text/plain",
                    "size": FILE_TEXT.len(),
                    "sha256": crate::text::sha256_hex(FILE_TEXT),
                    "sourcePeerId": "peer-admin-01"
                }],
                "createdAt": "2025-11-04T09:05:00.000Z",
                "mentionPeerIds": ["peer-plain-02"]
            },
            {
                // Said by the group itself.
                "id": "msg-legacy-0003",
                "groupId": OWNED,
                "senderPeerId": "system",
                "senderName": "",
                "senderRole": "",
                "kind": "system",
                "content": "小乙 加入了群组",
                "createdAt": "2025-11-03T09:00:00.000Z"
            },
            {
                // An Agent's answer to a task.
                "id": "msg-legacy-0004",
                "groupId": OWNED,
                "senderPeerId": "peer-admin-01",
                "senderName": "CLI 7f2e",
                "senderRole": "命令行助手",
                "senderAvatar": "🤖",
                "senderBackground": "aurora",
                "senderTags": [],
                "kind": "agent",
                "content": "清单整理完了",
                "attachments": [],
                "createdAt": "2025-11-07T09:00:00.000Z",
                "delegationId": "del-legacy-1"
            },
            {
                // Of another group, and left out of this one.
                "id": "msg-of-another-group",
                "groupId": "online-group-somewhere-else",
                "senderPeerId": "peer-plain-02",
                "senderName": "小乙",
                "senderRole": "测试",
                "kind": "human",
                "content": "别的群的消息",
                "attachments": [],
                "createdAt": "2025-11-05T09:00:00.000Z"
            }
        ],
        "delegations": [
            {
                "id": "del-legacy-1",
                "groupId": OWNED,
                "fromPeerId": "peer-plain-02",
                "fromName": "小乙",
                "toAgentMemberId": "peer-admin-01:agent:cli-7f2e",
                "toAgentName": "CLI 7f2e",
                "toOwnerPeerId": "peer-admin-01",
                "task": "把清单整理一下",
                "status": "completed",
                "createdAt": "2025-11-06T10:00:00.000Z",
                "updatedAt": "2025-11-07T09:00:00.000Z",
                "decidedAt": "2025-11-06T10:05:00.000Z",
                "result": "清单整理完了"
            },
            {
                // Said yes to, for this instance's own Agent, and never run:
                // the version before this one stopped while it was about to.
                "id": "del-legacy-2",
                "groupId": OWNED,
                "fromPeerId": "peer-admin-01",
                "fromName": "阿甲",
                "fromAgentId": "cli-7f2e",
                "fromAgentName": "CLI 7f2e",
                "toAgentMemberId": format!("{SELF}:agent:builtin-reviewer"),
                "toAgentName": "审阅助手",
                "toOwnerPeerId": SELF,
                "task": "替我看一眼这份清单",
                "context": "清单在附件里",
                "status": "approved",
                "createdAt": "2025-11-19T09:00:00.000Z",
                "updatedAt": "2025-11-19T09:05:00.000Z",
                "decidedAt": "2025-11-19T09:05:00.000Z"
            }
        ],
        "accessToken": "accesstokenlegacy000000000000000000000000",
        "inviteToken": "invitetokenlegacy0000000000000000000"
    })
}

/// A group this instance was let into: no say in it, and no invitation
/// credential.
fn joined_group_file() -> Value {
    json!({
        "id": JOINED,
        "name": "别人的群",
        "description": "",
        "ownerPeerId": "peer-owner-09",
        "ownerName": "群主丙",
        "accessRole": "member",
        "joinPolicy": "invite-only",
        "createdAt": "2025-11-08T08:00:00.000Z",
        "updatedAt": "2025-11-08T09:30:00.000Z",
        "settingsUpdatedAt": "2025-11-08T08:00:00.000Z",
        "members": [
            {
                "id": "peer-owner-09:human",
                "peerId": "peer-owner-09",
                "peerName": "群主丙",
                "kind": "human",
                "role": "群主",
                "avatar": "群主",
                "background": "forest",
                "tags": ["后端"],
                "accessRole": "owner",
                "baseUrl": "https://192.168.1.19:19529",
                "joinedAt": "2025-11-08T08:00:00.000Z",
                "updatedAt": "2025-11-08T08:00:00.000Z"
            },
            {
                "id": format!("{SELF}:human"),
                "peerId": SELF,
                "peerName": "旧世界的名字",
                "kind": "human",
                "role": "测试",
                "avatar": "旧世界",
                "background": "sunset",
                "tags": ["远端", "旧版"],
                "accessRole": "member",
                "baseUrl": "https://192.168.1.10:19529",
                "joinedAt": "2025-11-08T09:00:00.000Z",
                "updatedAt": "2025-11-08T09:00:00.000Z"
            }
        ],
        "messages": [{
            "id": "msg-theirs-0001",
            "groupId": JOINED,
            "senderPeerId": "peer-owner-09",
            "senderName": "群主丙",
            "senderRole": "群主",
            "senderAvatar": "群主",
            "senderBackground": "forest",
            "senderTags": ["后端"],
            "kind": "human",
            "content": "欢迎",
            "attachments": [],
            "createdAt": "2025-11-08T09:00:00.000Z"
        }],
        "delegations": [],
        "accessToken": "accesstokenoftheirgroup000000000000000",
        "inviteToken": ""
    })
}

/// The inbox, newest first as it was kept: an invitation still waiting, one
/// with a status no version has heard of, a request this instance asked, an
/// invitation it took up, a request it said yes to, and one that names no
/// group.
fn inbox_file() -> Value {
    json!([
        {
            "id": "inv-legacy-pending-03",
            "type": "invitation",
            "direction": "incoming",
            "groupId": "online-group-yet-another",
            "groupName": "还有一个群",
            "groupIcon": "🌐",
            "groupDescription": "也想要你来",
            "fromPeerId": "peer-owner-11",
            "fromName": "群主戊",
            "fromRole": "群主",
            "fromAvatar": "群主",
            "fromBackground": "rose",
            "fromTags": [],
            "baseUrl": "https://192.168.1.21:19529",
            "role": "设计师",
            "inviteToken": "invitetokenofyetanother00000000000",
            "note": "来吧",
            "status": "pending",
            "createdAt": "2025-11-11T08:00:00.000Z",
            "updatedAt": "2025-11-11T09:00:00.000Z"
        },
        {
            "id": "inv-legacy-odd-05",
            "type": "invitation",
            "direction": "incoming",
            "groupId": "online-group-odd-one",
            "groupName": "怪群的邀请",
            "groupDescription": "",
            "fromPeerId": "peer-owner-12",
            "fromName": "群主己",
            "fromRole": "",
            "fromBackground": "aurora",
            "fromTags": [],
            "baseUrl": "https://192.168.1.22:19529/",
            "role": "",
            "inviteToken": " invitetokenkeptwhole ",
            "status": "withdrawn",
            "createdAt": "2025-11-10T08:00:00.000Z",
            "updatedAt": "2025-11-10T09:00:00.000Z"
        },
        {
            // An outgoing request from before the instance it was sent to was
            // written down: there is no `toPeerId`, and there never will be.
            "id": "req-legacy-outgoing-01",
            "type": "join-request",
            "direction": "outgoing",
            "groupId": "online-group-asked-01",
            "groupName": "想进的群",
            "groupDescription": "",
            "fromPeerId": SELF,
            "fromName": "旧世界的名字",
            "fromRole": "设计师",
            "fromAvatar": "旧世界",
            "fromBackground": "sunset",
            "fromTags": ["远端", "旧版"],
            "baseUrl": "https://192.168.1.19:19529",
            "role": "设计师",
            "status": "pending",
            "error": "",
            "createdAt": "2025-11-09T08:00:00.000Z",
            "updatedAt": "2025-11-09T09:00:00.000Z"
        },
        {
            "id": "inv-legacy-accepted-04",
            "type": "invitation",
            "direction": "incoming",
            "groupId": JOINED,
            "groupName": "别人的群",
            "groupIcon": "🌐",
            "groupDescription": "群主的说明",
            "fromPeerId": "peer-owner-09",
            "fromName": "群主丙",
            "fromRole": "群主",
            "fromAvatar": "群主",
            "fromBackground": "forest",
            "fromTags": ["后端"],
            "baseUrl": "https://192.168.1.19:19529",
            "role": "测试",
            "inviteToken": "invitetokenoftheirgroup0000000000",
            "status": "accepted",
            "createdAt": "2025-11-08T08:30:00.000Z",
            "updatedAt": "2025-11-08T09:01:00.000Z"
        },
        {
            "id": "req-legacy-incoming-02",
            "type": "join-request",
            "direction": "incoming",
            "groupId": OWNED,
            "groupName": "旧版的群",
            "groupIcon": "🌐",
            "groupDescription": "由 TS 版创建的群",
            "fromPeerId": "peer-plain-02",
            "fromName": "小乙",
            "fromRole": "测试",
            "fromBackground": "aurora",
            "fromTags": [],
            "baseUrl": "https://192.168.1.12:19529",
            "role": "测试",
            "directJoin": true,
            "status": "approved",
            "createdAt": "2025-11-03T08:00:00.000Z",
            "updatedAt": "2025-11-03T09:01:00.000Z"
        },
        {
            // A request a member passed on, as a version that writes down who
            // did and what code came with it left it.
            "id": "req-legacy-passed-on-07",
            "type": "join-request",
            "direction": "incoming",
            "groupId": OWNED,
            "groupName": "旧版的群",
            "groupIcon": "🌐",
            "groupDescription": "由 TS 版创建的群",
            "fromPeerId": "peer-plain-09",
            "fromName": "小壬",
            "fromRole": "测试",
            "fromAvatar": "壬",
            "fromBackground": "aurora",
            "fromTags": [],
            "fromSafetyCode": "ABCD EFGH IJKL",
            "forwardedBy": "peer-plain-08",
            "baseUrl": "https://192.168.1.12:19529",
            "role": "测试",
            "directJoin": true,
            "status": "pending",
            "createdAt": "2025-11-02T08:00:00.000Z",
            "updatedAt": "2025-11-02T09:01:00.000Z"
        },
        // With no group named: left out.
        {
            "id": "nameless-06",
            "type": "invitation",
            "direction": "incoming",
            "groupId": "online-group-nameless",
            "groupDescription": "",
            "fromPeerId": "peer-owner-13",
            "status": "pending",
            "createdAt": "2025-11-12T08:00:00.000Z",
            "updatedAt": "2025-11-12T09:00:00.000Z"
        }
    ])
}

/// Every JSON file of the installation, by where it is.
fn installation() -> Vec<(String, Value)> {
    vec![
        ("identity.json".to_string(), identity_file()),
        (format!("groups/{OWNED}.json"), owned_group_file()),
        (format!("groups/{JOINED}.json"), joined_group_file()),
        (
            "groups/nameless.json".to_string(),
            json!({ "name": "无主之群", "members": [] }),
        ),
        ("inbox.json".to_string(), inbox_file()),
        (
            format!("files/{OWNED}/{FILE}"),
            json!({ "dataBase64": encode_base64(FILE_TEXT) }),
        ),
    ]
}

/// An instance opened over everything the installation had.
fn over(network: &Arc<Network>, name: &str) -> Node {
    let files = installation();
    network.node_with_files(name, Arc::new(RecordingHost::default()), |dir| {
        for (file, value) in &files {
            write_json(&dir.join(file), value);
        }
        for (file, text) in NOT_OURS.into_iter().chain([DAMAGED]) {
            if let Some(parent) = Path::new(file).parent() {
                std::fs::create_dir_all(dir.join(parent)).expect("the directory can be made");
            }
            std::fs::write(dir.join(file), text).expect("the file is written");
        }
    })
}

// ---- Looking at the files ---------------------------------------------------------------

/// The identity file, through the reader the store keeps.
fn identity_file_of(node: &Node) -> Value {
    node.service
        .shared
        .with_state(|state| state.store.read_identity_file())
        .expect("the identity file reads")
}

/// A group file, through the reader the store keeps.
fn group_file_of(node: &Node, group_id: &str) -> Value {
    node.service
        .shared
        .with_state(|state| state.store.read_group_file(group_id))
        .unwrap_or_else(|error| panic!("the file of {group_id} does not read: {error}"))
}

/// The inbox file, through the reader the store keeps.
fn inbox_file_of(node: &Node) -> Value {
    node.service
        .shared
        .with_state(|state| state.store.read_inbox_file())
        .expect("the inbox file reads")
}

/// An attachment's cache file, through the reader the store keeps.
fn attachment_file_of(node: &Node, group_id: &str, attachment_id: &str) -> Value {
    node.service
        .shared
        .with_state(|state| state.store.read_attachment_file(group_id, attachment_id))
        .unwrap_or_else(|error| panic!("the cache of {attachment_id} does not read: {error}"))
}

/// Every field of a JSON value by where it is: keys joined by `.`, and the
/// place of an item in an array. An object is taken apart, and an array that
/// has something in it; everything else is a field.
fn fields(value: &Value, under: &str) -> Vec<(String, Value)> {
    let path = |part: &str| {
        if under.is_empty() {
            part.to_string()
        } else {
            format!("{under}.{part}")
        }
    };
    match value {
        Value::Object(object) => object
            .iter()
            .flat_map(|(key, value)| fields(value, &path(key)))
            .collect(),
        Value::Array(items) if !items.is_empty() => items
            .iter()
            .enumerate()
            .flat_map(|(index, item)| fields(item, &path(&index.to_string())))
            .collect(),
        other => vec![(under.to_string(), other.clone())],
    }
}

/// A file as the version before this one wrote it: indented by two spaces,
/// no newline at the end, and nothing written as `null`. A field that has no
/// value is left out, as `JSON.stringify` left `undefined` out.
fn written_as_before(node: &Node, file: &str) {
    let text = std::fs::read_to_string(node.dir.join(file))
        .unwrap_or_else(|error| panic!("{file} does not read: {error}"));
    assert!(
        text.starts_with(['{', '[']) && text.ends_with(['}', ']']),
        "{file} does not start and end as JSON written plainly does: {text}"
    );
    // A line after the first starts two spaces in, whether what is written
    // is one object or a list of them.
    assert!(
        text.contains("\n  "),
        "{file} is not indented by two spaces"
    );
    let value: Value =
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("{file}: {error}"));
    let nulls: Vec<String> = fields(&value, "")
        .into_iter()
        .filter(|(_, value)| value.is_null())
        .map(|(path, _)| path)
        .collect();
    assert!(nulls.is_empty(), "{file} has null at {nulls:?}");
}

/// Fails unless `found` and `was` agree on every field, where it is and what
/// it holds, but for the paths in `aside`: each of those has to hold a later
/// moment than it did.
fn same_but_for(what: &str, found: &Value, was: &Value, aside: &[&str]) {
    let (found, was) = (fields(found, ""), fields(was, ""));
    let mut wrong = Vec::new();
    for (path, wanted) in &was {
        match found.iter().find(|(found_path, _)| found_path == path) {
            Some((_, value)) if aside.contains(&path.as_str()) => {
                let later = value
                    .as_str()
                    .zip(wanted.as_str())
                    .is_some_and(|(found, was)| found >= was);
                if !later {
                    wrong.push(format!("{path}: {value} is no later than {wanted}"));
                }
            }
            Some((_, value)) if value == wanted => {}
            Some((_, value)) => wrong.push(format!("{path}: found {value}, was {wanted}")),
            None => wrong.push(format!("{path}: gone")),
        }
    }
    for (path, value) in &found {
        if !was.iter().any(|(was_path, _)| was_path == path) {
            wrong.push(format!("{path}: new, holding {value}"));
        }
    }
    assert!(wrong.is_empty(), "{what}:\n{}", wrong.join("\n"));
}

/// A group file as this build reads it: what does not stand on its own is left
/// out, the old word for asking to join reads as the one it became, an
/// address is tidied as addresses always were, and a message that said
/// nothing of files says that it has none.
fn as_this_build_reads_group(mut file: Value) -> Value {
    let id = file["id"].clone();
    if file["joinPolicy"] == json!("request") {
        file["joinPolicy"] = json!(JoinPolicy::Approval);
    }
    let members = file["members"].as_array_mut().expect("members");
    members.retain(|member| member.get("peerId").is_some_and(Value::is_string));
    let messages = file["messages"].as_array_mut().expect("messages");
    messages.retain(|message| message["groupId"] == id);
    for message in messages {
        if message.get("attachments").is_none() {
            message
                .as_object_mut()
                .expect("a message is an object")
                .insert("attachments".to_string(), json!([]));
        }
    }
    file
}

/// What the window is shown of a group file: the same without its credentials.
fn as_the_window_sees_group(file: Value) -> Value {
    let mut file = as_this_build_reads_group(file);
    let fields = file.as_object_mut().expect("a group is an object");
    fields.remove("accessToken");
    fields.remove("inviteToken");
    file
}

/// The inbox as this build reads it: an entry that names no group is left out,
/// a status no version has heard of reads as still waiting, and what is always
/// written is there where the file left it out.
fn as_this_build_reads_inbox(mut file: Value) -> Value {
    let items = file.as_array_mut().expect("an array of entries");
    items.retain(|item| item.get("groupName").is_some_and(Value::is_string));
    for item in items {
        if item["status"] == json!("withdrawn") {
            item["status"] = json!("pending");
        }
        if item.get("fromAvatar").is_none() {
            item["fromAvatar"] = json!("");
        }
        let address = item["baseUrl"].as_str().expect("an address");
        item["baseUrl"] = json!(crate::text::normalize_base_url(address));
    }
    file
}

// ---- The scenarios ----------------------------------------------------------------------

#[tokio::test]
async fn an_identity_written_by_the_version_before_is_written_back_field_for_field_and_as_before() {
    let network = Network::new();
    let written = identity_file();
    let node = node_over(
        &network,
        "old-identity",
        &[("identity.json", written.clone())],
    );
    assert_eq!(
        identity_file_of(&node),
        written,
        "nothing is written for the opening"
    );

    let saved = node
        .call("saveIdentity", json!([{ "role": "架构师" }]))
        .await;
    assert_eq!(text(&saved, "identity.displayName"), "旧世界的名字");
    assert_eq!(text(&saved, "identity.role"), "架构师");
    let mut expected = written.clone();
    expected["role"] = json!("架构师");
    let after = identity_file_of(&node);
    // Only the role, and the moment of writing it.
    same_but_for("the identity file", &after, &expected, &["updatedAt"]);
    written_as_before(&node, "identity.json");
}

#[tokio::test]
async fn a_long_lived_installation_is_opened_over_unchanged_and_shown_whole_with_only_what_does_not_stand_on_its_own_left_out(
) {
    let network = Network::new();
    let node = over(&network, "old");
    let state = node.state().await;
    assert_eq!(
        text(&state, "identity.instanceId"),
        SELF,
        "the instance it always was"
    );

    // Nothing is written for the reading.
    assert_eq!(identity_file_of(&node), identity_file());
    assert_eq!(group_file_of(&node, OWNED), owned_group_file());
    assert_eq!(group_file_of(&node, JOINED), joined_group_file());
    assert_eq!(inbox_file_of(&node), inbox_file());
    assert_eq!(
        attachment_file_of(&node, OWNED, FILE),
        json!({ "dataBase64": encode_base64(FILE_TEXT) }),
        "a cache written by the version before this one"
    );
    // And what that version kept beside its groups is not touched.
    for (file, written) in NOT_OURS {
        assert_eq!(
            std::fs::read_to_string(node.dir.join(file)).expect("the file reads"),
            written,
            "{file}"
        );
    }

    // Two groups: the one owned and the one joined. Neither the file that is
    // not JSON nor the one with no id is a group.
    let groups = list(&state, "groups");
    let ids: Vec<&str> = groups
        .iter()
        .filter_map(|group| group["id"].as_str())
        .collect();
    assert_eq!(ids, [OWNED, JOINED], "the most recently changed first");
    assert_eq!(
        &groups[0],
        &as_the_window_sees_group(owned_group_file()),
        "the owned group, every field"
    );
    assert_eq!(
        &groups[1],
        &as_the_window_sees_group(joined_group_file()),
        "the group this instance is only a member of"
    );
    assert_eq!(
        at(&groups[1], "icon"),
        &Value::Null,
        "no picture is no picture"
    );
    assert_eq!(
        at(&groups[1], "inviteToken"),
        &Value::Null,
        "and the credentials are not shown"
    );
    assert_eq!(at(&groups[0], "accessToken"), &Value::Null);
    // A group that does not read is not there, and is said to be not there.
    node.refused("getGroup", json!(["broken"]), msg::to_peer::GROUP_NOT_FOUND)
        .await;
    node.refused(
        "getGroup",
        json!(["nameless"]),
        msg::to_peer::GROUP_NOT_FOUND,
    )
    .await;

    // The inbox, newest first, with the one that names no group left out and
    // the one with a status nobody has heard of still waiting.
    let inbox = json!(list(&state, "inbox"));
    assert_eq!(inbox, as_this_build_reads_inbox(inbox_file()));
    // An invitation credential is kept whole, as it was, and an address is
    // tidied as addresses always were.
    assert_eq!(
        at(&inbox, "1.inviteToken"),
        &json!(" invitetokenkeptwhole ")
    );
    assert_eq!(
        at(&inbox, "1.baseUrl"),
        &json!("https://192.168.1.22:19529")
    );
    assert_eq!(at(&inbox, "2.toPeerId"), &Value::Null);
    assert_eq!(at(&inbox, "4.directJoin"), &json!(true));
    // Nothing was @-naming this person before, so nothing is marked.
    assert_eq!(at(&state, "mentionGroupIds"), &json!([]));
}

#[tokio::test]
async fn a_group_this_instance_owns_is_edited_and_written_back_field_for_field_and_as_before() {
    let network = Network::new();
    let node = over(&network, "old");
    let edited = node
        .call(
            "update",
            json!([OWNED, { "description": "迁移之后改的说明" }]),
        )
        .await;
    assert_eq!(text(&edited, "description"), "迁移之后改的说明");
    // The rule reads as the one it became, whatever the file says.
    assert_eq!(text(&edited, "joinPolicy"), "approval");
    assert_eq!(text(&edited, "accessRole"), "owner");

    let after = group_file_of(&node, OWNED);
    let mut expected = as_this_build_reads_group(owned_group_file());
    expected["description"] = json!("迁移之后改的说明");
    // Only the description and two moments differ from what was there: the
    // credentials, every row, every message and both tasks are as they were.
    same_but_for(
        "the group file after one edit",
        &after,
        &expected,
        &["updatedAt", "settingsUpdatedAt"],
    );
    assert_eq!(
        at(&after, "accessToken"),
        &json!("accesstokenlegacy000000000000000000000000")
    );
    assert_eq!(
        at(&after, "inviteToken"),
        &json!("invitetokenlegacy0000000000000000000")
    );
    // And written as the version before this one wrote it.
    written_as_before(&node, &format!("groups/{OWNED}.json"));
}

#[tokio::test]
async fn a_group_this_instance_is_only_a_member_of_gets_a_message_and_is_written_back_field_for_field_and_as_before(
) {
    let network = Network::new();
    let node = over(&network, "old");
    let sent = node
        .call("sendMessage", json!([JOINED, "迁移之后说的"]))
        .await;
    // Nobody else can be reached in this test, and the message is kept all
    // the same, as it always was.
    assert_eq!(list(&sent, "group.messages").len(), 2);
    assert!(!list(&sent, "deliveryErrors").is_empty());

    let after = group_file_of(&node, JOINED);
    let said = list(&after, "messages");
    assert_eq!(said.len(), 2);
    let mut expected = joined_group_file();
    expected["messages"]
        .as_array_mut()
        .expect("messages")
        .push(said[1].clone());
    same_but_for(
        "the group file after one message",
        &after,
        &expected,
        &["updatedAt"],
    );
    written_as_before(&node, &format!("groups/{JOINED}.json"));
    // The new message is written with the keys the version before this one
    // wrote, plus per-member receipt metadata: who sent it read off this instance's row.
    let message = &said[1];
    assert_eq!(
        keys_of(message),
        [
            "attachments",
            "content",
            "createdAt",
            "groupId",
            "id",
            "kind",
            "receipts",
            "senderAvatar",
            "senderBackground",
            "senderName",
            "senderPeerId",
            "senderRole",
            "senderTags",
        ]
    );
    assert_eq!(message["kind"], json!("human"));
    assert_eq!(message["senderPeerId"], json!(SELF));
    assert_eq!(message["senderName"], json!("旧世界的名字"));
    assert_eq!(message["senderRole"], json!("测试"));
    assert_eq!(message["senderBackground"], json!("sunset"));
    assert_eq!(message["senderTags"], json!(["远端", "旧版"]));
    assert_eq!(message["content"], json!("迁移之后说的"));
    assert_eq!(message["attachments"], json!([]));
    assert!(message["id"].as_str().is_some_and(|id| !id.is_empty()));
    // The message that was there is first, as it was.
    assert_eq!(&said[0], &joined_group_file()["messages"][0]);
    // No say in this group: an edit is refused and nothing is written.
    node.refused(
        "update",
        json!([JOINED, { "name": "改不动" }]),
        msg::ADMINS_ONLY,
    )
    .await;
    assert_eq!(group_file_of(&node, JOINED), after);
}

#[tokio::test]
async fn an_inbox_written_by_the_version_before_is_written_back_field_for_field_and_an_old_request_still_says_nothing_of_who_it_was_sent_to(
) {
    let network = Network::new();
    let node = over(&network, "old");
    // One entry answered: the invitation waiting is turned down.
    node.call("declineInvitation", json!(["inv-legacy-pending-03"]))
        .await;
    let after = inbox_file_of(&node);
    let mut expected = as_this_build_reads_inbox(inbox_file());
    expected[0]["status"] = json!("declined");
    // Only that one status and that one moment differ.
    same_but_for(
        "the inbox file after turning one down",
        &after,
        &expected,
        &["0.updatedAt"],
    );
    written_as_before(&node, "inbox.json");
    // An outgoing request from before the instance it was sent to was written
    // down still says nothing of it.
    assert_eq!(at(&after, "2.toPeerId"), &Value::Null);
    assert_eq!(at(&after, "2.status"), &json!("pending"));

    // A request this build asks does say who it was sent to.
    let owner = network.node("owner");
    super::named(&owner, "群主").await;
    let room = super::group_on(&owner, json!({ "name": "新群" })).await;
    node.see(&[&owner]);
    let asked = node.call("requestJoin", json!([owner.id(), room])).await;
    assert_eq!(text(&asked, "toPeerId"), owner.id());
    let after = inbox_file_of(&node);
    let entries = after.as_array().expect("entries");
    assert_eq!(entries.len(), 7, "one more than there were");
    let newest = &entries[0];
    // Who was asked, and who the instance asked named as able to answer for
    // it: here nobody but itself, the group having one admin, the owner.
    assert_eq!(
        keys_of(newest),
        [
            "answerableBy",
            "baseUrl",
            "createdAt",
            "direction",
            "fromAvatar",
            "fromBackground",
            "fromName",
            "fromPeerId",
            "fromRole",
            "fromTags",
            "groupDescription",
            "groupIcon",
            "groupId",
            "groupName",
            "id",
            "role",
            "status",
            "toPeerId",
            "type",
            "updatedAt",
        ]
    );
    assert_eq!(newest["toPeerId"], json!(owner.id()));
    assert_eq!(newest["answerableBy"], json!([owner.id()]));
    assert_eq!(newest["type"], json!("join-request"));
    assert_eq!(newest["status"], json!("pending"));
    // Everything that was there is as the last writing left it, the one that
    // was turned down included.
    let rest = Value::Array(entries[1..].to_vec());
    same_but_for(
        "the entries that were there",
        &rest,
        &expected,
        &["0.updatedAt"],
    );
    // Still nothing but the new one says who it was sent to, or who may
    // answer for it.
    assert!(rest
        .as_array()
        .expect("entries")
        .iter()
        .all(|item| item.get("toPeerId").is_none() && item.get("answerableBy").is_none()));
    // The request a member passed on still says who did, and the code it came
    // with, where it was written; no other entry has the key, and the one this
    // instance sent itself does not, straight from the requester as it was.
    assert_eq!(at(&rest, "5.forwardedBy"), &json!("peer-plain-08"));
    assert_eq!(at(&rest, "5.fromSafetyCode"), &json!("ABCD EFGH IJKL"));
    for (where_, item) in after.as_array().expect("entries").iter().enumerate() {
        assert_eq!(
            item.get("forwardedBy").is_some(),
            where_ == 6,
            "entry {where_}"
        );
    }
    // And the window is told the same.
    let state = node.state().await;
    let shown = list(&state, "inbox")
        .iter()
        .find(|item| at(item, "id") == "req-legacy-passed-on-07")
        .expect("shown");
    assert_eq!(at(shown, "forwardedBy"), "peer-plain-08");
    assert_eq!(at(shown, "fromSafetyCode"), "ABCD EFGH IJKL");
}

#[tokio::test]
async fn a_file_cached_by_the_version_before_is_read_from_its_cache_and_no_other_is() {
    let network = Network::new();
    let node = over(&network, "old");
    let read = node.call("readAttachment", json!([OWNED, FILE])).await;
    assert_eq!(
        read,
        json!({
            "name": "清单.txt",
            "mimeType": "text/plain",
            "dataBase64": encode_base64(FILE_TEXT),
        })
    );
    // The cache is left as it was found.
    assert_eq!(
        attachment_file_of(&node, OWNED, FILE),
        json!({ "dataBase64": encode_base64(FILE_TEXT) })
    );
    written_as_before(&node, &format!("files/{OWNED}/{FILE}"));
    node.refused(
        "readAttachment",
        json!([OWNED, "never-cached"]),
        msg::ATTACHMENT_NOT_FOUND,
    )
    .await;
}

#[tokio::test]
async fn starting_over_the_files_of_the_version_before_closes_what_was_cut_off_and_brings_this_instances_own_rows_in_line(
) {
    let network = Network::new();
    let node = over(&network, "old");
    node.service.start();
    node.wait_for("this instance's own rows to carry this address", || {
        [OWNED, JOINED].iter().all(|group_id| {
            node.the_group(group_id)
                .members
                .iter()
                .filter(|member| member.peer_id == SELF)
                .all(|member| member.base_url == node.url())
        })
    })
    .await;
    node.service.stop();

    // The task that was said yes to and never run is closed, and said why.
    // This instance's two rows, the Agent's with them, are brought in line
    // with the identity: where it can be reached now, and the name, picture,
    // background and tags of its card.
    let after = group_file_of(&node, OWNED);
    let mut expected = as_this_build_reads_group(owned_group_file());
    expected["members"][0]["baseUrl"] = json!(node.url());
    expected["members"][4]["baseUrl"] = json!(node.url());
    expected["members"][4]["avatar"] = json!("旧世界");
    expected["members"][4]["background"] = json!("sunset");
    expected["members"][4]["tags"] = json!(["远端", "旧版"]);
    expected["delegations"][1]["status"] = json!("failed");
    expected["delegations"][1]["error"] = json!(DELEGATION_INTERRUPTED);
    same_but_for(
        "the owned group file after a start",
        &after,
        &expected,
        &[
            "updatedAt",
            "members.0.updatedAt",
            "members.4.updatedAt",
            "delegations.1.updatedAt",
        ],
    );
    // Nobody else's row is touched: their addresses are what they last said,
    // and the task that was done is as it was.
    assert_eq!(
        at(&after, "members.1.baseUrl"),
        &owned_group_file()["members"][1]["baseUrl"]
    );
    assert_eq!(at(&after, "delegations.0.status"), &json!("completed"));
    assert_eq!(at(&after, "delegations.0.error"), &Value::Null);
    // In the other group the same, and nothing more.
    let after = group_file_of(&node, JOINED);
    let mut expected = joined_group_file();
    expected["members"][1]["baseUrl"] = json!(node.url());
    same_but_for(
        "the joined group file after a start",
        &after,
        &expected,
        &["updatedAt", "members.1.updatedAt"],
    );
    // Nothing else was written for the start.
    assert_eq!(identity_file_of(&node), identity_file());
    assert_eq!(inbox_file_of(&node), inbox_file());
}

/// The owned group as the version before wrote it, with the note this build
/// adds: who the owner took out, and when.
fn owned_group_file_with_removed_members() -> Value {
    let mut file = owned_group_file();
    file["removedMembers"] = json!([
        { "instanceId": "peer-plain-02", "removedAt": "2026-11-20T08:00:00.000Z" }
    ]);
    file
}

#[tokio::test]
async fn a_group_file_that_notes_who_was_taken_out_is_read_back_and_written_as_before_and_none_is_noted_where_nobody_was(
) {
    let network = Network::new();
    // A file written by a build that notes removals, with entries that name
    // nobody and entries that say no time.
    let mut noted = owned_group_file_with_removed_members();
    noted["removedMembers"]
        .as_array_mut()
        .expect("a list of removals")
        .extend([
            json!({ "instanceId": "", "removedAt": "2026-11-20T08:00:00.000Z" }),
            json!({ "instanceId": "peer-gone-03" }),
        ]);
    let files = [
        ("identity.json".to_string(), identity_file()),
        (format!("groups/{OWNED}.json"), noted),
        (format!("groups/{JOINED}.json"), joined_group_file()),
        ("inbox.json".to_string(), inbox_file()),
    ];
    let node = network.node_with_files("noted", Arc::new(RecordingHost::default()), |dir| {
        for (file, value) in &files {
            write_json(&dir.join(file), value);
        }
    });
    // Read back: only the entry that names someone and says when.
    let read = node.the_group(OWNED);
    assert_eq!(read.removed_members.len(), 1);
    assert_eq!(read.removed_members[0].instance_id, "peer-plain-02");
    assert_eq!(
        read.removed_members[0].removed_at,
        "2026-11-20T08:00:00.000Z"
    );

    // Edited once, the note is written back as it came.
    node.call(
        "update",
        json!([OWNED, { "description": "迁移之后改的说明" }]),
    )
    .await;
    let after = group_file_of(&node, OWNED);
    let mut expected = as_this_build_reads_group(owned_group_file_with_removed_members());
    expected["description"] = json!("迁移之后改的说明");
    same_but_for(
        "the group file with a removal note after one edit",
        &after,
        &expected,
        &["updatedAt", "settingsUpdatedAt"],
    );
    written_as_before(&node, &format!("groups/{OWNED}.json"));

    // Where nobody was taken out, nothing is noted: the file is the one the
    // version before this one wrote, field for field and as before.
    let old = over(&network, "old");
    old.call(
        "update",
        json!([OWNED, { "description": "迁移之后改的说明" }]),
    )
    .await;
    let plain = group_file_of(&old, OWNED);
    assert_eq!(at(&plain, "removedMembers"), &Value::Null);
    written_as_before(&old, &format!("groups/{OWNED}.json"));
}
