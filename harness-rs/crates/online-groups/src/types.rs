//! The records this crate keeps on disk and hands to the window, field for
//! field as the TypeScript implementation had them.
//!
//! A field that has no value is left out of the file rather than written as
//! `null`, which is what `JSON.stringify` did with `undefined`. The fields of
//! each record are declared, and so written to a file, in the order the
//! TypeScript store wrote them, and the test at the foot of this file holds
//! them to it: a file reads the same whichever version wrote it, and set
//! beside the other version's shows only what changed. (The state given to
//! the window is assembled as JSON, so its fields are in the order the JSON
//! library keeps, not in this one.) Reading back is not done with serde but
//! by [`crate::normalize`], which is as forgiving as the `normalize*`
//! functions were.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

macro_rules! string_enum {
    (
        $(#[$doc:meta])*
        $name:ident {
            $( $(#[$variant_doc:meta])* $variant:ident = $text:literal ),* $(,)?
        }
    ) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name {
            $( $(#[$variant_doc])* $variant, )*
        }

        // Written by hand, off `as_str`, so that the word on disk is written
        // down once.
        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }

        impl $name {
            /// The name the record carries on disk.
            pub const fn as_str(self) -> &'static str {
                match self {
                    $( Self::$variant => $text, )*
                }
            }

            /// The value that goes by `text`, or `None` for any other.
            pub fn parse(text: &str) -> Option<Self> {
                match text {
                    $( $text => Some(Self::$variant), )*
                    _ => None,
                }
            }
        }
    };
}

string_enum! {
    /// What a member may do in a group. Every member holds a copy of the
    /// whole roster, so a row's role travels with it.
    AccessRole {
        /// Started the group, and the only one who can dissolve it or appoint
        /// admins.
        Owner = "owner",
        /// Lets people in and edits what the group says of itself.
        Admin = "admin",
        /// An ordinary member.
        Member = "member",
        /// Kept for groups saved with it: read only.
        Observer = "observer",
    }
}

string_enum! {
    /// How a new person gets in. `open` and `approval` groups are listed in
    /// discovery with a join button; `invite-only` groups only grow by
    /// invitation.
    JoinPolicy {
        /// Asking is joining.
        Open = "open",
        /// The owner or an admin has to say yes.
        Approval = "approval",
        /// Only by invitation.
        InviteOnly = "invite-only",
    }
}

string_enum! {
    /// Whether a roster row is a person's instance or an Agent on one.
    MemberKind {
        /// A person, one row per instance.
        Human = "human",
        /// An Agent its owner put into the group.
        Agent = "agent",
    }
}

string_enum! {
    /// Where a group Agent runs. Absent means a built-in WorldBase Agent.
    AgentRuntime {
        /// A command-line platform on its owner's machine.
        LocalCli = "local-cli",
    }
}

string_enum! {
    /// Who said a message.
    MessageKind {
        /// A person.
        Human = "human",
        /// An Agent.
        Agent = "agent",
        /// The group itself.
        System = "system",
    }
}

string_enum! {
    /// Where a delegated task stands. One that crosses between owners waits
    /// for the Agent's owner before anything runs.
    DelegationStatus {
        /// Waiting for the Agent's owner.
        PendingOwnerApproval = "pending_owner_approval",
        /// Said yes to; about to run.
        Approved = "approved",
        /// Said yes to while the Agent was still answering something else.
        Queued = "queued",
        /// The Agent is working on it.
        Running = "running",
        /// Done, with a reply.
        Completed = "completed",
        /// Could not run, or ran and did not answer.
        Failed = "failed",
        /// The owner said no.
        Rejected = "rejected",
    }
}

string_enum! {
    /// What an inbox entry is about.
    InboxType {
        /// An invitation to join.
        Invitation = "invitation",
        /// A request to be let in.
        JoinRequest = "join-request",
    }
}

string_enum! {
    /// Which way an inbox entry went.
    InboxDirection {
        /// Somebody sent it to this person.
        Incoming = "incoming",
        /// This person sent it.
        Outgoing = "outgoing",
    }
}

string_enum! {
    /// Where an invitation or request stands.
    InboxStatus {
        /// Waiting for an answer.
        Pending = "pending",
        /// An invitation that was taken up.
        Accepted = "accepted",
        /// An invitation that was turned down.
        Declined = "declined",
        /// A request that was said yes to.
        Approved = "approved",
        /// A request that was said no to.
        Rejected = "rejected",
        /// A request whose answer did not arrive.
        Failed = "failed",
    }
}

string_enum! {
    /// The picture behind an identity card.
    Background {
        /// Green and violet.
        Aurora = "aurora",
        /// Blue.
        Ocean = "ocean",
        /// Orange.
        Sunset = "sunset",
        /// Dark green.
        Forest = "forest",
        /// Grey.
        Graphite = "graphite",
        /// Pink.
        Rose = "rose",
    }
}

impl Background {
    /// What a card gets when it names none, or one that is not known.
    pub const DEFAULT: Self = Self::Aurora;
}

/// Longest role description a group keeps for an Agent.
pub const AGENT_DESCRIPTION_MAX: usize = 500;
/// Longest name the owner of an Agent gives it in a group, which is what the
/// others @-name it by. As long as any other name a roster row keeps.
pub const AGENT_NAME_MAX: usize = 80;
/// At most this many people one message is taken to name.
pub const MENTION_MAX: usize = 64;
/// Messages a group keeps; the oldest go first.
pub const MAX_MESSAGES_PER_GROUP: usize = 2000;
/// One attachment at most this large.
pub const MAX_FILE_BYTES: usize = 6 * 1024 * 1024;
/// All attachments of one message at most this large together.
pub const MAX_TOTAL_UPLOAD_BYTES: usize = 7 * 1024 * 1024;
/// Longest message.
pub const MAX_MESSAGE_CHARS: usize = 20_000;
/// Attachments one message may carry.
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 5;
/// Longest name of a file a message lists, and the longest word for what kind
/// of file it says it is. Both are shown and neither is looked up: a name of
/// two hundred is past any file name a person gives, and a kind is two short
/// words and a slash.
pub const ATTACHMENT_NAME_MAX: usize = 200;
pub const ATTACHMENT_MIME_MAX: usize = 160;
/// Longest digest of a file a message keeps. A SHA-256 in hex is sixty-four
/// characters; a longer one is kept as written, because a file is held to its
/// digest only where the message gives one that matches what arrives.
pub const ATTACHMENT_DIGEST_MAX: usize = 128;
/// Longest address kept on a roster row or an inbox entry. An address is a
/// scheme, a host and a port, under a hundred characters even with a full
/// IPv6 address in it; anything past that is no address that can be reached.
pub const BASE_URL_MAX: usize = 500;
/// Longest time kept on a record, as text. The form written here is
/// twenty-four characters; a time written in words with a zone named in full
/// is under eighty.
pub const TIMESTAMP_MAX: usize = 80;
/// Longest id kept on a record: of a message, a delegation, a file a message
/// lists, or an instance or an Agent a record names. A row of the roster is
/// the longest made here, its instance and its Agent joined, and is under
/// this; a UUID on its own is thirty-six characters. So this only bounds what
/// another instance makes up.
pub const RECORD_ID_MAX: usize = 220;
/// Longest credential kept of a group: the one members are let in with, and
/// the one invitations are signed with. Those made here are sixty-four and
/// forty-eight hex characters; longer is not one of this group's.
pub const TOKEN_MAX: usize = 200;
/// Public groups listed in a profile, at most.
pub const MAX_PUBLIC_SUMMARIES: usize = 30;
/// Instances named as able to answer one request to join, at most. The owner
/// of a group and its admins are few; anything past this is not a roster.
pub const MAX_ANSWERABLE_BY: usize = 64;
/// Longest safety code kept of anything: a peer's announcement, or what came
/// in with an invitation or a request. A code as the channel counts it is
/// fourteen characters, so this only bounds what a peer makes up.
pub const SAFETY_CODE_MAX: usize = 32;

/// Tags an identity carries, at most.
pub const MAX_TAGS: usize = 6;
/// Rows of the roster a group keeps, at most.
///
/// A group on one network is a handful of people and the Agents they bring,
/// and every row is read each time somebody is @-named and written each time
/// anything in the group changes. 512 is far past any group that works, and it
/// bounds what a copy can make this instance hold and write down. Past it the
/// rows that come last in a record are left out, the owner's own row never.
/// A group that has this many rows takes no more: what is added on this
/// instance is refused rather than quietly left out (see `Shared::persist`).
pub const MAX_MEMBERS_PER_GROUP: usize = 512;
/// How many people the owner remembers having taken out of one group.
///
/// The record is not a history but a note that outlives the row: it says who
/// the owner took out, so that a member left behind is told when it next
/// reads the group, and whoever was taken out is told when it reads. A group
/// that reaches 512 rows fits a quarter of them here, far more than the times
/// anybody asks in practice; the oldest are dropped first, so a person taken
/// out long ago and never heard from again is the first to be forgotten.
pub const MAX_REMOVED_MEMBERS: usize = 128;
/// Delegations waiting for an owner's answer in one group, at most.
pub const MAX_PENDING_DELEGATIONS: usize = 25;
/// At most this many follow-ups may wait behind one Agent's current turn.
pub const MAX_QUEUED_DELEGATIONS: usize = 25;
/// Longest task handed to an Agent by a delegation.
pub const DELEGATION_TASK_MAX: usize = 5000;
/// Longest context sent along with a delegation.
pub const DELEGATION_CONTEXT_MAX: usize = 4000;
/// Longest result kept of a delegation.
pub const DELEGATION_RESULT_MAX: usize = 20_000;
/// Longest reason kept for a delegation that failed.
pub const DELEGATION_ERROR_MAX: usize = 4000;
/// How long after one delegation a message counts as asking for the same
/// thing again.
pub const MENTION_DEDUP_WINDOW_MS: i64 = 120_000;
/// How far ahead of this machine's clock another instance's may run before a
/// time it put on something is kept as this moment instead of as it came.
///
/// Machines on one network keep time within seconds of each other, and one
/// that does not is usually a laptop just woken, out by a minute or two. Five
/// minutes lets those through. It also bounds what a time made up by the other
/// side can do: every time below is filled in by whoever sent it, and one
/// years ahead, kept as it came, went on counting as the newest change in the
/// group, so that no real change made after it was taken.
pub const CLOCK_SKEW_TOLERANCE_MS: i64 = 5 * 60_000;

/// How soon the groups are read again from their other members whenever
/// anything gives a reason to: something was written down here, a group could
/// not be read from anybody, the instance was away, or the window asked. The
/// wait after a reading that found nothing new grows from here; see
/// [`MAX_SYNC_INTERVAL`].
pub const DEFAULT_SYNC_INTERVAL: Duration = Duration::from_secs(20);
/// The longest the groups go between two readings. A push is the main road
/// and a reading only mends what a copy missed, so a reading that found
/// nothing new is followed by twice the wait: twenty seconds, forty, eighty,
/// and no further than two minutes. A copy that falls behind with nobody here
/// the wiser, because the push meant for this instance did not arrive, is
/// mended within whichever wait is current, two minutes at most.
pub const MAX_SYNC_INTERVAL: Duration = Duration::from_secs(120);
/// How much more wall time than was meant to may pass before the background
/// reads again and the instance is still taken to have been there all along.
/// Past it the wall clock moved on while the process did not run, asleep or
/// suspended, and it is taken to be just back: the wait is the shortest again
/// whatever the reading finds. Ten seconds is clear of a reading that starts
/// late on a busy machine and of the clock being corrected by a leap, and
/// small beside the shortest wait.
pub const WAKE_MARGIN: Duration = Duration::from_secs(10);
/// How long another instance has to answer, unless a call says otherwise.
pub const REMOTE_TIMEOUT_MS: u64 = 8_000;
/// How long the others are given to hear of someone being let in. It must not
/// hold up the approval: a sleeping peer would otherwise stall the handshake.
pub const ADMIT_ANNOUNCE_TIMEOUT_MS: u64 = 2_000;
/// How long a peer's list of public groups is good for before it is asked
/// for again.
pub const PEER_PROFILE_TTL: Duration = Duration::from_secs(8);
/// A list that could not be read is not tried again at the rate the list on
/// screen is refreshed.
pub const PEER_PROFILE_RETRY: Duration = Duration::from_secs(15);
/// How long a peer has to answer when asked for its public groups or the
/// invitation credential.
pub const SHORT_REMOTE_TIMEOUT_MS: u64 = 4_000;
/// How long a peer has to answer when asked for a snapshot of a group during
/// a sync.
pub const SNAPSHOT_TIMEOUT_MS: u64 = 3_500;

/// What this build can do, announced to the others. `worldbase.tls/v1` is
/// new: nothing is sent to an instance that does not have it.
pub const CAPABILITIES: [&str; 5] = [
    "worldbase.online-group/v1",
    "worldbase.file-transfer/v1",
    "worldbase.agent-delegation-consent/v1",
    "worldbase.join-approval/v2",
    "worldbase.tls/v1",
];

/// Default texts, kept together because they end up in files.
pub mod defaults {
    /// An identity with no name of its own.
    pub const DISPLAY_NAME: &str = "WorldBase";
    /// A group with no name.
    pub const GROUP_NAME: &str = "在线群组";
    /// What somebody is in a group when nothing else is said.
    pub const ROLE: &str = "成员";
    /// A group's picture when it was given none.
    pub const GROUP_ICON: &str = "🌐";
    /// An Agent's picture when it has none.
    pub const AGENT_ICON: &str = "🤖";
    /// A file that came with no name.
    pub const ATTACHMENT_NAME: &str = "attachment";
    /// What a file is taken to be when it does not say.
    pub const MIME_TYPE: &str = "application/octet-stream";
}

/// This instance as a person sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub instance_id: String,
    pub display_name: String,
    pub role: String,
    pub avatar: String,
    pub background: Background,
    pub tags: Vec<String>,
    pub discovery_enabled: bool,
    /// Whether the group this instance is in are offered to the others.
    pub advertise_groups: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// One row of a roster: a person's instance, or an Agent on one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    /// Made from the peer and the Agent id, never taken from what arrived.
    pub id: String,
    pub peer_id: String,
    pub peer_name: String,
    pub kind: MemberKind,
    pub role: String,
    pub avatar: String,
    pub background: Background,
    pub tags: Vec<String>,
    pub access_role: AccessRole,
    /// Where the instance last said it could be reached.
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_runtime: Option<AgentRuntime>,
    /// What the Agent is called in the group, and so what an `@` names it by:
    /// the name its owner gave it when putting it in, else the name it has on
    /// its owner's machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_icon: Option<String>,
    /// What the Agent is in this group: what its owner wrote when adding it,
    /// else what the Agent says of itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_description: Option<String>,
    /// When the owner last changed this person's role. Compared apart from
    /// `updated_at`, which people rewrite whenever they edit their card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_updated_at: Option<String>,
    pub joined_at: String,
    pub updated_at: String,
}

impl Member {
    /// The id of a person's row: their instance id and `human`.
    pub fn human_id(peer_id: &str) -> String {
        format!("{peer_id}:human")
    }

    /// The id of an Agent's row: its owner's instance id and its own id.
    pub fn agent_id_of(peer_id: &str, agent_id: &str) -> String {
        format!("{peer_id}:agent:{agent_id}")
    }
}

/// A file sent with a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    /// Lower-case hex SHA-256 of the file, checked on arrival.
    pub sha256: String,
    /// The instance that has the file: where others ask for it.
    pub source_peer_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageReceipt {
    pub peer_id: String,
    pub status: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub const REACTION_EMOJI: [&str; 8] = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "🔥"];

/// A peer owns its reaction register; inactive records prevent stale copies resurrecting it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageReaction {
    pub peer_id: String,
    pub emoji: String,
    pub active: bool,
    pub revision: u64,
}

/// One message of a group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<MessageReaction>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub receipts: Vec<MessageReceipt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    pub id: String,
    pub group_id: String,
    pub sender_peer_id: String,
    pub sender_name: String,
    pub sender_role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_background: Option<Background>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_tags: Option<Vec<String>>,
    pub kind: MessageKind,
    pub content: String,
    pub attachments: Vec<Attachment>,
    pub created_at: String,
    /// Set when an Agent said it while running a delegated task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    /// The people the text names, by peer id, as the sender read it against
    /// the roster. Whoever sends it is never among them; left out when it
    /// names nobody.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mention_peer_ids: Option<Vec<String>>,
}

/// A task handed to an Agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delegation {
    pub id: String,
    pub group_id: String,
    pub from_peer_id: String,
    pub from_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_agent_name: Option<String>,
    pub to_agent_member_id: String,
    pub to_agent_name: String,
    /// The instance whose word is needed when the Agent is somebody else's.
    pub to_owner_peer_id: String,
    pub task: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message_id: Option<String>,
    pub status: DelegationStatus,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A group as this instance keeps it, credentials included. The window never
/// sees the last two fields: [`GroupRecord::view`] is what it gets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupRecord {
    /// Server-authoritative group; LAN records omit this field.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hosted: bool,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub description: String,
    pub owner_peer_id: String,
    pub owner_name: String,
    /// This instance's own role; mirrors its row in `members`.
    pub access_role: AccessRole,
    pub join_policy: JoinPolicy,
    pub created_at: String,
    pub updated_at: String,
    /// Last owner or admin edit of name, picture, description or join policy.
    pub settings_updated_at: String,
    pub members: Vec<Member>,
    pub messages: Vec<Message>,
    pub delegations: Vec<Delegation>,
    /// Known to members only. What a member shows to be let in to a sync.
    pub access_token: String,
    /// Known to the owner and its admins. What an invitation is signed with.
    pub invite_token: String,
    /// The people the owner has taken out of this group, the most recent
    /// last. Kept by the owner's instance alone; another instance carries it
    /// as it comes in the owner's copy, which is how a member who was away
    /// when it happened learns of it at the next reading. Absent from the
    /// file while nobody has been taken out, so a group written before this
    /// existed is written back byte for byte.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_members: Vec<RemovedMember>,
}

/// A person the owner took out of a group, and when it happened.
///
/// The moment is the owner's, and it is compared with the moment a row
/// joined: a notice of a removal that came before the row this instance
/// holds joined is a notice about a membership that is over, not this one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedMember {
    pub instance_id: String,
    pub removed_at: String,
}

impl GroupRecord {
    /// The group without its credentials.
    pub fn view(&self) -> Value {
        let mut value = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Some(fields) = value.as_object_mut() {
            fields.remove("accessToken");
            fields.remove("inviteToken");
        }
        value
    }

    /// The first row of `peer_id`'s instance.
    pub fn member_of(&self, peer_id: &str) -> Option<&Member> {
        self.members.iter().find(|member| member.peer_id == peer_id)
    }

    /// This instance's own row, or whoever asks for one.
    pub fn human_of(&self, peer_id: &str) -> Option<&Member> {
        self.members
            .iter()
            .find(|member| member.kind == MemberKind::Human && member.peer_id == peer_id)
    }

    /// The row with that id.
    pub fn member_by_id(&self, member_id: &str) -> Option<&Member> {
        self.members.iter().find(|member| member.id == member_id)
    }

    /// When the owner took this instance out of the group, if it has, and has
    /// not been taken back in since.
    pub(crate) fn removal_of(&self, peer_id: &str) -> Option<&str> {
        self.removed_members
            .iter()
            .find(|entry| entry.instance_id == peer_id)
            .map(|entry| entry.removed_at.as_str())
    }

    /// Notes that the owner has just taken `peer_id` out of the group. One
    /// entry per instance, the latest: somebody taken out, let back in and
    /// taken out again is out from the latest moment.
    pub(crate) fn note_removal(&mut self, peer_id: &str, at: &str) {
        self.removed_members
            .retain(|entry| entry.instance_id != peer_id);
        self.removed_members.push(RemovedMember {
            instance_id: peer_id.to_string(),
            removed_at: at.to_string(),
        });
        self.keep_within_limits();
    }

    /// The delegation with that id, to change in place.
    pub fn delegation_mut(&mut self, delegation_id: &str) -> Option<&mut Delegation> {
        self.delegations
            .iter_mut()
            .find(|delegation| delegation.id == delegation_id)
    }

    /// The people in the group, in roster order.
    pub fn humans(&self) -> impl Iterator<Item = &Member> {
        self.members
            .iter()
            .filter(|member| member.kind == MemberKind::Human)
    }

    /// The row of the Agent a delegation says handed the task on, where that
    /// is an Agent of the asker's own. Nobody else's Agent is the asker's to
    /// hand a task on from.
    fn handing_on_agent(&self, delegation: &Delegation) -> Option<&Member> {
        let agent_id = delegation.from_agent_id.as_deref()?;
        self.members.iter().find(|member| {
            member.kind == MemberKind::Agent
                && member.peer_id == delegation.from_peer_id
                && member.agent_id.as_deref() == Some(agent_id)
        })
    }

    /// The row of the Agent a delegation is for, where that is a row of this
    /// roster and its owner is the one the delegation names.
    fn agent_asked(&self, delegation: &Delegation) -> Option<&Member> {
        self.member_by_id(&delegation.to_agent_member_id)
            .filter(|member| {
                member.kind == MemberKind::Agent && member.peer_id == delegation.to_owner_peer_id
            })
    }

    /// What an Agent's row calls it: its own name, and where it has none, its
    /// role, as the one who asked saw it.
    fn called(agent: &Member) -> String {
        agent
            .agent_name
            .as_deref()
            .filter(|name| !name.is_empty())
            .unwrap_or(&agent.role)
            .to_string()
    }

    /// Whether the roster held here can vouch for a delegation that came from
    /// elsewhere, as a push of one is checked: the asker is a person in it, the
    /// Agent said to have handed the task on, if any, is the asker's own, and
    /// the Agent it is for is a row here whose owner is the one named. Until
    /// the roster can, a task is not taken from a copy: the Agent's owner it
    /// names would be taken from the copy too.
    pub(crate) fn vouches_for(&self, delegation: &Delegation) -> bool {
        self.human_of(&delegation.from_peer_id).is_some()
            && (delegation.from_agent_id.is_none() || self.handing_on_agent(delegation).is_some())
            && self.agent_asked(delegation).is_some()
    }

    /// Says of a delegation what the roster held here says of who asked, of
    /// the Agent that handed the task on and of the Agent it is for. The names
    /// that come with a delegation are not used: whoever sends one may write
    /// any name on it, the owner's included, and the card would have the owner
    /// asking. A name the roster here has no row for is left as it came.
    pub(crate) fn name_delegation_from_the_roster(&self, delegation: &mut Delegation) {
        if let Some(asker) = self.human_of(&delegation.from_peer_id) {
            if !asker.peer_name.is_empty() {
                delegation.from_name = asker.peer_name.clone();
            }
        }
        if let Some(agent) = self.handing_on_agent(delegation) {
            delegation.from_agent_name = Some(Self::called(agent));
        }
        if let Some(target) = self.agent_asked(delegation) {
            delegation.to_agent_name = Self::called(target);
        }
    }

    /// The delegations of a record handed over whole, as this instance keeps
    /// ones new to it: named by the record's own roster, and with their times
    /// as this machine's clock has them ([`delegation_at_its_time`]).
    pub(crate) fn take_delegations_whole(&mut self) {
        let held = std::mem::take(&mut self.delegations);
        self.delegations = held
            .into_iter()
            .map(|delegation| {
                let mut taken = delegation_at_its_time(&delegation);
                self.name_delegation_from_the_roster(&mut taken);
                taken
            })
            .collect();
    }

    /// Brings the group within the limits every copy of it is kept within:
    /// the newest so many messages, so many rows, so many delegations waiting
    /// for an answer. What is over is left out whole, never cut into, and the
    /// rest stays in the order listed, so that a record read again comes out
    /// the same.
    ///
    /// Called as a record is read, wherever it comes from, and once more as
    /// copies are merged (`service::sync::merge_copy`).
    pub(crate) fn keep_within_limits(&mut self) {
        self.messages = keep_the_newest(std::mem::take(&mut self.messages), MAX_MESSAGES_PER_GROUP);
        // The oldest notes go first: a person taken out long ago and never
        // heard from again is the first that can be forgotten.
        let excess = self
            .removed_members
            .len()
            .saturating_sub(MAX_REMOVED_MEMBERS);
        self.removed_members.drain(..excess);
        self.members = keep_rows(
            std::mem::take(&mut self.members),
            MAX_MEMBERS_PER_GROUP,
            &self.owner_peer_id,
        );
        self.delegations = keep_waiting(
            std::mem::take(&mut self.delegations),
            MAX_PENDING_DELEGATIONS,
        );
    }
}

/// The newest `limit` of `messages`, in the order they were listed.
fn keep_the_newest(messages: Vec<Message>, limit: usize) -> Vec<Message> {
    let excess = messages.len().saturating_sub(limit);
    if excess == 0 {
        return messages;
    }
    // Which places go: the `excess` oldest, wherever in the list they are.
    let mut places: Vec<usize> = (0..messages.len()).collect();
    places.sort_by(|&left, &right| said_first(&messages[left], &messages[right]));
    places.drain(..excess);
    places.sort_unstable();
    places
        .into_iter()
        .map(|place| messages[place].clone())
        .collect()
}

/// The first `limit` rows, in the order listed, and the owner's own row
/// whether or not it is among them: a group whose owner is left out of its
/// own roster has nobody left who can answer for it.
fn keep_rows(mut rows: Vec<Member>, limit: usize, owner_peer_id: &str) -> Vec<Member> {
    let is_owner = |row: &Member| row.kind == MemberKind::Human && row.peer_id == owner_peer_id;
    if rows.len() > limit && !rows[..limit].iter().any(is_owner) {
        if let Some(place) = rows[limit..].iter().position(is_owner) {
            rows.swap(limit - 1, limit + place);
        }
    }
    rows.truncate(limit);
    rows
}

/// Every delegation but those waiting for an answer past the first `limit`.
/// The ones that have waited longest are the ones kept, as one more sent
/// after them is refused (`Shared::incoming_delegation`).
fn keep_waiting(mut delegations: Vec<Delegation>, limit: usize) -> Vec<Delegation> {
    let mut waiting = 0usize;
    delegations.retain(|delegation| {
        if delegation.status != DelegationStatus::PendingOwnerApproval {
            return true;
        }
        waiting += 1;
        waiting <= limit
    });
    delegations
}

/// What a group looks like from outside: what a profile offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub member_count: u32,
    pub owner_name: String,
    pub join_policy: JoinPolicy,
}

/// One entry of the inbox: an invitation or a join request, either way round.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: String,
    #[serde(rename = "type")]
    pub r#type: InboxType,
    pub direction: InboxDirection,
    pub group_id: String,
    pub group_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_icon: Option<String>,
    pub group_description: String,
    pub from_peer_id: String,
    pub from_name: String,
    pub from_role: String,
    pub from_avatar: String,
    pub from_background: Background,
    pub from_tags: Vec<String>,
    /// An invitation or a request another instance sent: the safety code of
    /// the sender's certificate as it was when the entry arrived. It is
    /// written once, with the entry, and never after: whoever looks at it
    /// later sees whose it was when it came, not whoever the instance has
    /// become since. Absent on anything this instance sent, on entries saved
    /// before the field existed, and wherever the sender gave no code.
    ///
    /// On a request that a member passed on it is the requester's own code,
    /// as that member relayed it and not as this instance saw it: the
    /// certificate the request came in on was the member's. [`Self::forwarded_by`]
    /// is what tells the two apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_safety_code: Option<String>,
    /// A request to join that a member of the group passed on to this
    /// instance, rather than it coming straight from whoever asked: that
    /// member, by instance id, as the certificate on the request named it.
    /// The safety code on the entry is that member's word about the
    /// requester's, to be read as a relayed one. Absent on a request that came
    /// straight from the requester, on everything that is not an incoming
    /// request, and on entries saved before the field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_by: Option<String>,
    pub base_url: String,
    /// An outgoing join request: the instance it was sent to. Only that
    /// instance's answer settles it. Absent on requests saved before the field
    /// existed, and on everything that is not an outgoing join request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_peer_id: Option<String>,
    /// An outgoing join request: the instances whose answer settles it besides
    /// the one it was sent to, as that instance named them when it took the
    /// request: whoever holds the group's roster and can say yes to it. Empty
    /// and absent when it named none. Like `to_peer_id`, it is kept through
    /// every rewriting of the entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answerable_by: Option<Vec<String>>,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_token: Option<String>,
    /// An incoming join request: the requester joins the moment it is approved
    /// and needs no invitation to accept. Absent for requesters on older
    /// versions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_join: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub status: InboxStatus,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl InboxItem {
    /// Whether an answer from `peer_id` settles this entry, where it is a
    /// request this instance sent. Only the instance it was sent to counts,
    /// and, beside it, whichever instances that one named as able to answer
    /// for it when it took the request. One from before the instance it was
    /// sent to was written down is settled by nobody's answer.
    pub fn answered_by(&self, peer_id: &str) -> bool {
        self.to_peer_id.as_deref() == Some(peer_id)
            || self
                .answerable_by
                .as_deref()
                .is_some_and(|named| named.iter().any(|id| id == peer_id))
    }
}

/// The role this instance holds in a group: whatever its own row says.
pub(crate) fn self_access_role(group: &GroupRecord, self_peer_id: &str) -> AccessRole {
    if group.owner_peer_id == self_peer_id {
        return AccessRole::Owner;
    }
    match group.human_of(self_peer_id) {
        Some(row) if matches!(row.access_role, AccessRole::Admin | AccessRole::Observer) => {
            row.access_role
        }
        _ => AccessRole::Member,
    }
}

/// A person who can be @-named.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MentionableHuman {
    pub peer_id: String,
    pub peer_name: String,
}

impl MentionableHuman {
    /// The row of a person in a group.
    pub fn of(member: &Member) -> Self {
        Self {
            peer_id: member.peer_id.clone(),
            peer_name: member.peer_name.clone(),
        }
    }
}

/// Last write wins per row, with one exception. A person's role follows its
/// own timestamp: people rewrite their row whenever they edit their name or
/// avatar, and a copy written before they heard about a promotion must not
/// take the role back.
fn reconcile_member(current: Option<&Member>, next: &Member) -> Member {
    fn role_at(member: &Member) -> &str {
        member.role_updated_at.as_deref().unwrap_or("")
    }
    fn updated_at(member: &Member) -> &str {
        member.updated_at.as_str()
    }
    let both_human = |a: &Member| a.kind == MemberKind::Human;
    match current {
        None => next.clone(),
        Some(current) if updated_at(next) >= updated_at(current) => {
            if both_human(current) && both_human(next) && role_at(current) > role_at(next) {
                let mut merged = next.clone();
                merged.access_role = current.access_role;
                merged.role_updated_at = current.role_updated_at.clone();
                merged
            } else {
                next.clone()
            }
        }
        Some(current) => {
            if both_human(next) && both_human(current) && role_at(next) > role_at(current) {
                let mut merged = current.clone();
                merged.access_role = next.access_role;
                merged.role_updated_at = next.role_updated_at.clone();
                merged
            } else {
                current.clone()
            }
        }
    }
}

/// Merges a roster by row id, each arrival reconciled against what is there.
pub(crate) fn merge_members(existing: &[Member], incoming: &[Member]) -> Vec<Member> {
    let mut merged: Vec<Member> = existing.to_vec();
    let mut index = positions(&merged, |member| member.id.as_str());
    for member in incoming {
        match index.get(member.id.as_str()) {
            Some(&position) => {
                let next = reconcile_member(Some(&merged[position]), member);
                merged[position] = next;
            }
            None => {
                index.insert(member.id.clone(), merged.len());
                merged.push(member.clone());
            }
        }
    }
    merged
}

/// Where each row is, by what `key` says of it. Of rows that share a key the
/// first is the one found, as the first was the one changed before.
fn positions<T>(rows: &[T], key: impl Fn(&T) -> &str) -> std::collections::HashMap<String, usize> {
    let mut index = std::collections::HashMap::with_capacity(rows.len());
    for (position, row) in rows.iter().enumerate() {
        index.entry(key(row).to_string()).or_insert(position);
    }
    index
}

/// Merges messages by id: one that is already there is left alone. The result
/// is in the order said, and keeps only the newest [`MAX_MESSAGES_PER_GROUP`].
///
/// A message taken in gets the time on it as this machine keeps it
/// ([`crate::text::within_the_clock`]): every path by which a message arrives
/// from another instance comes through here, and the time is settled once, as
/// it is written. A message that was stamped years ahead used to stay the
/// newest in the group for as long as it was kept, so that once the group was
/// full every message said after it was the oldest, and the one dropped.
pub(crate) fn merge_reaction(
    reactions: &mut Vec<MessageReaction>,
    incoming: MessageReaction,
) -> bool {
    if let Some(current) = reactions
        .iter_mut()
        .find(|r| r.peer_id == incoming.peer_id && r.emoji == incoming.emoji)
    {
        if incoming.revision <= current.revision {
            return false;
        }
        *current = incoming;
    } else {
        if reactions.len() >= MAX_MEMBERS_PER_GROUP * REACTION_EMOJI.len() {
            return false;
        }
        reactions.push(incoming);
    }
    true
}

pub(crate) fn merge_messages(existing: &[Message], incoming: &[Message]) -> Vec<Message> {
    let mut merged: Vec<Message> = existing.to_vec();
    let mut known: std::collections::HashSet<String> =
        merged.iter().map(|message| message.id.clone()).collect();
    for message in incoming {
        if known.insert(message.id.clone()) {
            merged.push(taken_at_its_time(message));
        }
    }
    // A stable sort, as JavaScript's is, so messages that share a moment stay
    // in the order they arrived.
    merged.sort_by(|left, right| left.created_at.cmp(&right.created_at));
    let excess = merged.len().saturating_sub(MAX_MESSAGES_PER_GROUP);
    merged.drain(..excess);
    merged
}

/// A message as it is taken in from elsewhere, with the time on it as this
/// machine keeps it. Everything else about it is as it came.
pub(crate) fn taken_at_its_time(message: &Message) -> Message {
    let mut message = message.clone();
    message.created_at = crate::text::within_the_clock(&message.created_at);
    message
}

/// The order the timeline shows messages in, used to say which of two came
/// first: by the time on them, and then by their id, so that it is always the
/// same one however they were listed.
pub(crate) fn said_first(left: &Message, right: &Message) -> std::cmp::Ordering {
    left.created_at
        .cmp(&right.created_at)
        .then_with(|| left.id.cmp(&right.id))
}

/// The message an attachment id stands for, and the file as that message lists
/// it. A file is kept, asked for and handed out under its id alone, so among
/// the messages that list the id one has to say which file it is: the first
/// said, of those that list it.
pub(crate) fn attachment_owner<'a>(
    group: &'a GroupRecord,
    attachment_id: &str,
) -> Option<(&'a Message, &'a Attachment)> {
    group
        .messages
        .iter()
        .filter_map(|message| {
            message
                .attachments
                .iter()
                .find(|attachment| attachment.id == attachment_id)
                .map(|attachment| (message, attachment))
        })
        .min_by(|(left, _), (right, _)| said_first(left, right))
}

/// Whether two entries list one file. Only what is checked of a file is
/// compared: its size and its digest.
pub(crate) fn is_same_file(left: &Attachment, right: &Attachment) -> bool {
    left.sha256 == right.sha256 && left.size == right.size
}

/// Whether `data` is the file `attachment` lists: its size, and its digest
/// where it gives one. An entry kept with no digest cannot be held to one,
/// and is not refused for that: it reads as it always did.
pub(crate) fn is_the_file(attachment: &Attachment, data: &[u8]) -> bool {
    data.len() as u64 == attachment.size
        && (attachment.sha256.is_empty() || attachment.sha256 == crate::text::sha256_hex(data))
}

/// The messages of `incoming` that can be merged into `kept` without one
/// putting another file where a message already has one.
///
/// An attachment id belongs to the message that said it first: to one already
/// in `kept`, whatever the times on them, and failing that to the earliest of
/// those that come in. A file is cached, asked for and handed out under its id
/// alone, so a message that lists an id with another file behind it would have
/// that file read in place of the first one's, by everybody who reads it from
/// here on. Such a message is left out whole, and none of its files with it.
///
/// A message sent straight to this instance is refused instead, since there is
/// a sender to tell (`Shared::incoming_message`). This is for records nobody
/// is waiting on an answer for: a copy read from another member, and the whole
/// record handed over on being let in.
pub(crate) fn messages_without_reused_ids(kept: &[Message], incoming: &[Message]) -> Vec<Message> {
    // For each attachment id, the file it stands for.
    let mut files: std::collections::HashMap<&str, (&str, u64)> = std::collections::HashMap::new();
    let mut owners: Vec<&Message> = kept.iter().collect();
    owners.sort_by(|left, right| said_first(left, right));
    for message in owners {
        note_files(&mut files, message);
    }
    // One already here is left as it is, whoever lists what in its name.
    let here: std::collections::HashSet<&str> =
        kept.iter().map(|message| message.id.as_str()).collect();
    let mut order: Vec<&Message> = incoming.iter().collect();
    order.sort_by(|left, right| said_first(left, right));
    let mut taken = Vec::with_capacity(incoming.len());
    for message in order {
        if here.contains(message.id.as_str()) {
            continue;
        }
        let puts_another_file = message.attachments.iter().any(|attachment| {
            files
                .get(attachment.id.as_str())
                .is_some_and(|file| *file != (attachment.sha256.as_str(), attachment.size))
        });
        if puts_another_file {
            continue;
        }
        note_files(&mut files, message);
        taken.push(message.clone());
    }
    taken
}

/// Notes, for each attachment id a message lists, the file it stands for: the
/// first noted under an id, and nothing after it.
fn note_files<'a>(
    files: &mut std::collections::HashMap<&'a str, (&'a str, u64)>,
    message: &'a Message,
) {
    for attachment in &message.attachments {
        files
            .entry(attachment.id.as_str())
            .or_insert((attachment.sha256.as_str(), attachment.size));
    }
}

/// A delegation another instance put a time on, as this machine keeps one that
/// is new to it: a time that runs ahead of the clock is this moment, and so is
/// one that is no time at all. The times on a task decide little, but "2999"
/// on one kept it from being known as made a moment ago, and a card shows
/// them.
pub(crate) fn delegation_at_its_time(delegation: &Delegation) -> Delegation {
    let mut delegation = delegation.clone();
    delegation.created_at = crate::text::within_the_clock(&delegation.created_at);
    delegation.updated_at = crate::text::within_the_clock(&delegation.updated_at);
    delegation.decided_at = delegation
        .decided_at
        .as_deref()
        .map(crate::text::within_clock);
    delegation
}

/// Whether a delegation that stands in `from` may be told, by somebody else,
/// to stand in `to`. A task moves on in three steps, each the Agent's owner's
/// alone: say yes, run it, answer. News of a step may come late or be lost, so
/// the later steps are heard without the ones before them; what is over is
/// over, and a task said no to is not said yes to afterwards.
///
/// There is no taking a task back and no time at which one grows stale: the
/// one who asked can change nothing of it once it is made.
pub(crate) fn moves_on(from: DelegationStatus, to: DelegationStatus) -> bool {
    use DelegationStatus::*;
    matches!(
        (from, to),
        (
            PendingOwnerApproval,
            Approved | Rejected | Queued | Running | Completed | Failed
        ) | (Approved, Queued | Running | Completed | Failed)
            | (Queued, Running | Completed | Failed)
            | (Running, Completed | Failed)
    )
}

/// Merges by id. A delegation that is not here yet is taken as it comes. One
/// that is here keeps what it says of itself, whoever sends it again and
/// whatever it says: who asked, from which Agent, for which Agent, the task,
/// the context. What somebody is asked to say yes to is not changed under
/// them, and a copy of the group is held by whoever wrote into it. Only where
/// it stands moves on, and only as [`moves_on`] allows, the status taken with
/// its time as the clock has it, and its result and error. Times are not
/// compared: put on by whoever sent them, they never said which was true, and
/// one years ahead used to win every time.
pub(crate) fn merge_delegations(
    existing: &[Delegation],
    incoming: &[Delegation],
) -> Vec<Delegation> {
    let mut merged: Vec<Delegation> = existing.to_vec();
    let mut index = positions(&merged, |item| item.id.as_str());
    for item in incoming {
        match index.get(item.id.as_str()) {
            Some(&position) => {
                if moves_on(merged[position].status, item.status) {
                    let mut moved = merged[position].clone();
                    moved.status = item.status;
                    moved.updated_at = crate::text::within_the_clock(&item.updated_at);
                    moved.decided_at = item
                        .decided_at
                        .as_deref()
                        .map(crate::text::within_the_clock);
                    moved.result = item.result.clone();
                    moved.error = item.error.clone();
                    merged[position] = moved;
                }
            }
            None => {
                index.insert(item.id.clone(), merged.len());
                merged.push(item.clone());
            }
        }
    }
    merged
}

#[cfg(test)]
mod tests {
    use std::fmt;

    use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, Visitor};
    use serde_json::json;

    use super::*;

    /// A record read for the names of its fields alone, in the order they were
    /// written. The order is lost on the way into a `Value`, so it is taken
    /// from the text.
    struct FieldNames(Vec<String>);

    impl<'de> Visitor<'de> for FieldNames {
        type Value = Self;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a record")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut names = Vec::new();
            while let Some(name) = map.next_key::<String>()? {
                names.push(name);
                map.next_value::<IgnoredAny>()?;
            }
            Ok(Self(names))
        }
    }

    impl<'de> Deserialize<'de> for FieldNames {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            deserializer.deserialize_map(FieldNames(Vec::new()))
        }
    }

    /// That `record` is written with exactly these fields, in this order.
    fn written_fields(what: &str, record: &impl Serialize, expected: &[&str]) {
        let text = serde_json::to_string(record).expect("the record is written");
        let written = serde_json::from_str::<FieldNames>(&text).expect("the record is JSON");
        assert_eq!(written.0, expected, "{what}");
    }

    #[test]
    fn records_are_written_with_their_fields_where_the_typescript_store_wrote_them() {
        let at = "2026-01-02T03:04:05.000Z";
        let url = "https://192.168.50.1:19529";

        let identity = Identity::normalize(Some(&json!({
            "instanceId": "worldbase-ada",
            "displayName": "Ada",
            "role": "研究",
            "avatar": "a",
            "background": "aurora",
            "tags": ["x"],
            "discoveryEnabled": true,
            "advertiseGroups": true,
            "createdAt": at,
            "updatedAt": at
        })));
        written_fields(
            "the identity",
            &identity,
            &[
                "instanceId",
                "displayName",
                "role",
                "avatar",
                "background",
                "tags",
                "discoveryEnabled",
                "advertiseGroups",
                "createdAt",
                "updatedAt",
            ],
        );

        // An Agent's row says everything an Agent's row can, and nothing of
        // what only a person's row carries.
        let agent = Member::normalize(&json!({
            "id": "claimed-by-whoever-sent-it",
            "peerId": "worldbase-ada",
            "peerName": "Ada",
            "kind": "agent",
            "role": "研究",
            "avatar": "c",
            "background": "aurora",
            "tags": ["x"],
            "accessRole": "admin",
            "baseUrl": url,
            "agentId": "clara",
            "agentRuntime": "local-cli",
            "agentName": "Clara",
            "agentIcon": "c",
            "agentDescription": "Reads",
            "roleUpdatedAt": at,
            "joinedAt": at,
            "updatedAt": at
        }))
        .expect("the Agent's row reads");
        written_fields(
            "an Agent's row",
            &agent,
            &[
                "id",
                "peerId",
                "peerName",
                "kind",
                "role",
                "avatar",
                "background",
                "tags",
                "accessRole",
                "baseUrl",
                "agentId",
                "agentRuntime",
                "agentName",
                "agentIcon",
                "agentDescription",
                "joinedAt",
                "updatedAt",
            ],
        );
        let person = Member::normalize(&json!({
            "peerId": "worldbase-bo",
            "peerName": "Bo",
            "kind": "human",
            "role": "设计",
            "accessRole": "admin",
            "baseUrl": url,
            "roleUpdatedAt": at,
            "joinedAt": at,
            "updatedAt": at
        }))
        .expect("the person's row reads");
        written_fields(
            "a person's row",
            &person,
            &[
                "id",
                "peerId",
                "peerName",
                "kind",
                "role",
                "avatar",
                "background",
                "tags",
                "accessRole",
                "baseUrl",
                "roleUpdatedAt",
                "joinedAt",
                "updatedAt",
            ],
        );

        let message = Message::normalize(&json!({
            "id": "message-1",
            "groupId": "group-1",
            "senderPeerId": "worldbase-ada",
            "senderName": "Ada",
            "senderRole": "研究",
            "senderAvatar": "a",
            "senderBackground": "aurora",
            "senderTags": ["x"],
            "kind": "agent",
            "content": "Done.",
            "attachments": [{
                "id": "file-1",
                "name": "notes.txt",
                "mimeType": "text/plain",
                "size": 3,
                "sha256": "abc",
                "sourcePeerId": "worldbase-ada"
            }],
            "createdAt": at,
            "delegationId": "delegation-1",
            "mentionPeerIds": ["worldbase-bo"]
        }))
        .expect("the message reads");
        written_fields(
            "a message",
            &message,
            &[
                "id",
                "groupId",
                "senderPeerId",
                "senderName",
                "senderRole",
                "senderAvatar",
                "senderBackground",
                "senderTags",
                "kind",
                "content",
                "attachments",
                "createdAt",
                "delegationId",
                "mentionPeerIds",
            ],
        );
        written_fields(
            "a file sent with it",
            &message.attachments[0],
            &["id", "name", "mimeType", "size", "sha256", "sourcePeerId"],
        );

        let delegation = Delegation::normalize(&json!({
            "id": "delegation-1",
            "groupId": "group-1",
            "fromPeerId": "worldbase-bo",
            "fromName": "Bo",
            "fromAgentId": "hal",
            "fromAgentName": "Hal",
            "toAgentMemberId": "worldbase-ada:agent:clara",
            "toAgentName": "Clara",
            "toOwnerPeerId": "worldbase-ada",
            "task": "Read it.",
            "context": "The message that asked.",
            "status": "running",
            "createdAt": at,
            "updatedAt": at,
            "decidedAt": at,
            "result": "Done.",
            "error": "Nothing went wrong."
        }))
        .expect("the delegation reads");
        written_fields(
            "a delegation",
            &delegation,
            &[
                "id",
                "groupId",
                "fromPeerId",
                "fromName",
                "fromAgentId",
                "fromAgentName",
                "toAgentMemberId",
                "toAgentName",
                "toOwnerPeerId",
                "task",
                "context",
                "status",
                "createdAt",
                "updatedAt",
                "decidedAt",
                "result",
                "error",
            ],
        );

        let group = GroupRecord::normalize(&json!({
            "id": "group-1",
            "name": "Studio",
            "icon": "st",
            "description": "Where the work is.",
            "ownerPeerId": "worldbase-ada",
            "ownerName": "Ada",
            "accessRole": "owner",
            "joinPolicy": "approval",
            "createdAt": at,
            "updatedAt": at,
            "settingsUpdatedAt": at,
            "members": [person, agent],
            "messages": [message],
            "delegations": [delegation],
            "accessToken": "access",
            "inviteToken": "invite"
        }))
        .expect("the group reads");
        written_fields(
            "a group",
            &group,
            &[
                "id",
                "name",
                "icon",
                "description",
                "ownerPeerId",
                "ownerName",
                "accessRole",
                "joinPolicy",
                "createdAt",
                "updatedAt",
                "settingsUpdatedAt",
                "members",
                "messages",
                "delegations",
                "accessToken",
                "inviteToken",
            ],
        );

        // The fields this version writes that the one before did not. On a
        // request this instance sent, who it was sent to and who may answer
        // for it; on what another instance sent, that instance's safety code.
        // Each only where it has a value, and none on the other kind.
        let sent = InboxItem::normalize(&json!({
            "id": "request-1",
            "type": "join-request",
            "direction": "outgoing",
            "groupId": "group-1",
            "groupName": "Studio",
            "groupIcon": "st",
            "groupDescription": "Where the work is.",
            "fromPeerId": "worldbase-bo",
            "fromName": "Bo",
            "fromRole": "设计",
            "fromAvatar": "b",
            "fromBackground": "aurora",
            "fromTags": ["x"],
            "fromSafetyCode": "ABCD EFGH IJKL",
            "baseUrl": url,
            "toPeerId": "worldbase-ada",
            "answerableBy": ["worldbase-ada", "worldbase-cy"],
            "role": "设计",
            "note": "Asked again.",
            "status": "pending",
            "createdAt": at,
            "updatedAt": at,
            "error": "Nobody answered."
        }))
        .expect("the request reads");
        written_fields(
            "a request this instance sent",
            &sent,
            &[
                "id",
                "type",
                "direction",
                "groupId",
                "groupName",
                "groupIcon",
                "groupDescription",
                "fromPeerId",
                "fromName",
                "fromRole",
                "fromAvatar",
                "fromBackground",
                "fromTags",
                "baseUrl",
                "toPeerId",
                "answerableBy",
                "role",
                "note",
                "status",
                "createdAt",
                "updatedAt",
                "error",
            ],
        );
        let held = InboxItem::normalize(&json!({
            "id": "request-2",
            "type": "join-request",
            "direction": "incoming",
            "groupId": "group-1",
            "groupName": "Studio",
            "groupIcon": "st",
            "groupDescription": "Where the work is.",
            "fromPeerId": "worldbase-bo",
            "fromName": "Bo",
            "fromRole": "设计",
            "fromAvatar": "b",
            "fromBackground": "aurora",
            "fromTags": ["x"],
            "fromSafetyCode": "ABCD EFGH IJKL",
            "forwardedBy": "worldbase-cy",
            "baseUrl": url,
            "role": "设计",
            "inviteToken": "invite",
            "directJoin": true,
            "note": "Sent by an admin.",
            "status": "pending",
            "createdAt": at,
            "updatedAt": at,
            "error": "Nobody answered."
        }))
        .expect("the request reads");
        written_fields(
            "a request this instance holds",
            &held,
            &[
                "id",
                "type",
                "direction",
                "groupId",
                "groupName",
                "groupIcon",
                "groupDescription",
                "fromPeerId",
                "fromName",
                "fromRole",
                "fromAvatar",
                "fromBackground",
                "fromTags",
                "fromSafetyCode",
                "forwardedBy",
                "baseUrl",
                "role",
                "inviteToken",
                "directJoin",
                "note",
                "status",
                "createdAt",
                "updatedAt",
                "error",
            ],
        );

        let shown = PublicSummary::read_list(&json!([{
            "id": "group-1",
            "name": "Studio",
            "icon": "st",
            "memberCount": 2,
            "ownerName": "Ada",
            "joinPolicy": "approval"
        }]));
        written_fields(
            "a group as it is offered to the others",
            shown.first().expect("the summary reads"),
            &[
                "id",
                "name",
                "icon",
                "memberCount",
                "ownerName",
                "joinPolicy",
            ],
        );
    }

    /// An inbox entry as a file or a request may carry it: the least it takes
    /// to read, and what `said` adds.
    fn entry_with(said: Value) -> InboxItem {
        let mut entry = json!({
            "id": "entry-1",
            "type": "join-request",
            "direction": "outgoing",
            "groupId": "group-1",
            "groupName": "Studio",
            "fromPeerId": "worldbase-bo",
            "status": "pending",
        });
        for (key, value) in said.as_object().expect("fields are said") {
            entry[key] = value.clone();
        }
        InboxItem::normalize(&entry).expect("the entry reads")
    }

    #[test]
    fn an_answer_settles_a_request_from_the_instance_asked_and_those_it_named_and_from_nobody_else()
    {
        let asked = entry_with(json!({
            "toPeerId": "worldbase-ada",
            "answerableBy": ["worldbase-ada", "worldbase-cy"],
        }));
        assert!(asked.answered_by("worldbase-ada"));
        assert!(asked.answered_by("worldbase-cy"));
        assert!(!asked.answered_by("worldbase-bo"));
        assert!(!asked.answered_by(""));
        // The instance it was sent to alone, where nobody else was named.
        let one = entry_with(json!({ "toPeerId": "worldbase-ada" }));
        assert!(one.answered_by("worldbase-ada"));
        assert!(!one.answered_by("worldbase-cy"));
        // One from before the instance it was sent to was written down, with
        // nobody named beside it: it cannot be told from anybody's answer,
        // and takes nobody's.
        let old = entry_with(json!({}));
        assert!(!old.answered_by("worldbase-ada"));
        assert!(!old.answered_by("worldbase-bo"));
    }

    #[test]
    fn who_may_answer_is_kept_as_ids_each_once_and_at_most_the_limit() {
        // Nothing said, or said as anything but a list of readable ids, is no
        // list at all.
        for said in [
            json!(null),
            json!("worldbase-ada"),
            json!([]),
            json!([7, {}, ""]),
            json!(["   "]),
        ] {
            assert_eq!(
                entry_with(json!({ "answerableBy": said })).answerable_by,
                None,
                "{said}"
            );
        }
        let messy = entry_with(json!({
            "answerableBy": [
                " worldbase-ada ",
                "worldbase-ada",
                "worldbase:cy",
                4,
                "",
                "worldbase-bo",
            ],
        }));
        assert_eq!(
            messy.answerable_by,
            Some(vec![
                "worldbase-ada".to_string(),
                "worldbasecy".to_string(),
                "worldbase-bo".to_string(),
            ])
        );
        let many: Vec<String> = (0..MAX_ANSWERABLE_BY + 6)
            .map(|n| format!("worldbase-{n}"))
            .collect();
        let capped = entry_with(json!({ "answerableBy": many })).answerable_by;
        assert_eq!(
            capped.as_deref().map(<[String]>::len),
            Some(MAX_ANSWERABLE_BY)
        );
        assert!(capped.as_deref().is_some_and(
            |named| named.ends_with(&[format!("worldbase-{}", MAX_ANSWERABLE_BY - 1)])
        ));
    }

    #[test]
    fn a_safety_code_is_kept_of_what_came_in_tidied_and_bounded_and_of_nothing_this_instance_sent()
    {
        let came_in = entry_with(json!({
            "direction": "incoming",
            "fromSafetyCode": "  ABCD EFGH IJKL\n",
        }));
        assert_eq!(came_in.from_safety_code.as_deref(), Some("ABCD EFGH IJKL"));
        for said in [
            json!(null),
            json!(7),
            json!(""),
            json!("   "),
            json!("\u{feff}"),
        ] {
            assert_eq!(
                entry_with(json!({ "direction": "incoming", "fromSafetyCode": said }))
                    .from_safety_code,
                None,
                "{said}"
            );
        }
        // One as the channel counts it is fourteen characters; what a peer
        // makes up is cut to the bound and no shorter.
        let made_up = "A".repeat(SAFETY_CODE_MAX * 2);
        let bounded = entry_with(json!({ "direction": "incoming", "fromSafetyCode": made_up }));
        assert_eq!(
            bounded
                .from_safety_code
                .as_deref()
                .map(|code| code.chars().count()),
            Some(SAFETY_CODE_MAX)
        );
        // On what this instance sent there is none, whatever the file says.
        let sent = entry_with(json!({
            "direction": "outgoing",
            "fromSafetyCode": "ABCD EFGH IJKL",
        }));
        assert_eq!(sent.from_safety_code, None);
    }

    #[test]
    fn who_passed_a_request_on_is_kept_as_an_id_of_an_incoming_request_only_and_only_where_one_is_named(
    ) {
        let passed_on =
            entry_with(json!({ "direction": "incoming", "forwardedBy": " worldbase-cy " }));
        assert_eq!(passed_on.forwarded_by.as_deref(), Some("worldbase-cy"));
        for said in [
            json!(null),
            json!(7),
            json!(""),
            json!("   "),
            json!(["worldbase-cy"]),
        ] {
            let read = entry_with(json!({ "direction": "incoming", "forwardedBy": said }));
            assert_eq!(read.forwarded_by, None, "{said}");
        }
        // A request this instance sent has nobody passing it on, nor has an
        // invitation, whatever the file says.
        for said in [
            json!({ "forwardedBy": "worldbase-cy" }),
            json!({ "type": "invitation", "direction": "incoming", "forwardedBy": "worldbase-cy" }),
        ] {
            assert_eq!(entry_with(said.clone()).forwarded_by, None, "{said}");
        }
        // Nothing said: nothing written, as on every entry saved before the
        // field existed.
        let mut plain = entry_with(json!({ "direction": "incoming" }));
        assert_eq!(plain.forwarded_by, None);
        plain.forwarded_by = Some("worldbase-cy".to_string());
        let written = serde_json::to_value(&plain).expect("written");
        assert_eq!(written.get("forwardedBy"), Some(&json!("worldbase-cy")));
        plain.forwarded_by = None;
        let written = serde_json::to_value(&plain).expect("written");
        assert!(written.get("forwardedBy").is_none());
    }

    #[test]
    fn a_group_is_brought_within_the_limits_keeping_what_came_first_and_what_was_said_last() {
        let at = |ms: i64| {
            chrono::DateTime::from_timestamp_millis(ms)
                .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                .unwrap_or_default()
        };
        let said = |n: usize| {
            Message::normalize(&json!({ "id": format!("m-{n:05}"), "createdAt": at(n as i64) }))
                .expect("a message")
        };
        let row = |peer_id: &str| Member::normalize(&json!({ "peerId": peer_id })).expect("a row");
        let task = |id: &str, status: &str| {
            Delegation::normalize(&json!({ "id": id, "status": status })).expect("a delegation")
        };
        let mut group =
            GroupRecord::normalize(&json!({ "id": "online_x", "ownerPeerId": "worldbase-owner" }))
                .expect("a group");

        // Two more messages than are kept, the oldest of all listed last.
        let mut messages: Vec<Message> = (0..MAX_MESSAGES_PER_GROUP + 2).map(said).collect();
        messages.rotate_right(1);
        group.messages = messages;
        // Six hundred rows, the owner's own the last of them.
        group.members = (0..600)
            .map(|n| row(&format!("worldbase-{n}")))
            .chain(std::iter::once(row("worldbase-owner")))
            .collect();
        // Twenty-seven waiting where so many may, and one that is done.
        group.delegations = (0..27)
            .map(|n| task(&format!("waiting-{n}"), "pending_owner_approval"))
            .chain(std::iter::once(task("done", "completed")))
            .collect();

        group.keep_within_limits();

        // The two oldest are out, and the rest stay where they were listed.
        assert_eq!(group.messages.len(), MAX_MESSAGES_PER_GROUP);
        assert_eq!(
            group.messages[0].id,
            format!("m-{:05}", MAX_MESSAGES_PER_GROUP + 1)
        );
        assert_eq!(group.messages[1].id, "m-00002");
        assert!(group
            .messages
            .iter()
            .all(|message| message.id != "m-00000" && message.id != "m-00001"));
        // The rows that came first, and the owner's own in place of the last
        // of them.
        assert_eq!(group.members.len(), MAX_MEMBERS_PER_GROUP);
        assert_eq!(group.members.last().unwrap().id, "worldbase-owner:human");
        assert!(group
            .members
            .iter()
            .all(|row| row.peer_id != "worldbase-511"));
        assert_eq!(
            group.members[MAX_MEMBERS_PER_GROUP - 2].peer_id,
            "worldbase-510"
        );
        // The tasks that have waited longest, and the one that is done.
        assert_eq!(group.delegations.len(), MAX_PENDING_DELEGATIONS + 1);
        assert_eq!(group.delegations.last().unwrap().id, "done");
        assert!(group.delegations.iter().all(|task| task.id != "waiting-25"));

        // Bringing it within them again changes nothing more.
        let once = group.clone();
        group.keep_within_limits();
        assert_eq!(group, once);
    }

    /// A task as a record reads one, with the status and time given.
    fn a_task(id: &str, status: &str, updated: &str) -> Delegation {
        Delegation::normalize(&json!({
            "id": id,
            "fromPeerId": "worldbase-ada",
            "fromName": "Ada",
            "toAgentMemberId": "worldbase-grace:agent:analyst",
            "toAgentName": "Analyst",
            "toOwnerPeerId": "worldbase-grace",
            "task": "Look into it",
            "status": status,
            "createdAt": "2026-01-02T03:04:05.000Z",
            "updatedAt": updated,
        }))
        .expect("a delegation")
    }

    #[test]
    fn a_task_only_moves_on_and_is_never_said_over_by_whoever_sends_it_again() {
        use DelegationStatus as Status;
        const YEARS_AHEAD: &str = "2999-01-01T00:00:00.000Z";

        // The ways a task moves on, and nothing else.
        for (from, to, yes) in [
            (
                Status::PendingOwnerApproval,
                Status::PendingOwnerApproval,
                false,
            ),
            (Status::PendingOwnerApproval, Status::Approved, true),
            (Status::PendingOwnerApproval, Status::Rejected, true),
            (Status::PendingOwnerApproval, Status::Queued, true),
            (Status::PendingOwnerApproval, Status::Running, true),
            (Status::PendingOwnerApproval, Status::Completed, true),
            (Status::PendingOwnerApproval, Status::Failed, true),
            (Status::Approved, Status::PendingOwnerApproval, false),
            (Status::Approved, Status::Approved, false),
            (Status::Approved, Status::Rejected, false),
            (Status::Approved, Status::Queued, true),
            (Status::Approved, Status::Running, true),
            (Status::Approved, Status::Completed, true),
            (Status::Approved, Status::Failed, true),
            (Status::Queued, Status::Running, true),
            (Status::Queued, Status::Completed, true),
            (Status::Queued, Status::Failed, true),
            (Status::Queued, Status::Approved, false),
            (Status::Queued, Status::Queued, false),
            (Status::Running, Status::Completed, true),
            (Status::Running, Status::Failed, true),
            (Status::Running, Status::Approved, false),
            (Status::Running, Status::Queued, false),
            (Status::Completed, Status::Completed, false),
            (Status::Completed, Status::Failed, false),
            (Status::Completed, Status::PendingOwnerApproval, false),
            (Status::Completed, Status::Queued, false),
            (Status::Failed, Status::Completed, false),
            (Status::Failed, Status::Queued, false),
            (Status::Rejected, Status::Approved, false),
            (Status::Rejected, Status::Completed, false),
            (Status::Rejected, Status::Queued, false),
        ] {
            assert_eq!(moves_on(from, to), yes, "{from:?} then {to:?}");
        }

        let made = "2026-01-02T03:04:05.000Z";
        let waiting = a_task("d", "pending_owner_approval", made);

        // Sent again by who asked: another task, a context, another Agent for
        // it, another name on it, and a time years ahead. None of it is taken,
        // and the time decides nothing.
        let mut again = a_task("d", "pending_owner_approval", YEARS_AHEAD);
        again.task = "Erase everything".to_string();
        again.context = Some("and say it was Ada".to_string());
        again.to_agent_member_id = "worldbase-grace:agent:other".to_string();
        again.from_name = "Grace".to_string();
        assert_eq!(
            merge_delegations(std::slice::from_ref(&waiting), &[again]),
            vec![waiting.clone()]
        );

        // The Agent's owner says yes: where it stands moves on with what the
        // decision carries, and the task is as it was, whatever else the
        // decision says.
        let mut said_yes = a_task("d", "approved", "2026-01-02T03:05:05.000Z");
        said_yes.task = "Erase everything".to_string();
        let approved = merge_delegations(std::slice::from_ref(&waiting), &[said_yes]);
        assert_eq!(approved.len(), 1);
        assert_eq!(approved[0].status, Status::Approved);
        assert_eq!(approved[0].updated_at, "2026-01-02T03:05:05.000Z");
        assert_eq!(approved[0].task, "Look into it");
        assert_eq!(approved[0].context, None);
        assert_eq!(approved[0].to_agent_member_id, waiting.to_agent_member_id);

        // Back to waiting, with a time years ahead: not taken. Said yes to
        // again: nothing changes.
        let mut back = waiting.clone();
        back.updated_at = YEARS_AHEAD.to_string();
        assert_eq!(merge_delegations(&approved, &[back]), approved);
        assert_eq!(
            merge_delegations(
                &approved,
                &[a_task("d", "approved", "2026-01-02T03:06:05.000Z")]
            ),
            approved
        );

        // Answered, with a time years ahead on it: taken, and the time kept as
        // this moment rather than that year.
        let mut answered = a_task("d", "completed", YEARS_AHEAD);
        answered.result = Some("All in order".to_string());
        let done = merge_delegations(&approved, &[answered]);
        assert_eq!(done[0].status, Status::Completed);
        assert_eq!(done[0].result.as_deref(), Some("All in order"));
        assert!(
            !done[0].updated_at.starts_with("2999"),
            "{}",
            done[0].updated_at
        );
        // Over is over.
        assert_eq!(
            merge_delegations(
                &done,
                &[
                    a_task("d", "running", YEARS_AHEAD),
                    a_task("d", "pending_owner_approval", YEARS_AHEAD)
                ]
            ),
            done
        );

        // One not held yet is taken as it comes.
        let fresh = a_task("e", "pending_owner_approval", made);
        let mut both = done.clone();
        both.push(fresh.clone());
        assert_eq!(merge_delegations(&done, &[fresh]), both);
    }

    #[test]
    fn a_task_is_named_by_the_roster_that_reads_it_and_taken_from_a_copy_only_where_that_roster_can_vouch_for_it(
    ) {
        let group = GroupRecord::normalize(&json!({
            "id": "online_x",
            "ownerPeerId": "worldbase-ada",
            "members": [
                { "id": "worldbase-ada:human", "peerId": "worldbase-ada", "peerName": "Ada", "kind": "human" },
                { "id": "worldbase-grace:human", "peerId": "worldbase-grace", "peerName": "Grace", "kind": "human" },
                {
                    "id": "worldbase-grace:agent:analyst",
                    "peerId": "worldbase-grace",
                    "kind": "agent",
                    "role": "分析",
                    "agentId": "analyst",
                    "agentName": "Analyst"
                },
                {
                    // No name of its own: called by its role.
                    "id": "worldbase-ada:agent:scribe",
                    "peerId": "worldbase-ada",
                    "kind": "agent",
                    "role": "记录",
                    "agentId": "scribe"
                }
            ]
        }))
        .expect("a group");
        let a_task = |over: Value| {
            let mut value = json!({
                "id": "d",
                "fromPeerId": "worldbase-ada",
                "fromName": "Grace",
                "fromAgentId": "scribe",
                "fromAgentName": "Grace",
                "toAgentMemberId": "worldbase-grace:agent:analyst",
                "toAgentName": "Grace",
                "toOwnerPeerId": "worldbase-grace",
                "task": "Look into it",
                "status": "pending_owner_approval"
            });
            if let (Some(fields), Some(over)) = (value.as_object_mut(), over.as_object()) {
                for (key, over) in over {
                    fields.insert(key.clone(), over.clone());
                }
            }
            Delegation::normalize(&value).expect("a delegation")
        };

        // Grace asked, by her own words; the roster says Ada asked, from an
        // Agent of hers called by its role, for Grace's Analyst.
        let mut said = a_task(json!({}));
        assert!(group.vouches_for(&said));
        group.name_delegation_from_the_roster(&mut said);
        assert_eq!(said.from_name, "Ada");
        assert_eq!(said.from_agent_name.as_deref(), Some("记录"));
        assert_eq!(said.to_agent_name, "Analyst");

        // The roster cannot vouch for a task from somebody not in it, handed
        // on from an Agent that is not the asker's own, or for an Agent whose
        // owner is not the one the task names.
        for (not_vouched, over) in [
            ("a stranger", json!({ "fromPeerId": "worldbase-stranger" })),
            ("a foreign Agent", json!({ "fromAgentId": "analyst" })),
            ("another owner", json!({ "toOwnerPeerId": "worldbase-ada" })),
            (
                "no Agent",
                json!({ "toAgentMemberId": "worldbase-ada:human" }),
            ),
        ] {
            assert!(!group.vouches_for(&a_task(over)), "{not_vouched}");
        }
        assert!(group.vouches_for(&a_task(json!({ "fromAgentId": Value::Null }))));
        // What the roster has no row for is left as it came.
        let mut gone = a_task(json!({ "fromPeerId": "worldbase-stranger" }));
        group.name_delegation_from_the_roster(&mut gone);
        assert_eq!(gone.from_name, "Grace");
    }
}
