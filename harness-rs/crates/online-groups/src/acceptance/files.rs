//! The files that go with a message, how long a message may be and how many a
//! group keeps, and reading a file of the person's own choosing.
//!
//! The TypeScript suite tried one file that went through. The limits are this
//! crate's own, taken one at a time off the words the window shows for them.

use serde_json::{json, Value};

use super::{
    at, group_on, has_keys, invite_into, list, message_post, post, read_file_of, said_on, text,
};
use crate::error::code;
use crate::messages as msg;
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{
    MAX_ATTACHMENTS_PER_MESSAGE, MAX_FILE_BYTES, MAX_MESSAGES_PER_GROUP, MAX_MESSAGE_CHARS,
    MAX_TOTAL_UPLOAD_BYTES,
};

const MEBIBYTE: usize = 1024 * 1024;

/// Sends `files` with a message as the window handed them over, sure that the
/// call was refused with exactly these words.
async fn refused(owner: &Node, group: &str, files: Vec<Value>, message: &'static str) {
    assert_eq!(
        owner
            .refused("sendMessage", json!([group, "with files", files]), message)
            .await,
        code::INVALID_ARGUMENT
    );
}

/// The files kept for a group, by name.
fn kept_files(owner: &Node, group: &str) -> Vec<String> {
    let mut kept: Vec<String> = std::fs::read_dir(owner.dir.join(format!("files/{group}")))
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok())
                .filter(|entry| !entry.path().is_dir())
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    kept.sort();
    kept
}

/// A file as the window hands it over: a name, what it is, and its bytes.
fn file(name: &str, mime_type: &str, data: &[u8]) -> Value {
    json!({
        "name": name,
        "mimeType": mime_type,
        "dataBase64": crate::text::encode_base64(data),
    })
}

/// What a message lists of a file it carries, as the sender's copy has it.
fn listed(id: &str, name: &str, data: &[u8]) -> Value {
    json!({
        "id": id,
        "name": name,
        "mimeType": "application/octet-stream",
        "size": data.len(),
        "sha256": crate::text::sha256_hex(data),
    })
}

#[tokio::test]
async fn what_goes_with_a_message_as_a_file_is_kept_to_the_limits_and_nothing_refused_is_kept() {
    let network = Network::new();
    let owner = network.node("owner");
    let group = group_on(&owner, json!({ "name": "Files" })).await;
    let kept = || kept_files(&owner, &group);

    // One more file than goes.
    refused(
        &owner,
        &group,
        vec![file("a.txt", "text/plain", b"a"); MAX_ATTACHMENTS_PER_MESSAGE + 1],
        msg::TOO_MANY_ATTACHMENTS,
    )
    .await;
    // A file with nothing in it.
    refused(
        &owner,
        &group,
        vec![file("notes.txt", "text/plain", b"")],
        "附件 notes.txt 为空。",
    )
    .await;
    // Nothing that reads as base64 either: the letters of a sentence do.
    refused(
        &owner,
        &group,
        vec![json!({ "name": "nothing.bin", "dataBase64": "!!! ???" })],
        "附件 nothing.bin 为空。",
    )
    .await;
    // One file over its own limit.
    refused(
        &owner,
        &group,
        vec![file(
            "big.bin",
            "application/octet-stream",
            &vec![0u8; MAX_FILE_BYTES + 1],
        )],
        "附件 big.bin 超过 6MB。",
    )
    .await;
    // Files that are each within it, but too much together.
    refused(
        &owner,
        &group,
        vec![
            file(
                "one.bin",
                "application/octet-stream",
                &vec![1u8; 4 * MEBIBYTE],
            ),
            file(
                "two.bin",
                "application/octet-stream",
                &vec![2u8; 4 * MEBIBYTE],
            ),
        ],
        msg::UPLOAD_TOO_LARGE,
    )
    .await;
    assert!(kept().is_empty(), "{:?}", kept());
    assert!(owner.the_group(&group).messages.is_empty());

    // Up to the limits themselves: a file exactly as large as one may be, and
    // together exactly as much as goes with one message.
    let full = vec![7u8; MAX_FILE_BYTES];
    let rest = vec![8u8; MAX_TOTAL_UPLOAD_BYTES - MAX_FILE_BYTES];
    let sent = owner
        .call(
            "sendMessage",
            json!([
                group,
                "",
                [
                    file("full.bin", "application/octet-stream", &full),
                    file("rest.bin", "application/octet-stream", &rest),
                ]
            ]),
        )
        .await;
    assert_eq!(at(&sent, "deliveryErrors"), &json!([]));
    let stored = owner.the_group(&group);
    assert_eq!(stored.messages.len(), 1);
    let attachments = &stored.messages[0].attachments;
    assert_eq!(attachments.len(), 2);
    assert_eq!(
        (attachments[0].size, attachments[1].size),
        (MAX_FILE_BYTES as u64, rest.len() as u64)
    );
    assert_eq!(attachments[0].sha256, crate::text::sha256_hex(&full));
    assert_eq!(attachments[0].source_peer_id, owner.id());
    assert_eq!(kept().len(), 2);
    for attachment in attachments {
        assert!(kept().contains(&attachment.id), "{:?}", kept());
    }

    // A file that says nothing of itself is given the usual name and kind.
    let plain = owner
        .call(
            "sendMessage",
            json!([
                group,
                "",
                [json!({ "dataBase64": crate::text::encode_base64(b"x") })]
            ]),
        )
        .await;
    let bare = &list(&plain, "group.messages")[1]["attachments"][0];
    assert_eq!(
        (at(bare, "name").clone(), at(bare, "mimeType").clone()),
        (json!("attachment"), json!("application/octet-stream"))
    );
    // What is listed of a file is exactly what the TypeScript type says.
    has_keys(
        bare,
        &["id", "name", "mimeType", "size", "sha256", "sourcePeerId"],
    );
}

#[tokio::test]
async fn a_message_needs_something_in_it_and_keeps_only_so_many_characters() {
    let network = Network::new();
    let owner = network.node("owner");
    let group = group_on(&owner, json!({ "name": "Lengths" })).await;
    for nothing in [json!("   "), json!(""), json!("\n\t ")] {
        assert_eq!(
            owner
                .refused("sendMessage", json!([group, nothing]), msg::MESSAGE_EMPTY)
                .await,
            code::INVALID_ARGUMENT
        );
    }
    // A file is something, even with no text.
    let with_file = owner
        .call(
            "sendMessage",
            json!([group, "  ", [file("only.txt", "text/plain", b"only")]]),
        )
        .await;
    assert_eq!(list(&with_file, "group.messages").len(), 1);

    // The limit, and not a character more; what is kept starts at the first
    // word, as it was trimmed to begin with.
    let long = format!("  {}", "字".repeat(MAX_MESSAGE_CHARS + 500));
    let sent = owner.call("sendMessage", json!([group, long])).await;
    let stored = &list(&sent, "group.messages")[1];
    assert_eq!(text(stored, "content").chars().count(), MAX_MESSAGE_CHARS);
    assert!(text(stored, "content").chars().all(|c| c == '字'));

    // Nothing in the group by an id no message has.
    assert_eq!(
        owner
            .refused(
                "readAttachment",
                json!([group, "no-such-file"]),
                msg::ATTACHMENT_NOT_FOUND
            )
            .await,
        code::NOT_FOUND
    );
}

#[tokio::test]
async fn a_group_keeps_only_the_newest_two_thousand_messages() {
    let network = Network::new();
    let files = vec![
        (
            "identity.json",
            json!({
                "instanceId": "worldbase-old",
                "displayName": "Mac Old",
                "role": "成员",
                "avatar": "M",
                "background": "aurora",
                "tags": [],
                "discoveryEnabled": false,
                "advertiseGroups": true,
                "createdAt": "2026-11-01T00:00:00.000Z",
                "updatedAt": "2026-11-01T00:00:00.000Z",
            }),
        ),
        (
            "groups/old-room.json",
            old_room("old-room", MAX_MESSAGES_PER_GROUP),
        ),
        (
            "groups/longer.json",
            old_room("longer", MAX_MESSAGES_PER_GROUP + 5),
        ),
    ];
    let node = super::node_over(&network, "old", &files);
    // A file with more than the limit in it is read with the newest of them.
    assert_eq!(
        node.the_group("longer").messages.len(),
        MAX_MESSAGES_PER_GROUP
    );
    assert_eq!(node.the_group("longer").messages[0].id, "m-5");
    // One more message, and the oldest makes way.
    let sent = node
        .call("sendMessage", json!(["old-room", "a new one"]))
        .await;
    let messages = list(&sent, "group.messages");
    assert_eq!(messages.len(), MAX_MESSAGES_PER_GROUP);
    assert!(messages.iter().all(|message| message["id"] != "m-0"));
    assert_eq!(messages[MAX_MESSAGES_PER_GROUP - 1]["content"], "a new one");
    assert_eq!(messages[0]["id"], "m-1");
    // What is on the disk is what was answered.
    let written = node.group_file("old-room");
    assert_eq!(list(&written, "messages").len(), MAX_MESSAGES_PER_GROUP);
    assert!(list(&written, "messages")
        .iter()
        .all(|message| message["id"] != "m-0"));
}

/// A group file as the TypeScript store wrote it, with `count` messages in it
/// from the oldest up, a millisecond apart.
fn old_room(id: &str, count: usize) -> Value {
    let messages: Vec<Value> = (0..count)
        .map(|index| {
            json!({
                "id": format!("m-{index}"),
                "groupId": id,
                "senderPeerId": "worldbase-old",
                "senderName": "Mac Old",
                "senderRole": "成员",
                "senderAvatar": "M",
                "senderBackground": "aurora",
                "senderTags": [],
                "kind": "human",
                "content": format!("said {index}"),
                "attachments": [],
                "createdAt": format!(
                    "2026-11-01T00:{:02}:{:02}.{:03}Z",
                    index / 60_000,
                    index / 1_000 % 60,
                    index % 1_000
                ),
                "delegationId": null,
                "mentionPeerIds": [],
            })
        })
        .collect();
    json!({
        "id": id,
        "name": "Old room",
        "icon": "🌐",
        "description": "kept from before",
        "ownerPeerId": "worldbase-old",
        "ownerName": "Mac Old",
        "accessRole": "owner",
        "joinPolicy": "approval",
        "createdAt": "2026-11-01T00:00:00.000Z",
        "updatedAt": "2026-11-01T00:00:00.000Z",
        "settingsUpdatedAt": "2026-11-01T00:00:00.000Z",
        "members": [{
            "id": "worldbase-old:human",
            "peerId": "worldbase-old",
            "peerName": "Mac Old",
            "kind": "human",
            "role": "成员",
            "avatar": "M",
            "background": "aurora",
            "tags": [],
            "accessRole": "owner",
            "baseUrl": "",
            "joinedAt": "2026-11-01T00:00:00.000Z",
            "updatedAt": "2026-11-01T00:00:00.000Z",
            "roleUpdatedAt": "2026-11-01T00:00:00.000Z",
        }],
        "messages": messages,
        "delegations": [],
        "accessToken": "a".repeat(64),
        "inviteToken": "i".repeat(48),
    })
}

#[tokio::test]
async fn a_file_arriving_with_a_message_is_checked_against_what_the_message_says_of_it() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let group = group_on(&owner, json!({ "name": "Checked" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    let (bob_id, token) = (bob.id(), bob.the_group(&group).access_token);
    // Sends, as Bob, a message that lists `listed` and carries `carried`.
    async fn carry(
        bob: &Node,
        owner: &Node,
        (group, token, bob_id): (&str, &str, &str),
        listed: Vec<Value>,
        carried: Vec<Value>,
    ) -> (u16, Value) {
        let body = message_post(
            group,
            bob_id,
            "Mac Bob",
            "with a file",
            json!({ "attachments": listed }),
            json!(carried),
        );
        bob.request(
            owner,
            post(
                format!("/api/online-groups/{group}/messages"),
                body,
                Some(token),
            ),
        )
        .await
    }
    let the_error = |answer: &(u16, Value)| (answer.0, text(&answer.1, "error").to_string());
    let carried =
        |id: &str, data: &[u8]| json!({ "id": id, "dataBase64": crate::text::encode_base64(data) });

    // A file the message does not list.
    let small = b"small".to_vec();
    assert_eq!(
        the_error(
            &carry(
                &bob,
                &owner,
                (&group, &token, &bob_id),
                vec![],
                vec![carried("f1", &small)]
            )
            .await
        ),
        (
            400,
            "Uploaded file is not referenced by the message.".to_string()
        )
    );
    // One file over the limit.
    let over = vec![0u8; MAX_FILE_BYTES + 1];
    assert_eq!(
        the_error(
            &carry(
                &bob,
                &owner,
                (&group, &token, &bob_id),
                vec![listed("f1", "over.bin", &over)],
                vec![carried("f1", &over)]
            )
            .await
        ),
        (400, "Attachment exceeds the LAN file limit.".to_string())
    );
    // Too much together.
    let one = vec![1u8; 4 * MEBIBYTE];
    let two = vec![2u8; 4 * MEBIBYTE];
    assert_eq!(
        the_error(
            &carry(
                &bob,
                &owner,
                (&group, &token, &bob_id),
                vec![listed("f1", "one.bin", &one), listed("f2", "two.bin", &two)],
                vec![carried("f1", &one), carried("f2", &two)]
            )
            .await
        ),
        (
            400,
            "Message attachments exceed the LAN upload budget.".to_string()
        )
    );
    // Not what the message says it is: the bytes differ from the sum, and the
    // size says something else.
    assert_eq!(
        the_error(
            &carry(
                &bob,
                &owner,
                (&group, &token, &bob_id),
                vec![listed("f1", "sum.bin", b"summed")],
                vec![carried("f1", b"tampered")]
            )
            .await
        ),
        (
            400,
            "Attachment sum.bin failed integrity verification.".to_string()
        )
    );
    let mut wrong_size = listed("f1", "size.bin", &small);
    wrong_size["size"] = json!(small.len() + 1);
    assert_eq!(
        the_error(
            &carry(
                &bob,
                &owner,
                (&group, &token, &bob_id),
                vec![wrong_size],
                vec![carried("f1", &small)]
            )
            .await
        ),
        (
            400,
            "Attachment size.bin failed integrity verification.".to_string()
        )
    );
    // Nothing of any of them stayed: no message, no file.
    assert!(owner.the_group(&group).messages.is_empty());
    assert!(!owner.dir.join(format!("files/{group}")).exists());

    // As it should be: kept whole, and kept for whoever asks for it later.
    let honest = carry(
        &bob,
        &owner,
        (&group, &token, &bob_id),
        vec![listed("f1", "honest.bin", &small)],
        vec![carried("f1", &small)],
    )
    .await;
    assert_eq!(honest.0, 200, "{}", honest.1);
    let stored = said_on(&owner, &group, "with a file");
    assert_eq!(stored.attachments.len(), 1);
    let attachment = &stored.attachments[0];
    assert_eq!(
        (
            attachment.id.as_str(),
            attachment.name.as_str(),
            attachment.size
        ),
        ("f1", "honest.bin", small.len() as u64)
    );
    // Whoever has the file is whoever sent it, whoever the message says.
    assert_eq!(attachment.source_peer_id, bob_id);
    assert_eq!(
        read_file_of(&owner, &format!("files/{group}/f1")),
        json!({ "dataBase64": crate::text::encode_base64(&small) })
    );
    has_keys(
        &serde_json::to_value(attachment).expect("written"),
        &["id", "name", "mimeType", "size", "sha256", "sourcePeerId"],
    );
}

#[tokio::test]
async fn a_file_of_the_persons_own_choosing_is_read_as_the_path_says_or_refused_in_the_words_node_used(
) {
    use std::path::Path;

    use crate::testing::node::write_json;

    let network = Network::new();
    let owner = network.node("owner");
    let chosen = network.root().join("chosen");
    std::fs::create_dir_all(&chosen).expect("the folder of chosen files can be made");
    let write = |name: &str, data: &[u8]| {
        let path = chosen.join(name);
        std::fs::write(&path, data).expect("the chosen file is written");
        path.display().to_string()
    };
    let notes = write("notes.txt", b"hello");
    // A file with one more byte than goes with a message.
    let big = write("big.bin", &vec![0u8; MAX_FILE_BYTES + 1]);
    // Not a file at all.
    write_json(&chosen.join("card.json"), &json!({ "a": 1 }));

    // A folder is not a file.
    assert_eq!(
        owner
            .refused(
                "readFile",
                json!([chosen.display().to_string()]),
                msg::FILE_IS_NOT_A_FILE
            )
            .await,
        code::INVALID_ARGUMENT
    );
    // Nothing there by that name: the operating system's own words, as Node
    // gave them, and the call that failed.
    // The path is made absolute and tidied first, as `path.resolve` did, and
    // the tidied one is what the message names: `/a/b/../c` reads as `/a/c`.
    let untidy = chosen.join("notes.txt").join("..").join("no-such.txt");
    assert!(untidy.display().to_string().contains("/../"));
    let refused = owner
        .ask("readFile", json!([untidy.display().to_string()]))
        .await
        .expect_err("there is no such file");
    assert_eq!(refused.code, code::IO);
    let named = refused
        .message
        .strip_prefix("ENOENT: no such file or directory, stat '")
        .and_then(|rest| rest.strip_suffix('\''))
        .unwrap_or_else(|| panic!("not the words Node used: {}", refused.message));
    assert!(named.ends_with("/chosen/no-such.txt"), "{named}");
    assert!(!named.contains("/../") && !named.contains("/./"), "{named}");
    assert!(Path::new(named).is_absolute(), "{named}");
    // Too large to go with a message.
    assert_eq!(
        owner
            .refused("readFile", json!([big]), msg::FILE_EXCEEDS_LIMIT)
            .await,
        code::INVALID_ARGUMENT
    );

    // As it should be: under the name and the kind that were passed.
    let read = owner
        .call("readFile", json!([notes, "说明.txt", "text/plain"]))
        .await;
    assert_eq!(
        read,
        json!({
            "name": "说明.txt",
            "mimeType": "text/plain",
            "size": 5,
            "dataBase64": crate::text::encode_base64(b"hello"),
        })
    );
    // With nothing passed, the file names itself and is taken for the usual
    // kind; a kind without a slash in it is not one.
    let bare = owner.call("readFile", json!([notes])).await;
    assert_eq!(
        (text(&bare, "name"), text(&bare, "mimeType")),
        ("notes.txt", "application/octet-stream")
    );
    let odd = owner.call("readFile", json!([notes, "", "plain"])).await;
    assert_eq!(
        (text(&odd, "name"), text(&odd, "mimeType")),
        ("notes.txt", "application/octet-stream")
    );
    // A name that is not a string is taken for what it reads as, as `String`
    // read it.
    let untyped = owner.call("readFile", json!([notes, 7])).await;
    assert_eq!(text(&untyped, "name"), "7");

    // What was read goes with a message as it is.
    let group = group_on(&owner, json!({ "name": "Chosen" })).await;
    let sent = owner
        .call("sendMessage", json!([group, "see attached", [read]]))
        .await;
    let attachment = &list(&sent, "group.messages")[0]["attachments"][0];
    assert_eq!(
        (
            text(attachment, "name"),
            text(attachment, "mimeType"),
            attachment["size"].clone()
        ),
        ("说明.txt", "text/plain", json!(5))
    );
}
