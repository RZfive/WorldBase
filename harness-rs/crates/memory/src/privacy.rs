//! Only a random key per local conversation is persisted alongside the opt-in flag.
//! History and reversible values never become workspace memory or settings.

use super::Store;
use anyhow::Result;
use rusqlite::OptionalExtension;
use serde_json::Value;
use worldbase_privacy::{Redactor, Restorer};

/// Used by both the workspace queue and standalone embedding clients.
pub(super) fn mask_embedding_batch(
    inputs: &mut [String],
    known: Vec<(String, String)>,
) -> Result<Redactor> {
    let mut mask = Redactor::default();
    for text in inputs.iter_mut() {
        let unresolved = worldbase_privacy::has_unresolved_mask(text);
        mask.payload(text);
        if unresolved {
            // An old chat alias has no meaning outside that request.
            *text = "[REDACTED]".into();
        }
    }
    // Literal matching is bounded. A partial second pass could expose
    // unlabeled copies in a different provider batch. Fail before I/O.
    use worldbase_privacy::history::{MAX_ENTRIES, MAX_VALUE_BYTES};
    let mut count = 0;
    for (field, value, _) in mask.hits() {
        if matches!(field, "password" | "token" | "apiKey" | "privateKey") {
            count += 1;
            anyhow::ensure!(
                count <= MAX_ENTRIES && value.len() <= MAX_VALUE_BYTES,
                "embedding exceeds local credential protection limits"
            );
        }
    }
    if mask.begin_literal_pass(known) {
        for text in inputs.iter_mut() {
            mask.payload(text);
        }
    }
    Ok(mask)
}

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

    /// Vectors have no reversible response. Always mask the outbound copy
    /// with type labels, independent of the chat redaction switch. This also
    /// keeps the vector space stable when chat settings or sessions change.
    pub fn protect_embedding_inputs(&self, inputs: &mut [String]) -> Result<Vec<bool>> {
        self.mask_embedding_inputs(inputs, true)
    }

    /// Local classifier only. Never add local-only lookups to the recent
    /// outbound redactions list.
    pub fn inspect_embedding_inputs(&self, inputs: &mut [String]) -> Result<Vec<bool>> {
        self.mask_embedding_inputs(inputs, false)
    }

    fn mask_embedding_inputs(&self, inputs: &mut [String], outbound: bool) -> Result<Vec<bool>> {
        let mut history = self.redactions.lock().unwrap();
        let record = outbound && self.redaction_enabled()?;
        let mask = mask_embedding_batch(inputs, history.known_secrets())?;
        if record && mask.changed() {
            history.record("embedding", &super::now_ts(), mask.hits());
        }
        Ok(inputs
            .iter()
            .map(|text| worldbase_privacy::has_unresolved_mask(text))
            .collect())
    }

    /// Visit outbound text first for labeled credentials and common patterns,
    /// then for unlabeled copies of the same secrets. The visitor must only
    /// modify request copies. Never hold the history lock during network I/O.
    pub fn redact_outbound(
        &self,
        source: &str,
        visit: impl FnMut(&mut Redactor) -> Result<()>,
    ) -> Result<Option<Restorer>> {
        self.redact_request(source, None, visit)
    }

    // The key lives in an internal table outside settings / IPC and is
    // removed with the conversation. Never store original-to-tag mappings.
    fn conversation_key(&self, session: &str) -> Result<Option<uuid::Uuid>> {
        let conn = self.conn.lock().unwrap();
        let read = || {
            conn.query_row(
                "SELECT secret FROM conversation_redaction_keys WHERE conversation_id = ?1",
                [session],
                |row| row.get::<_, [u8; 16]>(0),
            )
            .optional()
        };
        if let Some(bytes) = read()? {
            return Ok(Some(uuid::Uuid::from_bytes(bytes)));
        }
        // Concurrent first requests may originate from different processes.
        // Always use the winning key. Do not create phantom conversations
        // for transient helper sessions.
        conn.execute(
            "INSERT OR IGNORE INTO conversation_redaction_keys (conversation_id, secret)
             SELECT id, ?2 FROM conversations WHERE id = ?1",
            rusqlite::params![session, uuid::Uuid::new_v4().as_bytes().as_slice()],
        )?;
        Ok(read()?.map(uuid::Uuid::from_bytes))
    }

    pub fn redact_chat(
        &self,
        run_key: &uuid::Uuid,
        session: Option<&str>,
        visit: impl FnMut(&mut Redactor) -> Result<()>,
    ) -> Result<Option<Restorer>> {
        let scope = session
            .filter(|id| !id.trim().is_empty())
            .map(|id| (run_key, id));
        self.redact_request("chat", scope, visit)
    }

    fn redact_request(
        &self,
        source: &str,
        scope: Option<(&uuid::Uuid, &str)>,
        mut visit: impl FnMut(&mut Redactor) -> Result<()>,
    ) -> Result<Option<Restorer>> {
        let mut history = self.redactions.lock().unwrap();
        if !self.redaction_enabled()? {
            return Ok(None);
        }
        let mut mask = if let Some((run_key, session)) = scope {
            let key = self.conversation_key(session)?;
            Redactor::for_session(key.as_ref().unwrap_or(run_key), session)
        } else if source == "chat" {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aliases_survive_restart_and_reordering_but_not_conversation_deletion() {
        let dir = std::env::temp_dir().join(format!("wb-alias-{}", uuid::Uuid::new_v4()));
        let path = dir.join("app.sqlite");
        let alias = |store: &Store, reorder: bool| {
            let mut text = "person@example.com".to_owned();
            let mut extra = "first@example.com".to_owned();
            let restorer = store
                .redact_chat(&uuid::Uuid::new_v4(), Some("a"), |mask| {
                    if reorder {
                        mask.mask(&mut extra);
                    }
                    mask.mask(&mut text);
                    Ok(())
                })
                .unwrap()
                .unwrap();
            assert!(text.starts_with("[WB_email_"));
            assert_eq!(restorer.restore(&text), "person@example.com");
            text
        };
        let first = {
            let store = Store::open(&path).unwrap();
            store
                .set_setting(worldbase_privacy::SETTING, &serde_json::json!(true))
                .unwrap();
            store.ensure_conversation("a", "fixture", None).unwrap();
            alias(&store, false)
        };
        let store = Store::open(&path).unwrap();
        assert_eq!(store.recent_redactions(), serde_json::json!([]));
        assert_eq!(first, alias(&store, true));
        store.delete_conversation("a").unwrap();
        store.ensure_conversation("a", "fresh", None).unwrap();
        assert_ne!(first, alias(&store, false));
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
