//! Making, editing, inviting into and leaving groups; the identity this
//! instance goes by; and the requests this instance sends to a whole group
//! at once.
//!
//! Who may do what is read off the roster, and nowhere else: the owner's
//! row, and whoever has been made an admin.

use std::sync::Arc;

use futures::future::join_all;
use serde_json::{json, Map, Value};
use worldbase_lan::bridge::event;
use worldbase_lan::channel::PeerLink;

use super::{encode_uri_component, spawn, Shared};
use crate::error::{GroupError, GroupResult};
use crate::messages as msg;
use crate::text::{
    decode_base64, defined, encode_base64, new_group_id, now_iso, random_hex, random_uuid,
    sanitize_id, sanitize_text, sha256_hex, truthy,
};
use crate::types::*;

/// A file that goes with a message: what the message lists, and the bytes.
#[derive(Debug, Clone)]
pub(crate) struct PreparedAttachment {
    pub metadata: Attachment,
    pub data_base64: String,
}

/// The bytes of a file as they go over the channel, by the id the message
/// lists them under.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CarriedFile {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
}

impl PreparedAttachment {
    pub(crate) fn carried(&self) -> CarriedFile {
        CarriedFile {
            id: self.metadata.id.clone(),
            name: self.metadata.name.clone(),
            mime_type: self.metadata.mime_type.clone(),
            data_base64: self.data_base64.clone(),
        }
    }
}

/// Why nothing is sent to a peer, in the words a person reads next to its
/// name.
pub(crate) fn peer_link_problem(link: PeerLink) -> &'static str {
    match link {
        PeerLink::Outdated => msg::LINK_OUTDATED,
        PeerLink::Untrusted => msg::LINK_UNTRUSTED,
        PeerLink::Secure | PeerLink::Invalid => msg::LINK_INVALID,
    }
}

/// A person's row, with what the store fills in where nothing is said: no
/// Agent, and no moment the role was last changed.
///
/// One parameter for each field a caller has a say in, which is more than
/// most functions take: a struct built at every call would say the same at
/// more length.
#[allow(clippy::too_many_arguments)]
pub(crate) fn human_row(
    peer_id: &str,
    peer_name: String,
    role: String,
    avatar: String,
    background: Background,
    tags: Vec<String>,
    access_role: AccessRole,
    base_url: String,
    at: &str,
) -> Member {
    Member {
        id: Member::human_id(peer_id),
        peer_id: peer_id.to_string(),
        peer_name,
        kind: MemberKind::Human,
        role,
        avatar,
        background,
        tags,
        access_role,
        base_url,
        agent_id: None,
        agent_runtime: None,
        agent_name: None,
        agent_icon: None,
        agent_description: None,
        role_updated_at: None,
        joined_at: at.to_string(),
        updated_at: at.to_string(),
    }
}

/// What an invitation says: enough for the other person to know what they
/// are being invited to, and the credential their answer is checked against.
/// `base_url` is where this instance can be reached to give it.
pub(crate) fn invitation_body(
    group: &GroupRecord,
    identity: &Identity,
    invite_token: &str,
    role: &str,
    base_url: &str,
) -> Value {
    let mut body = Map::new();
    body.insert("invitationId".to_string(), json!(random_uuid()));
    body.insert("groupId".to_string(), json!(group.id));
    body.insert("groupName".to_string(), json!(group.name));
    if let Some(icon) = &group.icon {
        body.insert("groupIcon".to_string(), json!(icon));
    }
    body.insert("groupDescription".to_string(), json!(group.description));
    body.insert("inviterPeerId".to_string(), json!(identity.instance_id));
    body.insert("inviterName".to_string(), json!(identity.display_name));
    body.insert("inviterRole".to_string(), json!(identity.role));
    body.insert("inviterAvatar".to_string(), json!(identity.avatar));
    body.insert("inviterBackground".to_string(), json!(identity.background));
    body.insert("inviterTags".to_string(), json!(identity.tags));
    body.insert(
        "role".to_string(),
        json!(sanitize_text(&Value::String(role.to_string()), 80)),
    );
    body.insert("inviteToken".to_string(), json!(invite_token));
    body.insert("baseUrl".to_string(), json!(base_url));
    body.insert("createdAt".to_string(), json!(now_iso()));
    Value::Object(body)
}

/// The people a message @-names, left out when it names nobody.
pub(crate) fn mentioned_peers(
    content: &str,
    group: &GroupRecord,
    sender_peer_id: &str,
) -> Option<Vec<String>> {
    let humans: Vec<MentionableHuman> = group.humans().map(MentionableHuman::of).collect();
    let named = crate::mentions::resolve_online_group_mentions(content, &humans, sender_peer_id);
    (!named.is_empty()).then_some(named)
}

impl Shared {
    /// The group as the window sees it, next to this instance's identity.
    pub(crate) fn group_view(&self, group_id: &str) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        Ok(json!({ "group": group.view(), "identity": self.identity() }))
    }

    /// Saves the identity from what the window sent: only the fields that are
    /// there are changed. Every row this instance has in a group is brought
    /// in line with it and told to the others.
    pub(crate) async fn save_identity(self: &Arc<Self>, input: &Value) -> GroupResult<Value> {
        if defined(input, "displayName").is_some_and(|value| sanitize_text(value, 80).is_empty()) {
            return Err(GroupError::invalid(msg::DISPLAY_NAME_REQUIRED));
        }
        let next = self.with_state(|state| state.identity.with_edits(input));
        let saved = self
            .with_state(|state| state.store.save_identity(&next))
            .map_err(GroupError::io)?;
        self.with_state(|state| state.identity = saved);
        // A row that will not write is no reason to leave the person without
        // their new name on screen.
        if let Err(error) = self.refresh_self_member_identity().await {
            tracing::warn!(
                code = %error.code,
                message = %error.message,
                "online groups: own roster rows were not refreshed after saving the identity"
            );
        }
        self.emit("identity", None);
        self.get_state().await
    }

    /// Which group's chat this person has open and is looking at, or none.
    /// Opening a group is what clears its mark, so this is the only way the
    /// mark goes away.
    pub(crate) fn set_viewed_group(self: &Arc<Self>, group_id: Option<&str>) {
        let next = group_id.map_or_else(String::new, sanitize_id);
        let seen = self.with_state(|state| {
            state.viewed_group = (!next.is_empty()).then(|| next.clone());
            let seen = state.unread_mentions.contains(&next);
            state.unread_mentions.retain(|marked| marked != &next);
            seen
        });
        if seen {
            self.emit("mention-seen", Some(&next));
        }
    }

    pub(crate) fn notify_mention(self: &Arc<Self>, group: &GroupRecord) {
        if !self.note_mention(&group.id) {
            return;
        }
        let payload = json!({ "groupId": group.id, "groupName": group.name });
        let host = Arc::clone(&self.host);
        spawn(async move {
            host.notify(event::GROUP_MENTION_RECEIVED, payload).await;
        });
    }

    /// Somebody @-named this person in a group they are not looking at.
    fn note_mention(self: &Arc<Self>, group_id: &str) -> bool {
        let noted = self.with_state(|state| {
            if state.viewed_group.as_deref() == Some(group_id)
                || state
                    .unread_mentions
                    .iter()
                    .any(|marked| marked == group_id)
            {
                return false;
            }
            state.unread_mentions.push(group_id.to_string());
            true
        });
        if noted {
            self.emit("mentioned", Some(group_id));
        }
        noted
    }

    /// Makes a group with this instance as its only member and owner.
    pub(crate) async fn create_group(self: &Arc<Self>, input: &Value) -> GroupResult<Value> {
        let identity = self.identity();
        let field = |key: &str| input.get(key).unwrap_or(&Value::Null);
        let name = sanitize_text(field("name"), 80);
        if name.is_empty() {
            return Err(GroupError::invalid(msg::GROUP_NAME_REQUIRED));
        }
        let timestamp = now_iso();
        let own_role = Value::String(identity.role.clone());
        let role = if truthy(field("role")) {
            field("role")
        } else {
            &own_role
        };
        let role = sanitize_text(role, 80);
        let icon = sanitize_text(field("icon"), 16);
        let self_member = human_row(
            &identity.instance_id,
            identity.display_name.clone(),
            if role.is_empty() {
                defaults::ROLE.to_string()
            } else {
                role
            },
            identity.avatar.clone(),
            identity.background,
            identity.tags.clone(),
            AccessRole::Owner,
            self.self_base_url(),
            &timestamp,
        );
        let group = GroupRecord {
            hosted: false,
            id: new_group_id(),
            name,
            icon: Some(if icon.is_empty() {
                defaults::GROUP_ICON.to_string()
            } else {
                icon
            }),
            description: sanitize_text(field("description"), 1000),
            owner_peer_id: identity.instance_id.clone(),
            owner_name: identity.display_name.clone(),
            access_role: AccessRole::Owner,
            join_policy: crate::normalize::normalize_join_policy(field("joinPolicy")),
            created_at: timestamp.clone(),
            updated_at: timestamp.clone(),
            // The one moment of creation, as for the rest: what is written at
            // creation was never edited.
            settings_updated_at: timestamp,
            members: vec![self_member],
            messages: Vec::new(),
            delegations: Vec::new(),
            access_token: random_hex(32),
            invite_token: random_hex(24),
            removed_members: Vec::new(),
        };
        let saved = self.persist(&group)?;
        self.emit("group-created", Some(&saved.id));
        let invited: Vec<Value> = match input.get("invitePeerIds") {
            Some(Value::Array(ids)) if !ids.is_empty() => ids.clone(),
            _ => Vec::new(),
        };
        if !invited.is_empty() {
            // Not waited for: the group exists whether or not everybody can
            // be reached, and the person sees it at once.
            let shared = Arc::clone(self);
            let group_id = saved.id.clone();
            spawn(async move {
                if let Err(error) = shared.invite_peers(&group_id, &invited, None).await {
                    tracing::warn!(
                        code = %error.code,
                        message = %error.message,
                        "online groups: initial invitations failed"
                    );
                }
            });
        }
        Ok(saved.view())
    }

    /// Changes what a group says of itself. Name, picture and description are
    /// the owner's and the admins' to change; who may join is the owner's.
    pub(crate) async fn update_group(
        self: &Arc<Self>,
        group_id: &str,
        input: &Value,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        self.require_owner_or_admin(&group)?;
        let name = match defined(input, "name") {
            Some(value) => sanitize_text(value, 80),
            None => group.name.clone(),
        };
        if name.is_empty() {
            return Err(GroupError::invalid(msg::GROUP_NAME_REQUIRED));
        }
        if let Some(policy) = defined(input, "joinPolicy") {
            let policy = policy
                .as_str()
                .and_then(JoinPolicy::parse)
                .ok_or_else(|| GroupError::invalid(msg::JOIN_POLICY_INVALID))?;
            if policy != group.join_policy && group.owner_peer_id != self.instance_id {
                return Err(GroupError::forbidden(msg::JOIN_POLICY_OWNER_ONLY));
            }
            group.join_policy = policy;
        }
        group.name = name;
        if let Some(icon) = defined(input, "icon") {
            let icon = sanitize_text(icon, 16);
            group.icon = Some(if icon.is_empty() {
                defaults::GROUP_ICON.to_string()
            } else {
                icon
            });
        }
        if let Some(description) = defined(input, "description") {
            group.description = sanitize_text(description, 1000);
        }
        group.settings_updated_at = now_iso();
        let saved = self.persist(&group)?;
        self.broadcast_group_settings(&saved).await;
        self.emit("group-updated", Some(&saved.id));
        Ok(saved.view())
    }

    /// Invites peers to a group. Each is invited on their own: one who cannot
    /// be reached is named in `errors` and holds nobody else up.
    pub(crate) async fn invite_peers(
        self: &Arc<Self>,
        group_id: &str,
        peer_ids: &[Value],
        role: Option<&str>,
    ) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        self.require_owner_or_admin(&group)?;
        let invite_token = self.require_invite_credential(&group).await?;
        let peers = self.present_peers();
        let identity = self.identity();
        let mut wanted: Vec<String> = Vec::new();
        for id in peer_ids {
            // What the window sends is strings. Anything else is a caller
            // that has gone wrong, and is said so rather than guessed at.
            let Some(id) = id.as_str() else {
                return Err(GroupError::invalid("peerIds must be strings."));
            };
            let id = crate::text::trim(id);
            if !id.is_empty() && !wanted.iter().any(|kept| kept == id) {
                wanted.push(id.to_string());
            }
        }
        let role = role
            .filter(|role| !role.is_empty())
            .unwrap_or(defaults::ROLE);
        let outcomes = join_all(wanted.iter().map(|peer_id| {
            let group = &group;
            let peers = &peers;
            let identity = &identity;
            let invite_token = &invite_token;
            async move {
                let Some(peer) = peers.iter().find(|peer| peer.id == *peer_id) else {
                    return Err(format!("{}{peer_id}", msg::PEER_NOT_FOUND));
                };
                // Nothing goes to a peer that cannot be reached over the
                // encrypted channel, or whose certificate is not the one
                // known for it.
                if peer.link != PeerLink::Secure {
                    return Err(format!(
                        "{}: {}",
                        peer.display_name,
                        peer_link_problem(peer.link)
                    ));
                }
                let body =
                    invitation_body(group, identity, invite_token, role, &self.self_base_url());
                let peer_id = peer.id.clone();
                let peer_base_url = peer.base_url.clone();
                let display_name = peer.display_name.clone();
                self.post_json(
                    &peer_base_url,
                    "/api/online-groups/invitations".to_string(),
                    body,
                    &peer_id,
                    None,
                    None,
                )
                .await
                .map_err(|error| format!("{display_name}: {error}"))
            }
        }))
        .await;
        let mut invited = 0usize;
        let mut errors: Vec<String> = Vec::new();
        for outcome in outcomes {
            match outcome {
                Ok(_) => invited += 1,
                Err(error) => errors.push(error),
            }
        }
        Ok(json!({ "invited": invited, "errors": errors }))
    }

    /// Owner only. The change is pushed to everyone so admins can start
    /// approving and inviting right away; a peer that was offline picks the
    /// role up from the next roster sync.
    pub(crate) async fn set_member_access_role(
        self: &Arc<Self>,
        group_id: &str,
        member_peer_id: &str,
        admin: bool,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        if group.owner_peer_id != self.instance_id {
            return Err(GroupError::forbidden(msg::OWNER_SETS_ADMINS));
        }
        let peer_id = sanitize_id(member_peer_id);
        let is_the_member =
            |member: &Member| member.kind == MemberKind::Human && member.peer_id == peer_id;
        let member = group.members.iter().find(|member| is_the_member(member));
        let Some(member) = member else {
            return Err(GroupError::invalid(msg::MEMBER_NOT_IN_GROUP));
        };
        if peer_id == group.owner_peer_id {
            return Err(GroupError::invalid(msg::MEMBER_NOT_IN_GROUP));
        }
        let next = if admin {
            AccessRole::Admin
        } else {
            AccessRole::Member
        };
        if member.access_role == next {
            return Ok(group.view());
        }
        let changed_at = now_iso();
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
        member.updated_at = changed_at.clone();
        let saved = self.persist(&group)?;
        let path = Shared::group_path(&saved.id, "/members/access-role");
        let targets: Vec<(String, String)> = saved
            .members
            .iter()
            .filter(|member| member.peer_id != self.instance_id && !member.base_url.is_empty())
            .map(|member| (member.peer_id.clone(), member.base_url.clone()))
            .collect();
        let body = json!({
            "memberPeerId": peer_id,
            "accessRole": next,
            "updatedAt": changed_at,
        });
        // Whoever misses it picks the role up from the next sync.
        join_all(targets.into_iter().map(|(peer_id, base_url)| {
            let body = body.clone();
            let access_token = saved.access_token.clone();
            let path = path.clone();
            async move {
                let _ = self
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
            }
        }))
        .await;
        self.emit("member-updated", Some(&saved.id));
        Ok(saved.view())
    }

    /// Leaves a group. The owner cannot: a group has to be dissolved, or
    /// handed on.
    pub(crate) async fn leave_group(self: &Arc<Self>, group_id: &str) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        if group.owner_peer_id == self.instance_id {
            return Err(GroupError::forbidden(msg::OWNER_CANNOT_LEAVE));
        }
        if group.hosted {
            let server = group
                .human_of(&group.owner_peer_id)
                .ok_or_else(|| GroupError::invalid("托管节点不存在"))?;
            self.post_json(
                &server.base_url,
                Shared::group_path(group_id, "/members/remove"),
                json!({"memberId":format!("{}:human", self.instance_id)}),
                &server.peer_id,
                Some(&group.access_token),
                None,
            )
            .await
            .map_err(super::transport::remote)?;
            let deleted = self.with_state(|state| state.store.delete_group(group_id));
            if deleted {
                self.forget_group(group_id, "group-left");
            }
            return Ok(json!(deleted));
        }
        let own: Vec<String> = group
            .members
            .iter()
            .filter(|member| member.peer_id == self.instance_id)
            .map(|member| member.id.clone())
            .collect();
        for member_id in own {
            self.broadcast_member_removal(&group, &member_id).await;
        }
        let deleted = self.with_state(|state| state.store.delete_group(&group.id));
        if deleted {
            self.forget_group(&group.id, "group-left");
        }
        Ok(json!(deleted))
    }

    /// Dissolves a group. Every other instance that has it is told once, and
    /// the push is not kept to be tried again. Whichever could not be reached
    /// finds out when it next reads the group from here: this is the instance
    /// its copy names as the owner's, and it is answered that there is no
    /// such group (see [`Shared::sync_one_group`]).
    pub(crate) async fn delete_group(self: &Arc<Self>, group_id: &str) -> GroupResult<Value> {
        let group = self.require_group(group_id)?;
        if group.owner_peer_id != self.instance_id {
            return Err(GroupError::forbidden(msg::OWNER_DELETES_ONLY));
        }
        let path = Shared::group_path(&group.id, "/delete");
        let body = json!({ "actorPeerId": self.instance_id });
        let peers = self.member_peers(&group);
        let access_token = group.access_token.clone();
        join_all(peers.into_iter().map(|(peer_id, base_url)| {
            let body = body.clone();
            let access_token = access_token.clone();
            let path = path.clone();
            async move {
                // Whoever cannot be reached keeps its copy, and keeps the
                // group, until it next reads the group from this instance and
                // is answered that there is no such group. Nothing is retried.
                let _ = self
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
            }
        }))
        .await;
        let deleted = self.with_state(|state| state.store.delete_group(&group.id));
        if deleted {
            self.forget_group(&group.id, "group-deleted");
        }
        Ok(json!(deleted))
    }

    /// A group this instance still has, though it is no longer in it: it was
    /// dissolved, or this instance was taken out, while it could not be told.
    /// What the copy held is kept under `archive/` and read no more; the
    /// group goes, and the host is told under `action`, which lets go of what
    /// it ran for the group.
    ///
    /// Nothing is thrown away that was not kept first: a copy that could not
    /// be written leaves the group where it is, to be found again at the next
    /// sync. Whether the group is gone afterwards is what is returned.
    pub(crate) fn archive_and_forget(self: &Arc<Self>, group_id: &str, action: &str) -> bool {
        let kept = self.with_state(|state| state.store.archive_group(group_id));
        match kept {
            Ok(true) => {
                self.forget_group(group_id, action);
                true
            }
            Ok(false) => false,
            Err(error) => {
                tracing::warn!(
                    group = %group_id,
                    %error,
                    "online groups: a group this instance is no longer in could not be archived, and is left where it is"
                );
                false
            }
        }
    }

    /// A group is no longer this instance's. Its mark goes, and the host is
    /// told under `action`, which lets go of what it ran for the group.
    pub(crate) fn forget_group(self: &Arc<Self>, group_id: &str, action: &str) {
        self.with_state(|state| state.unread_mentions.retain(|marked| marked != group_id));
        self.emit(action, Some(group_id));
    }

    /// The credential an invitation is signed with. The owner keeps it in the
    /// group record; an admin's copy is fetched from the owner the first time
    /// it is needed, so a promotion that arrived through a roster sync is
    /// enough.
    pub(crate) async fn require_invite_credential(
        &self,
        group: &GroupRecord,
    ) -> GroupResult<String> {
        self.require_owner_or_admin(group)?;
        if !group.invite_token.is_empty() {
            return Ok(group.invite_token.clone());
        }
        let owner = group.members.iter().find(|member| {
            member.kind == MemberKind::Human
                && member.peer_id == group.owner_peer_id
                && !member.base_url.is_empty()
        });
        let Some(owner) = owner else {
            return Err(GroupError::unavailable(
                msg::INVITE_CREDENTIAL_OWNER_OFFLINE,
            ));
        };
        let path = Shared::group_path(&group.id, "/invite-token");
        // Asked of the owner, and of nobody else: the answer is what every
        // invitation this instance sends from now on is signed with.
        let response = self
            .get_json(
                &owner.base_url,
                path,
                &owner.peer_id,
                Some(&group.access_token),
                Some(SHORT_REMOTE_TIMEOUT_MS),
            )
            .await
            .ok();
        let invite_token = response
            .as_ref()
            .and_then(|response| response.get("inviteToken"))
            .map(|value| sanitize_text(value, 200))
            .unwrap_or_default();
        if invite_token.is_empty() {
            return Err(GroupError::unavailable(msg::INVITE_CREDENTIAL_RETRY));
        }
        let mut latest = self.require_group(&group.id)?;
        latest.invite_token = invite_token.clone();
        self.persist(&latest)?;
        Ok(invite_token)
    }

    /// Brings this instance's own rows in line with its identity.
    pub(crate) async fn refresh_self_member_identity(self: &Arc<Self>) -> GroupResult<()> {
        let identity = self.identity();
        let next_base_url = self.self_base_url();
        let self_id = self.instance_id.clone();
        for group in self.list_groups() {
            let mut group = group;
            if !group.members.iter().any(|member| member.peer_id == self_id) {
                continue;
            }
            let mut changed = false;
            for member in group
                .members
                .iter_mut()
                .filter(|member| member.peer_id == self_id)
            {
                if member.peer_name != identity.display_name
                    || member.avatar != identity.avatar
                    || member.background != identity.background
                    || member.tags != identity.tags
                    || (!next_base_url.is_empty() && member.base_url != next_base_url)
                {
                    member.peer_name = identity.display_name.clone();
                    member.avatar = identity.avatar.clone();
                    member.background = identity.background;
                    member.tags = identity.tags.clone();
                    if !next_base_url.is_empty() {
                        member.base_url = next_base_url.clone();
                    }
                    member.updated_at = now_iso();
                    changed = true;
                }
            }
            if group.owner_peer_id == self_id && group.owner_name != identity.display_name {
                group.owner_name = identity.display_name.clone();
                changed = true;
            }
            if !changed {
                continue;
            }
            let saved = self.persist(&group)?;
            // Each of this instance's rows is told to the others on its own,
            // and nobody waits for them.
            let rows: Vec<Member> = saved
                .members
                .iter()
                .filter(|member| member.peer_id == self_id)
                .cloned()
                .collect();
            for member in rows {
                let shared = Arc::clone(self);
                let saved = saved.clone();
                spawn(async move {
                    let _ = shared.broadcast_member(&saved, member, None).await;
                });
            }
        }
        Ok(())
    }

    /// Closes the delegations that were cut off by a restart. Whatever the
    /// Agent had done went with the process, and whoever asked for it should
    /// not be left waiting on it.
    pub(crate) fn recover_interrupted_delegations(&self) {
        for group in self.list_groups() {
            let mut group = group;
            let mut changed = false;
            for delegation in group.delegations.iter_mut().filter(|delegation| {
                delegation.to_owner_peer_id == self.instance_id
                    && matches!(
                        delegation.status,
                        DelegationStatus::Running
                            | DelegationStatus::Queued
                            | DelegationStatus::Approved
                    )
            }) {
                delegation.status = DelegationStatus::Failed;
                delegation.error = Some(msg::DELEGATION_INTERRUPTED.to_string());
                delegation.updated_at = now_iso();
                changed = true;
            }
            if changed {
                if let Err(error) = self.persist(&group) {
                    tracing::warn!(
                        code = %error.code,
                        message = %error.message,
                        group = %group.id,
                        "online groups: a delegation cut off by a restart could not be closed"
                    );
                }
            }
        }
    }

    /// Reads the files the window handed over for a message and keeps a copy
    /// of each: whoever in the group asks for one later gets it from here.
    pub(crate) fn prepare_attachments(
        &self,
        group_id: &str,
        files: &[Value],
    ) -> GroupResult<Vec<PreparedAttachment>> {
        if files.len() > MAX_ATTACHMENTS_PER_MESSAGE {
            return Err(GroupError::invalid(msg::TOO_MANY_ATTACHMENTS));
        }
        let instance_id = self.instance_id.clone();
        let mut total = 0usize;
        let mut prepared: Vec<(PreparedAttachment, Vec<u8>)> = Vec::with_capacity(files.len());
        for file in files {
            let name = sanitize_text(file.get("name").unwrap_or(&Value::Null), 200);
            let name = if name.is_empty() {
                defaults::ATTACHMENT_NAME.to_string()
            } else {
                name
            };
            let mime_type = sanitize_text(file.get("mimeType").unwrap_or(&Value::Null), 160);
            let mime_type = if mime_type.is_empty() {
                defaults::MIME_TYPE.to_string()
            } else {
                mime_type
            };
            let data = file
                .get("dataBase64")
                .and_then(Value::as_str)
                .map(decode_base64)
                .unwrap_or_default();
            if data.is_empty() {
                return Err(GroupError::invalid(format!(
                    "{}{name}{}",
                    msg::ATTACHMENT_EMPTY_A,
                    msg::ATTACHMENT_EMPTY_B
                )));
            }
            if data.len() > MAX_FILE_BYTES {
                return Err(GroupError::invalid(format!(
                    "{}{name}{}",
                    msg::ATTACHMENT_EMPTY_A,
                    msg::ATTACHMENT_TOO_LARGE_B
                )));
            }
            total += data.len();
            if total > MAX_TOTAL_UPLOAD_BYTES {
                return Err(GroupError::invalid(msg::UPLOAD_TOO_LARGE));
            }
            prepared.push((
                PreparedAttachment {
                    metadata: Attachment {
                        id: random_uuid(),
                        name,
                        mime_type,
                        size: data.len() as u64,
                        sha256: sha256_hex(&data),
                        source_peer_id: instance_id.clone(),
                    },
                    data_base64: encode_base64(&data),
                },
                data,
            ));
        }
        self.with_state(|state| -> GroupResult<()> {
            for (item, data) in &prepared {
                state
                    .store
                    .save_attachment(group_id, &item.metadata.id, data)
                    .map_err(GroupError::io)?;
            }
            Ok(())
        })?;
        Ok(prepared.into_iter().map(|(item, _)| item).collect())
    }

    /// Tells the rest of a group about a message, with the files that go
    /// with it. Returns whoever could not be told, and why.
    pub(crate) async fn broadcast_message(
        self: &Arc<Self>,
        group: &GroupRecord,
        message: &Message,
        files: &[CarriedFile],
    ) -> Vec<String> {
        let path = Shared::group_path(&group.id, "/messages");
        if group.hosted {
            let server = group.human_of(&group.owner_peer_id).ok_or(());
            return match server {
                Ok(server) => match self
                    .post_json(
                        &server.base_url,
                        path,
                        json!({"message":message,"files":files}),
                        &server.peer_id,
                        Some(&group.access_token),
                        Some(if files.is_empty() {
                            REMOTE_TIMEOUT_MS
                        } else {
                            60_000
                        }),
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = self.sync_one_group(&group.id).await;
                        Vec::new()
                    }
                    Err(error) => vec![error],
                },
                Err(_) => vec!["服务器群缺少托管节点".into()],
            };
        }
        let peers = self.member_peers(group);
        let outcomes = join_all(peers.into_iter().map(|(peer_id, base_url)| {
            let body = json!({ "message": message, "files": files });
            let access_token = group.access_token.clone();
            let path = path.clone();
            async move {
                let who = peer_id.clone();
                let outcome = self
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
                if message.sender_peer_id == self.instance_id {
                    let _ = self.update_message_receipt(
                        &group.id,
                        &message.id,
                        &peer_id,
                        if outcome.is_ok() {
                            "delivered"
                        } else {
                            "failed"
                        },
                        outcome.as_ref().err().cloned(),
                    );
                }
                (who, outcome)
            }
        }))
        .await;
        let mut errors: Vec<String> = Vec::new();
        for (peer_id, outcome) in outcomes {
            if let Err(error) = outcome {
                errors.push(format!("{peer_id}: {error}"));
            }
        }
        errors
    }

    /// Tells everyone else in the group about one row of the roster: somebody
    /// joined, changed their card, or put an Agent in. Returns whoever could
    /// not be told, and why: a copy that missed it is brought in line by the
    /// next sync, but the person who made the change still has to hear that
    /// every other member does not have it yet.
    pub(crate) async fn broadcast_member(
        self: &Arc<Self>,
        group: &GroupRecord,
        member: Member,
        timeout_ms: Option<u64>,
    ) -> Vec<String> {
        let path = Shared::group_path(&group.id, "/members");
        if group.hosted {
            let Some(server) = group.human_of(&group.owner_peer_id) else {
                return vec!["托管节点不存在".into()];
            };
            return match self
                .post_json(
                    &server.base_url,
                    path,
                    serde_json::to_value(member).unwrap_or(Value::Null),
                    &server.peer_id,
                    Some(&group.access_token),
                    timeout_ms,
                )
                .await
            {
                Ok(_) => Vec::new(),
                Err(error) => vec![error],
            };
        }

        let targets: Vec<(String, String)> = group
            .members
            .iter()
            .filter(|row| {
                row.peer_id != self.instance_id
                    && row.peer_id != member.peer_id
                    && !row.base_url.is_empty()
            })
            .map(|row| (row.peer_id.clone(), row.base_url.clone()))
            .collect();
        let Ok(member) = serde_json::to_value(&member) else {
            return vec!["the member row could not be written".to_string()];
        };
        let outcomes = join_all(targets.into_iter().map(|(peer_id, base_url)| {
            let body = member.clone();
            let access_token = group.access_token.clone();
            let path = path.clone();
            async move {
                let said = self
                    .post_json(
                        &base_url,
                        path,
                        body,
                        &peer_id,
                        Some(&access_token),
                        timeout_ms,
                    )
                    .await;
                (peer_id, said)
            }
        }))
        .await;
        let mut errors = Vec::new();
        for (peer_id, outcome) in outcomes {
            if let Err(error) = outcome {
                errors.push(format!("{peer_id}: {error}"));
            }
        }
        errors
    }

    /// Tells the rest of the group what it now says of itself.
    pub(crate) async fn broadcast_group_settings(self: &Arc<Self>, group: &GroupRecord) {
        let path = Shared::group_path(&group.id, "/settings");
        let body = json!({
            "name": group.name,
            "icon": group.icon,
            "description": group.description,
            "joinPolicy": group.join_policy,
            "settingsUpdatedAt": group.settings_updated_at,
        });
        let peers = self.member_peers(group);
        let access_token = group.access_token.clone();
        join_all(peers.into_iter().map(|(peer_id, base_url)| {
            let body = body.clone();
            let access_token = access_token.clone();
            let path = path.clone();
            async move {
                // Whoever misses it is brought in line by the next sync.
                let _ = self
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
            }
        }))
        .await;
    }

    /// Tells the rest of the group that a row is gone.
    pub(crate) async fn broadcast_member_removal(
        self: &Arc<Self>,
        group: &GroupRecord,
        member_id: &str,
    ) {
        let path = Shared::group_path(&group.id, "/members/remove");
        let body = json!({ "memberId": member_id });
        let targets: Vec<(String, String)> = group
            .members
            .iter()
            .filter(|member| member.peer_id != self.instance_id && !member.base_url.is_empty())
            .map(|member| (member.peer_id.clone(), member.base_url.clone()))
            .collect();
        let access_token = group.access_token.clone();
        join_all(targets.into_iter().map(|(peer_id, base_url)| {
            let body = body.clone();
            let access_token = access_token.clone();
            let path = path.clone();
            async move {
                let _ = self
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
            }
        }))
        .await;
    }

    /// Gives the rest of the group a task that was handed to an Agent.
    pub(crate) async fn broadcast_delegation(
        self: &Arc<Self>,
        group: &GroupRecord,
        delegation: &Delegation,
        source_message: Option<&Message>,
    ) {
        let path = Shared::group_path(&group.id, "/delegations");
        let Ok(mut body) = serde_json::to_value(delegation) else {
            return;
        };
        if let Some(message) = source_message {
            body["sourceMessage"] = json!(message);
        }
        self.broadcast_to_members(group, path, body).await;
    }

    /// Tells the rest of the group where a delegated task now stands.
    pub(crate) async fn broadcast_delegation_decision(
        self: &Arc<Self>,
        group: &GroupRecord,
        delegation: &Delegation,
    ) {
        let path = Shared::group_path(
            &group.id,
            &format!(
                "/delegations/{}/decision",
                encode_uri_component(&delegation.id)
            ),
        );
        let body = json!({
            "delegationId": delegation.id,
            "decidedByPeerId": self.instance_id,
            // Queued is still the owner's yes. An older peer that does not
            // know the status reads this flag and keeps the task approved
            // instead of taking it for a refusal.
            "approved": matches!(
                delegation.status,
                DelegationStatus::Approved
                    | DelegationStatus::Queued
                    | DelegationStatus::Running
                    | DelegationStatus::Completed
            ),
            "status": delegation.status,
            "decidedAt": delegation.decided_at,
            "result": delegation.result,
            "error": delegation.error,
        });
        self.broadcast_to_members(group, path, body).await;
    }

    /// One request to every other instance in the group that has an address,
    /// each on its own. Whoever cannot be reached costs nothing: the next
    /// sync says the same thing.
    async fn broadcast_to_members(
        self: &Arc<Self>,
        group: &GroupRecord,
        path: String,
        body: Value,
    ) {
        let peers = self.member_peers(group);
        let access_token = group.access_token.clone();
        join_all(peers.into_iter().map(|(peer_id, base_url)| {
            let body = body.clone();
            let access_token = access_token.clone();
            let path = path.clone();
            async move {
                let _ = self
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
            }
        }))
        .await;
    }
}
