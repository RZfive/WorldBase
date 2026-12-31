//! A phone ticket is spent in memory before entering the host. Keep only
//! enough data to answer a later read, never a replayable command. Browser
//! controls have a separate short-lived session and do not touch the disk.
use super::{handle, util, Session, Status};
use crate::channel::{storage, task_link::project_scope};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use uuid::Uuid;

pub(super) struct Journal {
    root: PathBuf,
    scope: String,
}

impl Journal {
    fn path(&self, ticket: Uuid) -> PathBuf {
        self.root.join(project_scope(&format!(
            "chat-receipt-v1:{}:{ticket}",
            self.scope
        )))
    }
}

// Never serialize this structure over the network. The local conversation
// id is used to reconstruct the opaque handle after a restart. It does not
// grant access to the conversation: reads still enforce the current project.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    id: Option<String>,
    outcome: Outcome,
}

#[derive(Clone, Serialize, Deserialize)]
enum Outcome {
    Pending,
    Rejected,
    Accepted(Option<Status>),
    Unknown,
}

impl Session {
    pub(in super::super) fn phone(root: &Path, scope: String) -> io::Result<Self> {
        // Keep the projection stable for precisely one grant. This seed
        // cannot reactivate the grant or mint a command ticket. Both file
        // types use the existing per-account receipt cleanup policy.
        let path = root.join(project_scope(&format!("chat-projection-v1:{scope}")));
        let seed = match storage::read(&path) {
            Ok(bytes) => Uuid::from_slice(&bytes).map_err(io::Error::other)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let seed = Uuid::new_v4();
                storage::write_private(&path, seed.as_bytes())?;
                seed
            }
            Err(e) => return Err(e),
        };
        Ok(Self {
            key: hmac::Key::new(hmac::HMAC_SHA256, seed.as_bytes()),
            state: Mutex::default(),
            journal: Some(Journal {
                root: root.to_owned(),
                scope,
            }),
        })
    }

    pub(super) fn begin(&self, ticket: Uuid, id: Option<String>) -> Result<InFlight<'_>, u16> {
        let pending = Record {
            id,
            outcome: Outcome::Pending,
        };
        if let Some(journal) = &self.journal {
            let path = journal.path(ticket);
            // A stale or unreadable receipt must never be overwritten by
            // another dispatch. There is one writer per native control slot.
            if path.try_exists().map_err(|_| 503u16)? {
                return Err(409);
            }
            storage::write_private(&path, &serde_json::to_vec(&pending).map_err(|_| 503u16)?)
                .map_err(|_| 503u16)?;
        }
        let mut state = util::lock(&self.state);
        if state.receipts.len() >= 128 {
            state.receipts.pop_front();
        }
        state.receipts.push_back((ticket, pending.clone()));
        Ok(InFlight {
            session: self,
            ticket,
            record: Record {
                outcome: Outcome::Unknown,
                ..pending
            },
        })
    }

    pub(super) fn receipt(&self, ticket: Uuid) -> Value {
        let cached = util::lock(&self.state)
            .receipts
            .iter()
            .rev()
            .find(|(id, _)| *id == ticket)
            .map(|(_, record)| record.clone());
        let saved = cached.or_else(|| {
            let bytes = storage::read(&self.journal.as_ref()?.path(ticket)).ok()?;
            serde_json::from_slice::<Record>(&bytes).ok()
        });
        let Some(record) = saved else {
            return json!({"status":"unknown"});
        };
        let thread = match record.id {
            Some(id) if super::valid_id(&id) => {
                let thread = handle(&self.key, json!(["thread", id]));
                util::lock(&self.state).ids.insert(thread.clone(), id);
                Some(thread)
            }
            Some(_) => return json!({"status":"unknown"}),
            None => None,
        };
        match (record.outcome, thread) {
            (Outcome::Pending, _) => json!({"status":"pending"}),
            (Outcome::Rejected, _) => json!({"status":"rejected"}),
            (Outcome::Accepted(Some(status)), Some(thread)) => {
                json!({"status":"accepted","chat":{"threadId":thread,"status":status}})
            }
            (Outcome::Accepted(None), _) => json!({"status":"accepted"}),
            _ => json!({"status":"unknown"}),
        }
    }
}

pub(super) struct InFlight<'a> {
    session: &'a Session,
    ticket: Uuid,
    record: Record,
}

impl InFlight<'_> {
    pub(super) fn reject(&mut self) {
        self.record.outcome = Outcome::Rejected
    }
    pub(super) fn dispatch(&mut self) {
        self.record.outcome = Outcome::Unknown
    }
    pub(super) fn accept_chat(&mut self, id: String, status: Status) {
        self.record.id = Some(id);
        self.record.outcome = Outcome::Accepted(Some(status));
    }
    pub(super) fn accept_interrupt(&mut self) {
        self.record.outcome = Outcome::Accepted(None)
    }
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        // A process exit or failed final rename leaves the durable 'pending'
        // marker intact. Never report rejection for an ambiguous host result.
        if let Some(journal) = &self.session.journal {
            if let Ok(bytes) = serde_json::to_vec(&self.record) {
                if storage::write_private(&journal.path(self.ticket), &bytes).is_err() {
                    tracing::warn!("Could not finalize phone chat receipt");
                }
            }
        }
        let mut state = util::lock(&self.session.state);
        if let Some((_, receipt)) = state
            .receipts
            .iter_mut()
            .rev()
            .find(|(id, _)| *id == self.ticket)
        {
            *receipt = self.record.clone();
        }
    }
}
