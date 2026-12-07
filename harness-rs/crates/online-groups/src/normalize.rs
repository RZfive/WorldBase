//! Reading records back out of JSON, as forgivingly as the `normalize*`
//! functions of the TypeScript store were.
//!
//! Everything here takes untrusted JSON: a file that may be from an older
//! version or half written, a request from another instance, a call from the
//! window. A field that is missing or of the wrong kind gets the value the
//! store always gave it; an entry that cannot stand on its own is dropped and
//! the rest of the file is kept.
//!
//! What is read is also bounded ([`GroupRecord::keep_within_limits`] says
//! which counts). The TypeScript store read a record from another member as
//! long as it liked, and so a copy of a group was as large as whoever sent it.
//! A record this instance wrote itself is within every bound to begin with,
//! and comes out as it went in.

use serde_json::Value;

use crate::text::{cut, now_iso, sanitize_id, sanitize_member_id, sanitize_text, trim};
use crate::types::*;

fn cut_field(value: Option<&Value>, limit: usize) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(|text| cut(text, limit).to_string())
}

/// A string field as it came, and no longer than `limit`.
fn kept_field(value: Option<&Value>, limit: usize) -> String {
    cut_field(value, limit).unwrap_or_default()
}

/// An id on a record, as it came and no longer than a record keeps one.
fn kept_id(value: Option<&Value>) -> String {
    kept_field(value, RECORD_ID_MAX)
}

fn cut_trimmed_field(value: Option<&Value>, limit: usize) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(|text| cut(trim(text), limit).to_string())
}

fn cut_trimmed_or(value: Option<&Value>, limit: usize, fallback: &str) -> String {
    cut_trimmed_field(value, limit).unwrap_or_else(|| fallback.to_string())
}

/// The same, where a text that reads as nothing is as good as none. What
/// `sanitizeText(value, max) || fallback` said, as against
/// `typeof value === 'string' ? … : fallback`, which keeps an empty text.
fn cut_trimmed_or_nothing(value: Option<&Value>, limit: usize, fallback: &str) -> String {
    cut_trimmed_field(value, limit)
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn string_or(value: Option<&Value>, fallback: &str) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        _ => fallback.to_string(),
    }
}

/// The first four characters of a name, for the picture beside it.
pub(crate) fn normalize_avatar(value: &Value) -> String {
    match value {
        Value::String(text) => avatar_of(text),
        _ => String::new(),
    }
}

/// The same, of text known to be one.
fn avatar_of(text: &str) -> String {
    trim(text).chars().take(4).collect()
}

/// A known background, or the usual one.
pub(crate) fn normalize_background(value: &Value) -> Background {
    value
        .as_str()
        .and_then(Background::parse)
        .unwrap_or(Background::DEFAULT)
}

/// Up to six distinct short tags.
pub(crate) fn normalize_tags(value: &Value) -> Vec<String> {
    let Value::Array(items) = value else {
        return Vec::new();
    };
    let mut tags: Vec<String> = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else { continue };
        let tag = cut(trim(text), 16);
        if tag.is_empty() || tags.iter().any(|kept| kept == tag) {
            continue;
        }
        tags.push(tag.to_string());
        if tags.len() >= MAX_TAGS {
            break;
        }
    }
    tags
}

/// `open` and `invite-only` are kept; anything else, including the `request`
/// of groups saved before the policy could be chosen, reads as `approval`, so
/// a newer peer's value never widens who may join on an older one.
pub(crate) fn normalize_join_policy(value: &Value) -> JoinPolicy {
    value
        .as_str()
        .and_then(JoinPolicy::parse)
        .unwrap_or(JoinPolicy::Approval)
}

impl Identity {
    /// A saved identity, with anything missing filled in as the store always
    /// filled it. `None` is a file that could not be read at all.
    pub fn normalize(value: Option<&Value>) -> Self {
        let timestamp = now_iso();
        let field = |key: &str| value.and_then(|record| record.get(key));
        let instance_id = match field("instanceId").and_then(Value::as_str) {
            Some(text) if !trim(text).is_empty() => sanitize_id(trim(text)),
            _ => crate::text::new_instance_id(),
        };
        Self {
            instance_id,
            display_name: cut_trimmed_or_nothing(field("displayName"), 80, defaults::DISPLAY_NAME),
            role: cut_trimmed_or(field("role"), 80, ""),
            avatar: normalize_avatar(field("avatar").unwrap_or(&Value::Null)),
            background: normalize_background(field("background").unwrap_or(&Value::Null)),
            tags: normalize_tags(field("tags").unwrap_or(&Value::Null)),
            discovery_enabled: matches!(field("discoveryEnabled"), Some(Value::Bool(true))),
            advertise_groups: !matches!(field("advertiseGroups"), Some(Value::Bool(false))),
            created_at: string_or(field("createdAt"), &timestamp),
            updated_at: string_or(field("updatedAt"), &timestamp),
        }
    }

    /// The same from fields that came from the window: only what is given is
    /// changed.
    pub(crate) fn with_edits(&self, input: &Value) -> Self {
        let field = |key: &str| crate::text::defined(input, key);
        let mut next = self.clone();
        if let Some(value) = field("displayName") {
            next.display_name = sanitize_text(value, 80);
        }
        if let Some(value) = field("role") {
            next.role = sanitize_text(value, 80);
        }
        if let Some(value) = field("avatar") {
            next.avatar = normalize_avatar(value);
        }
        if let Some(value) = field("background") {
            next.background = normalize_background(value);
        }
        if let Some(value) = field("tags") {
            next.tags = normalize_tags(value);
        }
        if let Some(Value::Bool(flag)) = field("discoveryEnabled") {
            next.discovery_enabled = *flag;
        }
        // Any value but an explicit `false` leaves advertising on, as it was.
        if let Some(value) = field("advertiseGroups") {
            next.advertise_groups = !matches!(value, Value::Bool(false));
        }
        next
    }
}

impl Member {
    /// One roster row. `None` for anything without a peer id: a row that
    /// names nobody cannot be reconciled with another copy of the roster.
    pub fn normalize(value: &Value) -> Option<Self> {
        let record = value.as_object()?;
        let peer_id_text = record.get("peerId").and_then(Value::as_str)?;
        if trim(peer_id_text).is_empty() {
            return None;
        }
        let timestamp = now_iso();
        let peer_id = sanitize_id(peer_id_text);
        // Anything but the word `agent` is a person, as it always was.
        let kind = record
            .get("kind")
            .and_then(Value::as_str)
            .and_then(MemberKind::parse)
            .unwrap_or(MemberKind::Human);
        let agent_id = if kind == MemberKind::Agent {
            record
                .get("agentId")
                .and_then(Value::as_str)
                .map(sanitize_id)
                .filter(|id| !id.is_empty())
        } else {
            None
        };
        let suffix = match kind {
            MemberKind::Agent => format!("agent:{}", agent_id.as_deref().unwrap_or("unknown")),
            MemberKind::Human => "human".to_string(),
        };
        let access_role = record
            .get("accessRole")
            .and_then(Value::as_str)
            .and_then(AccessRole::parse)
            .unwrap_or(AccessRole::Member);
        Some(Self {
            // The id is made from the peer and the Agent, never taken from the
            // row: a remote payload must not be able to land on another
            // member's row by reusing its id.
            id: sanitize_member_id(&format!("{peer_id}:{suffix}")),
            peer_id,
            peer_name: cut_trimmed_or(record.get("peerName"), 80, defaults::DISPLAY_NAME),
            kind,
            role: cut_trimmed_or(record.get("role"), 80, ""),
            avatar: normalize_avatar(record.get("avatar").unwrap_or(&Value::Null)),
            background: normalize_background(record.get("background").unwrap_or(&Value::Null)),
            tags: normalize_tags(record.get("tags").unwrap_or(&Value::Null)),
            access_role: if kind == MemberKind::Agent {
                AccessRole::Member
            } else {
                access_role
            },
            base_url: cut_field(record.get("baseUrl"), BASE_URL_MAX)
                .map(|url| crate::text::normalize_base_url(&url))
                .unwrap_or_default(),
            agent_runtime: record
                .get("agentRuntime")
                .and_then(Value::as_str)
                .and_then(AgentRuntime::parse)
                .filter(|_| agent_id.is_some()),
            agent_name: cut_trimmed_field(record.get("agentName"), 80),
            agent_icon: cut_field(record.get("agentIcon"), 16),
            agent_description: cut_trimmed_field(
                record.get("agentDescription"),
                AGENT_DESCRIPTION_MAX,
            ),
            role_updated_at: if kind == MemberKind::Human {
                cut_field(record.get("roleUpdatedAt"), TIMESTAMP_MAX)
            } else {
                None
            },
            joined_at: cut_field(record.get("joinedAt"), TIMESTAMP_MAX)
                .unwrap_or_else(|| timestamp.clone()),
            updated_at: cut_field(record.get("updatedAt"), TIMESTAMP_MAX)
                .unwrap_or_else(|| timestamp.clone()),
            agent_id,
        })
    }
}

impl Attachment {
    /// A file as a message lists it. `None` for anything that is not an
    /// entry with an id. What it says of the file is kept as written and no
    /// longer than a record keeps it; how large it says the file is is not
    /// cut, since a size cut to the limit would describe a file that is not
    /// there. A file that is over the limit is left out of the message
    /// instead ([`Message::normalize`]).
    pub fn normalize(value: &Value) -> Option<Self> {
        let record = value.as_object()?;
        let id = cut_field(Some(record.get("id")?), RECORD_ID_MAX)?;
        Some(Self {
            id,
            name: kept_field(record.get("name"), ATTACHMENT_NAME_MAX),
            mime_type: kept_field(record.get("mimeType"), ATTACHMENT_MIME_MAX),
            size: crate::text::non_negative_count(record.get("size").unwrap_or(&Value::Null)),
            sha256: kept_field(record.get("sha256"), ATTACHMENT_DIGEST_MAX),
            source_peer_id: kept_id(record.get("sourcePeerId")),
        })
    }
}

/// The files a message lists, as far as a message may carry them: so many,
/// none larger than a file may be, and not more together than a message may
/// upload. What is over is left out whole from where it comes, and what comes
/// after it is looked at all the same.
fn listed_files(value: Option<&Value>) -> Vec<Attachment> {
    let Some(Value::Array(items)) = value else {
        return Vec::new();
    };
    let mut kept: Vec<Attachment> = Vec::new();
    let mut total: u64 = 0;
    for item in items {
        let Some(attachment) = Attachment::normalize(item) else {
            continue;
        };
        if kept.len() >= MAX_ATTACHMENTS_PER_MESSAGE
            || attachment.size > MAX_FILE_BYTES as u64
            || total.saturating_add(attachment.size) > MAX_TOTAL_UPLOAD_BYTES as u64
        {
            continue;
        }
        total += attachment.size;
        kept.push(attachment);
    }
    kept
}

impl Message {
    /// A message as it was saved or as it arrived. `None` for one that has no
    /// id or no time: a message that cannot be placed in the timeline is not
    /// a message. Everything on it is kept as written and no longer than a
    /// record keeps it.
    pub fn normalize(value: &Value) -> Option<Self> {
        let record = value.as_object()?;
        let id = cut_field(Some(record.get("id")?), RECORD_ID_MAX)?;
        let created_at = cut_field(Some(record.get("createdAt")?), TIMESTAMP_MAX)?;
        // Anything but `agent` and `system` was said by a person.
        let kind = record
            .get("kind")
            .and_then(Value::as_str)
            .and_then(MessageKind::parse)
            .unwrap_or(MessageKind::Human);
        // Of what is there only as a string, and only where it is.
        let said = |key: &str| {
            record
                .get(key)
                .and_then(Value::as_str)
                .map(|text| cut(text, RECORD_ID_MAX).to_string())
        };
        // A list that is there stays a list, an empty one too: the store
        // wrote an empty one rather than none.
        let tags = |key: &str| match record.get(key) {
            Some(Value::Array(_)) => Some(normalize_tags(record.get(key).unwrap_or(&Value::Null))),
            _ => None,
        };
        let named = |key: &str| match record.get(key) {
            Some(Value::Array(items)) => Some(
                items
                    .iter()
                    .filter_map(|item| item.as_str())
                    .take(MENTION_MAX)
                    .map(|id| cut(id, RECORD_ID_MAX).to_string())
                    .collect(),
            ),
            _ => None,
        };
        Some(Self {
            reactions: record
                .get("reactions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(MAX_MEMBERS_PER_GROUP * REACTION_EMOJI.len())
                .filter_map(|v| serde_json::from_value::<MessageReaction>(v.clone()).ok())
                .filter(|r| {
                    !r.peer_id.is_empty()
                        && r.peer_id.len() <= RECORD_ID_MAX
                        && REACTION_EMOJI.contains(&r.emoji.as_str())
                        && r.revision > 0
                })
                .collect(),
            receipts: record
                .get("receipts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(MAX_MEMBERS_PER_GROUP)
                .filter_map(|v| serde_json::from_value::<MessageReceipt>(v.clone()).ok())
                .filter(|r| {
                    matches!(
                        r.status.as_str(),
                        "pending" | "delivered" | "read" | "failed"
                    )
                })
                .collect(),
            reply_to: said("replyTo"),
            id,
            group_id: kept_id(record.get("groupId")),
            sender_peer_id: kept_id(record.get("senderPeerId")),
            sender_name: kept_field(record.get("senderName"), 80),
            sender_role: kept_field(record.get("senderRole"), 80),
            sender_avatar: record
                .get("senderAvatar")
                .and_then(Value::as_str)
                .map(avatar_of),
            sender_background: record.get("senderBackground").map(normalize_background),
            sender_tags: tags("senderTags"),
            kind,
            content: kept_field(record.get("content"), MAX_MESSAGE_CHARS),
            attachments: listed_files(record.get("attachments")),
            created_at,
            delegation_id: said("delegationId"),
            mention_peer_ids: named("mentionPeerIds"),
        })
    }
}

impl Delegation {
    /// A delegation as it was saved or as it arrived. `None` for one with no
    /// id or with a status this build has never heard of. What it says is
    /// kept as written and no longer than a delegation keeps it.
    pub fn normalize(value: &Value) -> Option<Self> {
        let record = value.as_object()?;
        let id = cut_field(Some(record.get("id")?), RECORD_ID_MAX)?;
        let status = DelegationStatus::parse(record.get("status")?.as_str()?)?;
        let field = |key: &str, limit: usize| kept_field(record.get(key), limit);
        let text = |key: &str, limit: usize| cut_field(record.get(key), limit);
        Some(Self {
            id,
            group_id: kept_id(record.get("groupId")),
            from_peer_id: kept_id(record.get("fromPeerId")),
            from_name: field("fromName", 80),
            from_agent_id: text("fromAgentId", RECORD_ID_MAX),
            from_agent_name: text("fromAgentName", 80),
            to_agent_member_id: kept_id(record.get("toAgentMemberId")),
            to_agent_name: field("toAgentName", 80),
            to_owner_peer_id: kept_id(record.get("toOwnerPeerId")),
            task: field("task", DELEGATION_TASK_MAX),
            context: text("context", DELEGATION_CONTEXT_MAX),
            source_message_id: text("sourceMessageId", RECORD_ID_MAX),
            status,
            created_at: field("createdAt", TIMESTAMP_MAX),
            updated_at: field("updatedAt", TIMESTAMP_MAX),
            decided_at: text("decidedAt", TIMESTAMP_MAX),
            result: text("result", DELEGATION_RESULT_MAX),
            error: text("error", DELEGATION_ERROR_MAX),
        })
    }
}

impl GroupRecord {
    /// A group as it was saved or as another member has it, every row and
    /// entry brought into shape. `None` for anything without an id.
    ///
    /// Messages and delegations that name another group than the one they are
    /// in are left out.
    pub fn normalize(value: &Value) -> Option<Self> {
        let record = value.as_object()?;
        let raw_id = record.get("id")?.as_str()?;
        if trim(raw_id).is_empty() {
            return None;
        }
        let timestamp = now_iso();
        let owner_peer_id = string_or(record.get("ownerPeerId"), "");
        let owner_peer_id = sanitize_id(&owner_peer_id);
        let mut members: Vec<Member> = Vec::new();
        if let Some(Value::Array(items)) = record.get("members") {
            members.extend(items.iter().filter_map(Member::normalize));
        }
        // Exactly the owner's own row carries the owner role, whatever a
        // remote copy of the roster says: the local role is read off that row.
        for member in &mut members {
            if member.kind != MemberKind::Human {
                continue;
            }
            if member.peer_id == owner_peer_id {
                member.access_role = AccessRole::Owner;
            } else if member.access_role == AccessRole::Owner {
                member.access_role = AccessRole::Member;
            }
        }
        let in_this_group = |entry: &Value| {
            entry.as_object().is_some_and(|fields| {
                fields.get("id").is_some_and(Value::is_string)
                    && fields.get("groupId").and_then(Value::as_str) == Some(raw_id)
            })
        };
        let mut messages: Vec<Message> = Vec::new();
        if let Some(Value::Array(items)) = record.get("messages") {
            for item in items.iter().filter(|item| in_this_group(item)) {
                // A malformed entry is skipped rather than voiding the group.
                if let Some(message) = Message::normalize(item) {
                    messages.push(message);
                }
            }
        }
        let mut delegations: Vec<Delegation> = Vec::new();
        if let Some(Value::Array(items)) = record.get("delegations") {
            delegations.extend(
                items
                    .iter()
                    .filter(|item| in_this_group(item))
                    .filter_map(Delegation::normalize),
            );
        }
        // Who the owner took out, one entry per instance, the later moment
        // winning: a record that says both that somebody was taken out at one
        // time and at another is read as the later of them.
        let mut removed_members: Vec<RemovedMember> = Vec::new();
        if let Some(Value::Array(items)) = record.get("removedMembers") {
            for item in items {
                let Some(fields) = item.as_object() else {
                    continue;
                };
                let instance_id = sanitize_id(&string_or(fields.get("instanceId"), ""));
                let Some(removed_at) =
                    cut_field(fields.get("removedAt"), TIMESTAMP_MAX).filter(|at| !at.is_empty())
                else {
                    continue;
                };
                if instance_id.is_empty() {
                    continue;
                }
                match removed_members
                    .iter()
                    .position(|entry| entry.instance_id == instance_id)
                {
                    Some(at) => {
                        if removed_members[at].removed_at < removed_at {
                            removed_members[at].removed_at = removed_at;
                        }
                    }
                    None => removed_members.push(RemovedMember {
                        instance_id,
                        removed_at,
                    }),
                }
            }
        }
        let mut group = Self {
            id: sanitize_id(raw_id),
            name: cut_trimmed_or_nothing(record.get("name"), 80, defaults::GROUP_NAME),
            icon: cut_field(record.get("icon"), 16),
            description: cut_trimmed_or(record.get("description"), 1000, ""),
            owner_peer_id,
            hosted: record
                .get("hosted")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            owner_name: cut_trimmed_or(record.get("ownerName"), 80, ""),
            access_role: record
                .get("accessRole")
                .and_then(Value::as_str)
                .and_then(AccessRole::parse)
                .unwrap_or(AccessRole::Member),
            join_policy: normalize_join_policy(record.get("joinPolicy").unwrap_or(&Value::Null)),
            created_at: cut_field(record.get("createdAt"), TIMESTAMP_MAX)
                .unwrap_or_else(|| timestamp.clone()),
            updated_at: cut_field(record.get("updatedAt"), TIMESTAMP_MAX)
                .unwrap_or_else(|| timestamp.clone()),
            settings_updated_at: match (
                record.get("settingsUpdatedAt").and_then(Value::as_str),
                record.get("createdAt").and_then(Value::as_str),
            ) {
                (Some(at), _) => cut(at, TIMESTAMP_MAX).to_string(),
                (None, Some(at)) => cut(at, TIMESTAMP_MAX).to_string(),
                (None, None) => timestamp,
            },
            members,
            messages,
            delegations,
            access_token: kept_field(record.get("accessToken"), TOKEN_MAX),
            invite_token: kept_field(record.get("inviteToken"), TOKEN_MAX),
            removed_members,
        };
        group.keep_within_limits();
        Some(group)
    }
}

impl InboxItem {
    /// One inbox entry. `None` for anything without an id, a group or a group
    /// name.
    pub fn normalize(value: &Value) -> Option<Self> {
        let record = value.as_object()?;
        let raw_id = record.get("id")?.as_str()?;
        let there = |key: &str| record.get(key).is_some_and(crate::text::truthy);
        if trim(raw_id).is_empty() || !there("groupId") || !there("groupName") {
            return None;
        }
        let timestamp = now_iso();
        // Anything but the one word it takes is the first of the list.
        let said = |key: &str| record.get(key).and_then(Value::as_str);
        let r#type = said("type")
            .and_then(InboxType::parse)
            .unwrap_or(InboxType::Invitation);
        let direction = said("direction")
            .and_then(InboxDirection::parse)
            .unwrap_or(InboxDirection::Incoming);
        let status = said("status")
            .and_then(InboxStatus::parse)
            .unwrap_or(InboxStatus::Pending);
        // A malformed name would have thrown where the group name is trimmed;
        // here only that entry is lost.
        let group_name = record.get("groupName").and_then(Value::as_str)?;
        Some(Self {
            id: sanitize_id(raw_id),
            r#type,
            direction,
            group_id: sanitize_id(record.get("groupId").and_then(Value::as_str).unwrap_or("")),
            group_name: cut(trim(group_name), 80).to_string(),
            group_icon: cut_field(record.get("groupIcon"), 16),
            group_description: cut_trimmed_or(record.get("groupDescription"), 1000, ""),
            from_peer_id: sanitize_id(&string_or(record.get("fromPeerId"), "")),
            from_name: cut_trimmed_or(record.get("fromName"), 80, defaults::DISPLAY_NAME),
            from_role: cut_trimmed_or(record.get("fromRole"), 80, ""),
            from_avatar: normalize_avatar(record.get("fromAvatar").unwrap_or(&Value::Null)),
            from_background: normalize_background(
                record.get("fromBackground").unwrap_or(&Value::Null),
            ),
            from_tags: normalize_tags(record.get("fromTags").unwrap_or(&Value::Null)),
            // Kept of what came in from another instance, and of nothing this
            // instance sent: the code belongs to the sender it was written for.
            from_safety_code: (direction == InboxDirection::Incoming)
                .then(|| kept_safety_code(record.get("fromSafetyCode").and_then(Value::as_str)))
                .flatten(),
            // Who passed it on, as an id: kept of a request that came in, and
            // only where one is named.
            forwarded_by: (r#type == InboxType::JoinRequest
                && direction == InboxDirection::Incoming)
                .then(|| {
                    record
                        .get("forwardedBy")
                        .and_then(Value::as_str)
                        .map(sanitize_id)
                })
                .flatten()
                .filter(|peer| !peer.is_empty()),
            base_url: cut_field(record.get("baseUrl"), BASE_URL_MAX)
                .map(|url| crate::text::normalize_base_url(&url))
                .unwrap_or_default(),
            to_peer_id: record
                .get("toPeerId")
                .and_then(Value::as_str)
                .map(sanitize_id)
                .filter(|peer| !peer.is_empty()),
            answerable_by: normalize_answerable_by(record.get("answerableBy")),
            role: cut_trimmed_or(record.get("role"), 80, ""),
            // Kept whole, as it was: a credential is compared, never tidied.
            invite_token: record
                .get("inviteToken")
                .and_then(Value::as_str)
                .map(String::from),
            direct_join: match (r#type, direction, record.get("directJoin")) {
                (InboxType::JoinRequest, InboxDirection::Incoming, Some(Value::Bool(true))) => {
                    Some(true)
                }
                _ => None,
            },
            note: cut_trimmed_field(record.get("note"), 500),
            status,
            created_at: string_or(record.get("createdAt"), &timestamp),
            updated_at: string_or(record.get("updatedAt"), &timestamp),
            error: cut_field(record.get("error"), 1000),
        })
    }
}

/// The instances named as able to answer a request to join: ids, each once,
/// at most [`MAX_ANSWERABLE_BY`] of them. A list that names none reads as no
/// list.
pub(crate) fn normalize_answerable_by(value: Option<&Value>) -> Option<Vec<String>> {
    let Value::Array(items) = value? else {
        return None;
    };
    let mut named: Vec<String> = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else { continue };
        let id = sanitize_id(text);
        if id.is_empty() || named.iter().any(|kept| kept == &id) {
            continue;
        }
        named.push(id);
        if named.len() >= MAX_ANSWERABLE_BY {
            break;
        }
    }
    (!named.is_empty()).then_some(named)
}

/// A safety code as one is kept: tidied and bounded, and none where nothing
/// readable was given. Bounded, because the code is shown beside a name and
/// one written by a peer is as long as that peer likes.
pub(crate) fn kept_safety_code(value: Option<&str>) -> Option<String> {
    value
        .map(|code| cut(trim(code), SAFETY_CODE_MAX).to_string())
        .filter(|code| !code.is_empty())
}

impl PublicSummary {
    /// The groups another instance offers, from its profile: at most thirty,
    /// and only entries with an id and a name.
    pub fn read_list(value: &Value) -> Vec<Self> {
        let Value::Array(items) = value else {
            return Vec::new();
        };
        items
            .iter()
            .take(MAX_PUBLIC_SUMMARIES)
            .filter_map(|raw| {
                let record = raw.as_object()?;
                record.get("id")?.as_str()?;
                record.get("name")?.as_str()?;
                Some(Self {
                    id: sanitize_text(record.get("id").unwrap_or(&Value::Null), 120),
                    name: sanitize_text(record.get("name").unwrap_or(&Value::Null), 80),
                    icon: Some(sanitize_text(
                        record.get("icon").unwrap_or(&Value::Null),
                        16,
                    ))
                    .filter(|icon| !icon.is_empty()),
                    member_count: member_count(record.get("memberCount").unwrap_or(&Value::Null)),
                    owner_name: sanitize_text(record.get("ownerName").unwrap_or(&Value::Null), 80),
                    join_policy: normalize_join_policy(
                        record.get("joinPolicy").unwrap_or(&Value::Null),
                    ),
                })
            })
            .collect()
    }
}

fn member_count(value: &Value) -> u32 {
    crate::text::non_negative_count(value).min(u32::MAX as u64) as u32
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn what_a_record_says_is_read_no_longer_than_a_record_keeps_it() {
        let long = |unit: &str, times: usize| unit.repeat(times);

        // A file a message lists. How large it says the file is is as
        // written: cut, it would be the size of a file that is not there.
        let file = Attachment::normalize(&json!({
            "id": long("f", 500),
            "name": long("n", 500),
            "mimeType": long("m", 500),
            "size": MAX_FILE_BYTES as u64 + 1,
            "sha256": long("a", 500),
            "sourcePeerId": long("p", 500),
        }))
        .expect("a file");
        assert_eq!(file.id.chars().count(), RECORD_ID_MAX);
        assert_eq!(file.name.chars().count(), ATTACHMENT_NAME_MAX);
        assert_eq!(file.mime_type.chars().count(), ATTACHMENT_MIME_MAX);
        assert_eq!(file.sha256.chars().count(), ATTACHMENT_DIGEST_MAX);
        assert_eq!(file.source_peer_id.chars().count(), RECORD_ID_MAX);
        assert_eq!(file.size, MAX_FILE_BYTES as u64 + 1);

        // A message.
        let message = Message::normalize(&json!({
            "id": long("m", 500),
            "groupId": long("g", 500),
            "senderPeerId": long("p", 500),
            "senderName": long("名", 500),
            "senderRole": long("职", 500),
            "senderAvatar": "  名职签片人  ",
            "senderBackground": "aurora",
            "senderTags": (0..30)
                .map(|n| json!(format!("{n}-{}", long("签", 40))))
                .collect::<Vec<_>>(),
            "kind": "human",
            "content": long("字", MAX_MESSAGE_CHARS + 500),
            "attachments": [],
            "createdAt": long("2", 500),
            "delegationId": long("d", 500),
            "mentionPeerIds": (0..200)
                .map(|n| json!(format!("{n}-{}", long("p", 300))))
                .collect::<Vec<_>>(),
        }))
        .expect("a message");
        assert_eq!(message.id.chars().count(), RECORD_ID_MAX);
        assert_eq!(message.group_id.chars().count(), RECORD_ID_MAX);
        assert_eq!(message.sender_peer_id.chars().count(), RECORD_ID_MAX);
        assert_eq!(message.sender_name.chars().count(), 80);
        assert_eq!(message.sender_role.chars().count(), 80);
        assert_eq!(message.sender_avatar.as_deref(), Some("名职签片"));
        assert_eq!(message.sender_tags.as_ref().map(Vec::len), Some(MAX_TAGS));
        assert_eq!(message.content.chars().count(), MAX_MESSAGE_CHARS);
        assert_eq!(message.created_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(
            message.delegation_id.as_ref().map(String::len),
            Some(RECORD_ID_MAX)
        );
        let named = message.mention_peer_ids.expect("the list is there");
        assert_eq!(named.len(), MENTION_MAX);
        assert_eq!(named[0].chars().count(), RECORD_ID_MAX);

        // So many files with one message.
        let small = |id: &str| json!({ "id": id, "size": 10, "sha256": "0".repeat(64) });
        fn ids(message: &Message) -> Vec<&str> {
            message
                .attachments
                .iter()
                .map(|file| file.id.as_str())
                .collect()
        }
        let eight: Vec<Value> = (0..8).map(|n| small(&format!("file-{n}"))).collect();
        let with_files =
            Message::normalize(&json!({ "id": "m", "createdAt": "now", "attachments": eight }))
                .expect("a message");
        assert_eq!(
            ids(&with_files),
            ["file-0", "file-1", "file-2", "file-3", "file-4"]
        );

        // None over the size of a file, and not more together than a message
        // carries; what comes after one that is over is looked at all the same.
        let mebibyte = 1024 * 1024;
        let sized = |id: &str, mebibytes: usize| json!({ "id": id, "size": mebibytes * mebibyte, "sha256": "0".repeat(64) });
        let with_sizes = Message::normalize(&json!({
            "id": "m",
            "createdAt": "now",
            "attachments": [
                json!({ "id": "too-big", "size": MAX_FILE_BYTES as u64 + 1, "sha256": "0".repeat(64) }),
                sized("a", 4),
                sized("b", 4),
                sized("c", 3),
                sized("d", 1),
                json!({ "no id": true }),
            ],
        }))
        .expect("a message");
        assert_eq!(ids(&with_sizes), ["a", "c"]);

        // A delegation.
        let delegation = Delegation::normalize(&json!({
            "id": long("d", 500),
            "groupId": long("g", 500),
            "fromPeerId": long("p", 500),
            "fromName": long("名", 500),
            "fromAgentId": long("a", 500),
            "fromAgentName": long("名", 500),
            "toAgentMemberId": long("t", 500),
            "toAgentName": long("名", 500),
            "toOwnerPeerId": long("o", 500),
            "task": long("任", DELEGATION_TASK_MAX + 500),
            "context": long("文", DELEGATION_CONTEXT_MAX + 500),
            "status": "pending_owner_approval",
            "createdAt": long("2", 500),
            "updatedAt": long("2", 500),
            "decidedAt": long("2", 500),
            "result": long("果", DELEGATION_RESULT_MAX + 500),
            "error": long("错", DELEGATION_ERROR_MAX + 500),
        }))
        .expect("a delegation");
        assert_eq!(delegation.id.chars().count(), RECORD_ID_MAX);
        assert_eq!(delegation.from_name.chars().count(), 80);
        assert_eq!(delegation.to_agent_name.chars().count(), 80);
        assert_eq!(
            delegation.from_agent_id.as_ref().map(String::len),
            Some(RECORD_ID_MAX)
        );
        assert_eq!(delegation.task.chars().count(), DELEGATION_TASK_MAX);
        assert_eq!(
            delegation.context.as_ref().map(|text| text.chars().count()),
            Some(DELEGATION_CONTEXT_MAX)
        );
        assert_eq!(delegation.updated_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(
            delegation.result.as_ref().map(|text| text.chars().count()),
            Some(DELEGATION_RESULT_MAX)
        );
        assert_eq!(
            delegation.error.as_ref().map(|text| text.chars().count()),
            Some(DELEGATION_ERROR_MAX)
        );

        // A row, an inbox entry, and the group itself.
        let member = Member::normalize(&json!({
            "peerId": "worldbase-someone",
            "baseUrl": format!("https://{}", long("x", 1000)),
            "joinedAt": long("2", 500),
            "updatedAt": long("2", 500),
            "roleUpdatedAt": long("2", 500),
        }))
        .expect("a row");
        assert_eq!(member.base_url.chars().count(), BASE_URL_MAX);
        assert_eq!(member.joined_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(member.updated_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(
            member.role_updated_at.as_ref().map(String::len),
            Some(TIMESTAMP_MAX)
        );

        let entry = InboxItem::normalize(&json!({
            "id": "an-entry",
            "groupId": "online_x",
            "groupName": "Named",
            "baseUrl": format!("https://{}", long("x", 1000)),
        }))
        .expect("an inbox entry");
        assert_eq!(entry.base_url.chars().count(), BASE_URL_MAX);

        let group = GroupRecord::normalize(&json!({
            "id": "online_x",
            "createdAt": long("2", 500),
            "updatedAt": long("2", 500),
            "settingsUpdatedAt": long("2", 500),
            "accessToken": long("a", 500),
            "inviteToken": long("i", 500),
        }))
        .expect("a group");
        assert_eq!(group.created_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(group.updated_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(group.settings_updated_at.chars().count(), TIMESTAMP_MAX);
        assert_eq!(group.access_token.chars().count(), TOKEN_MAX);
        assert_eq!(group.invite_token.chars().count(), TOKEN_MAX);
    }
}
