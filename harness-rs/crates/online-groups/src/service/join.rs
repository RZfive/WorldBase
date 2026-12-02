//! Invitations, requests to join, and being let in.
//!
//! Three ways in, one handshake at the end of each. An open group admits on
//! the spot; an approval group admits whoever the owner or an admin says yes
//! to, and hands the person the group with the answer; an invitation is
//! signed with a credential only the owner and the admins hold.
//!
//! Whoever asks is whoever the channel proved the request came from. What a
//! request says of itself is compared with that, every time, and an answer to
//! a request this instance sent is taken from the instance it was sent to, or
//! from one that instance named as able to answer for it when it took the
//! request. The person chose whom to ask; that choice, and nobody else's
//! word, is what lets an answer put them into a group.
//!
//! That has a consequence for who may hand over a yes. The owner and every
//! admin each hold a copy of a request, and whoever decides closes the others'
//! copies. A yes carries the group and its token, and is taken from exactly
//! the instances named above. A requester on an older version, who does not
//! take a group that is pushed at them, is sent an invitation to accept.
//!
//! A request can land on a member with no say in it, since every member
//! shows the group. That member passes it on to the owner with the
//! requester's safety code as the member's channel certified it on the way
//! in, and with its own instance id as the one who passed it on. Whoever
//! keeps the request after that writes the code down as a relay: the entry
//! says who passed the request on, and no entry says so for a request that
//! came straight from the requester. Room in the inbox is counted against
//! the member that passed it on, not against a requester only that member
//! named.

use std::sync::Arc;

use futures::future::join_all;
use serde_json::{json, Map, Value};
use worldbase_lan::channel::{PeerLink, PeerRequest};

use super::{
    groups::{human_row, peer_link_problem},
    spawn,
    transport::{check_address, remote},
    Shared,
};
use crate::error::{code, GroupError, GroupResult};
use crate::messages::{self as msg, to_peer};
use crate::normalize::{
    kept_safety_code, normalize_answerable_by, normalize_avatar, normalize_background,
    normalize_tags,
};
use crate::text::{normalize_base_url, now_iso, random_uuid, sanitize_text};
use crate::types::*;

/// How much may be waiting in the inbox from one instance.
pub(crate) const PENDING_PER_PEER: usize = 5;

/// How much may be waiting in the inbox altogether.
pub(crate) const PENDING_INBOX: usize = 500;

/// The status the inbox limit is answered with, the one `to_peer::status_for_error`
/// gives `RATE_LIMITED`. It is what an owner that has enough waiting from a
/// member answers that member with, and what the member answers the asker.
pub(crate) const STATUS_TOO_MANY: u16 = 429;

/// The inbox has no more room: said to the other instance as the limit is
/// always said, so that it reads the same whether the inbox that is full is
/// this one's or the owner's.
fn no_more_room() -> GroupError {
    GroupError::new(code::RATE_LIMITED, msg::RATE_LIMITED)
}

/// What is answered for a request that now waits with whoever can say yes to
/// it: that it was taken, and whose answer settles it. The requester takes an
/// answer from nobody else.
fn waiting_with(answerable_by: &[String]) -> Value {
    json!({ "accepted": true, "answerableBy": answerable_by })
}

/// The group and the token somebody needs once they are in.
fn admission(group: &GroupRecord, delivery_errors: Vec<String>) -> Value {
    json!({
        "accepted": true,
        "approved": true,
        "group": group.view(),
        "accessToken": group.access_token,
        "deliveryErrors": delivery_errors,
    })
}

impl Shared {
    /// Whether `peer_id` may say yes to a request to join: the owner, or an
    /// admin.
    fn is_join_decider(&self, group: &GroupRecord, peer_id: &str) -> bool {
        if peer_id.is_empty() {
            return false;
        }
        group.owner_peer_id == peer_id
            || group
                .human_of(peer_id)
                .is_some_and(|row| row.access_role == AccessRole::Admin)
    }

    /// Whose answer settles a request to join this group, as the requester is
    /// told: the owner first, whether or not they can be reached just now,
    /// then every other admin in the order of the roster. This instance is in
    /// the list exactly when it can decide here, since deciding means being
    /// the owner or one of those admins.
    fn answerable_by(&self, group: &GroupRecord) -> Vec<String> {
        let mut named: Vec<String> = Vec::new();
        for peer_id in std::iter::once(&group.owner_peer_id).chain(
            group
                .members
                .iter()
                .filter(|member| {
                    member.kind == MemberKind::Human
                        && member.access_role == AccessRole::Admin
                        && member.peer_id != group.owner_peer_id
                })
                .map(|member| &member.peer_id),
        ) {
            let peer_id = crate::text::sanitize_id(peer_id);
            if peer_id.is_empty() || named.iter().any(|kept| kept == &peer_id) {
                continue;
            }
            named.push(peer_id);
            if named.len() >= MAX_ANSWERABLE_BY {
                break;
            }
        }
        named
    }

    /// Whether this instance is in a group it holds: it owns the group, or
    /// the roster has a human row of its own.
    fn is_in_group(&self, group: &GroupRecord) -> bool {
        group.owner_peer_id == self.instance_id || group.human_of(&self.instance_id).is_some()
    }

    /// Instances other than this one that can approve a join request, with
    /// where each can be reached.
    fn join_deciders(&self, group: &GroupRecord) -> Vec<(String, String)> {
        let mut deciders: Vec<(String, String)> = Vec::new();
        for member in group.members.iter().filter(|member| {
            member.kind == MemberKind::Human
                && member.peer_id != self.instance_id
                && !member.base_url.is_empty()
                && self.is_join_decider(group, &member.peer_id)
        }) {
            if !deciders
                .iter()
                .any(|(peer_id, _)| *peer_id == member.peer_id)
            {
                deciders.push((member.peer_id.clone(), member.base_url.clone()));
            }
        }
        deciders
    }

    /// The person a request says asked, as a row of the roster.
    fn human_member_from_request(&self, item: &InboxItem) -> Member {
        let timestamp = now_iso();
        let peer_name = if item.from_name.is_empty() {
            defaults::DISPLAY_NAME.to_string()
        } else {
            item.from_name.clone()
        };
        let role = sanitize_text(&Value::String(item.role.clone()), 80);
        human_row(
            &item.from_peer_id,
            peer_name,
            if role.is_empty() {
                defaults::ROLE.to_string()
            } else {
                role
            },
            normalize_avatar(&Value::String(item.from_avatar.clone())),
            item.from_background,
            item.from_tags.clone(),
            AccessRole::Member,
            item.base_url.clone(),
            &timestamp,
        )
    }

    /// Enter a group this instance has already been admitted to. The
    /// admission carries the roster and the access token, so there is nothing
    /// to accept. `None` when the answer is not an admission for that group:
    /// one for another group is refused before anything is written.
    fn join_from_admission(
        self: &Arc<Self>,
        expected_group_id: &str,
        payload: &Value,
    ) -> GroupResult<Option<GroupRecord>> {
        let group_payload = payload.get("group").unwrap_or(&Value::Null);
        let access_token = sanitize_text(payload.get("accessToken").unwrap_or(&Value::Null), 200);
        if group_payload.get("id").and_then(Value::as_str) != Some(expected_group_id)
            || access_token.is_empty()
        {
            return Ok(None);
        }
        let Some(mut group) = GroupRecord::normalize(group_payload) else {
            return Ok(None);
        };
        let handed_over = std::mem::take(&mut group.messages);
        group.messages = self.messages_taken_whole(&group, handed_over);
        group.take_delegations_whole();
        group.access_token = access_token;
        group.invite_token = String::new();
        group.updated_at = now_iso();
        let group = self.persist(&group)?;
        self.emit("group-joined", Some(&group.id));
        Ok(Some(group))
    }

    /// The messages of a whole record this instance is handed on being let
    /// in, without the ones that list an attachment id with another file
    /// behind it than a message of the group that is kept here, or than an
    /// earlier message of the record. Such a one is left out here as it is
    /// when a copy is read in a sync: the record is the whole history, and a
    /// file put under another message's id would be read as that message's.
    /// Who handed the record over is told nothing, since there is nobody
    /// waiting on an answer; the rest of the record is taken as it is.
    ///
    /// The time on each message is kept as this machine's clock has it, as it
    /// is for a message pushed here and for one read in a sync
    /// ([`crate::types::taken_at_its_time`]). The record is the whole history,
    /// and a message in it stamped years ahead would be the newest of the
    /// group from then on.
    ///
    /// The tasks in it are read the same way
    /// ([`GroupRecord::take_delegations_whole`]): named by the record's own
    /// roster, since whoever handed the record over may hold any name on a
    /// task that came from elsewhere.
    fn messages_taken_whole(&self, group: &GroupRecord, incoming: Vec<Message>) -> Vec<Message> {
        let taken = match self.stored_group(&group.id) {
            Some(local) => messages_without_reused_ids(&local.messages, &incoming),
            None => messages_without_reused_ids(&[], &incoming),
        };
        taken.iter().map(taken_at_its_time).collect()
    }

    /// Room for one more entry in the inbox. There is a limit to what one
    /// instance can have waiting, and to what can be waiting at all: an
    /// inbox that anybody could fill makes every entry in it harder to find.
    ///
    /// An entry is counted against the instance it came from, as the
    /// certificate on it named it: whoever sent it, when it came straight from
    /// them, and whoever passed it on when it was passed on. A request that a
    /// member passed on is about a requester the member named, and nobody
    /// here saw: counted against that requester, a member could spend somebody
    /// else's room by naming them.
    fn require_inbox_room(&self, counted: &str) -> GroupResult<()> {
        let (from_peer, altogether) = self.with_state(|state| {
            let mut from_peer = 0usize;
            let mut altogether = 0usize;
            for item in state
                .store
                .list_inbox()
                .iter()
                .filter(|item| item.status == InboxStatus::Pending)
            {
                altogether += 1;
                let sent_by = item
                    .forwarded_by
                    .as_deref()
                    .unwrap_or(item.from_peer_id.as_str());
                if sent_by == counted {
                    from_peer += 1;
                }
            }
            (from_peer, altogether)
        });
        if from_peer >= PENDING_PER_PEER || altogether >= PENDING_INBOX {
            return Err(no_more_room());
        }
        Ok(())
    }

    /// Asks to join a group that another instance shows the network.
    ///
    /// An open group answers with the group itself; anything else leaves a
    /// request in the inbox here and, on the other side, with whoever can say
    /// yes to it.
    pub(crate) async fn request_join(
        self: &Arc<Self>,
        peer_id: &str,
        group_id: &str,
        role: Option<&str>,
    ) -> GroupResult<Value> {
        let peers = self.present_peers();
        let Some(peer) = peers.iter().find(|peer| peer.id == peer_id) else {
            return Err(GroupError::invalid(msg::PEER_OFFLINE));
        };
        if peer.link != PeerLink::Secure {
            return Err(GroupError::unavailable(peer_link_problem(peer.link)));
        }
        // Asked for now, outside the queue of background reads, so that a
        // group seen a moment ago can be joined on the spot.
        let profile = self
            .load_peer_profile(
                super::discovery::PeerKey {
                    id: peer.id.clone(),
                    base_url: peer.base_url.clone(),
                },
                false,
            )
            .await;
        // A list that could not be read says why, instead of calling a group
        // that may well be there no longer public.
        if let Some(error) = profile.error {
            return Err(remote(error));
        }
        let Some(summary) = profile.groups.iter().find(|group| group.id == group_id) else {
            return Err(GroupError::not_found(msg::GROUP_NO_LONGER_PUBLIC));
        };
        let identity = self.identity();
        let timestamp = now_iso();
        let request_id = random_uuid();
        let role_or_own = || {
            role.filter(|role| !role.is_empty())
                .unwrap_or(&identity.role)
        };
        let mut body = Map::new();
        body.insert("requestId".to_string(), json!(request_id));
        body.insert("groupId".to_string(), json!(summary.id));
        body.insert("groupName".to_string(), json!(summary.name));
        if let Some(icon) = &summary.icon {
            body.insert("groupIcon".to_string(), json!(icon));
        }
        body.insert("requesterPeerId".to_string(), json!(identity.instance_id));
        body.insert("requesterName".to_string(), json!(identity.display_name));
        body.insert("requesterRole".to_string(), json!(identity.role));
        body.insert("requesterAvatar".to_string(), json!(identity.avatar));
        body.insert(
            "requesterBackground".to_string(),
            json!(identity.background),
        );
        body.insert("requesterTags".to_string(), json!(identity.tags));
        // Asks to be admitted as soon as the request is approved. An owner on
        // an older version ignores this and sends an invitation, as before.
        let requested = match role_or_own().is_empty() {
            true => defaults::ROLE.to_string(),
            false => role_or_own().to_string(),
        };
        body.insert(
            "requestedRole".to_string(),
            json!(sanitize_text(&Value::String(requested), 80)),
        );
        body.insert("baseUrl".to_string(), json!(self.self_base_url()));
        body.insert("directJoin".to_string(), Value::Bool(true));
        body.insert("createdAt".to_string(), json!(timestamp));
        let response = self
            .post_json(
                &peer.base_url,
                "/api/online-groups/join-requests".to_string(),
                Value::Object(body),
                &peer.id,
                None,
                None,
            )
            .await
            .map_err(remote)?;
        // Whose answer settles this request, in the asked instance's own
        // words. Nobody but the asked instance and the instances it names
        // here is listened to afterwards.
        let answerable_by =
            normalize_answerable_by(response.get("answerableBy")).unwrap_or_default();
        let item = InboxItem {
            id: request_id.clone(),
            r#type: InboxType::JoinRequest,
            direction: InboxDirection::Outgoing,
            group_id: summary.id.clone(),
            group_name: summary.name.clone(),
            group_icon: summary.icon.clone(),
            group_description: String::new(),
            from_peer_id: identity.instance_id.clone(),
            from_name: identity.display_name.clone(),
            from_role: identity.role.clone(),
            from_avatar: identity.avatar.clone(),
            from_background: identity.background,
            from_tags: identity.tags.clone(),
            // Nothing came in with this one: it was sent.
            from_safety_code: None,
            forwarded_by: None,
            base_url: peer.base_url.clone(),
            // The instance this was sent to may answer it, and so may each
            // one it named when it took the request.
            to_peer_id: Some(peer.id.clone()),
            answerable_by: (!answerable_by.is_empty()).then_some(answerable_by),
            role: sanitize_text(&Value::String(role_or_own().to_string()), 80),
            invite_token: None,
            direct_join: None,
            note: None,
            status: InboxStatus::Pending,
            created_at: timestamp.clone(),
            updated_at: timestamp,
            error: None,
        };
        let mut item = self.save_inbox(&item)?;
        // An open group admits on the spot: nothing to approve, nothing to
        // accept.
        let group = match response.get("approved") == Some(&Value::Bool(true)) {
            true => self.join_from_admission(&summary.id, &response)?,
            false => None,
        };
        let Some(group) = group else {
            return serde_json::to_value(&item)
                .map_err(|_| GroupError::internal("the request could not be shown"));
        };
        item.status = InboxStatus::Accepted;
        let accepted = self.save_inbox(&item)?;
        let mut value = serde_json::to_value(&accepted)
            .map_err(|_| GroupError::internal("the request could not be shown"))?;
        if let Some(fields) = value.as_object_mut() {
            fields.insert("group".to_string(), group.view());
            fields.insert(
                "deliveryErrors".to_string(),
                response.get("deliveryErrors").cloned().unwrap_or(json!([])),
            );
        }
        Ok(value)
    }

    /// Takes up an invitation: asks the inviter to sign this instance in, and
    /// keeps the group it is answered with.
    ///
    /// Nothing is asked where this instance is in the group already. The
    /// record it holds is the one it keeps, with the role and the tokens it
    /// has; the invitation is settled all the same, so that it stops waiting
    /// for an answer.
    pub(crate) async fn accept_invitation(
        self: &Arc<Self>,
        invitation_id: &str,
        role: Option<&str>,
    ) -> GroupResult<Value> {
        let Some(mut item) = self.inbox_item(invitation_id) else {
            return Err(GroupError::invalid(msg::INVITATION_GONE));
        };
        if item.r#type != InboxType::Invitation
            || item.direction != InboxDirection::Incoming
            || item.status != InboxStatus::Pending
        {
            return Err(GroupError::invalid(msg::INVITATION_GONE));
        }
        let already_in = self
            .stored_group(&item.group_id)
            .is_some_and(|group| self.is_in_group(&group));
        if already_in {
            item.status = InboxStatus::Accepted;
            self.save_inbox(&item)?;
            // The window is told, because it shows the refusal without
            // reading the state again.
            self.emit("invitation-received", None);
            return Err(GroupError::invalid(msg::ALREADY_IN_GROUP));
        }
        let identity = self.identity();
        let role = role
            .filter(|role| !role.is_empty())
            .or_else(|| (!item.role.is_empty()).then_some(item.role.as_str()))
            .unwrap_or(&identity.role);
        let body = json!({
            "invitationId": item.id,
            "inviteToken": item.invite_token.clone().unwrap_or_default(),
            "peerId": identity.instance_id,
            "displayName": identity.display_name,
            "avatar": identity.avatar,
            "background": identity.background,
            "tags": identity.tags,
            "role": sanitize_text(&Value::String(role.to_string()), 80),
            "baseUrl": self.self_base_url(),
        });
        let response = self
            .post_json(
                &item.base_url,
                Shared::group_path(&item.group_id, "/accept-invite"),
                body,
                &item.from_peer_id,
                None,
                None,
            )
            .await
            .map_err(remote)?;
        let delivery_errors = response
            .get("deliveryErrors")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let group_payload = response.get("group").unwrap_or(&Value::Null);
        let Some(access_token) = response.get("accessToken").and_then(Value::as_str) else {
            return Err(remote(msg::ADMISSION_INVALID.to_string()));
        };
        // The group has to be the one the invitation named. Anything else
        // is another group altogether, with another owner and a token the
        // other side made up: refused before a single record is touched.
        if group_payload.get("id").and_then(Value::as_str) != Some(item.group_id.as_str()) {
            return Err(remote(msg::INVITED_GROUP_MISMATCH.to_string()));
        }
        let Some(mut group) = GroupRecord::normalize(group_payload) else {
            return Err(GroupError::internal(msg::INVALID_GROUP_RECORD));
        };
        let handed_over = std::mem::take(&mut group.messages);
        group.messages = self.messages_taken_whole(&group, handed_over);
        group.take_delegations_whole();
        group.access_token = access_token.to_string();
        group.invite_token = String::new();
        group.updated_at = now_iso();
        let group = self.persist(&group)?;
        item.status = InboxStatus::Accepted;
        self.save_inbox(&item)?;
        // Joining by invitation settles whatever request led to it.
        for outgoing in self.inbox() {
            if outgoing.r#type == InboxType::JoinRequest
                && outgoing.direction == InboxDirection::Outgoing
                && outgoing.group_id == group.id
                && outgoing.status != InboxStatus::Accepted
            {
                let mut settled = outgoing;
                settled.status = InboxStatus::Accepted;
                self.save_inbox(&settled)?;
            }
        }
        self.emit("group-joined", Some(&group.id));
        let mut view = group.view();
        if let Some(fields) = view.as_object_mut() {
            fields.insert("deliveryErrors".to_string(), Value::Array(delivery_errors));
        }
        Ok(view)
    }

    /// Turns an invitation down. It stays in the inbox, marked.
    pub(crate) async fn decline_invitation(
        self: &Arc<Self>,
        invitation_id: &str,
    ) -> GroupResult<Value> {
        let Some(mut item) = self.inbox_item(invitation_id) else {
            return Err(GroupError::invalid(msg::INVITATION_GONE));
        };
        if item.status != InboxStatus::Pending {
            return Err(GroupError::invalid(msg::INVITATION_GONE));
        }
        item.status = InboxStatus::Declined;
        self.save_inbox(&item)?;
        self.emit("invitation-declined", None);
        self.get_state().await
    }

    /// Says yes or no to a request to join.
    pub(crate) async fn decide_join_request(
        self: &Arc<Self>,
        request_id: &str,
        approved: bool,
    ) -> GroupResult<Value> {
        let Some(item) = self.inbox_item(request_id) else {
            return Err(GroupError::invalid(msg::JOIN_REQUEST_GONE));
        };
        if item.r#type != InboxType::JoinRequest
            || item.direction != InboxDirection::Incoming
            || item.status != InboxStatus::Pending
        {
            return Err(GroupError::invalid(msg::JOIN_REQUEST_GONE));
        }
        let group = self.require_group(&item.group_id)?;
        self.require_owner_or_admin(&group)?;
        let delivery_errors = if approved {
            self.approve_join_request(&group, &item).await?
        } else {
            let mut rejected = item.clone();
            rejected.status = InboxStatus::Rejected;
            self.save_inbox(&rejected)?;
            // Sent whatever copy this is: which instance's word counts is for
            // the requester to know. A no is taken from the instance asked
            // and from those it named (see `join_response`), and from nobody
            // else.
            let _ = self
                .post_json(
                    &item.base_url,
                    "/api/online-groups/join-responses".to_string(),
                    json!({ "requestId": item.id, "status": "rejected" }),
                    &item.from_peer_id,
                    None,
                    None,
                )
                .await;
            Vec::new()
        };
        // The owner and every admin hold a copy of the request; close theirs.
        let shared = Arc::clone(self);
        spawn(shared.announce_join_request_decided(group.clone(), item.id.clone(), approved));
        self.emit("join-request-decided", Some(&group.id));
        let mut state = self.get_state().await?;
        if let Some(fields) = state.as_object_mut() {
            fields.insert("deliveryErrors".to_string(), json!(delivery_errors));
        }
        Ok(state)
    }

    /// Tells the other owner/admin instances that a request they hold is
    /// settled.
    async fn announce_join_request_decided(
        self: Arc<Self>,
        group: GroupRecord,
        request_id: String,
        approved: bool,
    ) {
        let path = Shared::group_path(&group.id, "/join-requests/decided");
        let body = json!({ "requestId": request_id, "status": if approved { "approved" } else { "rejected" } });
        let access_token = group.access_token.clone();
        let deciders = self.join_deciders(&group);
        join_all(deciders.into_iter().map(|(peer_id, base_url)| {
            let body = body.clone();
            let access_token = access_token.clone();
            let path = path.clone();
            let shared = Arc::clone(&self);
            async move {
                let _ = shared
                    .post_json(&base_url, path, body, &peer_id, Some(&access_token), None)
                    .await;
            }
        }))
        .await;
    }

    /// Puts a requester in the group. One who asked to be admitted here is
    /// added and handed the roster and access token; when that cannot be
    /// delivered the person is taken back out and sent an invitation instead,
    /// which they can still accept later. A requester on an older version gets
    /// that invitation straight away.
    async fn approve_join_request(
        self: &Arc<Self>,
        group: &GroupRecord,
        item: &InboxItem,
    ) -> GroupResult<Vec<String>> {
        if item.direct_join != Some(true) {
            self.send_join_invitation(&group.id, item).await?;
            return Ok(Vec::new());
        }
        let member = self.human_member_from_request(item);
        let known = group
            .members
            .iter()
            .any(|existing| existing.id == member.id);
        let mut group = group.clone();
        if !known {
            group.members = merge_members(&group.members, std::slice::from_ref(&member));
        }
        let saved = self.persist(&group)?;
        // Everyone else hears about the new member first, so a message the
        // person sends the moment they are in is not turned away as from a
        // stranger. A sleeping peer must not hold up the approval for it.
        let delivery_errors = if !known {
            self.broadcast_member(&saved, member.clone(), Some(ADMIT_ANNOUNCE_TIMEOUT_MS))
                .await
        } else {
            Vec::new()
        };
        let delivered = self
            .post_json(
                &item.base_url,
                "/api/online-groups/join-responses".to_string(),
                json!({
                    "requestId": item.id,
                    "status": "approved",
                    "group": saved.view(),
                    "accessToken": saved.access_token,
                    "deliveryErrors": delivery_errors,
                }),
                &item.from_peer_id,
                None,
                None,
            )
            .await;
        if delivered.is_err() {
            if !known {
                let mut latest = self.require_group(&saved.id)?;
                latest.members.retain(|existing| existing.id != member.id);
                let restored = self.persist(&latest)?;
                // Only the owner may take a row back on everyone else's copy;
                // an admin's stale row is harmless, since the person holds no
                // token.
                if restored.owner_peer_id == self.instance_id {
                    self.broadcast_member_removal(&restored, &member.id).await;
                }
            }
            self.send_join_invitation(&saved.id, item).await?;
            return Ok(Vec::new());
        }
        let mut approved = item.clone();
        approved.status = InboxStatus::Approved;
        self.save_inbox(&approved)?;
        self.emit("member-joined", Some(&saved.id));
        Ok(delivery_errors)
    }

    /// The handshake a requester on any version understands: an invitation to
    /// accept.
    async fn send_join_invitation(
        self: &Arc<Self>,
        group_id: &str,
        item: &InboxItem,
    ) -> GroupResult<()> {
        let group = self.require_group(group_id)?;
        let invite_token = self.require_invite_credential(&group).await?;
        let identity = self.identity();
        let role = if item.role.is_empty() {
            defaults::ROLE
        } else {
            item.role.as_str()
        };
        let body = super::groups::invitation_body(
            &group,
            &identity,
            &invite_token,
            role,
            &self.self_base_url(),
        );
        self.post_json(
            &item.base_url,
            "/api/online-groups/invitations".to_string(),
            body,
            &item.from_peer_id,
            None,
            None,
        )
        .await
        .map_err(remote)?;
        let mut approved = item.clone();
        approved.status = InboxStatus::Approved;
        self.save_inbox(&approved)?;
        Ok(())
    }

    // ---- What other instances ask of this one ------------------------------

    /// An invitation to join a group arrived. It goes in the inbox for the
    /// person to answer, with the safety code of the instance that sent it.
    ///
    /// One exception, which is not the person being signed in by a stranger:
    /// this instance had already asked to join that group, and the invitation
    /// comes from the instance the request was sent to, or from one that
    /// instance named as able to answer for it. Then the invitation is the
    /// yes the person was waiting for, and they are joined as they asked to
    /// be. From anybody else it is an invitation like any other, whatever
    /// group it names.
    pub(crate) async fn incoming_invitation(
        self: &Arc<Self>,
        payload: &Value,
        actor: &str,
        sender_safety_code: Option<&str>,
    ) -> GroupResult<Value> {
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::INVITATION_PAYLOAD));
        };
        let group_id = sanitize_text(value.get("groupId").unwrap_or(&Value::Null), 120);
        let group_name = sanitize_text(value.get("groupName").unwrap_or(&Value::Null), 80);
        let invite_token = sanitize_text(value.get("inviteToken").unwrap_or(&Value::Null), 200);
        let from_peer_id = sanitize_text(value.get("inviterPeerId").unwrap_or(&Value::Null), 120);
        let base_url = normalize_base_url(&sanitize_text(
            value.get("baseUrl").unwrap_or(&Value::Null),
            500,
        ));
        if group_id.is_empty()
            || group_name.is_empty()
            || invite_token.is_empty()
            || from_peer_id.is_empty()
            || base_url.is_empty()
        {
            return Err(refused(to_peer::INVITATION_INCOMPLETE));
        }
        if from_peer_id != actor {
            return Err(refused(to_peer::INVITATION_SENDER_MISMATCH));
        }
        check_address(&base_url)?;
        let invitation_id = sanitize_text(value.get("invitationId").unwrap_or(&Value::Null), 120);
        if self.inbox_item(&invitation_id).is_some() {
            return Ok(json!({ "accepted": true }));
        }
        self.require_inbox_room(&from_peer_id)?;
        let timestamp = now_iso();
        let item = InboxItem {
            id: if invitation_id.is_empty() {
                random_uuid()
            } else {
                invitation_id.clone()
            },
            r#type: InboxType::Invitation,
            direction: InboxDirection::Incoming,
            group_id: group_id.clone(),
            group_name,
            group_icon: Some(sanitize_text(
                value.get("groupIcon").unwrap_or(&Value::Null),
                16,
            ))
            .filter(|icon| !icon.is_empty()),
            group_description: sanitize_text(
                value.get("groupDescription").unwrap_or(&Value::Null),
                1000,
            ),
            from_peer_id: from_peer_id.clone(),
            from_name: text_or(value.get("inviterName"), 80, defaults::DISPLAY_NAME),
            from_role: sanitize_text(value.get("inviterRole").unwrap_or(&Value::Null), 80),
            from_avatar: normalize_avatar(value.get("inviterAvatar").unwrap_or(&Value::Null)),
            from_background: normalize_background(
                value.get("inviterBackground").unwrap_or(&Value::Null),
            ),
            from_tags: normalize_tags(value.get("inviterTags").unwrap_or(&Value::Null)),
            // Written once, with the entry: it is the code the person could
            // have checked against the sender's screen when this arrived.
            from_safety_code: kept_safety_code(sender_safety_code),
            forwarded_by: None,
            base_url,
            to_peer_id: None,
            answerable_by: None,
            role: text_or(value.get("role"), 80, defaults::ROLE),
            invite_token: Some(invite_token),
            direct_join: None,
            note: None,
            status: InboxStatus::Pending,
            created_at: timestamp.clone(),
            updated_at: timestamp,
            error: None,
        };
        self.save_inbox(&item)?;
        // Under the id it was given, or under the one made for it: a sender
        // that names no invitation cannot be answered by one it never named.
        let invitation_id = item.id.clone();
        let mut answers = false;
        for outgoing in self.inbox() {
            let is_ours = outgoing.r#type == InboxType::JoinRequest
                && outgoing.direction == InboxDirection::Outgoing
                && outgoing.group_id == group_id
                && outgoing.status == InboxStatus::Pending
                // Only the instance the request went to answers it, or one
                // that instance named as able to.
                && outgoing.answered_by(actor);
            if !is_ours {
                continue;
            }
            let mut approved = outgoing;
            approved.status = InboxStatus::Approved;
            self.save_inbox(&approved)?;
            answers = true;
        }
        self.emit("invitation-received", None);
        if answers {
            // The person already asked to join, so this invitation is the
            // only yes that is needed. Should the handshake fail, the
            // invitation stays in the inbox and can still be accepted by hand.
            let shared = Arc::clone(self);
            spawn(async move {
                if let Err(error) = shared.accept_invitation(&invitation_id, None).await {
                    tracing::warn!(
                        code = %error.code,
                        message = %error.message,
                        "online groups: joining a group whose request was answered by an invitation failed"
                    );
                }
            });
        }
        Ok(json!({ "accepted": true }))
    }

    /// A request to join a group arrived. An open group admits the requester
    /// at once; anything else leaves the request with whoever can say yes.
    ///
    /// Every member shows a group, so a request can land on somebody who has
    /// no say in it. It is passed on to the owner rather than left in an
    /// inbox nobody can act on; when the owner cannot be reached it is kept
    /// here, as it used to be.
    ///
    /// Whoever keeps the request names, in the answer, whose yes or no
    /// settles it; when the owner answers through this instance, the owner's
    /// list is the answer as it is.
    ///
    /// A request passed on by a member carries the requester's safety code as
    /// that member relayed it, and is kept with the member named as having
    /// passed it on: see [`InboxItem::forwarded_by`]. It is counted against
    /// that member, and the owner's refusal to take any more from the member
    /// is the asker's answer.
    pub(crate) async fn incoming_join_request(
        self: &Arc<Self>,
        payload: &Value,
        actor: &str,
        sender_safety_code: Option<&str>,
    ) -> GroupResult<Value> {
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::JOIN_REQUEST_PAYLOAD));
        };
        let group = self.require_group(&sanitize_text(
            value.get("groupId").unwrap_or(&Value::Null),
            120,
        ))?;
        let requester_peer_id =
            sanitize_text(value.get("requesterPeerId").unwrap_or(&Value::Null), 120);
        let forwarded_by = sanitize_text(value.get("forwardedBy").unwrap_or(&Value::Null), 120);
        // Whoever the request says asked has to be whoever sent it. One that
        // was passed on is sent by the instance it names as having done so,
        // and that instance has to be in the group.
        let sender_is_who_it_says = if !forwarded_by.is_empty() {
            actor == forwarded_by && group.human_of(&forwarded_by).is_some()
        } else {
            requester_peer_id == actor
        };
        if requester_peer_id.is_empty() || !sender_is_who_it_says {
            return Err(refused(to_peer::JOIN_REQUEST_SENDER_MISMATCH));
        }
        let request_id = sanitize_text(value.get("requestId").unwrap_or(&Value::Null), 120);
        let request_id = if request_id.is_empty() {
            random_uuid()
        } else {
            request_id
        };
        if self.inbox_item(&request_id).is_some() {
            // A retry of a request that already got someone into an open
            // group gets the same answer, in case the first one was lost on
            // the way back.
            let admitted = group.join_policy == JoinPolicy::Open
                && value.get("directJoin") == Some(&Value::Bool(true))
                && group.human_of(&requester_peer_id).is_some();
            if admitted {
                return Ok(admission(&group, Vec::new()));
            }
            return Ok(waiting_with(&self.answerable_by(&group)));
        }
        let base_url = normalize_base_url(&sanitize_text(
            value.get("baseUrl").unwrap_or(&Value::Null),
            500,
        ));
        // Whatever it says, an address included: a request that says nowhere
        // its requester can be reached at could never be answered.
        check_address(&base_url)?;
        if group.join_policy == JoinPolicy::InviteOnly {
            return Err(refused(to_peer::JOIN_BY_INVITATION_ONLY));
        }
        let can_decide = self.is_join_decider(&group, &self.instance_id);
        let owner = group.members.iter().find(|member| {
            member.kind == MemberKind::Human && member.peer_id == group.owner_peer_id
        });
        if let Some(owner) = owner.filter(|owner| !owner.base_url.is_empty()) {
            if owner.peer_id != self.instance_id && !can_decide && forwarded_by.is_empty() {
                let mut forwarded = value.clone();
                forwarded.insert("forwardedBy".to_string(), json!(self.instance_id));
                // The requester's own code, as the channel certified it on
                // the way in here. Whoever passed the request on is the one
                // that saw the requester's screen, or did not: the code goes
                // on as that member's word about it, and `forwardedBy` says
                // so. Nothing the request said of its own code is passed on.
                match kept_safety_code(sender_safety_code) {
                    Some(code) => {
                        forwarded.insert("requesterSafetyCode".to_string(), json!(code));
                    }
                    None => {
                        forwarded.remove("requesterSafetyCode");
                    }
                }
                // The owner's answer, whatever it is, is this instance's.
                match self
                    .ask(PeerRequest {
                        peer_id: owner.peer_id.clone(),
                        base_url: owner.base_url.clone(),
                        method: "POST".to_string(),
                        path: "/api/online-groups/join-requests".to_string(),
                        access_token: None,
                        body: Some(Value::Object(forwarded)),
                        timeout_ms: Some(REMOTE_TIMEOUT_MS),
                        // Only the channel fills this in, on a request that
                        // comes in.
                        sender_safety_code: None,
                    })
                    .await
                {
                    Ok(answer) if answer.is_object() => return Ok(answer),
                    // The owner has as much waiting from this member as it
                    // takes. Kept here and then sent on to the admins, the
                    // request would get around that, so the asker is told
                    // there is no room, in the words this instance says it
                    // in when its own inbox is full. Any other failure is the
                    // owner not reached: the request is kept here, as it used
                    // to be.
                    Err(refusal) if refusal.status == Some(STATUS_TOO_MANY) => {
                        return Err(no_more_room());
                    }
                    _ => {}
                }
            }
        }
        let timestamp = now_iso();
        let asks_to_be_admitted = value.get("directJoin") == Some(&Value::Bool(true));
        let item = InboxItem {
            id: request_id,
            r#type: InboxType::JoinRequest,
            direction: InboxDirection::Incoming,
            group_id: group.id.clone(),
            group_name: group.name.clone(),
            group_icon: group.icon.clone(),
            group_description: group.description.clone(),
            from_peer_id: requester_peer_id.clone(),
            from_name: text_or(value.get("requesterName"), 80, defaults::DISPLAY_NAME),
            from_role: sanitize_text(value.get("requesterRole").unwrap_or(&Value::Null), 80),
            from_avatar: normalize_avatar(value.get("requesterAvatar").unwrap_or(&Value::Null)),
            from_background: normalize_background(
                value.get("requesterBackground").unwrap_or(&Value::Null),
            ),
            from_tags: normalize_tags(value.get("requesterTags").unwrap_or(&Value::Null)),
            // Straight from the requester, it is the certified sender's own.
            // Passed on, it is the requester's own code as the member who
            // passed it on relayed it: not one this instance saw for itself,
            // which is what `forwarded_by` says. A relayed code that is no
            // code at all is left out, and so is whatever came without one.
            from_safety_code: match forwarded_by.is_empty() {
                true => kept_safety_code(sender_safety_code),
                false => kept_safety_code(value.get("requesterSafetyCode").and_then(Value::as_str)),
            },
            // Who passed it on, as the certificate on the request named it.
            forwarded_by: (!forwarded_by.is_empty()).then(|| actor.to_string()),
            base_url,
            to_peer_id: None,
            answerable_by: None,
            role: text_or(value.get("requestedRole"), 80, defaults::ROLE),
            invite_token: None,
            // Whoever holds a copy may say yes to it, and a yes carries the
            // group: the requester takes it from this instance when this is
            // the one asked, and otherwise when the one asked named this
            // instance as able to answer (see `join_response`).
            direct_join: asks_to_be_admitted.then_some(true),
            note: None,
            status: InboxStatus::Pending,
            created_at: text_or(value.get("createdAt"), 80, &timestamp),
            updated_at: timestamp,
            error: None,
        };
        if group.join_policy == JoinPolicy::Open && asks_to_be_admitted {
            // Nothing to decide: the requester is in, and has what they need
            // to sync. The row is written before the token leaves, so the
            // first thing the requester reads is not refused.
            let mut group = group;
            let member = self.human_member_from_request(&item);
            group.members = merge_members(&group.members, std::slice::from_ref(&member));
            let saved = self.persist(&group)?;
            let delivery_errors = self.broadcast_member(&saved, member, None).await;
            self.emit("member-joined", Some(&saved.id));
            return Ok(admission(&saved, delivery_errors));
        }
        // Room is counted against the requester when the request is theirs to
        // vouch for: it came straight from them, or through an owner or an
        // admin, who are trusted with who joins. A plain member that passed
        // it on named the requester, and nobody here saw the requester: that
        // one is counted against the member, so a member can have at most a
        // few waiting on anybody's say but its own.
        let counted = match forwarded_by.is_empty() {
            true => requester_peer_id.as_str(),
            false if self.is_join_decider(&group, &forwarded_by) => requester_peer_id.as_str(),
            false => actor,
        };
        self.require_inbox_room(counted)?;
        self.save_inbox(&item)?;
        // Whoever is at hand can deal with it: the owner and the admins each
        // get their own copy, and whoever decides closes the others'. A copy
        // sent by one of them has already reached the rest. What was received
        // goes on as it was, the code with it: the copy carries the code this
        // copy has, which is the one it came with, or the certified one when
        // it came straight from the requester. Nothing the requester put in
        // the body as its own code goes any further.
        if !self.is_join_decider(&group, &forwarded_by) {
            let mut request = value.clone();
            request.remove("forwardedBy");
            request.insert("forwardedBy".to_string(), json!(self.instance_id));
            match &item.from_safety_code {
                Some(code) => {
                    request.insert("requesterSafetyCode".to_string(), json!(code));
                }
                None => {
                    request.remove("requesterSafetyCode");
                }
            }
            let deciders = self.join_deciders(&group);
            join_all(deciders.into_iter().map(|(peer_id, base_url)| {
                let body = Value::Object(request.clone());
                async move {
                    let _ = self
                        .post_json(
                            &base_url,
                            "/api/online-groups/join-requests".to_string(),
                            body,
                            &peer_id,
                            None,
                            None,
                        )
                        .await;
                }
            }))
            .await;
        }
        self.emit("join-request-received", Some(&group.id));
        if group.join_policy == JoinPolicy::Open {
            // An open group, but the requester is on a version that still
            // expects an invitation to accept. Send one now; nobody has to
            // approve it.
            if let Err(error) = self.send_join_invitation(&group.id, &item).await {
                tracing::warn!(
                    code = %error.code,
                    message = %error.message,
                    "online groups: a requester on an older version could not be invited into an open group"
                );
            }
        }
        Ok(waiting_with(&self.answerable_by(&group)))
    }

    /// Another owner or admin instance has dealt with a request this instance
    /// also holds. Only somebody who could have dealt with it may say so.
    pub(crate) fn incoming_join_request_decided(
        self: &Arc<Self>,
        group_id: &str,
        access_token: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let group = self.require_token(group_id, access_token)?;
        let actor_is_admin = group
            .human_of(actor)
            .is_some_and(|row| row.access_role == AccessRole::Admin);
        if group.owner_peer_id != actor && !actor_is_admin {
            return Err(refused(to_peer::JOIN_REQUEST_DECIDER_ONLY));
        }
        let request_id = sanitize_text(payload.get("requestId").unwrap_or(&Value::Null), 120);
        let Some(mut item) = self.inbox_item(&request_id) else {
            return Ok(json!({ "accepted": true }));
        };
        let is_this_request = item.r#type == InboxType::JoinRequest
            && item.direction == InboxDirection::Incoming
            && item.group_id == group.id
            && item.status == InboxStatus::Pending;
        if !is_this_request {
            return Ok(json!({ "accepted": true }));
        }
        item.status = match payload.get("status").and_then(Value::as_str) {
            Some("rejected") => InboxStatus::Rejected,
            _ => InboxStatus::Approved,
        };
        self.save_inbox(&item)?;
        self.emit("join-request-decided", Some(&group.id));
        Ok(json!({ "accepted": true }))
    }

    /// The answer to a request this instance sent: let in, turned down, or
    /// put on a list nobody is reading.
    ///
    /// It counts only coming from the instance the request was sent to, or
    /// from one that instance named as able to answer for it when it took the
    /// request: that is whom this person chose to ask, and so whose yes they
    /// are waiting for. Anybody else's answer says nothing, whatever group
    /// and token it carries. A request from before the instance it was sent
    /// to was written down cannot be told from anybody's answer, so it is
    /// left alone: it can still be settled by taking up an invitation by
    /// hand.
    pub(crate) fn join_response(
        self: &Arc<Self>,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::JOIN_RESPONSE_PAYLOAD));
        };
        let request_id = sanitize_text(value.get("requestId").unwrap_or(&Value::Null), 120);
        let Some(mut item) = self.inbox_item(&request_id) else {
            return Ok(json!({ "accepted": true }));
        };
        if item.direction != InboxDirection::Outgoing || item.r#type != InboxType::JoinRequest {
            return Ok(json!({ "accepted": true }));
        }
        if !item.answered_by(actor) {
            return Err(refused(to_peer::JOIN_REQUEST_SENDER_MISMATCH));
        }
        if item.status != InboxStatus::Pending && item.status != InboxStatus::Approved {
            return Ok(json!({ "accepted": true }));
        }
        if value.get("status").and_then(Value::as_str) == Some("approved") {
            // Approval now carries the group itself, so there is no
            // invitation left to accept.
            if self.join_from_admission(&item.group_id, payload)?.is_some() {
                item.status = InboxStatus::Accepted;
                self.save_inbox(&item)?;
            }
            return Ok(json!({ "accepted": true }));
        }
        item.status = match value.get("status").and_then(Value::as_str) {
            Some("rejected") => InboxStatus::Rejected,
            _ => InboxStatus::Failed,
        };
        self.save_inbox(&item)?;
        self.emit("join-response", None);
        Ok(json!({ "accepted": true }))
    }

    /// Somebody takes up an invitation this instance sent them. Only an
    /// instance that holds the invitation credential can sign anybody in:
    /// without that check a member's copy, whose credential is empty, would
    /// take an empty invitation and let the access token out.
    pub(crate) async fn accept_invite(
        self: &Arc<Self>,
        group_id: &str,
        payload: &Value,
        actor: &str,
    ) -> GroupResult<Value> {
        let Some(value) = payload.as_object() else {
            return Err(refused(to_peer::ACCEPT_INVITE_PAYLOAD));
        };
        let mut group = self.require_group(group_id)?;
        let invite_token = sanitize_text(value.get("inviteToken").unwrap_or(&Value::Null), 200);
        if group.invite_token.is_empty() || invite_token != group.invite_token {
            return Err(refused(to_peer::INVITE_TOKEN_INVALID));
        }
        let peer_id = sanitize_text(value.get("peerId").unwrap_or(&Value::Null), 120);
        if peer_id.is_empty() {
            return Err(refused(to_peer::PEER_ID_MISSING));
        }
        if peer_id != actor {
            return Err(refused(to_peer::ACCEPT_INVITE_PEER_MISMATCH));
        }
        let at = now_iso();
        let member = human_row(
            &peer_id,
            text_or(value.get("displayName"), 80, defaults::DISPLAY_NAME),
            text_or(value.get("role"), 80, defaults::ROLE),
            normalize_avatar(value.get("avatar").unwrap_or(&Value::Null)),
            normalize_background(value.get("background").unwrap_or(&Value::Null)),
            normalize_tags(value.get("tags").unwrap_or(&Value::Null)),
            AccessRole::Member,
            normalize_base_url(&sanitize_text(
                value.get("baseUrl").unwrap_or(&Value::Null),
                500,
            )),
            &at,
        );
        // Before anything is written: a person let in with an address nobody
        // can reach would be in the roster and out of reach for good.
        check_address(&member.base_url)?;
        group.members = merge_members(&group.members, std::slice::from_ref(&member));
        let saved = self.persist(&group)?;
        // Let the others know before the answer, so that the answer can say
        // who was not told. A peer that does not answer is waited for only to
        // the admission timeout; the next sync is what catches it up.
        let delivery_errors = self
            .broadcast_member(&saved, member, Some(ADMIT_ANNOUNCE_TIMEOUT_MS))
            .await;
        self.emit("member-joined", Some(&saved.id));
        Ok(json!({
            "group": saved.view(),
            "accessToken": saved.access_token,
            "deliveryErrors": delivery_errors,
        }))
    }
}

/// What another instance is told when it asks for something it may not have.
fn refused(message: impl Into<String>) -> GroupError {
    GroupError::new(code::REFUSED, message)
}

/// A text field as it is kept, or something else when it is empty.
fn text_or(value: Option<&Value>, limit: usize, fallback: &str) -> String {
    let text = sanitize_text(value.unwrap_or(&Value::Null), limit);
    if text.is_empty() {
        fallback.to_string()
    } else {
        text
    }
}
