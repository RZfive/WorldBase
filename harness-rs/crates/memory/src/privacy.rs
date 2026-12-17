//! Redaction is scoped to a local Store. SQLite holds only the opt-in flag.
//! History and reversible values never become workspace memory or settings.

use super::Store;
use anyhow::Result;
use rusqlite::OptionalExtension;
use serde_json::Value;
use worldbase_privacy::{Redactor, Restorer};

impl Store {
    /// Redaction is off until explicitly enabled. Never send cleartext on a database or
    /// decoding error, including a malformed row left by a different client.
    pub fn redaction_enabled(&self) -> Result<bool> {
        let raw: Option<String> = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [worldbase_privacy::SETTING],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or(false))
    }

    /// Visit outbound text first for labeled credentials and common patterns,
    /// then for unlabeled copies of the same secrets. The visitor must only
    /// modify request copies. Never hold the history lock during network I/O.
    pub fn redact_outbound(
        &self,
        source: &str,
        mut visit: impl FnMut(&mut Redactor) -> Result<()>,
    ) -> Result<Option<Restorer>> {
        let mut history = self.redactions.lock().unwrap();
        if !self.redaction_enabled()? {
            return Ok(None);
        }
        let mut mask = if source == "chat" {
            Redactor::for_chat()
        } else {
            Redactor::default()
        };
        visit(&mut mask)?;
        if mask.begin_literal_pass(history.known_secrets()) {
            visit(&mut mask)?;
        }
        if mask.changed() {
            history.record(source, &super::now_ts(), mask.hits());
        }
        Ok(mask.into_restorer())
    }

    pub fn recent_redactions(&self) -> Value {
        self.redactions.lock().unwrap().list()
    }

    pub fn reveal_redaction(&self, id: &str) -> Option<String> {
        self.redactions
            .lock()
            .unwrap()
            .reveal(id)
            .map(str::to_owned)
    }

    pub fn clear_redactions(&self) {
        self.redactions.lock().unwrap().clear();
    }
}
