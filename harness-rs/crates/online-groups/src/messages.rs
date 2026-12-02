//! Every refusal, in the words it had before the move into Rust.
//!
//! The window shows these as they are, so none of them is reworded, with one
//! made the same as another on purpose: `LINK_OUTDATED` is the channel's own
//! sentence, since one instance used to report a peer on an old version two
//! ways. The ones in English are what another instance is told; they were
//! never translated, and `status_for_error` reads two words out of them to
//! pick a status.

/// A display name may not be emptied.
pub const DISPLAY_NAME_REQUIRED: &str = "WorldBase 显示名不能为空。";
/// A group name may not be emptied.
pub const GROUP_NAME_REQUIRED: &str = "群组名称不能为空。";
/// A join policy that is not one of the three.
pub const JOIN_POLICY_INVALID: &str = "加群方式无效。";
/// Only the owner changes who may join.
pub const JOIN_POLICY_OWNER_ONLY: &str = "只有群主可以修改加群方式。";
/// The start of "not found on the network"; the peer id follows.
pub const PEER_NOT_FOUND: &str = "未找到在线世界：";
/// Why nothing is sent to a peer whose link is not secure. It is on a version
/// from before there were certificates.
///
/// The channel's own words for the same peer, not a sentence of this crate's:
/// what the channel refuses to send to is refused here with what it would have
/// said, so a person is not told of one peer two ways from one instance.
pub const LINK_OUTDATED: &str = worldbase_lan::channel::service::OUTDATED_PEER;
/// The same, for a certificate other than the one the peer is known by.
pub const LINK_UNTRUSTED: &str = "对方的身份证书和之前记录的不一致，已拒绝连接。";
/// The same, for a certificate that does not read or names another instance.
pub const LINK_INVALID: &str = "对方的身份证书无效，已拒绝连接。";
/// A peer cannot be trusted when it announces no certificate that names it.
pub const TRUST_NO_CERTIFICATE: &str = "对方的身份证书无效，无法信任。";
/// Owner or admin only.
pub const ADMINS_ONLY: &str = "只有群主或管理员可以执行此操作。";
/// Appointing admins is the owner's alone.
pub const OWNER_SETS_ADMINS: &str = "只有群主可以设置管理员。";
/// Whoever is to be made an admin has to be in the group, and not the owner.
pub const MEMBER_NOT_IN_GROUP: &str = "该成员不在群组中。";
/// Asked to join somebody who is not announcing.
pub const PEER_OFFLINE: &str = "该 WorldBase 已离线。";
/// The group is no longer in the peer's public list.
pub const GROUP_NO_LONGER_PUBLIC: &str = "该在线群组已不再公开。";
/// An answer to an accepted invitation that has no group in it.
pub const ADMISSION_INVALID: &str = "对方没有返回有效的群组数据。";
/// No such invitation, or one already dealt with.
pub const INVITATION_GONE: &str = "邀请不存在或已处理。";
/// Taking up an invitation to a group this instance is already in. Nothing is
/// asked of the inviter, and the invitation is marked dealt with all the same.
pub const ALREADY_IN_GROUP: &str = "你已经在这个群里了。";
/// No such join request, or one already dealt with.
pub const JOIN_REQUEST_GONE: &str = "入群申请不存在或已处理。";
/// This instance is not in the group.
pub const NOT_A_MEMBER: &str = "当前实例不是该群组的成员。";
/// No Agent by that id on this machine.
pub const AGENT_NOT_FOUND: &str = "本机 Agent 不存在。";
/// The name given to an Agent when it is put in is brackets and punctuation
/// only: nothing an `@` could name.
pub const AGENT_NAME_UNUSABLE: &str = "给 Agent 起的名字里没有能用来点名的字。";
/// The name given to an Agent when it is put in is what somebody else in the
/// group goes by already. Two by one name could not be told apart by an `@`.
pub const AGENT_NAME_TAKEN: &str = "这个名字群里已经有成员在用了，换一个才能点到它。";
/// An Agent can only be taken out by whoever put it in.
pub const REMOVE_OWN_AGENTS_ONLY: &str = "只能移除自己加入群组的 Agent。";
/// The owner has to dissolve or hand the group on.
pub const OWNER_CANNOT_LEAVE: &str = "群主不能直接退出，请先删除群组或转移群主。";
/// Dissolving is the owner's alone.
pub const OWNER_DELETES_ONLY: &str = "只有群主可以解散在线群组。";
/// A message needs text or a file.
pub const MESSAGE_EMPTY: &str = "消息内容不能为空。";
/// The start of "attachment so-and-so is empty"; the name is in between.
pub const ATTACHMENT_EMPTY_A: &str = "附件 ";
/// The end of the same.
pub const ATTACHMENT_EMPTY_B: &str = " 为空。";
/// The end of "attachment so-and-so is over 6MB".
pub const ATTACHMENT_TOO_LARGE_B: &str = " 超过 6MB。";
/// More files with one message than go.
pub const TOO_MANY_ATTACHMENTS: &str = "一次最多发送 5 个附件。";
/// The files of one message together are too much.
pub const UPLOAD_TOO_LARGE: &str = "单条消息附件总大小超过 7MB。";
/// The roster of the group holds as many rows as a group keeps, so nobody
/// more is let in. Said to the person, and to the instance that pushed a row.
pub const GROUP_FULL: &str = "群组成员已达上限。";
/// No such attachment in the group.
pub const ATTACHMENT_NOT_FOUND: &str = "附件不存在。";
/// Whoever has the file does not say where it is.
pub const ATTACHMENT_SOURCE_GONE: &str = "附件来源当前不可用。";
/// The instance that has the file did not give it.
pub const ATTACHMENT_DOWNLOAD_FAILED: &str = "附件下载失败。";
/// What came back with the file is larger than a file may be.
pub const ATTACHMENT_OVER_LIMIT: &str = "附件超过大小限制。";
/// What came back with the file, or what was kept of it, is not the file the
/// message lists.
pub const ATTACHMENT_WRONG_CONTENT: &str = "附件内容和消息里写的不一致，没有取回。";
/// Only an Agent this instance put in may be made to speak.
pub const RUN_OWN_AGENTS_ONLY: &str = "只能让自己加入的 Agent 发言。";
/// What the Agent is asked cannot be empty.
pub const AGENT_PROMPT_EMPTY: &str = "给 Agent 的说明不能为空。";
/// Nobody can run the Agent from here.
pub const AGENT_EXECUTOR_NOT_READY: &str = "Agent 执行器尚未就绪。";
/// The Agent ran and said nothing.
pub const AGENT_NO_RESULT: &str = "Online group Agent returned no visible result.";
/// The Agent cannot be run: there is nobody to run it.
pub const AGENT_EXECUTOR_UNAVAILABLE: &str = "Agent executor is unavailable.";
/// This instance started again while the Agent was working.
pub const DELEGATION_INTERRUPTED: &str =
    "The owner WorldBase restarted before this Agent task completed.";
/// The Agent a task is for is not in the group.
pub const DELEGATION_TARGET_MISSING: &str = "目标 Agent 不在该群组中。";
/// A delegated task needs text.
pub const DELEGATION_TASK_EMPTY: &str = "委派任务不能为空。";
/// Too many delegations waiting for an answer.
pub const TOO_MANY_PENDING_DELEGATIONS: &str = "该群组待审批的 Agent 委派过多，请先处理现有请求。";
/// Too many follow-ups waiting behind the Agent's current turn.
pub const TOO_MANY_QUEUED_DELEGATIONS: &str =
    "排队等待这个 Agent 的消息太多，请等它处理完再 @ 它。";
/// Only the Agent's owner answers for it.
pub const DELEGATION_OWNER_DECIDES: &str = "只有该 Agent 的所有者可以批准跨用户委派。";
/// A delegation that is not there.
pub const DELEGATION_NOT_FOUND: &str = "委派记录不存在。";
/// A delegation that was already answered.
pub const DELEGATION_ALREADY_DECIDED: &str = "该委派已经处理。";
/// An admin's invitation credential has not arrived from the owner yet.
pub const INVITE_CREDENTIAL_OWNER_OFFLINE: &str =
    "管理员邀请凭证尚未同步：群主不在线，请稍后重试。";
/// The owner was asked and did not have it.
pub const INVITE_CREDENTIAL_RETRY: &str = "管理员邀请凭证尚未同步：请稍后重试。";
/// `readFile`: the path is not a file.
pub const FILE_IS_NOT_A_FILE: &str = "Online-group attachment is not a file.";
/// `readFile`: over six megabytes.
pub const FILE_EXCEEDS_LIMIT: &str = "Online-group file exceeds 6MB.";

/// The group an invitation was answered with is not the one it was for. The
/// record this instance already has is left alone.
pub const INVITED_GROUP_MISMATCH: &str = "对方返回的群和邀请不一致，已拒绝。";
/// Too much is waiting in the inbox from one sender, or from everybody.
pub const RATE_LIMITED: &str = "请求过于频繁，请稍后再试。";
/// `sync`: every other member was asked and none answered. The id of the
/// group and, for each of them, why, follow.
pub const SYNC_FAILED_A: &str = "同步在线群组失败（";
/// Between the group id and the reasons.
pub const SYNC_FAILED_B: &str = "）：";
/// Between one member's reason and the next's.
pub const SYNC_FAILED_SEP: &str = "；";
/// A sync was answered, but not with the group that was asked for.
pub const SYNC_NOT_THE_GROUP: &str = "对方没有返回这个群组的快照。";
/// Nothing can be sent without saying which instance it is for.
pub const NO_PEER_ID: &str = "没有要连接的实例身份，已拒绝发送。";

/// What another instance is told when this instance failed on its own side.
/// The reason goes to the log, never over the network.
pub const PEER_INTERNAL: &str = "内部错误。";

/// What the channel says of a request whose certificate proved nothing, and
/// what is said here again should one reach this crate all the same.
pub const PEER_UNVERIFIED: &str = "需要有效的实例证书。";

/// Said when nothing can be sent because there is no channel to send over.
/// The wording is the channel's own for a channel that is not open.
pub const CHANNEL_NOT_STARTED: &str = "加密通道尚未启动。";

/// Said of discovery when there is no channel to ask how it is doing.
pub const HARNESS_UNAVAILABLE: &str = "Rust harness 不可用。";

/// A record that cannot be saved, as the store put it.
pub const INVALID_GROUP_RECORD: &str = "Invalid online group record.";
/// The same, for an inbox entry.
pub const INVALID_INBOX_ITEM: &str = "Invalid online group inbox item.";

/// The catalog of what the window does with a change: these actions make it
/// read its lists again, where the others only make it read the open chat.
/// Mirrors `ONLINE_GROUP_CATALOG_ACTIONS` in the renderer, so that a change
/// merged with others (see `service::changes`) keeps the effect it had.
pub const CATALOG_ACTIONS: [&str; 22] = [
    "identity",
    "group-created",
    "group-updated",
    "group-joined",
    "group-left",
    "group-deleted",
    "invitation-received",
    "join-request-received",
    "join-request-decided",
    "member-added",
    "member-updated",
    "member-removed",
    "delegation-created",
    "delegation-received",
    "delegation-decided",
    "delegation-queued",
    "delegation-running",
    "delegation-completed",
    "delegation-failed",
    "group-synced",
    "mentioned",
    "mention-seen",
];

/// The two actions after which a group is no longer this instance's to run
/// anything for. Never merged away behind another action.
pub const GROUP_GONE_ACTIONS: [&str; 2] = ["group-deleted", "group-left"];

/// What another instance is told. Each is the whole `{ error }` of a refusal.
pub mod to_peer {
    /// A payload that is not an object.
    pub const INVITATION_PAYLOAD: &str = "Invalid invitation payload.";
    /// An invitation without what is needed to answer it.
    pub const INVITATION_INCOMPLETE: &str = "Invitation is missing group or inviter information.";
    /// The inviter named in an invitation is not who sent it.
    pub const INVITATION_SENDER_MISMATCH: &str =
        "Invitation sender identity does not match the requesting peer.";
    /// A payload that is not an object.
    pub const JOIN_REQUEST_PAYLOAD: &str = "Invalid join request payload.";
    /// Whoever the request says asked is not who sent it.
    pub const JOIN_REQUEST_SENDER_MISMATCH: &str =
        "Join request sender identity does not match the requesting peer.";
    /// The group lets nobody in who was not invited.
    pub const JOIN_BY_INVITATION_ONLY: &str = "该群组仅限邀请加入。";
    /// A payload that is not an object.
    pub const JOIN_RESPONSE_PAYLOAD: &str = "Invalid join response payload.";
    /// Not an owner or admin.
    pub const JOIN_REQUEST_DECIDER_ONLY: &str = "只有群主或管理员可以处理入群申请。";
    /// A payload that is not an object.
    pub const ACCEPT_INVITE_PAYLOAD: &str = "Invalid accept-invite payload.";
    /// The invitation credential does not match.
    pub const INVITE_TOKEN_INVALID: &str = "邀请码无效。";
    /// The instance signing itself in did not say which it is.
    pub const PEER_ID_MISSING: &str = "Missing peer id.";
    /// The instance named is not the one that sent the request.
    pub const ACCEPT_INVITE_PEER_MISMATCH: &str =
        "Accepting peer identity does not match the requesting peer.";
    /// Not an owner or admin.
    pub const SETTINGS_DECIDER_ONLY: &str = "只有群主或管理员可以修改群聊内容。";
    /// A payload that is not an object.
    pub const SETTINGS_PAYLOAD: &str = "Invalid group settings payload.";
    /// Not an owner or admin.
    pub const INVITE_TOKEN_ADMINS_ONLY: &str = "只有群主或管理员可以发出邀请。";
    /// An admin's copy of the group has not been given the credential yet.
    pub const INVITE_TOKEN_NOT_SYNCED: &str = "群主尚未同步邀请凭证。";
    /// A payload without a message in it.
    pub const MESSAGE_PAYLOAD: &str = "Invalid online-group message payload.";
    /// The message names another group.
    pub const MESSAGE_WRONG_GROUP: &str = "Message does not match this group.";
    /// Whoever the message says sent it is not who sent it.
    pub const MESSAGE_SENDER_MISMATCH: &str =
        "Message sender identity does not match the requesting peer.";
    /// Whoever sent it is not in the group.
    pub const MESSAGE_SENDER_NOT_MEMBER: &str = "Message sender is not a group member.";
    /// A message longer than a group keeps, refused rather than cut.
    pub const MESSAGE_TOO_LONG: &str = "Message exceeds the LAN message length limit.";
    /// An id longer than a record keeps one.
    pub const MESSAGE_ID_TOO_LONG: &str = "Message id is too long.";
    /// The owner has taken the asking instance out of the group. Answered
    /// where a copy was asked for, with a status of its own, so that it is
    /// told apart from a group that is gone and from one the token is not
    /// for.
    pub const REMOVED_FROM_GROUP: &str = "你已被移出这个群组。";
    /// More files listed with one message than go, refused rather than cut.
    pub const TOO_MANY_ATTACHMENTS: &str = "Too many attachments in one message.";
    /// As many tasks wait for an answer as a group keeps, so one more is
    /// not taken.
    pub const TOO_MANY_PENDING_DELEGATIONS: &str =
        "Too many delegations are waiting for an answer.";
    /// An Agent message from an instance that owns no such Agent here.
    pub const AGENT_MESSAGE_FOREIGN_AGENT: &str =
        "Agent messages must come from an Agent owned by the sending peer.";
    /// A file came with the message that the message does not list.
    pub const FILE_NOT_REFERENCED: &str = "Uploaded file is not referenced by the message.";
    /// One file is too large.
    pub const FILE_TOO_LARGE: &str = "Attachment exceeds the LAN file limit.";
    /// The files together are too much.
    pub const FILES_OVER_BUDGET: &str = "Message attachments exceed the LAN upload budget.";
    /// The start of "the file so-and-so failed its check"; the name follows.
    pub const FILE_INTEGRITY_A: &str = "Attachment ";
    /// The end of the same.
    pub const FILE_INTEGRITY_B: &str = " failed integrity verification.";
    /// A payload that is not an object.
    pub const MEMBER_PAYLOAD: &str = "Invalid member payload.";
    /// Whoever sent it is not in the group.
    pub const MEMBER_SENDER_NOT_MEMBER: &str =
        "Only existing group members can update their roster entry.";
    /// A person's row is theirs alone to change, after they were let in.
    pub const MEMBER_OWN_ROW_ONLY: &str = "Members can only update their own roster entry.";
    /// A person gets in by being let in, not by announcing a row.
    pub const MEMBER_JOIN_BY_INVITATION: &str =
        "Human membership can only change through the invitation flow.";
    /// Neither a person nor an Agent.
    pub const MEMBER_KIND_INVALID: &str = "Invalid member kind.";
    /// The request does not say which row to take out.
    pub const MEMBER_ID_MISSING: &str = "Missing member id.";
    /// The owner's row stays.
    pub const OWNER_NOT_REMOVABLE: &str = "The group owner cannot be removed remotely.";
    /// An Agent is taken out by its owner, or by the owner of the group.
    pub const MEMBER_REMOVAL_NOT_ALLOWED: &str = "Members can only remove their own group agents.";
    /// Only the owner dissolves the group, and has to say so as itself.
    pub const DELETE_OWNER_ONLY: &str = "Only the group owner can delete this online group.";
    /// A payload that is not a delegation for this group.
    pub const DELEGATION_PAYLOAD: &str = "Invalid delegation payload.";
    /// Whoever the delegation says sent it is not who sent it.
    pub const DELEGATION_SENDER_MISMATCH: &str =
        "Delegation sender identity does not match the requesting peer.";
    /// Whoever sent it is not in the group.
    pub const DELEGATION_SENDER_NOT_MEMBER: &str = "Delegation sender is not a group member.";
    /// The Agent a delegation says it comes from is not the sender's.
    pub const DELEGATION_SOURCE_FOREIGN: &str =
        "Delegation source Agent does not belong to the sending peer.";
    /// The task is for a row that is not an Agent of the group.
    pub const DELEGATION_TARGET_NOT_AGENT: &str = "Delegation target is not a group agent.";
    /// A payload without a delegation and whoever decided.
    pub const DELEGATION_DECISION_PAYLOAD: &str = "Invalid delegation decision payload.";
    /// Whoever the decision says made it is not who sent it.
    pub const DELEGATION_DECISION_MISMATCH: &str =
        "Delegation decision identity does not match the requesting peer.";
    /// No such delegation.
    pub const DELEGATION_NOT_FOUND: &str = "Delegation not found.";
    /// Not the Agent's owner.
    pub const DELEGATION_OWNER_ONLY: &str = "Only the agent owner can decide this delegation.";
    /// No such file in the group.
    pub const ATTACHMENT_NOT_FOUND: &str = "Attachment not found.";
    /// This instance never cached the file.
    pub const ATTACHMENT_NOT_CACHED: &str = "Attachment is not cached on this peer.";
    /// A message lists an attachment id the group already has, with another
    /// file behind it.
    pub const ATTACHMENT_ID_REUSED: &str =
        "An attachment of this message uses an id another message already has for a different file.";
    /// The group does not exist here.
    pub const GROUP_NOT_FOUND: &str = "在线群组不存在。";
    /// The group's access token does not match.
    pub const ACCESS_TOKEN_INVALID: &str = "在线群组访问令牌无效。";

    /// The status that goes with a refusal, read off its words as the
    /// TypeScript router read them. `429` is new, for the inbox limit.
    pub fn status_for_error(message: &str) -> u16 {
        if message == super::RATE_LIMITED {
            return 429;
        }
        if message.contains("令牌") || message.contains("token") {
            return 403;
        }
        if message.contains("不存在")
            || message.contains("not found")
            || message.contains("Not found")
        {
            return 404;
        }
        400
    }

    /// Whether these are words this crate answers another instance with on
    /// purpose.
    ///
    /// A refusal that is not one of these is something going wrong on this
    /// side, a file that would not write above all. Its words stay in the log
    /// and the other instance is told only that this one failed.
    ///
    /// Among them are the four ways the channel has of refusing an address:
    /// they are sent back as they are when one arrives that cannot be reached
    /// (see `service::transport::check_address`).
    pub fn is_refusal(message: &str) -> bool {
        use worldbase_lan::channel::api;
        const SHARED_WITH_THE_HOST: [&str; 4] = [
            super::GROUP_NAME_REQUIRED,
            super::OWNER_SETS_ADMINS,
            super::MEMBER_NOT_IN_GROUP,
            super::GROUP_FULL,
        ];
        if message == super::RATE_LIMITED
            || message == api::INVALID_ADDRESS
            || message == api::PLAINTEXT_ADDRESS
            || message == api::LINK_LOCAL_ADDRESS
            || message == api::NOT_PRIVATE_ADDRESS
            || SHARED_WITH_THE_HOST.contains(&message)
            || (message.starts_with(FILE_INTEGRITY_A) && message.ends_with(FILE_INTEGRITY_B))
        {
            return true;
        }
        matches!(
            message,
            INVITATION_PAYLOAD
                | INVITATION_INCOMPLETE
                | INVITATION_SENDER_MISMATCH
                | JOIN_REQUEST_PAYLOAD
                | JOIN_REQUEST_SENDER_MISMATCH
                | JOIN_BY_INVITATION_ONLY
                | JOIN_RESPONSE_PAYLOAD
                | JOIN_REQUEST_DECIDER_ONLY
                | ACCEPT_INVITE_PAYLOAD
                | INVITE_TOKEN_INVALID
                | PEER_ID_MISSING
                | ACCEPT_INVITE_PEER_MISMATCH
                | SETTINGS_DECIDER_ONLY
                | SETTINGS_PAYLOAD
                | INVITE_TOKEN_ADMINS_ONLY
                | INVITE_TOKEN_NOT_SYNCED
                | MESSAGE_PAYLOAD
                | MESSAGE_WRONG_GROUP
                | MESSAGE_SENDER_MISMATCH
                | MESSAGE_SENDER_NOT_MEMBER
                | MESSAGE_TOO_LONG
                | MESSAGE_ID_TOO_LONG
                | TOO_MANY_ATTACHMENTS
                | TOO_MANY_PENDING_DELEGATIONS
                | AGENT_MESSAGE_FOREIGN_AGENT
                | FILE_NOT_REFERENCED
                | FILE_TOO_LARGE
                | FILES_OVER_BUDGET
                | MEMBER_PAYLOAD
                | MEMBER_SENDER_NOT_MEMBER
                | MEMBER_OWN_ROW_ONLY
                | MEMBER_JOIN_BY_INVITATION
                | MEMBER_KIND_INVALID
                | MEMBER_ID_MISSING
                | OWNER_NOT_REMOVABLE
                | MEMBER_REMOVAL_NOT_ALLOWED
                | DELETE_OWNER_ONLY
                | DELEGATION_PAYLOAD
                | DELEGATION_SENDER_MISMATCH
                | DELEGATION_SENDER_NOT_MEMBER
                | DELEGATION_SOURCE_FOREIGN
                | DELEGATION_TARGET_NOT_AGENT
                | DELEGATION_DECISION_PAYLOAD
                | DELEGATION_DECISION_MISMATCH
                | DELEGATION_NOT_FOUND
                | DELEGATION_OWNER_ONLY
                | ATTACHMENT_NOT_FOUND
                | ATTACHMENT_NOT_CACHED
                | ATTACHMENT_ID_REUSED
                | GROUP_NOT_FOUND
                | ACCESS_TOKEN_INVALID
        )
    }
}
