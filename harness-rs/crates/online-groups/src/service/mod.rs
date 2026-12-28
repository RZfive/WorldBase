//! What is behind [`crate::OnlineGroups`]: one instance's groups, inbox and
//! identity, and everything it says to the other instances.
//!
//! The files are the source of truth. Nothing is held in memory beyond the
//! identity and a few small lists (what the peers offer, which groups are
//! marked, what the host has not been told yet), so every operation reads
//! what it needs, changes it and writes it back, as the TypeScript service
//! did.
//!
//! One lock covers the files and those lists. It is never held across an
//! `.await`: an operation takes what it needs under the lock, lets go, and
//! only then talks to another instance or to the host. Every future that can
//! reach one of those `.await`s has to be `Send`, which is what makes the
//! compiler refuse a guard that is still held there. That matters in tests
//! above all, where a request to another instance runs that instance's
//! handler on the same task.
//!
//! | File | What is in it |
//! |---|---|
//! | [`agent`] | The Agents of this machine, and running one through the host |
//! | [`changes`] | Telling the host, many changes as few notifications |
//! | [`dispatch`] | The calls the host makes |
//! | [`discovery`] | Who is on the network, and which groups they show |
//! | [`groups`] | Making, editing, inviting into and leaving groups |
//! | [`join`] | Invitations, requests to join, and being let in |
//! | [`messaging`] | Messages, the files sent with them, the roster |
//! | [`sync`] | Reading a group again from its other members |
//! | [`delegation`] | Tasks handed to Agents |
//! | [`transport`] | Sending to another instance and reading its answer |

mod agent;
mod changes;
mod delegation;
mod dispatch;
// Open to the crate for the limits it keeps, which the tests name.
pub(crate) mod discovery;
mod groups;
pub(crate) use groups::human_row;
mod join;
mod messaging;
mod sync;
mod transport;

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinHandle;
use worldbase_lan::bridge::HostBridge;
use worldbase_lan::channel::{LanError, PeerChannel, PeerRequest, PeerResponse};
use worldbase_lan::{DiscoveryGroupSummary, DiscoveryIdentity};

use crate::error::{GroupError, GroupResult};
use crate::messages as msg;
use crate::service::changes::Changes;
use crate::service::discovery::{PeerProfile, ProfileReading, PROFILE_READS_AT_ONCE};
use crate::service::sync::{wall_now, OutOfStep, Pace};
use crate::store::Store;
use crate::types::*;

/// What this build is running on, for the announcement.
#[derive(Debug, Clone)]
pub(crate) struct HostFacts {
    /// The machine's name, as `os.hostname()` had it.
    pub hostname: String,
    /// The version the host is at.
    pub app_version: String,
}

impl HostFacts {
    fn detected() -> Self {
        Self {
            hostname: hostname(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }
}

/// The machine's name.
fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buffer = vec![0u8; 256];
        // SAFETY: the buffer is valid for writing over its whole length for
        // as long as the call is made, and `gethostname` writes no more than
        // that and keeps nothing.
        let failed = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0;
        if !failed {
            let end = buffer
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(buffer.len());
            if let Ok(name) = String::from_utf8(buffer[..end].to_vec()) {
                return name;
            }
        }
        std::env::var("HOSTNAME").unwrap_or_default()
    }
    #[cfg(not(unix))]
    {
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_default()
    }
}

/// What is shared between the handle the host holds and every task started
/// on its behalf.
pub(crate) struct Shared {
    host: Arc<dyn HostBridge>,
    instance_id: String,
    facts: RwLock<HostFacts>,
    /// The files and the lists beside them.
    state: Mutex<State>,
    channel: RwLock<Option<Arc<dyn PeerChannel>>>,
    /// How many peers' group lists may be read at the same time from the
    /// background.
    profile_slots: Arc<Semaphore>,
    /// How many copies of a group may be asked for at the same time, from
    /// every reading together.
    snapshot_slots: Arc<Semaphore>,
    /// Wakes the background when its next reading has been brought nearer
    /// than it was going to be.
    hasten: Notify,
}

/// Membership for groups owned by an account rather than a device. This
/// exists only in a Connect profile. LAN groups keep their own authority.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AccountGroup {
    pub owner: bool,
    pub devices: HashMap<String, String>,
    pub accounts: HashSet<String>,
    pub stamp: [u8; 32],
}

/// Everything under the lock.
pub(crate) struct State {
    pub identity: Identity,
    pub store: Store,
    pub account_groups: Option<HashMap<String, AccountGroup>>,
    /// A Connect profile may contain records from a previous session. Do
    /// not serve or rewrite those records until this binding is verified.
    pub awaiting_directory: bool,
    /// The account still belongs to these groups but this device has no
    /// active seat. Keep the local history, suspending all reads and sync.
    pub account_waitlist: HashSet<String>,
    /// Groups in which someone @-named this person and they have not opened
    /// it since, in the order they were marked.
    pub unread_mentions: Vec<String>,
    /// The group whose chat this person is looking at. A mention there needs
    /// no mark.
    pub viewed_group: Option<String>,
    /// What each peer answered when asked which of its groups it shows the
    /// network, by peer id.
    pub peer_profiles: HashMap<String, PeerProfile>,
    /// One reading per peer whose list is being read right now.
    pub profile_loads: HashMap<String, Arc<ProfileReading>>,
    /// Groups being synced at the moment.
    pub syncing: HashSet<String>,
    /// How long before the groups are read again in the background, and when
    /// they were last read.
    pub pace: Pace,
    /// Which groups the log last said could not be read from anybody.
    pub out_of_step: OutOfStep,
    /// Changes made that the host has not been told of yet.
    pub changes: Changes,
    pub started: bool,
    /// Whether the delegations a restart cut off have been closed since these
    /// files were opened. Once in the life of this service: a delegation that
    /// is running when the work is stopped and started again is still
    /// running, not one a restart cut off.
    pub recovered: bool,
    /// Agents with a delegated turn under way, by group and Agent member.
    pub running_agents: HashSet<String>,
    /// Follow-ups waiting for each of those Agents, in the order they came.
    pub queued_delegations: HashMap<String, VecDeque<QueuedDelegation>>,
    pub task: Option<JoinHandle<()>>,
}

/// One follow-up waiting behind an Agent's current turn.
#[derive(Debug, Clone)]
pub(crate) struct QueuedDelegation {
    pub group_id: String,
    pub delegation_id: String,
    pub standing_grant: bool,
}

/// How to open the groups of one instance.
#[derive(Clone)]
pub struct OpenOptions {
    /// Where the files are. The host passes `<userData>/online-groups`.
    pub data_dir: PathBuf,
    /// Who runs this instance's Agents, and who is told when anything
    /// changes. The only way out of this crate.
    pub host: Arc<dyn HostBridge>,
}

/// The online groups of one WorldBase instance.
///
/// Made by [`OnlineGroups::open`]. Cheap to clone: every clone is the same
/// service.
#[derive(Clone)]
pub struct OnlineGroups {
    pub(crate) shared: Arc<Shared>,
}

#[cfg(test)]
impl State {
    /// For a test with the time paused, where the wall clock runs on all the
    /// same: as though `away` more of it had passed since the readings
    /// written down here, and none had run in it. An instance that was
    /// suspended.
    pub(crate) fn suspended_for(&mut self, away: std::time::Duration) {
        self.pace.suspended_for(away);
    }
}

impl std::fmt::Debug for OnlineGroups {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OnlineGroups")
            .field("instance_id", &self.shared.instance_id)
            .finish()
    }
}

impl OnlineGroups {
    /// Reads the identity, making one if there is none, and opens the files.
    /// No network and no timer: nothing is heard or said until
    /// [`OnlineGroups::attach_channel`] and [`OnlineGroups::start`].
    pub fn open(options: OpenOptions) -> GroupResult<Self> {
        let store = Store::open(&options.data_dir).map_err(GroupError::io)?;
        let mut identity = store.load_identity().map_err(GroupError::io)?;
        let facts = HostFacts::detected();
        // An identity that still goes by no name goes by the machine's, as
        // it always has on first start.
        if identity.display_name == defaults::DISPLAY_NAME {
            identity.display_name = format!("{} · {}", facts.hostname, defaults::DISPLAY_NAME);
            if identity.role.is_empty() {
                identity.role = defaults::ROLE.to_string();
            }
            identity = store.save_identity(&identity).map_err(GroupError::io)?;
        }
        let instance_id = identity.instance_id.clone();
        Ok(Self {
            shared: Arc::new(Shared {
                host: options.host,
                instance_id,
                facts: RwLock::new(facts),
                state: Mutex::new(State {
                    identity,
                    store,
                    account_groups: None,
                    awaiting_directory: false,
                    account_waitlist: HashSet::new(),
                    unread_mentions: Vec::new(),
                    viewed_group: None,
                    peer_profiles: HashMap::new(),
                    profile_loads: HashMap::new(),
                    syncing: HashSet::new(),
                    pace: Pace::new(),
                    out_of_step: OutOfStep::default(),
                    changes: Changes::default(),
                    started: false,
                    recovered: false,
                    running_agents: HashSet::new(),
                    queued_delegations: HashMap::new(),
                    task: None,
                }),
                channel: RwLock::new(None),
                profile_slots: Arc::new(Semaphore::new(PROFILE_READS_AT_ONCE)),
                snapshot_slots: Arc::new(Semaphore::new(
                    crate::service::sync::SNAPSHOT_READS_AT_ONCE,
                )),
                hasten: Notify::new(),
            }),
        })
    }

    /// The id this instance goes by on the network. Made once, kept for good.
    pub fn instance_id(&self) -> &str {
        &self.shared.instance_id
    }

    /// Names the host goes by instead of the ones found for it: the host
    /// knows its own version, and may know a name other than the machine's.
    pub fn set_host_facts(&self, hostname: impl Into<String>, app_version: impl Into<String>) {
        let mut facts = self
            .shared
            .facts
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        facts.hostname = hostname.into();
        facts.app_version = app_version.into();
    }

    /// Puts the channel under this service, and from this moment on answers
    /// the requests the channel brings in from other instances.
    pub fn attach_channel(&self, channel: Arc<dyn PeerChannel>) {
        let shared = Arc::clone(&self.shared);
        channel.set_handler(Arc::new(move |request| {
            Box::pin(Shared::answer(Arc::clone(&shared), request))
        }));
        *self
            .shared
            .channel
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Some(channel);
    }

    /// Starts the background work: delegations cut off by a restart are
    /// closed, the own roster rows are brought in line with the identity,
    /// and each group is read again from its other members. Twenty seconds
    /// after anything gives a reason to, and less and less often while every
    /// reading finds nothing new, up to two minutes: see the `sync` module
    /// of the service.
    ///
    /// Has to be called on a Tokio runtime thread; called where there is
    /// none, it does nothing and says so in the log, so that it can be called
    /// again from the right place. Calling it twice changes nothing.
    ///
    /// The delegations cut off are closed the first time only. After
    /// [`OnlineGroups::stop`] a start begins the work again, and whatever was
    /// running all along is left to finish.
    pub fn start(&self) {
        // Read and written together, under the one lock: whether this call is
        // the one that begins the work, and whether it is the first in the
        // life of this service.
        let (starting, first_start) = self.shared.with_state(|state| {
            let first_start = !state.recovered;
            state.recovered = true;
            if state.started {
                (false, first_start)
            } else {
                state.started = true;
                (true, first_start)
            }
        });
        if !starting {
            return;
        }
        if first_start {
            self.shared.recover_interrupted_delegations();
        }
        let task = spawn(Arc::clone(&self.shared).run_background());
        let started = task.is_some();
        self.shared.with_state(|state| {
            state.task = task;
            if !started {
                state.started = false;
            }
        });
    }

    /// Stops the background work, to be started again by
    /// [`OnlineGroups::start`]. An Agent already running is left to finish:
    /// its answer is written when it comes.
    pub fn stop(&self) {
        let task = self.shared.with_state(|state| {
            state.started = false;
            state.task.take()
        });
        if let Some(task) = task {
            task.abort();
        }
    }

    /// The identity this instance announces. No groups are in it, because
    /// the announcement is broadcast in plain sight: whoever may see the
    /// groups asks for them over the channel.
    ///
    /// It changes whenever the identity or the groups do, which a request
    /// from another instance can bring about without any call from the host.
    /// Whoever runs discovery reads it again after every `GROUPS_CHANGED`
    /// notification and compares it with what was last announced.
    pub fn discovery_identity(&self) -> DiscoveryIdentity {
        self.shared.discovery_identity()
    }

    /// Whether this instance means to be found at all.
    pub fn discovery_enabled(&self) -> bool {
        self.shared
            .with_state(|state| state.identity.discovery_enabled)
    }

    /// Handles one call from the host. `method` is the IPC channel name with
    /// `:` for `.`, and `params` the positional arguments of that call, as a
    /// JSON array.
    pub async fn dispatch(&self, method: &str, params: Value) -> GroupResult<Value> {
        self.shared.call(method, params).await
    }

    /// The whole state, as `onlineGroups.state` returns it.
    pub async fn state(&self) -> GroupResult<Value> {
        self.shared.get_state().await
    }
}

/// Starts something on the runtime of the calling thread, if there is one.
///
/// Everything that starts work here is itself running on a runtime, so this
/// only ever comes back empty when the service was started from the wrong
/// place. It is not made a panic: a service that was asked for the wrong
/// thing still has its files to look after.
pub(crate) fn spawn<F>(future: F) -> Option<JoinHandle<F::Output>>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => Some(runtime.spawn(future)),
        Err(error) => {
            tracing::error!(
                %error,
                "online groups: no Tokio runtime on this thread, so background work was not started"
            );
            None
        }
    }
}

impl Shared {
    /// Runs something against the files and the lists, and nothing else: the
    /// lock is let go of before the caller can do anything that waits.
    pub(crate) fn with_state<T>(&self, read: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        read(&mut state)
    }

    pub(crate) fn identity(&self) -> Identity {
        self.with_state(|state| state.identity.clone())
    }

    pub(crate) fn channel(&self) -> Option<Arc<dyn PeerChannel>> {
        self.channel
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Where this instance can be reached, as the channel says. Empty when
    /// there is no channel or the machine has no address to give.
    pub(crate) fn self_base_url(&self) -> String {
        self.channel()
            .map(|channel| crate::text::normalize_base_url(&channel.identity().base_url))
            .unwrap_or_default()
    }

    /// This instance as the others see it on the network.
    pub(crate) fn discovery_identity(&self) -> DiscoveryIdentity {
        let (identity, channel) = self.with_state(|state| {
            (
                state.identity.clone(),
                // Taken under the same lock, so that what is announced is
                // one moment's identity, certificate and all.
                self.channel(),
            )
        });
        let facts = self
            .facts
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let (certificate, base_url) = channel
            .map(|channel| {
                let own = channel.identity();
                (
                    own.certificate.clone(),
                    crate::text::normalize_base_url(&own.base_url),
                )
            })
            .unwrap_or_default();
        DiscoveryIdentity {
            instance_id: identity.instance_id,
            display_name: identity.display_name,
            // A person's role is not offered to the whole network.
            role: String::new(),
            avatar: identity.avatar,
            background: identity.background.as_str().to_string(),
            tags: identity.tags,
            base_url,
            app_version: facts.app_version,
            hostname: facts.hostname,
            capabilities: CAPABILITIES.iter().map(|item| item.to_string()).collect(),
            certificate,
            // Never in the announcement. Whoever may see the groups asks for
            // them over the channel, where it is said who is asking.
            groups: Vec::new(),
        }
    }

    async fn answer(self: Arc<Self>, request: PeerRequest) -> Result<PeerResponse, LanError> {
        // A refusal is an answer with a status, never a failed request: the
        // status and the words are what the other instance expects.
        Ok(crate::routes::route(self, request).await)
    }

    async fn run_background(self: Arc<Self>) {
        if let Err(error) = self.refresh_self_member_identity().await {
            tracing::warn!(
                code = %error.code,
                message = %error.message,
                "online groups: own roster rows were not refreshed"
            );
        }
        if self.channel().is_some_and(|ch| ch.is_connect()) {
            return self.connect_recovery().await;
        }
        // Wherever the readings stopped, they start again at the shortest
        // wait.
        let mut interval = self.with_state(|state| {
            state.pace.starts(wall_now());
            state.pace.interval
        });
        let mut next = tokio::time::Instant::now() + interval;
        // Keep server push processing independent from slow/offline LAN groups.
        // Dropping this JoinSet on stop also cancels the subscription task.
        let mut hosted_updates = tokio::task::JoinSet::new();
        if let Some(mut updates) = self.channel().and_then(|c| c.update_receiver()) {
            let shared = self.clone();
            hosted_updates.spawn(async move {
                while updates.changed().await.is_ok() {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    let ids = shared.with_state(|state| {
                        state
                            .store
                            .list_groups()
                            .into_iter()
                            .filter(|g| g.hosted)
                            .map(|g| g.id)
                            .collect::<Vec<_>>()
                    });
                    futures::future::join_all(ids.iter().map(|id| shared.sync_one_group(id))).await;
                }
            });
        }
        loop {
            tokio::select! {
                biased;
                // Told first: a reading brought nearer is not left for a
                // reading that is due at the same moment to be found out of
                // date.
                _ = self.hasten.notified() => {
                    // The next reading is nearer than it was, and no further
                    // away than the wait now in force.
                    interval = self.with_state(|state| state.pace.interval);
                    let sooner = tokio::time::Instant::now() + interval;
                    if sooner < next {
                        next = sooner;
                    }
                }
                _ = tokio::time::sleep_until(next) => {
                    let away = self.with_state(|state| state.pace.came_due(wall_now()));
                    if away {
                        tracing::info!(
                            "online groups: the instance was away, and its groups are read again now"
                        );
                    }
                    let cycle = Arc::clone(&self).read_every_group().await;
                    // A reading that found nothing new, and found every group
                    // where it left it, is the only one after which the wait
                    // is made longer.
                    let again_soon = away || !cycle.quiet();
                    interval = self.with_state(|state| {
                        state.pace.has_read(wall_now(), again_soon);
                        state.pace.interval
                    });
                    // A reading that ran long is not made up for with a burst
                    // of late ticks: the next is a whole wait after the one
                    // that fired, or after now if that is already past.
                    next = next
                        .checked_add(interval)
                        .filter(|at| *at > tokio::time::Instant::now())
                        .unwrap_or_else(|| tokio::time::Instant::now() + interval);
                }
            }
        }
    }

    /// The whole state, as `onlineGroups.state` returns it.
    pub(crate) async fn get_state(self: &Arc<Self>) -> GroupResult<Value> {
        // The peers are read first: asking for them starts reading the lists
        // of any that have gone stale, and the answer is not held up for it.
        let discovery = self.discovery_state();
        let (identity, groups, inbox, mentions) = self.with_state(|state| {
            (
                state.identity.clone(),
                state
                    .store
                    .list_groups()
                    .iter()
                    .filter(|g| !state.account_waitlist.contains(&g.id))
                    .map(GroupRecord::view)
                    .collect::<Vec<_>>(),
                state.store.list_inbox(),
                state.unread_mentions.clone(),
            )
        });
        let channel = self.channel();
        let inbox = inbox
            .into_iter()
            .map(|item| self.inbox_entry(item, channel.as_deref()))
            .collect::<Vec<_>>();
        let (local_addresses, server_port) = self.local_endpoint();
        Ok(json!({
            "identity": identity,
            "discovery": discovery,
            "groups": groups,
            "inbox": inbox,
            "mentionGroupIds": mentions,
            "localAddresses": local_addresses,
            "serverPort": server_port,
        }))
    }

    /// One inbox entry for the state: what is written down of it, and beside
    /// that the mark the channel's record gives its sender at this moment. The
    /// mark is read every time and written never: it is over as soon as the
    /// person says they know the instance, and nothing here is told when.
    fn inbox_entry(&self, item: InboxItem, channel: Option<&dyn PeerChannel>) -> Value {
        let mut value = serde_json::to_value(&item).unwrap_or(Value::Null);
        let from_another = item.direction == InboxDirection::Incoming
            && !item.from_peer_id.is_empty()
            && item.from_peer_id != self.instance_id;
        let freshness = from_another
            .then(|| channel.and_then(|channel| channel.known(&item.from_peer_id)))
            .flatten()
            .and_then(|known| known.freshness);
        if let (Some(fields), Some(freshness)) = (value.as_object_mut(), freshness) {
            fields.insert(
                "fromFreshness".to_string(),
                serde_json::to_value(freshness).unwrap_or(Value::Null),
            );
        }
        value
    }

    /// The addresses this instance can be reached on, and the port. The
    /// channel names one address in its identity; that is the one.
    fn local_endpoint(&self) -> (Vec<String>, u64) {
        let base_url = self.self_base_url();
        if base_url.is_empty() {
            return (Vec::new(), 0);
        }
        let authority = base_url
            .rsplit_once("://")
            .map_or(base_url.as_str(), |(_, rest)| rest);
        let (host, port) = match authority.strip_prefix('[') {
            Some(rest) => match rest.split_once(']') {
                Some((host, after)) => (host, after.strip_prefix(':').unwrap_or("")),
                None => (authority, ""),
            },
            None => match authority.rsplit_once(':') {
                Some((host, port))
                    if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) =>
                {
                    (host, port)
                }
                _ => (authority, ""),
            },
        };
        (vec![host.to_string()], port.parse().unwrap_or(443))
    }

    /// A group by id, with this instance's own role read off its row.
    pub(crate) fn require_group(&self, group_id: &str) -> GroupResult<GroupRecord> {
        self.with_state(|state| {
            if state.awaiting_directory {
                return None;
            }
            let mut group = state.store.get_group(group_id)?;
            if let Some(groups) = &state.account_groups {
                groups.get(group_id)?;
            } else {
                group.access_role = self_access_role(&group, &self.instance_id);
            }
            Some(group)
        })
        .ok_or_else(|| GroupError::not_found(msg::to_peer::GROUP_NOT_FOUND))
    }

    /// Saves a group with the local role brought in line with the roster.
    ///
    /// Every write of a group record goes through here, and it is where what
    /// follows from a change in one is seen to, whoever made the change and
    /// however it was heard of: see [`retire_invite_token`].
    ///
    /// A roster with more rows than a group keeps is not saved. As a record
    /// is written the rows past that many are left out
    /// ([`GroupRecord::keep_within_limits`]), and silently so: whoever adds a
    /// row on this instance is told the group is full instead, since what was
    /// added would not be there afterwards. Copies are brought within the
    /// limits as they are merged, so this is only ever a row added here.
    pub(crate) fn persist(&self, group: &GroupRecord) -> GroupResult<GroupRecord> {
        if group.members.len() > MAX_MEMBERS_PER_GROUP {
            return Err(GroupError::invalid(msg::GROUP_FULL));
        }
        let mut next = group.clone();
        next.access_role = self_access_role(&next, &self.instance_id);
        let self_id = self.instance_id.as_str();
        let saved = self.with_state(|state| -> GroupResult<GroupRecord> {
            if state.awaiting_directory {
                return Err(GroupError::forbidden(msg::to_peer::ACCESS_TOKEN_INVALID));
            }
            // The record as it is on the disk, so that a change is told
            // from what was there and not from what a handler remembers.
            let before = state.store.get_group(&next.id);
            if let Some(scopes) = &state.account_groups {
                // Only the authenticated account directory can replace a
                // roster. A stale peer sync cannot undo a removal, rotate
                // credentials back, promote itself or revive a left room.
                let mut current = before
                    .filter(|g| scopes.contains_key(&g.id) && g.access_token == next.access_token)
                    .ok_or_else(|| GroupError::forbidden(msg::to_peer::ACCESS_TOKEN_INVALID))?;
                current.messages = next.messages;
                current.delegations = next.delegations;
                next = current;
            } else {
                retire_invite_token(before.as_ref(), &mut next, self_id);
            }
            state.store.save_group(&next).map_err(GroupError::io)
        })?;
        // A group written down is a group another copy may be behind in.
        self.read_sooner();
        Ok(saved)
    }

    /// Reads a group straight off the disk, the role as it was saved.
    pub(crate) fn stored_group(&self, group_id: &str) -> Option<GroupRecord> {
        self.with_state(|state| {
            if state.awaiting_directory || state.account_waitlist.contains(group_id) {
                return None;
            }
            state.store.get_group(group_id)
        })
    }

    /// Every group that reads, off the disk.
    pub(crate) fn list_groups(&self) -> Vec<GroupRecord> {
        self.with_state(|state| {
            if state.awaiting_directory {
                return vec![];
            }
            let mut groups = state.store.list_groups();
            groups.retain(|g| !state.account_waitlist.contains(&g.id));
            groups
        })
    }

    pub(crate) fn save_inbox(&self, item: &InboxItem) -> GroupResult<InboxItem> {
        let saved = self
            .with_state(|state| state.store.save_inbox_item(item))
            .map_err(GroupError::io)?;
        self.read_sooner();
        Ok(saved)
    }

    pub(crate) fn inbox_item(&self, id: &str) -> Option<InboxItem> {
        self.with_state(|state| state.store.get_inbox_item(id))
    }

    pub(crate) fn inbox(&self) -> Vec<InboxItem> {
        self.with_state(|state| state.store.list_inbox())
    }

    /// A group by id and access token: what a member shows to be let in.
    pub(crate) fn require_token(
        &self,
        group_id: &str,
        access_token: &str,
    ) -> GroupResult<GroupRecord> {
        let group = self.require_group(group_id)?;
        if group.access_token.is_empty() || group.access_token != access_token {
            return Err(GroupError::forbidden(msg::to_peer::ACCESS_TOKEN_INVALID));
        }
        Ok(group)
    }

    /// The same, and the one asking has to be in the group: the owner, or a
    /// person's row that names it. The token is the whole group's, so on its
    /// own it says nothing about who holds it, and somebody taken out of the
    /// group keeps the copy they had.
    pub(crate) fn require_member_token(
        &self,
        group_id: &str,
        access_token: &str,
        peer_id: &str,
    ) -> GroupResult<GroupRecord> {
        let group = self.require_token(group_id, access_token)?;
        if group.owner_peer_id != peer_id && group.human_of(peer_id).is_none() {
            return Err(GroupError::forbidden(msg::to_peer::ACCESS_TOKEN_INVALID));
        }
        Ok(group)
    }

    /// Owner or admin, or nobody.
    pub(crate) fn require_owner_or_admin(&self, group: &GroupRecord) -> GroupResult<()> {
        if group.owner_peer_id == self.instance_id {
            return Ok(());
        }
        if group
            .human_of(&self.instance_id)
            .is_some_and(|row| row.access_role == AccessRole::Admin)
        {
            return Ok(());
        }
        Err(GroupError::forbidden(msg::ADMINS_ONLY))
    }

    /// One address per other instance in the group that has one: where a
    /// message to the group goes.
    pub(crate) fn member_peers(&self, group: &GroupRecord) -> Vec<(String, String)> {
        if group.hosted {
            return group
                .human_of(&group.owner_peer_id)
                .map(|m| vec![(m.peer_id.clone(), m.base_url.clone())])
                .unwrap_or_default();
        }
        let mut peers: Vec<(String, String)> = Vec::new();
        for member in group
            .members
            .iter()
            .filter(|member| member.peer_id != self.instance_id && !member.base_url.is_empty())
        {
            if !peers.iter().any(|(peer_id, _)| *peer_id == member.peer_id) {
                peers.push((member.peer_id.clone(), member.base_url.clone()));
            }
        }
        peers
    }
}

/// The admins of a group who do not own it, by instance id.
fn other_admins(group: &GroupRecord) -> HashSet<&str> {
    group
        .members
        .iter()
        .filter(|member| {
            member.kind == MemberKind::Human
                && member.access_role == AccessRole::Admin
                && member.peer_id != group.owner_peer_id
        })
        .map(|member| member.peer_id.as_str())
        .collect()
}

/// Takes the invitation credential out of a group record on which an admin
/// has just stopped being one. `before` is the record as it was on the disk
/// and `next` the one about to replace it; whatever brought the change about,
/// a decision made here, a message from the owner or a roster read again, it
/// is the record that shows it happened.
///
/// Every admin holds a copy of one credential, and whoever is asked to honour
/// an invitation only checks that it matches. So a copy in the hands of
/// somebody who is no longer an admin would go on letting people in for as
/// long as any instance that still holds it is asked. On the owner's record a
/// new credential is made, which puts out every invitation signed with the
/// old one, the owner's own included. Any other record drops the one it
/// cached: the owner will not honour it, and the next invitation reads the
/// new one off the owner.
///
/// Only a roster that lost an admin counts, by instance. One that gained an
/// admin, or lost or gained anybody else, leaves the credential alone.
fn retire_invite_token(before: Option<&GroupRecord>, next: &mut GroupRecord, self_id: &str) {
    let Some(before) = before else {
        return;
    };
    if other_admins(next).is_superset(&other_admins(before)) {
        return;
    }
    if next.owner_peer_id == self_id {
        next.invite_token = crate::text::random_hex(24);
    } else {
        next.invite_token = String::new();
    }
}

/// The groups this instance shows the network, at most thirty: none at all
/// when it has said it shows none.
pub(crate) fn public_group_summaries(
    identity: &Identity,
    store: &Store,
) -> Vec<DiscoveryGroupSummary> {
    if !identity.advertise_groups {
        return Vec::new();
    }
    store
        .list_groups()
        .iter()
        .take(MAX_PUBLIC_SUMMARIES)
        .map(|group| DiscoveryGroupSummary {
            id: group.id.clone(),
            name: group.name.clone(),
            icon: group.icon.clone(),
            member_count: group.members.len().min(u32::MAX as usize) as u32,
            owner_name: group.owner_name.clone(),
            join_policy: group.join_policy.as_str().to_string(),
        })
        .collect()
}

/// A group's path segment. Ids are made of safe characters already; anything
/// else is escaped the way `encodeURIComponent` did.
pub(crate) fn encode_uri_component(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => escaped.push(byte as char),
            other => escaped.push_str(&format!("%{other:02X}")),
        }
    }
    escaped
}

/// Forgets a group is being synced when the sync is dropped, stopped or not.
pub(crate) struct SyncingGuard {
    pub shared: Arc<Shared>,
    pub group_id: String,
}

impl Drop for SyncingGuard {
    fn drop(&mut self) {
        self.shared
            .with_state(|state| state.syncing.remove(&self.group_id));
    }
}
