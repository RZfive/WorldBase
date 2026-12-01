//! Telling the host that something changed, without telling it two hundred
//! times in a second.
//!
//! Every change used to be one notification. That is right for one person
//! typing, and wrong for the moment a discovery sweep lands: fifty peers'
//! lists read at once, or a group merged with two thousand messages, were
//! fifty changes or more in the same instant, each of which made the window
//! read its whole state again.
//!
//! So changes made close together are told as one. What the one says is
//! chosen so that the window and the host do just what they would have done
//! hearing them all:
//!
//! - a change that names a group is told once for that group, and groups are
//!   never folded into one another, because the window refreshes the chat it
//!   has open by that id;
//! - of the changes folded together for one group, a catalog action is named
//!   in preference to any other, and the last of those rather than the first,
//!   because the catalog is only read again for those;
//! - after a group has gone, nothing else about it is worth saying: the host
//!   lets go of what it ran for the group on exactly those two actions;
//! - changes that name no group are told once, in the same way.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value};
use worldbase_lan::bridge::event;

use super::{spawn, Shared};
use crate::messages::{CATALOG_ACTIONS, GROUP_GONE_ACTIONS};

/// How long changes are gathered for before they are told. Short enough that
/// the window never sees a change noticeably late.
pub(crate) const WINDOW: Duration = Duration::from_millis(100);

/// What has changed and not been told yet, and whether somebody is telling
/// it. All of it is under the state lock; nothing here waits.
#[derive(Debug, Default)]
pub(crate) struct Changes {
    /// `(group, action)` in the order first recorded. A group is `None` for a
    /// change that names none.
    pending: Vec<(Option<String>, String)>,
    /// When the changes being gathered are told, if they are being gathered.
    window_closes_at: Option<tokio::time::Instant>,
    /// Whether a task is telling, or about to tell. Only one at a time, so
    /// that the host is not told the same change twice.
    telling: bool,
}

impl Changes {
    /// Records a change. Returns whether the caller has to be the one to
    /// tell it: the first change after a quiet moment opens a window, and
    /// whoever tells closes it.
    fn record(&mut self, group_id: Option<String>, action: &str) -> bool {
        if !self
            .pending
            .iter()
            .any(|(group, recorded)| *group == group_id && recorded == action)
        {
            self.pending.push((group_id, action.to_string()));
        }
        if self.window_closes_at.is_some() || self.telling {
            return false;
        }
        self.window_closes_at = Some(tokio::time::Instant::now() + WINDOW);
        true
    }

    /// The changes that were being gathered, from the moment they are told.
    fn take_gathered(&mut self) -> Vec<(Option<String>, String)> {
        self.window_closes_at = None;
        self.telling = true;
        std::mem::take(&mut self.pending)
    }

    /// The telling is done. Returns whether nothing is left, in which case
    /// nobody is telling; otherwise a window is opened for what came in
    /// meanwhile, and the same task goes on to tell it.
    fn told(&mut self) -> bool {
        self.telling = false;
        if self.pending.is_empty() {
            return true;
        }
        self.window_closes_at = Some(tokio::time::Instant::now() + WINDOW);
        false
    }

    /// Forgets that anybody is telling. Only for a task that never ran.
    fn release(&mut self) {
        self.window_closes_at = None;
        self.telling = false;
    }
}

impl Shared {
    /// Something changed. The host is told in [`WINDOW`] at the earliest,
    /// together with whatever else changes by then.
    pub(crate) fn emit(self: &Arc<Self>, action: &str, group_id: Option<&str>) {
        let telling =
            self.with_state(|state| state.changes.record(group_id.map(str::to_string), action));
        if !telling {
            return;
        }
        if spawn(Arc::clone(self).tell_changes()).is_none() {
            // Nothing will tell these unless the next change finds the way
            // clear, so it is left clear.
            self.with_state(|state| state.changes.release());
        }
    }

    /// The one task that tells the host, for as long as there is something to.
    async fn tell_changes(self: Arc<Self>) {
        // Whatever stops this task, the next change must find nobody telling.
        let _release = Release(Arc::clone(&self));
        loop {
            let until = self.with_state(|state| {
                state
                    .changes
                    .window_closes_at
                    .unwrap_or_else(tokio::time::Instant::now)
            });
            tokio::time::sleep_until(until).await;
            let gathered = self.with_state(|state| state.changes.take_gathered());
            for (action, group_id) in folded(gathered) {
                let mut payload = Map::new();
                payload.insert("action".to_string(), Value::String(action));
                match group_id {
                    Some(id) => payload.insert("groupId".to_string(), Value::String(id)),
                    None => None,
                };
                self.host
                    .notify(event::GROUPS_CHANGED, Value::Object(payload))
                    .await;
            }
            if self.with_state(|state| state.changes.told()) {
                return;
            }
        }
    }
}

/// Sets the flags back should the telling task be stopped part way.
struct Release(Arc<Shared>);

impl Drop for Release {
    fn drop(&mut self) {
        self.0.with_state(|state| state.changes.release());
    }
}

/// Many changes, few notifications: see the module.
pub(crate) fn folded(gathered: Vec<(Option<String>, String)>) -> Vec<(String, Option<String>)> {
    // `(group, every action recorded for it)`, in the order first recorded.
    let mut order: Vec<Option<String>> = Vec::new();
    let mut actions: Vec<Vec<String>> = Vec::new();
    for (group_id, action) in gathered {
        let position = match order.iter().position(|group| *group == group_id) {
            Some(position) => position,
            None => {
                order.push(group_id);
                actions.push(Vec::new());
                actions.len() - 1
            }
        };
        actions[position].push(action);
    }
    order
        .into_iter()
        .zip(actions)
        .map(|(group_id, actions)| (the_action(&actions), group_id))
        .collect()
}

/// The one action that stands for several, see the module.
fn the_action(actions: &[String]) -> String {
    let last_matching = |names: &[&str]| {
        actions
            .iter()
            .rev()
            .find(|action| names.contains(&action.as_str()))
            .cloned()
    };
    last_matching(&GROUP_GONE_ACTIONS)
        .or_else(|| last_matching(&CATALOG_ACTIONS))
        .or_else(|| actions.last().cloned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a window gathered: `(group, action)`, the group left empty for a
    /// change that names none.
    fn gathered(changes: &[(&str, &str)]) -> Vec<(Option<String>, String)> {
        changes
            .iter()
            .map(|(group, action)| {
                (
                    (!group.is_empty()).then(|| group.to_string()),
                    action.to_string(),
                )
            })
            .collect()
    }

    #[test]
    fn fifty_lists_read_at_once_are_one_change_that_names_no_group() {
        let told = folded(gathered(&vec![("", "discovery"); 50]));
        assert_eq!(told, vec![("discovery".to_string(), None)]);
    }

    #[test]
    fn a_group_is_told_once_however_much_changed_in_it_and_no_two_groups_are_told_as_one() {
        let mut window = vec![
            (None, "discovery".to_string()),
            (None, "identity".to_string()),
        ];
        // One group with the two thousand messages of a snapshot landing on it.
        window.extend(
            (0..2_000).map(|_| (Some("room-1".to_string()), "message-received".to_string())),
        );
        for written in 2..=12 {
            window.push((
                Some(format!("room-{written}")),
                "message-received".to_string(),
            ));
        }
        let told = folded(window);
        let mut groups: Vec<Option<String>> = told.iter().map(|(_, group)| group.clone()).collect();
        groups.sort();
        let mut every_room: Vec<Option<String>> = (1..=12)
            .map(|written| Some(format!("room-{written}")))
            .collect();
        every_room.sort();
        // Twelve rooms, and the changes that name no group as one.
        assert_eq!(groups.len(), 13, "{told:?}");
        assert_eq!(groups[1..], every_room, "each room once: {told:?}");
        // In the order first recorded. Of those that name no group the one
        // the catalog is read again for stands for the rest, whichever came
        // last.
        assert_eq!(told[0], ("identity".to_string(), None));
        assert!(told[1..]
            .iter()
            .all(|(action, group)| action == "message-received" && group.is_some()));
        let both_ways = |changes: &[(&str, &str)]| folded(gathered(changes));
        assert_eq!(
            both_ways(&[("", "identity"), ("", "discovery")]),
            vec![("identity".to_string(), None)]
        );
        assert_eq!(
            both_ways(&[("", "discovery"), ("", "identity")]),
            vec![("identity".to_string(), None)]
        );
    }

    #[test]
    fn of_what_changed_in_one_group_the_last_catalog_action_is_named_and_another_only_where_there_is_none(
    ) {
        for (actions, told) in [
            (vec!["message-received", "member-updated"], "member-updated"),
            // A catalog action is named whichever came last.
            (vec!["member-updated", "message-received"], "member-updated"),
            (
                vec!["message-received", "mentioned", "message-received"],
                "mentioned",
            ),
            (
                vec![
                    "group-updated",
                    "member-added",
                    "delegation-received",
                    "message-received",
                ],
                "delegation-received",
            ),
            (
                vec![
                    "message-received",
                    "delegation-decided",
                    "delegation-running",
                    "delegation-completed",
                ],
                "delegation-completed",
            ),
            // After a group has gone, nothing else about it is worth saying.
            (
                vec!["message-received", "group-deleted", "member-removed"],
                "group-deleted",
            ),
            (
                vec!["group-deleted", "message-received", "group-left"],
                "group-left",
            ),
        ] {
            let window = actions
                .iter()
                .map(|action| (Some("room".to_string()), action.to_string()))
                .collect();
            assert_eq!(
                folded(window),
                vec![(told.to_string(), Some("room".to_string()))],
                "{actions:?}"
            );
        }
    }

    #[test]
    fn nothing_gathered_is_told_as_nothing() {
        assert!(folded(Vec::new()).is_empty());
        assert_eq!(
            folded(vec![(None, "discovery".to_string())]),
            vec![("discovery".to_string(), None)]
        );
    }

    #[test]
    fn the_first_change_after_a_quiet_moment_opens_a_window_and_what_comes_in_while_it_is_told_waits_for_the_telling(
    ) {
        let mut changes = Changes::default();
        assert!(
            changes.record(Some("room".to_string()), "group-updated"),
            "the first change is told by whoever made it"
        );
        assert!(
            !changes.record(None, "discovery"),
            "the next are told with it"
        );
        assert!(
            !changes.record(Some("room".to_string()), "group-updated"),
            "and the same change is kept once"
        );
        assert_eq!(
            changes.take_gathered(),
            vec![
                (Some("room".to_string()), "group-updated".to_string()),
                (None, "discovery".to_string()),
            ]
        );
        assert!(
            !changes.record(None, "identity"),
            "while the telling is on, nobody opens a window"
        );
        assert!(
            !changes.told(),
            "something came in meanwhile, so the telling goes on"
        );
        assert!(!changes.record(None, "identity"));
        assert_eq!(
            changes.take_gathered(),
            vec![(None, "identity".to_string())]
        );
        assert!(changes.told(), "nothing left: nobody is telling");
        assert!(
            changes.record(None, "discovery"),
            "so the next change is told by whoever made it"
        );
    }
}
