//! Store 上的 embedding 管线数据访问（design §6.3–§6.5、§10）。
//!
//! Electron 与 Rust 打开同一个 `agent-memory/memory.sqlite`，因此本模块
//! 的表结构与状态机必须与 TypeScript 侧 `MemoryStore` 保持一致：
//! 事实写入与任务入队同一事务，`embedding_jobs` 通过即时事务认领实现
//! 跨进程安全的多消费者队列。

use super::vector::now_iso;
use super::Store;
use anyhow::{anyhow, Result};
use rusqlite::{
    params, params_from_iter, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};

pub const EMBEDDING_SOURCE_MEMORY: &str = "memory";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingDocumentRow {
    pub id: String,
    pub source_type: String,
    pub source_id: String,
    pub scope_type: String,
    pub scope_id: String,
    pub embedding_text: String,
    pub content_hash: String,
    pub active_generation_id: Option<String>,
    pub status: String,
    pub retry_count: i64,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingJobRow {
    pub id: i64,
    pub document_id: String,
    pub generation_id: String,
    pub status: String,
    pub attempts: i64,
    pub next_retry_at: Option<String>,
    pub error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingGenerationRow {
    pub id: String,
    pub provider_id: String,
    pub model_id: String,
    pub model_revision: Option<String>,
    pub dimensions: i64,
    pub distance_metric: String,
    pub normalized: bool,
    pub preprocess_version: String,
    pub index_path: String,
    pub status: String,
    pub total_documents: i64,
    pub indexed_documents: i64,
    pub failed_documents: i64,
    pub created_at: String,
    pub activated_at: Option<String>,
    pub config_fingerprint: String,
}

impl EmbeddingGenerationRow {
    pub fn matches_config(
        &self,
        config: &worldbase_protocol::types::MemoryEmbeddingRuntimeConfig,
    ) -> bool {
        self.preprocess_version == super::EMBEDDING_PREPROCESS_VERSION
            && self.config_fingerprint
                == embedding_config_fingerprint(config, self.dimensions as u32)
    }
}

pub(crate) fn embedding_config_fingerprint(
    config: &worldbase_protocol::types::MemoryEmbeddingRuntimeConfig,
    dimensions: u32,
) -> String {
    // Credentials can rotate without changing the vector space. Endpoints,
    // model, dimensions and preprocessing cannot.
    content_hash_of(&serde_json::json!({
        "provider": config.provider_id, "endpoint": config.base_url.trim().trim_end_matches('/'),
        "model": config.model_id, "dimensions": config.dimensions.unwrap_or(dimensions),
        "distance": config.distance.as_deref().unwrap_or("cosine"),
        "normalized": config.normalized.unwrap_or(false),
        "queryPrefix": config.query_prefix.as_deref().unwrap_or(""),
        "documentPrefix": config.document_prefix.as_deref().unwrap_or(""),
        "preprocess": super::EMBEDDING_PREPROCESS_VERSION,
    }).to_string())
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum EmbeddingSyncOutcome {
    /// 文档未变化且已索引，无需任何动作。
    AlreadyIndexed,
    /// 创建/刷新了文档并入队新任务。
    Queued,
    /// 没有可用的 generation：只保存文档事实，不入队（design §7.3）。
    StoredWithoutGeneration,
}

static SYNC_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub(crate) fn content_hash_of(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(crate) fn document_id_for(source_type: &str, source_id: &str) -> String {
    format!("{source_type}:{source_id}")
}

// Retain a short audit trail, not a copy of the lifetime write stream.
// rowid is insertion order, independent of wall-clock changes.
const TRIM_EVENTS: &str = "DELETE FROM memory_events WHERE rowid <=
    (SELECT rowid FROM memory_events ORDER BY rowid DESC LIMIT 1 OFFSET 2048)";

fn current_target(conn: &Connection) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT id FROM embedding_generations WHERE status IN ('building','active')
         ORDER BY (status='building') DESC, created_at DESC, rowid DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?)
}

/// Upgrade queues created before jobs were coalesced. Keep the newest job
/// per document for the current target; failed jobs still need explicit retry.
pub(super) fn compact_embedding_history(conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(TRIM_EVENTS, [])?;
    tx.execute(
        "DELETE FROM embedding_jobs WHERE id NOT IN (
            SELECT MAX(j.id) FROM embedding_jobs j
            JOIN embedding_documents d ON d.id=j.document_id
            WHERE j.generation_id=?1 GROUP BY j.document_id
        )",
        [current_target(&tx)?],
    )?;
    tx.commit()?;
    Store::prune_retired_generations(conn);
    Ok(())
}

impl Store {
    pub(crate) fn memory_embedding_text(
        entry: &worldbase_protocol::types::WorkspaceMemoryEntry,
    ) -> String {
        // Keep the derived document address stable without indexing any
        // sender-controlled content from an incorrectly attributed IM turn.
        if super::traces::unverified(entry) {
            return Self::build_embedding_text("step", "", None, &[], None);
        }
        if super::ingest::legacy_im_entry(entry) {
            return Self::build_embedding_text("user", "", None, &[], None);
        }
        // Old generated titles/summaries can themselves span two sentences.
        // For an unverified preference only its generic category is indexable.
        if entry.memory_type == "user_trait" && super::ingest::for_recall(entry.clone()).is_none() {
            return Self::build_embedding_text("", "", None, &entry.tags, None);
        }
        Self::build_embedding_text(
            &entry.title,
            &entry.summary,
            super::model_memory_details(entry),
            &entry.tags,
            None,
        )
    }

    /// 共享记忆主库的文件路径（`agent-memory/memory.sqlite`）。
    pub fn memory_database_file(&self) -> std::path::PathBuf {
        self.memory_path.clone()
    }

    // ---------- document pipeline ----------

    /// 规范化可检索文本（design §7.5）。与 TypeScript 侧使用相同的默认
    /// 前缀 `passage: `，保证同一内容在两侧产生一致的 content_hash。
    pub fn build_embedding_text(
        title: &str,
        summary: &str,
        details: Option<&str>,
        tags: &[String],
        document_prefix: Option<&str>,
    ) -> String {
        let prefix = document_prefix.unwrap_or("passage: ");
        let safe_title = super::ingest::model_memory_title(title, summary);
        let title = safe_title.as_deref().unwrap_or(title);
        let parts: Vec<String> = [title, summary, details.unwrap_or(""), &tags.join(" ")]
            .iter()
            .map(|part| part.trim())
            .filter(|part| !part.is_empty())
            .map(|part| part.to_string())
            .collect();
        let body: String = parts
            .iter()
            .map(|part| part.split_whitespace().collect::<Vec<_>>().join(" "))
            .collect::<Vec<_>>()
            .join("。");
        let text = format!("{prefix}{body}");
        if worldbase_privacy::has_unresolved_mask(&text) {
            return "[REDACTED]".into();
        }
        text
    }

    /// 当前写入目标 generation：优先 building（重建中），否则 active。
    pub fn target_embedding_generation(&self) -> Result<Option<EmbeddingGenerationRow>> {
        let conn = self.memory_conn.lock().unwrap();
        let query = |status: &str| -> Result<Option<EmbeddingGenerationRow>> {
            let mut statement = conn.prepare(&format!(
                "SELECT * FROM embedding_generations WHERE status = '{status}'
                 ORDER BY created_at DESC LIMIT 1"
            ))?;
            let mut rows = statement.query([])?;
            Ok(match rows.next()? {
                Some(row) => Some(row_to_generation(row)?),
                None => None,
            })
        };
        if let Some(generation) = query("building")? {
            return Ok(Some(generation));
        }
        query("active")
    }

    /// 在同一事务内创建/刷新 embedding 文档并入队任务。
    pub(crate) fn sync_embedding_document_in_tx(
        conn: &Transaction<'_>,
        source_type: &str,
        source_id: &str,
        scope_type: &str,
        scope_id: &str,
        embedding_text: &str,
    ) -> Result<EmbeddingSyncOutcome> {
        let hash = content_hash_of(embedding_text);
        let existing: Option<(String, String, Option<String>, String, String, String)> = conn
            .query_row(
                "SELECT id, content_hash, active_generation_id, status, scope_type, scope_id
                 FROM embedding_documents WHERE source_type = ?1 AND source_id = ?2",
                params![source_type, source_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()?;

        let generation = current_target(conn)?;
        if let Some((id, old_hash, active, status, old_type, old_id)) = &existing {
            if old_hash == &hash && old_type == scope_type && old_id == scope_id {
                let Some(target) = generation.as_deref() else {
                    return Ok(EmbeddingSyncOutcome::StoredWithoutGeneration);
                };
                if status == "indexed" && active.as_deref() == Some(target) {
                    return Ok(EmbeddingSyncOutcome::AlreadyIndexed);
                }
                // Reaffirming a fact must not duplicate a request, restart
                // backoff or unstick a permanently failed provider.
                let pending: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM embedding_jobs
                     WHERE document_id=?1 AND generation_id=?2
                     AND status IN ('queued','running','retry','failed'))",
                    params![id, target],
                    |r| r.get(0),
                )?;
                if pending {
                    return Ok(EmbeddingSyncOutcome::Queued);
                }
            }
        }

        let document_id = existing
            .as_ref()
            .map(|(id, _, _, _, _, _)| id.clone())
            .unwrap_or_else(|| document_id_for(source_type, source_id));
        let now = now_iso();
        conn.execute(
            r#"
            INSERT INTO embedding_documents (
                id, source_type, source_id, scope_type, scope_id,
                embedding_text, content_hash, active_generation_id, status,
                retry_count, last_error, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'queued', 0, NULL, ?9, ?10)
            ON CONFLICT(id) DO UPDATE SET
                scope_type = excluded.scope_type,
                scope_id = excluded.scope_id,
                embedding_text = excluded.embedding_text,
                content_hash = excluded.content_hash,
                status = 'queued',
                retry_count = 0,
                last_error = NULL,
                updated_at = excluded.updated_at
            "#,
            params![
                document_id,
                source_type,
                source_id,
                scope_type,
                scope_id,
                embedding_text,
                hash,
                existing
                    .as_ref()
                    .and_then(|(_, _, active, _, _, _)| active.clone()),
                now,
                now
            ],
        )?;

        // Replacing a projection also invalidates any in-flight claim.
        // AUTOINCREMENT assigns the replacement a fresh, non-reusable ID.
        conn.execute(
            "DELETE FROM embedding_jobs WHERE document_id=?1",
            [&document_id],
        )?;
        match generation {
            Some(generation_id) => {
                conn.execute(
                    "INSERT INTO embedding_jobs
                        (document_id, generation_id, status, attempts, created_at, updated_at)
                     VALUES (?1, ?2, 'queued', 0, ?3, ?3)",
                    params![document_id, generation_id, now],
                )?;
                Ok(EmbeddingSyncOutcome::Queued)
            }
            None => Ok(EmbeddingSyncOutcome::StoredWithoutGeneration),
        }
    }

    /// 记录一条审计事件（design §5.1 `memory_events`）。
    pub fn record_memory_event(&self, event_type: &str, entry_id: Option<&str>, detail_json: &str) {
        let sequence = SYNC_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let id = format!("evt_{}{:x}", now_iso(), sequence);
        let mut conn = self.memory_conn.lock().unwrap();
        let Ok(tx) = conn.transaction() else { return };
        let detail = if detail_json.len() <= 4096 {
            detail_json
        } else {
            "{}"
        };
        if tx
            .execute(
                "INSERT INTO memory_events (id, entry_id, event_type, detail_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, entry_id, event_type, detail, now_iso()],
            )
            .is_ok()
            && tx.execute(TRIM_EVENTS, []).is_ok()
        {
            let _ = tx.commit();
        }
    }

    // ---------- generation CRUD ----------

    pub fn insert_embedding_generation(&self, generation: &EmbeddingGenerationRow) -> Result<()> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if generation.status == "building" {
            tx.execute(
                "UPDATE embedding_generations SET status='retired' WHERE status='building'",
                [],
            )?;
            // Jobs and failures belong to one vector space. The previous
            // active index remains readable until the new build is complete.
            tx.execute("DELETE FROM embedding_jobs", [])?;
            tx.execute(
                "UPDATE embedding_documents SET status='queued', retry_count=0, last_error=NULL
                        WHERE status='failed' OR last_error IS NOT NULL",
                [],
            )?;
        }
        tx.execute(
            r#"
            INSERT INTO embedding_generations (
                id, provider_id, model_id, model_revision, dimensions, distance_metric,
                normalized, preprocess_version, index_path, status, total_documents,
                indexed_documents, failed_documents, created_at, activated_at, config_fingerprint
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, 0, 0, ?11, ?12, ?13)
            "#,
            params![
                generation.id,
                generation.provider_id,
                generation.model_id,
                generation.model_revision,
                generation.dimensions,
                generation.distance_metric,
                if generation.normalized { 1i64 } else { 0i64 },
                generation.preprocess_version,
                generation.index_path,
                generation.status,
                generation.created_at,
                generation.activated_at,
                generation.config_fingerprint,
            ],
        )?;
        tx.commit()?;
        Self::prune_retired_generations(&conn);
        Ok(())
    }

    /// Promote only a complete, still-current build. A stale worker cannot
    /// retire the replacement or switch back after a model change.
    pub(super) fn promote_ready_generation(&self, id: &str) -> Result<()> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if current_target(&tx)?.as_deref() != Some(id) {
            return Ok(());
        }
        let promoted = tx.execute(
            "UPDATE embedding_generations SET status='active', activated_at=?2,
             total_documents=(SELECT COUNT(*) FROM embedding_documents WHERE source_type='memory'),
             indexed_documents=(SELECT COUNT(*) FROM embedding_documents WHERE source_type='memory'), failed_documents=0
             WHERE id=?1 AND status='building' AND EXISTS(SELECT 1 FROM embedding_documents WHERE source_type='memory')
               AND NOT EXISTS (SELECT 1 FROM embedding_documents
                   WHERE source_type='memory' AND (status!='indexed' OR active_generation_id IS NOT ?1))",
            params![id, now_iso()],
        )?;
        if promoted == 0 {
            return Ok(());
        }
        tx.execute(
            "UPDATE embedding_generations SET status='retired'
                    WHERE status='active' AND id!=?1",
            [id],
        )?;
        tx.commit()?;
        Self::prune_retired_generations(&conn);
        Ok(())
    }

    // Cleanup also covers a partially built generation abandoned by a second
    // model switch. Keep two metadata rows for diagnostics. Failed drops leave
    // metadata intact so a later switch can retry without losing ownership.
    fn prune_retired_generations(conn: &Connection) {
        if let Err(error) = Self::try_prune_retired_generations(conn) {
            tracing::warn!(%error, "retired memory index cleanup deferred");
        }
    }

    fn try_prune_retired_generations(conn: &Connection) -> Result<()> {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        let retired = {
            let mut stmt =
                tx.prepare("SELECT id FROM embedding_generations WHERE status='retired'")?;
            let ids = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            ids
        };
        if retired.is_empty() {
            return Ok(());
        }
        let path = std::path::Path::new(conn.path().unwrap_or_default());
        if !path.as_os_str().is_empty() && super::vector::vector_database_path(path).exists() {
            let mut index = super::vector::VectorIndex::open(path)?;
            // Older builds sanitized generation IDs before creating tables.
            // Never drop a retired ID's table if a live ID maps to that name.
            let mut stmt =
                tx.prepare("SELECT id FROM embedding_generations WHERE status!='retired'")?;
            let live_tables = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .map(|id| {
                    id.map(|id| super::vector::VectorIndex::table_name(&id).to_ascii_lowercase())
                })
                .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
            for id in &retired {
                if !live_tables
                    .contains(&super::vector::VectorIndex::table_name(id).to_ascii_lowercase())
                {
                    index.try_drop_generation(id)?;
                }
            }
        }
        tx.execute(
            "DELETE FROM embedding_jobs WHERE generation_id IN
            (SELECT id FROM embedding_generations WHERE status='retired')",
            [],
        )?;
        tx.execute("DELETE FROM embedding_generations WHERE status='retired' AND rowid NOT IN
            (SELECT rowid FROM embedding_generations WHERE status='retired' ORDER BY rowid DESC LIMIT 2)", [])?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_embedding_generation(&self, id: &str) -> Result<Option<EmbeddingGenerationRow>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut statement = conn.prepare("SELECT * FROM embedding_generations WHERE id = ?1")?;
        let mut rows = statement.query(params![id])?;
        Ok(match rows.next()? {
            Some(row) => Some(row_to_generation(row)?),
            None => None,
        })
    }

    pub fn active_embedding_generation(&self) -> Result<Option<EmbeddingGenerationRow>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT * FROM embedding_generations WHERE status = 'active'
             ORDER BY created_at DESC LIMIT 1",
        )?;
        let mut rows = statement.query([])?;
        Ok(match rows.next()? {
            Some(row) => Some(row_to_generation(row)?),
            None => None,
        })
    }

    pub fn list_embedding_generations(&self) -> Result<Vec<EmbeddingGenerationRow>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut statement =
            conn.prepare("SELECT * FROM embedding_generations ORDER BY created_at DESC")?;
        let rows = statement.query_map([], row_to_generation)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn update_embedding_generation(
        &self,
        id: &str,
        patch: &EmbeddingGenerationPatch,
    ) -> Result<()> {
        let current = self
            .get_embedding_generation(id)?
            .ok_or_else(|| anyhow!("generation {id} not found"))?;
        self.memory_conn.lock().unwrap().execute(
            r#"
            UPDATE embedding_generations SET
                status = ?1, total_documents = ?2, indexed_documents = ?3,
                failed_documents = ?4, dimensions = ?5, activated_at = ?6
            WHERE id = ?7
            "#,
            params![
                patch.status.clone().unwrap_or(current.status),
                patch.total_documents.unwrap_or(current.total_documents),
                patch.indexed_documents.unwrap_or(current.indexed_documents),
                patch.failed_documents.unwrap_or(current.failed_documents),
                patch.dimensions.unwrap_or(current.dimensions),
                patch.activated_at.clone().or(current.activated_at),
                id
            ],
        )?;
        Ok(())
    }

    /// 后台任务结束后重算 generation 进度计数。
    pub fn refresh_embedding_generation_totals(&self, generation_id: &str) -> Result<()> {
        let conn = self.memory_conn.lock().unwrap();
        let total: i64 = conn.query_row(
            "SELECT COUNT(*) FROM embedding_documents WHERE source_type='memory'",
            [],
            |row| row.get(0),
        )?;
        let indexed: i64 = conn.query_row(
            "SELECT COUNT(*) FROM embedding_documents
             WHERE source_type='memory' AND status = 'indexed' AND active_generation_id = ?1",
            params![generation_id],
            |row| row.get(0),
        )?;
        let failed: i64 = conn.query_row(
            "SELECT COUNT(*) FROM embedding_documents WHERE source_type='memory' AND status = 'failed'",
            [],
            |row| row.get(0),
        )?;
        conn.execute(
            "UPDATE embedding_generations
             SET total_documents = ?2, indexed_documents = ?3, failed_documents = ?4
             WHERE id = ?1",
            params![generation_id, total, indexed, failed],
        )?;
        Ok(())
    }

    // ---------- document/job reads ----------

    pub fn get_embedding_document(
        &self,
        source_type: &str,
        source_id: &str,
    ) -> Result<Option<EmbeddingDocumentRow>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT * FROM embedding_documents WHERE source_type = ?1 AND source_id = ?2",
        )?;
        let mut rows = statement.query(params![source_type, source_id])?;
        Ok(match rows.next()? {
            Some(row) => Some(row_to_document(row)?),
            None => None,
        })
    }

    pub fn list_embedding_documents(&self) -> Result<Vec<EmbeddingDocumentRow>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut statement =
            conn.prepare("SELECT * FROM embedding_documents ORDER BY updated_at ASC")?;
        let rows = statement.query_map([], row_to_document)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn get_embedding_documents_by_ids(
        &self,
        ids: &[String],
    ) -> Result<Vec<EmbeddingDocumentRow>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = std::iter::repeat("?")
            .take(ids.len())
            .collect::<Vec<_>>()
            .join(", ");
        let conn = self.memory_conn.lock().unwrap();
        let mut statement = conn.prepare(&format!(
            "SELECT * FROM embedding_documents WHERE id IN ({placeholders})"
        ))?;
        let rows = statement.query_map(params_from_iter(ids.iter()), row_to_document)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// A saved projection may have been queued by an older build which
    /// embedded private transcript details. Rebuild from the source on the
    /// last local step before sending a batch, including retries and reindexes.
    pub(crate) fn prepare_embedding_batch(
        &self,
        ids: &[String],
    ) -> Result<Vec<EmbeddingDocumentRow>> {
        let documents = self.get_embedding_documents_by_ids(ids)?;
        let mut prepared = Vec::with_capacity(documents.len());
        for mut document in documents {
            if document.source_type == EMBEDDING_SOURCE_MEMORY {
                let Some(entry) = self.get_workspace_memory(&document.source_id)? else {
                    continue;
                };
                if entry.lifecycle.status != "active"
                    || entry.scope_type != document.scope_type
                    || entry.scope_id != document.scope_id
                {
                    continue;
                }
                let text = Self::memory_embedding_text(&entry);
                if text != document.embedding_text {
                    let hash = content_hash_of(&text);
                    let updated = self.memory_conn.lock().unwrap().execute(
                        "UPDATE embedding_documents SET embedding_text = ?1, content_hash = ?2
                         WHERE id = ?3 AND content_hash = ?4 AND scope_type = ?5 AND scope_id = ?6",
                        params![
                            text,
                            hash,
                            document.id,
                            document.content_hash,
                            entry.scope_type,
                            entry.scope_id
                        ],
                    )?;
                    if updated == 0 {
                        continue;
                    }
                    document.embedding_text = text;
                    document.content_hash = hash;
                }
            } else {
                // A projection alone is not authority to export its contents.
                continue;
            }
            prepared.push(document);
        }
        Ok(prepared)
    }

    pub fn upsert_embedding_document(&self, document: &EmbeddingDocumentRow) -> Result<()> {
        self.memory_conn.lock().unwrap().execute(
            r#"
            INSERT INTO embedding_documents (
                id, source_type, source_id, scope_type, scope_id,
                embedding_text, content_hash, active_generation_id, status,
                retry_count, last_error, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            ON CONFLICT(id) DO UPDATE SET
                scope_type = excluded.scope_type,
                scope_id = excluded.scope_id,
                embedding_text = excluded.embedding_text,
                content_hash = excluded.content_hash,
                active_generation_id = excluded.active_generation_id,
                status = excluded.status,
                retry_count = excluded.retry_count,
                last_error = excluded.last_error,
                updated_at = excluded.updated_at
            "#,
            params![
                document.id,
                document.source_type,
                document.source_id,
                document.scope_type,
                document.scope_id,
                document.embedding_text,
                document.content_hash,
                document.active_generation_id,
                document.status,
                document.retry_count,
                document.last_error,
                document.created_at,
                document.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_embedding_document(&self, id: &str) -> Result<()> {
        let conn = self.memory_conn.lock().unwrap();
        conn.execute(
            "DELETE FROM embedding_jobs WHERE document_id = ?1",
            params![id],
        )?;
        conn.execute("DELETE FROM embedding_documents WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// 即时事务认领到期任务；跨进程（Electron/CLI 并存）时同一任务只会被
    /// 一个消费者取走。
    pub fn claim_due_embedding_jobs(
        &self,
        generation_id: &str,
        limit: u32,
    ) -> Result<Vec<EmbeddingJobRow>> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if current_target(&tx)?.as_deref() != Some(generation_id) {
            return Ok(Vec::new());
        }
        let now = now_iso();
        // Recover claims abandoned by a crashed worker. The provider timeout
        // is 30s, shorter than this lease; another live batch is not stolen.
        tx.execute("UPDATE embedding_jobs SET status = 'retry' WHERE generation_id = ?1 AND status = 'running' AND julianday(updated_at) < julianday(?2, '-2 minutes')", params![generation_id, now])?;
        let mut statement = tx.prepare(
            "SELECT j.* FROM embedding_jobs j JOIN embedding_documents d ON d.id=j.document_id
             WHERE d.source_type='memory' AND j.generation_id = ?3 AND j.status IN ('queued', 'retry')
               AND (j.next_retry_at IS NULL OR j.next_retry_at <= ?1)
             ORDER BY j.id ASC LIMIT ?2",
        )?;
        let rows = statement
            .query_map(params![now, limit, generation_id], row_to_job)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        for job in &rows {
            tx.execute(
                "UPDATE embedding_jobs SET status = 'running', updated_at = ?2 WHERE id = ?1",
                params![job.id, now],
            )?;
        }
        tx.commit()?;
        Ok(rows
            .into_iter()
            .map(|mut job| {
                job.status = "running".into();
                job.updated_at = now.clone();
                job
            })
            .collect())
    }

    pub fn update_embedding_job_status(
        &self,
        id: i64,
        status: &str,
        attempts: i64,
        next_retry_at: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<()> {
        self.memory_conn.lock().unwrap().execute(
            "UPDATE embedding_jobs
             SET status = ?2, attempts = ?3, next_retry_at = ?4, error_message = ?5, updated_at = ?6
             WHERE id = ?1",
            params![
                id,
                status,
                attempts,
                next_retry_at,
                error_message,
                now_iso()
            ],
        )?;
        Ok(())
    }

    pub fn count_embedding_jobs_by_status(&self) -> Result<std::collections::HashMap<String, i64>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut statement =
            conn.prepare("SELECT status, COUNT(*) FROM embedding_jobs GROUP BY status")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?)
    }

    /// 为目标 generation 补建缺失的任务（generation 引导创建、或文档先于
    /// generation 存在时）。幂等：已有未完成任务/已索引文档不会重复入队。
    pub fn backfill_embedding_jobs(&self, generation_id: &str) -> Result<u32> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if current_target(&tx)?.as_deref() != Some(generation_id) {
            return Ok(0);
        }
        tx.execute(
            "DELETE FROM embedding_jobs WHERE generation_id=?1
             AND (status='canceled' OR (status='succeeded' AND NOT EXISTS (
                 SELECT 1 FROM embedding_documents d WHERE d.id=embedding_jobs.document_id
                 AND d.status='indexed' AND d.active_generation_id=?1)))",
            [generation_id],
        )?;
        let enqueued = tx.execute(
            "INSERT INTO embedding_jobs
                 (document_id, generation_id, status, attempts, created_at, updated_at)
             SELECT d.id, ?1, 'queued', 0, ?2, ?2 FROM embedding_documents d
             WHERE d.source_type='memory' AND (d.status!='indexed' OR d.active_generation_id IS NOT ?1)
               AND NOT EXISTS (SELECT 1 FROM embedding_jobs j
                   WHERE j.document_id=d.id AND j.generation_id=?1)",
            params![generation_id, now_iso()],
        )? as u32;
        tx.commit()?;
        Ok(enqueued)
    }

    pub(crate) fn embedding_job_counts(
        &self,
        generation_id: Option<&str>,
    ) -> Result<std::collections::HashMap<String, i64>> {
        let conn = self.memory_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT j.status, COUNT(*) FROM embedding_jobs j JOIN embedding_documents d ON d.id=j.document_id
                WHERE d.source_type='memory' AND j.generation_id = ?1 GROUP BY j.status",
        )?;
        let rows = stmt.query_map(params![generation_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn embedding_document_counts(
        &self,
        generation_id: Option<&str>,
    ) -> Result<(usize, usize, usize, Option<String>)> {
        let conn = self.memory_conn.lock().unwrap();
        let (total, indexed, failed) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(status = 'indexed' AND active_generation_id = ?1), 0),
                COALESCE(SUM(status = 'failed' AND ?1 IS NOT NULL), 0) FROM embedding_documents WHERE source_type='memory'",
            params![generation_id], |row| Ok((row.get::<_, i64>(0)? as usize, row.get::<_, i64>(1)? as usize, row.get::<_, i64>(2)? as usize)),
        )?;
        // A legacy generation may have saved an echoed provider response.
        // Do not surface that text while waiting for the protected rebuild.
        let error = conn.query_row(
            "SELECT d.last_error FROM embedding_documents d JOIN embedding_jobs j ON d.id=j.document_id
              WHERE d.source_type='memory' AND j.generation_id=?1 AND d.last_error IS NOT NULL
              ORDER BY d.updated_at DESC LIMIT 1", [generation_id], |row| row.get::<_, String>(0)).optional()?;
        Ok((total, indexed, failed, error))
    }

    pub fn retry_failed_embedding_jobs(&self) -> Result<()> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("UPDATE embedding_jobs SET status = 'queued', attempts = 0, next_retry_at = NULL, error_message = NULL WHERE status = 'failed' AND generation_id IN (SELECT id FROM embedding_generations WHERE status IN ('active', 'building'))", [])?;
        tx.execute("UPDATE embedding_documents SET status = 'queued', retry_count = 0, last_error = NULL WHERE status = 'failed'", [])?;
        tx.commit()?;
        Ok(())
    }

    pub fn cancel_other_embedding_jobs(&self, generation_id: &str) -> Result<()> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if current_target(&tx)?.as_deref() != Some(generation_id) {
            return Ok(());
        }
        tx.execute(
            "DELETE FROM embedding_jobs WHERE generation_id!=?1",
            [generation_id],
        )?;
        tx.execute(
            "UPDATE embedding_generations SET status='retired' WHERE id!=?1 AND status='building'",
            [generation_id],
        )?;
        tx.commit()?;
        Self::prune_retired_generations(&conn);
        Ok(())
    }

    fn owns_claim(tx: &Transaction<'_>, job: &EmbeddingJobRow) -> Result<bool> {
        Ok(
            current_target(tx)?.as_deref() == Some(job.generation_id.as_str())
                && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM embedding_jobs WHERE id=?1 AND document_id=?2
                   AND generation_id=?3 AND status='running' AND updated_at=?4)",
                    params![job.id, job.document_id, job.generation_id, job.updated_at],
                    |row| row.get(0),
                )?,
        )
    }

    /// Before every HTTP subrequest, including adaptive retries, revalidate
    /// the lease, the projection, and the live source in one read snapshot.
    /// An edited, expired or forgotten document invalidates the batch.
    pub(super) fn embedding_claims_current(
        &self,
        claims: &[(EmbeddingJobRow, String)],
    ) -> Result<bool> {
        let Some((first, _)) = claims.first() else {
            return Ok(true); // query or health check
        };
        let conn = self.memory_conn.lock().unwrap();
        let tx = conn.unchecked_transaction()?;
        if current_target(&tx)?.as_deref() != Some(&first.generation_id) {
            return Ok(false);
        }
        let mut stmt = tx.prepare(
            "SELECT EXISTS(SELECT 1 FROM embedding_jobs j
              JOIN embedding_documents d ON d.id=j.document_id AND d.source_type='memory'
              JOIN memory_entries e ON e.id=d.source_id AND e.scope_type=d.scope_type AND e.scope_id=d.scope_id
              WHERE j.id=?1 AND j.document_id=?2 AND j.generation_id=?3 AND j.status='running'
                AND j.updated_at=?4 AND d.content_hash=?5 AND e.status='active'
                AND (e.expires_at IS NULL OR julianday(e.expires_at)>julianday('now')))"
        )?;
        for (job, hash) in claims {
            let valid: bool = stmt.query_row(
                params![
                    job.id,
                    job.document_id,
                    first.generation_id,
                    job.updated_at,
                    hash
                ],
                |row| row.get(0),
            )?;
            if !valid {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(super) fn release_embedding_claim(
        &self,
        job: &EmbeddingJobRow,
        status: &str,
    ) -> Result<()> {
        self.memory_conn.lock().unwrap().execute(
            "UPDATE embedding_jobs SET status=?2, updated_at=?3
             WHERE id=?1 AND status='running' AND updated_at=?4",
            params![job.id, status, now_iso(), job.updated_at],
        )?;
        Ok(())
    }

    pub fn complete_embedding_job(
        &self,
        job: &EmbeddingJobRow,
        document: &EmbeddingDocumentRow,
    ) -> Result<bool> {
        self.commit_embedding_result(job, document, || Ok(()))
    }

    /// Take the main database writer lease *before* touching the derived
    /// index. Old HTTP responses can neither overwrite nor delete a newer
    /// vector, even after a lease timeout, an edit-back or ID reuse.
    pub(super) fn commit_embedding_result(
        &self,
        job: &EmbeddingJobRow,
        document: &EmbeddingDocumentRow,
        write_vector: impl FnOnce() -> Result<()>,
    ) -> Result<bool> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if job.document_id != document.id || !Self::owns_claim(&tx, job)? {
            return Ok(false);
        }
        let updated = tx.execute(
            "UPDATE embedding_documents SET status='indexed', active_generation_id=?2,
                last_error=NULL, retry_count=0, updated_at=?3
             WHERE id=?1 AND content_hash=?4 AND scope_type=?5 AND scope_id=?6",
            params![
                document.id,
                job.generation_id,
                now_iso(),
                document.content_hash,
                document.scope_type,
                document.scope_id
            ],
        )?;
        if updated > 0 {
            write_vector()?;
        }
        tx.execute(
            "UPDATE embedding_jobs SET status=?2, attempts=attempts+1,
            error_message=NULL, next_retry_at=NULL, updated_at=?3 WHERE id=?1",
            params![
                job.id,
                if updated > 0 { "succeeded" } else { "canceled" },
                now_iso()
            ],
        )?;
        tx.commit()?;
        Ok(updated > 0)
    }

    pub fn fail_embedding_job(
        &self,
        job: &EmbeddingJobRow,
        error: &str,
        terminal: bool,
        retry_at: Option<&str>,
    ) -> Result<()> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !Self::owns_claim(&tx, job)? {
            return Ok(());
        }
        let error: String = error.chars().take(512).collect();
        tx.execute(
            "UPDATE embedding_jobs SET status=?2, attempts=?3, next_retry_at=?4,
            error_message=?5, updated_at=?6 WHERE id=?1",
            params![
                job.id,
                if terminal { "failed" } else { "retry" },
                job.attempts + 1,
                retry_at,
                error,
                now_iso()
            ],
        )?;
        tx.execute(
            "UPDATE embedding_documents SET status=?2, retry_count=?3, last_error=?4,
            updated_at=?5 WHERE id=?1",
            params![
                job.document_id,
                if terminal { "failed" } else { "queued" },
                job.attempts + 1,
                error,
                now_iso()
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Upgrade pre-embedding memories without rewriting their original text or
    /// timestamps. Jobs will be backfilled once a model generation exists.
    pub fn backfill_embedding_documents(&self) -> Result<()> {
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction()?;
        // Upgrades may supersede a preference without deleting its source.
        // Such rows remain available to the user, but must never be exported
        // again during a new-model backfill or keep the queue spinning.
        let stale = {
            let mut stmt = tx.prepare(
                "SELECT d.id FROM embedding_documents d
                 WHERE d.source_type='memory' AND NOT EXISTS (
                    SELECT 1 FROM memory_entries e WHERE e.id=d.source_id
                    AND e.scope_type=d.scope_type AND e.scope_id=d.scope_id AND e.status='active'
                    AND (e.expires_at IS NULL OR julianday(e.expires_at)>julianday('now')))",
            )?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for id in &stale {
            tx.execute("DELETE FROM embedding_jobs WHERE document_id=?1", [id])?;
            tx.execute("DELETE FROM embedding_documents WHERE id=?1", [id])?;
        }
        let missing = {
            let mut stmt = tx.prepare(
                "SELECT e.* FROM memory_entries e WHERE e.status='active'
                 AND (e.expires_at IS NULL OR julianday(e.expires_at)>julianday('now'))
                 AND NOT EXISTS (SELECT 1 FROM embedding_documents d WHERE d.source_type = 'memory' AND d.source_id = e.id)"
            )?;
            let rows = stmt
                .query_map([], Self::row_to_workspace_memory)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for entry in missing {
            let text = Self::memory_embedding_text(&entry);
            Self::sync_embedding_document_in_tx(
                &tx,
                EMBEDDING_SOURCE_MEMORY,
                &entry.id,
                &entry.scope_type,
                &entry.scope_id,
                &text,
            )?;
        }
        tx.commit()?;
        drop(conn);
        if !stale.is_empty() {
            if let Err(error) = self.delete_forgotten_vectors(&stale) {
                tracing::warn!(%error, "stale vector cleanup failed");
            }
        }
        Ok(())
    }

    // ---------- vector index ----------

    /// 按需打开派生向量库。只有当向量文件已存在（某 generation 曾被创建）
    /// 时才会成功；没有 embedding 配置时绝不创建该文件。
    pub fn open_vector_index(&self) -> Option<super::vector::VectorIndex> {
        if !self
            .memory_path
            .with_file_name("memory-vector.sqlite")
            .exists()
        {
            return None;
        }
        super::vector::VectorIndex::open(&self.memory_path).ok()
    }

    /// 从所有 generation 的派生索引中删除一个文档的向量。失败时索引内部
    /// 会写墓碑，保证被遗忘的记忆不再被召回（design §10.3）。
    pub fn delete_document_vectors(&self, document_id: &str) {
        if let Err(error) = self.delete_forgotten_vectors(&[document_id.to_owned()]) {
            tracing::warn!(document_id, %error, "vector delete failed");
        }
    }

    pub(super) fn delete_forgotten_vectors(&self, document_ids: &[String]) -> Result<()> {
        let Some(index) = self.open_vector_index() else {
            return Ok(());
        };
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // A newer save may have recreated this document between the main
        // deletion and asynchronous index cleanup. Never delete its new row.
        let mut exists =
            tx.prepare("SELECT EXISTS(SELECT 1 FROM embedding_documents WHERE id=?1)")?;
        let mut ids = Vec::new();
        for id in document_ids {
            if !exists.query_row([id], |r| r.get::<_, bool>(0))? {
                ids.push(id.clone());
            }
        }
        if ids.is_empty() {
            return Ok(());
        }
        let mut stmt = tx.prepare(
            "SELECT id FROM embedding_generations WHERE status IN ('active','building')",
        )?;
        for id in stmt.query_map([], |row| row.get::<_, String>(0))? {
            index.delete_documents(&id?, &ids)?;
        }
        Ok(())
    }

    /// 共享索引上的语义召回：query 向量 → 分区 KNN → 回读主库事实。
    /// 完整的个人标识符仅在指定范围内本地核对。普通查询的向量错误由调用方处理。
    pub async fn recall_semantic_entries(
        &self,
        provider: &dyn super::embedding::EmbeddingProvider,
        generation_id: &str,
        query: &str,
        scope_keys: &[String],
        limit: usize,
    ) -> Result<Vec<worldbase_protocol::types::WorkspaceMemoryEntry>> {
        use worldbase_protocol::types::{MemorySearchScopeEntry, WorkspaceMemorySearchOptions};
        let identity = crate::IdentityQuery::for_memory(query);
        if limit == 0 || scope_keys.is_empty() || query.trim().is_empty() || identity.blocked() {
            return Ok(Vec::new());
        }
        // Even direct library callers must not rank two contacts by identical
        // redacted vectors. Check the original locally, before the KNN cutoff.
        // A scope ID may itself contain colons. Require an exact round trip.
        if identity.local_only() {
            let scopes = scope_keys
                .iter()
                .filter_map(|key| {
                    let (kind, id) = key.split_once(':')?;
                    (!kind.is_empty() && !id.is_empty() && kind.trim() == kind && id.trim() == id)
                        .then(|| MemorySearchScopeEntry {
                            scope_type: kind.into(),
                            scope_id: id.into(),
                        })
                })
                .collect();
            let mut matches = self.recall_workspace_memories(&WorkspaceMemorySearchOptions {
                query: Some(query.to_owned()),
                scopes,
                memory_types: vec![],
                limit: Some(limit.min(50_000) as u32),
            })?;
            matches.retain(|e| {
                scope_keys.contains(&format!("{}:{}", e.scope_type, e.scope_id))
                    && identity.matches(e)
            });
            return Ok(matches);
        }
        // The built-in HTTP adapter also protects model-specific prefixes.
        // An external EmbeddingProvider must never receive unmasked secrets.
        let mut protected = [query.to_owned()];
        self.protect_embedding_inputs(&mut protected)?;
        let vector = provider.embed_query(&protected[0]).await?;
        self.recall_semantic_entries_with_vector(generation_id, &vector, scope_keys, limit)
    }

    pub fn recall_semantic_entries_with_vector(
        &self,
        generation_id: &str,
        vector: &[f32],
        scope_keys: &[String],
        limit: usize,
    ) -> Result<Vec<worldbase_protocol::types::WorkspaceMemoryEntry>> {
        self.recall_vector_entries(generation_id, vector, scope_keys, limit, None)
    }

    /// Top-k alone always returns a neighbor. Automatic prompt inclusion
    /// additionally requires a positive similarity signal. Explicit browsing
    /// by the user/tool keeps the full nearest-neighbor result.
    pub fn recall_prompt_entries_with_vector(
        &self,
        generation_id: &str,
        vector: &[f32],
        scope_keys: &[String],
        limit: usize,
    ) -> Result<Vec<worldbase_protocol::types::WorkspaceMemoryEntry>> {
        let Some(generation) = self.get_embedding_generation(generation_id)? else {
            return Ok(Vec::new());
        };
        let norm_sq = vector.iter().map(|x| x * x).sum::<f32>();
        if generation.status != "active" || !norm_sq.is_finite() || norm_sq <= 0.0 {
            return Ok(Vec::new());
        }
        const MAX_COSINE_DISTANCE: f32 = 0.45;
        let threshold = match generation.distance_metric.as_str() {
            "cosine" => MAX_COSINE_DISTANCE,
            // For unit vectors, Euclidean distance² = 2(1 - cosine similarity).
            "l2" if generation.normalized && (norm_sq - 1.0).abs() < 0.01 => {
                (2.0 * MAX_COSINE_DISTANCE).sqrt()
            }
            _ => return Ok(Vec::new()),
        };
        // Identical masked documents can be unrelated contacts. Only the
        // local, text-matched channel may introduce such rows to the model,
        // even when a remote neighbor is a perfect match. Bound the extra
        // candidates so a few ties do not crowd out useful non-contact facts.
        let candidates = if limit == 0 {
            0
        } else {
            limit.saturating_add(limit.clamp(8, 32))
        };
        let mut entries = self.recall_vector_entries(
            generation_id,
            vector,
            scope_keys,
            candidates,
            Some(threshold),
        )?;
        entries.retain(|e| !crate::IdentityQuery::contains_identifier(e));
        entries.truncate(limit);
        Ok(entries)
    }

    fn recall_vector_entries(
        &self,
        generation_id: &str,
        vector: &[f32],
        scope_keys: &[String],
        limit: usize,
        max_distance: Option<f32>,
    ) -> Result<Vec<worldbase_protocol::types::WorkspaceMemoryEntry>> {
        let index = self
            .open_vector_index()
            .ok_or_else(|| anyhow!("vector index unavailable"))?;
        let kinds = vec![EMBEDDING_SOURCE_MEMORY.to_string()];
        let hits = index.query(
            generation_id,
            &super::vector::VectorKnnQuery {
                vector,
                scope_keys,
                document_kinds: &kinds,
                limit,
            },
        )?;
        let mut entries = Vec::new();
        let conn = self.memory_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT e.* FROM memory_entries e JOIN embedding_documents d
                ON d.source_id = e.id AND d.source_type = 'memory'
                AND d.scope_type = e.scope_type AND d.scope_id = e.scope_id
             JOIN embedding_generations g ON g.id=d.active_generation_id
                AND g.status='active' AND g.preprocess_version=?4
             WHERE d.id = ?1 AND COALESCE(e.status, 'active') = 'active'
                AND (e.expires_at IS NULL OR julianday(e.expires_at) > julianday('now'))
                AND d.status = 'indexed' AND d.active_generation_id = ?2
                AND d.content_hash = ?3",
        )?;
        for hit in hits {
            if max_distance.is_some_and(|max| !hit.distance.is_finite() || hit.distance > max) {
                continue;
            }
            if let Some(entry) = stmt
                .query_row(
                    params![
                        hit.document_id,
                        generation_id,
                        hit.content_hash,
                        super::EMBEDDING_PREPROCESS_VERSION
                    ],
                    Self::row_to_workspace_memory,
                )
                .optional()?
            {
                if scope_keys.contains(&format!("{}:{}", entry.scope_type, entry.scope_id)) {
                    entries.extend(super::ingest::for_recall(entry));
                }
            }
        }
        Ok(entries)
    }
}

#[derive(Debug, Clone, Default)]
pub struct EmbeddingGenerationPatch {
    pub status: Option<String>,
    pub total_documents: Option<i64>,
    pub indexed_documents: Option<i64>,
    pub failed_documents: Option<i64>,
    pub dimensions: Option<i64>,
    pub activated_at: Option<String>,
}

fn row_to_document(row: &rusqlite::Row<'_>) -> rusqlite::Result<EmbeddingDocumentRow> {
    Ok(EmbeddingDocumentRow {
        id: row.get("id")?,
        source_type: row.get("source_type")?,
        source_id: row.get("source_id")?,
        scope_type: row.get("scope_type")?,
        scope_id: row.get("scope_id")?,
        embedding_text: row.get("embedding_text")?,
        content_hash: row.get("content_hash")?,
        active_generation_id: row.get("active_generation_id")?,
        status: row.get("status")?,
        retry_count: row.get::<_, Option<i64>>("retry_count")?.unwrap_or(0),
        last_error: row.get("last_error")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn row_to_job(row: &rusqlite::Row<'_>) -> rusqlite::Result<EmbeddingJobRow> {
    Ok(EmbeddingJobRow {
        id: row.get("id")?,
        document_id: row.get("document_id")?,
        generation_id: row.get("generation_id")?,
        status: row.get("status")?,
        attempts: row.get("attempts")?,
        next_retry_at: row.get("next_retry_at")?,
        error_message: row.get("error_message")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn row_to_generation(row: &rusqlite::Row<'_>) -> rusqlite::Result<EmbeddingGenerationRow> {
    Ok(EmbeddingGenerationRow {
        id: row.get("id")?,
        provider_id: row.get("provider_id")?,
        model_id: row.get("model_id")?,
        model_revision: row.get("model_revision")?,
        dimensions: row.get("dimensions")?,
        distance_metric: row.get("distance_metric")?,
        normalized: row.get::<_, Option<i64>>("normalized")?.unwrap_or(0) != 0,
        preprocess_version: row.get("preprocess_version")?,
        index_path: row.get("index_path")?,
        status: row.get("status")?,
        total_documents: row.get::<_, Option<i64>>("total_documents")?.unwrap_or(0),
        indexed_documents: row.get::<_, Option<i64>>("indexed_documents")?.unwrap_or(0),
        failed_documents: row.get::<_, Option<i64>>("failed_documents")?.unwrap_or(0),
        created_at: row.get("created_at")?,
        activated_at: row.get("activated_at")?,
        config_fingerprint: row.get("config_fingerprint")?,
    })
}
