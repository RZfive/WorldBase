//! Reading a group again from its other members.
//!
//! Every member holds a whole copy of the group, and a copy falls behind
//! whenever its instance misses a message: asleep, away, or cut off. Each
//! group is therefore read again from whoever else is in it, and the copies
//! are merged.
//!
//! A push is the main road and a reading only mends what a copy missed, so a
//! reading that found nothing new is followed by a longer wait, twice as long
//! each time up to [`MAX_SYNC_INTERVAL`] ([`next_interval`]). Whatever may
//! have left a copy behind puts the [`DEFAULT_SYNC_INTERVAL`] back at once,
//! and nothing is mended later than it was before any of this:
//!
//! - something written down here, in a group or in the inbox, a message
//!   pushed by another member included ([`Shared::read_sooner`]);
//! - a group that could not be read from anybody. The others go on being
//!   asked every twenty seconds, so a member that was asleep is asked again
//!   within twenty seconds of coming back, and that asking is what reads it
//!   now ([`Shared::read_if_due`]);
//! - the wall clock having moved on by much more than the wait, which is what
//!   a process that was suspended finds when it next comes due.
//!
//! A group is not read again at once on every asking of another member, only
//! when this instance's own reading is overdue. Two members reading each
//! other would otherwise each answer the other's asking, read again, be
//! answered again, and so on without end, each reading setting off the next.
//!
//! A sync is honest about what it did. When not one other member could be
//! read, that is a failure with every member's reason, for the window and for
//! the log: it used to pass for a sync that found nothing new. In the log it
//! is said when it starts and once more when it is over, and not on every
//! reading in between: see [`OutOfStep`].
//!
//! A copy is no more trusted than the member it is read from. Who may change
//! what in a group is decided on the roster as it is held here, and a copy is
//! merged as if its holder had pushed what it says: see [`merge_copy`]. Who
//! the holder is, is who the channel proved itself to be in answering, by the
//! certificate it answered with, which has to name the instance the request
//! was sent to.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use futures::future::join_all;
use serde_json::Value;

use super::{messaging::is_admin, spawn, transport::Refused, Shared, SyncingGuard};
use crate::error::{GroupError, GroupResult};
use crate::messages::{self as msg, SYNC_FAILED_A, SYNC_FAILED_B, SYNC_FAILED_SEP};
use crate::text::{date_parse_ms, earlier, now_iso, runs_ahead_of_clock, truthy};
use crate::types::*;

/// How many copies are asked for at the same time, from every reading of
/// every group together. The channel lets one instance hold only so many
/// connections to another at once, and a reading of forty groups at once
/// would spend them all on the first few and have the rest refused as too
/// many. Four leaves room beside them for a message being pushed and a file
/// being fetched.
pub(crate) const SNAPSHOT_READS_AT_ONCE: usize = 4;

/// One member that could not be read, and why, in words to show.
type Failure = (String, String);

/// Why a sync did not do what it set out to.
pub(crate) enum SyncFailure {
    /// No other member's copy could be read: each of them, and why. A group
    /// nobody else is in reaches no one, and that is not this.
    Unreadable(Vec<Failure>),
    /// What was read could not be written down.
    Write(GroupError),
}

impl SyncingGuard {
    /// Marks a group as being synced, unless it already is. `None` means
    /// another sync of it is under way, which will read everything this one
    /// would have.
    fn claim(shared: &Arc<super::Shared>, group_id: &str) -> Option<Self> {
        shared.with_state(|state| {
            if state.syncing.contains(group_id) {
                return None;
            }
            state.syncing.insert(group_id.to_string());
            Some(Self {
                shared: Arc::clone(shared),
                group_id: group_id.to_string(),
            })
        })
    }
}

/// What a reading of one group came to, when it did not fail.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Read {
    /// Nothing in this copy is different from what it was.
    Still,
    /// Something was merged into the copy, or the group was found to be gone
    /// and put under `archive/`.
    Changed,
    /// Another reading of the group was already under way. It is left to that
    /// one, which reads everything this one would have, and nothing is known
    /// of the group from this one.
    Already,
}

/// What a reading of every group came to.
#[derive(Debug, Default)]
pub(crate) struct Cycle {
    /// Whether any group is different from what it was.
    changed: bool,
    /// The groups that were read, or had nobody to be read from.
    read: Vec<String>,
    /// The groups that could not be read from anybody, each with why.
    lost: Vec<(String, String)>,
    /// The groups that were read and could not be written down, each with
    /// why.
    unwritten: Vec<(String, String)>,
}

impl Cycle {
    /// Takes one group's reading into account.
    fn note(&mut self, group_id: &str, outcome: Result<Read, SyncFailure>) {
        match outcome {
            Ok(Read::Changed) => self.changed = true,
            Ok(Read::Still) => self.read.push(group_id.to_string()),
            // Nothing is known of the group from this reading, so the log is
            // left saying whatever it said.
            Ok(Read::Already) => {}
            Err(SyncFailure::Unreadable(failures)) => self
                .lost
                .push((group_id.to_string(), unreadable_said(&failures))),
            Err(failure @ SyncFailure::Write(_)) => {
                self.unwritten.push((group_id.to_string(), failure.said()))
            }
        }
    }

    /// Whether the reading gave no reason to read again soon: nothing was
    /// changed, every group was read from somebody or had nobody to be read
    /// from, and everything read was written down.
    pub(crate) fn quiet(&self) -> bool {
        !self.changed && self.lost.is_empty() && self.unwritten.is_empty()
    }
}

/// Which groups the log last said could not be read from anybody.
///
/// A member away for the afternoon was a line in the log every twenty
/// seconds, for every group it is in, none of them different from the one
/// before. A group is said when it first cannot be read, said again when it
/// can be, and not in between. A member that comes and goes again between two
/// readings is said each time it does.
#[derive(Debug, Default)]
pub(crate) struct OutOfStep {
    said: HashSet<String>,
}

/// What the log is to say after a reading.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Said {
    /// A group could not be read from anybody, and the log has not said so
    /// since it last could.
    Lost { group: String, reason: String },
    /// A group can be read again, after the log said it could not.
    Found { group: String },
}

impl OutOfStep {
    /// What is to be said after a reading in which `lost` are the groups that
    /// could not be read from anybody, each with why, and `read` those that
    /// were read or had nobody to be read from. A group in neither is left
    /// as it was said.
    fn after(&mut self, lost: &[(String, String)], read: &[String]) -> Vec<Said> {
        let mut said = Vec::new();
        for (group, reason) in lost {
            if self.said.insert(group.clone()) {
                said.push(Said::Lost {
                    group: group.clone(),
                    reason: reason.clone(),
                });
            }
        }
        for group in read {
            if self.said.remove(group) {
                said.push(Said::Found {
                    group: group.clone(),
                });
            }
        }
        said
    }
}

/// The wait before the groups are read again, given the wait before the
/// reading that is over.
///
/// `again_soon` says the reading gave a reason to read again soon: something
/// was changed, a group could not be read or written, or the instance was
/// away while it waited. The wait is then the shortest again. Otherwise it is
/// twice what it was, up to [`MAX_SYNC_INTERVAL`]: the longer a reading goes
/// without finding anything, the less there is to find by reading often.
pub(crate) fn next_interval(previous: Duration, again_soon: bool) -> Duration {
    if again_soon {
        DEFAULT_SYNC_INTERVAL
    } else {
        previous.saturating_mul(2).min(MAX_SYNC_INTERVAL)
    }
}

/// How long the background waits before it reads the groups again, and what
/// tells it that the instance was away in between.
///
/// Nothing here reads a clock or writes anything: the caller says what the
/// wall clock says, which is what lets it be tried with the clock standing
/// still.
#[derive(Debug)]
pub(crate) struct Pace {
    /// The wait before the next reading.
    pub interval: Duration,
    /// The wall clock when the background last finished reading, as time
    /// since the epoch.
    read_at: Duration,
    /// How much wall time was meant to pass from then until it next reads.
    until_next: Duration,
}

impl Pace {
    pub(super) fn new() -> Self {
        Self {
            interval: DEFAULT_SYNC_INTERVAL,
            read_at: Duration::ZERO,
            until_next: DEFAULT_SYNC_INTERVAL,
        }
    }

    /// The background is starting. The wait is the shortest one, whatever it
    /// was where it last stopped.
    pub(super) fn starts(&mut self, now: Duration) {
        self.interval = DEFAULT_SYNC_INTERVAL;
        self.read_at = now;
        self.until_next = DEFAULT_SYNC_INTERVAL;
    }

    /// The background came due to read. Whether much more wall time passed
    /// since it last finished reading than was meant to, which is what a
    /// process that was suspended or asleep finds: its timer stood still and
    /// the clock did not.
    pub(super) fn came_due(&self, now: Duration) -> bool {
        now.saturating_sub(self.read_at) > self.until_next + WAKE_MARGIN
    }

    /// Whether the background's reading is overdue by the wall clock. Only
    /// ever so while the instance is coming back from being away: at any
    /// other time the reading is not due until the timer says so. Asked only
    /// where the background is running, since nowhere else is a reading
    /// expected at all.
    fn overdue(&self, now: Duration) -> bool {
        now.saturating_sub(self.read_at) > self.until_next
    }

    /// A reading is over. `again_soon` is [`next_interval`]'s word for it.
    pub(super) fn has_read(&mut self, now: Duration, again_soon: bool) {
        self.interval = next_interval(self.interval, again_soon);
        self.read_at = now;
        self.until_next = self.interval;
    }

    /// Brings the next reading back to [`DEFAULT_SYNC_INTERVAL`] from now at
    /// the latest, however long the wait was going to be. Whether the wait was
    /// longer than that, which is what tells the caller that whoever sleeps
    /// until the next reading has to be woken to hear of it.
    fn sooner(&mut self, now: Duration) -> bool {
        let was_longer = self.interval != DEFAULT_SYNC_INTERVAL;
        self.interval = DEFAULT_SYNC_INTERVAL;
        self.until_next = self
            .until_next
            .min(now.saturating_sub(self.read_at) + DEFAULT_SYNC_INTERVAL);
        was_longer
    }

    /// For a test with the time paused, where the wall clock runs on all the
    /// same: as though `away` more of it had passed since the reading written
    /// down here, and no reading had run in it. An instance that was
    /// suspended.
    #[cfg(test)]
    pub(super) fn suspended_for(&mut self, away: Duration) {
        self.read_at = self.read_at.saturating_sub(away);
    }
}

/// The wall clock, as how long it is since the epoch. It is read rather than
/// the clock the timers go by, which stands still while the machine is
/// asleep: the wall clock going on without it is what says the instance was
/// away.
pub(super) fn wall_now() -> Duration {
    std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
}

impl Shared {
    /// Reads every group that has somebody to read it from, each on its own,
    /// and says in the log what came of it ([`Self::said_of`]). What came of
    /// it is returned for whoever keeps the wait.
    pub(crate) async fn read_every_group(self: Arc<Self>) -> Cycle {
        let cycle = self.sync_all_groups().await;
        self.said_of(&cycle);
        cycle
    }

    /// The same, saying nothing: what came of it is for the caller.
    async fn sync_all_groups(self: &Arc<Self>) -> Cycle {
        let group_ids: Vec<String> = self
            .list_groups()
            .iter()
            .filter(|group| group.members.len() >= 2)
            .map(|group| group.id.clone())
            .collect();
        let mut cycle = Cycle::default();
        for (group_id, outcome) in join_all(
            group_ids
                .iter()
                .map(|group_id| async { (group_id.clone(), self.sync_one_group(group_id).await) }),
        )
        .await
        {
            cycle.note(&group_id, outcome);
        }
        cycle
    }

    /// Says in the log what a reading of every group came to. A group that
    /// could not be read from anybody is said when it first could not be and
    /// once more when it can be again, and on no reading in between
    /// ([`OutOfStep`]). What was read and could not be written down is said
    /// every time, each being a change lost as it happened.
    fn said_of(&self, cycle: &Cycle) {
        let said = self.with_state(|state| state.out_of_step.after(&cycle.lost, &cycle.read));
        for what in said {
            match what {
                Said::Lost { group, reason } => tracing::warn!(
                    group = %group,
                    reason = %reason,
                    "online groups: a group could not be read from its other members"
                ),
                Said::Found { group } => tracing::warn!(
                    group = %group,
                    "online groups: a group is read from its other members again"
                ),
            }
        }
        for (group, reason) in &cycle.unwritten {
            tracing::warn!(
                group = %group,
                reason = %reason,
                "online groups: a group could not be read from its other members"
            );
        }
    }

    /// Something happened that may have left a copy of a group behind: something
    /// was written down here, in a group or in the inbox, or the window asked
    /// for things as they are now. The groups are read again no later than
    /// [`DEFAULT_SYNC_INTERVAL`] from now, however long the wait was going to
    /// be.
    ///
    /// They are not read again at once. To read every group after every line
    /// sent or received would be to exchange a copy of the whole group between
    /// every two members for every line said in it, which is what the pushes
    /// are there not to do. The next reading is brought near instead, and it
    /// finds whatever the pushes missed as soon as it would have been found
    /// before the wait was ever made longer.
    pub(crate) fn read_sooner(&self) {
        let woken = self.with_state(|state| state.pace.sooner(wall_now()));
        if woken {
            self.hasten.notify_one();
        }
    }

    /// Another member asked for a copy of a group and was answered. If this
    /// instance's own reading is overdue by the wall clock, the group is read
    /// now and the wait is the shortest again.
    ///
    /// That is what finds a member that slept. Whoever has something new for
    /// it has written that down, and so asks every twenty seconds until this
    /// instance answers; this instance's own reading may still be a whole wait
    /// away, two minutes, since its timer stood still while it slept. The
    /// first asking that gets through is answered and then read at once, and
    /// the message is here within the twenty seconds.
    ///
    /// Only then, and not on every asking: see the module. Nothing is started
    /// where the background is not running, since nothing there is overdue.
    pub(crate) fn read_if_due(self: &Arc<Self>, group_id: &str) {
        // Only the LAN polling loop advances pace. Connect uses pushed
        // presence and rotating recovery instead. Treating its never-started
        // LAN clock as overdue would make each /changes response request
        // another snapshot from every member, recursively.
        if self.channel().is_some_and(|ch| ch.is_connect()) {
            return;
        }
        let due = self.with_state(|state| state.started && state.pace.overdue(wall_now()));
        if !due {
            return;
        }
        self.read_sooner();
        let shared = Arc::clone(self);
        let group_id = group_id.to_string();
        spawn(shared.read_again(group_id));
    }

    /// Reads one group again and says in the log what came of it, as a reading
    /// of every group does.
    async fn read_again(self: Arc<Self>, group_id: String) {
        let mut cycle = Cycle::default();
        cycle.note(&group_id, self.sync_one_group(&group_id).await);
        self.said_of(&cycle);
    }

    /// Reads the group from every other member that has an address, and
    /// merges what came back into this copy. Whoever cannot be read is left
    /// for the next cycle; only when nobody at all could be read is that a
    /// failure.
    pub(crate) async fn sync_one_group(
        self: &Arc<Self>,
        group_id: &str,
    ) -> Result<Read, SyncFailure> {
        self.sync_from(group_id, None).await
    }

    pub(crate) fn wake_group_recovery(&self) {
        self.hasten.notify_one();
    }

    /// Connect pushes live changes over mTLS. Recover gaps on reconnect and
    /// check one rotating member per group at long intervals, without running
    /// a full mesh of snapshot polls whenever somebody opens the directory.
    pub(super) async fn connect_recovery(self: Arc<Self>) {
        let Some(channel) = self.channel() else {
            return;
        };
        let Some(mut incoming) = channel.update_receiver() else {
            return;
        };
        let mut online = HashSet::new();
        let mut known_groups = HashSet::new();
        let mut cursor = 0usize;
        let mut due = tokio::time::Instant::now() + Duration::from_secs(900);
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let reconcile = tokio::time::Instant::now() >= due;
            if reconcile {
                due = tokio::time::Instant::now() + Duration::from_secs(900);
                cursor = cursor.wrapping_add(1);
            }
            let current = channel
                .peers()
                .into_iter()
                .map(|p| p.peer.instance_id)
                .collect::<HashSet<_>>();
            let mut newcomers = current.difference(&online).cloned().collect::<Vec<_>>();
            newcomers.sort();
            let mut seen = HashSet::new();
            for group in self.list_groups() {
                let allowed = self
                    .member_peers(&group)
                    .into_iter()
                    .map(|(id, _)| id)
                    .filter(|p| current.contains(p) && channel.allows_group(p, &group.id))
                    .collect::<Vec<_>>();
                if allowed.is_empty() {
                    continue;
                }
                // The first authenticated roster may arrive after peers came
                // online. Pull once when this particular group becomes ready.
                seen.insert(group.id.clone());
                if let Some(peer) = allowed
                    .iter()
                    .find(|p| !known_groups.contains(&group.id) || newcomers.contains(p))
                {
                    let _ = self.sync_from(&group.id, Some(peer)).await;
                } else if reconcile {
                    let _ = self
                        .sync_from(&group.id, Some(&allowed[cursor % allowed.len()]))
                        .await;
                }
            }
            online = current;
            known_groups = seen;
            tokio::select! {
                result=incoming.changed()=>if result.is_err(){return},
                _=self.hasten.notified()=>{},
                _=tokio::time::sleep_until(due)=>{}
            }
        }
    }

    async fn sync_from(
        self: &Arc<Self>,
        group_id: &str,
        only: Option<&str>,
    ) -> Result<Read, SyncFailure> {
        let Some(_syncing) = SyncingGuard::claim(self, group_id) else {
            return Ok(Read::Already);
        };
        let Some(group) = self.stored_group(group_id) else {
            return Ok(Read::Still);
        };
        let connect = self.channel().filter(|c| c.is_connect());
        let path = Shared::group_path(
            &group.id,
            if connect.is_some() {
                "/changes"
            } else {
                "/snapshot"
            },
        );
        let known = connect.as_ref().map(|_| {
            serde_json::json!({"known":group.messages.iter().map(|m|
            crate::routes::message_key(&serde_json::json!(m))).collect::<Vec<_>>() })
        });
        let access_token = group.access_token.clone();
        let answers = join_all(
            self.member_peers(&group)
                .into_iter()
                .filter(|(id, _)| only.is_none_or(|peer| peer == id))
                .map(|(peer_id, base_url)| {
                    let known = known.clone();
                    let path = path.clone();
                    let access_token = access_token.clone();
                    async move {
                        // Waited for here and not around the whole reading: a
                        // group is asked of its members in its turn, and
                        // nothing else about it waits on the turn.
                        let _place = self.snapshot_slots.clone().acquire_owned().await.ok();
                        let answer = if let Some(body) = known {
                            let mut call = crate::PeerRequest::post(&peer_id, base_url, path, body);
                            call.access_token = Some(access_token);
                            call.timeout_ms = Some(SNAPSHOT_TIMEOUT_MS);
                            self.ask(call).await
                        } else {
                            self.read_json(
                                &base_url,
                                path,
                                &peer_id,
                                Some(&access_token),
                                Some(SNAPSHOT_TIMEOUT_MS),
                            )
                            .await
                        };
                        (peer_id, answer)
                    }
                }),
        )
        .await;

        // A group dissolved while this instance could not be reached for the
        // telling of it ends here. This instance's copy names the owner, and
        // the answer of the owner's instance is what says whether there is a
        // group at all: the channel proved the answer came from the instance
        // the copy names. No such group there, and this copy is one nobody
        // holds any more: it is kept under `archive/` and not merged into.
        //
        // Only that answer counts. `403` is not it: the owner may not have
        // the row an admin only just approved, and that is a member waiting
        // for the owner to catch up, not a group that is gone. And no other
        // member's copy is asked whether the group exists.
        let owner_id = group.owner_peer_id.as_str();
        let dissolved = answers.iter().any(|(peer_id, answer)| {
            peer_id == owner_id
                && matches!(
                    answer,
                    Err(Refused {
                        status: Some(404),
                        ..
                    })
                )
        });
        // An account group survives the owner's original device. A peer's
        // missing local history cannot dissolve or remove it.
        if dissolved && connect.is_none() {
            return Ok(match self.archive_and_forget(group_id, "group-deleted") {
                true => Read::Changed,
                false => Read::Still,
            });
        }
        // This instance was taken out of the group while it could not be
        // reached for the telling of it: the owner's answer says so, with a
        // status of its own where a dissolved group is 404. The copy is kept
        // under `archive/` and the group let go of, as for a dissolved one.
        // Only the owner's answer counts, and no other member's answer
        // telling of the group changes that.
        let taken_out = answers.iter().any(|(peer_id, answer)| {
            peer_id == owner_id
                && matches!(
                    answer,
                    Err(Refused {
                        status: Some(410),
                        ..
                    })
                )
        });
        if taken_out && connect.is_none() {
            return Ok(match self.archive_and_forget(group_id, "group-left") {
                true => Read::Changed,
                false => Read::Still,
            });
        }

        let mut copies: Vec<(String, Value)> = Vec::new();
        let mut failures: Vec<Failure> = Vec::new();
        for (peer_id, answer) in answers {
            // The token is the group's and every group has its own, so an
            // answer about another group is no answer about this one.
            let usable = answer.as_ref().is_ok_and(|value| {
                value
                    .get("group")
                    .and_then(|copy| copy.get("id"))
                    .and_then(Value::as_str)
                    == Some(group_id)
            });
            match (usable, answer) {
                (true, Ok(value)) => {
                    copies.push((peer_id, value.get("group").cloned().unwrap_or(Value::Null)))
                }
                (_, Ok(_)) => failures.push((peer_id, msg::SYNC_NOT_THE_GROUP.to_string())),
                (_, Err(refused)) => failures.push((peer_id, refused.said)),
            }
        }
        if copies.is_empty() {
            // A channel that gave up on an answer it found too large is one
            // of these: it is a failure with its reason, not a reason to ask
            // again at once.
            return match failures.is_empty() {
                true => Ok(Read::Still),
                false => Err(SyncFailure::Unreadable(failures)),
            };
        }

        // The requests took time, during which a message or a decision may
        // have been saved here. The copy is read again before anything is
        // merged, so that this sync cannot write over it with what it saw
        // before.
        let Some(mut latest) = self.stored_group(group_id) else {
            return Ok(Read::Still);
        };
        let known: HashSet<String> = latest
            .messages
            .iter()
            .map(|message| message.id.clone())
            .collect();
        let mut changed = false;
        // The owner's copy goes in first, and the others' after it. A role
        // is the owner's to give, so whoever was made an admin is one on
        // `latest` by the time the other copies are judged by it.
        copies.sort_by_key(|(peer_id, _)| peer_id != &latest.owner_peer_id);
        let self_id = self.instance_id.as_str();
        // Who the owner's copy says is out, held onto until every copy of
        // this reading is in: a copy older than the note, the removed
        // person's own among them, is read after the owner's and would
        // otherwise put the row back.
        let mut owner_removals: Option<Vec<RemovedMember>> = None;
        for (peer_id, copy) in &copies {
            changed |= merge_copy(&mut latest, copy, peer_id, self_id);
            if peer_id == &latest.owner_peer_id {
                if let Some(read) = GroupRecord::normalize(copy) {
                    owner_removals = Some(read.removed_members);
                }
            }
        }
        // A person the owner has taken out, as the owner's copy notes them,
        // is out here too, and the Agents that person put in went with them.
        // Only those the note names are dropped, and only where the row is
        // not newer than the removal: a person let in again after it is in
        // the group still, and one the owner's copy has not caught up with
        // yet is not named at all. This instance's own row is never dropped
        // by another's word.
        //
        // The note is the owner's own where this instance is the owner, and
        // otherwise the one that came with the owner's copy in this reading.
        // A reading that could not reach the owner drops nobody by a note it
        // does not have.
        let removals = match latest.owner_peer_id == self_id {
            true => Some(latest.removed_members.clone()),
            false => owner_removals,
        };
        if let Some(removals) = removals {
            changed |= drop_the_taken_out(&mut latest, &removals, self_id);
        }
        if !changed {
            return Ok(Read::Still);
        }
        if let Err(error) = self.persist(&latest) {
            return Err(SyncFailure::Write(error));
        }
        self.emit("group-synced", Some(&latest.id));
        self.note_synced_mentions(&latest, &known);
        Ok(Read::Changed)
    }

    /// The `onlineGroups.sync` call: read the group now, and give the group
    /// as it is afterwards. The readings go back to the shortest wait first,
    /// so that what is read now is followed up soon.
    pub(crate) async fn sync_group(self: &Arc<Self>, group_id: &str) -> GroupResult<Value> {
        self.require_group(group_id)?;
        self.read_sooner();
        match self.sync_one_group(group_id).await {
            Ok(_) => {}
            Err(SyncFailure::Unreadable(failures)) => {
                let said = format!(
                    "{SYNC_FAILED_A}{group_id}{SYNC_FAILED_B}{}",
                    unreadable_said(&failures)
                );
                return Err(GroupError::unavailable(said));
            }
            Err(SyncFailure::Write(error)) => return Err(error),
        }
        self.require_group(group_id).map(|group| group.view())
    }

    /// A message that names this person and only now reached this copy of the
    /// group was missed while the app was closed or the link was down. It
    /// counts from this membership only: a group joined again brings its
    /// history along, and the mentions in that history are not news.
    fn note_synced_mentions(self: &Arc<Self>, group: &GroupRecord, known: &HashSet<String>) {
        let received: Vec<String> = group
            .messages
            .iter()
            .filter(|m| !known.contains(&m.id) && m.sender_peer_id != self.instance_id)
            .map(|m| m.id.clone())
            .collect();
        if !received.is_empty() {
            spawn(Arc::clone(self).acknowledge_synced_messages(group.id.clone(), received));
        }
        let since = group
            .human_of(&self.instance_id)
            .map(|row| row.joined_at.as_str())
            .unwrap_or("");
        let arrived = group.messages.iter().any(|message| {
            !known.contains(&message.id)
                && message.created_at.as_str() >= since
                && self.names_this_person(message, group)
        });
        if arrived {
            self.notify_mention(group);
        }
    }
}

impl SyncFailure {
    /// The whole of it in words to show.
    fn said(&self) -> String {
        match self {
            Self::Unreadable(failures) => unreadable_said(failures),
            Self::Write(error) => format!("{} ({})", error.message, error.code),
        }
    }
}

/// Each member that could not be read with its reason, one to a part.
fn unreadable_said(failures: &[Failure]) -> String {
    failures
        .iter()
        .map(|(peer_id, reason)| format!("{peer_id}: {reason}"))
        .collect::<Vec<_>>()
        .join(SYNC_FAILED_SEP)
}

/// Merges one member's copy of the group into `latest`. The copy is the one
/// held by `copy_of`, and `self_id` is this instance. Returns whether
/// anything in `latest` is different afterwards.
///
/// A copy is taken as if its holder had pushed what it says, item by item,
/// and whether a member may push an item is decided on the roster as it is
/// held here, never on the roles the copy gives anybody. Every member holds a
/// whole copy and may write what it likes into it, so a copy is no more
/// trusted than the member it is read from:
///
/// - What the group says of itself (name, picture, description) is heard from
///   the owner and from admins. Who may join is the owner's word alone.
/// - Roles are the owner's word alone, taken as the owner's copy has them and
///   without comparing times: only the owner changes a role, so the owner's
///   copy is always the newest. From anybody else's copy a row keeps the role
///   it has here, and a row that is new here comes in as a plain member.
/// - A row is its holder's own to change. So the rows taken from a copy are
///   the holder's own and the Agents the holder put in; the owner's copy has
///   the whole roster, and an admin's copy may bring in a person this copy
///   has not heard of yet, as an admin's push may. This instance's own row is
///   never written by a copy, except for its role, and only by the owner's.
///   The owner's row is written by the owner's copy alone.
/// - A task is the asker's to make and nobody's to change. A task not held
///   here is taken from any copy, named by the roster as held here and only
///   where that roster can vouch for it; one held here keeps what it says of
///   itself and only moves on in status, and only onwards.
///
/// What arrives is brought into shape before it is merged, as the TypeScript
/// store did when it wrote the group back: a row that names nobody is left
/// out, a message with no time on it is no message.
///
/// Messages are not held to any of this, on purpose: they are taken from
/// every copy, whoever they are signed by. Held to the sender's own copy
/// alone, a message could not travel by way of a third member, and one sent
/// just before its sender went to sleep would wait for it to wake.
/// Takes the rows of the people the owner's copy notes as taken out out of
/// the roster held here. Returns whether anything was dropped.
///
/// Every row of a person goes, the Agents they put in with the person, and
/// only those the note names: a person the owner's copy does not know of is
/// not dropped for being absent from it. A row that joined after the removal
/// is that person let in again, and stays. This instance's own row is never
/// dropped by another's word.
fn drop_the_taken_out(latest: &mut GroupRecord, removals: &[RemovedMember], self_id: &str) -> bool {
    let before = latest.members.len();
    latest.members.retain(|row| {
        if row.peer_id == self_id {
            return true;
        }
        // Spelled out rather than `is_none_or`: that is newer than the Rust
        // this crate is built on.
        match removals
            .iter()
            .find(|removed| removed.instance_id == row.peer_id)
        {
            None => true,
            Some(removed) => earlier(&removed.removed_at, &row.joined_at),
        }
    });
    latest.members.len() != before
}

fn merge_copy(latest: &mut GroupRecord, remote: &Value, copy_of: &str, self_id: &str) -> bool {
    let (Some(fields), Some(copy)) = (remote.as_object(), GroupRecord::normalize(remote)) else {
        return false;
    };
    if latest.hosted {
        if copy_of != latest.owner_peer_id
            || !copy.hosted
            || copy.owner_peer_id != latest.owner_peer_id
        {
            return false;
        }
        let before = latest.view();
        let access_token = latest.access_token.clone();
        let invite_token = latest.invite_token.clone();
        let mut messages = latest.messages.clone();
        for message in &copy.messages {
            messages.retain(|m| m.id != message.id);
            messages.push(message.clone());
        }
        *latest = copy;
        latest.access_token = access_token;
        latest.invite_token = invite_token;
        latest.messages = merge_messages(&[], &messages);
        latest.access_role = latest
            .human_of(self_id)
            .map(|m| m.access_role)
            .unwrap_or(AccessRole::Member);
        latest.keep_within_limits();
        return latest.view() != before;
    }
    let before_owner_name = latest.owner_name.clone();
    let before_messages = latest.messages.clone();
    let before_members = latest.members.clone();
    let before_delegations = latest.delegations.clone();

    let owner_id = latest.owner_peer_id.as_str();
    let from_the_owner = copy_of == owner_id;
    // Read off the roster as it is held here, before anything of the copy is
    // in it.
    let from_an_admin = !from_the_owner && is_admin(latest, copy_of);
    let is_the_owner = |row: &Member| row.kind == MemberKind::Human && row.peer_id == owner_id;
    let is_own = |row: &Member| row.peer_id == self_id;

    // A row that came without a time on it is older than whatever is here,
    // as it was when the field was simply absent; what is new is given the
    // moment it is written, as the store always did.
    let mut untimed: HashSet<String> = HashSet::new();
    let rows: Vec<Member> = fields
        .get("members")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|raw| {
                    let row = Member::normalize(raw)?;
                    if is_own(&row) || (is_the_owner(&row) && !from_the_owner) {
                        return None;
                    }
                    let holder_s_own = row.peer_id == copy_of;
                    // An admin brings in a person nobody here has a row for.
                    // An Agent is left out of that: a row that is here for
                    // its holder says nothing of this Agent, and only the
                    // holder's own copy may add one.
                    let new_here =
                        row.kind == MemberKind::Human && latest.human_of(&row.peer_id).is_none();
                    // An open group lets any member admit a person, so any
                    // member's copy may be the one that carries the row when
                    // the push at admission did not reach this copy.
                    let open_to_new_people = latest.join_policy == JoinPolicy::Open;
                    if !(from_the_owner
                        || holder_s_own
                        || ((from_an_admin || open_to_new_people) && new_here))
                    {
                        return None;
                    }
                    let mut row = row;
                    if raw.get("updatedAt").and_then(Value::as_str).is_none() {
                        row.updated_at.clear();
                        untimed.insert(row.id.clone());
                    }
                    Some(row)
                })
                .collect()
        })
        .unwrap_or_default();
    let roles_before: HashMap<String, (AccessRole, Option<String>)> = latest
        .members
        .iter()
        .map(|row| {
            (
                row.id.clone(),
                (row.access_role, row.role_updated_at.clone()),
            )
        })
        .collect();
    latest.members = merge_members(&latest.members, &rows);
    for member in &mut latest.members {
        if untimed.contains(&member.id) && member.updated_at.is_empty() {
            member.updated_at = now_iso();
        }
        if is_the_owner(member) {
            member.access_role = AccessRole::Owner;
        } else if !from_the_owner {
            // The role this row has here is kept, and a row that is new comes
            // in as a plain member, with no time on the role: a time kept from
            // the copy would go on counting as the latest word on the role,
            // and make the owner's real one look older when it is pushed.
            match roles_before.get(&member.id) {
                Some((role, at)) => {
                    member.access_role = *role;
                    member.role_updated_at = at.clone();
                }
                None => {
                    member.access_role = AccessRole::Member;
                    member.role_updated_at = None;
                }
            }
        }
    }
    // This instance's own role is the one thing a copy may write to its own
    // row, and only the owner's copy may: the rest of the row is this
    // instance's alone, as everybody's row is theirs.
    if from_the_owner && self_id != owner_id {
        let said = fields
            .get("members")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .filter_map(Member::normalize)
                    .find(|row| row.kind == MemberKind::Human && is_own(row))
            });
        let mine = latest
            .members
            .iter_mut()
            .find(|row| row.kind == MemberKind::Human && row.peer_id == self_id);
        if let (Some(said), Some(mine)) = (said, mine) {
            mine.access_role = said.access_role;
            mine.role_updated_at = said.role_updated_at;
        }
    }
    // A file is kept under its id alone, so a message that lists an id with
    // another file behind it than the message that has the id here would
    // change that message's file for everybody who reads it from here on.
    // Nobody is waiting on an answer to a copy, so the message is left out
    // quietly and the rest of the copy is taken.
    let mut messages = messages_without_reused_ids(&latest.messages, &copy.messages);
    for message in &copy.messages {
        if let Some(existing) = latest.messages.iter_mut().find(|m| m.id == message.id) {
            for reaction in message.reactions.iter().filter(|r| r.peer_id == copy_of) {
                merge_reaction(&mut existing.reactions, reaction.clone());
            }
        }
    }
    for message in &mut messages {
        message.reactions.retain(|r| r.peer_id == copy_of);
    }
    latest.messages = merge_messages(&latest.messages, &messages);
    // A task held here is not said over by a copy, only moved on in status
    // (`merge_delegations`). One not held here is taken only where the roster
    // as held here can vouch for it, and is then named by that roster and not
    // by the copy; the rest of the copy is taken all the same.
    let tasks: Vec<Delegation> = copy
        .delegations
        .iter()
        .filter_map(|said| {
            let mut taken = delegation_at_its_time(said);
            if latest.delegations.iter().any(|held| held.id == said.id) {
                return Some(taken);
            }
            if !latest.vouches_for(&taken) {
                return None;
            }
            latest.name_delegation_from_the_roster(&mut taken);
            Some(taken)
        })
        .collect();
    latest.delegations = merge_delegations(&latest.delegations, &tasks);
    // Within the limits before any of it is compared with what was there. A
    // row or a task past them is not taken, and the same copy is read again
    // every cycle: left in, it would read as a change each time, and the
    // record would be written and announced for nothing.
    latest.keep_within_limits();

    let parsed = |key: &str| -> i64 {
        match fields.get(key).filter(|value| truthy(value)) {
            Some(Value::String(text)) => date_parse_ms(text).unwrap_or(0),
            _ => 0,
        }
    };
    let local_settings_at = date_parse_ms(if latest.settings_updated_at.is_empty() {
        &latest.created_at
    } else {
        &latest.settings_updated_at
    })
    .unwrap_or(0);
    let mut changed = false;
    // Only the owner and the admins edit what the group says of itself. A
    // plain member's copy is not asked, whatever time it puts on its changes.
    let remote_settings_at = match fields
        .get("settingsUpdatedAt")
        .filter(|value| truthy(value))
    {
        Some(_) => parsed("settingsUpdatedAt"),
        None => parsed("createdAt"),
    };
    let edited = from_the_owner || from_an_admin;
    // A time further ahead than a clock may be wrong is no word on the group
    // at all. Unlike a push, which arrives once, the same copy is read again
    // every cycle: taken once and stamped with the moment of its arrival, it
    // would be newer than that stamp again at the next reading, and so would
    // win back whatever the owner changed in between, every time.
    let believable = !runs_ahead_of_clock(remote_settings_at);
    if edited && believable && remote_settings_at > local_settings_at {
        if fields.get("name").is_some_and(truthy) {
            latest.name = copy.name.clone();
        }
        latest.icon = copy.icon.clone();
        latest.description = if fields.get("description").is_some_and(truthy) {
            copy.description.clone()
        } else {
            String::new()
        };
        // What the other member last edited, by what it put on the edit. A
        // value of another kind than text is written as the store would have
        // written it: the group's own moment of creation.
        latest.settings_updated_at = ["settingsUpdatedAt", "updatedAt"]
            .iter()
            .find_map(|key| fields.get(*key).filter(|value| truthy(value)))
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| latest.created_at.clone())
            })
            .unwrap_or_else(|| latest.created_at.clone());
        // A peer on an older version always reports `request`, and an admin's
        // copy may hold a policy older than the owner's choice: who may join
        // is read off the owner's copy alone.
        if from_the_owner {
            if let Some(policy) = fields
                .get("joinPolicy")
                .and_then(Value::as_str)
                .and_then(JoinPolicy::parse)
            {
                latest.join_policy = policy;
            }
        }
        changed = true;
    }
    let owner_name = latest
        .human_of(&latest.owner_peer_id)
        .map(|owner| owner.peer_name.clone());
    if let Some(owner_name) = owner_name {
        if latest.owner_name != owner_name {
            latest.owner_name = owner_name;
        }
    }
    changed
        || latest.messages != before_messages
        || latest.members != before_members
        || latest.delegations != before_delegations
        || latest.owner_name != before_owner_name
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seconds(count: u64) -> Duration {
        Duration::from_secs(count)
    }

    #[test]
    fn a_reading_that_finds_nothing_waits_twice_as_long_next_time_up_to_two_minutes_and_anything_else_puts_it_back(
    ) {
        let mut wait = DEFAULT_SYNC_INTERVAL;
        for expected in [40, 80, 120, 120, 120] {
            wait = next_interval(wait, false);
            assert_eq!(wait, seconds(expected));
        }
        // From wherever the wait had got to.
        for waited in [20, 40, 80, 120] {
            assert_eq!(next_interval(seconds(waited), true), DEFAULT_SYNC_INTERVAL);
        }
        // And never past two minutes, however long it already was.
        assert_eq!(next_interval(seconds(3_600), false), MAX_SYNC_INTERVAL);
        assert_eq!(next_interval(Duration::MAX, false), MAX_SYNC_INTERVAL);
    }

    #[test]
    fn a_group_nobody_can_read_is_said_once_however_many_readings_go_by_and_once_more_when_it_is_read_again(
    ) {
        let mut out_of_step = OutOfStep::default();
        let away = vec![("room".to_string(), "cara: no answer".to_string())];
        assert_eq!(
            out_of_step.after(&away, &[]),
            vec![Said::Lost {
                group: "room".to_string(),
                reason: "cara: no answer".to_string(),
            }]
        );
        // Ten readings in a row, and the log says nothing of the group.
        for _ in 0..10 {
            assert_eq!(out_of_step.after(&away, &[]), vec![]);
        }
        // Read again: said once, and not while it goes on being read.
        assert_eq!(
            out_of_step.after(&[], &["room".to_string()]),
            vec![Said::Found {
                group: "room".to_string()
            }]
        );
        assert_eq!(out_of_step.after(&[], &["room".to_string()]), vec![]);
        // And said again the next time nobody can be read.
        assert!(matches!(
            out_of_step.after(&away, &[])[..],
            [Said::Lost { .. }]
        ));
        // A reason that changed while the group stayed unreadable is not news
        // of the group being read or not.
        let later = vec![("room".to_string(), "cara: connection refused".to_string())];
        assert_eq!(out_of_step.after(&later, &[]), vec![]);
    }

    #[test]
    fn two_groups_are_said_each_on_its_own_and_one_nobody_read_yet_is_not_said_to_be_read_again() {
        let mut out_of_step = OutOfStep::default();
        let lost = |groups: &[&str]| {
            groups
                .iter()
                .map(|group| (group.to_string(), "why".to_string()))
                .collect::<Vec<_>>()
        };
        let read = |groups: &[&str]| {
            groups
                .iter()
                .map(|group| group.to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            out_of_step.after(&lost(&["one", "two"]), &read(&["three"])),
            vec![
                Said::Lost {
                    group: "one".to_string(),
                    reason: "why".to_string()
                },
                Said::Lost {
                    group: "two".to_string(),
                    reason: "why".to_string()
                },
            ]
        );
        assert_eq!(
            out_of_step.after(&lost(&["two"]), &read(&["one"])),
            vec![Said::Found {
                group: "one".to_string()
            }]
        );
    }

    #[test]
    fn what_came_of_a_reading_says_whether_to_read_again_soon() {
        // Nothing found anywhere, and everything as it was.
        let mut cycle = Cycle::default();
        cycle.note("one", Ok(Read::Still));
        cycle.note("two", Ok(Read::Still));
        assert!(cycle.quiet());

        // Something merged in one group is a reason.
        cycle.note("one", Ok(Read::Changed));
        assert!(!cycle.quiet());

        // A group nobody could be read from is a reason, and the group is not
        // said to have been read.
        let mut cycle = Cycle::default();
        cycle.note(
            "one",
            Err(SyncFailure::Unreadable(vec![(
                "cara".to_string(),
                "no answer".to_string(),
            )])),
        );
        assert!(!cycle.quiet());
        assert_eq!(cycle.lost.len(), 1);
        assert!(cycle.read.is_empty());

        // What could not be written down is a reason too.
        let mut cycle = Cycle::default();
        cycle.note(
            "one",
            Err(SyncFailure::Write(GroupError::io(std::io::Error::other(
                "disk full",
            )))),
        );
        assert!(!cycle.quiet());
        assert_eq!(cycle.unwritten.len(), 1);

        // A group being read already says nothing either way.
        let mut cycle = Cycle::default();
        cycle.note("one", Ok(Read::Already));
        assert!(cycle.quiet());
        assert!(cycle.read.is_empty());
        assert!(cycle.lost.is_empty());
    }

    #[test]
    fn a_write_brings_the_next_reading_back_to_twenty_seconds_at_the_latest_and_tells_the_sleeper_once(
    ) {
        let start = seconds(1_000);
        let mut pace = Pace::new();
        pace.starts(start);
        assert_eq!(pace.interval, DEFAULT_SYNC_INTERVAL);
        assert!(
            !pace.sooner(start + seconds(5)),
            "already the shortest wait"
        );

        // Three readings that find nothing.
        pace.has_read(start + seconds(20), false);
        pace.has_read(start + seconds(60), false);
        pace.has_read(start + seconds(140), false);
        assert_eq!(pace.interval, MAX_SYNC_INTERVAL);

        // Something written down a minute after that reading: the next is
        // twenty seconds after the write, not two minutes after the reading.
        assert!(pace.sooner(start + seconds(200)));
        assert_eq!(pace.interval, DEFAULT_SYNC_INTERVAL);
        assert!(!pace.overdue(start + seconds(220)));
        assert!(pace.overdue(start + seconds(221)));

        // Written down again a second later, with the wait already twenty
        // seconds and nothing sleeping: the next stays where it is, and no
        // one is told.
        assert!(
            !pace.sooner(start + seconds(201)),
            "told the first time only"
        );
        assert!(!pace.overdue(start + seconds(220)));
        assert!(pace.overdue(start + seconds(221)));

        // The reading comes when the write set it, and finds nothing: the
        // wait grows from the shortest again, not from where it had got to.
        pace.has_read(start + seconds(221), false);
        assert_eq!(pace.interval, seconds(40));
        assert!(
            !pace.came_due(start + seconds(261)),
            "on time, to the margin"
        );
        assert!(pace.came_due(start + seconds(272)));
    }

    #[test]
    fn an_instance_whose_clock_went_on_while_its_timer_stood_still_is_taken_to_be_just_back() {
        let start = seconds(1_000);
        let mut pace = Pace::new();
        pace.starts(start);

        // A reading that comes a little late is a reading that comes on
        // time: the next was meant forty seconds after the last, and this one
        // is nine late.
        pace.has_read(start + seconds(20), false);
        assert_eq!(pace.interval, seconds(40));
        assert!(!pace.came_due(start + seconds(60 + 9)));

        // One that comes more than ten seconds later than it was meant to
        // finds the instance was away, and it would with the shortest wait
        // too.
        assert!(pace.came_due(start + seconds(60 + 11)));

        // The longest wait, and the same margin over it.
        pace.has_read(start + seconds(71), false);
        pace.has_read(start + seconds(151), false);
        assert_eq!(pace.interval, MAX_SYNC_INTERVAL);
        assert!(!pace.came_due(start + seconds(151 + 120)));
        assert!(pace.came_due(start + seconds(151 + 120 + 11)));

        // A reading that took long says nothing about the instance having
        // been away: the clock is taken from when it was over, not from when
        // it was due. This one took ten minutes, two minutes being the wait.
        let over = start + seconds(151 + 120 + 11 + 600);
        pace.has_read(over, false);
        assert_eq!(pace.interval, MAX_SYNC_INTERVAL, "and nothing was found");
        assert!(!pace.came_due(over + seconds(120)));

        // Away, and then read again: the wait is the shortest whatever that
        // reading finds.
        pace.has_read(over + seconds(3_600), true);
        assert_eq!(pace.interval, DEFAULT_SYNC_INTERVAL);
    }

    #[test]
    fn a_reading_is_overdue_only_after_the_instance_was_away() {
        let start = seconds(1_000);
        let mut pace = Pace::new();
        pace.starts(start);
        assert!(!pace.overdue(start + seconds(20)));
        // As a test makes it, with the clock standing still: an hour after
        // the reading written down here.
        pace.suspended_for(seconds(3_600));
        assert!(pace.overdue(start + seconds(20)));
        assert!(pace.came_due(start + seconds(20)));
    }
}
