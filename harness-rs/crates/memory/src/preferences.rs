//! One local policy per memory database. Agent policy and per-turn choices
//! can only narrow it. A separate read on each operation lets another
//! frontend pause learning even while a run is in progress.
use crate::{device::DeviceStatus, Store};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};
use worldbase_protocol::types::MemoryMode;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchMode {
    /// Use the configured provider, if any. Existing installations keep
    /// their configuration until the user explicitly selects another mode.
    Configured,
    /// No provider calls, even when files are missing or unusable.
    Device,
    Lexical,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPreferences {
    pub use_memory: bool,
    pub update_memory: bool,
    pub learn_workflows: bool,
    /// Independent of long-term facts. Upgrading never silently authorizes
    /// a terminal run to search other chats.
    pub cli_history: bool,
    /// Only closed categories of presentation may transfer. No retroactive
    /// grant for signals learned before this was enabled.
    pub portable_style: bool,
    pub search_mode: SearchMode,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryPreferencesUpdate {
    use_memory: Option<bool>,
    update_memory: Option<bool>,
    learn_workflows: Option<bool>,
    cli_history: Option<bool>,
    portable_style: Option<bool>,
    dismiss_reflection: Option<String>,
    clear_reflections: Option<bool>,
    search_mode: Option<SearchMode>,
    device_action: Option<DeviceAction>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum DeviceAction {
    Install,
    Cancel,
    Remove,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySettings {
    #[serde(flatten)]
    preferences: MemoryPreferences,
    device: DeviceStatus,
    reflections: Vec<crate::reflection::Reflection>,
}

pub(super) fn migrate(connection: &Connection) -> Result<()> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS memory_preferences (
         id INTEGER PRIMARY KEY CHECK(id=1),
         use_memory INTEGER NOT NULL DEFAULT 1,
         update_memory INTEGER NOT NULL DEFAULT 1,
         learn_workflows INTEGER NOT NULL DEFAULT 1,
         cli_history INTEGER NOT NULL DEFAULT 0,
         portable_style INTEGER NOT NULL DEFAULT 0,
         search_mode TEXT NOT NULL DEFAULT 'configured'
         CHECK(search_mode IN ('configured','device','lexical')));
         INSERT OR IGNORE INTO memory_preferences(id) VALUES(1);",
    )?;
    for column in ["cli_history", "portable_style"] {
        let has_grant = || -> rusqlite::Result<bool> {
            connection.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('memory_preferences') WHERE name=?1)", [column], |r| r.get(0))
        };
        if !has_grant()? {
            // Another process can finish the same migration while we wait.
            if let Err(e) = connection.execute(
                &format!(
                    "ALTER TABLE memory_preferences ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0"
                ),
                [],
            ) {
                if !has_grant()? {
                    return Err(e.into());
                }
            }
        }
    }
    Ok(())
}

pub(super) fn mode_name(mode: MemoryMode) -> Result<&'static str> {
    Ok(match mode {
        MemoryMode::Normal => "normal",
        MemoryMode::ReadOnly => "readOnly",
        MemoryMode::Off => "off",
        MemoryMode::WriteOnly => anyhow::bail!("invalid conversation mode"),
    })
}

impl Store {
    /// This lives on the conversation itself so catalog reconciliation,
    /// renaming and reopen cannot reset the user's choice. Opted-out threads
    /// remain visible to their owner, but are excluded from other chats.
    pub fn conversation_memory(&self, id: &str, update: Option<MemoryMode>) -> Result<MemoryMode> {
        self.set_conversation_memory(id, update, false)
    }

    /// Never reopen a disabled conversation while restricting its mode.
    pub fn restrict_conversation_memory(&self, id: &str, limit: MemoryMode) -> Result<MemoryMode> {
        self.set_conversation_memory(id, Some(limit), true)
    }

    fn set_conversation_memory(
        &self,
        id: &str,
        update: Option<MemoryMode>,
        narrow: bool,
    ) -> Result<MemoryMode> {
        let mut conn = self.conn.lock().unwrap();
        if let Some(mode) = update {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let mode = if narrow {
                let old: String = tx.query_row(
                    "SELECT memory_mode FROM conversations WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )?;
                mode.narrow(
                    matches!(old.as_str(), "normal" | "readOnly"),
                    old == "normal",
                )
            } else {
                mode
            };
            let name = mode_name(mode)?;
            ensure!(
                tx.execute(
                    "UPDATE conversations SET memory_mode=?1 WHERE id=?2",
                    params![name, id]
                )? == 1,
                "conversation not found"
            );
            let linked = crate::cli_memory::link_mode(&tx, id, name)?;
            tx.commit()?;
            drop(conn);
            if mode != MemoryMode::Normal {
                self.forget_reflection_source(id)?;
                self.clear_prompt_receipt(id);
                if let Some(other) = linked {
                    self.clear_prompt_receipt(&other);
                    self.forget_reflection_source(&other)?;
                }
            }
            return Ok(mode);
        }
        Ok(conn
            .query_row(
                "SELECT memory_mode FROM conversations WHERE id=?1",
                [id],
                |row| {
                    Ok(match row.get::<_, String>(0)?.as_str() {
                        "normal" => MemoryMode::Normal,
                        "readOnly" => MemoryMode::ReadOnly,
                        _ => MemoryMode::Off,
                    })
                },
            )
            .optional()?
            .unwrap_or_default())
    }

    pub fn memory_preferences(&self) -> Result<MemoryPreferences> {
        let db = self.memory_conn.lock().unwrap();
        let mut statement = db.prepare_cached(
            "SELECT use_memory, update_memory, learn_workflows, search_mode, cli_history, portable_style
             FROM memory_preferences WHERE id=1",
        )?;
        let result = statement.query_row([], |r| {
            Ok(MemoryPreferences {
                use_memory: r.get(0)?,
                update_memory: r.get(1)?,
                learn_workflows: r.get(2)?,
                cli_history: r.get(4)?,
                portable_style: r.get(5)?,
                search_mode: match r.get::<_, String>(3)?.as_str() {
                    "device" => SearchMode::Device,
                    "configured" => SearchMode::Configured,
                    _ => SearchMode::Lexical,
                },
            })
        })?;
        Ok(result)
    }

    /// Recheck persisted policy after queuing a turn or crossing an await.
    /// Only narrow a run's initial grants, never create new ones.
    pub fn live_memory_mode(&self, id: Option<&str>) -> MemoryMode {
        let Ok(settings) = self.memory_preferences() else {
            return MemoryMode::Off;
        };
        let thread = match id {
            None => MemoryMode::Normal,
            Some(id) => self
                .conversation_memory(id, None)
                .unwrap_or(MemoryMode::Off),
        };
        thread.narrow(settings.use_memory, settings.update_memory)
    }

    pub fn allows_history(&self, context: &worldbase_protocol::types::ChatRunContext) -> bool {
        context.cross_conversation_recall
            && (!context.require_cli_history
                || self
                    .memory_preferences()
                    .is_ok_and(|p| p.cli_history && p.use_memory))
    }

    pub fn can_use_memory(&self) -> bool {
        self.memory_preferences().is_ok_and(|p| p.use_memory)
    }
    pub fn can_update_memory(&self) -> bool {
        self.memory_preferences().is_ok_and(|p| p.update_memory)
    }
    pub fn configured_embeddings_allowed(&self) -> bool {
        self.memory_preferences()
            .is_ok_and(|p| p.use_memory && p.search_mode == SearchMode::Configured)
    }

    /// Only the host settings RPC can call this. No user-provided path,
    /// model repository, endpoint, credential or download URL is accepted.
    pub fn memory_settings(
        self: &Arc<Self>,
        update: MemoryPreferencesUpdate,
    ) -> Result<MemorySettings> {
        let MemoryPreferencesUpdate {
            use_memory,
            update_memory,
            learn_workflows,
            cli_history,
            portable_style,
            dismiss_reflection,
            clear_reflections,
            search_mode,
            device_action,
        } = update;
        ensure!(
            search_mode.is_none() || device_action.is_none(),
            "choose a search mode or a model action"
        );
        if device_action.is_some() {
            self.device_directory()?;
        }
        let mode = match device_action {
            Some(DeviceAction::Install) => Some(SearchMode::Device),
            Some(DeviceAction::Remove | DeviceAction::Cancel) => Some(SearchMode::Lexical),
            None => search_mode,
        };
        if mode.is_some()
            || use_memory.is_some()
            || update_memory.is_some()
            || learn_workflows.is_some()
            || cli_history.is_some()
            || portable_style.is_some()
            || dismiss_reflection.is_some()
            || clear_reflections == Some(true)
        {
            let name = mode.map(|m| match m {
                SearchMode::Configured => "configured",
                SearchMode::Device => "device",
                SearchMode::Lexical => "lexical",
            });
            let mut db = self.memory_conn.lock().unwrap();
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute(
                "UPDATE memory_preferences SET use_memory=COALESCE(?1,use_memory),
                 update_memory=COALESCE(?2,update_memory), learn_workflows=COALESCE(?3,learn_workflows),
                 search_mode=COALESCE(?4,search_mode), cli_history=COALESCE(?5,cli_history), portable_style=COALESCE(?6,portable_style) WHERE id=1",
                params![use_memory,update_memory,learn_workflows,name,cli_history,portable_style])?;
            if let Some(id) = dismiss_reflection {
                ensure!(
                    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid reflection id"
                );
                crate::reflection::dismiss(&tx, &id)?;
            }
            if clear_reflections == Some(true)
                || [use_memory, update_memory, learn_workflows].contains(&Some(false))
            {
                tx.execute("DELETE FROM memory_reflection_anchors", [])?;
            }
            if clear_reflections == Some(true) {
                tx.execute("DELETE FROM memory_reflections", [])?;
                tx.execute("DELETE FROM memory_reflection_blocks", [])?;
            } else if portable_style == Some(false) {
                tx.execute(
                    "UPDATE memory_reflections SET transferable=0 WHERE transferable=1",
                    [],
                )?;
            }
            tx.commit()?;
        }
        let preferences = self.memory_preferences()?;
        if !preferences.use_memory || !preferences.update_memory {
            self.prompt_receipts.lock().unwrap().clear();
        }
        if !preferences.use_memory || preferences.search_mode != SearchMode::Device {
            self.detach_device();
        }
        match device_action {
            Some(DeviceAction::Install) => self.install_device()?,
            Some(DeviceAction::Cancel) => self.cancel_device(),
            Some(DeviceAction::Remove) => self.remove_device()?,
            None if preferences.search_mode == SearchMode::Device
                && preferences.use_memory
                && (mode.is_some() || use_memory == Some(true)) =>
            {
                self.warm_device()
            }
            _ => {}
        }
        Ok(MemorySettings {
            preferences,
            device: self.device_status(),
            reflections: self.reflection_view()?,
        })
    }
}

/// On-demand owner preview. Do not store a per-chat history of facts or
/// expose source quotes, identifiers, failed runs or superseded content.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMemoryReview {
    use_memory: bool,
    update_memory: bool,
    recent: Vec<RecentMemory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provided: Option<PromptCounts>,
}

impl ConversationMemoryReview {
    /// Personal, assistant and project counts. Presence in the prompt does
    /// not establish that the model relied on any particular fact.
    pub fn provided_counts(&self) -> Option<[usize; 4]> {
        self.provided
            .map(|p| [p.user, p.agent, p.project, p.inferred])
    }
}

// Do not persist a second history of where the user's facts were used.
// Counts describe prompt inclusion, never model attention or attribution.
pub(super) struct PromptReceipt {
    chat: String,
    time: Instant,
    counts: PromptCounts,
}

#[derive(Clone, Copy, Default, Serialize, PartialEq)]
struct PromptCounts {
    user: usize,
    agent: usize,
    project: usize,
    #[serde(skip_serializing_if = "no_hints")]
    inferred: usize,
}

fn no_hints(count: &usize) -> bool {
    *count == 0
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentMemory {
    scope_type: String,
    summary: String,
    revision: u32,
    category: &'static str,
}

impl Store {
    /// A count is for a single completed turn. Clear it even when the next
    /// turn has no grant, fails, or the owner removes and recreates the chat.
    pub fn clear_prompt_receipt(&self, id: &str) {
        self.prompt_receipts
            .lock()
            .unwrap()
            .retain(|r| r.chat != id);
    }

    /// Called for an eligible, successful direct turn. The caller has checked
    /// both the initial grants and current owner. Persist no chat → memory links.
    pub fn note_prompt_scopes<'a>(
        &self,
        id: &str,
        scopes: impl Iterator<Item = &'a str>,
        inferred: usize,
    ) {
        if id.is_empty() || id.len() > 512 || self.live_memory_mode(Some(id)) != MemoryMode::Normal
        {
            return;
        }
        let mut counts = PromptCounts {
            inferred: inferred.min(3),
            ..PromptCounts::default()
        };
        for scope in scopes {
            match scope {
                "user" => counts.user += 1,
                "agent" => counts.agent += 1,
                "project" => counts.project += 1,
                _ => {}
            }
        }
        let mut receipts = self.prompt_receipts.lock().unwrap();
        receipts.retain(|r| r.chat != id && r.time.elapsed() < Duration::from_secs(3600));
        if counts != PromptCounts::default() {
            receipts.push_front(PromptReceipt {
                chat: id.to_owned(),
                time: Instant::now(),
                counts,
            });
            receipts.truncate(128);
        }
    }

    pub fn conversation_memory_review(&self, id: &str) -> Result<ConversationMemoryReview> {
        let settings = self.memory_preferences()?;
        let thread = self.conversation_memory(id, None)?;
        let mut review = ConversationMemoryReview {
            use_memory: settings.use_memory && thread.can_read(),
            update_memory: settings.update_memory && thread.can_update(),
            recent: vec![],
            provided: None,
        };
        if !review.use_memory
            || !thread.can_update()
            || id.trim().is_empty()
            || super::is_companion_conversation(id)
            || id.starts_with("group-")
            || id.starts_with("im_")
        {
            return Ok(review);
        }
        let Some(chat) = self.get_conversation(id)? else {
            return Ok(review);
        };
        // Resolve the current permissions from the stored owner before taking the memory lock.
        let owner = match chat.agent_id.as_deref().filter(|s| !s.is_empty()) {
            Some(agent) => match self.get_agent(agent)? {
                Some(a) => Some(a),
                None => return Ok(review),
            },
            None => None,
        };
        let permits = |scope: &str| {
            owner.as_ref().map_or(scope != "agent", |a| {
                a.memory_scopes.iter().any(|s| s == scope)
            })
        };
        if review.update_memory {
            if let Some(receipt) = self
                .prompt_receipts
                .lock()
                .unwrap()
                .iter()
                .find(|r| r.chat == id && r.time.elapsed() < Duration::from_secs(3600))
            {
                let mut counts = receipt.counts;
                if !permits("agent") {
                    counts.agent = 0;
                }
                if !permits("user") {
                    counts.user = 0;
                }
                if !permits("project") {
                    counts.project = 0;
                }
                if !settings.learn_workflows
                    || !permits("user")
                    || owner.is_some() && (!permits("agent") || !permits("project"))
                {
                    counts.inferred = 0;
                }
                review.provided = (counts != PromptCounts::default()).then_some(counts);
            }
        }
        let db = self.memory_conn.lock().unwrap();
        let mut stmt=db.prepare_cached("SELECT * FROM memory_entries WHERE source_conversation_id=?1
            AND status='active' AND origin='automatic' AND sensitivity='normal'
            AND ((?2 AND scope_type='user' AND scope_id='local-user') OR (?3 AND scope_type='project')
              OR (?4 AND scope_type='agent' AND scope_id=?5))
            AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))
            ORDER BY julianday(COALESCE(last_confirmed_at,updated_at)) DESC, rowid DESC LIMIT 24")?;
        let rows = stmt.query_map(
            params![
                id,
                permits("user"),
                permits("project"),
                permits("agent"),
                chat.agent_id
            ],
            Self::row_to_workspace_memory,
        )?;
        for row in rows {
            let e = row?;
            if e.source_session_id
                .as_deref()
                .is_some_and(|s| s.starts_with("im_") || s.starts_with("handoff-"))
            {
                continue;
            }
            let Some(item) = super::memory_insights(std::slice::from_ref(&e))
                .into_iter()
                .next()
            else {
                continue;
            };
            let mut summary = item.summary;
            if worldbase_privacy::has_unresolved_mask(&summary)
                || worldbase_privacy::Redactor::default().mask(&mut summary)
            {
                continue;
            }
            review.recent.push(RecentMemory {
                scope_type: e.scope_type,
                summary,
                revision: e.lifecycle.revision,
                category: item.category,
            });
            if review.recent.len() == 3 {
                break;
            }
        }
        Ok(review)
    }
}

#[cfg(test)]
mod grant_tests {
    use super::*;
    #[test]
    fn upgrade_preserves_existing_settings_without_enabling_history() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE memory_preferences (id INTEGER PRIMARY KEY, use_memory INTEGER, update_memory INTEGER, learn_workflows INTEGER, search_mode TEXT);
            INSERT INTO memory_preferences VALUES(1,0,1,0,'lexical');").unwrap();
        for expected in [false, true] {
            migrate(&db).unwrap();
            let actual: (bool,bool,bool,String,bool)=db.query_row(
                "SELECT use_memory,update_memory,learn_workflows,search_mode,cli_history FROM memory_preferences WHERE id=1",
                [],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).unwrap();
            assert_eq!(actual, (false, true, false, "lexical".to_owned(), expected));
            db.execute("UPDATE memory_preferences SET cli_history=1", [])
                .unwrap();
        }
    }
}
