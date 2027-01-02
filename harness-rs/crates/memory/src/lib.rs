//! SQLite/FTS5 持久化：会话、消息、长期记忆、设置、定时任务。
//!
//! 单库设计（`~/.the-world/app.sqlite`），路径可由 `WORLDBASE_HOME` 覆盖。

use anyhow::{Context, Result};
use image::io::Reader as ImageReader;
use image::{GenericImageView, ImageOutputFormat};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use worldbase_protocol::types::{
    ChatContentPart, ChatMessage, ConversationMeta, MemoryCompactionPlan, MemoryCompactionResult,
    MemoryCompactionStatus, MemoryEntry, Role, ScheduleEntry, ToolCallRecord, ToolResultRecord,
    WorkspaceMemoryEntry, WorkspaceMemorySearchOptions,
};

mod cli_memory;
mod compaction;
mod compaction_metrics;
mod consolidation;
mod context_store;
mod device;
mod embedding;
mod embedding_service;
mod embedding_store;
mod history_consent;
pub use history_consent::memory_turn_opt_out;
mod ingest;
mod reranker;
pub use ingest::rules::{
    progress_report_only, standalone_default_scope, standalone_workflow_scope,
};
pub use ingest::selected_statement;
pub use worldbase_privacy::memory_window;
mod lifecycle;
mod lightapps;
mod local_model;
pub use local_model::LocalModel;
#[cfg(any(target_os = "android", target_os = "ios", all(test, unix)))]
mod mobile_providers;
mod preferences;
mod privacy;
mod profile;
mod reflection;
pub use preferences::{
    ConversationMemoryReview, MemoryPreferences, MemoryPreferencesUpdate, MemorySettings,
    SearchMode,
};
pub use profile::{memory_insights, MemoryInsight};
pub use reflection::is_reflection_withdrawal;
mod room_store;
mod search;
mod transcript_store;
mod vector;
mod workflow;
pub use compaction::MemoryCompactionJob;
pub use compaction_metrics::CompactionMetricRecord;
pub use context_store::StoredCompactionCheckpoint;
pub use ingest::{memory_needs_repair, model_memory_details, model_memory_quote};
pub use workflow::files::{folder_scope_id, rank_project_files, FileHint};
pub use workflow::{
    apply_scoped_defaults, filter_rules, is_procedure_evidence, is_project_checkpoint, WorkCheck,
    WorkStep,
};

// Match Electron's COMPANION_PREFIX. Keep the transcript available to its
// owner, but never include it in ordinary history or cross-chat recall.
const COMPANION_PREFIX: &str = "wb-companion-";
// ECMAScript String.trim whitespace, shared by Rust and SQLite. The prefix
// is ASCII and trailing whitespace cannot affect a starts-with check.
const ID_WHITESPACE: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\
    \u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

pub fn is_companion_conversation(id: &str) -> bool {
    id.trim_start_matches(|c: char| ID_WHITESPACE.contains(c))
        .get(..COMPANION_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(COMPANION_PREFIX))
}

/// Keep explicit tool saves and post-turn ingestion on the same opt-out rule.
pub fn memory_write_opt_out(text: &str) -> bool {
    ingest::storage_opt_out(text) || ingest::supplied_text(text)
}

pub fn is_direct_memory_withdrawal(text: &str) -> bool {
    history_consent::removal(text).is_some()
}

pub use search::{
    filter_current_corrections, filter_project_corrections, filter_reference_background,
    is_open_reference, is_personal_memory_query, merge_memory_recall,
    personal_profile_category_terms, EpisodeIndex, EpisodePage, IdentityQuery, LocalRecall,
    RecallView,
};
pub use transcript_store::{ChatTextPage, CrossChatView, TranscriptHit};

pub use embedding::{
    EmbeddingProvider, FakeEmbeddingProvider, OpenAIEmbeddingProvider, EMBEDDING_PREPROCESS_VERSION,
};
pub use embedding_service::{MemoryEmbeddingQueue, QueryPermit, QuerySource, QueryVector};
pub use vector::VectorIndex;

pub struct Store {
    conn: Mutex<Connection>,
    /// The app database anchors tool results, image libraries and group data.
    app_path: PathBuf,
    redactions: Mutex<worldbase_privacy::history::History>,
    /// Electron's Agent Workspace memory lives in its own database at
    /// `agent-memory/memory.sqlite`. Keep it separate from the legacy
    /// `memories` table used by the original memory tools so both contracts
    /// remain available during the backend migration.
    memory_conn: Mutex<Connection>,
    /// The shared vector index belongs beside the database opened by memory_conn.
    memory_path: PathBuf,
    device: device::Device,
    projections: Mutex<local_model::ProjectionCache>,
    prompt_receipts: Mutex<VecDeque<preferences::PromptReceipt>>,
    memory_compaction_status: Mutex<MemoryCompactionStatus>,
    studio_task_activity: Mutex<VecDeque<(String, serde_json::Value)>>,
}

/// A bounded preview produced by Rust for an image-library entry.
#[derive(Debug, Clone)]
pub struct ImageLibraryThumbnail {
    pub name: String,
    pub width: u32,
    pub height: u32,
}

const IMAGE_LIBRARY_THUMBNAIL_MAX_DIMENSION: u32 = 320;

/// Electron's StudioTaskStore keeps at most this many queued/failed tasks.
/// The Rust queue uses the same bound so a malformed or runaway host request
/// cannot grow the shared settings row without limit.
const MAX_STUDIO_TASKS: usize = 200;

fn now_ts() -> String {
    worldbase_protocol::event::now_rfc3339()
}

fn role_to_str(r: Role) -> &'static str {
    match r {
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::System => "system",
    }
}

/// Host snapshots may omit database IDs and timestamps, and represent the
/// same plain text in either `content` or a single matching text block.
fn same_transcript_message(stored: &ChatMessage, incoming: &ChatMessage) -> bool {
    fn parts(message: &ChatMessage) -> &[ChatContentPart] {
        match message.parts.as_slice() {
            [ChatContentPart::Text { text }] if text == &message.content => &[],
            parts => parts,
        }
    }

    stored.role == incoming.role
        && stored.content == incoming.content
        && parts(stored) == parts(incoming)
        && stored.tool_calls == incoming.tool_calls
        // Older clients omit per-call timing. Replaying a matching transcript
        // must preserve the original rows, timings and compaction anchors.
        && stored.tool_results.len() == incoming.tool_results.len()
        && stored.tool_results.iter().zip(&incoming.tool_results).all(|(a, b)| {
            a.tool_call_id == b.tool_call_id
                && a.name == b.name
                && a.content == b.content
                && a.is_error == b.is_error
        })
}

/// Older gateways emitted tool calls without ids. Pair calls with results as
/// rows are read, without materializing the full transcript for synchronization.
#[derive(Default)]
struct ToolIdRepair(std::collections::VecDeque<String>);

impl ToolIdRepair {
    fn repair(&mut self, mut message: ChatMessage) -> ChatMessage {
        if message.role == Role::Assistant {
            for call in &mut message.tool_calls {
                if call.id.trim().is_empty() {
                    call.id = format!(
                        "repaired_call_{}_{}",
                        message.id,
                        uuid::Uuid::new_v4().simple()
                    );
                    self.0.push_back(call.id.clone());
                }
            }
        } else if message.role == Role::User {
            for result in &mut message.tool_results {
                if result.tool_call_id.trim().is_empty() {
                    result.tool_call_id = self.0.pop_front().unwrap_or_else(|| {
                        format!("repaired_result_{}", uuid::Uuid::new_v4().simple())
                    });
                }
            }
        }
        message
    }
}

fn str_to_role(s: &str) -> Role {
    match s {
        "assistant" => Role::Assistant,
        "system" => Role::System,
        _ => Role::User,
    }
}

fn normalize_image_tags(tags: &[String]) -> Vec<String> {
    // Image cards preserve the user's tag order in Electron. De-duplicate
    // without sorting so Rust reads and mirrors retain that presentation.
    let mut normalized = Vec::new();
    let mut seen = HashSet::new();
    for tag in tags
        .iter()
        .map(|tag| tag.trim())
        .filter(|tag| !tag.is_empty())
    {
        if seen.insert(tag.to_string()) {
            normalized.push(tag.to_string());
        }
    }
    normalized
}

fn normalize_memory_strings(values: &[String]) -> Vec<String> {
    let mut normalized = Vec::new();
    let mut seen = HashSet::new();
    for value in values {
        let value = value.trim();
        if value.is_empty() || !seen.insert(value.to_string()) {
            continue;
        }
        normalized.push(value.to_string());
    }
    normalized
}

fn clean_memory_value(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .trim_matches('`')
        .trim()
        .to_string()
}

fn stable_memory_id(seed: &str) -> String {
    let mut hash: i32 = 0;
    for ch in seed.chars() {
        hash = hash.wrapping_mul(31).wrapping_add(ch as i32);
    }
    let magnitude = (hash as i64).unsigned_abs();
    format!("mem_{magnitude:x}")
}

// The first Rust images used a comma-delimited column. New entries use JSON so
// tags containing commas survive a TS <-> Rust migration; the reader accepts
// both durable formats.
fn image_tags_from_storage(value: &str) -> Vec<String> {
    if let Ok(tags) = serde_json::from_str::<Vec<String>>(value) {
        return normalize_image_tags(&tags);
    }
    normalize_image_tags(&value.split(',').map(ToOwned::to_owned).collect::<Vec<_>>())
}

fn image_tags_to_storage(tags: &[String]) -> String {
    serde_json::to_string(&normalize_image_tags(tags)).unwrap_or_else(|_| "[]".to_string())
}

fn safe_image_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn memory_database_path(store_path: &Path) -> PathBuf {
    // SQLite treats :memory: specially. Keep the companion connection in
    // memory too, without creating an agent-memory directory under the cwd.
    if store_path == Path::new(":memory:") {
        return store_path.to_path_buf();
    }
    // Electron's MemoryStore always uses <userData>/agent-memory/memory.sqlite.
    // Tests and other Rust callers pass an app.sqlite path, so derive the same
    // sibling directory there. Passing memory.sqlite directly is useful for
    // focused store tests and remains idempotent.
    if store_path.file_name().and_then(|name| name.to_str()) == Some("memory.sqlite") {
        return store_path.to_path_buf();
    }
    store_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("agent-memory")
        .join("memory.sqlite")
}

fn empty_memory_compaction_status() -> worldbase_protocol::types::MemoryCompactionStatus {
    MemoryCompactionStatus {
        id: None,
        status: "idle".into(),
        stage: "idle".into(),
        detail: None,
        scanned: 0,
        total_chunks: 0,
        completed_chunks: 0,
        started_at: None,
        updated_at: now_ts(),
        finished_at: None,
        result: None,
        error: None,
    }
}

impl Store {
    /// 打开（或创建）数据库并迁移 schema。
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("create dir {}", dir.display()))?;
        }
        let conn =
            Connection::open(path).with_context(|| format!("open sqlite at {}", path.display()))?;
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                agent_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations(updated_at);

            CREATE TABLE IF NOT EXISTS conversation_redaction_keys (
                conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
                secret BLOB NOT NULL CHECK (length(secret) = 16)
            );
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                role TEXT NOT NULL,
                content TEXT NOT NULL DEFAULT '',
                parts_json TEXT NOT NULL DEFAULT '[]',
                tool_calls_json TEXT NOT NULL DEFAULT '[]',
                tool_results_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                memory_withheld INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);

            CREATE TABLE IF NOT EXISTS memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                content TEXT NOT NULL,
                tags TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
                content, tags,
                content='memories', content_rowid='id',
                tokenize='unicode61'
            );
            CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
                INSERT INTO memories_fts(rowid, content, tags)
                VALUES (new.id, new.content, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
                INSERT INTO memories_fts(memories_fts, rowid, content, tags)
                VALUES ('delete', old.id, old.content, old.tags);
            END;

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS agents (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                icon TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                system_prompt TEXT NOT NULL DEFAULT '',
                provider_id TEXT,
                model_id TEXT,
                skill_ids TEXT NOT NULL DEFAULT '[]',
                reasoning_strength TEXT NOT NULL DEFAULT 'medium',
                allowed_tools TEXT NOT NULL DEFAULT '[]',
                denied_tools TEXT NOT NULL DEFAULT '[]',
                memory_scopes TEXT NOT NULL DEFAULT '["user","agent","project"]',
                memory_write_policy TEXT NOT NULL DEFAULT '{}',
                auto_reply_policy TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS images (
                id TEXT PRIMARY KEY,
                prompt TEXT NOT NULL,
                provider_id TEXT,
                model TEXT NOT NULL DEFAULT '',
                file TEXT NOT NULL,
                created_at TEXT NOT NULL,
                meta TEXT NOT NULL DEFAULT '{}'
            );
            CREATE INDEX IF NOT EXISTS idx_images_studio_queue_id
                ON images (json_extract(CASE WHEN json_valid(meta) THEN meta END, '$.queueId'));
            CREATE TABLE IF NOT EXISTS image_folders (
                name TEXT PRIMARY KEY
            );
            CREATE TABLE IF NOT EXISTS lightapps (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS lightapp_bundles (
                id TEXT PRIMARY KEY REFERENCES lightapps(id) ON DELETE CASCADE,
                version TEXT NOT NULL,
                metadata TEXT NOT NULL,
                source TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT '{}',
                revision INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL,
                conversation_id TEXT,
                provider_id TEXT,
                model TEXT NOT NULL DEFAULT '',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cost REAL NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
            CREATE TABLE IF NOT EXISTS schedules (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                cron TEXT NOT NULL,
                task TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                last_run_at TEXT,
                next_run_at TEXT,
                metadata TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS applications (
                source_id TEXT,
                app_id TEXT PRIMARY KEY,
                version TEXT,
                manifest_hash TEXT,
                enabled INTEGER,
                trust_level TEXT,
                status TEXT,
                record_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS application_capabilities (
                app_id TEXT,
                capability_id TEXT,
                schema_hash TEXT,
                provider_ref TEXT,
                availability TEXT,
                record_json TEXT NOT NULL DEFAULT '{}',
                PRIMARY KEY(app_id, capability_id)
            );
            CREATE INDEX IF NOT EXISTS idx_application_capabilities_app
                ON application_capabilities(app_id);
            CREATE TABLE IF NOT EXISTS application_grants (
                id TEXT PRIMARY KEY,
                app_id TEXT,
                capability_pattern TEXT,
                permissions_json TEXT NOT NULL DEFAULT '[]',
                data_scope_json TEXT NOT NULL DEFAULT '[]',
                mode TEXT,
                expires_at TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_application_grants_app
                ON application_grants(app_id);
            CREATE TABLE IF NOT EXISTS application_call_audit (
                call_id TEXT PRIMARY KEY,
                conversation_id TEXT,
                app_id TEXT,
                capability_id TEXT,
                status TEXT,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                approval_id TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_application_call_audit_app_created
                ON application_call_audit(app_id, created_at);
            "#,
        )
        .context("migrate schema")?;

        // 增量列迁移（幂等：忽略 duplicate column 错误）
        {
            let alters = [
                "ALTER TABLE usage ADD COLUMN cache_read_tokens INTEGER",
                "ALTER TABLE conversations ADD COLUMN forked_from_conversation_id TEXT",
                "ALTER TABLE conversations ADD COLUMN forked_from_message_id INTEGER",
                "ALTER TABLE conversations ADD COLUMN fork_depth INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE conversations ADD COLUMN catalog_listed INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE conversations ADD COLUMN reflection_cutoff INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE conversations ADD COLUMN memory_mode TEXT NOT NULL DEFAULT 'normal'",
                "ALTER TABLE conversations ADD COLUMN catalog_mirror_only INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE messages ADD COLUMN parts_json TEXT NOT NULL DEFAULT '[]'",
                "ALTER TABLE messages ADD COLUMN memory_withheld INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE images ADD COLUMN folder TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE images ADD COLUMN tags TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE agents ADD COLUMN reasoning_strength TEXT NOT NULL DEFAULT 'medium'",
                "ALTER TABLE agents ADD COLUMN allowed_tools TEXT NOT NULL DEFAULT '[]'",
                "ALTER TABLE agents ADD COLUMN denied_tools TEXT NOT NULL DEFAULT '[]'",
                "ALTER TABLE agents ADD COLUMN memory_scopes TEXT NOT NULL DEFAULT '[\"user\",\"agent\",\"project\"]'",
                "ALTER TABLE agents ADD COLUMN memory_write_policy TEXT NOT NULL DEFAULT '{}'",
                "ALTER TABLE agents ADD COLUMN auto_reply_policy TEXT NOT NULL DEFAULT '{}'",
                "ALTER TABLE agents ADD COLUMN temperature REAL",
                "ALTER TABLE schedules ADD COLUMN next_run_at TEXT",
                "ALTER TABLE schedules ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'",
            ];
            for sql in alters {
                let _ = conn.execute(sql, []);
            }
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_images_created_at ON images(created_at DESC, id DESC);\n                 CREATE INDEX IF NOT EXISTS idx_images_folder ON images(folder);",
            )?;
        }

        reflection::guard_sources(&conn)?;
        cli_memory::migrate(&conn)?;
        context_store::migrate_context_store(&conn)?;
        transcript_store::migrate_transcript_store(&conn)?;

        let memory_path = memory_database_path(path);
        if let Some(dir) = memory_path.parent() {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("create memory dir {}", dir.display()))?;
        }
        let memory_conn = Connection::open(&memory_path)
            .with_context(|| format!("open memory sqlite at {}", memory_path.display()))?;
        memory_conn
            .execute_batch(
                r#"
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA busy_timeout = 5000;

                CREATE TABLE IF NOT EXISTS memory_entries (
                    id TEXT PRIMARY KEY,
                    scope_type TEXT NOT NULL,
                    scope_id TEXT NOT NULL,
                    memory_type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    details TEXT,
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    source_conversation_id TEXT,
                    source_session_id TEXT,
                    source_message_ids_json TEXT NOT NULL DEFAULT '[]',
                    importance REAL NOT NULL DEFAULT 0.5,
                    confidence REAL NOT NULL DEFAULT 0.5,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    last_used_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_memory_entries_scope
                    ON memory_entries(scope_type, scope_id);
                CREATE INDEX IF NOT EXISTS idx_memory_entries_type
                    ON memory_entries(memory_type);
                CREATE INDEX IF NOT EXISTS idx_memory_entries_last_used
                    ON memory_entries(last_used_at);

                CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(
                    id UNINDEXED,
                    title,
                    summary,
                    details,
                    tags
                );

                -- A previous Electron process may have created the durable
                -- rows before FTS population completed. Reinsert only missing
                -- documents so Rust search has deterministic coverage without
                -- duplicating existing index rows.
                INSERT INTO memory_entries_fts (id, title, summary, details, tags)
                SELECT e.id, e.title, e.summary, COALESCE(e.details, ''),
                       replace(replace(e.tags_json, '[', ''), ']', '')
                FROM memory_entries e
                WHERE NOT EXISTS (
                    SELECT 1 FROM memory_entries_fts f WHERE f.id = e.id
                );
                "#,
            )
            .context("migrate memory schema")?;

        // Shared-memory governance fields and the embedding pipeline tables
        // mirror the Electron main database exactly: both runtimes open the
        // same `agent-memory/memory.sqlite`, so the schema (and the FTS and
        // vector projections built on it) must stay byte-compatible.
        Self::migrate_shared_memory_schema(&memory_conn)?;
        embedding_store::compact_embedding_history(&memory_conn)?;
        lifecycle::identify_legacy_entries(&memory_conn)?;
        consolidation::upgrade(&memory_conn)?;
        preferences::migrate(&memory_conn)?;
        reflection::migrate(&memory_conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
            app_path: path.to_path_buf(),
            redactions: Mutex::default(),
            memory_conn: Mutex::new(memory_conn),
            memory_path,
            device: device::Device::default(),
            projections: Mutex::default(),
            prompt_receipts: Mutex::default(),
            memory_compaction_status: Mutex::new(empty_memory_compaction_status()),
            studio_task_activity: Mutex::default(),
        })
    }

    /// Shared-memory schema migration. SQLite has no `ADD COLUMN IF NOT
    /// EXISTS`, so each governance column is added defensively and duplicate
    /// errors are ignored; the embedding pipeline tables are idempotent
    /// `CREATE TABLE IF NOT EXISTS` statements identical to the Electron DDL.
    fn migrate_shared_memory_schema(conn: &Connection) -> Result<()> {
        for statement in [
            "ALTER TABLE memory_entries ADD COLUMN status TEXT NOT NULL DEFAULT 'active'",
            "ALTER TABLE memory_entries ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal'",
            "ALTER TABLE memory_entries ADD COLUMN evidence_count INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE memory_entries ADD COLUMN last_confirmed_at TEXT",
            "ALTER TABLE memory_entries ADD COLUMN expires_at TEXT",
            "ALTER TABLE memory_entries ADD COLUMN source_text TEXT",
            "ALTER TABLE memory_entries ADD COLUMN source_predicate TEXT",
            "ALTER TABLE memory_entries ADD COLUMN origin TEXT NOT NULL DEFAULT 'legacy'",
            "ALTER TABLE memory_entries ADD COLUMN fact_key TEXT",
            "ALTER TABLE memory_entries ADD COLUMN revision INTEGER NOT NULL DEFAULT 1",
        ] {
            let _ = conn.execute(statement, []);
        }
        conn.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_memory_facts
                ON memory_entries(scope_type, scope_id, fact_key);
            CREATE TABLE IF NOT EXISTS memory_receipts (
                entry_id TEXT NOT NULL,
                run_hash BLOB NOT NULL,
                UNIQUE(entry_id, run_hash)
            );
            CREATE TABLE IF NOT EXISTS memory_source_links (
                entry_id TEXT NOT NULL,
                run_hash BLOB NOT NULL,
                message_id INTEGER NOT NULL,
                proof BLOB NOT NULL CHECK(length(proof)=32),
                UNIQUE(entry_id,run_hash)
            );
            CREATE INDEX IF NOT EXISTS idx_memory_source_message
                ON memory_source_links(message_id);
            CREATE TRIGGER IF NOT EXISTS remove_source_link
            AFTER DELETE ON memory_receipts BEGIN
                DELETE FROM memory_source_links WHERE entry_id=old.entry_id AND run_hash=old.run_hash;
            END;
            CREATE TABLE IF NOT EXISTS memory_answer_links (
                entry_id TEXT NOT NULL,
                message_id INTEGER NOT NULL,
                answer_id INTEGER NOT NULL,
                proof BLOB NOT NULL CHECK(length(proof)=32),
                UNIQUE(entry_id,message_id)
            );
            CREATE TRIGGER IF NOT EXISTS delete_answer_links
            AFTER DELETE ON memory_entries BEGIN
                DELETE FROM memory_answer_links WHERE entry_id=old.id;
            END;
            CREATE TABLE IF NOT EXISTS memory_file_evidence (
                entry_id TEXT NOT NULL,
                run_hash BLOB NOT NULL,
                revision INTEGER NOT NULL,
                message_id INTEGER NOT NULL,
                proof BLOB NOT NULL,
                paths BLOB NOT NULL CHECK(length(paths) BETWEEN 32 AND 640),
                created_at TEXT NOT NULL,
                UNIQUE(entry_id,run_hash)
            );
            CREATE TRIGGER IF NOT EXISTS delete_file_evidence
            AFTER DELETE ON memory_receipts BEGIN
                DELETE FROM memory_file_evidence WHERE entry_id=old.entry_id AND run_hash=old.run_hash;
            END;
            CREATE TRIGGER IF NOT EXISTS expire_file_evidence
            AFTER UPDATE OF revision,status,origin ON memory_entries
            WHEN new.revision<>old.revision OR new.status<>'active' OR new.origin<>'automatic' BEGIN
                DELETE FROM memory_file_evidence WHERE entry_id=old.id;
            END;
            CREATE TABLE IF NOT EXISTS memory_retired_runs (
                fingerprint BLOB NOT NULL UNIQUE
            );
            CREATE TABLE IF NOT EXISTS memory_workflow_candidates (
                entry_id TEXT PRIMARY KEY,
                steps TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );
            CREATE TRIGGER IF NOT EXISTS delete_workflow_candidates
            AFTER DELETE ON memory_entries BEGIN
                DELETE FROM memory_workflow_candidates WHERE entry_id=old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS delete_memory_receipts
            AFTER DELETE ON memory_entries BEGIN
                DELETE FROM memory_receipts WHERE entry_id=old.id;
            END;
            CREATE TABLE IF NOT EXISTS memory_events (
                id TEXT PRIMARY KEY,
                entry_id TEXT,
                event_type TEXT NOT NULL,
                detail_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_memory_events_entry
                ON memory_events(entry_id);

            CREATE TABLE IF NOT EXISTS embedding_documents (
                id TEXT PRIMARY KEY,
                source_type TEXT NOT NULL,
                source_id TEXT NOT NULL,
                scope_type TEXT NOT NULL,
                scope_id TEXT NOT NULL,
                embedding_text TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                active_generation_id TEXT,
                status TEXT NOT NULL DEFAULT 'queued',
                retry_count INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_embedding_documents_source
                ON embedding_documents(source_type, source_id);
            CREATE INDEX IF NOT EXISTS idx_embedding_documents_status
                ON embedding_documents(status);

            CREATE TABLE IF NOT EXISTS embedding_jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                document_id TEXT NOT NULL,
                generation_id TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                attempts INTEGER NOT NULL DEFAULT 0,
                next_retry_at TEXT,
                error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_embedding_jobs_status
                ON embedding_jobs(status, next_retry_at);
            CREATE INDEX IF NOT EXISTS idx_embedding_jobs_document
                ON embedding_jobs(document_id);

            CREATE TABLE IF NOT EXISTS embedding_generations (
                id TEXT PRIMARY KEY,
                provider_id TEXT NOT NULL,
                model_id TEXT NOT NULL,
                model_revision TEXT,
                dimensions INTEGER NOT NULL,
                distance_metric TEXT NOT NULL DEFAULT 'cosine',
                normalized INTEGER NOT NULL DEFAULT 0,
                preprocess_version TEXT NOT NULL,
                index_path TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'building',
                total_documents INTEGER NOT NULL DEFAULT 0,
                indexed_documents INTEGER NOT NULL DEFAULT 0,
                failed_documents INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                activated_at TEXT
            );
            "#,
        )
        .context("create shared-memory embedding tables")?;
        let _ = conn.execute("ALTER TABLE embedding_generations ADD COLUMN config_fingerprint TEXT NOT NULL DEFAULT ''", []);
        Ok(())
    }

    /// 默认数据目录：`$WORLDBASE_HOME` 或 `~/.the-world`。
    pub fn default_dir() -> PathBuf {
        if let Ok(home) = std::env::var("WORLDBASE_HOME") {
            return PathBuf::from(home);
        }
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        PathBuf::from(home).join(".the-world")
    }

    /// 本库文件所在的数据目录，与 `default_dir()` 对应（生产环境两者一致），
    /// 供命令输出落盘等同目录工件复用。
    pub fn data_dir(&self) -> &Path {
        self.app_path.parent().unwrap_or_else(|| Path::new("."))
    }

    pub fn open_default() -> Result<Self> {
        let dir = Self::default_dir();
        Self::open(&dir.join("app.sqlite"))
    }

    /// Reconcile Electron's durable image-library mirrors before Rust access.
    /// `index.db` remains Electron's disposable cache; JSON records and the
    /// empty-folder registry are the handoff contract between the two engines.
    ///
    /// Existing IDs are intentionally updated, not ignored: a user can change
    /// a folder or tags while TypeScript is selected and then switch back to
    /// Rust. Records are pruned only when their primary image file is gone, so
    /// an older Rust record with a real file but no legacy JSON mirror survives
    /// the migration.
    pub fn import_image_library_mirror(&self, directory: &Path) -> Result<u32> {
        if !directory.is_dir() {
            return Ok(0);
        }
        let mut imported = 0u32;
        for entry in std::fs::read_dir(directory)? {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            let path = entry.path();
            if path.extension().and_then(|extension| extension.to_str()) != Some("json")
                || path.file_name().and_then(|name| name.to_str()) == Some("folders.json")
            {
                continue;
            }
            let raw: serde_json::Value = match std::fs::read_to_string(&path)
                .ok()
                .and_then(|content| serde_json::from_str(&content).ok())
            {
                Some(value) => value,
                None => continue,
            };
            let id = raw
                .get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim();
            let file = raw
                .get("fileName")
                .or_else(|| raw.get("file"))
                .and_then(serde_json::Value::as_str)
                .and_then(|value| Path::new(value).file_name())
                .and_then(|value| value.to_str())
                .unwrap_or("")
                .to_string();
            if !safe_image_id(id) || file.is_empty() || !directory.join(&file).is_file() {
                continue;
            }
            let tags = raw
                .get("tags")
                .and_then(serde_json::Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let image = worldbase_protocol::types::ImageEntry {
                id: id.to_string(),
                prompt: raw
                    .get("prompt")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                provider_id: raw
                    .get("providerId")
                    .or_else(|| raw.get("provider_id"))
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned),
                model: raw
                    .get("model")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                file,
                created_at: raw
                    .get("createdAt")
                    .or_else(|| raw.get("created_at"))
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(now_ts),
                folder: raw
                    .get("folder")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string(),
                tags,
                // Retain the whole Electron record: old images may carry
                // sourceImageFileNames, dimensions, or provider fields not
                // present in the initial Rust table schema.
                meta: raw,
            };
            self.add_image(&image)?;
            imported = imported.saturating_add(1);
        }

        // `folders.json` is written by Rust for a later TS fallback. It is
        // also usable when Electron's derived index has not been created yet.
        let folders_mirror = directory.join("folders.json");
        let mut folder_mirror = None;
        if let Ok(raw) = std::fs::read_to_string(&folders_mirror) {
            if let Ok(names) = serde_json::from_str::<Vec<String>>(&raw) {
                folder_mirror = Some(names);
            }
        }

        if let Some(names) = folder_mirror {
            let names = names
                .into_iter()
                .map(|name| name.trim().to_string())
                .filter(|name| !name.is_empty() && name != "*")
                .collect::<HashSet<_>>();
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            let existing = {
                let mut statement = tx.prepare("SELECT name FROM image_folders")?;
                let names = statement
                    .query_map([], |row| row.get::<_, String>(0))?
                    .filter_map(|row| row.ok())
                    .collect::<Vec<_>>();
                names
            };
            for name in existing {
                if !names.contains(&name) {
                    tx.execute("DELETE FROM image_folders WHERE name = ?1", params![name])?;
                }
            }
            for name in names {
                tx.execute(
                    "INSERT OR IGNORE INTO image_folders (name) VALUES (?1)",
                    params![name],
                )?;
            }
            tx.commit()?;
        } else {
            // Older Electron installs did not create folders.json. Preserve
            // their registry once from the disposable index; once the JSON
            // mirror exists it is authoritative and stale index rows must not
            // resurrect a deleted empty folder.
            let legacy_index = directory.join("index.db");
            if legacy_index.is_file() {
                if let Ok(conn) = Connection::open_with_flags(
                    legacy_index,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                ) {
                    if let Ok(mut stmt) = conn.prepare("SELECT name FROM folders") {
                        if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                            for name in rows.flatten() {
                                let _ = self.create_image_folder(&name);
                            }
                        }
                    }
                }
            }
        }

        // A missing output file is the only deletion signal that can safely
        // cross modes. Do not remove image rows merely because their JSON file
        // is absent: legacy Rust records may predate the mirror but still point
        // to valid shared-library files.
        let stale_ids = {
            let conn = self.conn.lock().unwrap();
            let mut statement = conn.prepare("SELECT id, file FROM images")?;
            let ids = statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .filter_map(|row| row.ok())
                .filter_map(|(id, file)| {
                    let file_name = Path::new(&file).file_name()?.to_str()?;
                    (!directory.join(file_name).is_file()).then_some(id)
                })
                .collect::<Vec<_>>();
            ids
        };
        if !stale_ids.is_empty() {
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            for id in stale_ids {
                tx.execute("DELETE FROM images WHERE id = ?1", params![id])?;
            }
            tx.commit()?;
        }
        Ok(imported)
    }

    /// Persist a renderer-compatible image metadata mirror. Rust remains the
    /// authoritative index in Rust mode; this file only makes a later switch
    /// back to the legacy gallery reversible without importing app.sqlite.
    pub fn write_image_library_mirror(
        directory: &Path,
        entry: &worldbase_protocol::types::ImageEntry,
    ) -> Result<()> {
        std::fs::create_dir_all(directory)?;
        anyhow::ensure!(safe_image_id(&entry.id), "invalid image id");
        let meta = entry.meta.as_object();
        let string = |key: &str| {
            meta.and_then(|meta| meta.get(key))
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.trim().is_empty())
        };
        let source_image_file_names = meta
            .and_then(|meta| meta.get("sourceImageFileNames"))
            .or_else(|| meta.and_then(|meta| meta.get("source_image_file_names")))
            .and_then(serde_json::Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .filter_map(|value| Path::new(value).file_name())
                    .filter_map(|value| value.to_str())
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let mirror = serde_json::json!({
            "id": entry.id,
            "createdAt": entry.created_at,
            "queueId": string("queueId"),
            "mode": string("mode").unwrap_or("generate"),
            "providerId": entry.provider_id,
            "model": entry.model,
            "prompt": entry.prompt,
            "negativePrompt": string("negativePrompt"),
            "aspectRatio": string("aspectRatio").or_else(|| string("aspect")),
            "size": string("size").unwrap_or(""),
            "quality": string("quality"),
            "outputFormat": string("outputFormat").or_else(|| string("format")),
            "fileName": Path::new(&entry.file).file_name().and_then(|value| value.to_str()).unwrap_or_default(),
            "thumbName": string("thumbName").or_else(|| string("thumb_name")),
            "sourceImageFileNames": source_image_file_names,
            "folder": (!entry.folder.trim().is_empty()).then_some(entry.folder.trim()),
            "tags": normalize_image_tags(&entry.tags),
            "width": meta.and_then(|meta| meta.get("width")).and_then(serde_json::Value::as_u64),
            "height": meta.and_then(|meta| meta.get("height")).and_then(serde_json::Value::as_u64),
        });
        let target = directory.join(format!("{}.json", entry.id));
        let temporary = directory.join(format!("{}.json.tmp", entry.id));
        std::fs::write(&temporary, serde_json::to_vec_pretty(&mirror)?)?;
        std::fs::rename(temporary, target)?;
        Ok(())
    }

    /// Create a bounded WebP preview beside a gallery image. Rust uses this
    /// from both Image Studio and native image tools, so switching execution
    /// engines never changes where thumbnails are produced.
    ///
    /// Unsupported or corrupt source formats return `None`; callers then keep
    /// serving the original image, matching the legacy gallery's graceful
    /// fallback when its thumbnailer is unavailable.
    pub fn write_image_library_thumbnail(
        directory: &Path,
        id: &str,
        file_name: &str,
    ) -> Option<ImageLibraryThumbnail> {
        if !safe_image_id(id) {
            return None;
        }
        let source_name = Path::new(file_name).file_name()?.to_str()?;
        let image = ImageReader::open(directory.join(source_name))
            .ok()?
            .with_guessed_format()
            .ok()?
            .decode()
            .ok()?;
        let (width, height) = image.dimensions();
        let thumbnail = if width <= IMAGE_LIBRARY_THUMBNAIL_MAX_DIMENSION
            && height <= IMAGE_LIBRARY_THUMBNAIL_MAX_DIMENSION
        {
            image
        } else {
            image.thumbnail(
                IMAGE_LIBRARY_THUMBNAIL_MAX_DIMENSION,
                IMAGE_LIBRARY_THUMBNAIL_MAX_DIMENSION,
            )
        };
        let name = format!("{id}.thumb.webp");
        let target = directory.join(&name);
        let temporary = directory.join(format!("{id}.thumb.webp.tmp"));
        let mut bytes = Vec::new();
        thumbnail
            .write_to(&mut Cursor::new(&mut bytes), ImageOutputFormat::WebP)
            .ok()?;
        std::fs::write(&temporary, bytes).ok()?;
        if std::fs::rename(&temporary, &target).is_err() {
            let _ = std::fs::remove_file(&temporary);
            if !target.is_file() {
                return None;
            }
        }
        Some(ImageLibraryThumbnail {
            name,
            width,
            height,
        })
    }

    pub fn write_image_folder_mirror(
        directory: &Path,
        folders: &[worldbase_protocol::types::ImageFolder],
    ) -> Result<()> {
        std::fs::create_dir_all(directory)?;
        let names: Vec<_> = folders
            .iter()
            .map(|folder| folder.name.trim())
            .filter(|name| !name.is_empty())
            .collect();
        let target = directory.join("folders.json");
        let temporary = directory.join("folders.json.tmp");
        std::fs::write(&temporary, serde_json::to_vec_pretty(&names)?)?;
        std::fs::rename(temporary, target)?;
        Ok(())
    }

    // ---------- conversations ----------

    pub fn create_conversation(
        &self,
        title: &str,
        agent_id: Option<&str>,
    ) -> Result<ConversationMeta> {
        self.create_conversation_with_memory(title, agent_id, Default::default())
    }

    pub fn create_conversation_with_memory(
        &self,
        title: &str,
        agent_id: Option<&str>,
        mode: worldbase_protocol::types::MemoryMode,
    ) -> Result<ConversationMeta> {
        let id = uuid::Uuid::new_v4().to_string();
        let ts = now_ts();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO conversations (id, title, agent_id, created_at, updated_at,memory_mode) VALUES (?1, ?2, ?3, ?4, ?5,?6)",
            params![id, title, agent_id, ts, ts, preferences::mode_name(mode)?],
        )?;
        Ok(ConversationMeta {
            id,
            title: title.into(),
            created_at: ts.clone(),
            updated_at: ts,
            message_count: 0,
            agent_id: agent_id.map(Into::into),
            forked_from_conversation_id: None,
            forked_from_message_id: None,
            fork_depth: 0,
        })
    }

    /// Create a conversation with a caller-provided id when it does not exist.
    /// Electron uses this to keep its renderer conversation id stable while
    /// switching between the TypeScript and Rust harnesses.
    pub fn ensure_conversation(
        &self,
        id: &str,
        title: &str,
        agent_id: Option<&str>,
    ) -> Result<ConversationMeta> {
        let ts = now_ts();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO conversations (id, title, agent_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
            params![id, title, agent_id, ts],
        )?;
        if agent_id.is_some() {
            conn.execute(
                "UPDATE conversations SET agent_id = ?2 WHERE id = ?1 AND (agent_id IS NULL OR agent_id = '')",
                params![id, agent_id],
            )?;
        }
        cli_memory::protect(&conn, id)?;
        drop(conn);
        self.get_conversation(id)?
            .ok_or_else(|| anyhow::anyhow!("conversation was not created"))
    }

    /// 从源会话分叉：复制标题/agent 元数据并写谱系字段。
    pub fn create_forked_conversation(
        &self,
        source: &ConversationMeta,
        source_message_id: i64,
        new_title: &str,
    ) -> Result<ConversationMeta> {
        // A branch contains the original messages and needs the same isolation.
        let mut id = uuid::Uuid::new_v4().to_string();
        if is_companion_conversation(&source.id) {
            id.insert_str(0, COMPANION_PREFIX);
        }
        let ts = now_ts();
        let depth = self
            .get_conversation(&source.id)?
            .map(|c| c.fork_depth)
            .unwrap_or(0);
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO conversations (id, title, agent_id, created_at, updated_at, forked_from_conversation_id, forked_from_message_id, fork_depth, memory_mode)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, COALESCE((SELECT memory_mode FROM conversations WHERE id=?6),'off'))",
            params![
                id,
                new_title,
                source.agent_id,
                ts,
                ts,
                source.id,
                source_message_id,
                depth + 1,
            ],
        )?;
        Ok(ConversationMeta {
            id,
            title: new_title.into(),
            created_at: ts.clone(),
            updated_at: ts,
            message_count: 0,
            agent_id: source.agent_id.clone(),
            forked_from_conversation_id: Some(source.id.clone()),
            forked_from_message_id: Some(source_message_id),
            fork_depth: depth + 1,
        })
    }

    /// 截断 anchor 之后的消息（不含 anchor）。返回删除条数。
    pub fn truncate_after(&self, conversation_id: &str, anchor_message_id: i64) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM messages WHERE conversation_id = ?1 AND id > ?2",
            params![conversation_id, anchor_message_id],
        )?;
        conn.execute(
            "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
            params![conversation_id, now_ts()],
        )?;
        Ok(n as i64)
    }

    /// 覆写消息文本（编辑重发的 inplace 模式）。
    pub fn update_message_content(&self, message_id: i64, content: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE messages SET content = ?2 WHERE id = ?1",
            params![message_id, content],
        )?;
        Ok(())
    }

    /// 取 anchor（含）之前的消息 id 列表（用于复制前缀）。
    pub fn message_ids_up_to(
        &self,
        conversation_id: &str,
        anchor: Option<i64>,
    ) -> Result<Vec<i64>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match anchor {
            Some(_) => conn.prepare(
                "SELECT id FROM messages WHERE conversation_id = ?1 AND id <= ?2 ORDER BY id",
            )?,
            None => {
                conn.prepare("SELECT id FROM messages WHERE conversation_id = ?1 ORDER BY id")?
            }
        };
        let rows: Vec<i64> = match anchor {
            Some(a) => stmt
                .query_map(params![conversation_id, a], |r| r.get::<_, i64>(0))?
                .filter_map(|r| r.ok())
                .collect(),
            None => stmt
                .query_map(params![conversation_id], |r| r.get::<_, i64>(0))?
                .filter_map(|r| r.ok())
                .collect(),
        };
        Ok(rows)
    }

    pub fn get_message(
        &self,
        conversation_id: &str,
        message_id: i64,
    ) -> Result<Option<ChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT * FROM messages WHERE conversation_id = ?1 AND id = ?2")?;
        let mut rows =
            stmt.query_map(params![conversation_id, message_id], Self::row_to_message)?;
        Ok(rows.next().transpose()?)
    }

    // ---------- agents ----------

    pub fn upsert_agent(&self, agent: &worldbase_protocol::types::AgentDefinition) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agents (id, name, icon, description, system_prompt, provider_id, model_id, skill_ids, reasoning_strength, allowed_tools, denied_tools, memory_scopes, memory_write_policy, auto_reply_policy, created_at, updated_at, temperature)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, icon=excluded.icon, description=excluded.description,
               system_prompt=excluded.system_prompt, provider_id=excluded.provider_id, model_id=excluded.model_id,
               skill_ids=excluded.skill_ids, reasoning_strength=excluded.reasoning_strength,
               allowed_tools=excluded.allowed_tools, denied_tools=excluded.denied_tools,
               memory_scopes=excluded.memory_scopes, memory_write_policy=excluded.memory_write_policy,
               auto_reply_policy=excluded.auto_reply_policy, updated_at=excluded.updated_at, temperature=excluded.temperature",
            params![
                agent.id,
                agent.name,
                agent.icon,
                agent.description,
                agent.system_prompt,
                agent.provider_id,
                agent.model_id,
                serde_json::to_string(&agent.skill_ids)?,
                agent.reasoning_strength,
                serde_json::to_string(&agent.allowed_tools)?,
                serde_json::to_string(&agent.denied_tools)?,
                serde_json::to_string(&agent.memory_scopes)?,
                serde_json::to_string(&agent.memory_write_policy)?,
                serde_json::to_string(&agent.auto_reply_policy)?,
                agent.created_at,
                agent.updated_at,
                agent.temperature,
            ],
        )?;
        Ok(())
    }

    pub fn list_agents(&self) -> Result<Vec<worldbase_protocol::types::AgentDefinition>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT * FROM agents ORDER BY created_at")?;
        let rows = stmt.query_map([], Self::row_to_agent)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn get_agent(
        &self,
        id: &str,
    ) -> Result<Option<worldbase_protocol::types::AgentDefinition>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT * FROM agents WHERE id = ?1")?;
        let mut rows = stmt.query_map(params![id], Self::row_to_agent)?;
        Ok(rows.next().transpose()?)
    }

    pub fn delete_agent(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM agents WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ---------- durable Agent Workspace groups ----------

    /// Return the raw group catalog stored in settings.  Group normalization
    /// belongs to the core dispatcher because save/get/list need the same
    /// Electron-compatible defaults while retaining the settings migration
    /// format used by older Rust tools.
    pub fn get_agent_groups_setting(&self) -> Result<Vec<serde_json::Value>> {
        let value = self
            .get_setting("agent_groups")?
            .unwrap_or_else(|| serde_json::Value::Array(Vec::new()));
        Ok(value.as_array().cloned().unwrap_or_default())
    }

    /// Replace the durable group catalog atomically from the store's point of
    /// view.  The caller supplies already-normalized group values.
    pub fn set_agent_groups_setting(&self, groups: &[serde_json::Value]) -> Result<()> {
        self.set_setting("agent_groups", &serde_json::Value::Array(groups.to_vec()))
    }

    fn row_to_agent(row: &Row) -> rusqlite::Result<worldbase_protocol::types::AgentDefinition> {
        Ok(worldbase_protocol::types::AgentDefinition {
            id: row.get("id")?,
            name: row.get("name")?,
            icon: row.get("icon")?,
            description: row.get("description")?,
            system_prompt: row.get("system_prompt")?,
            provider_id: row.get("provider_id")?,
            model_id: row.get("model_id")?,
            temperature: row.get("temperature")?,
            skill_ids: serde_json::from_str(&row.get::<_, String>("skill_ids")?)
                .unwrap_or_default(),
            reasoning_strength: row
                .get::<_, String>("reasoning_strength")
                .unwrap_or_else(|_| "medium".into()),
            allowed_tools: serde_json::from_str(
                &row.get::<_, String>("allowed_tools")
                    .unwrap_or_else(|_| "[]".into()),
            )
            .unwrap_or_default(),
            denied_tools: serde_json::from_str(
                &row.get::<_, String>("denied_tools")
                    .unwrap_or_else(|_| "[]".into()),
            )
            .unwrap_or_default(),
            memory_scopes: serde_json::from_str(
                &row.get::<_, String>("memory_scopes")
                    .unwrap_or_else(|_| "[\"user\",\"agent\",\"project\"]".into()),
            )
            .unwrap_or_else(|_| vec!["user".into(), "agent".into(), "project".into()]),
            memory_write_policy: serde_json::from_str(
                &row.get::<_, String>("memory_write_policy")
                    .unwrap_or_else(|_| "{}".into()),
            )
            .unwrap_or_default(),
            auto_reply_policy: serde_json::from_str(
                &row.get::<_, String>("auto_reply_policy")
                    .unwrap_or_else(|_| "{}".into()),
            )
            .unwrap_or_default(),
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }

    // ---------- image library ----------

    pub fn add_image(&self, entry: &worldbase_protocol::types::ImageEntry) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO images (id, prompt, provider_id, model, file, created_at, meta, folder, tags)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                prompt = excluded.prompt,
                provider_id = excluded.provider_id,
                model = excluded.model,
                file = excluded.file,
                created_at = excluded.created_at,
                meta = excluded.meta,
                folder = excluded.folder,
                tags = excluded.tags",
            params![
                entry.id,
                entry.prompt,
                entry.provider_id,
                entry.model,
                entry.file,
                entry.created_at,
                entry.meta.to_string(),
                entry.folder,
                image_tags_to_storage(&entry.tags),
            ],
        )?;
        Ok(())
    }

    pub fn list_images(&self, limit: u32) -> Result<Vec<worldbase_protocol::types::ImageEntry>> {
        Ok(self
            .query_image_page(None, true, &[], None, limit, 0)?
            .images)
    }

    pub fn images_for_studio_task(
        &self,
        queue_id: &str,
    ) -> Result<Vec<worldbase_protocol::types::ImageEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT * FROM images
             WHERE json_extract(CASE WHEN json_valid(meta) THEN meta END, '$.queueId') = ?1
             ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map([queue_id], Self::row_to_image)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Legacy compact query. Its absence of a folder filter historically meant
    /// all images, unlike the Electron gallery's explicit root-folder view.
    pub fn query_images(
        &self,
        folder: Option<&str>,
        tag: Option<&str>,
        search: Option<&str>,
        limit: u32,
    ) -> Result<Vec<worldbase_protocol::types::ImageEntry>> {
        let tags = tag.map(|tag| vec![tag.to_string()]).unwrap_or_default();
        Ok(self
            .query_image_page(folder, folder.is_none(), &tags, search, limit, 0)?
            .images)
    }

    /// Full gallery query used by Rust-mode Electron. Root, all-folder,
    /// pagination and multi-tag semantics deliberately match ImageLibraryStore.
    pub fn query_image_page(
        &self,
        folder: Option<&str>,
        all_folders: bool,
        tags: &[String],
        search: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<worldbase_protocol::types::ImagePage> {
        let conn = self.conn.lock().unwrap();
        let mut clauses = Vec::new();
        let mut binds: Vec<String> = Vec::new();
        let search = search.map(str::trim).filter(|search| !search.is_empty());
        // Electron's gallery turns a text search into a flat, global result
        // set. Keep the same behavior rather than retaining the current
        // root/folder scope beneath an active search.
        if search.is_none() && !all_folders {
            let folder = folder.unwrap_or("").trim();
            if folder.is_empty() {
                clauses.push("COALESCE(folder, '') = ''".to_string());
            } else {
                clauses.push("folder = ?".to_string());
                binds.push(folder.to_string());
            }
        }
        if let Some(search) = search {
            clauses.push(
                "(prompt LIKE ? OR COALESCE(folder, '') LIKE ? OR COALESCE(tags, '') LIKE ? OR COALESCE(meta, '') LIKE ?)".to_string(),
            );
            let pattern = format!("%{search}%");
            for _ in 0..4 {
                binds.push(pattern.clone());
            }
        }
        let mut sql = String::from("SELECT * FROM images");
        if !clauses.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&clauses.join(" AND "));
        }
        sql.push_str(" ORDER BY created_at DESC, id DESC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(binds.iter()), Self::row_to_image)?;
        let required_tags = normalize_image_tags(tags);
        let images: Vec<_> = rows
            .filter_map(|row| row.ok())
            .filter(|entry| {
                required_tags
                    .iter()
                    .all(|tag| entry.tags.iter().any(|entry_tag| entry_tag == tag))
            })
            .collect();
        let total = images.len().min(u32::MAX as usize) as u32;
        let limit = limit.clamp(1, 200) as usize;
        let offset = offset as usize;
        let page_images: Vec<_> = images.into_iter().skip(offset).take(limit).collect();
        let consumed = offset.saturating_add(page_images.len());
        Ok(worldbase_protocol::types::ImagePage {
            images: page_images,
            total,
            next_offset: (consumed < total as usize).then_some(consumed as u32),
        })
    }

    pub fn set_image_folder(&self, ids: &[String], folder: Option<&str>) -> Result<u32> {
        let folder = folder.unwrap_or("").trim();
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let mut updated = 0u32;
        for id in ids.iter().map(|id| id.trim()).filter(|id| !id.is_empty()) {
            updated = updated.saturating_add(tx.execute(
                "UPDATE images SET folder = ?2 WHERE id = ?1",
                params![id, folder],
            )? as u32);
        }
        tx.commit()?;
        Ok(updated)
    }

    pub fn set_image_tags(&self, id: &str, tags: &[String]) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE images SET tags = ?2 WHERE id = ?1",
            params![id.trim(), image_tags_to_storage(tags)],
        )?;
        Ok(changed > 0)
    }

    pub fn set_image_meta(&self, id: &str, folder: &str, tags: &[String]) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE images SET folder = ?2, tags = ?3 WHERE id = ?1",
            params![id.trim(), folder.trim(), image_tags_to_storage(tags)],
        )?;
        Ok(n > 0)
    }

    pub fn get_image(&self, id: &str) -> Result<Option<worldbase_protocol::types::ImageEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT * FROM images WHERE id = ?1")?;
        let mut rows = stmt.query_map(params![id], Self::row_to_image)?;
        Ok(rows.next().transpose()?)
    }

    pub fn delete_image(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM images WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn create_image_folder(&self, name: &str) -> Result<()> {
        let name = name.trim();
        anyhow::ensure!(!name.is_empty() && name != "*", "invalid image folder name");
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO image_folders (name) VALUES (?1)",
            params![name],
        )?;
        Ok(())
    }

    pub fn list_image_folders(&self) -> Result<Vec<worldbase_protocol::types::ImageFolder>> {
        let conn = self.conn.lock().unwrap();
        let mut folders = BTreeMap::<String, u32>::new();
        {
            let mut stmt = conn.prepare(
                "SELECT folder, COUNT(*) FROM images WHERE COALESCE(folder, '') <> '' GROUP BY folder",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
            })?;
            for row in rows.flatten() {
                folders.insert(row.0, row.1);
            }
        }
        {
            let mut stmt = conn.prepare("SELECT name FROM image_folders")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            for name in rows.flatten() {
                folders.entry(name).or_insert(0);
            }
        }
        let mut cover_stmt = conn.prepare(
            "SELECT id FROM images WHERE folder = ?1 ORDER BY created_at DESC, id DESC LIMIT 4",
        )?;
        folders
            .into_iter()
            .map(|(name, count)| {
                let cover_image_ids = cover_stmt
                    .query_map(params![name], |row| row.get::<_, String>(0))?
                    .filter_map(|row| row.ok())
                    .collect();
                Ok(worldbase_protocol::types::ImageFolder {
                    name,
                    count,
                    cover_image_ids,
                })
            })
            .collect()
    }

    pub fn rename_image_folder(&self, old_name: &str, new_name: &str) -> Result<u32> {
        let old_name = old_name.trim();
        let new_name = new_name.trim();
        if old_name.is_empty() || new_name.is_empty() || new_name == "*" || old_name == new_name {
            return Ok(0);
        }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let updated = tx.execute(
            "UPDATE images SET folder = ?2 WHERE folder = ?1",
            params![old_name, new_name],
        )? as u32;
        tx.execute(
            "DELETE FROM image_folders WHERE name = ?1",
            params![old_name],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO image_folders (name) VALUES (?1)",
            params![new_name],
        )?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn delete_image_folder(&self, name: &str) -> Result<u32> {
        let name = name.trim();
        if name.is_empty() {
            return Ok(0);
        }
        let conn = self.conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        let updated = tx.execute(
            "UPDATE images SET folder = '' WHERE folder = ?1",
            params![name],
        )? as u32;
        tx.execute("DELETE FROM image_folders WHERE name = ?1", params![name])?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn list_image_tags(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT tags FROM images WHERE COALESCE(tags, '') <> ''")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut tags = BTreeMap::<String, ()>::new();
        for raw in rows.flatten() {
            for tag in image_tags_from_storage(&raw) {
                tags.insert(tag, ());
            }
        }
        Ok(tags.into_keys().collect())
    }

    pub fn image_entries_in_folder(
        &self,
        folder: &str,
    ) -> Result<Vec<worldbase_protocol::types::ImageEntry>> {
        let folder = folder.trim();
        let conn = self.conn.lock().unwrap();
        let sql = if folder.is_empty() {
            "SELECT * FROM images WHERE COALESCE(folder, '') = '' ORDER BY created_at DESC, id DESC"
        } else {
            "SELECT * FROM images WHERE folder = ?1 ORDER BY created_at DESC, id DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = if folder.is_empty() {
            stmt.query_map([], Self::row_to_image)?
        } else {
            stmt.query_map(params![folder], Self::row_to_image)?
        };
        Ok(rows.filter_map(|row| row.ok()).collect())
    }

    fn row_to_image(row: &Row) -> rusqlite::Result<worldbase_protocol::types::ImageEntry> {
        let tags: String = row
            .get::<_, Option<String>>("tags")
            .ok()
            .flatten()
            .unwrap_or_default();
        let folder: String = row
            .get::<_, Option<String>>("folder")
            .ok()
            .flatten()
            .unwrap_or_default();
        Ok(worldbase_protocol::types::ImageEntry {
            id: row.get("id")?,
            prompt: row.get("prompt")?,
            provider_id: row.get("provider_id")?,
            model: row.get("model")?,
            file: row.get("file")?,
            created_at: row.get("created_at")?,
            folder,
            tags: image_tags_from_storage(&tags),
            meta: serde_json::from_str(&row.get::<_, String>("meta")?)
                .unwrap_or(serde_json::Value::Null),
        })
    }

    fn row_to_meta(row: &Row) -> rusqlite::Result<ConversationMeta> {
        Ok(ConversationMeta {
            id: row.get("id")?,
            title: row.get("title")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            message_count: row.get("message_count")?,
            agent_id: row.get("agent_id")?,
            forked_from_conversation_id: row.get("forked_from_conversation_id").ok(),
            forked_from_message_id: row.get("forked_from_message_id").ok(),
            fork_depth: row
                .get::<_, Option<i64>>("fork_depth")
                .ok()
                .flatten()
                .unwrap_or(0),
        })
    }

    pub fn list_conversations(&self, limit: u32) -> Result<Vec<ConversationMeta>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c
             WHERE substr(ltrim(c.id, ?3), 1, length(?2)) <> ?2 COLLATE NOCASE
             ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(
            params![limit, COMPANION_PREFIX, ID_WHITESPACE],
            Self::row_to_meta,
        )?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// Filter out member runs and companion threads before paginating history.
    /// Search plain message text in SQLite so a phone never needs to fetch
    /// every transcript, attachment or tool result to run a local search.
    pub fn conversation_page(
        &self,
        query: &str,
        limit: u32,
        offset: u32,
        ids: Option<&[String]>,
    ) -> Result<Vec<ConversationMeta>> {
        // Pinned and archived rows may be older than the first page. Bind
        // their IDs as a JSON array rather than interpolating SQL or making
        // the client retrieve every intervening page.
        let selected = ids.map(serde_json::to_string).transpose()?;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c
             WHERE NOT (c.id GLOB 'group-*' AND c.agent_id IS NOT NULL)
               AND substr(ltrim(c.id, ?6), 1, length(?5)) <> ?5 COLLATE NOCASE
               AND (?4 IS NULL OR c.id IN (SELECT value FROM json_each(?4)))
               AND (?1 = '' OR instr(lower(c.title), lower(?1)) > 0 OR EXISTS (
                   SELECT 1 FROM messages m WHERE m.conversation_id = c.id
                     AND m.role IN ('user', 'assistant') AND instr(lower(m.content), lower(?1)) > 0
               ))
             ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?2 OFFSET ?3",
        )?;
        let rows = stmt.query_map(
            params![
                query.trim(),
                limit,
                offset,
                selected,
                COMPANION_PREFIX,
                ID_WHITESPACE
            ],
            Self::row_to_meta,
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn get_conversation(&self, id: &str) -> Result<Option<ConversationMeta>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c WHERE c.id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], Self::row_to_meta)?;
        Ok(rows.next().transpose()?)
    }

    pub fn rename_conversation(&self, id: &str, title: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, title, now_ts()],
        )?;
        Ok(())
    }

    pub fn delete_conversation(&self, id: &str) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        cli_memory::retire_projection(&tx, id)?;
        tx.execute(
            "DELETE FROM messages WHERE conversation_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM conversations WHERE id = ?1", params![id])?;
        tx.commit()?;
        drop(conn);
        self.forget_reflection_source(id)?;
        self.clear_prompt_receipt(id);
        Ok(())
    }

    /// Update catalog metadata without touching message rows. The Electron
    /// catalog sync supplies real titles and sidebar timestamps; normal chat
    /// syncing leaves them unset so it cannot reset them to placeholders.
    pub fn update_conversation_metadata(
        &self,
        id: &str,
        title: Option<&str>,
        listed: Option<bool>,
        updated_at: Option<&str>,
    ) -> Result<bool> {
        let title = title.map(str::trim).filter(|value| !value.is_empty());
        let updated_at = updated_at.map(str::trim).filter(|value| !value.is_empty());
        let listed = listed.map(|value| if value { 1i64 } else { 0i64 });
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if listed == Some(0)
            && cli_memory::original(id).is_some()
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1 AND catalog_listed=1)",
                [id],
                |r| r.get::<_, bool>(0),
            )?
        {
            cli_memory::retire_projection(&tx, id)?;
        }
        let changed = tx.execute(
            "UPDATE conversations
             SET title = COALESCE(?2, title),
                 catalog_listed = COALESCE(?3, catalog_listed),
                 updated_at = COALESCE(?4, updated_at)
             WHERE id = ?1",
            params![id, title, listed, updated_at],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    }

    /// Conversations explicitly marked as part of the user-visible catalog.
    /// Cross-conversation recall reads only these rows so internally
    /// generated conversations (group members, scheduled runs, ...) stay out.
    /// Older Electron catalogs may already have listed companion threads.
    pub fn list_catalog_conversations(&self, limit: u32) -> Result<Vec<ConversationMeta>> {
        self.catalog_for_reader(None, limit)
    }

    /// Sharing a user preference or project default does not grant access
    /// to another role's transcript. Apply this before the candidate limit.
    pub fn related_conversations(
        &self,
        current: Option<&str>,
        limit: u32,
    ) -> Result<Vec<ConversationMeta>> {
        self.catalog_for_reader(Some(current.unwrap_or_default()), limit)
    }

    fn catalog_for_reader(
        &self,
        reader: Option<&str>,
        limit: u32,
    ) -> Result<Vec<ConversationMeta>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c
             WHERE c.catalog_listed = 1
               AND c.memory_mode = 'normal'
               AND (?4 IS NULL OR COALESCE(c.agent_id,'')=COALESCE((SELECT agent_id FROM conversations WHERE id=?4),''))
               AND substr(ltrim(c.id, ?3), 1, length(?2)) <> ?2 COLLATE NOCASE
               AND NOT (c.id GLOB 'group-*' AND c.agent_id IS NOT NULL)
             ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(
            params![limit, COMPANION_PREFIX, ID_WHITESPACE, reader],
            Self::row_to_meta,
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Clear the catalog marker for every listed conversation that is no
    /// longer present in Electron's catalog. Messages are retained; only the
    /// cross-conversation listing visibility changes.
    pub fn unlist_conversations_except(&self, ids: &[String]) -> Result<u64> {
        let selected = serde_json::to_string(ids)?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut changed = 0;
        {
            let mut stmt = tx.prepare(
                "UPDATE conversations SET catalog_listed = 0
                 WHERE catalog_listed = 1
                   AND id NOT IN (SELECT value FROM json_each(?1)) RETURNING id",
            )?;
            for row in stmt.query_map([selected], |r| r.get::<_, String>(0))? {
                cli_memory::retire_projection(&tx, &row?)?;
                changed += 1;
            }
        }
        tx.commit()?;
        Ok(changed)
    }

    /// Whether a conversation is part of the user-visible catalog that
    /// cross-conversation tools may read. Internal group conversations stay
    /// excluded even if a catalog marker was set on the row.
    pub fn is_catalog_listed(&self, id: &str) -> Result<bool> {
        self.catalog_access(None, id)
    }

    pub fn catalog_access(&self, reader: Option<&str>, id: &str) -> Result<bool> {
        if is_companion_conversation(id) {
            return Ok(false);
        }
        let conn = self.conn.lock().unwrap();
        let found = conn
            .query_row(
                "SELECT 1 FROM conversations
                 WHERE id = ?1
                   AND catalog_listed = 1
                   AND memory_mode = 'normal'
                   AND (?2 IS NULL OR COALESCE(agent_id,'')=COALESCE((SELECT agent_id FROM conversations WHERE id=?2),''))
                   AND NOT (id GLOB 'group-*' AND agent_id IS NOT NULL)
                 LIMIT 1",
                params![id,reader],
                |_| Ok(()),
            )
            .optional()?;
        Ok(found.is_some())
    }

    /// Whether this conversation's Rust messages are only a flattened catalog
    /// mirror (awaiting real provider history), so catalog snapshots may
    /// refresh them without risking richer provider state.
    pub fn is_catalog_mirror_only(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let flag = conn
            .query_row(
                "SELECT catalog_mirror_only FROM conversations WHERE id = ?1",
                params![id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        Ok(flag.unwrap_or(0) != 0)
    }

    /// Mark whether this conversation's messages came from a catalog snapshot
    /// (true) or from real provider history (false).
    pub fn set_catalog_mirror_only(&self, id: &str, mirror_only: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE conversations SET catalog_mirror_only = ?2 WHERE id = ?1",
            params![id, if mirror_only { 1i64 } else { 0i64 }],
        )?;
        Ok(())
    }

    // ---------- messages ----------

    pub fn append_message(&self, conversation_id: &str, msg: &ChatMessage) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let ts = msg.created_at.clone().unwrap_or_else(now_ts);
        conn.execute(
            "INSERT INTO messages (conversation_id, role, content, parts_json, tool_calls_json, tool_results_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                conversation_id,
                role_to_str(msg.role),
                msg.content,
                serde_json::to_string(&msg.parts)?,
                serde_json::to_string(&msg.tool_calls)?,
                serde_json::to_string(&msg.tool_results)?,
                ts,
            ],
        )?;
        let row_id = conn.last_insert_rowid();
        conn.execute(
            "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
            params![conversation_id, now_ts()],
        )?;
        Ok(row_id)
    }

    /// Replace the persisted message prefix for a conversation.
    ///
    /// Electron stores conversations as JSON files while the Rust harness
    /// stores them in SQLite. The bridge excludes the current user turn so
    /// the agent can append that turn exactly once after synchronization.
    pub fn replace_messages(&self, conversation_id: &str, messages: &[ChatMessage]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        // Preserve row IDs referenced by compaction and transcript anchors.
        // Only a real rewrite removes rows and invalidates checkpoints.
        let mut preserved = 0;
        let mut last_id = 0;
        {
            let mut stmt =
                tx.prepare("SELECT * FROM messages WHERE conversation_id = ?1 ORDER BY id")?;
            let rows = stmt.query_map(params![conversation_id], Self::row_to_message)?;
            for (stored, incoming) in rows.zip(messages) {
                let stored = stored?;
                if !same_transcript_message(&stored, incoming) {
                    break;
                }
                preserved += 1;
                last_id = stored.id;
            }
        }
        cli_memory::retire_rewritten_source(&tx, conversation_id, last_id, &messages[preserved..])?;
        tx.execute(
            "DELETE FROM messages WHERE conversation_id = ?1 AND id > ?2",
            params![conversation_id, last_id],
        )?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO messages (conversation_id, role, content, parts_json, tool_calls_json, tool_results_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for msg in &messages[preserved..] {
                let ts = msg.created_at.clone().unwrap_or_else(now_ts);
                stmt.execute(params![
                    conversation_id,
                    role_to_str(msg.role),
                    msg.content,
                    serde_json::to_string(&msg.parts)?,
                    serde_json::to_string(&msg.tool_calls)?,
                    serde_json::to_string(&msg.tool_results)?,
                    ts,
                ])?;
            }
        }
        if cli_memory::original(conversation_id).is_some() {
            cli_memory::carry_withdrawals(&tx, conversation_id)?;
        }
        tx.commit()?;
        Ok(())
    }

    fn row_to_message(row: &Row) -> rusqlite::Result<ChatMessage> {
        let tool_calls: Vec<ToolCallRecord> =
            serde_json::from_str(&row.get::<_, String>("tool_calls_json")?).unwrap_or_default();
        let tool_results: Vec<ToolResultRecord> =
            serde_json::from_str(&row.get::<_, String>("tool_results_json")?).unwrap_or_default();
        let parts = row
            .get::<_, Option<String>>("parts_json")
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        Ok(ChatMessage {
            id: row.get("id")?,
            role: str_to_role(&row.get::<_, String>("role")?),
            content: row.get("content")?,
            parts,
            tool_calls,
            tool_results,
            created_at: row.get("created_at")?,
        })
    }

    /// Read in index order without sorting or collecting large attachments.
    /// The reader runs under the connection lock and must not re-enter Store.
    pub fn with_message_history<T>(
        &self,
        conversation_id: &str,
        read: impl FnOnce(&mut dyn Iterator<Item = Result<ChatMessage>>) -> Result<T>,
    ) -> Result<T> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT * FROM messages WHERE conversation_id = ?1 ORDER BY id")?;
        let rows = stmt.query_map(params![conversation_id], Self::row_to_message)?;
        let mut repair = ToolIdRepair::default();
        let mut history = rows.map(|row| Ok(repair.repair(row?)));
        read(&mut history)
    }

    /// Return up to `limit` most recent messages in chronological order.
    pub fn list_messages(&self, conversation_id: &str, limit: u32) -> Result<Vec<ChatMessage>> {
        self.list_messages_before(conversation_id, limit, i64::MAX)
    }

    pub fn list_messages_before(
        &self,
        conversation_id: &str,
        limit: u32,
        before_id: i64,
    ) -> Result<Vec<ChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT * FROM (
                SELECT * FROM messages
                WHERE conversation_id = ?1 AND id < ?3
                ORDER BY id DESC
                LIMIT ?2
             )
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(
            params![conversation_id, limit, before_id],
            Self::row_to_message,
        )?;
        let mut repair = ToolIdRepair::default();
        Ok(rows
            .filter_map(|r| r.ok())
            .map(|row| repair.repair(row))
            .collect())
    }

    // ---------- long-term memory (FTS5) ----------

    pub fn add_memory(&self, content: &str, tags: &[String]) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO memories (content, tags, created_at) VALUES (?1, ?2, ?3)",
            params![content, tags.join(","), now_ts()],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn delete_memory(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM memories WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn search_memories(&self, query: &str, limit: u32) -> Result<Vec<MemoryEntry>> {
        let conn = self.conn.lock().unwrap();
        // FTS5 unicode61 对连续 CJK 无分词，命中为空时回退 LIKE 扫描。
        let fts_rows = conn
            .prepare(
                "SELECT m.id, m.content, m.tags, m.created_at,
                        bm25(memories_fts) AS score
                 FROM memories_fts f JOIN memories m ON m.id = f.rowid
                 WHERE memories_fts MATCH ?1
                 ORDER BY score LIMIT ?2",
            )
            .and_then(|mut stmt| {
                let rows = stmt.query_map(params![query, limit], Self::row_to_memory)?;
                let hits: Vec<_> = rows.filter_map(|r| r.ok()).collect();
                Ok(hits)
            });
        if let Ok(hits) = fts_rows {
            if !hits.is_empty() {
                return Ok(hits);
            }
        }
        let mut stmt = conn.prepare(
            "SELECT id, content, tags, created_at FROM memories
             WHERE content LIKE '%' || ?1 || '%' OR tags LIKE '%' || ?1 || '%'
             ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![query, limit], Self::row_to_memory)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    fn row_to_memory(row: &Row) -> rusqlite::Result<MemoryEntry> {
        let tags: String = row.get("tags")?;
        Ok(MemoryEntry {
            id: row.get("id")?,
            content: row.get("content")?,
            tags: tags
                .split(',')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
            created_at: row.get("created_at")?,
            score: row.get("score").ok(),
        })
    }

    // ---------- Electron Agent Workspace memory ----------

    fn normalize_workspace_memory(mut entry: WorkspaceMemoryEntry) -> WorkspaceMemoryEntry {
        if entry.id.trim().is_empty() {
            entry.id = format!("mem_{}", uuid::Uuid::new_v4().simple());
        } else {
            entry.id = entry.id.trim().to_string();
        }
        entry.scope_type = if entry.scope_type.trim().is_empty() {
            "user".into()
        } else {
            entry.scope_type.trim().to_string()
        };
        entry.scope_id = if entry.scope_id.trim().is_empty() {
            "local-user".into()
        } else {
            entry.scope_id.trim().to_string()
        };
        entry.memory_type = if entry.memory_type.trim().is_empty() {
            "knowledge".into()
        } else {
            entry.memory_type.trim().to_string()
        };
        entry.title = entry.title.trim().to_string();
        entry.summary = entry.summary.trim().to_string();
        entry.details = entry.details.and_then(|value| {
            let value = value.trim().to_string();
            (!value.is_empty()).then_some(value)
        });
        entry.tags = normalize_memory_strings(&entry.tags);
        entry.source_message_ids = normalize_memory_strings(&entry.source_message_ids);
        entry.source_conversation_id = entry.source_conversation_id.and_then(|value| {
            let value = value.trim().to_string();
            (!value.is_empty()).then_some(value)
        });
        entry.source_session_id = entry.source_session_id.and_then(|value| {
            let value = value.trim().to_string();
            (!value.is_empty()).then_some(value)
        });
        entry.last_used_at = entry.last_used_at.and_then(|value| {
            let value = value.trim().to_string();
            (!value.is_empty()).then_some(value)
        });
        entry.importance = entry.importance.clamp(0.0, 1.0);
        entry.confidence = entry.confidence.clamp(0.0, 1.0);
        if entry.created_at.trim().is_empty() {
            entry.created_at = now_ts();
        } else {
            entry.created_at = entry.created_at.trim().to_string();
        }
        entry.updated_at = vector::now_iso();
        entry
    }

    fn row_to_workspace_memory(row: &Row) -> rusqlite::Result<WorkspaceMemoryEntry> {
        let tags_json: String = row
            .get::<_, Option<String>>("tags_json")?
            .unwrap_or_else(|| "[]".into());
        let source_ids_json: String = row
            .get::<_, Option<String>>("source_message_ids_json")?
            .unwrap_or_else(|| "[]".into());
        let parse_strings = |raw: &str| {
            serde_json::from_str::<Vec<String>>(raw)
                .map(|values| normalize_memory_strings(&values))
                .unwrap_or_default()
        };
        Ok(WorkspaceMemoryEntry {
            lifecycle: worldbase_protocol::types::MemoryLifecycle {
                restricted: row.get::<_, String>("sensitivity")? != "normal",
                status: row.get("status")?,
                origin: row.get("origin")?,
                evidence_count: row.get("evidence_count")?,
                revision: row.get("revision")?,
                source_predicate: row.get("source_predicate")?,
                last_confirmed_at: row.get("last_confirmed_at")?,
                expires_at: row.get("expires_at")?,
            },
            id: row.get("id")?,
            scope_type: row.get("scope_type")?,
            scope_id: row.get("scope_id")?,
            memory_type: row.get("memory_type")?,
            title: row.get("title")?,
            summary: row.get("summary")?,
            details: row.get("details")?,
            source_text: row.get("source_text")?,
            tags: parse_strings(&tags_json),
            source_conversation_id: row.get("source_conversation_id")?,
            source_session_id: row.get("source_session_id")?,
            source_message_ids: parse_strings(&source_ids_json),
            importance: row.get::<_, Option<f64>>("importance")?.unwrap_or(0.5),
            confidence: row.get::<_, Option<f64>>("confidence")?.unwrap_or(0.5),
            pinned: row.get::<_, Option<i64>>("pinned")?.unwrap_or(0) != 0,
            last_used_at: row.get("last_used_at")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }

    pub fn get_workspace_memory(&self, id: &str) -> Result<Option<WorkspaceMemoryEntry>> {
        let id = id.trim();
        if id.is_empty() {
            return Ok(None);
        }
        let conn = self.memory_conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT * FROM memory_entries WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::row_to_workspace_memory(row)?)),
            None => Ok(None),
        }
    }

    fn write_workspace_memory(
        tx: &rusqlite::Transaction<'_>,
        normalized: &WorkspaceMemoryEntry,
        fact_key: Option<&str>,
    ) -> Result<()> {
        let tags_json = serde_json::to_string(&normalized.tags)?;
        let source_ids_json = serde_json::to_string(&normalized.source_message_ids)?;
        tx.execute(
            "INSERT INTO memory_entries (
                id, scope_type, scope_id, memory_type, title, summary, details,
                tags_json, source_conversation_id, source_session_id,
                source_message_ids_json, importance, confidence, pinned,
                last_used_at, created_at, updated_at, source_text, origin, fact_key, evidence_count, last_confirmed_at,
                revision, expires_at, status, source_predicate
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)
            ON CONFLICT(id) DO UPDATE SET
                revision=excluded.revision, expires_at=excluded.expires_at, status=excluded.status,
                origin = excluded.origin, fact_key = excluded.fact_key,
                evidence_count = excluded.evidence_count, last_confirmed_at = excluded.last_confirmed_at,
                scope_type = excluded.scope_type,
                scope_id = excluded.scope_id,
                memory_type = excluded.memory_type,
                title = excluded.title,
                summary = excluded.summary,
                details = excluded.details,
                tags_json = excluded.tags_json,
                source_conversation_id = excluded.source_conversation_id,
                source_session_id = excluded.source_session_id,
                source_message_ids_json = excluded.source_message_ids_json,
                source_text = excluded.source_text,
                source_predicate = excluded.source_predicate,
                importance = excluded.importance,
                confidence = excluded.confidence,
                pinned = excluded.pinned,
                last_used_at = excluded.last_used_at,
                updated_at = excluded.updated_at",
            params![
                normalized.id,
                normalized.scope_type,
                normalized.scope_id,
                normalized.memory_type,
                normalized.title,
                normalized.summary,
                normalized.details,
                tags_json,
                normalized.source_conversation_id,
                normalized.source_session_id,
                source_ids_json,
                normalized.importance,
                normalized.confidence,
                if normalized.pinned { 1i64 } else { 0i64 },
                normalized.last_used_at,
                normalized.created_at,
                normalized.updated_at,
                normalized.source_text,
                normalized.lifecycle.origin,
                fact_key,
                normalized.lifecycle.evidence_count,
                normalized.lifecycle.last_confirmed_at,
                normalized.lifecycle.revision,
                normalized.lifecycle.expires_at,
                normalized.lifecycle.status,
                normalized.lifecycle.source_predicate,
            ],
        )?;
        // This FTS table is intentionally contentless/manual, matching the
        // Electron implementation and allowing old rows to be rebuilt safely.
        tx.execute(
            "DELETE FROM memory_entries_fts WHERE id = ?1",
            params![normalized.id],
        )?;
        tx.execute(
            "INSERT INTO memory_entries_fts (id, title, summary, details, tags)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                normalized.id,
                normalized.title,
                normalized.summary,
                normalized.details.clone().unwrap_or_default(),
                normalized.tags.join(" "),
            ],
        )?;
        // Embedding document + job enqueue share this exact transaction so a
        // crash can never leave the main record and its retrieval projection
        // inconsistent (design §10.1). The vector write itself stays async.
        let embedding_text = Self::memory_embedding_text(normalized);
        Self::sync_embedding_document_in_tx(
            tx,
            embedding_store::EMBEDDING_SOURCE_MEMORY,
            &normalized.id,
            &normalized.scope_type,
            &normalized.scope_id,
            &embedding_text,
        )?;
        Ok(())
    }

    pub fn list_workspace_memories(&self, limit: u32) -> Result<Vec<WorkspaceMemoryEntry>> {
        self.search_workspace_memories(&WorkspaceMemorySearchOptions {
            limit: Some(limit),
            ..Default::default()
        })
    }

    pub fn pin_workspace_memory(&self, id: &str, pinned: bool) -> Result<bool> {
        let id = id.trim();
        if id.is_empty() {
            return Ok(false);
        }
        let conn = self.memory_conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE memory_entries SET pinned = ?1,
                expires_at = CASE WHEN fact_key='project:checkpoint' AND origin='automatic' THEN
                    CASE WHEN ?1=1 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ',?2,'+14 days') END
                    WHEN memory_type='step' AND origin='automatic'
                    AND instr(tags_json,'\"observed\"')>0 THEN
                        CASE WHEN ?1=1 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ',?2,
                            CASE WHEN evidence_count>=2 THEN '+45 days' ELSE '+14 days' END) END
                    ELSE expires_at END,
                updated_at = CASE WHEN julianday(updated_at) >= julianday(?2)
                    THEN strftime('%Y-%m-%dT%H:%M:%fZ',updated_at,'+0.001 seconds')
                    ELSE ?2 END WHERE id = ?3 AND status<>'pending_confirmation'",
            params![if pinned { 1i64 } else { 0i64 }, vector::now_iso(), id],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_workspace_memory(&self, id: &str) -> Result<bool> {
        let id = id.trim();
        if id.is_empty() {
            return Ok(false);
        }
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction()?;
        let changed = Self::remove_memory_in_tx(&tx, id)?;
        tx.commit()?;
        drop(conn);
        if changed {
            self.record_memory_event("forget", Some(id), "{}");
            self.delete_document_vectors(&embedding_store::document_id_for(
                embedding_store::EMBEDDING_SOURCE_MEMORY,
                id,
            ));
        }
        Ok(changed)
    }

    fn remove_memory_in_tx(tx: &rusqlite::Transaction<'_>, id: &str) -> Result<bool> {
        consolidation::retire(tx, id)?;
        tx.execute("DELETE FROM memory_entries_fts WHERE id = ?1", params![id])?;
        let changed = tx.execute("DELETE FROM memory_entries WHERE id = ?1", params![id])?;
        let doc = embedding_store::document_id_for(embedding_store::EMBEDDING_SOURCE_MEMORY, id);
        tx.execute("DELETE FROM embedding_jobs WHERE document_id = ?1", [&doc])?;
        tx.execute("DELETE FROM embedding_documents WHERE id = ?1", [&doc])?;
        Ok(changed > 0)
    }

    /// Extract durable memory from a completed session.  The input mirrors
    /// Electron's MemoryEngine context, but extraction and persistence happen
    /// entirely in Rust so the selected Rust backend never writes through the
    /// TypeScript MemoryStore.
    pub fn ingest_workspace_memories(
        &self,
        input: &serde_json::Value,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        self.ingest_changes(input, None)
    }

    fn ingest_changes(
        &self,
        input: &serde_json::Value,
        withdrawal: Option<(history_consent::Removal, &mut bool)>,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        let settings = self.memory_preferences()?;
        if !settings.update_memory {
            return Ok(vec![]);
        }
        let scopes = input
            .get("scopes")
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let scope_type = item.get("scopeType")?.as_str()?.trim();
                        let scope_id = item.get("scopeId")?.as_str()?.trim();
                        (!scope_type.is_empty() && !scope_id.is_empty())
                            .then(|| (scope_type.to_string(), scope_id.to_string()))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let scope = |kind: &str| {
            scopes
                .iter()
                .find(|(scope_type, _)| scope_type == kind)
                .cloned()
        };
        let user_scope = scope("user");
        let agent_scope = scope("agent").filter(|(_, id)| {
            scopes.iter().filter(|(kind, _)| kind == "agent").count() == 1
                && input["agent"]["id"]
                    .as_str()
                    .is_none_or(|selected| selected.trim() == id)
        });
        // Never pick an arbitrary project to receive a convention or a
        // sequence of tools when the host supplied more than one.
        let project_scope = scope("project").filter(|(_, id)| {
            scopes.iter().filter(|(kind, _)| kind == "project").count() == 1
                && input
                    .get("targetProjectId")
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|target| target.trim() == id)
        });
        let source_conversation_id = input
            .get("sourceConversationId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        if let Some(id) = &source_conversation_id {
            if !self.conversation_memory(id, None)?.can_update() {
                return Ok(vec![]);
            }
        }
        let source_session_id = input
            .get("sourceSessionId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        let user_messages = input
            .get("userMessages")
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if user_messages.iter().any(|msg| memory_write_opt_out(msg)) {
            return Ok(Vec::new());
        }
        let mut tool_names = input
            .get("toolNames")
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let agent = input.get("agent");
        let policy = agent
            .and_then(|value| value.get("memoryWritePolicy"))
            .cloned()
            .unwrap_or(serde_json::json!({}));
        let allow = |key: &str| {
            policy
                .get(key)
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(true)
        };
        let mut candidates = Vec::new();
        let mut push_entry = |scope_ref: Option<(String, String)>,
                              memory_type: &str,
                              title: String,
                              summary: String,
                              details: Option<String>,
                              predicate: Option<&str>,
                              tags: Vec<String>,
                              importance: f64,
                              confidence: f64| {
            let Some((scope_type, scope_id)) = scope_ref else {
                return;
            };
            let title = clean_memory_value(&title);
            let summary = clean_memory_value(&summary);
            if title.is_empty() || summary.is_empty() {
                return;
            }
            candidates.push(WorkspaceMemoryEntry {
                lifecycle: worldbase_protocol::types::MemoryLifecycle {
                    source_predicate: predicate.map(str::to_owned),
                    ..Default::default()
                },
                id: String::new(),
                scope_type,
                scope_id,
                memory_type: memory_type.to_string(),
                title,
                summary,
                // User traits already have their evidence in source_text, so
                // do not duplicate it in the generic details field. For
                // knowledge, the old implementation stored the first 600
                // characters of the entire assistant answer here; that made
                // cards look like raw transcripts and polluted embeddings.
                details: if matches!(memory_type, "user_trait" | "knowledge")
                    || tags.iter().any(|tag| tag == "user-stated")
                {
                    None
                } else {
                    details
                        .clone()
                        .map(|value| clean_memory_value(&value))
                        .filter(|value| !value.is_empty())
                },
                tags: normalize_memory_strings(&tags),
                source_conversation_id: source_conversation_id.clone(),
                source_session_id: source_session_id.clone(),
                source_message_ids: Vec::new(),
                source_text: match memory_type {
                    "user_trait" | "knowledge" => details.clone(),
                    "step" if tags.iter().any(|tag| tag == "user-stated") => details.clone(),
                    // Skills and steps are inferred from configuration/tool
                    // execution, not quoted assertions made by the user.
                    _ => None,
                },
                importance,
                confidence,
                pinned: false,
                last_used_at: None,
                created_at: now_ts(),
                updated_at: now_ts(),
            });
        };

        let local_source = !scopes
            .iter()
            .any(|(kind, _)| matches!(kind.as_str(), "group" | "channel"))
            && !source_session_id
                .as_deref()
                .is_some_and(|id| id.starts_with("im_") || id.starts_with("handoff-"));
        let private_source = local_source
            && !scopes
                .iter()
                .any(|(k, id)| k == "user" && id.starts_with("im-"));
        if withdrawal.is_some()
            && (!private_source
                || scopes
                    .iter()
                    .any(|(k, id)| k == "user" && id != "local-user"))
        {
            return Ok(Vec::new());
        }
        // The model can select a verbatim statement, never a scope ID or an
        // arbitrary summary. The existing host ingest still handles canonical
        // preferences and tool sequences once per successful turn.
        if let Some(selected) = input.get("aiSelections") {
            if user_messages
                .iter()
                .any(|t| history_consent::previous_only(t))
                || !local_source
                || scopes
                    .iter()
                    .any(|(kind, id)| kind == "user" && id != "local-user")
            {
                return Ok(Vec::new());
            }
            for choice in selected.as_array().into_iter().flatten().take(3) {
                let (Some(kind), Some(quote)) =
                    (choice["scope"].as_str(), choice["content"].as_str())
                else {
                    continue;
                };
                let Some(text) = user_messages
                    .iter()
                    .find_map(|message| ingest::selected_statement(message, quote, kind))
                else {
                    continue;
                };
                // Process once in the host's ordered ingest. Selecting a
                // procedure cannot circumvent a disabled steps policy.
                if ingest::rules::rule(text).is_some()
                    || workflow::disputed_slot(text).is_some()
                    || ingest::rules::revocation(text).is_some()
                    || ingest::rules::amend::parse(text).is_some()
                {
                    continue;
                }
                if scopes.iter().filter(|(k, _)| k == kind).count() != 1 {
                    continue;
                }
                let (target, ty, tag) = match kind {
                    "user"
                        if allow("allowUserTraits")
                            && ingest::preference_changes(text).is_empty() =>
                    {
                        (user_scope.clone(), "user_trait", "preference")
                    }
                    "project"
                        if allow("allowKnowledge")
                            && input["targetProjectId"].is_string()
                            && !user_messages.iter().any(|message| {
                                ingest::project_convention(message) == Some(text)
                            }) =>
                    {
                        (project_scope.clone(), "knowledge", "project")
                    }
                    "agent" if allow("allowKnowledge") => {
                        (agent_scope.clone(), "knowledge", "agent")
                    }
                    _ => continue,
                };
                push_entry(
                    target,
                    ty,
                    text.chars().take(60).collect(),
                    text.into(),
                    Some(text.into()),
                    None,
                    vec![tag.into(), "user-stated".into(), "ai-selected".into()],
                    0.8,
                    0.9,
                );
            }
            return self.save_observations(candidates);
        }
        if private_source {
            use ingest::rules::Change;
            let target = |kind: &str, workflow: bool| {
                if (workflow && !allow("allowSteps"))
                    || scopes.iter().filter(|(k, _)| k == kind).count() != 1
                {
                    return None;
                }
                match kind {
                    "project" if allow("allowKnowledge") => project_scope.clone(),
                    "agent"
                        if allow("allowKnowledge")
                            && !scopes
                                .iter()
                                .any(|(k, id)| k == "user" && id != "local-user") =>
                    {
                        agent_scope.clone()
                    }
                    "user" if allow("allowUserTraits") => user_scope.clone(),
                    _ => None,
                }
            };
            // A standalone withdrawal is an explicit local action. Apply the
            // exact same write gates as normal ingestion, without selecting,
            // learning or recording a workflow from this command.
            if let Some((removal, changed)) = withdrawal {
                use history_consent::Removal;
                let run = source_session_id.as_deref();
                match removal {
                    Removal::Previous => {
                        if let (Some(chat), [text]) =
                            (source_conversation_id.as_deref(), user_messages.as_slice())
                        {
                            *changed = self.revoke_previous_message(chat, text, |e| {
                                target(&e.scope_type, e.memory_type == "step")
                                    .is_some_and(|(_, id)| id == e.scope_id)
                            })?;
                        }
                    }
                    Removal::Rule(kind, key) => {
                        if let Some((_, id)) = target(kind, key.starts_with("procedure:")) {
                            *changed = self.revoke_rule(kind, &id, &key, run)?;
                        }
                    }
                    Removal::Preference(fact) => {
                        if let Some((_, id)) = target("user", false) {
                            *changed = self.revoke_preference(&id, &fact, run)?;
                        }
                    }
                }
                return Ok(vec![]);
            }
            if let Some(command) = user_messages
                .last()
                .filter(|t| history_consent::previous_only(t))
            {
                if let Some(chat) = source_conversation_id.as_deref() {
                    self.revoke_previous_message(chat, command, |e| {
                        target(&e.scope_type, e.memory_type == "step")
                            .is_some_and(|(_, id)| id == e.scope_id)
                    })?;
                }
                return Ok(Vec::new());
            }
            if let [text] = user_messages.as_slice() {
                if let Some(key) = workflow::disputed_slot(text) {
                    if let Some((_, project)) = target("project", true) {
                        if input["targetProjectId"].as_str() == Some(project.as_str())
                            && !scopes
                                .iter()
                                .any(|(k, id)| k == "user" && id != "local-user")
                        {
                            self.dispute_project_routine(
                                &project,
                                &key,
                                source_session_id.as_deref(),
                            )?;
                        }
                    }
                    return Ok(vec![]);
                }
            }
            for action in ingest::rules::changes(&user_messages) {
                match action {
                    Change::Revoke(kind, key) => {
                        if let Some((_, id)) = target(kind, key.starts_with("procedure:")) {
                            self.revoke_rule(kind, &id, &key, source_session_id.as_deref())?;
                        }
                    }
                    Change::Amend(edit) => {
                        push_entry(
                            target(edit.scope, true),
                            "step",
                            edit.title(),
                            edit.quote.into(),
                            Some(edit.quote.into()),
                            None,
                            vec![
                                "standing-rule".into(),
                                "user-stated".into(),
                                "workflow".into(),
                                ingest::rules::amend::TAG.into(),
                            ],
                            0.9,
                            0.95,
                        );
                    }
                    Change::Set(r) => {
                        let workflow = r.kind == ingest::rules::Kind::Workflow;
                        let kind = if workflow {
                            "step"
                        } else if r.scope == "user" {
                            "user_trait"
                        } else {
                            "knowledge"
                        };
                        push_entry(
                            target(r.scope, workflow),
                            kind,
                            r.title(),
                            r.summary(),
                            Some(r.quote.into()),
                            None,
                            vec!["standing-rule".into(), "user-stated".into(), r.tag().into()],
                            0.9,
                            0.95,
                        );
                    }
                    Change::Project(evidence) => push_entry(
                        target("project", false),
                        "knowledge",
                        "项目约定".into(),
                        evidence.to_owned(),
                        Some(evidence.to_owned()),
                        None,
                        vec!["project".into(), "user-stated".into()],
                        0.85,
                        0.95,
                    ),
                }
            }
        }
        if let Some((_, user_id)) = user_scope.as_ref().filter(|_| allow("allowUserTraits")) {
            let can_revoke = local_source
                && !user_id.starts_with("im-")
                && scopes.iter().filter(|(kind, _)| kind == "user").count() == 1;
            let mut preferences = Vec::new();
            for message in &user_messages {
                for change in ingest::preference_changes(message) {
                    match change {
                        ingest::PreferenceChange::Record(fact, evidence, predicate) => {
                            preferences.push((fact, evidence, predicate));
                        }
                        ingest::PreferenceChange::Revoke(fact) if can_revoke => {
                            // A correction in the same turn also cancels its
                            // earlier draft before any evidence is persisted.
                            preferences.retain(|(pending, _, _)| pending != &fact);
                            self.revoke_preference(user_id, &fact, source_session_id.as_deref())?;
                        }
                        ingest::PreferenceChange::Revoke(_) => {}
                    }
                }
            }
            for (fact, evidence, predicate) in preferences {
                push_entry(
                    user_scope.clone(),
                    "user_trait",
                    fact.chars().take(60).collect(),
                    fact,
                    Some(evidence.to_owned()),
                    predicate,
                    vec!["preference".into(), "user-stated".into()],
                    0.85,
                    0.95,
                );
            }
        }
        if allow("allowAgentSkills") {
            let skill_ids = agent
                .and_then(|value| value.get("skillIds"))
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if !skill_ids.is_empty() {
                let name = agent
                    .and_then(|value| value.get("name"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Agent");
                push_entry(
                    agent_scope.clone(),
                    "agent_skill",
                    format!("{name} 默认技能组合"),
                    format!("默认激活技能: {}", skill_ids.join(", ")),
                    None,
                    None,
                    vec!["skills".into(), "profile".into()],
                    0.8,
                    0.95,
                );
            }
        }
        tool_names.retain(|name| {
            name.len() <= 96
                && !name.starts_with("memory_")
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
        });
        tool_names.dedup();
        if settings.learn_workflows && allow("allowSteps") && (2..=16).contains(&tool_names.len()) {
            push_entry(
                project_scope.clone().or(agent_scope.clone()),
                "step",
                "常用执行链路".into(),
                format!(
                    "已完成的工具顺序: {}",
                    tool_names
                        .iter()
                        .map(String::as_str)
                        .collect::<Vec<_>>()
                        .join(" -> ")
                ),
                Some("该步骤来自已完成会话的工具执行顺序，可在相似任务中优先复用。".into()),
                None,
                vec!["workflow".into(), "tools".into()],
                0.72,
                0.7,
            );
        }
        // Never derive knowledge from the assistant's answer.
        // A correction during a run wins over its initial draft. A repeated
        // statement in one run counts as just one observation.
        self.save_observations(candidates)
    }

    pub fn memory_compaction_status(&self) -> MemoryCompactionStatus {
        self.memory_compaction_status.lock().unwrap().clone()
    }

    /// Execution-layer guard for the AI compaction entry (design §12 M2).
    /// Personal, pinned and sensitive entries are never deleted, merged or
    /// rewritten by a model-generated plan; this is the write-side boundary
    /// behind any input filtering. It must not intercept manual deletes or
    /// explicit forgetting, which go through `delete_workspace_memory`.
    pub fn protected_from_model_compaction(entry: &WorkspaceMemoryEntry) -> bool {
        entry.scope_type == "user"
            || entry.pinned
            || compaction::sensitive_entry(entry)
            || (entry.lifecycle.origin == "automatic"
                && (entry.source_text.is_some() || entry.memory_type == "step"))
    }

    fn remove_workspace_memory_for_compaction(
        &self,
        id: &str,
        by_id: &mut HashMap<String, WorkspaceMemoryEntry>,
        deleted_ids: &mut HashSet<String>,
        deleted: &mut u32,
    ) -> Result<bool> {
        let Some(entry) = by_id.get(id) else {
            return Ok(false);
        };
        if Self::protected_from_model_compaction(entry) || deleted_ids.contains(id) {
            return Ok(false);
        }
        // An editor may have changed or pinned this record after preflight.
        // Compare and remove under the same SQLite write lock.
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let unchanged: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM memory_entries
             WHERE id = ?1 AND updated_at = ?2 AND pinned = 0 AND scope_type <> 'user')",
            params![id, entry.updated_at],
            |row| row.get(0),
        )?;
        anyhow::ensure!(unchanged, "memory changed while planning");
        Self::remove_memory_in_tx(&tx, id)?;
        tx.commit()?;
        drop(conn);
        self.record_memory_event("forget", Some(id), "{}");
        self.delete_document_vectors(&embedding_store::document_id_for(
            embedding_store::EMBEDDING_SOURCE_MEMORY,
            id,
        ));
        deleted_ids.insert(id.to_string());
        by_id.remove(id);
        *deleted += 1;
        Ok(true)
    }

    pub fn compact_workspace_memories(
        &self,
        plan: &MemoryCompactionPlan,
    ) -> Result<MemoryCompactionResult> {
        self.reserve_compaction()?;
        self.apply_reserved_compaction(plan, None)
    }

    fn apply_reserved_compaction(
        &self,
        plan: &MemoryCompactionPlan,
        snapshot: Option<&[WorkspaceMemoryEntry]>,
    ) -> Result<MemoryCompactionResult> {
        self.memory_compaction_status.lock().unwrap().stage = "applying".into();
        let operation = (|| -> Result<MemoryCompactionResult> {
            let entries = self.list_workspace_memories(50_000)?;
            let scanned = entries.len() as u32;
            let mut by_id: HashMap<String, WorkspaceMemoryEntry> = entries
                .into_iter()
                .map(|entry| (entry.id.clone(), entry))
                .collect();
            // Validate every patch before the first delete or merge.
            self.preflight_compaction(plan, &by_id)?;
            if let Some(snapshot) = snapshot {
                // A phone may leave the editor open while a long model call
                // runs. Reject stale plans before applying even the first edit.
                let original: HashMap<_, _> = snapshot.iter().map(|e| (&e.id, e)).collect();
                for id in plan
                    .delete_ids
                    .iter()
                    .chain(plan.merge_groups.iter().flat_map(|g| &g.ids))
                    .chain(plan.updates.iter().map(|u| &u.id))
                {
                    let unchanged =
                        original
                            .get(id)
                            .zip(by_id.get(id))
                            .is_some_and(|(before, current)| {
                                let mut before = (*before).clone();
                                before.last_used_at.clone_from(&current.last_used_at);
                                before == *current
                            });
                    anyhow::ensure!(unchanged, "memory changed while planning");
                }
            }
            let mut deleted_ids = HashSet::new();
            let mut deleted = 0u32;
            let mut removed_useless = 0u32;
            let mut merged = 0u32;
            let mut updated = 0u32;
            let mut groups = Vec::new();

            for id in normalize_memory_strings(&plan.delete_ids) {
                if self.remove_workspace_memory_for_compaction(
                    &id,
                    &mut by_id,
                    &mut deleted_ids,
                    &mut deleted,
                )? {
                    removed_useless += 1;
                }
            }

            for group in &plan.merge_groups {
                let ids = normalize_memory_strings(&group.ids);
                let cluster: Vec<WorkspaceMemoryEntry> = ids
                    .iter()
                    .filter_map(|id| by_id.get(id).cloned())
                    .filter(|entry| !deleted_ids.contains(&entry.id))
                    .collect();
                if cluster.len() <= 1 {
                    continue;
                }
                let first = &cluster[0];
                if cluster.iter().any(|entry| {
                    entry.scope_type != first.scope_type
                        || entry.scope_id != first.scope_id
                        || entry.memory_type != first.memory_type
                }) {
                    continue;
                }
                // A model plan may not touch user-scope facts or pinned
                // entries at all: skip the whole group rather than merging
                // around the protected member.
                if cluster.iter().any(Self::protected_from_model_compaction) {
                    continue;
                }
                let target_id = group
                    .target_id
                    .as_deref()
                    .filter(|id| cluster.iter().any(|entry| entry.id == *id))
                    .map(str::to_string)
                    .unwrap_or_else(|| first.id.clone());
                let target = cluster
                    .iter()
                    .find(|entry| entry.id == target_id)
                    .cloned()
                    .unwrap_or_else(|| first.clone());
                let mut merged_entry = target.clone();
                merged_entry.title = group
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(&target.title)
                    .to_string();
                merged_entry.summary = group
                    .summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(&target.summary)
                    .to_string();
                merged_entry.details = group
                    .details
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .or_else(|| target.details.clone());
                let mut tags = Vec::new();
                for entry in &cluster {
                    tags.extend(entry.tags.iter().cloned());
                }
                if let Some(group_tags) = &group.tags {
                    tags.extend(group_tags.iter().cloned());
                }
                merged_entry.tags = normalize_memory_strings(&tags);
                merged_entry.pinned = cluster.iter().any(|entry| entry.pinned);
                merged_entry.importance = cluster
                    .iter()
                    .map(|entry| entry.importance)
                    .fold(merged_entry.importance, f64::max);
                merged_entry.confidence = cluster
                    .iter()
                    .map(|entry| entry.confidence)
                    .fold(merged_entry.confidence, f64::max);
                let saved = self.save_compacted_memory(&merged_entry)?;
                by_id.insert(saved.id.clone(), saved.clone());
                updated += 1;
                let mut merged_ids = Vec::new();
                for entry in cluster {
                    if entry.id != saved.id
                        && self.remove_workspace_memory_for_compaction(
                            &entry.id,
                            &mut by_id,
                            &mut deleted_ids,
                            &mut deleted,
                        )?
                    {
                        merged_ids.push(entry.id);
                        merged += 1;
                    }
                }
                if !merged_ids.is_empty() {
                    groups.push(worldbase_protocol::types::MemoryCompactionGroupResult {
                        target_id: saved.id,
                        merged_ids,
                        title: saved.title,
                    });
                }
            }

            for patch in &plan.updates {
                let Some(current) = by_id.get(&patch.id).cloned() else {
                    continue;
                };
                if deleted_ids.contains(&current.id)
                    || Self::protected_from_model_compaction(&current)
                {
                    continue;
                }
                let mut next = current;
                if let Some(value) = patch
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                {
                    next.title = value.to_string();
                }
                if let Some(value) = patch
                    .summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                {
                    next.summary = value.to_string();
                }
                if let Some(value) = patch
                    .details
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                {
                    next.details = Some(value.to_string());
                }
                if let Some(tags) = &patch.tags {
                    let tags = normalize_memory_strings(tags);
                    if !tags.is_empty() {
                        next.tags = tags;
                    }
                }
                if let Some(value) = patch.importance {
                    next.importance = value.clamp(0.0, 1.0);
                }
                if let Some(value) = patch.confidence {
                    next.confidence = value.clamp(0.0, 1.0);
                }
                if next.title.is_empty() || next.summary.is_empty() {
                    continue;
                }
                let saved = self.save_compacted_memory(&next)?;
                by_id.insert(saved.id.clone(), saved);
                updated += 1;
            }

            Ok(MemoryCompactionResult {
                scanned,
                deleted,
                removed_useless,
                merged,
                updated,
                retained: scanned.saturating_sub(deleted),
                groups,
            })
        })();

        let mut status = self.memory_compaction_status.lock().unwrap();
        match &operation {
            Ok(result) => {
                status.status = "completed".into();
                status.stage = "done".into();
                status.scanned = result.scanned;
                status.completed_chunks = status.total_chunks;
                status.result = Some(result.clone());
                status.finished_at = Some(now_ts());
                status.error = None;
            }
            Err(error) => {
                status.status = "failed".into();
                status.stage = "failed".into();
                status.error = Some(error.to_string());
                status.finished_at = Some(now_ts());
            }
        }
        status.updated_at = now_ts();
        operation
    }

    // ---------- settings ----------

    pub fn get_setting(&self, key: &str) -> Result<Option<serde_json::Value>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value FROM settings WHERE key = ?1")?;
        let mut rows = stmt.query_map(params![key], |row| row.get::<_, String>(0))?;
        match rows.next() {
            #[cfg(any(target_os = "android", target_os = "ios", all(test, unix)))]
            Some(Ok(raw)) if key == "providers" => {
                Ok(mobile_providers::decode(self.data_dir(), &raw))
            }
            Some(Ok(raw)) => Ok(serde_json::from_str(&raw).ok()),
            _ => Ok(None),
        }
    }

    pub fn set_setting(&self, key: &str, value: &serde_json::Value) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let serialized = match key {
            #[cfg(any(target_os = "android", target_os = "ios", all(test, unix)))]
            "providers" => mobile_providers::encode(self.data_dir(), &conn, value)?,
            _ => value.to_string(),
        };
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, serialized],
        )?;
        drop(conn);
        if key == worldbase_privacy::SETTING && value.as_bool() != Some(true) {
            self.clear_redactions();
        }
        Ok(())
    }

    // ---------- Image Studio task queue ----------

    /// Normalize one persisted Studio task while preserving its lifecycle.
    /// Mobile chat and Studio share this checkpoint, so completed rows must
    /// remain visible after a result arrives instead of disappearing from the
    /// queue immediately.
    fn normalize_studio_task(value: &serde_json::Value) -> Option<serde_json::Value> {
        let object = value.as_object()?;
        let id = object.get("id")?.as_str()?.trim();
        if id.is_empty() {
            return None;
        }
        let status = object.get("status")?.as_str()?;
        if status != "queued" && status != "running" && status != "success" && status != "error" {
            return None;
        }
        let request = object.get("request")?.as_object()?;
        for key in ["providerId", "model", "prompt", "size"] {
            if request
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .is_none()
            {
                return None;
            }
        }
        let mut normalized = value.clone();
        let Some(normalized_object) = normalized.as_object_mut() else {
            return None;
        };
        // Older checkpoints omitted entries; keep completed image results when
        // present and provide the renderer-safe empty default otherwise.
        normalized_object
            .entry("entries")
            .or_insert_with(|| serde_json::Value::Array(Vec::new()));
        if !normalized_object.contains_key("label") {
            if let Some(prompt) = request.get("prompt").and_then(serde_json::Value::as_str) {
                normalized_object.insert("label".into(), serde_json::Value::String(prompt.into()));
            }
        }
        if request.get("mode").and_then(serde_json::Value::as_str) == Some("edit")
            && !normalized_object.contains_key("inputPreview")
        {
            if let Some(preview) = request
                .get("inputImages")
                .and_then(serde_json::Value::as_array)
                .and_then(|images| images.first())
                .and_then(serde_json::Value::as_str)
            {
                normalized_object.insert(
                    "inputPreview".into(),
                    serde_json::Value::String(preview.into()),
                );
            }
        }
        Some(normalized)
    }

    fn normalize_studio_tasks(value: &serde_json::Value) -> Vec<serde_json::Value> {
        let list = value
            .as_array()
            .cloned()
            .or_else(|| {
                value
                    .get("tasks")
                    .and_then(serde_json::Value::as_array)
                    .cloned()
            })
            .unwrap_or_default();
        let mut tasks: Vec<_> = list
            .iter()
            .filter_map(Self::normalize_studio_task)
            .collect();
        // Electron reads oldest first and reconstructs its newest-first UI
        // ordering in the renderer. Preserve that deterministic ordering here.
        tasks.sort_by_key(|task| {
            task.get("createdAt")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0)
        });
        // Desktop running snapshots let the AI query work during handoff.
        // Keep them from displacing queued and retryable requests.
        let mut saved_tasks = 0;
        let mut status_snapshots = 0;
        tasks.retain(|task| {
            let count = if task["statusOnly"] == true && task["status"] == "running" {
                &mut status_snapshots
            } else {
                &mut saved_tasks
            };
            *count += 1;
            *count <= MAX_STUDIO_TASKS
        });
        tasks
    }

    fn read_setting_locked(conn: &rusqlite::Connection, key: &str) -> Option<serde_json::Value> {
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
    }

    fn write_setting_locked(
        conn: &rusqlite::Connection,
        key: &str,
        value: &serde_json::Value,
    ) -> Result<()> {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value.to_string()],
        )?;
        Ok(())
    }

    /// Load the shared Studio task timeline. During the first Rust run, import
    /// the legacy Electron JSON checkpoint so switching engines does not hide
    /// queued work.
    pub fn load_studio_tasks(&self) -> Result<Vec<serde_json::Value>> {
        let conn = self.conn.lock().unwrap();
        Self::load_studio_tasks_locked(&conn)
    }

    fn load_studio_tasks_locked(conn: &Connection) -> Result<Vec<serde_json::Value>> {
        // An empty checkpoint is also authoritative. A crash between the
        // database update and the JSON mirror must not resurrect deleted jobs.
        if let Some(value) = Self::read_setting_locked(conn, "studio_tasks") {
            return Ok(Self::normalize_studio_tasks(&value));
        }
        let legacy_path = Self::default_dir().join("studio-tasks.json");
        if let Ok(raw) = std::fs::read_to_string(&legacy_path) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                let tasks = Self::normalize_studio_tasks(&value);
                Self::write_setting_locked(
                    conn,
                    "studio_tasks",
                    &serde_json::Value::Array(tasks.clone()),
                )?;
                return Ok(tasks);
            }
        }
        Ok(Vec::new())
    }

    /// Replace the durable queue and update the legacy JSON mirror used when
    /// the user explicitly hands ownership back to TypeScript.
    pub fn save_studio_tasks(&self, tasks: &[serde_json::Value]) -> Result<()> {
        let normalized = Self::normalize_studio_tasks(&serde_json::Value::Array(tasks.to_vec()));
        {
            let conn = self.conn.lock().unwrap();
            Self::write_setting_locked(
                &conn,
                "studio_tasks",
                &serde_json::Value::Array(normalized.clone()),
            )?;
            self.studio_task_activity
                .lock()
                .unwrap()
                .retain(|(id, activity)| {
                    !normalized.iter().any(|task| {
                        Self::studio_task_queue_id(task) == Some(id.as_str())
                            && match activity["status"].as_str() {
                                Some("queued") => true,
                                Some("error") => task["status"] == "error",
                                _ => false,
                            }
                    })
                });
        }

        let directory = Self::default_dir();
        std::fs::create_dir_all(&directory)?;
        let target = directory.join("studio-tasks.json");
        let temporary = directory.join("studio-tasks.json.tmp");
        std::fs::write(&temporary, serde_json::to_vec_pretty(&normalized)?)?;
        // A stale temporary file must never replace a valid checkpoint.
        if let Err(error) = std::fs::rename(&temporary, &target) {
            let _ = std::fs::remove_file(&temporary);
            return Err(error.into());
        }
        Ok(())
    }

    /// Append requests handed off by a native image tool. Requests are kept
    /// separately from the renderer's task records until the studio drains
    /// them, matching Electron's atomic in-memory handoff semantics.
    pub fn enqueue_studio_pending_tasks(&self, requests: &[serde_json::Value]) -> Result<usize> {
        if requests.is_empty() {
            return Ok(0);
        }
        let conn = self.conn.lock().unwrap();
        let mut pending = Self::read_setting_locked(&conn, "studio_pending_tasks")
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default();
        pending.extend(requests.iter().cloned());
        if pending.len() > MAX_STUDIO_TASKS {
            let drop_count = pending.len() - MAX_STUDIO_TASKS;
            pending.drain(0..drop_count);
        }
        let count = requests.len().min(MAX_STUDIO_TASKS);
        Self::write_setting_locked(
            &conn,
            "studio_pending_tasks",
            &serde_json::Value::Array(pending),
        )?;
        Ok(count)
    }

    /// Atomically return and clear native requests waiting for the renderer.
    pub fn drain_studio_pending_tasks(&self) -> Result<Vec<serde_json::Value>> {
        let conn = self.conn.lock().unwrap();
        let pending = Self::read_setting_locked(&conn, "studio_pending_tasks")
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default();
        Self::write_setting_locked(
            &conn,
            "studio_pending_tasks",
            &serde_json::Value::Array(Vec::new()),
        )?;
        // Keep the receipt queryable while the host hands the request to its
        // scheduler. The renderer may start work before its first checkpoint.
        let mut activity = self.studio_task_activity.lock().unwrap();
        for request in &pending {
            if let Some(id) = request["_queueId"].as_str() {
                Self::record_studio_task_activity(
                    &mut activity,
                    id,
                    serde_json::json!({"status": "queued", "mode": request["mode"]}),
                );
            }
        }
        Ok(pending)
    }

    fn studio_task_queue_id(task: &serde_json::Value) -> Option<&str> {
        task["request"]["_queueId"]
            .as_str()
            .or_else(|| task["id"].as_str())
    }

    fn record_studio_task_activity(
        activity: &mut VecDeque<(String, serde_json::Value)>,
        id: &str,
        snapshot: serde_json::Value,
    ) {
        activity.retain(|(existing_id, _)| existing_id != id);
        if activity.len() >= MAX_STUDIO_TASKS {
            // Keep active generations even when a large batch is handed off.
            if let Some(index) = activity
                .iter()
                .position(|(_, task)| task["status"] != "running")
            {
                activity.remove(index);
            }
        }
        activity.push_back((id.to_owned(), snapshot));
    }

    /// Track the native worker even when the host checkpoints only queued
    /// and failed work. A new attempt replaces the previous snapshot.
    pub fn start_studio_task(&self, id: &str, mode: &str, stream_id: &str) {
        Self::record_studio_task_activity(
            &mut self.studio_task_activity.lock().unwrap(),
            id,
            serde_json::json!({"status": "running", "mode": mode, "stream_id": stream_id}),
        );
    }

    pub fn finish_studio_task(&self, id: &str, stream_id: &str, error: Option<&str>) {
        let mut activity = self.studio_task_activity.lock().unwrap();
        if let Some((_, task)) = activity
            .iter_mut()
            .find(|(queue_id, task)| queue_id == id && task["stream_id"] == stream_id)
        {
            task["status"] = serde_json::json!(if error.is_some() { "error" } else { "success" });
            task["error"] = serde_json::json!(error);
        }
    }

    pub fn studio_task_snapshot(&self, id: &str) -> Result<Option<serde_json::Value>> {
        let conn = self.conn.lock().unwrap();
        if let Some((_, snapshot)) = self
            .studio_task_activity
            .lock()
            .unwrap()
            .iter()
            .find(|(queue_id, _)| queue_id == id)
        {
            return Ok(Some(snapshot.clone()));
        }

        let checkpoint = match Self::read_setting_locked(&conn, "studio_tasks") {
            Some(value) => value,
            None => serde_json::Value::Array(Self::load_studio_tasks_locked(&conn)?),
        };
        if let Some(task) = checkpoint
            .as_array()
            .or_else(|| checkpoint["tasks"].as_array())
            .and_then(|tasks| {
                tasks
                    .iter()
                    .find(|task| Self::studio_task_queue_id(task) == Some(id))
            })
        {
            return Ok(Some(serde_json::json!({
                "status": task["status"],
                "mode": task["request"]["mode"],
                "error": task["error"],
                "entries": task["entries"],
            })));
        }
        let pending = Self::read_setting_locked(&conn, "studio_pending_tasks");
        Ok(pending
            .as_ref()
            .and_then(serde_json::Value::as_array)
            .and_then(|requests| requests.iter().find(|request| request["_queueId"] == id))
            .map(|request| serde_json::json!({"status": "queued", "mode": request["mode"]})))
    }

    // ---------- 应用能力平台 ----------

    fn application_enum_text<T: serde::Serialize>(value: &T) -> String {
        serde_json::to_value(value)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    fn capability_schema_hash(capability: &worldbase_protocol::types::CapabilityRecord) -> String {
        use sha2::{Digest, Sha256};
        let canonical = serde_json::to_string(&capability.input_schema).unwrap_or_default();
        let digest = Sha256::digest(canonical.as_bytes());
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn load_application_capabilities_locked(
        conn: &Connection,
        app_id: &str,
    ) -> Result<Vec<worldbase_protocol::types::CapabilityRecord>> {
        let mut stmt = conn.prepare(
            "SELECT record_json FROM application_capabilities
             WHERE app_id = ?1 ORDER BY capability_id",
        )?;
        let rows = stmt.query_map(params![app_id], |row| row.get::<_, String>(0))?;
        let mut capabilities = Vec::new();
        for row in rows {
            let raw = row?;
            let capability = serde_json::from_str(&raw)
                .with_context(|| format!("parse application capability for {app_id}"))?;
            capabilities.push(capability);
        }
        Ok(capabilities)
    }

    fn replace_application_capabilities_locked(
        conn: &Connection,
        app_id: &str,
        capabilities: &[worldbase_protocol::types::CapabilityRecord],
    ) -> Result<()> {
        conn.execute(
            "DELETE FROM application_capabilities WHERE app_id = ?1",
            params![app_id],
        )?;
        let mut stmt = conn.prepare(
            "INSERT INTO application_capabilities
                (app_id, capability_id, schema_hash, provider_ref, availability, record_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for capability in capabilities {
            let availability = Self::application_enum_text(&capability.availability);
            stmt.execute(params![
                app_id,
                capability.capability_id,
                Self::capability_schema_hash(capability),
                capability.provider_ref,
                availability,
                serde_json::to_string(capability)?,
            ])?;
        }
        Ok(())
    }

    /// Insert or update an application and replace its capability rows.
    pub fn upsert_application(
        &self,
        record: &worldbase_protocol::types::ApplicationRecord,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO applications
                (source_id, app_id, version, manifest_hash, enabled, trust_level, status,
                 record_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(app_id) DO UPDATE SET
                source_id = excluded.source_id,
                version = excluded.version,
                manifest_hash = excluded.manifest_hash,
                enabled = excluded.enabled,
                trust_level = excluded.trust_level,
                status = excluded.status,
                record_json = excluded.record_json,
                updated_at = excluded.updated_at",
            params![
                record.source_id,
                record.app_id,
                record.version,
                record.manifest_hash,
                record.enabled as i64,
                Self::application_enum_text(&record.trust_level),
                record.health.status,
                serde_json::to_string(record)?,
                now_ts(),
            ],
        )?;
        Self::replace_application_capabilities_locked(&tx, &record.app_id, &record.capabilities)?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_application(
        &self,
        app_id: &str,
    ) -> Result<Option<worldbase_protocol::types::ApplicationRecord>> {
        let conn = self.conn.lock().unwrap();
        let raw = conn
            .query_row(
                "SELECT record_json FROM applications WHERE app_id = ?1",
                params![app_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let mut record: worldbase_protocol::types::ApplicationRecord =
            serde_json::from_str(&raw)
                .with_context(|| format!("parse application record for {app_id}"))?;
        if record.app_id.is_empty() {
            record.app_id = app_id.to_string();
        }
        record.capabilities = Self::load_application_capabilities_locked(&conn, app_id)?;
        Ok(Some(record))
    }

    pub fn list_applications(&self) -> Result<Vec<worldbase_protocol::types::ApplicationRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT record_json FROM applications ORDER BY app_id")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut applications = Vec::new();
        for row in rows {
            let raw = row?;
            let mut record: worldbase_protocol::types::ApplicationRecord =
                serde_json::from_str(&raw).context("parse application record")?;
            record.capabilities =
                Self::load_application_capabilities_locked(&conn, &record.app_id)?;
            applications.push(record);
        }
        Ok(applications)
    }

    pub fn set_application_enabled(&self, app_id: &str, enabled: bool) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let updated = tx.execute(
            "UPDATE applications SET enabled = ?1, updated_at = ?2 WHERE app_id = ?3",
            params![enabled as i64, now_ts(), app_id],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        let raw = tx.query_row(
            "SELECT record_json FROM applications WHERE app_id = ?1",
            params![app_id],
            |row| row.get::<_, String>(0),
        )?;
        if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(object) = value.as_object_mut() {
                object.insert("enabled".into(), serde_json::Value::Bool(enabled));
                tx.execute(
                    "UPDATE applications SET record_json = ?1 WHERE app_id = ?2",
                    params![value.to_string(), app_id],
                )?;
            }
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn delete_application(&self, app_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let deleted = tx.execute(
            "DELETE FROM applications WHERE app_id = ?1",
            params![app_id],
        )?;
        tx.execute(
            "DELETE FROM application_capabilities WHERE app_id = ?1",
            params![app_id],
        )?;
        if deleted > 0 {
            tx.execute(
                "DELETE FROM application_grants WHERE app_id = ?1",
                params![app_id],
            )?;
        }
        tx.commit()?;
        Ok(deleted > 0)
    }

    pub fn replace_application_capabilities(
        &self,
        app_id: &str,
        capabilities: &[worldbase_protocol::types::CapabilityRecord],
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        Self::replace_application_capabilities_locked(&tx, app_id, capabilities)?;
        tx.commit()?;
        Ok(())
    }

    pub fn save_application_grant(
        &self,
        grant: &worldbase_protocol::types::ApplicationGrant,
    ) -> Result<()> {
        let id = if grant.id.is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            grant.id.clone()
        };
        let created_at = if grant.created_at.is_empty() {
            now_ts()
        } else {
            grant.created_at.clone()
        };
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO application_grants
                (id, app_id, capability_pattern, permissions_json, data_scope_json, mode,
                 expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                app_id = excluded.app_id,
                capability_pattern = excluded.capability_pattern,
                permissions_json = excluded.permissions_json,
                data_scope_json = excluded.data_scope_json,
                mode = excluded.mode,
                expires_at = excluded.expires_at,
                created_at = excluded.created_at",
            params![
                id,
                grant.app_id,
                grant.capability_pattern,
                serde_json::to_string(&grant.permissions)?,
                serde_json::to_string(&grant.data_scope)?,
                grant.mode,
                grant.expires_at,
                created_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_application_grants(
        &self,
        app_id: Option<&str>,
    ) -> Result<Vec<worldbase_protocol::types::ApplicationGrant>> {
        let conn = self.conn.lock().unwrap();
        let sql = match app_id {
            Some(_) => {
                "SELECT id, app_id, capability_pattern, permissions_json, data_scope_json,
                        mode, expires_at, created_at
                 FROM application_grants WHERE app_id = ?1 ORDER BY created_at DESC, id"
            }
            None => {
                "SELECT id, app_id, capability_pattern, permissions_json, data_scope_json,
                        mode, expires_at, created_at
                 FROM application_grants ORDER BY created_at DESC, id"
            }
        };
        let mut stmt = conn.prepare(sql)?;
        let parse =
            |row: &Row<'_>| -> rusqlite::Result<worldbase_protocol::types::ApplicationGrant> {
                let permissions_json: String = row.get(3)?;
                let data_scope_json: String = row.get(4)?;
                Ok(worldbase_protocol::types::ApplicationGrant {
                    id: row.get(0)?,
                    app_id: row.get(1)?,
                    capability_pattern: row.get(2)?,
                    permissions: serde_json::from_str(&permissions_json).unwrap_or_default(),
                    data_scope: serde_json::from_str(&data_scope_json).unwrap_or_default(),
                    mode: row.get(5)?,
                    expires_at: row.get(6)?,
                    created_at: row.get(7)?,
                })
            };
        let rows = match app_id {
            Some(app_id) => stmt.query_map(params![app_id], parse)?,
            None => stmt.query_map([], parse)?,
        };
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn revoke_application_grant(&self, grant_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute(
            "DELETE FROM application_grants WHERE id = ?1",
            params![grant_id],
        )?;
        Ok(deleted > 0)
    }

    pub fn add_application_call_audit(
        &self,
        audit: &worldbase_protocol::types::ApplicationCallAudit,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO application_call_audit
                (call_id, conversation_id, app_id, capability_id, status, duration_ms,
                 approval_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                audit.call_id,
                audit.conversation_id,
                audit.app_id,
                audit.capability_id,
                audit.status,
                audit.duration_ms as i64,
                audit.approval_id,
                audit.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_application_call_audit(
        &self,
        app_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<worldbase_protocol::types::ApplicationCallAudit>> {
        let conn = self.conn.lock().unwrap();
        let limit = limit as i64;
        let sql = match app_id {
            Some(_) => {
                "SELECT call_id, conversation_id, app_id, capability_id, status, duration_ms,
                        approval_id, created_at
                 FROM application_call_audit WHERE app_id = ?1
                 ORDER BY created_at DESC, call_id DESC LIMIT ?2"
            }
            None => {
                "SELECT call_id, conversation_id, app_id, capability_id, status, duration_ms,
                        approval_id, created_at
                 FROM application_call_audit
                 ORDER BY created_at DESC, call_id DESC LIMIT ?1"
            }
        };
        let mut stmt = conn.prepare(sql)?;
        let parse =
            |row: &Row<'_>| -> rusqlite::Result<worldbase_protocol::types::ApplicationCallAudit> {
                Ok(worldbase_protocol::types::ApplicationCallAudit {
                    call_id: row.get(0)?,
                    conversation_id: row.get(1)?,
                    app_id: row.get(2)?,
                    capability_id: row.get(3)?,
                    status: row.get(4)?,
                    duration_ms: row.get::<_, i64>(5)? as u64,
                    approval_id: row.get(6)?,
                    created_at: row.get(7)?,
                })
            };
        let rows = match app_id {
            Some(app_id) => stmt.query_map(params![app_id, limit], parse)?,
            None => stmt.query_map(params![limit], parse)?,
        };
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    // ---------- 用量统计 ----------

    /// input_tokens is the full prompt, including cache reads and writes.
    pub fn record_usage(
        &self,
        conversation_id: Option<&str>,
        provider_id: Option<&str>,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cost: f64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO usage (ts, conversation_id, provider_id, model, input_tokens,
                                output_tokens, cache_read_tokens, cost)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                now_ts(),
                conversation_id,
                provider_id,
                model,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cost
            ],
        )?;
        Ok(())
    }

    pub fn usage_summary(&self, days: u32) -> Result<worldbase_protocol::types::UsageSummary> {
        use worldbase_protocol::types::{DailyUsage, ModelUsage, UsageSummary};

        let conn = self.conn.lock().unwrap();
        let mut daily = BTreeMap::<String, DailyUsage>::new();
        let mut by_model = BTreeMap::<String, ModelUsage>::new();
        let mut summary = UsageSummary::default();
        // Include today in the requested calendar window. Keep the bounds in
        // UTC like usage.ts so the range scan can use idx_usage_ts.
        let since = (days > 0).then(|| format!("-{} days", days - 1));
        let mut stmt = conn.prepare(
            "SELECT date(ts, 'localtime') AS day, model, SUM(input_tokens), SUM(output_tokens),
                    SUM(cost), COALESCE(SUM(cache_read_tokens), 0),
                    SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN input_tokens ELSE 0 END)
             FROM usage
             WHERE ts >= COALESCE(strftime('%Y-%m-%dT%H:%M:%SZ', 'now', 'localtime', 'start of day', ?1, 'utc'), '')
               AND ts < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', 'localtime', 'start of day', '+1 day', 'utc')
             GROUP BY day, model",
        )?;
        let mut rows = stmt.query([since])?;
        while let Some(row) = rows.next()? {
            let day: String = row.get(0)?;
            let model: String = row.get(1)?;
            let input: u64 = row.get(2)?;
            let output: u64 = row.get(3)?;
            let cost: f64 = row.get(4)?;
            let read: u64 = row.get(5)?;
            let tracked: u64 = row.get(6)?;
            let d = daily.entry(day.clone()).or_insert_with(|| DailyUsage {
                day,
                ..Default::default()
            });
            let m = by_model.entry(model.clone()).or_insert_with(|| ModelUsage {
                model,
                ..Default::default()
            });
            d.input_tokens += input;
            d.output_tokens += output;
            d.cost += cost;
            m.input_tokens += input;
            m.output_tokens += output;
            m.cost += cost;
            summary.total_input_tokens += input;
            summary.total_output_tokens += output;
            summary.total_cost += cost;
            for cache in [&mut summary.cache, &mut d.cache, &mut m.cache] {
                cache.cache_read_tokens += read;
                cache.cache_tracked_input_tokens += tracked;
            }
        }
        summary.daily = daily.into_values().collect();
        summary.by_model = by_model.into_values().collect();
        Ok(summary)
    }

    // ---------- schedules ----------

    pub fn create_schedule(&self, entry: &ScheduleEntry) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let metadata = serde_json::to_string(entry)?;
        let created_at = if entry.created_at.trim().is_empty() {
            now_ts()
        } else {
            entry.created_at.clone()
        };
        conn.execute(
            "INSERT INTO schedules (id, name, cron, task, enabled, last_run_at, next_run_at, metadata, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                entry.id,
                entry.name,
                entry.cron,
                entry.task,
                entry.enabled,
                entry.last_run_at,
                entry.next_run_at,
                metadata,
                created_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_schedules(&self) -> Result<Vec<ScheduleEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, cron, task, enabled, last_run_at, next_run_at, metadata, created_at FROM schedules ORDER BY created_at",
        )?;
        let rows = stmt.query_map([], |row| {
            let id = row.get("id")?;
            let name = row.get("name")?;
            let cron = row.get("cron")?;
            let task = row.get("task")?;
            let enabled = row.get::<_, i64>("enabled")? != 0;
            let last_run_at = row.get("last_run_at")?;
            let next_run_at = row.get("next_run_at")?;
            let metadata: String = row.get("metadata")?;
            let created_at: String = row.get("created_at")?;
            let mut entry = serde_json::from_str::<ScheduleEntry>(&metadata).unwrap_or_else(|_| {
                ScheduleEntry {
                    id: String::new(),
                    name: String::new(),
                    cron: String::new(),
                    task: String::new(),
                    enabled: false,
                    last_run_at: None,
                    next_run_at: None,
                    schedule: None,
                    selected_skill_ids: Vec::new(),
                    selected_mcp_server_ids: Vec::new(),
                    read_only_workspace_roots: Vec::new(),
                    workspace_root: None,
                    tool_policy: Default::default(),
                    retry_policy: Default::default(),
                    retry_scheduled_at: None,
                    retry_attempt: 0,
                    created_by: String::new(),
                    created_at: String::new(),
                    updated_at: String::new(),
                    last_status: String::new(),
                    hidden: false,
                    provider_id: None,
                    model_id: None,
                    last_report_id: None,
                }
            });
            // The indexed columns remain authoritative so legacy update paths
            // cannot be hidden by stale values in the extensible metadata.
            entry.id = id;
            entry.name = name;
            entry.cron = cron;
            entry.task = task;
            entry.enabled = enabled;
            entry.last_run_at = last_run_at;
            entry.next_run_at = next_run_at;
            if entry.created_at.is_empty() {
                entry.created_at = created_at;
            }
            Ok(entry)
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// Persist both the legacy indexed fields and structured scheduler
    /// metadata in one statement.
    pub fn update_schedule(&self, entry: &ScheduleEntry) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let metadata = serde_json::to_string(entry)?;
        let updated = conn.execute(
            "UPDATE schedules
             SET name = ?2, cron = ?3, task = ?4, enabled = ?5,
                 last_run_at = ?6, next_run_at = ?7, metadata = ?8
             WHERE id = ?1",
            params![
                entry.id,
                entry.name,
                entry.cron,
                entry.task,
                entry.enabled,
                entry.last_run_at,
                entry.next_run_at,
                metadata,
            ],
        )?;
        Ok(updated > 0)
    }

    /// A run holds a snapshot for minutes. Merge only its progress so a late
    /// result cannot restore folders, tool grants or a schedule the user revoked.
    /// Match list_schedules' creation timestamp even if an imported task keeps
    /// its original createdAt only in metadata.
    pub fn record_schedule_attempt(
        &self,
        entry: &ScheduleEntry,
        expected_deadline: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE schedules
             SET enabled = enabled AND ?1, last_run_at = ?2, next_run_at = ?3,
                 metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
                    '$.id', id, '$.name', name, '$.cron', cron, '$.task', task,
                    '$.enabled', json(CASE WHEN enabled AND ?1 THEN 'true' ELSE 'false' END),
                    '$.lastRunAt', ?2, '$.nextRunAt', ?3, '$.retryScheduledAt', ?4,
                    '$.retryAttempt', ?5, '$.lastStatus', ?6, '$.updatedAt', ?7)
             WHERE id = ?8 AND next_run_at IS ?10
               AND COALESCE(NULLIF(CASE WHEN json_valid(metadata)
                   THEN json_extract(metadata, '$.createdAt') END, ''), created_at) = ?9",
            params![
                entry.enabled,
                entry.last_run_at,
                entry.next_run_at,
                entry.retry_scheduled_at,
                entry.retry_attempt,
                entry.last_status,
                entry.updated_at,
                entry.id,
                entry.created_at,
                expected_deadline,
            ],
        )?;
        Ok(())
    }

    pub fn delete_schedule(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM schedules WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn mark_schedule_ran(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE schedules SET last_run_at = ?2 WHERE id = ?1",
            params![id, now_ts()],
        )?;
        Ok(())
    }

    pub fn set_schedule_next_run(&self, id: &str, next_run_at: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![id, next_run_at],
        )?;
        Ok(())
    }

    pub fn advance_schedule(
        &self,
        id: &str,
        last_run_at: &str,
        next_run_at: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE schedules SET last_run_at = ?2, next_run_at = ?3 WHERE id = ?1",
            params![id, last_run_at, next_run_at],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use worldbase_protocol::types::{
        MemoryMergeGroup, MemorySearchScopeEntry, MemoryUpdatePatch, ToolCallRecord,
        ToolResultRecord,
    };

    fn workspace_entry(id: &str, title: &str, summary: &str) -> WorkspaceMemoryEntry {
        WorkspaceMemoryEntry {
            lifecycle: Default::default(),
            id: id.into(),
            scope_type: "user".into(),
            scope_id: "local-user".into(),
            memory_type: "knowledge".into(),
            title: title.into(),
            summary: summary.into(),
            details: None,
            tags: vec![" rust ".into(), "rust".into()],
            source_conversation_id: None,
            source_session_id: None,
            source_message_ids: vec![],
            source_text: None,
            importance: 1.5,
            confidence: -1.0,
            pinned: false,
            last_used_at: None,
            created_at: "".into(),
            updated_at: "".into(),
        }
    }

    fn temp_store() -> Store {
        let dir = std::env::temp_dir().join(format!("worldbase-test-{}", uuid::Uuid::new_v4()));
        Store::open(&dir.join("app.sqlite")).unwrap()
    }

    #[test]
    fn usage_summary_migrates_legacy_rows_and_limits_local_calendar_days() {
        let dir = std::env::temp_dir().join(format!("worldbase-usage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("app.sqlite");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE usage (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, conversation_id TEXT,
                    provider_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cost REAL);
                 INSERT INTO usage (ts, model, input_tokens, output_tokens, cost)
                 VALUES (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 'a', 500, 10, 2),
                        (strftime('%Y-%m-%dT%H:%M:%SZ', 'now', 'localtime', 'start of day', '-6 days', 'utc'), 'b', 20, 1, 1),
                        (strftime('%Y-%m-%dT%H:%M:%SZ', 'now', 'localtime', 'start of day', '-6 days', 'utc', '-1 second'), 'b', 30, 1, 1);",
            )
            .unwrap();
        let store = Store::open(&path).unwrap();
        store
            .record_usage(None, None, "a", 100, 5, 70, 0.5)
            .unwrap();
        store.record_usage(None, None, "a", 25, 5, 0, 0.5).unwrap();
        let today = store.usage_summary(1).unwrap();
        assert_eq!(today.total_input_tokens, 625);
        assert_eq!(today.total_output_tokens, 20);
        assert_eq!(today.total_cost, 3.0);
        let week = serde_json::to_value(store.usage_summary(7).unwrap()).unwrap();
        assert_eq!(week["totalInputTokens"], 645);
        assert_eq!(week["cacheReadTokens"], 70);
        assert_eq!(week["cacheTrackedInputTokens"], 125);
        assert_eq!(week["daily"][1]["cacheReadTokens"], 70);
        assert_eq!(week["byModel"][0]["cacheTrackedInputTokens"], 125);
        assert_eq!(week["byModel"][1]["cacheTrackedInputTokens"], 0);
        assert_eq!(store.usage_summary(0).unwrap().total_input_tokens, 675);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn app_data_and_shared_memory_use_distinct_database_roots() {
        let root = std::env::temp_dir().join(format!("worldbase-paths-{}", uuid::Uuid::new_v4()));
        let app = root.join("app.sqlite");
        let memory = root.join("agent-memory").join("memory.sqlite");
        let store = Store::open(&app).unwrap();
        assert_eq!(store.data_dir(), root);
        assert_eq!(store.memory_database_file(), memory);
        // An old misplaced index must not shadow the shared one or be deleted.
        drop(VectorIndex::open(&app).unwrap());
        assert!(store.open_vector_index().is_none());
        drop(VectorIndex::open(&memory).unwrap());
        assert_eq!(
            store.open_vector_index().unwrap().path(),
            memory.with_file_name("memory-vector.sqlite")
        );
        assert!(root.join("memory-vector.sqlite").is_file());
        drop(store);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn fts5_available_and_searchable() {
        let store = temp_store();
        store
            .add_memory("用户喜欢 Rust 编程语言", &["preference".to_string()])
            .unwrap();
        store
            .add_memory("项目部署在阿里云", &["infra".to_string()])
            .unwrap();

        let hits = store.search_memories("Rust", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].content, "用户喜欢 Rust 编程语言");
        assert!(hits[0].tags.contains(&"preference".to_string()));
    }

    #[test]
    fn workspace_memory_crud_search_and_compaction_match_electron_shape() {
        let store = temp_store();
        let first = store
            .save_workspace_memory(&workspace_entry(
                "memory-one",
                "Rust preference",
                "The user prefers Rust for services",
            ))
            .unwrap();
        assert_eq!(first.tags, vec!["rust"]);
        assert_eq!(first.importance, 1.0);
        assert_eq!(first.confidence, 0.0);
        assert!(!first.created_at.is_empty());
        assert!(store.get_workspace_memory("memory-one").unwrap().is_some());

        let mut second = workspace_entry(
            "memory-two",
            "Rust preference duplicate",
            "Rust is preferred for backend services",
        );
        second.tags = vec!["backend".into()];
        second.importance = 0.8;
        second.confidence = 0.9;
        store.save_workspace_memory(&second).unwrap();

        let hits = store
            .search_workspace_memories(&WorkspaceMemorySearchOptions {
                query: Some("Rust".into()),
                scopes: vec![MemorySearchScopeEntry {
                    scope_type: "user".into(),
                    scope_id: "local-user".into(),
                }],
                memory_types: vec!["knowledge".into()],
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(store.list_workspace_memories(1).unwrap().len(), 1);

        assert!(store.pin_workspace_memory("memory-two", true).unwrap());
        // Design §12 M2: a model plan must not delete user-scope entries even
        // when listed explicitly; manual deletes below remain available.
        let result = store
            .compact_workspace_memories(&MemoryCompactionPlan {
                delete_ids: vec!["memory-one".into()],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(result.scanned, 2);
        assert_eq!(result.deleted, 0);
        assert_eq!(result.removed_useless, 0);
        assert_eq!(result.retained, 2);
        assert!(store.get_workspace_memory("memory-one").unwrap().is_some());
        assert_eq!(store.memory_compaction_status().status, "completed");

        assert!(store.delete_workspace_memory("memory-two").unwrap());
        assert!(store.get_workspace_memory("memory-two").unwrap().is_none());
    }

    #[test]
    fn model_compaction_never_touches_user_scope_or_pinned_entries() {
        let store = temp_store();
        let mut user_fact = workspace_entry("user-fact", "Diet preference", "用户喜欢吃苹果");
        user_fact.memory_type = "user_trait".into();
        user_fact.source_text = Some("我喜欢吃苹果。".into());
        store.save_workspace_memory(&user_fact).unwrap();

        let mut pinned_agent =
            workspace_entry("pinned-agent", "Pinned convention", "部署前必须跑完整测试");
        pinned_agent.scope_type = "agent".into();
        pinned_agent.scope_id = "agent_default".into();
        pinned_agent.pinned = true;
        store.save_workspace_memory(&pinned_agent).unwrap();

        let mut first = workspace_entry("agent-a", "Build note", "Rust services use cargo build");
        first.scope_type = "agent".into();
        first.scope_id = "agent_default".into();
        store.save_workspace_memory(&first).unwrap();
        let mut second = workspace_entry(
            "agent-b",
            "Build note duplicate",
            "Rust services are built with cargo build",
        );
        second.scope_type = "agent".into();
        second.scope_id = "agent_default".into();
        store.save_workspace_memory(&second).unwrap();
        let mut third = workspace_entry("agent-c", "Stale fragment", "leftover scratch");
        third.scope_type = "agent".into();
        third.scope_id = "agent_default".into();
        store.save_workspace_memory(&third).unwrap();
        let mut fourth = workspace_entry(
            "agent-d",
            "Deploy convention note",
            "Deploy checks run before release",
        );
        fourth.scope_type = "agent".into();
        fourth.scope_id = "agent_default".into();
        store.save_workspace_memory(&fourth).unwrap();

        let result = store
            .compact_workspace_memories(&MemoryCompactionPlan {
                delete_ids: vec!["user-fact".into(), "pinned-agent".into(), "agent-c".into()],
                merge_groups: vec![
                    MemoryMergeGroup {
                        ids: vec!["agent-a".into(), "agent-b".into()],
                        target_id: Some("agent-a".into()),
                        title: Some("Merged build notes".into()),
                        summary: Some("Rust services use cargo build".into()),
                        details: None,
                        tags: None,
                    },
                    // A group containing a pinned member is skipped whole:
                    // the model may not merge around the protected record.
                    MemoryMergeGroup {
                        ids: vec!["pinned-agent".into(), "agent-d".into()],
                        target_id: Some("pinned-agent".into()),
                        title: Some("Merged deploy notes".into()),
                        summary: Some("Rewritten deploy convention".into()),
                        details: None,
                        tags: None,
                    },
                ],
                updates: vec![
                    MemoryUpdatePatch {
                        id: "user-fact".into(),
                        title: Some("Rewritten by model".into()),
                        summary: Some("模型改写的用户事实".into()),
                        details: None,
                        tags: None,
                        importance: None,
                        confidence: None,
                    },
                    MemoryUpdatePatch {
                        id: "pinned-agent".into(),
                        title: Some("Rewritten pinned".into()),
                        summary: Some("模型改写的置顶条目".into()),
                        details: None,
                        tags: None,
                        importance: None,
                        confidence: None,
                    },
                ],
            })
            .unwrap();

        // User-scope and pinned targets stay byte-identical; only the plain
        // agent delete and the protected-free merge proceed. `deleted`
        // counts the explicit agent-c removal plus the merge-side agent-b
        // removal; `removed_useless` only the explicit one.
        assert_eq!(result.deleted, 2);
        assert_eq!(result.removed_useless, 1);
        assert_eq!(result.merged, 1);
        // The merge itself re-saves its target once; no update patch applied.
        assert_eq!(result.updated, 1);

        let user_after = store.get_workspace_memory("user-fact").unwrap().unwrap();
        assert_eq!(user_after.title, "Diet preference");
        assert_eq!(user_after.summary, "用户喜欢吃苹果");
        assert_eq!(user_after.source_text.as_deref(), Some("我喜欢吃苹果。"));
        let pinned_after = store.get_workspace_memory("pinned-agent").unwrap().unwrap();
        assert_eq!(pinned_after.title, "Pinned convention");
        assert_eq!(pinned_after.summary, "部署前必须跑完整测试");
        assert!(pinned_after.pinned);

        assert!(store.get_workspace_memory("agent-c").unwrap().is_none());
        assert!(store.get_workspace_memory("agent-a").unwrap().is_some());
        assert!(store.get_workspace_memory("agent-b").unwrap().is_none());
        let untouched = store.get_workspace_memory("agent-d").unwrap().unwrap();
        assert_eq!(untouched.title, "Deploy convention note");

        // Manual deletion of a protected entry remains available: the guard
        // covers the model compaction entry only.
        assert!(store.delete_workspace_memory("pinned-agent").unwrap());
        assert!(store
            .get_workspace_memory("pinned-agent")
            .unwrap()
            .is_none());
        assert!(store.delete_workspace_memory("user-fact").unwrap());
    }

    #[test]
    fn conversation_page_searches_text_and_pages_visible_sessions() {
        let store = temp_store();
        let a = store.create_conversation("周末", None).unwrap();
        let b = store.create_conversation("Budget", None).unwrap();
        store
            .ensure_conversation("group-internal", "Budget", Some("agent"))
            .unwrap();
        store
            .ensure_conversation("group-public", "项目", None)
            .unwrap();
        store
            .append_message(
                &a.id,
                &ChatMessage {
                    id: 0,
                    role: Role::User,
                    content: "旅行 50%".into(),
                    parts: vec![],
                    tool_calls: vec![],
                    tool_results: vec![],
                    created_at: None,
                },
            )
            .unwrap();
        let all = store.conversation_page("", 10, 0, None).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().any(|c| c.id == "group-public"));
        assert_eq!(
            store.conversation_page("", 1, 1, None).unwrap()[0].id,
            all[1].id
        );
        assert_eq!(
            store.conversation_page("旅行", 1, 0, None).unwrap()[0].id,
            a.id
        );
        assert_eq!(store.conversation_page("%", 10, 0, None).unwrap().len(), 1);
        let selected = [a.id.clone(), "group-internal".into()];
        let pinned = store.conversation_page("", 10, 0, Some(&selected)).unwrap();
        assert_eq!(pinned.len(), 1);
        assert_eq!(pinned[0].id, a.id);
        assert!(store
            .conversation_page("", 10, 0, Some(&[]))
            .unwrap()
            .is_empty());
        let matches = store.conversation_page("budget", 10, 0, None).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].id, b.id);
    }

    #[test]
    fn conversation_message_roundtrip() {
        let store = temp_store();
        let conv = store.create_conversation("测试会话", None).unwrap();
        let msg = ChatMessage {
            id: 0,
            role: Role::User,
            content: "你好".into(),
            parts: vec![],
            tool_calls: vec![],
            tool_results: vec![],
            created_at: None,
        };
        store.append_message(&conv.id, &msg).unwrap();
        let msgs = store.list_messages(&conv.id, 100).unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "你好");
        assert_eq!(msgs[0].role, Role::User);

        let with_tools = ChatMessage {
            id: 0,
            role: Role::Assistant,
            content: "查看文件".into(),
            parts: vec![],
            tool_calls: vec![ToolCallRecord {
                id: "t1".into(),
                name: "read_file".into(),
                args: json!({"path": "a"}),
            }],
            tool_results: vec![ToolResultRecord {
                tool_call_id: "t1".into(),
                name: "read_file".into(),
                content: "数据".into(),
                is_error: false,
                duration_ms: Some(310),
            }],
            created_at: None,
        };
        store.append_message(&conv.id, &with_tools).unwrap();
        let msgs = store.list_messages(&conv.id, 100).unwrap();
        assert_eq!(msgs[1].tool_calls.len(), 1);
        assert_eq!(msgs[1].tool_results[0].content, "数据");
        assert_eq!(msgs[1].tool_results[0].duration_ms, Some(310));
        let mut legacy = msgs.clone();
        legacy[1].tool_results[0].duration_ms = None;
        store.replace_messages(&conv.id, &legacy).unwrap();
        let restored = store.list_messages(&conv.id, 1).unwrap().pop().unwrap();
        assert_eq!(restored.id, msgs[1].id);
        assert_eq!(restored.tool_results[0].duration_ms, Some(310));
    }

    #[test]
    fn list_messages_returns_the_most_recent_limit_in_chronological_order() {
        let store = temp_store();
        let conversation = store.create_conversation("recent", None).unwrap();
        for index in 1..=5 {
            store
                .append_message(
                    &conversation.id,
                    &ChatMessage {
                        id: 0,
                        role: Role::User,
                        content: format!("message-{index}"),
                        parts: vec![],
                        tool_calls: vec![],
                        tool_results: vec![],
                        created_at: None,
                    },
                )
                .unwrap();
        }

        let messages = store.list_messages(&conversation.id, 3).unwrap();
        let contents = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>();

        assert_eq!(contents, vec!["message-3", "message-4", "message-5"]);
    }

    #[test]
    fn legacy_empty_tool_call_ids_are_paired_at_read_time() {
        let store = temp_store();
        let conversation = store.create_conversation("tools", None).unwrap();
        store
            .append_message(
                &conversation.id,
                &ChatMessage {
                    id: 0,
                    role: Role::Assistant,
                    content: "queued".into(),
                    parts: vec![],
                    tool_calls: vec![ToolCallRecord {
                        id: String::new(),
                        name: "generate_image".into(),
                        args: json!({"prompt": "rain"}),
                    }],
                    tool_results: vec![],
                    created_at: None,
                },
            )
            .unwrap();
        store
            .append_message(
                &conversation.id,
                &ChatMessage {
                    id: 0,
                    role: Role::User,
                    content: String::new(),
                    parts: vec![],
                    tool_calls: vec![],
                    tool_results: vec![ToolResultRecord {
                        tool_call_id: String::new(),
                        name: "generate_image".into(),
                        content: r#"{"queued":1}"#.into(),
                        is_error: false,
                        duration_ms: None,
                    }],
                    created_at: None,
                },
            )
            .unwrap();

        let messages = store.list_messages(&conversation.id, 10).unwrap();
        let call_id = messages[0].tool_calls[0].id.as_str();
        assert!(call_id.starts_with("repaired_call_"));
        assert_eq!(messages[1].tool_results[0].tool_call_id, call_id);
    }

    #[test]
    fn settings_kv() {
        let store = temp_store();
        assert_eq!(store.get_setting("provider.model").unwrap(), None);
        store
            .set_setting("provider.model", &json!("claude-sonnet"))
            .unwrap();
        assert_eq!(
            store.get_setting("provider.model").unwrap(),
            Some(json!("claude-sonnet"))
        );
        store
            .set_setting("provider.model", &json!("gpt-4o"))
            .unwrap();
        assert_eq!(
            store.get_setting("provider.model").unwrap(),
            Some(json!("gpt-4o"))
        );
    }

    fn image(
        id: &str,
        folder: &str,
        tags: &[&str],
        created_at: &str,
    ) -> worldbase_protocol::types::ImageEntry {
        worldbase_protocol::types::ImageEntry {
            id: id.into(),
            prompt: format!("prompt for {id}"),
            provider_id: Some("provider".into()),
            model: "image-model".into(),
            file: format!("{id}.png"),
            created_at: created_at.into(),
            folder: folder.into(),
            tags: tags.iter().map(|tag| (*tag).to_string()).collect(),
            meta: json!({ "mode": "generate", "size": "1024x1024" }),
        }
    }

    #[test]
    fn image_page_matches_gallery_folder_tag_search_and_paging_semantics() {
        let store = temp_store();
        store
            .add_image(&image(
                "root",
                "",
                &["red", "shared"],
                "2026-01-01T00:00:00Z",
            ))
            .unwrap();
        store
            .add_image(&image(
                "folder-new",
                "design",
                &["red", "blue"],
                "2026-01-03T00:00:00Z",
            ))
            .unwrap();
        store
            .add_image(&image(
                "folder-old",
                "design",
                &["blue", "shared"],
                "2026-01-02T00:00:00Z",
            ))
            .unwrap();

        let root = store
            .query_image_page(None, false, &[], None, 60, 0)
            .unwrap();
        assert_eq!(
            root.images
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["root"]
        );

        let all = store.query_image_page(None, true, &[], None, 2, 0).unwrap();
        assert_eq!(all.total, 3);
        assert_eq!(
            all.images
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["folder-new", "folder-old"]
        );
        assert_eq!(all.next_offset, Some(2));

        let tagged = store
            .query_image_page(
                Some("design"),
                false,
                &["red".into(), "blue".into()],
                None,
                60,
                0,
            )
            .unwrap();
        assert_eq!(tagged.images.len(), 1);
        assert_eq!(tagged.images[0].id, "folder-new");

        // A gallery search is global even when the caller was viewing root.
        let searched = store
            .query_image_page(None, false, &[], Some("folder-old"), 60, 0)
            .unwrap();
        assert_eq!(searched.images.len(), 1);
        assert_eq!(searched.images[0].id, "folder-old");
    }

    #[test]
    fn image_mirrors_round_trip_tags_folders_and_legacy_json() {
        let root =
            std::env::temp_dir().join(format!("worldbase-image-mirror-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&root.join("app.sqlite")).unwrap();
        let mut entry = image(
            "entry",
            "design",
            &["first", "second", "first"],
            "2026-01-01T00:00:00Z",
        );
        entry.meta = json!({
            "mode": "generate",
            "queueId": "studio-queue-roundtrip",
            "size": "1024x1024",
            "thumbName": "entry.thumb.webp"
        });
        std::fs::write(root.join(&entry.file), b"png").unwrap();
        store.add_image(&entry).unwrap();
        Store::write_image_library_mirror(&root, &entry).unwrap();
        store.create_image_folder("empty").unwrap();
        Store::write_image_folder_mirror(&root, &store.list_image_folders().unwrap()).unwrap();

        let mirror: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(root.join("entry.json")).unwrap())
                .unwrap();
        assert_eq!(mirror["folder"], "design");
        assert_eq!(mirror["tags"], json!(["first", "second"]));
        assert_eq!(mirror["thumbName"], "entry.thumb.webp");

        let restored = Store::open(&root.join("restored.sqlite")).unwrap();
        assert_eq!(restored.import_image_library_mirror(&root).unwrap(), 1);
        let loaded = restored.get_image("entry").unwrap().unwrap();
        assert_eq!(loaded.folder, "design");
        assert_eq!(loaded.tags, vec!["first", "second"]);
        assert_eq!(loaded.meta["thumbName"], "entry.thumb.webp");
        let matches = restored
            .query_images(None, None, Some("studio-queue-roundtrip"), 4)
            .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].meta["queueId"], "studio-queue-roundtrip");
        assert!(restored
            .list_image_folders()
            .unwrap()
            .iter()
            .any(|folder| folder.name == "empty"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn image_thumbnail_is_bounded_webp_and_records_source_dimensions() {
        let root = std::env::temp_dir().join(format!(
            "worldbase-image-thumbnail-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let original = image::RgbaImage::from_pixel(640, 480, image::Rgba([12, 34, 56, 255]));
        original.save(root.join("entry.png")).unwrap();

        let thumbnail = Store::write_image_library_thumbnail(&root, "entry", "entry.png").unwrap();

        assert_eq!(thumbnail.name, "entry.thumb.webp");
        assert_eq!((thumbnail.width, thumbnail.height), (640, 480));
        let decoded = image::open(root.join(&thumbnail.name)).unwrap();
        assert_eq!(decoded.dimensions(), (320, 240));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn image_mirror_reconciliation_updates_ts_edits_and_only_prunes_missing_files() {
        let root = std::env::temp_dir().join(format!(
            "worldbase-image-reconcile-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&root.join("app.sqlite")).unwrap();

        let tracked = image(
            "tracked",
            "rust-folder",
            &["rust-tag"],
            "2026-01-01T00:00:00Z",
        );
        let legacy = image(
            "legacy",
            "legacy-folder",
            &["legacy-tag"],
            "2026-01-02T00:00:00Z",
        );
        let missing = image(
            "missing",
            "stale-folder",
            &["stale-tag"],
            "2026-01-03T00:00:00Z",
        );
        std::fs::write(root.join(&tracked.file), b"png").unwrap();
        std::fs::write(root.join(&legacy.file), b"png").unwrap();
        store.add_image(&tracked).unwrap();
        store.add_image(&legacy).unwrap();
        store.add_image(&missing).unwrap();
        store.create_image_folder("obsolete-empty").unwrap();

        // This mirrors a TS-side metadata mutation after Rust had already
        // imported the original record. The legacy image deliberately has no
        // JSON mirror and must survive because its bytes still exist.
        std::fs::write(
            root.join("tracked.json"),
            serde_json::to_vec_pretty(&json!({
                "id": "tracked",
                "createdAt": "2026-01-04T00:00:00Z",
                "mode": "edit",
                "providerId": "typescript-provider",
                "model": "typescript-model",
                "prompt": "edited in TypeScript",
                "fileName": "tracked.png",
                "folder": "ts-folder",
                "tags": ["ts-tag", "shared"]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            root.join("folders.json"),
            serde_json::to_vec_pretty(&vec!["ts-folder", "ts-empty"]).unwrap(),
        )
        .unwrap();

        assert_eq!(store.import_image_library_mirror(&root).unwrap(), 1);
        let updated = store.get_image("tracked").unwrap().unwrap();
        assert_eq!(updated.prompt, "edited in TypeScript");
        assert_eq!(updated.folder, "ts-folder");
        assert_eq!(updated.tags, vec!["ts-tag", "shared"]);
        assert!(store.get_image("missing").unwrap().is_none());
        assert_eq!(
            store.get_image("legacy").unwrap().unwrap().folder,
            "legacy-folder"
        );

        let folders = store.list_image_folders().unwrap();
        assert!(folders
            .iter()
            .any(|folder| folder.name == "ts-empty" && folder.count == 0));
        assert!(!folders.iter().any(|folder| folder.name == "obsolete-empty"));
        assert!(folders.iter().any(|folder| folder.name == "legacy-folder"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn studio_task_queue_round_trips_and_drains_pending_requests() {
        let root =
            std::env::temp_dir().join(format!("worldbase-studio-tasks-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let previous_home = std::env::var_os("WORLDBASE_HOME");
        std::env::set_var("WORLDBASE_HOME", &root);
        let store = Store::open(&root.join("app.sqlite")).unwrap();

        let task = json!({
            "id": "task-1",
            "status": "queued",
            "createdAt": 10,
            "request": {
                "providerId": "provider",
                "model": "image-model",
                "prompt": "draw a tree",
                "size": "1024x1024",
                "mode": "generate"
            },
            "label": "draw a tree"
        });
        let mirror = root.join("studio-tasks.json");
        let legacy = json!([{ "id": "removed", "status": "error", "request": task["request"] }]);
        std::fs::write(&mirror, legacy.to_string()).unwrap();
        assert_eq!(store.load_studio_tasks().unwrap()[0]["id"], "removed");

        // Invalid rows are filtered; lifecycle rows and result entries survive
        // so mobile chat and Studio can render the same task state.
        let successful = json!({
            "id": "success",
            "status": "success",
            "createdAt": 12,
            "request": task["request"],
            "entries": [{ "id": "image-1", "prompt": "draw a tree" }]
        });
        store
            .save_studio_tasks(&[
                task.clone(),
                json!({ "id": "running", "status": "running", "createdAt": 11, "request": task["request"] }),
                successful,
                json!({ "id": "invalid", "status": "queued" }),
            ])
            .unwrap();
        let loaded = store.load_studio_tasks().unwrap();
        assert_eq!(loaded.len(), 3);
        assert_eq!(loaded[0]["id"], "task-1");
        assert_eq!(loaded[0]["entries"], json!([]));
        assert_eq!(loaded[1]["id"], "running");
        assert_eq!(loaded[2]["status"], "success");
        assert_eq!(loaded[2]["entries"][0]["id"], "image-1");

        let request = json!({
            "providerId": "provider",
            "model": "image-model",
            "mode": "generate",
            "prompt": "queued by agent",
            "size": "1024x1024"
        });
        assert_eq!(
            store
                .enqueue_studio_pending_tasks(&[request.clone()])
                .unwrap(),
            1
        );
        assert_eq!(store.drain_studio_pending_tasks().unwrap(), vec![request]);
        assert!(store.drain_studio_pending_tasks().unwrap().is_empty());

        // A stale legacy mirror must not restore a deleted task on restart.
        store.save_studio_tasks(&[]).unwrap();
        drop(store);
        std::fs::write(&mirror, legacy.to_string()).unwrap();
        let reopened = Store::open(&root.join("app.sqlite")).unwrap();
        assert!(reopened.load_studio_tasks().unwrap().is_empty());
        drop(reopened);

        match previous_home {
            Some(value) => std::env::set_var("WORLDBASE_HOME", value),
            None => std::env::remove_var("WORLDBASE_HOME"),
        }
        let _ = std::fs::remove_dir_all(root);
    }
}
