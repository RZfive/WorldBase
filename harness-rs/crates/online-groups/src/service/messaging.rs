//! Messages and the files sent with them; the roster as the other instances
//! hear of it; and what anybody may read off a group.
//!
//! A group is a copy on every member's machine. What each copy says is
//! checked against who said it: a message is stored under the name the
//! sender's row has here, never under the name the message claims, and a
//! roster row only ever changes the row of whoever sent it.

use std::sync::Arc;

use serde_json::{json, Value};

use super::{
    encode_uri_component,
    groups::human_row,
    public_group_summaries, spawn,
    transport::{check_address, remote},
    Shared,
};
use crate::error::{code, GroupError, GroupResult};
use crate::mentions::{member_called, normalize_mention_token, sanitize_online_group_mentions};
use crate::messages::{self as msg, to_peer};
use crate::normalize::{normalize_avatar, normalize_background, normalize_tags};
use crate::service::groups::{mentioned_peers, CarriedFile, PreparedAttachment};
use crate::text::{
    cut, decode_base64, earlier, encode_base64, non_negative_count, now_iso, random_uuid,
    sanitize_str, sanitize_text, sha256_hex, trim, truthy, within_clock,
};
use crate::types::*;

/// What another instance is told when it asks for something it may not have.
pub(crate) fn refused(message: impl Into<String>) -> GroupError {
    GroupError::new(code::REFUSED, message)
}

/// A text field as it is kept, or something else when it is empty.
pub(crate) fn text_or(value: Option<&Value>, limit: usize, fallback: &str) -> String {
    let text = sanitize_text(value.unwrap_or(&Value::Null), limit);
    if text.is_empty() {
        fallback.to_string()
    } else {
        text
    }
}

impl Shared {
    /// Which groups this instance shows the network, and who it is. Asked
    /// for over the channel by anybody: the answer says nothing that the
    /// person has not chosen to show.
    pub(crate) fn public_profile(&self) -> GroupResult<Value> {
        let (identity, groups) = self.with_state(|state| {
            (
                state.identity.clone(),
                public_group_summaries(&state.identity, &state.store),
            )
        });
        Ok(json!({
            "instanceId": identity.instance_id,
            "displayName": identity.display_name,
            // A person's role is not offered to the whole network.
            "role": "",
            "avatar": identity.avatar,
            "background": identity.background,
            "tags": identity.tags,
            "groups": groups,
        }))
    }

    /// The whole group as this instance has it, for a member who is behind.
    ///
    /// The token is the whole group's and says nothing about who holds it, so
    /// it is not enough: whoever asks also has to be in the group, or be the
    /// group's owner. Somebody who was taken out keeps the token they had.
    pub(crate) fn group_snapshot(
        &self,
        group_id: &str,
        access_token: &str,
        actor: &str,
    ) -> GroupResult<Value> {
        let group = self.require_member_token(group_id, access_token, actor)?;
        Ok(json!({ "group": group.view(), "serverTime": now_iso() }))
    }

    /// When this instance's own row was taken out of the group and the owner
    /// says so, for a copy asked for: see `routes::answer_snapshot`. The
    /// token has to be the group's and has to be answered as it always is
    /// otherwise, and only the group's owner speaks for itself: no member's
    /// copy says anybody is out of a group.
    pub(crate) fn removal_answered(
        &self,
        group_id: &str,
        access_token: &str,
        actor: &str,
    ) -> Option<String> {
        let group = self.require_token(group_id, access_token).ok()?;
        if group.owner_peer_id != self.instance_id {
            return None;
        }
        if group.owner_peer_id == actor || group.human_of(actor).is_some() {
            return None;
        }
        group.removal_of(actor).map(str::to_string)
    }

    /// The credential an invitation is signed with, for an admin's copy that
    /// has not been given it yet.
    pub(crate) fn invite_token_request(
        &self,
        group_id: &str,
        access_token: &str,
        actor: &str,
    ) -> GroupResult<Value> {
        let group = self.require_token(group_id, access_token)?;
        if group.owner_peer_id != actor && !is_admin(&group, actor) {
            return Err(refused(to_peer::INVITE_TOKEN_ADMINS_ONLY));
        }
        if group.invite_token.is_empty() {
            return Err(refused(to_peer::INVITE_TOKEN_NOT_SYNCED));
        }
        Ok(json!({ "inviteToken": group.invite_token }))
    }

    /// The owner or an admin changed what the group says of itself.
    pub(crate) fn incoming_group_settings(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        if group.owner_peer_id != actor && !is_admin(&group, actor) {
            return Err(refused(to_peer::SETTINGS_DECIDER_ONLY));
        }
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::SETTINGS_PAYLOAD));
        };
        let name = sanitize_text(value.get("name").unwrap_or(&Value::Null), 80);
        if name.is_empty() {
            return Err(refused(msg::GROUP_NAME_REQUIRED));
        }
        group.name = name;
        let icon = sanitize_text(value.get("icon").unwrap_or(&Value::Null), 16);
        group.icon = Some(if icon.is_empty() {
            defaults::GROUP_ICON.to_string()
        } else {
            icon
        });
        group.description = sanitize_text(value.get("description").unwrap_or(&Value::Null), 1000);
        // Who may join is the owner's call. An admin's edit carries the
        // policy it knows about, which may be older than the owner's choice.
        if group.owner_peer_id == actor {
            if let Some(policy) = value
                .get("joinPolicy")
                .and_then(Value::as_str)
                .and_then(JoinPolicy::parse)
            {
                group.join_policy = policy;
            }
        }
        // When the edit was made is the sender's to say. One further ahead of
        // this machine's clock than a clock may be wrong is this moment
        // instead: kept as it came, it would go on counting as the newest
        // edit here, and every real one made after it as the older.
        group.settings_updated_at =
            within_clock(&text_or(value.get("settingsUpdatedAt"), 80, &now_iso()));
        let saved = self.persist(&group)?;
        self.emit("group-updated", Some(&saved.id));
        Ok(saved.view())
    }

    /// The owner changed somebody's role, and told everyone.
    pub(crate) fn incoming_access_role(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        if group.owner_peer_id != actor {
            return Err(refused(msg::OWNER_SETS_ADMINS));
        }
        let peer_id = sanitize_text(payload.get("memberPeerId").unwrap_or(&Value::Null), 120);
        let is_the_member =
            |member: &Member| member.kind == MemberKind::Human && member.peer_id == peer_id;
        let Some(member) = group.members.iter().find(|member| is_the_member(member)) else {
            return Err(refused(msg::MEMBER_NOT_IN_GROUP));
        };
        if peer_id == group.owner_peer_id {
            return Err(refused(msg::MEMBER_NOT_IN_GROUP));
        }
        let next = match payload.get("accessRole").and_then(Value::as_str) {
            Some("admin") => AccessRole::Admin,
            _ => AccessRole::Member,
        };
        let changed_at = text_or(payload.get("updatedAt"), 80, &now_iso());
        // A role heard of already is not changed again: this copy may have
        // the newer word, and a late message must not take it back.
        if member.role_updated_at.as_deref().unwrap_or("") >= changed_at.as_str() {
            return Ok(group.view());
        }
        let Some(member) = group
            .members
            .iter_mut()
            .find(|member| is_the_member(member))
        else {
            return Err(GroupError::internal(
                "the member left while its role was being changed",
            ));
        };
        member.access_role = next;
        member.role_updated_at = Some(changed_at.clone());
        member.updated_at = changed_at;
        // What a demotion takes away from the demoted instance, and from
        // every other copy, follows from the record in `persist`.
        let saved = self.persist(&group)?;
        self.emit("member-updated", Some(&saved.id));
        Ok(saved.view())
    }

    /// Says something in a group, with any files, and tells the rest of the
    /// group.
    pub(crate) async fn send_message(
        self: &Arc<Self>,
        group_id: &str,
        content: &str,
        files: &[Value],
        metadata: Option<&Value>,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        let text = sanitize_text(&Value::String(content.to_string()), MAX_MESSAGE_CHARS);
        if text.is_empty() && files.is_empty() {
            return Err(GroupError::invalid(msg::MESSAGE_EMPTY));
        }
        let identity = self.identity();
        let Some(self_member) = group.human_of(&identity.instance_id) else {
            return Err(GroupError::forbidden(msg::NOT_A_MEMBER));
        };
        let (sender_role, sender_avatar, sender_background, sender_tags) = (
            self_member.role.clone(),
            self_member.avatar.clone(),
            self_member.background,
            self_member.tags.clone(),
        );
        let prepared = self.prepare_attachments(&group.id, files)?;
        let id = metadata
            .and_then(|v| v.get("messageId"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 120)
            .map(str::to_string)
            .unwrap_or_else(random_uuid);
        if group.messages.iter().any(|m| m.id == id) {
            return Err(GroupError::invalid("Message id already exists."));
        }
        let reply_to = metadata
            .and_then(|v| v.get("replyTo"))
            .and_then(Value::as_str)
            .filter(|id| group.messages.iter().any(|m| m.id == *id))
            .map(str::to_string);
        let message = Message {
            reactions: Vec::new(),
            receipts: self
                .member_peers(&group)
                .into_iter()
                .map(|(peer_id, _)| MessageReceipt {
                    peer_id,
                    status: "pending".into(),
                    updated_at: now_iso(),
                    error: None,
                })
                .collect(),
            reply_to,
            id,
            group_id: group.id.clone(),
            sender_peer_id: identity.instance_id.clone(),
            sender_name: identity.display_name.clone(),
            sender_role,
            sender_avatar: Some(sender_avatar),
            sender_background: Some(sender_background),
            sender_tags: Some(sender_tags),
            kind: MessageKind::Human,
            content: text.clone(),
            attachments: prepared.iter().map(|item| item.metadata.clone()).collect(),
            created_at: now_iso(),
            delegation_id: None,
            mention_peer_ids: mentioned_peers(&text, &group, &identity.instance_id),
        };
        group.messages = merge_messages(&group.messages, std::slice::from_ref(&message));
        let saved = self.persist(&group)?;
        self.emit("message", Some(&saved.id));
        // A multi-megabyte blob sent to every device can exhaust a relay's
        // entire burst allowance for one message. Keep the original on its
        // sender. Other members can pull and verify it on first access.
        // Small attachments, LAN groups and hosted groups stay self-contained.
        let relay = !group.hosted && self.channel().is_some_and(|ch| ch.is_connect());
        let carried: Vec<CarriedFile> = prepared
            .iter()
            .filter(|item| !relay || item.metadata.size <= 64 * 1024)
            .map(PreparedAttachment::carried)
            .collect();
        let delivery_errors = self.broadcast_message(&saved, &message, &carried).await;
        // Not waited for: the message is sent whether or not an Agent can be
        // asked to take it on.
        let message_id = message.id.clone();
        spawn(Arc::clone(self).route_mention_delegations(saved.id.clone(), message, None));
        Ok(
            json!({ "group": self.require_group(group_id)?.view(), "messageId": message_id,
            "deliveryErrors": delivery_errors }),
        )
    }

    /// Fetches the file of a message for the window. This instance keeps a
    /// copy of everything it was sent; what it was not, it asks the sender
    /// for and keeps that too.
    pub(crate) async fn read_attachment(
        self: &Arc<Self>,
        group_id: &str,
        attachment_id: &str,
    ) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        // Which file the id stands for is said by the first message to list
        // it: see `attachment_owner`.
        let Some((_, attachment)) = attachment_owner(&group, attachment_id) else {
            return Err(GroupError::not_found(msg::ATTACHMENT_NOT_FOUND));
        };
        // A file is kept under its id alone, and the id is there for anybody
        // in the group to write to: another message may have been made to
        // carry the same id, or the file on disk changed. So a cached copy
        // counts only if it is the file the message lists; one that is not is
        // no copy at all, and the file is asked for again.
        let cached = self
            .with_state(|state| state.store.read_attachment(&group.id, &attachment.id))
            .filter(|data| is_the_file(attachment, data));
        let data = match cached {
            Some(data) => data,
            None => {
                let source = group
                    .member_of(if group.hosted {
                        &group.owner_peer_id
                    } else {
                        &attachment.source_peer_id
                    })
                    .filter(|member| !member.base_url.is_empty());
                let Some(source) = source else {
                    return Err(GroupError::unavailable(msg::ATTACHMENT_SOURCE_GONE));
                };
                let response = self
                    .get_json(
                        &source.base_url,
                        Shared::group_path(
                            &group.id,
                            &format!("/files/{}", encode_uri_component(&attachment.id)),
                        ),
                        &source.peer_id,
                        Some(&group.access_token),
                        if group.hosted || self.channel().is_some_and(|ch| ch.is_connect()) {
                            Some(60_000)
                        } else {
                            None
                        },
                    )
                    .await
                    .map_err(remote)?;
                let Some(encoded) = response.get("dataBase64").and_then(Value::as_str) else {
                    return Err(remote(msg::ATTACHMENT_DOWNLOAD_FAILED.to_string()));
                };
                let data = decode_base64(encoded);
                if data.len() > MAX_FILE_BYTES {
                    return Err(GroupError::invalid(msg::ATTACHMENT_OVER_LIMIT));
                }
                // Whoever was asked may keep another file under the id, as
                // this instance may. Nothing is kept of it, and the file is
                // not handed over under the message's name.
                if !is_the_file(attachment, &data) {
                    return Err(GroupError::unavailable(msg::ATTACHMENT_WRONG_CONTENT));
                }
                self.with_state(|state| {
                    state
                        .store
                        .save_attachment(&group.id, &attachment.id, &data)
                })
                .map_err(GroupError::io)?;
                data
            }
        };
        Ok(json!({
            "name": attachment.name,
            "mimeType": attachment.mime_type,
            "dataBase64": encode_base64(&data),
        }))
    }

    pub(crate) fn search_messages(
        &self,
        group_id: &str,
        query: &str,
        limit: usize,
    ) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        let query = trim(query)
            .chars()
            .take(200)
            .collect::<String>()
            .to_lowercase();
        let terms = search_terms(&query);
        let mut matches = group
            .messages
            .iter()
            .enumerate()
            .filter_map(|(index, message)| {
                let content = message.content.to_lowercase();
                let attachment_names = message
                    .attachments
                    .iter()
                    .map(|attachment| attachment.name.to_lowercase())
                    .collect::<Vec<_>>();
                let score = if terms.is_empty() {
                    1
                } else {
                    terms
                        .iter()
                        .map(|term| {
                            usize::from(content.contains(term.as_str()))
                                + usize::from(
                                    attachment_names.iter().any(|name| name.contains(term)),
                                )
                        })
                        .sum()
                };
                (score > 0).then_some((score, index, message))
            })
            .collect::<Vec<_>>();
        matches.sort_by(|(score_a, index_a, _), (score_b, index_b, _)| {
            score_b.cmp(score_a).then_with(|| index_b.cmp(index_a))
        });
        matches.truncate(limit.clamp(1, 20));
        matches.sort_by_key(|(_, index, _)| *index);
        let messages = matches
            .into_iter()
            .map(|(_, _, message)| {
                json!({
                    "id": message.id,
                    "createdAt": message.created_at,
                    "senderName": message.sender_name,
                    "senderRole": message.sender_role,
                    "kind": message.kind,
                    "content": message_snippet(&message.content, &query),
                    "attachments": message.attachments.iter().map(|attachment| json!({
                        "id": attachment.id,
                        "name": attachment.name,
                        "mimeType": attachment.mime_type,
                        "size": attachment.size,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect::<Vec<_>>();
        Ok(json!({ "messages": messages }))
    }

    /// Puts one of this instance's Agents into the group.
    ///
    /// `role` is what it does here, and its own name when nothing is said.
    /// `description` is what the owner says that Agent is here for; it is told
    /// to the Agent every time it runs, together with who owns it.
    ///
    /// `name` is what the owner calls it in this group, and so what everybody
    /// else @-names it by. It cannot be one the group goes by already, a
    /// person's or another Agent's: two by one name could not be told apart by
    /// an `@`. Without a name, as from a window that cannot give one, the
    /// Agent goes by the name it has on this machine, whatever else the group
    /// goes by.
    pub(crate) async fn add_agent(
        self: &Arc<Self>,
        group_id: &str,
        agent_id: &str,
        role: Option<&str>,
        description: Option<&str>,
        name: Option<&str>,
        instance_key: Option<&str>,
    ) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        if group.hosted {
            return Err(GroupError::unavailable("当前服务器群版本暂不支持 Agent。"));
        }
        if group.human_of(&self.instance_id).is_none() {
            return Err(GroupError::forbidden(msg::NOT_A_MEMBER));
        }
        let agent = self.resolve_agent(agent_id).await?;
        let mut group = self.require_group(group_id)?;
        if group.human_of(&self.instance_id).is_none() {
            return Err(GroupError::forbidden(msg::NOT_A_MEMBER));
        }
        let instance_id = if let Some(key) = instance_key {
            let kind = agent
                .id
                .strip_prefix("local_cli_")
                .filter(|kind| matches!(*kind, "codex" | "claude" | "opencode"));
            let Some(kind) = kind.filter(|_| {
                agent.provider_id == "local-cli"
                    && agent.id == agent_id
                    && key.len() == 32
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            }) else {
                return Err(GroupError::invalid("Invalid online CLI Agent instance."));
            };
            format!("local_worker_{kind}_{key}")
        } else {
            agent.id.clone()
        };
        let identity = self.identity();
        let at = now_iso();
        let role = match role.filter(|role| !role.is_empty()) {
            Some(role) => role.to_string(),
            None => agent.name.clone(),
        };
        let icon = if agent.icon.is_empty() {
            defaults::AGENT_ICON.to_string()
        } else {
            agent.icon.clone()
        };
        let description = sanitize_text(
            &Value::String(description.unwrap_or_default().to_string()),
            AGENT_DESCRIPTION_MAX,
        );
        // A name of nothing is no name. One of brackets and punctuation alone
        // could never be written after an `@` and match.
        let name = name
            .filter(|name| !trim(name).is_empty())
            .map(|name| sanitize_str(name, AGENT_NAME_MAX));
        let member_id = Member::agent_id_of(&identity.instance_id, &instance_id);
        if instance_key.is_some() && group.member_by_id(&member_id).is_some() {
            return Err(GroupError::invalid(
                "Online CLI Agent instance already exists.",
            ));
        }
        if instance_key.is_some() && name.is_none() {
            return Err(GroupError::invalid(msg::AGENT_NAME_UNUSABLE));
        }
        if let Some(name) = &name {
            if normalize_mention_token(name).is_empty() {
                return Err(GroupError::invalid(msg::AGENT_NAME_UNUSABLE));
            }
            if member_called(&group, name, &member_id).is_some() {
                return Err(GroupError::invalid(msg::AGENT_NAME_TAKEN));
            }
        }
        let member = Member {
            id: member_id,
            peer_id: identity.instance_id.clone(),
            peer_name: identity.display_name.clone(),
            kind: MemberKind::Agent,
            role: sanitize_text(&Value::String(role), 80),
            avatar: String::new(),
            background: Background::DEFAULT,
            tags: Vec::new(),
            access_role: AccessRole::Member,
            base_url: self.self_base_url(),
            agent_id: Some(instance_id),
            // Tells peers this Agent is a command-line platform on its
            // owner's machine.
            agent_runtime: (agent.provider_id == "local-cli").then_some(AgentRuntime::LocalCli),
            agent_name: Some(name.unwrap_or(agent.name.clone())),
            agent_icon: Some(icon),
            // What the owner wrote comes first; without it, what the Agent
            // says of itself, and nothing when it says nothing.
            agent_description: if description.is_empty() {
                agent.description.clone()
            } else {
                Some(description)
            },
            role_updated_at: None,
            joined_at: at.clone(),
            updated_at: at,
        };
        group.members = merge_members(&group.members, std::slice::from_ref(&member));
        let saved = self.persist(&group)?;
        let delivery_errors = self.broadcast_member(&saved, member, None).await;
        self.emit("member-added", Some(&saved.id));
        let mut view = saved.view();
        if let Some(fields) = view.as_object_mut() {
            fields.insert("deliveryErrors".to_string(), json!(delivery_errors));
        }
        Ok(view)
    }

    pub(crate) async fn update_agent(
        self: &Arc<Self>,
        group_id: &str,
        member_id: &str,
        name: &str,
        description: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        let mut agent = self.owns_group_agent(&group, member_id)?.clone();
        let name = sanitize_str(name, AGENT_NAME_MAX);
        if normalize_mention_token(&name).is_empty() {
            return Err(GroupError::invalid(msg::AGENT_NAME_UNUSABLE));
        }
        if agent.agent_name.as_deref() != Some(name.as_str())
            && member_called(&group, &name, member_id).is_some()
        {
            return Err(GroupError::invalid(msg::AGENT_NAME_TAKEN));
        }
        let description = sanitize_str(description, AGENT_DESCRIPTION_MAX);
        agent.agent_name = Some(name);
        agent.agent_description = (!description.is_empty()).then_some(description);
        agent.updated_at = now_iso();
        if let Some(member) = group
            .members
            .iter_mut()
            .find(|member| member.id == member_id)
        {
            *member = agent.clone();
        }
        let saved = self.persist(&group)?;
        self.emit("member-updated", Some(&saved.id));
        let delivery_errors = self.broadcast_member(&saved, agent, None).await;
        let mut view = saved.view();
        view["deliveryErrors"] = json!(delivery_errors);
        Ok(view)
    }

    /// Takes one of this instance's own Agents out of the group.
    pub(crate) async fn remove_agent(
        self: &Arc<Self>,
        group_id: &str,
        member_id: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        let own = group.members.iter().any(|member| {
            member.id == member_id
                && member.kind == MemberKind::Agent
                && member.peer_id == self.instance_id
        });
        if !own {
            return Err(GroupError::forbidden(msg::REMOVE_OWN_AGENTS_ONLY));
        }
        group.members.retain(|member| member.id != member_id);
        let saved = self.persist(&group)?;
        self.broadcast_member_removal(&saved, member_id).await;
        self.emit("member-removed", Some(&saved.id));
        Ok(saved.view())
    }
}

fn search_terms(query: &str) -> Vec<String> {
    let chunks = query
        .split(|character: char| {
            character.is_whitespace()
                || character.is_ascii_punctuation()
                || matches!(
                    character,
                    '，' | '。' | '；' | '？' | '！' | '、' | '：' | '（' | '）'
                )
        })
        .filter(|term| !term.is_empty())
        .collect::<Vec<_>>();
    let mut terms = Vec::new();
    for chunk in chunks {
        let chars = chunk.chars().collect::<Vec<_>>();
        if !terms.iter().any(|term| term == chunk) {
            terms.push(chunk.to_string());
        }
        if chars.len() > 2
            && chars
                .iter()
                .any(|character| ('\u{4e00}'..='\u{9fff}').contains(character))
        {
            for pair in chars.windows(2) {
                let term = pair.iter().collect::<String>();
                if !terms.contains(&term) {
                    terms.push(term);
                }
            }
        }
    }
    terms
}

fn message_snippet(content: &str, query: &str) -> String {
    const MAX_SNIPPET_CHARS: usize = 3_000;
    let chars = content.chars().collect::<Vec<_>>();
    if chars.len() <= MAX_SNIPPET_CHARS {
        return content.to_string();
    }
    let lower = content.to_lowercase();
    let start_char = search_terms(query)
        .iter()
        .filter_map(|term| {
            lower
                .find(term)
                .map(|start_byte| lower[..start_byte].chars().count())
        })
        .min()
        .unwrap_or_else(|| chars.len().saturating_sub(MAX_SNIPPET_CHARS));
    let start_char = start_char.saturating_sub(MAX_SNIPPET_CHARS / 3);
    let end_char = (start_char + MAX_SNIPPET_CHARS).min(chars.len());
    let excerpt = chars[start_char..end_char].iter().collect::<String>();
    if start_char == 0 {
        format!("{excerpt}…")
    } else {
        format!("…{excerpt}…")
    }
}

/// Whether `peer_id` is a person in the group who has been made an admin.
pub(crate) fn is_admin(group: &GroupRecord, peer_id: &str) -> bool {
    group
        .human_of(peer_id)
        .is_some_and(|row| row.access_role == AccessRole::Admin)
}

impl Shared {
    /// A message arrived from another instance.
    ///
    /// The names a message gives itself are not taken: who sent it is who the
    /// channel proved, and what they are called is what their row says here.
    /// For an Agent's message the Agent has to be the sender's own, found by
    /// the task it answers or by its name.
    pub(crate) fn incoming_message(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::MESSAGE_PAYLOAD));
        };
        let Some(message) = value.get("message").and_then(Value::as_object) else {
            return Err(refused(to_peer::MESSAGE_PAYLOAD));
        };
        let Some(message_id) = message.get("id").and_then(Value::as_str) else {
            return Err(refused(to_peer::MESSAGE_WRONG_GROUP));
        };
        let Some(sender_peer_id) = message.get("senderPeerId").and_then(Value::as_str) else {
            return Err(refused(to_peer::MESSAGE_WRONG_GROUP));
        };
        if message.get("groupId").and_then(Value::as_str) != Some(group.id.as_str())
            || message_id.is_empty()
            || sender_peer_id.is_empty()
        {
            return Err(refused(to_peer::MESSAGE_WRONG_GROUP));
        }
        // An id is what a message is kept under, and no longer than a record
        // keeps one.
        if cut(message_id, RECORD_ID_MAX).len() != message_id.len() {
            return Err(refused(to_peer::MESSAGE_ID_TOO_LONG));
        }
        // The length a message may be is a limit on what is said, not on what
        // is kept: a longer one is refused, and the sender told, rather than
        // cut. What is cut would read as said and never have been.
        let content = trim(message.get("content").and_then(Value::as_str).unwrap_or(""));
        if cut(content, MAX_MESSAGE_CHARS).len() != content.len() {
            return Err(refused(to_peer::MESSAGE_TOO_LONG));
        }
        if sender_peer_id != actor {
            return Err(refused(to_peer::MESSAGE_SENDER_MISMATCH));
        }
        let Some(actor_human) = group.human_of(actor) else {
            return Err(refused(to_peer::MESSAGE_SENDER_NOT_MEMBER));
        };
        let kind = match message.get("kind").and_then(Value::as_str) {
            Some("agent") => MessageKind::Agent,
            _ => MessageKind::Human,
        };
        // Already in shape: every row is brought into it when it is read back.
        let (mut sender_name, mut sender_role, mut sender_avatar) = (
            actor_human.peer_name.clone(),
            actor_human.role.clone(),
            actor_human.avatar.clone(),
        );
        let (sender_background, sender_tags) = (actor_human.background, actor_human.tags.clone());
        if kind == MessageKind::Agent {
            let claimed_name = sanitize_text(message.get("senderName").unwrap_or(&Value::Null), 80);
            let delegation = message
                .get("delegationId")
                .filter(|value| truthy(value))
                .and_then(Value::as_str)
                .and_then(|id| {
                    group.delegations.iter().find(|delegation| {
                        delegation.id == id && delegation.to_owner_peer_id == actor
                    })
                });
            let agent = match delegation {
                Some(delegation) => group.members.iter().find(|member| {
                    member.id == delegation.to_agent_member_id && member.kind == MemberKind::Agent
                }),
                None => group.members.iter().find(|member| {
                    member.kind == MemberKind::Agent
                        && member.peer_id == actor
                        && member.agent_name.as_deref() == Some(claimed_name.as_str())
                }),
            };
            let Some(agent) = agent else {
                return Err(refused(to_peer::AGENT_MESSAGE_FOREIGN_AGENT));
            };
            let claimed_role = sanitize_text(message.get("senderRole").unwrap_or(&Value::Null), 80);
            sender_name = first_said([
                agent.agent_name.as_deref().unwrap_or(""),
                agent.role.as_str(),
                claimed_name.as_str(),
            ]);
            sender_role = first_said([agent.role.as_str(), claimed_role.as_str()]);
            sender_avatar = normalize_avatar(&json!(agent.agent_icon));
        }
        // Every file the message lists, and the message refused if there are
        // more than go, or one is larger than a file may be, or more together
        // than a message may carry: refused rather than cut, as the length is.
        // The size is held to what the message says of it before any file is
        // read, since a file is not always sent with the message that lists
        // it.
        let attachments: Vec<Attachment> = message
            .get("attachments")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|raw| {
                        let record = raw.as_object()?;
                        let id =
                            sanitize_text(record.get("id").unwrap_or(&Value::Null), RECORD_ID_MAX);
                        let sha256 = sanitize_text(
                            record.get("sha256").unwrap_or(&Value::Null),
                            ATTACHMENT_DIGEST_MAX,
                        );
                        if id.is_empty() || sha256.is_empty() {
                            return None;
                        }
                        Some(Attachment {
                            id,
                            name: text_or(
                                record.get("name"),
                                ATTACHMENT_NAME_MAX,
                                defaults::ATTACHMENT_NAME,
                            ),
                            mime_type: text_or(
                                record.get("mimeType"),
                                ATTACHMENT_MIME_MAX,
                                defaults::MIME_TYPE,
                            ),
                            size: non_negative_count(record.get("size").unwrap_or(&Value::Null)),
                            sha256,
                            // Whoever has the file is whoever sent it, whoever
                            // the message says.
                            source_peer_id: actor.to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let listed_bytes = attachments.iter().fold(0u64, |total, attachment| {
            total.saturating_add(attachment.size)
        });
        if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
            return Err(refused(to_peer::TOO_MANY_ATTACHMENTS));
        }
        if attachments
            .iter()
            .any(|attachment| attachment.size > MAX_FILE_BYTES as u64)
        {
            return Err(refused(to_peer::FILE_TOO_LARGE));
        }
        if listed_bytes > MAX_TOTAL_UPLOAD_BYTES as u64 {
            return Err(refused(to_peer::FILES_OVER_BUDGET));
        }
        // A file is kept under its id alone, and an id in a message of this
        // group already stands for a file. The same file under it again is a
        // resend. Another file is refused with the whole message, and before
        // any file is written: kept, it would be read in place of the first
        // message's file by everybody who asks from here on, and the message
        // would say a name the file does not answer to. Twice in one message
        // counts the same.
        let mut listed: std::collections::HashMap<&str, &Attachment> =
            std::collections::HashMap::new();
        let mut puts_another_file = false;
        for attachment in &attachments {
            let owner = listed
                .get(attachment.id.as_str())
                .copied()
                .or_else(|| attachment_owner(&group, &attachment.id).map(|(_, owned)| owned));
            match owner {
                Some(owned) if !is_same_file(owned, attachment) => puts_another_file = true,
                Some(_) => {}
                None => {
                    listed.insert(attachment.id.as_str(), attachment);
                }
            }
        }
        if puts_another_file {
            return Err(refused(to_peer::ATTACHMENT_ID_REUSED));
        }
        let files = value
            .get("files")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut kept: Vec<(String, Vec<u8>)> = Vec::new();
        let mut total_upload = 0usize;
        for raw_file in files {
            // A file entry without an id or without data is not one.
            let Some(file) = raw_file.as_object() else {
                continue;
            };
            let (Some(Value::String(id)), Some(Value::String(data_base64))) =
                (file.get("id"), file.get("dataBase64"))
            else {
                continue;
            };
            // Two entries under one id: the last is what a file by that id
            // is checked against.
            let Some(metadata) = attachments
                .iter()
                .rev()
                .find(|attachment| attachment.id == *id)
            else {
                return Err(refused(to_peer::FILE_NOT_REFERENCED));
            };
            let data = decode_base64(data_base64);
            if data.len() > MAX_FILE_BYTES {
                return Err(refused(to_peer::FILE_TOO_LARGE));
            }
            total_upload += data.len();
            if total_upload > MAX_TOTAL_UPLOAD_BYTES {
                return Err(refused(to_peer::FILES_OVER_BUDGET));
            }
            if metadata.size != data.len() as u64 || metadata.sha256 != sha256_hex(&data) {
                return Err(refused(format!(
                    "{}{}{}",
                    to_peer::FILE_INTEGRITY_A,
                    metadata.name,
                    to_peer::FILE_INTEGRITY_B
                )));
            }
            kept.push((id.clone(), data));
        }
        self.with_state(|state| -> GroupResult<()> {
            for (id, data) in &kept {
                state
                    .store
                    .save_attachment(&group.id, id, data)
                    .map_err(GroupError::io)?;
            }
            Ok(())
        })?;
        // Whoever is named has to be in this group, whatever the sender's
        // list says.
        let named_here: std::collections::HashSet<String> = group
            .humans()
            .map(|member| member.peer_id.clone())
            .collect();
        let mention_peer_ids = sanitize_online_group_mentions(
            message.get("mentionPeerIds").unwrap_or(&Value::Null),
            &named_here,
        );
        let stored = Message {
            reactions: Vec::new(),
            receipts: Vec::new(),
            reply_to: message
                .get("replyTo")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty() && id.len() <= 120)
                .map(str::to_string),
            id: message_id.to_string(),
            group_id: group.id.clone(),
            sender_peer_id: actor.to_string(),
            sender_name,
            sender_role,
            sender_avatar: Some(sender_avatar),
            sender_background: Some(sender_background),
            sender_tags: Some(sender_tags),
            kind,
            content: content.to_string(),
            attachments,
            created_at: text_or(message.get("createdAt"), TIMESTAMP_MAX, &now_iso()),
            delegation_id: message
                .get("delegationId")
                .and_then(Value::as_str)
                .map(str::to_string),
            mention_peer_ids: (!mention_peer_ids.is_empty()).then_some(mention_peer_ids),
        };
        group.messages = merge_messages(&group.messages, std::slice::from_ref(&stored));
        self.persist(&group)?;
        self.emit("message-received", Some(&group.id));
        // After the message, so the timeline is on its way by the time the
        // list is marked.
        if self.names_this_person(&stored, &group) {
            self.notify_mention(&group);
        }
        Ok(json!({ "accepted": true }))
    }

    /// Whether a message names this person: the list the sender worked out,
    /// and the text read against this copy of the roster. The text is what
    /// everyone sees, so a list that leaves out a name the text plainly has
    /// does not silence it, and a sender on an older version sends no list.
    pub(crate) fn names_this_person(&self, message: &Message, group: &GroupRecord) -> bool {
        let me = self.with_state(|state| MentionableHuman {
            peer_id: state.identity.instance_id.clone(),
            peer_name: state.identity.display_name.clone(),
        });
        let humans: Vec<MentionableHuman> = group.humans().map(MentionableHuman::of).collect();
        crate::mentions::online_group_message_mentions(message, &me, &humans)
    }

    /// A roster row arrived. A person's row is theirs alone to change once
    /// they are in; the one exception is the news that they have joined,
    /// which is taken only from whoever was allowed to let them in. An
    /// Agent's row is its owner's to send.
    pub(crate) fn incoming_member(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        let Some(member_value) = payload.as_object() else {
            return Err(refused(to_peer::MEMBER_PAYLOAD));
        };
        let Some(Value::String(peer_id)) = member_value.get("peerId") else {
            return Err(refused(to_peer::MEMBER_PAYLOAD));
        };
        if !member_value
            .get("id")
            .is_some_and(|value| matches!(value, Value::String(_)))
        {
            return Err(refused(to_peer::MEMBER_PAYLOAD));
        }
        if group.human_of(actor).is_none() {
            return Err(refused(to_peer::MEMBER_SENDER_NOT_MEMBER));
        }
        let member = match member_value.get("kind").and_then(Value::as_str) {
            Some("human") => {
                let base_url = crate::text::normalize_base_url(&sanitize_text(
                    member_value.get("baseUrl").unwrap_or(&Value::Null),
                    500,
                ));
                if peer_id != actor {
                    let existing = group.human_of(peer_id);
                    let allowed = existing.is_none()
                        && (group.owner_peer_id == actor
                            || is_admin(&group, actor)
                            // An open group admits any member's guest on the
                            // spot. The member that let them in is the one
                            // telling the rest of the roster.
                            || group.join_policy == JoinPolicy::Open);
                    if !allowed {
                        return Err(refused(to_peer::MEMBER_OWN_ROW_ONLY));
                    }
                    if !base_url.is_empty() {
                        check_address(&base_url)?;
                    }
                    let joined_at = text_or(member_value.get("joinedAt"), 80, &now_iso());
                    let updated_at = text_or(member_value.get("updatedAt"), 80, &now_iso());
                    let mut row = human_row(
                        peer_id,
                        text_or(member_value.get("peerName"), 80, defaults::DISPLAY_NAME),
                        text_or(member_value.get("role"), 80, defaults::ROLE),
                        normalize_avatar(member_value.get("avatar").unwrap_or(&Value::Null)),
                        normalize_background(
                            member_value.get("background").unwrap_or(&Value::Null),
                        ),
                        normalize_tags(member_value.get("tags").unwrap_or(&Value::Null)),
                        AccessRole::Member,
                        base_url,
                        &joined_at,
                    );
                    row.updated_at = updated_at;
                    row
                } else {
                    let Some(existing) = group.human_of(peer_id) else {
                        return Err(refused(to_peer::MEMBER_JOIN_BY_INVITATION));
                    };
                    if !base_url.is_empty() {
                        check_address(&base_url)?;
                    }
                    let existing_name = existing.peer_name.clone();
                    let mut row = existing.clone();
                    row.peer_name = text_or(member_value.get("peerName"), 80, &existing_name);
                    row.avatar =
                        normalize_avatar(member_value.get("avatar").unwrap_or(&Value::Null));
                    row.background = normalize_background(
                        member_value.get("background").unwrap_or(&Value::Null),
                    );
                    row.tags = normalize_tags(member_value.get("tags").unwrap_or(&Value::Null));
                    if !base_url.is_empty() {
                        row.base_url = base_url;
                    }
                    row.updated_at = text_or(member_value.get("updatedAt"), 80, &now_iso());
                    row
                }
            }
            // Brought into shape before it is merged, id and all: the id is
            // made from the owner and the Agent, so a row can never land on
            // anybody else's by claiming their id.
            Some("agent") => {
                if peer_id != actor {
                    return Err(refused(to_peer::MEMBER_OWN_ROW_ONLY));
                }
                Member::normalize(payload).ok_or_else(|| refused(to_peer::MEMBER_PAYLOAD))?
            }
            _ => return Err(refused(to_peer::MEMBER_KIND_INVALID)),
        };
        group.members = merge_members(&group.members, std::slice::from_ref(&member));
        if group.owner_peer_id == member.peer_id && member.kind == MemberKind::Human {
            group.owner_name = member.peer_name.clone();
        }
        let saved = self.persist(&group)?;
        self.emit("member-updated", Some(&saved.id));
        Ok(saved.view())
    }

    /// A row left the group. Members take out their own Agents; the owner may
    /// also take back a person whose admission did not go through.
    ///
    /// On the owner's instance the going of a person's row is noted
    /// ([`GroupRecord::note_removal`]), and the person is told at the address
    /// its row had before it went: their instance is in no roster any more,
    /// so the telling to the rest never reaches it, and only being told takes
    /// its copy away. For the instance the notice is about its own row, it is
    /// out of the group: the copy is kept under `archive/` and the group let
    /// go of, as when a group is dissolved (see `archive_and_forget`). A
    /// notice about a membership older than the row held here is no notice
    /// at all.
    pub(crate) async fn member_removal(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        let member_id = sanitize_text(payload.get("memberId").unwrap_or(&Value::Null), 200);
        if member_id.is_empty() {
            return Err(refused(to_peer::MEMBER_ID_MISSING));
        }
        let leaving = group.member_by_id(&member_id).cloned();
        if let Some(member) = &leaving {
            if member.access_role == AccessRole::Owner {
                return Err(refused(to_peer::OWNER_NOT_REMOVABLE));
            }
            if member.peer_id != actor && group.owner_peer_id != actor {
                return Err(refused(to_peer::MEMBER_REMOVAL_NOT_ALLOWED));
            }
        }
        // This instance's own row, taken out by the owner itself: it is out
        // of the group. What is left is kept under `archive/`, as for a group
        // that was dissolved, and the host hears `group-left`, which it knows
        // already.
        if let Some(member) = &leaving {
            if member.kind == MemberKind::Human
                && member.peer_id == self.instance_id
                && actor == group.owner_peer_id
            {
                let removed_at = sanitize_text(
                    payload.get("removedAt").unwrap_or(&Value::Null),
                    TIMESTAMP_MAX,
                );
                // A notice from before the row held here joined is about a
                // membership that is over: the person was let back in after
                // the removal it says, and stays.
                if removed_at.is_empty() || !earlier(&removed_at, &member.joined_at) {
                    self.archive_and_forget(&group.id, "group-left");
                }
                return Ok(group.view());
            }
        }
        let on_the_owner = group.owner_peer_id == self.instance_id;
        let taken_out = leaving.filter(|member| {
            on_the_owner && member.kind == MemberKind::Human && member.peer_id != self.instance_id
        });
        group.members.retain(|member| member.id != member_id);
        let removed_at = now_iso();
        if let Some(member) = &taken_out {
            group.note_removal(&member.peer_id, &removed_at);
        }
        let saved = self.persist(&group)?;
        if let Some(member) = taken_out.filter(|member| !member.base_url.is_empty()) {
            // What the owner notes, it also tells the one it is about: the
            // person's own instance still holds a copy with the token, and
            // its row is gone from this roster, so no telling to the rest
            // reaches it. The moment goes with the notice, so that a late
            // one is turned away by the instance it is about.
            let _ = self
                .post_json(
                    &member.base_url,
                    Shared::group_path(&saved.id, "/members/remove"),
                    json!({ "memberId": member.id, "removedAt": removed_at }),
                    &member.peer_id,
                    Some(&saved.access_token),
                    None,
                )
                .await;
        }
        self.emit("member-removed", Some(&saved.id));
        Ok(saved.view())
    }

    /// The owner dissolved the group.
    pub(crate) fn remote_group_delete(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let group = self.require_token(group_id, access_token)?;
        let claimed_owner = sanitize_text(payload.get("actorPeerId").unwrap_or(&Value::Null), 120);
        // Said three times over: who the token let in, who the payload says
        // did it, and who owns the group have to be one and the same.
        if claimed_owner != actor || actor != group.owner_peer_id {
            return Err(refused(to_peer::DELETE_OWNER_ONLY));
        }
        let deleted = self.with_state(|state| state.store.delete_group(&group.id));
        if deleted {
            self.forget_group(&group.id, "group-deleted");
        }
        Ok(json!({ "deleted": deleted }))
    }

    /// A task for one of this instance's Agents arrived from elsewhere in the
    /// group. It waits here for this instance's yes before anything runs.
    pub(crate) fn incoming_delegation(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::DELEGATION_PAYLOAD));
        };
        let text = |key: &str| value.get(key).and_then(Value::as_str);
        let Some(delegation_id) = text("id").filter(|id| !id.is_empty()) else {
            return Err(refused(to_peer::DELEGATION_PAYLOAD));
        };
        // An id is what a delegation is kept under, and no longer than a
        // record keeps one: kept under a shorter one, it would not be found
        // again by the sender.
        if cut(delegation_id, RECORD_ID_MAX).len() != delegation_id.len() {
            return Err(refused(to_peer::DELEGATION_PAYLOAD));
        }
        if text("groupId") != Some(group.id.as_str()) {
            return Err(refused(to_peer::DELEGATION_PAYLOAD));
        }
        let Some(from_peer_id) = text("fromPeerId") else {
            return Err(refused(to_peer::DELEGATION_SENDER_MISMATCH));
        };
        if from_peer_id != actor {
            return Err(refused(to_peer::DELEGATION_SENDER_MISMATCH));
        }
        if group.human_of(from_peer_id).is_none() {
            return Err(refused(to_peer::DELEGATION_SENDER_NOT_MEMBER));
        }
        // A task handed on by an Agent is only the sender's to hand on if the
        // Agent is the sender's own.
        if let Some(from_agent_id) = value.get("fromAgentId").filter(|value| truthy(value)) {
            let own_agent = from_agent_id.as_str().is_some_and(|from_agent_id| {
                group.members.iter().any(|member| {
                    member.kind == MemberKind::Agent
                        && member.peer_id == from_peer_id
                        && member.agent_id.as_deref() == Some(from_agent_id)
                })
            });
            if !own_agent {
                return Err(refused(to_peer::DELEGATION_SOURCE_FOREIGN));
            }
        }
        let target = group.members.iter().find(|member| {
            member.kind == MemberKind::Agent && Some(member.id.as_str()) == text("toAgentMemberId")
        });
        let Some(target) = target else {
            return Err(refused(to_peer::DELEGATION_TARGET_NOT_AGENT));
        };
        if value.get("toOwnerPeerId").and_then(Value::as_str) != Some(target.peer_id.as_str()) {
            return Err(refused(to_peer::DELEGATION_TARGET_NOT_AGENT));
        }
        // A task that is here already is not changed by the one who asked,
        // whatever they send for it: another task, another Agent for it,
        // another time on it. There is no taking a task back
        // (`types::moves_on`), and what somebody is asked to say yes to is not
        // swapped under them while they read it. What is kept is answered, and
        // nothing is written.
        if let Some(held) = group
            .delegations
            .iter()
            .find(|held| held.id == delegation_id)
        {
            return Ok(json!(held));
        }
        // So many tasks may wait for an answer in one group, as many as this
        // instance may ask of its own. One more is refused here, and the
        // sender told, since taken it would be left out as the group is
        // written: the ones that have waited longest are the ones kept.
        let other_waiting = group
            .delegations
            .iter()
            .filter(|kept| {
                kept.status == DelegationStatus::PendingOwnerApproval && kept.id != delegation_id
            })
            .count();
        if other_waiting >= MAX_PENDING_DELEGATIONS {
            return Err(refused(to_peer::TOO_MANY_PENDING_DELEGATIONS));
        }
        let target_owner = target.peer_id.clone();
        if let Some(source) = value.get("sourceMessage") {
            let source_id = source.get("id").and_then(Value::as_str);
            if source_id.is_none()
                || source.get("senderPeerId").and_then(Value::as_str) != Some(actor)
                || source.get("groupId").and_then(Value::as_str) != Some(group_id)
            {
                return Err(refused(to_peer::MESSAGE_SENDER_MISMATCH));
            }
            if let Some(held) = group
                .messages
                .iter()
                .find(|message| Some(message.id.as_str()) == source_id)
            {
                if held.sender_peer_id != actor {
                    return Err(refused(to_peer::MESSAGE_SENDER_MISMATCH));
                }
            } else {
                self.incoming_message(
                    group_id,
                    access_token,
                    &json!({ "message": source }),
                    actor,
                )?;
                group = self.require_token(group_id, access_token)?;
            }
        }
        let now = now_iso();
        let standing_grant = text("fromAgentId").is_none_or(str::is_empty)
            && value
                .get("sourceMessage")
                .is_none_or(|source| source.get("kind").and_then(Value::as_str) == Some("human"))
            && self.has_agent_grant(&group, text("toAgentMemberId").unwrap_or_default(), actor);
        let mut delegation = Delegation {
            id: delegation_id.to_string(),
            group_id: group.id.clone(),
            from_peer_id: from_peer_id.to_string(),
            // No name is taken from what came: whoever sends a task may write
            // the owner's own on it, and the card would have the owner asking.
            // The roster as held here says who asked, from which Agent and
            // for which, as it does for a message.
            from_name: String::new(),
            from_agent_id: text("fromAgentId")
                .filter(|value| !value.is_empty())
                .map(|value| sanitize_str(value, 120)),
            from_agent_name: None,
            to_agent_member_id: text("toAgentMemberId").unwrap_or_default().to_string(),
            to_agent_name: String::new(),
            to_owner_peer_id: target_owner,
            task: sanitize_text(
                value.get("task").unwrap_or(&Value::Null),
                DELEGATION_TASK_MAX,
            ),
            context: text("context")
                .filter(|context| !context.is_empty())
                .map(|context| sanitize_str(context, DELEGATION_CONTEXT_MAX)),
            source_message_id: value
                .get("sourceMessage")
                .and_then(|source| source.get("id"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(|id| cut(id, RECORD_ID_MAX).to_string()),
            status: if standing_grant {
                DelegationStatus::Approved
            } else {
                DelegationStatus::PendingOwnerApproval
            },
            created_at: text_or(value.get("createdAt"), 80, &now),
            updated_at: text_or(value.get("updatedAt"), 80, &now),
            // Whatever is sent along of these is kept, cut to what a decision
            // may carry, as it was.
            decided_at: if standing_grant {
                Some(now.clone())
            } else {
                text("decidedAt").map(|text| cut(text, 80).to_string())
            },
            result: if standing_grant {
                None
            } else {
                text("result").map(|text| cut(text, DELEGATION_RESULT_MAX).to_string())
            },
            error: if standing_grant {
                None
            } else {
                text("error").map(|text| cut(text, DELEGATION_ERROR_MAX).to_string())
            },
        };
        delegation = delegation_at_its_time(&delegation);
        group.name_delegation_from_the_roster(&mut delegation);
        group.delegations = merge_delegations(&group.delegations, &[delegation]);
        let saved = self.persist(&group)?;
        self.emit("delegation-received", Some(&saved.id));
        // What is kept, not what was sent: the sender already has what it sent.
        let Some(kept) = saved
            .delegations
            .iter()
            .find(|kept| kept.id == delegation_id)
            .cloned()
        else {
            return Err(GroupError::internal(
                "a delegation was not found in the group right after it was stored",
            ));
        };
        if standing_grant {
            super::delegation::run_in_background(self, saved.id.clone(), kept.id.clone(), true);
        }
        Ok(json!(kept))
    }

    /// The Agent's owner said yes or no, or reported where the task stands.
    pub(crate) fn incoming_delegation_decision(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let mut group = self.require_token(group_id, access_token)?;
        let delegation_id = sanitize_text(payload.get("delegationId").unwrap_or(&Value::Null), 120);
        let decided_by = sanitize_text(payload.get("decidedByPeerId").unwrap_or(&Value::Null), 120);
        if delegation_id.is_empty() || decided_by.is_empty() {
            return Err(refused(to_peer::DELEGATION_DECISION_PAYLOAD));
        }
        if decided_by != actor {
            return Err(refused(to_peer::DELEGATION_DECISION_MISMATCH));
        }
        let Some(delegation) = group.delegation_mut(&delegation_id) else {
            return Err(refused(to_peer::DELEGATION_NOT_FOUND));
        };
        if delegation.to_owner_peer_id != decided_by {
            return Err(refused(to_peer::DELEGATION_OWNER_ONLY));
        }
        let requested = sanitize_text(payload.get("status").unwrap_or(&Value::Null), 40);
        let said = match requested.as_str() {
            "queued" => DelegationStatus::Queued,
            "running" => DelegationStatus::Running,
            "completed" => DelegationStatus::Completed,
            "failed" => DelegationStatus::Failed,
            _ => match payload.get("approved") == Some(&Value::Bool(true)) {
                true => DelegationStatus::Approved,
                false => DelegationStatus::Rejected,
            },
        };
        // Only where a task stands may be said here, and only onwards
        // (`types::moves_on`): the owner's word that comes again, or comes
        // late after a later one, leaves the task as it is, and writes nothing.
        if !moves_on(delegation.status, said) {
            return Ok(group.view());
        }
        delegation.status = said;
        let decided_at = within_clock(&text_or(payload.get("decidedAt"), 80, &now_iso()));
        delegation.decided_at = Some(decided_at.clone());
        delegation.updated_at = decided_at;
        if let Some(result) = payload.get("result").and_then(Value::as_str) {
            delegation.result = Some(cut(result, DELEGATION_RESULT_MAX).to_string());
        }
        if let Some(error) = payload.get("error").and_then(Value::as_str) {
            delegation.error = Some(cut(error, DELEGATION_ERROR_MAX).to_string());
        }
        let saved = self.persist(&group)?;
        self.emit("delegation-decided", Some(&saved.id));
        Ok(saved.view())
    }

    /// A member asks for the file of a message. Only what this instance kept
    /// is given: anything else is asked of whoever sent the file.
    pub(crate) fn attachment_download(
        &self,
        group_id: &str,
        access_token: &str,
        attachment_id: &str,
        actor: &str,
    ) -> GroupResult<Value> {
        let group = self.require_member_token(group_id, access_token, actor)?;
        // A message that lists no files has none, as far as this is told.
        let Some((_, attachment)) = attachment_owner(&group, attachment_id) else {
            return Err(refused(to_peer::ATTACHMENT_NOT_FOUND));
        };
        // Only the file the message lists is handed out. What was kept under
        // the id may be something else, put there by another message made to
        // carry the id or changed on disk: asked for under this message's
        // name, it would be taken for the message's file. The asker is told
        // there is nothing kept, and goes to whoever sent the file.
        let data = self
            .with_state(|state| state.store.read_attachment(&group.id, &attachment.id))
            .filter(|data| is_the_file(attachment, data));
        let Some(data) = data else {
            return Err(refused(to_peer::ATTACHMENT_NOT_CACHED));
        };
        Ok(json!({
            "name": attachment.name,
            "mimeType": attachment.mime_type,
            "dataBase64": encode_base64(&data),
        }))
    }
}

/// The first of a few texts that says anything.
fn first_said<'a>(texts: impl IntoIterator<Item = &'a str>) -> String {
    texts
        .into_iter()
        .find(|text| !text.is_empty())
        .unwrap_or_default()
        .to_string()
}

impl Shared {
    /// Update receipts atomically without losing concurrent messages or reads.
    pub(crate) fn incoming_reaction(
        self: &Arc<Self>,
        group_id: &str,
        token: &str,
        body: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        self.require_member_token(group_id, token, actor)?;
        let message_id = body.get("messageId").and_then(Value::as_str).unwrap_or("");
        let mut reaction: MessageReaction =
            serde_json::from_value(body.get("reaction").cloned().unwrap_or(Value::Null))
                .map_err(|_| GroupError::invalid("Invalid reaction"))?;
        if reaction.peer_id != actor
            || !REACTION_EMOJI.contains(&reaction.emoji.as_str())
            || reaction.revision == 0
        {
            return Err(GroupError::invalid("Invalid reaction author or emoji"));
        }
        reaction.peer_id = actor.into();
        let changed = self.with_state(|state| -> GroupResult<bool> {
            let mut group = state
                .store
                .get_group(group_id)
                .ok_or_else(|| GroupError::not_found("Group not found"))?;
            let message = group
                .messages
                .iter_mut()
                .find(|m| m.id == message_id)
                .ok_or_else(|| GroupError::not_found("Message not found"))?;
            let changed = merge_reaction(&mut message.reactions, reaction);
            if changed {
                state.store.save_group(&group).map_err(GroupError::io)?;
            }
            Ok(changed)
        })?;
        if changed {
            self.emit("message-reaction", Some(group_id));
        }
        Ok(json!({"ok": true}))
    }

    pub(crate) async fn set_message_reaction(
        self: &Arc<Self>,
        group_id: &str,
        message_id: &str,
        emoji: &str,
        active: bool,
    ) -> GroupResult<Value> {
        if !REACTION_EMOJI.contains(&emoji) {
            return Err(GroupError::invalid("Unsupported reaction"));
        }
        let (group, reaction) = self.with_state(|state| -> GroupResult<_> {
            let mut group = state
                .store
                .get_group(group_id)
                .ok_or_else(|| GroupError::not_found("Group not found"))?;
            if group.human_of(&self.instance_id).is_none() {
                return Err(GroupError::forbidden(msg::NOT_A_MEMBER));
            }
            let message = group
                .messages
                .iter_mut()
                .find(|m| m.id == message_id)
                .ok_or_else(|| GroupError::not_found("Message not found"))?;
            let current = message
                .reactions
                .iter()
                .find(|r| r.peer_id == self.instance_id && r.emoji == emoji);
            let revision = match current {
                Some(r) if r.active == active => r.revision,
                Some(r) => r
                    .revision
                    .checked_add(1)
                    .ok_or_else(|| GroupError::invalid("Reaction revision overflow"))?,
                None => 1,
            };
            let reaction = MessageReaction {
                peer_id: self.instance_id.clone(),
                emoji: emoji.into(),
                active,
                revision,
            };
            merge_reaction(&mut message.reactions, reaction.clone());
            state.store.save_group(&group).map_err(GroupError::io)?;
            Ok((group, reaction))
        })?;
        self.emit("message-reaction", Some(group_id));
        let peers = self.member_peers(&group);
        let results = futures::future::join_all(peers.iter().map(|(peer_id, base_url)| {
            self.post_json(
                base_url,
                Shared::group_path(group_id, "/reactions"),
                json!({"messageId": message_id, "reaction": reaction}),
                peer_id,
                Some(&group.access_token),
                None,
            )
        }))
        .await;
        Ok(json!({"ok": true, "deliveryErrors": results.iter().filter(|r| r.is_err()).count()}))
    }

    pub(crate) fn update_message_receipt(
        self: &Arc<Self>,
        group_id: &str,
        message_id: &str,
        peer_id: &str,
        status: &str,
        error: Option<String>,
    ) -> GroupResult<()> {
        let changed = self.with_state(|state| -> GroupResult<bool> {
            let Some(mut group) = state.store.get_group(group_id) else {
                return Ok(false);
            };
            if group.human_of(peer_id).is_none() {
                return Ok(false);
            }
            let Some(message) = group.messages.iter_mut().find(|m| m.id == message_id) else {
                return Ok(false);
            };
            if let Some(receipt) = message.receipts.iter_mut().find(|r| r.peer_id == peer_id) {
                if receipt.status == "read" && status != "read" {
                    return Ok(false);
                }
                if receipt.status == status && receipt.error == error {
                    return Ok(false);
                }
                receipt.status = status.into();
                receipt.error = error;
                receipt.updated_at = now_iso();
            } else {
                message.receipts.push(MessageReceipt {
                    peer_id: peer_id.into(),
                    status: status.into(),
                    error,
                    updated_at: now_iso(),
                });
            }
            state.store.save_group(&group).map_err(GroupError::io)?;
            Ok(true)
        })?;
        if changed {
            self.emit("message-receipt", Some(group_id));
        }
        Ok(())
    }

    pub(crate) fn incoming_receipts(
        self: &Arc<Self>,
        group_id: &str,
        token: &str,
        body: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let group = self.require_member_token(group_id, token, actor)?;
        let status = if body.get("status").and_then(Value::as_str) == Some("delivered") {
            "delivered"
        } else {
            "read"
        };
        if let Some(ids) = body.get("messageIds").and_then(Value::as_array) {
            for id in ids.iter().take(200).filter_map(Value::as_str) {
                // Only the authenticated reader may acknowledge their own reading.
                if group
                    .messages
                    .iter()
                    .any(|m| m.id == id && m.sender_peer_id == self.instance_id)
                {
                    self.update_message_receipt(group_id, id, actor, status, None)?;
                }
            }
        }
        Ok(json!({"ok":true}))
    }

    pub(crate) async fn acknowledge_synced_messages(
        self: Arc<Self>,
        group_id: String,
        ids: Vec<String>,
    ) {
        let Ok(group) = self.require_group(&group_id) else {
            return;
        };
        if group.hosted {
            if let Some(server) = group.human_of(&group.owner_peer_id) {
                let _ = self
                    .post_json(
                        &server.base_url,
                        Shared::group_path(&group_id, "/receipts"),
                        json!({"messageIds":ids,"status":"delivered"}),
                        &server.peer_id,
                        Some(&group.access_token),
                        None,
                    )
                    .await;
            }
            return;
        }
        let mut by_sender: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for id in ids {
            if let Some(message) = group
                .messages
                .iter()
                .find(|m| m.id == id && m.sender_peer_id != self.instance_id)
            {
                by_sender
                    .entry(message.sender_peer_id.clone())
                    .or_default()
                    .push(id);
            }
        }
        for (sender, ids) in by_sender {
            let Some(member) = group.human_of(&sender) else {
                continue;
            };
            // Background synchronization confirms delivery, never reading.
            let _ = self
                .post_json(
                    &member.base_url,
                    Shared::group_path(&group_id, "/receipts"),
                    json!({"messageIds":ids,"status":"delivered"}),
                    &sender,
                    Some(&group.access_token),
                    None,
                )
                .await;
        }
    }

    pub(crate) async fn mark_messages_read(
        self: &Arc<Self>,
        group_id: &str,
        ids: &[Value],
    ) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        if group.human_of(&self.instance_id).is_none() {
            return Err(GroupError::forbidden(msg::NOT_A_MEMBER));
        }
        if group.hosted {
            let server = group
                .human_of(&group.owner_peer_id)
                .ok_or_else(|| GroupError::invalid("托管节点不存在"))?;
            self.post_json(
                &server.base_url,
                Shared::group_path(group_id, "/receipts"),
                json!({"messageIds":ids}),
                &server.peer_id,
                Some(&group.access_token),
                None,
            )
            .await
            .map_err(remote)?;
            let _ = self.sync_one_group(group_id).await;
            return Ok(json!({"ok":true}));
        }
        let mut by_sender: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for id in ids.iter().take(200).filter_map(Value::as_str) {
            let Some(message) = group
                .messages
                .iter()
                .find(|m| m.id == id && m.sender_peer_id != self.instance_id)
            else {
                continue;
            };
            if message
                .receipts
                .iter()
                .any(|r| r.peer_id == self.instance_id && r.status == "read" && r.error.is_none())
            {
                continue;
            }
            by_sender
                .entry(message.sender_peer_id.clone())
                .or_default()
                .push(id.into());
            self.update_message_receipt(
                group_id,
                id,
                &self.instance_id,
                "read",
                Some("pending acknowledgement".into()),
            )?;
        }
        for (sender, ids) in by_sender {
            let Some(member) = group.human_of(&sender) else {
                continue;
            };
            let outcome = self
                .post_json(
                    &member.base_url,
                    Shared::group_path(group_id, "/receipts"),
                    json!({"messageIds":ids}),
                    &sender,
                    Some(&group.access_token),
                    None,
                )
                .await;
            for id in ids {
                self.update_message_receipt(
                    group_id,
                    &id,
                    &self.instance_id,
                    "read",
                    outcome.as_ref().err().cloned(),
                )?;
            }
        }
        Ok(json!({"ok":true}))
    }
}
