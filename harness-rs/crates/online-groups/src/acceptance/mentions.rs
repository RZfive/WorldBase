//! Who a message @-names: the people it reaches, and the Agents a task is
//! handed to.
//!
//! Ports the TypeScript suite's two tests of the mention functions, taken one
//! case at a time, and its scenario of a group staying marked until the person
//! it @-named opens it. What an Agent is handed is this crate's own: the suite
//! only saw it through the answers Agents gave.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Value};
use worldbase_lan::bridge::{event, request};

use super::{
    agent_of, agent_row, at, group_on, has_keys_with, invite_into, list, member_row, message_post,
    named, post, said, said_on, text, view_of,
};
use crate::mentions::{
    online_group_message_mentions, resolve_agent_mentions, resolve_online_group_mentions,
    sanitize_online_group_mentions, strip_redundant_handoff_instructions,
};
use crate::testing::host::{RecordingHost, Reply};
use crate::testing::node::Node;
use crate::testing::Network;
use crate::types::{DelegationStatus, MemberKind, MentionableHuman, Message, MENTION_MAX};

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

/// A roster of people, as the suite's `people` made it.
fn people(entries: &[(&str, &str)]) -> Vec<MentionableHuman> {
    entries
        .iter()
        .map(|(peer_id, peer_name)| MentionableHuman {
            peer_id: peer_id.to_string(),
            peer_name: peer_name.to_string(),
        })
        .collect()
}

/// A message as it was saved, with what the test left out filled in.
fn message(fields: Value) -> Message {
    let mut fields = fields
        .as_object()
        .expect("the fields are an object")
        .clone();
    for (key, value) in [
        ("id", json!("m1")),
        ("groupId", json!("g1")),
        ("attachments", json!([])),
        ("createdAt", json!("2026-11-30T00:00:00.000Z")),
    ] {
        fields.entry(key.to_string()).or_insert(value);
    }
    Message::normalize(&Value::Object(fields)).expect("the message is in shape")
}

/// A message by what it says, as it is on `node`'s copy of the group. Fails
/// the test where it is not there.
#[track_caller]
fn message_on(node: &Node, group: &str, content: &str) -> Message {
    said_on(node, group, content)
}

/// The same, as JSON: what the window reads.
#[track_caller]
fn message_as_read(node: &Node, group: &str, content: &str) -> Value {
    serde_json::to_value(message_on(node, group, content)).expect("the message is written")
}

/// The groups this instance has marked, as the state gives them.
async fn marks_on(node: &Node) -> Vec<String> {
    list(&node.state().await, "mentionGroupIds")
        .iter()
        .map(|group| group.as_str().unwrap_or_default().to_string())
        .collect()
}

/// How often the host was told that `action` happened to `group`, once
/// everything started has finished.
async fn times_told(node: &Node, group: &str, action: &str) -> usize {
    node.settle().await;
    node.host
        .changes()
        .into_iter()
        .filter(|change| {
            at(change, "groupId") == &json!(group) && at(change, "action") == &json!(action)
        })
        .count()
}

fn mention_notifications(node: &Node) -> Vec<Value> {
    node.host
        .notes()
        .into_iter()
        .filter_map(|(name, payload)| (name == event::GROUP_MENTION_RECEIVED).then_some(payload))
        .collect()
}

#[test]
fn a_message_names_the_people_its_text_names_and_never_the_one_who_sent_it() {
    let roster = people(&[
        ("a", "Mac A"),
        ("b", "Mac B"),
        ("c", "Mac B"),
        ("d", "Li Lei"),
    ]);
    let named =
        |content: &str, sender: &str| resolve_online_group_mentions(content, &roster, sender);
    let nobody: Vec<String> = Vec::new();
    assert_eq!(named("@Mac A 请看", "b"), vec!["a"]);
    // The full-width `＠` names as the half-width one does.
    assert_eq!(
        named("＠Li Lei 和 @Mac A：这个谁改的？", "c"),
        vec!["a", "d"]
    );
    // Two people by one name are both named.
    assert_eq!(named("@Mac B 你看一下", "a"), vec!["b", "c"]);
    assert_eq!(named("@Mac A @Mac B 自己也看看", "a"), vec!["b", "c"]);
    assert_eq!(named("@所有人 十点开会", "a"), vec!["b", "c", "d"]);
    assert_eq!(named("@All people 10am", "a"), vec!["b", "c", "d"]);
    // `@所有agent` is for Agents alone, and names no person.
    assert_eq!(named("@所有agent 都来一下", "a"), nobody);
    assert_eq!(named("没有点名", "a"), nobody);
    // An `@` inside a word is a mail address.
    assert_eq!(named("发到 me@example.com", "a"), nobody);
    // A name that is only the start of a longer word is not a name.
    assert_eq!(named("@Mac Abc 你好", "a"), nobody);
    assert_eq!(named("@Mac Z 你好", "a"), nobody);
    // Checked against the TypeScript functions on the same words.
    assert_eq!(named("@mac-a 看看", "b"), nobody);
    assert_eq!(named("@MAC A", "b"), vec!["a"]);
    assert_eq!(named("@所有人", "b"), vec!["a", "c", "d"]);
    assert_eq!(named("@Mac A, @Mac C 看看", "b"), vec!["a"]);
    assert_eq!(named("邮箱 a@b.com 和 @Mac A", "b"), vec!["a"]);
}

#[test]
fn a_list_sent_along_with_a_message_is_cut_to_people_in_the_group_and_the_text_counts_as_well() {
    let members: HashSet<String> = ["a", "b"].into_iter().map(str::to_string).collect();
    let kept = |value: Value| sanitize_online_group_mentions(&value, &members);
    assert_eq!(kept(Value::Null), Vec::<String>::new());
    assert_eq!(kept(json!("a")), Vec::<String>::new());
    assert_eq!(
        kept(json!(["b", "a", "b", "nobody", 7, null])),
        vec!["b", "a"]
    );
    let many: Vec<String> = (0..80).map(|index| format!("p{index}")).collect();
    let everyone: HashSet<String> = many.iter().cloned().collect();
    assert_eq!(
        sanitize_online_group_mentions(&json!(many), &everyone).len(),
        MENTION_MAX
    );

    let me = MentionableHuman {
        peer_id: "a".to_string(),
        peer_name: "Mac A".to_string(),
    };
    let roster = people(&[("a", "Mac A"), ("b", "Mac B")]);
    let names_me = |fields: Value| online_group_message_mentions(&message(fields), &me, &roster);
    assert!(names_me(
        json!({ "senderPeerId": "b", "content": "看这个", "mentionPeerIds": ["a"] })
    ));
    assert!(!names_me(
        json!({ "senderPeerId": "b", "content": "看这个", "mentionPeerIds": ["c"] })
    ));
    // A sender on an older version sends no list that says anything: the text
    // is read as well.
    assert!(names_me(
        json!({ "senderPeerId": "b", "content": "@Mac A 看这个", "mentionPeerIds": [] })
    ));
    assert!(names_me(
        json!({ "senderPeerId": "b", "content": "@Mac B @Mac A 都看看" })
    ));
    assert!(!names_me(
        json!({ "senderPeerId": "b", "content": "@Mac B 你看看" })
    ));
    // Never for a message of one's own, and never from the system.
    assert!(!names_me(
        json!({ "senderPeerId": "a", "content": "@Mac A 自己" })
    ));
    assert!(!names_me(
        json!({ "kind": "system", "senderPeerId": "b", "content": "@Mac A", "mentionPeerIds": ["a"] })
    ));
}

#[tokio::test]
async fn whoever_a_message_names_gets_the_group_marked_until_they_open_it() {
    let network = Network::new();
    let owner = network.node("owner");
    let bob = network.node("bob");
    let cara = network.node("cara");
    for (node, name) in [(&owner, "Mac A"), (&bob, "Mac B"), (&cara, "Mac C")] {
        node.call(
            "saveIdentity",
            json!([{ "displayName": name, "discoveryEnabled": false }]),
        )
        .await;
    }
    let group = group_on(&owner, json!({ "name": "Mentions" })).await;
    invite_into(&owner, &bob, &group, "研发").await;
    invite_into(&owner, &cara, &group, "研发").await;
    for node in [&bob, &cara] {
        node.call("sync", json!([group])).await;
    }
    let mut names: Vec<String> = bob
        .the_group(&group)
        .humans()
        .map(|member| member.peer_name.clone())
        .collect();
    names.sort();
    assert_eq!(names, vec!["Mac A", "Mac B", "Mac C"]);
    let (owner_id, bob_id, cara_id) = (owner.id(), bob.id(), cara.id());

    // Says `content` as `speaker`, and waits until `listener` has it.
    async fn arrive(speaker: &Node, listener: &Node, group: &str, content: &'static str) {
        speaker.call("sendMessage", json!([group, content])).await;
        listener
            .wait_for("the message to arrive", || {
                listener
                    .the_group(group)
                    .messages
                    .iter()
                    .any(|message| message.content == content)
            })
            .await;
    }

    // The sender's own copy names the owner, and so do the copies that arrive.
    let first = bob
        .call("sendMessage", json!([group, "@Mac A 请看下这个"]))
        .await;
    assert_eq!(at(&first, "deliveryErrors"), &json!([]));
    assert_eq!(
        at(
            &said(at(&first, "group"), "@Mac A 请看下这个"),
            "mentionPeerIds"
        ),
        &json!([owner_id])
    );
    for node in [&owner, &cara] {
        node.wait_for("the message to arrive", || {
            node.the_group(&group)
                .messages
                .iter()
                .any(|message| message.content == "@Mac A 请看下这个")
        })
        .await;
        assert_eq!(
            at(
                &message_as_read(node, &group, "@Mac A 请看下这个"),
                "mentionPeerIds"
            ),
            &json!([owner_id])
        );
    }
    assert_eq!(marks_on(&owner).await, vec![group.clone()]);
    assert_eq!(marks_on(&cara).await, Vec::<String>::new());
    assert_eq!(times_told(&owner, &group, "mentioned").await, 1);
    let notification = json!({ "groupId": group, "groupName": "Mentions" });
    assert_eq!(mention_notifications(&owner), vec![notification.clone()]);
    assert!(mention_notifications(&bob).is_empty());
    assert!(mention_notifications(&cara).is_empty());
    // Nothing else about this group was folded into that first word of it.
    assert_eq!(
        owner
            .host
            .changes()
            .into_iter()
            .filter(|change| at(change, "groupId") == &json!(group))
            .map(|change| at(&change, "action").clone())
            .collect::<Vec<_>>(),
        vec![json!("mentioned")]
    );

    // Already marked: the second message adds no mark, and no word of one.
    arrive(&bob, &owner, &group, "@Mac A 再看一个").await;
    assert_eq!(marks_on(&owner).await, vec![group.clone()]);
    assert_eq!(times_told(&owner, &group, "mentioned").await, 1);
    assert_eq!(mention_notifications(&owner), vec![notification.clone()]);

    // Opened: the mark goes, and one word is said of that.
    owner.call("setViewedGroup", json!([group])).await;
    assert_eq!(marks_on(&owner).await, Vec::<String>::new());
    assert_eq!(times_told(&owner, &group, "mention-seen").await, 1);
    // While it is open, a name in it needs no mark.
    arrive(&bob, &owner, &group, "@Mac A 正开着这个群").await;
    assert_eq!(marks_on(&owner).await, Vec::<String>::new());
    assert_eq!(times_told(&owner, &group, "mentioned").await, 1);
    assert_eq!(mention_notifications(&owner), vec![notification.clone()]);
    owner.call("setViewedGroup", json!([Value::Null])).await;

    // Somebody else who is named gets the mark; `@所有agent` and a message
    // that names nobody give none.
    arrive(&cara, &owner, &group, "@Mac B 这个你看").await;
    arrive(&cara, &owner, &group, "@所有agent 都来一下").await;
    arrive(&cara, &owner, &group, "没有人被点名").await;
    assert_eq!(marks_on(&owner).await, Vec::<String>::new());
    assert_eq!(
        at(
            &message_as_read(&owner, &group, "@Mac B 这个你看"),
            "mentionPeerIds"
        ),
        &json!([bob_id])
    );
    assert!(message_on(&owner, &group, "@所有agent 都来一下")
        .mention_peer_ids
        .is_none());
    assert!(message_on(&owner, &group, "没有人被点名")
        .mention_peer_ids
        .is_none());
    assert_eq!(marks_on(&bob).await, vec![group.clone()]);
    assert_eq!(times_told(&bob, &group, "mentioned").await, 1);
    bob.call("setViewedGroup", json!([group])).await;
    assert_eq!(marks_on(&bob).await, Vec::<String>::new());
    bob.call("setViewedGroup", json!([Value::Null])).await;

    // Away when it was said: the mark comes with the message, when the group
    // is read again. Reading it again after that says nothing more.
    owner.channel.go_offline();
    let missed = bob
        .call("sendMessage", json!([group, "@Mac A 你不在的时候发的"]))
        .await;
    let errors = at(&missed, "deliveryErrors")
        .as_array()
        .expect("a list of errors");
    assert_eq!(errors.len(), 1, "{missed}");
    assert!(
        errors[0]
            .as_str()
            .is_some_and(|error| error.starts_with(&format!("{owner_id}: "))),
        "{missed}"
    );
    assert!(!message_on(&owner, &group, "@Mac A 正开着这个群")
        .content
        .is_empty());
    assert!(owner
        .the_group(&group)
        .messages
        .iter()
        .all(|message| message.content != "@Mac A 你不在的时候发的"));
    owner.channel.come_online();
    owner.call("sync", json!([group])).await;
    assert_eq!(
        at(
            &message_as_read(&owner, &group, "@Mac A 你不在的时候发的"),
            "mentionPeerIds"
        ),
        &json!([owner_id])
    );
    assert_eq!(marks_on(&owner).await, vec![group.clone()]);
    assert_eq!(times_told(&owner, &group, "mentioned").await, 2);
    owner.call("sync", json!([group])).await;
    assert_eq!(times_told(&owner, &group, "mentioned").await, 2);
    assert_eq!(mention_notifications(&owner), vec![notification.clone(); 2]);
    owner.call("setViewedGroup", json!([group])).await;
    owner.call("setViewedGroup", json!([Value::Null])).await;

    // A list sent along is cut to people in the group; the text still counts.
    let token = bob.the_group(&group).access_token;
    // Says `content` in the group as Bob would have it written, to see what is
    // made of the fields `extra` adds.
    async fn post_as_bob(
        bob: &Node,
        owner: &Node,
        group: &str,
        token: &str,
        bob_id: &str,
        content: &str,
        extra: Value,
    ) -> (u16, Value) {
        let body = message_post(group, bob_id, "Mac B", content, extra, json!([]));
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
    let posted = post_as_bob(
        &bob,
        &owner,
        &group,
        &token,
        &bob_id,
        "@Mac A 带了一份名单",
        json!({ "mentionPeerIds": ["nobody", cara_id] }),
    )
    .await;
    assert_eq!(posted.0, 200, "{}", posted.1);
    assert_eq!(
        at(
            &message_as_read(&owner, &group, "@Mac A 带了一份名单"),
            "mentionPeerIds"
        ),
        &json!([cara_id])
    );
    assert_eq!(marks_on(&owner).await, vec![group.clone()]);
    // The list names Cara, but she was not sent this one: it reached the
    // owner alone.
    assert_eq!(marks_on(&cara).await, Vec::<String>::new());
    owner.call("setViewedGroup", json!([group])).await;
    owner.call("setViewedGroup", json!([Value::Null])).await;

    // From an older version: no list at all, and the text is read.
    let older = post_as_bob(
        &bob,
        &owner,
        &group,
        &token,
        &bob_id,
        "@Mac A 旧版本发的",
        json!({}),
    )
    .await;
    assert_eq!(older.0, 200, "{}", older.1);
    // What the sender's own row says of it is put on the message, as for any
    // other: an older version sends no list, but it is still in the roster.
    has_keys_with(
        &message_as_read(&owner, &group, "@Mac A 旧版本发的"),
        MESSAGE_KEYS,
        &["senderAvatar", "senderBackground", "senderTags"],
    );
    assert_eq!(marks_on(&owner).await, vec![group.clone()]);
    owner.call("setViewedGroup", json!([Value::Null])).await;

    // Two people by one name are both marked, from the sender's list and from
    // the text alike.
    cara.call("saveIdentity", json!([{ "displayName": "Mac B" }]))
        .await;
    owner
        .wait_for("Cara's new name on the owner's copy", || {
            member_row(&owner, &group, &cara_id).peer_name == "Mac B"
        })
        .await;
    owner
        .call("sendMessage", json!([group, "@Mac B 你们俩谁有空？"]))
        .await;
    for node in [&bob, &cara] {
        node.wait_for("the message", || {
            node.the_group(&group)
                .messages
                .iter()
                .any(|message| message.content == "@Mac B 你们俩谁有空？")
        })
        .await;
        assert_eq!(marks_on(node).await, vec![group.clone()]);
    }
    let sent = said(&view_of(&owner, &group).await, "@Mac B 你们俩谁有空？");
    assert_eq!(at(&sent, "mentionPeerIds"), &json!([bob_id, cara_id]));
}

#[tokio::test]
async fn what_an_agent_is_handed_is_the_message_without_the_names_and_without_words_about_who_to_be(
) {
    let network = Network::new();
    let known = [
        ("agent_ana", "Ana"),
        ("agent_analyst", "Analyst"),
        ("agent_b", "Analyst B"),
    ];
    let owner = network.node_with("owner", Arc::new(RecordingHost::with_agents(&known)));
    let group = group_on(&owner, json!({ "name": "Handed" })).await;
    for agent in ["agent_ana", "agent_analyst", "agent_b"] {
        owner.call("addAgent", json!([group, agent])).await;
    }
    let stored = owner.the_group(&group);
    let id = |agent: &str| agent_row(&stored, agent).id.clone();
    let (ana, analyst, b) = (id("agent_ana"), id("agent_analyst"), id("agent_b"));
    let handed = |content: &str| {
        let (targets, task) = resolve_agent_mentions(content, &stored);
        let mut ids: Vec<String> = targets.into_iter().map(|target| target.id).collect();
        ids.sort();
        (ids, task)
    };
    let nobody: Vec<String> = Vec::new();
    // A name is taken out of the task, with what follows it up to the task.
    assert_eq!(
        handed("@Analyst B Summarize the launch risks"),
        (vec![b.clone()], "Summarize the launch risks".to_string())
    );
    assert_eq!(
        handed("@Ana first"),
        (vec![ana.clone()], "first".to_string())
    );
    assert_eq!(
        handed("@AnalystB check"),
        (vec![b.clone()], "check".to_string())
    );
    // The longest name that fits wins: `@Analyst Bx` is `Analyst`, then a word.
    assert_eq!(
        handed("@Analyst Bx do it"),
        (vec![analyst.clone()], "Bx do it".to_string())
    );
    // A name on its own is the whole task.
    assert_eq!(
        handed("@Analyst B"),
        (vec![b.clone()], "@Analyst B".to_string())
    );
    // Words that name every Agent at once; `@allpeople` is for people only.
    let everyone = vec![ana.clone(), analyst.clone(), b.clone()];
    assert_eq!(
        handed("@all report"),
        (everyone.clone(), "report".to_string())
    );
    assert_eq!(
        handed("@所有agent 都来一下"),
        (everyone.clone(), "都来一下".to_string())
    );
    assert_eq!(handed("@全组 都来"), (everyone.clone(), "都来".to_string()));
    assert_eq!(handed("@allpeople 都来"), (nobody.clone(), String::new()));
    // `@所有人` names people and nothing else, and no `@` names nobody.
    assert_eq!(handed("@所有人 十点开会"), (nobody.clone(), String::new()));
    assert_eq!(handed("没有点名"), (nobody.clone(), String::new()));
    assert_eq!(
        handed("发到 me@example.com"),
        (nobody.clone(), String::new())
    );
    assert_eq!(handed("HI@Analyst B x"), (nobody.clone(), String::new()));
    assert_eq!(handed("x@Analyst B y"), (nobody.clone(), String::new()));
    // Brackets and punctuation around a name, and any case, name the same:
    // they are taken out of the name as it is compared, not out of the task.
    assert_eq!(
        handed("【@Analyst B】，check"),
        (vec![b.clone()], "【 】，check".to_string())
    );
    assert_eq!(
        handed("@ANALYST b: check"),
        (vec![b.clone()], "check".to_string())
    );
    assert_eq!(
        handed("@AnalystB check"),
        (vec![b.clone()], "check".to_string())
    );
    assert_eq!(
        handed("@Analyst B\n\n整理发布风险"),
        (vec![b.clone()], "整理发布风险".to_string())
    );
    assert_eq!(
        handed("@Analyst B 请接手：整理发布风险"),
        (vec![b.clone()], "请接手：整理发布风险".to_string())
    );
    assert_eq!(
        handed("@Analyst B 请你以资深风险专家的身份回复一句问候。整理发布风险"),
        (vec![b.clone()], "整理发布风险".to_string())
    );
    assert_eq!(
        handed("@Analyst B 请以产品专家身份介绍一下自己"),
        (vec![b.clone()], "请以产品专家身份介绍一下自己".to_string())
    );
    // Two Agents named in one message, in the order the text has them.
    let (both, task) = handed("@Analyst B @Analyst 再看看");
    let mut both = both;
    both.sort();
    assert_eq!(both, vec![analyst.clone(), b.clone()]);
    assert_eq!(task, "再看看");
}

/// Checked against `stripRedundantHandoffInstructions` on the same words: the
/// instruction is taken out only where it ends with a full stop, because
/// until one comes it runs to the end of the line, task included.
#[test]
fn an_instruction_about_who_to_be_is_only_taken_out_where_it_ends_in_a_full_stop() {
    let stripped = |text: &str| strip_redundant_handoff_instructions(text);
    assert_eq!(
        stripped("请你以资深风险专家的身份回复一句问候。整理发布风险"),
        "整理发布风险"
    );
    assert_eq!(stripped("请以产品专家身份介绍一下自己"), "");
    assert_eq!(stripped("整理发布风险"), "整理发布风险");
    assert_eq!(stripped("回复一句问候\n整理发布风险"), "整理发布风险");
    assert_eq!(stripped("由你本人发言，谢谢。整理一下"), "整理一下");
    assert_eq!(stripped("验收标准：问候。整理一下"), "整理一下");
    // Without the full stop it takes the rest of the line with it, so nothing
    // is left and the task is handed over as it was written.
    assert_eq!(
        stripped("请你以资深风险专家的身份回复一句问候  整理发布风险"),
        ""
    );
}

#[tokio::test]
async fn a_message_hands_one_task_to_each_agent_it_names_and_a_repeat_of_it_hands_over_nothing_new()
{
    let network = Network::new();
    let known = [("agent_a", "Planner A"), ("agent_b", "Analyst B")];
    let owner = network.node_with("owner", Arc::new(RecordingHost::with_agents(&known)));
    let member = network.node_with("member", Arc::new(RecordingHost::with_agents(&known)));
    let group = group_on(&owner, json!({ "name": "Once" })).await;
    invite_into(&owner, &member, &group, "研发").await;
    owner.call("addAgent", json!([group, "agent_a"])).await;
    member.call("addAgent", json!([group, "agent_b"])).await;
    let (owner_id, member_id) = (owner.id(), member.id());
    owner
        .wait_for("the member's Agent on the owner's copy", || {
            owner
                .the_group(&group)
                .members
                .iter()
                .any(|row| row.peer_id == member_id && row.kind == crate::types::MemberKind::Agent)
        })
        .await;
    let mine = agent_of(&owner, &group, &owner_id, "agent_a");
    let theirs = agent_of(&owner, &group, &member_id, "agent_b");
    assert!(tasks(&owner, &group, "nobody").is_empty());

    // Both Agents named in one message: a task for each, with both names
    // taken out.
    say(&owner, &group, "@Planner A plan, @Analyst B analyse").await;
    owner
        .wait_for("both hand-overs", || {
            owner.the_group(&group).delegations.len() == 2
        })
        .await;
    // The names come out and what is left is not tidied: the comma keeps
    // the space on either side of the name that stood between.
    assert_eq!(tasks(&owner, &group, &mine.id), ["plan,  analyse"]);
    assert_eq!(tasks(&owner, &group, &theirs.id), ["plan,  analyse"]);
    // The owner's own is run at once (and, nobody answering, said nothing);
    // the member's waits.
    owner
        .wait_for("the owner's task to be closed", || {
            owner
                .the_group(&group)
                .delegations
                .iter()
                .filter(|delegation| delegation.to_agent_member_id == mine.id)
                .all(|delegation| {
                    delegation.status == DelegationStatus::Failed
                        && delegation.error.as_deref() == Some(crate::messages::AGENT_NO_RESULT)
                })
        })
        .await;
    member
        .wait_for("the task waiting on the member's copy", || {
            member
                .the_group(&group)
                .delegations
                .iter()
                .any(|delegation| {
                    delegation.to_agent_member_id == theirs.id
                        && delegation.status == DelegationStatus::PendingOwnerApproval
                })
        })
        .await;

    // The same ask again is taken to be the task already waiting, and so is
    // one that says less than what is: the waiting task's words contain it.
    say(&owner, &group, "@Analyst B analyse").await;
    owner.settle().await;
    assert_eq!(tasks(&owner, &group, &theirs.id).len(), 1);

    // Other words are a new task.
    say(&owner, &group, "@Analyst B analyse it now").await;
    owner
        .wait_for("the differently worded task", || {
            tasks(&owner, &group, &theirs.id).len() == 2
        })
        .await;
    member
        .wait_for("it on the member's copy", || {
            tasks(&member, &group, &theirs.id).len() == 2
        })
        .await;
    // And one that says more than a task that is waiting, and contains it
    // whole, is that task again.
    say(&owner, &group, "@Analyst B please analyse it now quickly").await;
    owner.settle().await;
    assert_eq!(tasks(&owner, &group, &theirs.id).len(), 2);

    say(&owner, &group, "@Analyst B look at the risks instead").await;
    owner
        .wait_for("the third task", || {
            tasks(&owner, &group, &theirs.id).len() == 3
        })
        .await;
    member
        .wait_for("it on the member's copy", || {
            tasks(&member, &group, &theirs.id).len() == 3
        })
        .await;
    assert!(tasks(&member, &group, &theirs.id).contains(&"look at the risks instead".to_string()));
    // The other Agent was named by the first message only.
    assert_eq!(tasks(&owner, &group, &mine.id).len(), 1);
}

#[tokio::test]
async fn agents_that_go_by_one_name_are_all_named_by_it_and_each_one_by_its_owner() {
    let network = Network::new();
    let known = [("agent_twin", "Twin"), ("agent_a", "Planner")];
    let owner = network.node_with("owner", Arc::new(RecordingHost::with_agents(&known)));
    let member = network.node_with("member", Arc::new(RecordingHost::with_agents(&known)));
    named(&owner, "Mac A").await;
    named(&member, "Mac B").await;
    let group = group_on(&owner, json!({ "name": "Twins" })).await;
    invite_into(&owner, &member, &group, "研发").await;
    // Each puts in an Agent that goes by the name it has on its machine, as a
    // window that cannot give a name sends it. Nothing tells the two apart
    // but whose they are.
    owner.call("addAgent", json!([group, "agent_twin"])).await;
    member.call("addAgent", json!([group, "agent_twin"])).await;
    owner.call("addAgent", json!([group, "agent_a"])).await;
    let (owner_id, member_id) = (owner.id(), member.id());
    let agents_known = |node: &Node| {
        node.the_group(&group)
            .members
            .iter()
            .filter(|row| row.kind == MemberKind::Agent)
            .count()
            == 3
    };
    owner
        .wait_for("every Agent on the owner's copy", || agents_known(&owner))
        .await;
    member
        .wait_for("every Agent on the member's copy", || agents_known(&member))
        .await;
    let stored = owner.the_group(&group);
    let mine = agent_of(&owner, &group, &owner_id, "agent_twin");
    let theirs = agent_of(&owner, &group, &member_id, "agent_twin");
    let planner = agent_of(&owner, &group, &owner_id, "agent_a");
    let who = |id: &str| match id {
        _ if id == mine.id => "mine",
        _ if id == theirs.id => "theirs",
        _ if id == planner.id => "planner",
        _ => "somebody else",
    };
    let named_by = |content: &str| {
        let (targets, task) = resolve_agent_mentions(content, &stored);
        let named: Vec<&str> = targets.iter().map(|target| who(&target.id)).collect();
        (named, task)
    };

    // The name alone is both: the text cannot say which, so leaving one out
    // would be a guess. In the order the roster has them.
    assert_eq!(
        named_by("@Twin 看看"),
        (vec!["mine", "theirs"], "看看".to_string())
    );
    // Each is named alone by its owner, whatever the bracket and the case,
    // and the bracket that says whose it is does not get into the task.
    assert_eq!(
        named_by("@Twin（Mac B）看看"),
        (vec!["theirs"], "看看".to_string())
    );
    assert_eq!(
        named_by("@Twin(Mac A)，看看"),
        (vec!["mine"], "看看".to_string())
    );
    assert_eq!(
        named_by("@twin (mac a) 看看"),
        (vec!["mine"], "看看".to_string())
    );
    assert_eq!(
        named_by("@Twin（Mac A）"),
        (vec!["mine"], "@Twin（Mac A）".to_string())
    );
    // A bracket that names the owner of neither says whose it is not, and so
    // names them both: what is left of the name is the name alone.
    assert_eq!(
        named_by("@Twin（Nobody）看看"),
        (vec!["mine", "theirs"], "（Nobody）看看".to_string())
    );
    // A name it only begins is another word, and names nobody.
    assert_eq!(named_by("@Twins 看看"), (vec![], String::new()));
    // Among others named in one message.
    assert_eq!(
        named_by("@Planner 计划，@Twin（Mac B）看看"),
        (vec!["theirs", "planner"], "计划， 看看".to_string())
    );

    // A person's message names both: a task for each. The owner's own runs at
    // once; the member's waits for them.
    say(&owner, &group, "@Twin 看看这个").await;
    owner
        .wait_for("both hand-overs", || {
            owner.the_group(&group).delegations.len() == 2
        })
        .await;
    assert_eq!(tasks(&owner, &group, &mine.id), ["看看这个"]);
    assert_eq!(tasks(&owner, &group, &theirs.id), ["看看这个"]);
    owner
        .wait_for("the owner's task to be closed", || {
            owner
                .the_group(&group)
                .delegations
                .iter()
                .filter(|delegation| delegation.to_agent_member_id == mine.id)
                .all(|delegation| delegation.status == DelegationStatus::Failed)
        })
        .await;
    member
        .wait_for("the task waiting on the member's copy", || {
            member
                .the_group(&group)
                .delegations
                .iter()
                .any(|delegation| {
                    delegation.to_agent_member_id == theirs.id
                        && delegation.status == DelegationStatus::PendingOwnerApproval
                })
        })
        .await;

    // The member's Twin answers, and names its own name: that is the other
    // one, not itself, and it is told so before it runs.
    member
        .host
        .answers(vec![Reply::Text("@Twin 再看看".to_string())]);
    let theirs_here = theirs.id.clone();
    member
        .call(
            "runAgentMessage",
            json!([group, theirs_here, "说说你的看法"]),
        )
        .await;
    owner
        .wait_for("the hand-over to the owner's Twin", || {
            owner
                .the_group(&group)
                .delegations
                .iter()
                .any(|delegation| {
                    delegation.from_peer_id == member_id && delegation.to_agent_member_id == mine.id
                })
        })
        .await;
    owner.settle().await;
    let handed_on = owner
        .the_group(&group)
        .delegations
        .into_iter()
        .filter(|delegation| delegation.from_peer_id == member_id)
        .collect::<Vec<_>>();
    assert_eq!(handed_on.len(), 1);
    assert_eq!(handed_on[0].from_agent_id.as_deref(), Some("agent_twin"));
    assert_eq!(handed_on[0].from_agent_name.as_deref(), Some("Twin"));
    assert_eq!(handed_on[0].to_agent_member_id, mine.id);
    assert_eq!(handed_on[0].to_agent_name, "Twin");
    assert_eq!(handed_on[0].task, "再看看");
    assert_eq!(handed_on[0].status, DelegationStatus::PendingOwnerApproval);
    // Whoever gave the task is left out, and nothing else was handed over.
    assert_eq!(tasks(&owner, &group, &theirs.id), ["看看这个"]);
    assert_eq!(tasks(&owner, &group, &mine.id), ["看看这个", "再看看"]);
    assert_eq!(tasks(&owner, &group, &planner.id).len(), 0);
    // What the member's Twin was told: its own name, the two rows that go by
    // it with how to name each alone, and the other Agent's row without that.
    let ran = member.host.asked(request::RUN_AGENT);
    assert_eq!(ran.len(), 1);
    let context = text(&ran[0], "context");
    assert!(context.contains(&format!(
        "你是本群里的 Agent「Twin」（agentMemberId: {}），你的主人（所有者）是「Mac B」。",
        theirs.id
    )));
    for line in [
        format!(
            "- @Twin（agentMemberId: {}，所有者：Mac A，角色说明：Twin description）；它和群里另一个 Agent 同名，只交给它一个时要写 @Twin（Mac A）",
            mine.id
        ),
        format!(
            "- @Twin（agentMemberId: {}，所有者：Mac B，角色说明：Twin description）；它和群里另一个 Agent 同名，只交给它一个时要写 @Twin（Mac B）",
            theirs.id
        ),
        format!(
            "- @Planner（agentMemberId: {}，所有者：Mac A，角色说明：Planner description）\n",
            planner.id
        ),
    ] {
        assert!(context.contains(&line), "not told:\n{line}\nin:\n{context}");
    }

    // The owner's Twin answers in its turn, and names the member's alone by
    // its owner: the member's copy gets that one task, and nobody else does.
    owner
        .host
        .answers(vec![Reply::Text("@Twin（Mac B）再看看吧".to_string())]);
    let mine_here = mine.id.clone();
    owner
        .call("runAgentMessage", json!([group, mine_here, "也说说"]))
        .await;
    member
        .wait_for("it on the member's copy", || {
            tasks(&member, &group, &theirs.id).len() == 2
        })
        .await;
    assert_eq!(tasks(&member, &group, &theirs.id), ["看看这个", "再看看吧"]);
    owner.settle().await;
    assert_eq!(tasks(&owner, &group, &mine.id), ["看看这个", "再看看"]);
    assert_eq!(tasks(&owner, &group, &theirs.id), ["看看这个", "再看看吧"]);
}

/// The tasks handed to the Agent whose row is `target`, in the order they were
/// handed over.
fn tasks(node: &Node, group: &str, target: &str) -> Vec<String> {
    node.the_group(group)
        .delegations
        .iter()
        .filter(|delegation| delegation.to_agent_member_id == target)
        .map(|delegation| delegation.task.clone())
        .collect()
}

/// Says something in a group as its owner, sure that it reached everybody.
async fn say(owner: &Node, group: &str, content: &str) {
    let sent = owner.call("sendMessage", json!([group, content])).await;
    assert_eq!(at(&sent, "deliveryErrors"), &json!([]), "{sent}");
}
