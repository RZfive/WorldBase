//! Tasks handed to an Agent: who may hand one over, whose word is needed
//! before an Agent of somebody else's is run, and how the Agent's answer
//! gets back into the group.
//!
//! A delegation to an Agent of this instance's own runs at once. One to an
//! Agent of somebody else's waits on that person's machine, in their copy of
//! the group, until they say yes; from there on the one who asked only hears
//! how it is going.

use std::sync::Arc;

use serde_json::{json, Value};

use super::{
    agent::{group_context, AgentRun},
    groups::mentioned_peers,
    spawn, QueuedDelegation, Shared,
};
use crate::error::{GroupError, GroupResult};
use crate::messages as msg;
use crate::store::AgentGrant;
use crate::text::{cut, date_parse_ms, now_iso, now_ms, random_uuid, sanitize_str};
use crate::types::*;

/// What reserving an Agent's one execution slot did.
enum RunReservation {
    /// The caller owns the slot until it lets go of it.
    Started,
    /// The task is waiting behind the turn that is running.
    Queued,
    /// The same task is already in that queue.
    AlreadyQueued,
    /// The queue is as long as it may be.
    Full,
}

/// One Agent in one group, named so its slot and queue cannot be shared with
/// the same Agent in another group.
fn agent_run_key(group_id: &str, agent_member_id: &str) -> String {
    format!("{group_id}\u{1f}{agent_member_id}")
}

/// Changes the delegation with that id in `group` and hands back the changed
/// row. `None` when there is none, in which case whoever asked for it has
/// taken it away in the meantime and nothing is done.
fn edit_delegation(
    group: &mut GroupRecord,
    delegation_id: &str,
    edit: impl FnOnce(&mut Delegation),
) -> Option<Delegation> {
    let delegation = group.delegation_mut(delegation_id)?;
    edit(delegation);
    Some(delegation.clone())
}

impl Shared {
    pub(crate) fn owns_group_agent<'a>(
        &self,
        group: &'a GroupRecord,
        member_id: &str,
    ) -> GroupResult<&'a Member> {
        group
            .member_by_id(member_id)
            .filter(|member| member.kind == MemberKind::Agent && member.peer_id == self.instance_id)
            .filter(|_| group.human_of(&self.instance_id).is_some())
            .ok_or_else(|| GroupError::forbidden("Only the Agent owner can change its settings."))
    }

    pub(crate) fn agent_grants(
        &self,
        group_id: &str,
        agent_member_id: &str,
        peer_ids: Option<&[Value]>,
    ) -> GroupResult<Vec<String>> {
        let group = self.require_group(group_id)?;
        let agent = self.owns_group_agent(&group, agent_member_id)?;
        self.with_state(|state| {
            let mut grants = state.store.agent_grants(group_id).map_err(GroupError::io)?;
            grants.retain(|grant| valid_grant(&group, grant));
            if let Some(peer_ids) = peer_ids {
                if peer_ids.len() > MAX_MEMBERS_PER_GROUP {
                    return Err(GroupError::invalid("Too many Agent grants."));
                }
                grants.retain(|grant| grant.agent_member_id != agent.id);
                for peer_id in peer_ids {
                    let peer = peer_id
                        .as_str()
                        .filter(|peer_id| *peer_id != self.instance_id)
                        .and_then(|peer_id| group.human_of(peer_id))
                        .ok_or_else(|| GroupError::invalid(msg::MEMBER_NOT_IN_GROUP))?;
                    if !grants.iter().any(|grant| {
                        grant.agent_member_id == agent.id && grant.peer_id == peer.peer_id
                    }) {
                        grants.push(AgentGrant {
                            agent_member_id: agent.id.clone(),
                            agent_joined_at: agent.joined_at.clone(),
                            peer_id: peer.peer_id.clone(),
                            peer_joined_at: peer.joined_at.clone(),
                        });
                    }
                }
                state
                    .store
                    .save_agent_grants(group_id, &grants)
                    .map_err(GroupError::io)?;
            }
            Ok(grants
                .into_iter()
                .filter(|grant| grant.agent_member_id == agent.id)
                .map(|grant| grant.peer_id)
                .collect())
        })
    }

    pub(crate) fn has_agent_grant(
        &self,
        group: &GroupRecord,
        agent_member_id: &str,
        peer_id: &str,
    ) -> bool {
        if self.owns_group_agent(group, agent_member_id).is_err() {
            return false;
        }
        self.with_state(|state| {
            state.store.agent_grants(&group.id).is_ok_and(|grants| {
                grants.iter().any(|grant| {
                    grant.agent_member_id == agent_member_id
                        && grant.peer_id == peer_id
                        && valid_grant(group, grant)
                })
            })
        })
    }

    /// Hands a task to an Agent in the group. `source_agent_id` names the
    /// Agent that is handing it on, when it is not a person asking.
    ///
    /// For an Agent of this instance's own the task is run without asking:
    /// this person wrote the task. For anybody else's Agent it waits in their
    /// copy of the group until they approve it.
    pub(crate) async fn create_delegation(
        self: &Arc<Self>,
        group_id: &str,
        target_member_id: &str,
        task: &str,
        source_agent_id: Option<&str>,
    ) -> GroupResult<Value> {
        self.create_delegation_from(group_id, target_member_id, task, source_agent_id, None)
            .await
    }

    async fn create_delegation_from(
        self: &Arc<Self>,
        group_id: &str,
        target_member_id: &str,
        task: &str,
        source_agent_id: Option<&str>,
        source_message: Option<&Message>,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        let target = group
            .members
            .iter()
            .find(|member| member.id == target_member_id && member.kind == MemberKind::Agent)
            .filter(|member| member.agent_id.is_some());
        let Some(target) = target else {
            return Err(GroupError::invalid(msg::DELEGATION_TARGET_MISSING));
        };
        let text = sanitize_str(task, DELEGATION_TASK_MAX);
        if text.is_empty() {
            return Err(GroupError::invalid(msg::DELEGATION_TASK_EMPTY));
        }
        if group
            .delegations
            .iter()
            .filter(|delegation| delegation.status == DelegationStatus::PendingOwnerApproval)
            .count()
            >= MAX_PENDING_DELEGATIONS
        {
            return Err(GroupError::invalid(msg::TOO_MANY_PENDING_DELEGATIONS));
        }
        let identity = self.identity();
        if group.human_of(&identity.instance_id).is_none() {
            return Err(GroupError::forbidden(msg::NOT_A_MEMBER));
        }
        let source_agent = source_agent_id
            .filter(|agent_id| !agent_id.is_empty())
            .and_then(|agent_id| {
                group.members.iter().find(|member| {
                    member.kind == MemberKind::Agent
                        && member.peer_id == identity.instance_id
                        && member.agent_id.as_deref() == Some(agent_id)
                })
            });
        let now = now_iso();
        let delegation = Delegation {
            id: random_uuid(),
            group_id: group.id.clone(),
            from_peer_id: identity.instance_id.clone(),
            from_name: identity.display_name.clone(),
            from_agent_id: source_agent.and_then(|agent| agent.agent_id.clone()),
            from_agent_name: source_agent.map(|agent| {
                agent
                    .agent_name
                    .as_deref()
                    .filter(|name| !name.is_empty())
                    .unwrap_or(&agent.role)
                    .to_string()
            }),
            to_agent_member_id: target.id.clone(),
            to_agent_name: target
                .agent_name
                .as_deref()
                .filter(|name| !name.is_empty())
                .unwrap_or(&target.role)
                .to_string(),
            to_owner_peer_id: target.peer_id.clone(),
            task: text,
            context: None,
            source_message_id: source_message.map(|message| message.id.clone()),
            // Somebody else's Agent is not run on this person's word alone.
            status: if target.peer_id == identity.instance_id {
                DelegationStatus::Approved
            } else {
                DelegationStatus::PendingOwnerApproval
            },
            created_at: now.clone(),
            updated_at: now,
            decided_at: None,
            result: None,
            error: None,
        };
        group.delegations =
            merge_delegations(&group.delegations, std::slice::from_ref(&delegation));
        let saved = self.persist(&group)?;
        self.broadcast_delegation(&saved, &delegation, source_message)
            .await;
        self.emit("delegation-created", Some(&saved.id));
        let executed = delegation.status == DelegationStatus::Approved;
        if executed {
            // Not waited for: an Agent may take minutes, and whoever asked
            // has the delegation on record already.
            run_in_background(self, saved.id.clone(), delegation.id.clone(), false);
        }
        Ok(json!({
            "group": saved.view(),
            "delegation": delegation,
            "executed": executed,
        }))
    }

    /// Answers a task that was handed to one of this instance's Agents.
    pub(crate) async fn decide_delegation(
        self: &Arc<Self>,
        group_id: &str,
        delegation_id: &str,
        approved: bool,
    ) -> GroupResult<Value> {
        let mut group = self.require_group(group_id)?;
        let Some(delegation) = group.delegation_mut(delegation_id) else {
            return Err(GroupError::invalid(msg::DELEGATION_NOT_FOUND));
        };
        if delegation.to_owner_peer_id != self.instance_id {
            return Err(GroupError::forbidden(msg::DELEGATION_OWNER_DECIDES));
        }
        if delegation.status != DelegationStatus::PendingOwnerApproval {
            return Err(GroupError::invalid(msg::DELEGATION_ALREADY_DECIDED));
        }
        let decided_at = now_iso();
        let decided = edit_delegation(&mut group, delegation_id, |delegation| {
            delegation.status = if approved {
                DelegationStatus::Approved
            } else {
                DelegationStatus::Rejected
            };
            delegation.decided_at = Some(decided_at.clone());
            delegation.updated_at = decided_at;
        });
        let Some(decided) = decided else {
            return Err(GroupError::internal(
                "the delegation went away while it was being decided",
            ));
        };
        let saved = self.persist(&group)?;
        self.broadcast_delegation_decision(&saved, &decided).await;
        self.emit("delegation-decided", Some(&saved.id));
        if approved {
            run_in_background(self, saved.id.clone(), decided.id.clone(), false);
        }
        Ok(saved.view())
    }

    /// Runs an approved task on this instance's Agent and tells the group what
    /// it answered.
    ///
    /// One Agent answers one turn at a time. A task that arrives while it is
    /// working waits in [`State::queued_delegations`](super::State) until the
    /// turn ends, then starts with the group as it stands at that moment.
    ///
    /// Each step is written down before the next is told to the others, so
    /// that a copy of the group anywhere can say how far the task got, even if
    /// this instance stops in the middle of it.
    pub(crate) async fn execute_delegation(
        self: Arc<Self>,
        group_id: String,
        delegation_id: String,
        standing_grant: bool,
    ) {
        let Some(group) = self.stored_group(&group_id) else {
            return;
        };
        let Some(delegation) = group
            .delegations
            .iter()
            .find(|delegation| delegation.id == delegation_id)
        else {
            return;
        };
        if delegation.to_owner_peer_id != self.instance_id
            || !matches!(
                delegation.status,
                DelegationStatus::Approved | DelegationStatus::Queued
            )
        {
            return;
        }
        let key = agent_run_key(&group_id, &delegation.to_agent_member_id);
        match self.reserve_agent_run(&key, &group_id, &delegation_id, standing_grant) {
            RunReservation::Started => {}
            RunReservation::Queued => {
                self.mark_delegation_queued(&group_id, &delegation_id).await;
                return;
            }
            RunReservation::AlreadyQueued => return,
            RunReservation::Full => {
                self.delegation_did_not_run(
                    &group_id,
                    &delegation_id,
                    msg::TOO_MANY_QUEUED_DELEGATIONS.to_string(),
                )
                .await;
                return;
            }
        }
        Arc::clone(&self)
            .run_delegation(group_id, delegation_id, standing_grant)
            .await;
        self.release_agent_run(&key);
    }

    /// Takes the one execution slot for an Agent, or puts the task in that
    /// Agent's queue when the slot is taken.
    fn reserve_agent_run(
        &self,
        key: &str,
        group_id: &str,
        delegation_id: &str,
        standing_grant: bool,
    ) -> RunReservation {
        self.with_state(|state| {
            if !state.running_agents.contains(key) {
                state.running_agents.insert(key.to_string());
                return RunReservation::Started;
            }
            let queue = state.queued_delegations.entry(key.to_string()).or_default();
            if queue
                .iter()
                .any(|queued| queued.delegation_id == delegation_id)
            {
                return RunReservation::AlreadyQueued;
            }
            if queue.len() >= MAX_QUEUED_DELEGATIONS {
                return RunReservation::Full;
            }
            queue.push_back(QueuedDelegation {
                group_id: group_id.to_string(),
                delegation_id: delegation_id.to_string(),
                standing_grant,
            });
            RunReservation::Queued
        })
    }

    /// Tells the group an approved task is waiting for the Agent's current
    /// turn to end. A task already taken up is left as it is.
    async fn mark_delegation_queued(self: &Arc<Self>, group_id: &str, delegation_id: &str) {
        let Some(mut group) = self.stored_group(group_id) else {
            return;
        };
        let queued = edit_delegation(&mut group, delegation_id, |delegation| {
            if delegation.status == DelegationStatus::Approved {
                delegation.status = DelegationStatus::Queued;
                delegation.updated_at = now_iso();
            }
        });
        let Some(queued) = queued.filter(|queued| queued.status == DelegationStatus::Queued) else {
            return;
        };
        if let Err(error) = self.persist(&group) {
            tracing::error!(
                code = %error.code,
                message = %error.message,
                group = %group.id,
                delegation = %delegation_id,
                "online groups: a queued delegation could not be written down"
            );
            return;
        }
        self.broadcast_delegation_decision(&group, &queued).await;
        self.emit("delegation-queued", Some(&group.id));
    }

    /// Lets go of an Agent's slot and starts the oldest follow-up, if any.
    fn release_agent_run(self: &Arc<Self>, key: &str) {
        let next = self.with_state(|state| {
            let next = state
                .queued_delegations
                .get_mut(key)
                .and_then(|queue| queue.pop_front());
            if next.is_none() {
                state.queued_delegations.remove(key);
                state.running_agents.remove(key);
            }
            next
        });
        let Some(next) = next else {
            return;
        };
        let shared = Arc::clone(self);
        let next_key = key.to_string();
        let started = spawn(async move {
            Arc::clone(&shared)
                .run_delegation(next.group_id, next.delegation_id, next.standing_grant)
                .await;
            shared.release_agent_run(&next_key);
        });
        if started.is_none() {
            // No runtime to start the next one on: do not leave the slot
            // reserved forever. What is still queued is closed by recovery.
            self.with_state(|state| {
                state.running_agents.remove(key);
                state.queued_delegations.remove(key);
            });
        }
    }

    /// Runs one task that already owns its Agent's slot.
    async fn run_delegation(
        self: Arc<Self>,
        group_id: String,
        delegation_id: String,
        standing_grant: bool,
    ) {
        let Some(mut group) = self.stored_group(&group_id) else {
            return;
        };
        let Some(delegation) = group.delegation_mut(&delegation_id).cloned() else {
            return;
        };
        // Approvals that are not this instance's to act on, and tasks already
        // under way, are left alone.
        if !matches!(
            delegation.status,
            DelegationStatus::Approved | DelegationStatus::Queued
        ) || delegation.to_owner_peer_id != self.instance_id
        {
            return;
        }
        if standing_grant
            && !self.has_agent_grant(
                &group,
                &delegation.to_agent_member_id,
                &delegation.from_peer_id,
            )
        {
            self.delegation_did_not_run(
                &group_id,
                &delegation_id,
                "The Agent authorization was revoked.".to_string(),
            )
            .await;
            return;
        }
        let agent = group
            .members
            .iter()
            .find(|member| {
                member.id == delegation.to_agent_member_id && member.kind == MemberKind::Agent
            })
            .cloned();
        let agent_id = agent.as_ref().and_then(|agent| agent.agent_id.clone());
        let Some(agent_id) = agent_id else {
            // A row that names no Agent of this machine can never be run.
            self.delegation_did_not_run(
                &group_id,
                &delegation_id,
                msg::AGENT_EXECUTOR_UNAVAILABLE.to_string(),
            )
            .await;
            return;
        };

        let running = edit_delegation(&mut group, &delegation_id, |delegation| {
            delegation.status = DelegationStatus::Running;
            delegation.updated_at = now_iso();
        });
        let Some(running) = running else {
            return;
        };
        if let Err(error) = self.persist(&group) {
            tracing::error!(
                code = %error.code,
                message = %error.message,
                group = %group.id,
                delegation = %delegation_id,
                "online groups: a delegation could not be marked as running"
            );
            return;
        }
        self.broadcast_delegation_decision(&group, &running).await;
        self.emit("delegation-running", Some(&group.id));

        let context = group_context(&group, agent.as_ref());
        let images = if let Some(source_message) = delegation
            .source_message_id
            .as_deref()
            .and_then(|id| group.messages.iter().find(|message| message.id == id))
        {
            let mut images = Vec::new();
            for attachment in source_message
                .attachments
                .iter()
                .filter(|attachment| attachment.mime_type.starts_with("image/"))
            {
                match self.read_attachment(&group.id, &attachment.id).await {
                    Ok(data) => images.push(json!({
                        "name": data.get("name").and_then(Value::as_str).unwrap_or(&attachment.name),
                        "mimeType": data.get("mimeType").and_then(Value::as_str).unwrap_or(&attachment.mime_type),
                        "dataBase64": data.get("dataBase64").and_then(Value::as_str).unwrap_or_default(),
                        "attachmentId": attachment.id,
                        "messageId": source_message.id,
                    })),
                    Err(error) => tracing::warn!(
                        code = %error.code,
                        message = %error.message,
                        group = %group.id,
                        attachment = %attachment.id,
                        "online groups: an image attached to an Agent task could not be read"
                    ),
                }
            }
            images
        } else {
            Vec::new()
        };
        let outcome = self
            .run_agent(
                &agent_id,
                &running.task,
                &context,
                &images,
                &group.name,
                &group.id,
                standing_grant,
            )
            .await;
        let (reply, reply_files) = match outcome {
            AgentRun::Said(result) => {
                let reply = sanitize_str(&result.text, MAX_MESSAGE_CHARS);
                if reply.is_empty() && result.attachments.is_empty() {
                    self.delegation_did_not_run(
                        &group_id,
                        &delegation_id,
                        msg::AGENT_NO_RESULT.to_string(),
                    )
                    .await;
                    return;
                }
                let reply = if reply.is_empty() {
                    "图片已生成".to_string()
                } else {
                    reply
                };
                (reply, result.attachments)
            }
            AgentRun::Silent => {
                self.delegation_did_not_run(
                    &group_id,
                    &delegation_id,
                    msg::AGENT_NO_RESULT.to_string(),
                )
                .await;
                return;
            }
            AgentRun::Failed(error) => {
                self.delegation_did_not_run(&group_id, &delegation_id, error)
                    .await;
                return;
            }
            AgentRun::Unanswered => {
                self.delegation_did_not_run(
                    &group_id,
                    &delegation_id,
                    msg::AGENT_EXECUTOR_UNAVAILABLE.to_string(),
                )
                .await;
                return;
            }
        };

        // Read again: the Agent took its time, and the group may have changed
        // under this copy while it did.
        let Some(mut latest) = self.stored_group(&group_id) else {
            return;
        };
        let identity = self.identity();
        let Some(agent) = agent.as_ref() else {
            return;
        };
        let prepared = match self.prepare_attachments(&latest.id, &reply_files) {
            Ok(prepared) => prepared,
            Err(error) => {
                self.delegation_did_not_run(&group_id, &delegation_id, error.message)
                    .await;
                return;
            }
        };
        let carried: Vec<_> = prepared.iter().map(|file| file.carried()).collect();
        let now = now_iso();
        let completed = edit_delegation(&mut latest, &delegation_id, |delegation| {
            delegation.status = DelegationStatus::Completed;
            delegation.result = Some(reply.clone());
            delegation.decided_at =
                Some(delegation.decided_at.clone().unwrap_or_else(|| now.clone()));
            delegation.updated_at = now.clone();
        });
        let Some(completed) = completed else {
            return;
        };
        let message = Message {
            reactions: Vec::new(),
            receipts: Vec::new(),
            reply_to: None,
            id: random_uuid(),
            group_id: latest.id.clone(),
            sender_peer_id: identity.instance_id.clone(),
            sender_name: agent
                .agent_name
                .as_deref()
                .filter(|name| !name.is_empty())
                .unwrap_or(&agent.role)
                .to_string(),
            sender_role: agent.role.clone(),
            sender_avatar: agent.agent_icon.clone(),
            sender_background: Some(identity.background),
            sender_tags: Some(identity.tags.clone()),
            kind: MessageKind::Agent,
            // An Agent can @-name a person as well as another Agent.
            mention_peer_ids: mentioned_peers(&reply, &latest, &identity.instance_id),
            content: reply,
            attachments: prepared.iter().map(|file| file.metadata.clone()).collect(),
            created_at: now,
            delegation_id: Some(delegation_id.clone()),
        };
        latest.messages = merge_messages(&latest.messages, std::slice::from_ref(&message));
        if let Err(error) = self.persist(&latest) {
            tracing::error!(
                code = %error.code,
                message = %error.message,
                group = %latest.id,
                delegation = %delegation_id,
                "online groups: a finished delegation could not be written down"
            );
            return;
        }
        self.broadcast_delegation_decision(&latest, &completed)
            .await;
        self.broadcast_message(&latest, &message, &carried).await;
        self.emit("delegation-completed", Some(&latest.id));
        // Not waited for: whoever the answer hands a task on to is told
        // while the answer itself is already in the timeline.
        let group_id = latest.id.clone();
        spawn(self.route_mention_delegations(group_id, message, Some(agent.clone())));
    }

    /// Closes a task that could not be run, with the reason, and tells the
    /// group.
    async fn delegation_did_not_run(
        self: &Arc<Self>,
        group_id: &str,
        delegation_id: &str,
        reason: String,
    ) {
        let Some(mut latest) = self.stored_group(group_id) else {
            return;
        };
        let failed = edit_delegation(&mut latest, delegation_id, |delegation| {
            delegation.status = DelegationStatus::Failed;
            // Kept to what a decision carries: every other copy keeps no
            // more of it.
            delegation.error = Some(cut(&reason, DELEGATION_ERROR_MAX).to_string());
            delegation.updated_at = now_iso();
        });
        let Some(failed) = failed else {
            return;
        };
        if let Err(error) = self.persist(&latest) {
            tracing::error!(
                code = %error.code,
                message = %error.message,
                group = %latest.id,
                delegation = %delegation_id,
                "online groups: a failed delegation could not be written down"
            );
            return;
        }
        self.broadcast_delegation_decision(&latest, &failed).await;
        self.emit("delegation-failed", Some(&latest.id));
    }

    /// Puts what an Agent answered into the timeline as its own message, and
    /// tells the rest of the group.
    pub(crate) async fn post_agent_message(
        self: &Arc<Self>,
        group: &GroupRecord,
        member: &Member,
        reply: &str,
    ) -> GroupResult<Value> {
        self.post_agent_message_with_files(group, member, reply, &[])
            .await
    }

    /// Puts an Agent's reply and any generated files in the timeline, and
    /// tells the rest of the group.
    pub(crate) async fn post_agent_message_with_files(
        self: &Arc<Self>,
        group: &GroupRecord,
        member: &Member,
        reply: &str,
        files: &[Value],
    ) -> GroupResult<Value> {
        let identity = self.identity();
        let reply = sanitize_str(reply, MAX_MESSAGE_CHARS);
        if reply.is_empty() && files.is_empty() {
            return Err(GroupError::unavailable(msg::AGENT_NO_RESULT));
        }
        let reply = if reply.is_empty() {
            "图片已生成".to_string()
        } else {
            reply
        };
        let prepared = self.prepare_attachments(&group.id, files)?;
        let carried: Vec<_> = prepared.iter().map(|file| file.carried()).collect();
        let message = Message {
            reactions: Vec::new(),
            receipts: Vec::new(),
            reply_to: None,
            id: random_uuid(),
            group_id: group.id.clone(),
            sender_peer_id: identity.instance_id.clone(),
            sender_name: member
                .agent_name
                .as_deref()
                .filter(|name| !name.is_empty())
                .unwrap_or(&member.role)
                .to_string(),
            sender_role: member.role.clone(),
            sender_avatar: member.agent_icon.clone(),
            sender_background: Some(identity.background),
            sender_tags: Some(identity.tags.clone()),
            kind: MessageKind::Agent,
            content: reply.clone(),
            attachments: prepared.iter().map(|file| file.metadata.clone()).collect(),
            created_at: now_iso(),
            delegation_id: None,
            mention_peer_ids: mentioned_peers(&reply, group, &identity.instance_id),
        };
        let mut group = group.clone();
        group.messages = merge_messages(&group.messages, std::slice::from_ref(&message));
        let saved = self.persist(&group)?;
        let delivery_errors = self.broadcast_message(&saved, &message, &carried).await;
        self.emit("agent-message", Some(&saved.id));
        let group_id = saved.id.clone();
        spawn(Arc::clone(self).route_mention_delegations(group_id, message, Some(member.clone())));
        Ok(json!({ "group": saved.view(), "deliveryErrors": delivery_errors }))
    }

    /// Hands a task to each Agent a message @-names.
    ///
    /// A task handed on by an Agent is only ever handed on once: a delegation
    /// to the same Agent, from the same sender, around the time of the same
    /// message is taken to be this one already made. Whoever the message came
    /// from is left out.
    pub(crate) async fn route_mention_delegations(
        self: Arc<Self>,
        group_id: String,
        message: Message,
        source_agent: Option<Member>,
    ) {
        let Some(group) = self.stored_group(&group_id) else {
            return;
        };
        let (targets, task) = crate::mentions::resolve_agent_mentions(&message.content, &group);
        if targets.is_empty() {
            return;
        }
        let message_at = date_parse_ms(&message.created_at).unwrap_or_else(now_ms);
        for target in targets {
            if source_agent
                .as_ref()
                .is_some_and(|agent| agent.id == target.id)
            {
                continue;
            }
            let already_made = group.delegations.iter().any(|delegation| {
                is_already_made(
                    delegation,
                    &target,
                    &message,
                    message_at,
                    &task,
                    source_agent.as_ref(),
                )
            });
            if already_made {
                continue;
            }
            let source_agent_id = source_agent
                .as_ref()
                .and_then(|agent| agent.agent_id.as_deref());
            if let Err(error) = self
                .create_delegation_from(
                    &group.id,
                    &target.id,
                    &task,
                    source_agent_id,
                    Some(&message),
                )
                .await
            {
                tracing::warn!(
                    code = %error.code,
                    message = %error.message,
                    group = %group.id,
                    agent = %target.id,
                    "online groups: a task @-handed to an Agent could not be delegated"
                );
                // The next one would fail for the same reason.
                break;
            }
        }
    }
}

/// Starts a task without waiting for it.
///
/// On its own, and not written where a task is made, because the compiler
/// has to be able to tell that a task may be moved between threads: it
/// follows what a task is made of, from this one to the hand-offs it starts
/// and back to this one, and only comes round in a circle. Written here, the
/// circle is never walked.
pub(super) fn run_in_background(
    shared: &Arc<Shared>,
    group_id: String,
    delegation_id: String,
    standing_grant: bool,
) {
    let shared = Arc::clone(shared);
    spawn(shared.execute_delegation(group_id, delegation_id, standing_grant));
}

fn valid_grant(group: &GroupRecord, grant: &AgentGrant) -> bool {
    group
        .member_by_id(&grant.agent_member_id)
        .is_some_and(|agent| {
            agent.kind == MemberKind::Agent && agent.joined_at == grant.agent_joined_at
        })
        && group
            .human_of(&grant.peer_id)
            .is_some_and(|human| human.joined_at == grant.peer_joined_at)
}

/// Whether a delegation already in the group is this hand-off, made a moment
/// ago by the same sender to the same Agent: nothing of the sort is made
/// twice over one message.
fn is_already_made(
    delegation: &Delegation,
    target: &Member,
    message: &Message,
    message_at: i64,
    task: &str,
    source_agent: Option<&Member>,
) -> bool {
    if delegation.to_agent_member_id != target.id
        || delegation.from_peer_id != message.sender_peer_id
        || matches!(
            delegation.status,
            DelegationStatus::Failed | DelegationStatus::Rejected
        )
    {
        return false;
    }
    match source_agent {
        Some(source_agent) => {
            if delegation.from_agent_id != source_agent.agent_id {
                return false;
            }
        }
        None if delegation.from_agent_id.is_some() => return false,
        None => {}
    }
    let created = date_parse_ms(&delegation.created_at).unwrap_or(message_at);
    if (message_at - created).abs() > MENTION_DEDUP_WINDOW_MS {
        return false;
    }
    // From a person, the task has to read as the same one; the words of one
    // Agent's hand-off are its own and are not compared.
    if source_agent.is_some() {
        return true;
    }
    delegation.task == task || delegation.task.contains(task) || task.contains(&delegation.task)
}
