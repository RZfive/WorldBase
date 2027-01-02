//! Bounded consolidation in the same transaction as the durable record,
//! FTS projection and embedding outbox. Only observations can age out.
//! Explicit edits, tool saves, pins and unrecognized old rows are protected.
use super::{consolidation, embedding_store, ingest, vector, workflow, Store};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::HashSet;
use worldbase_protocol::types::{MemoryLifecycle, WorkspaceMemoryEntry as Entry};

pub(super) const TOTAL_LIMIT: usize = 8192;
const SCOPE_LIMIT: usize = 1024;
const FACT_LIMIT: usize = 256;
const STEP_LIMIT: usize = 48;
const MAX_BYTES: usize = 16 * 1024;

#[derive(PartialEq, Eq, Clone, Copy)]
enum Source {
    Manual,
    Automatic,
    Tool,
    Compaction,
}

// Store the key separately so it never pollutes retrieval terms or the model.
// Only a narrowly recognized fact can replace a previous value for that key.
pub(super) fn fact_key(entry: &Entry) -> Option<String> {
    if let Some(key) = ingest::rules::slot(entry).or_else(|| workflow::slot(entry)) {
        return Some(key);
    }
    match entry.memory_type.as_str() {
        "agent_skill" => Some("agent:skills".into()),
        "knowledge" if entry.scope_type == "project" => {
            ingest::project_preference_key(&entry.summary)
        }
        "user_trait" | "knowledge" if entry.scope_type == "user" => {
            let summary = entry.summary.trim_end_matches(['。', '.', '!', '！']);
            ingest::preference_key(&entry.summary).or_else(|| ingest::preference_key(summary))
        }
        _ => None,
    }
    .or_else(|| consolidation::literal_key(entry))
}

/// Recognize only unedited rows matching the old writer's exact id, shape
/// and tags. Never reclassify IM leakage as personal evidence or scan chats.
pub(super) fn identify_legacy_entries(conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let mut statement = tx.prepare(
        "SELECT * FROM memory_entries WHERE origin = 'legacy' AND fact_key IS NULL
         AND memory_type = 'user_trait' AND id GLOB 'mem_*' AND scope_type = 'user'
         AND (instr(tags_json, 'user-stated') > 0 OR title IN ('偏好使用中文', '偏好先方案后执行'))"
    )?;
    let rows = statement
        .query_map([], Store::row_to_workspace_memory)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    if rows.is_empty() {
        return Ok(());
    }
    for e in rows {
        let seed = format!(
            "{}|{}|{}|{}|{}",
            e.scope_type, e.scope_id, e.memory_type, e.title, e.summary
        );
        let recognized = e.source_text.is_some() && e.tags.iter().any(|tag| tag == "user-stated")
            || (e.title == "偏好使用中文" && e.summary == "用户偏好默认使用中文沟通和输出。")
            || (e.title == "偏好先方案后执行"
                && e.summary == "用户偏好先看方案或规划，再进入实现。");
        if super::stable_memory_id(&seed) == e.id
            && recognized
            && e.details.is_none()
            && ingest::for_recall(e.clone()).is_some()
        {
            tx.execute(
                "UPDATE memory_entries SET origin = 'automatic', fact_key = ?2
                WHERE id = ?1 AND origin = 'legacy' AND updated_at = ?3",
                params![e.id, fact_key(&e), e.updated_at],
            )?;
        }
    }
    // Older releases could persist both sides of a correction. Keep the
    // original rows inspectable, but don't let an older value reappear
    // when the newest one is later forgotten. Leave pins and edits alone.
    tx.execute(
        "UPDATE memory_entries SET status='superseded' WHERE rowid IN (
        SELECT rowid FROM (
            SELECT rowid, ROW_NUMBER() OVER (
                PARTITION BY scope_type, scope_id, fact_key
                ORDER BY julianday(updated_at) DESC, rowid DESC
            ) AS priority FROM memory_entries
            WHERE fact_key IS NOT NULL AND origin='automatic' AND pinned=0
              AND status='active' AND memory_type='user_trait'
              AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))
        ) WHERE priority>1
    )",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

fn ensure_room(
    tx: &Transaction<'_>,
    entry: &Entry,
    auto: bool,
    new_row: bool,
) -> Result<Option<String>> {
    let (count, scoped, observations): (usize, usize, usize) = tx.query_row(
        "SELECT (SELECT COUNT(*) FROM memory_entries WHERE status<>'trace_archived'), COUNT(*),
           COUNT(*) FILTER (WHERE origin='automatic' AND pinned=0 AND memory_type=?3
              AND NOT (memory_type='step' AND instr(tags_json,'\"tools\"')>0))
         FROM memory_entries WHERE scope_type=?1 AND scope_id=?2 AND status<>'trace_archived'",
        params![entry.scope_type, entry.scope_id, entry.memory_type],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let hard_limit = (new_row && count >= TOTAL_LIMIT) || scoped >= SCOPE_LIMIT;
    let class_limit = if entry.memory_type == "step" {
        STEP_LIMIT
    } else {
        FACT_LIMIT
    };
    if !hard_limit && (!auto || observations < class_limit) {
        return Ok(None);
    }
    // Never make a write in one scope (or a noisy tool trace) evict another
    // scope's facts. Prefer stale, weak, unused observations of the same kind.
    // Historic traces are subject to explicit review. They must neither
    // consume the verified step quota nor be silently removed to make room.
    let victim: Option<String> = if auto {
        tx.query_row(
            "SELECT id FROM memory_entries WHERE scope_type=?1 AND scope_id=?2 AND memory_type=?3
                AND origin='automatic' AND pinned=0 AND status<>'trace_archived'
                AND COALESCE(fact_key,'') NOT LIKE 'communication:%'
                AND sensitivity='normal' AND NOT (memory_type='step' AND instr(tags_json,'\"tools\"')>0)
             ORDER BY (status='active' AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))),
                CASE WHEN instr(tags_json,'\"standing-rule\"')>0 THEN 2 ELSE 1 END,
                MIN(5, evidence_count) + importance + confidence
                - MIN(10, MAX(0, (julianday('now') - julianday(updated_at))/30.0))
                + CASE WHEN julianday(last_used_at) > julianday('now','-7 days') THEN 0.5 ELSE 0 END,
                updated_at, rowid LIMIT 1",
            params![entry.scope_type, entry.scope_id, entry.memory_type], |row| row.get(0)
        ).optional()?
    } else {
        None
    };
    let Some(id) = victim else {
        anyhow::bail!("memory capacity reached")
    };
    Store::remove_memory_in_tx(tx, &id)?;
    Ok(Some(id))
}

impl Store {
    pub fn save_workspace_memory(&self, entry: &Entry) -> Result<Entry> {
        self.persist_memory(entry, Source::Manual, None)
    }

    pub fn edit_workspace_memory(&self, entry: &Entry, expected: Option<&str>) -> Result<Entry> {
        self.persist_memory(entry, Source::Manual, expected)
    }

    pub fn save_tool_memory(&self, entry: &Entry) -> Result<Entry> {
        ensure!(
            !ingest::permission_statement(&entry.summary),
            "a remembered statement cannot establish permission for future actions"
        );
        ensure!(
            !super::ingest::contains_placeholder(entry),
            "cannot store unresolved memory placeholders"
        );
        ensure!(
            !worldbase_privacy::Redactor::default().mask(&mut format!(
                "{} {}",
                entry.summary,
                entry.tags.join(" ")
            )),
            "memory contains sensitive data"
        );
        // A model may echo a direct statement before the host ingests the
        // completed turn. Use the same canonical summary, but do not invent
        // verbatim user evidence from a tool argument.
        if entry.scope_type == "user" {
            let statements = ingest::explicit_preferences(&entry.summary);
            if let [(summary, quote)] = statements.as_slice() {
                if *quote == entry.summary.trim() {
                    let mut canonical = entry.clone();
                    canonical.summary.clone_from(summary);
                    canonical.title = summary.chars().take(60).collect();
                    return self.persist_memory(&canonical, Source::Tool, None);
                }
            }
        }
        self.persist_memory(entry, Source::Tool, None)
    }

    pub(super) fn save_compacted_memory(&self, entry: &Entry) -> Result<Entry> {
        self.persist_memory(entry, Source::Compaction, Some(&entry.updated_at))
    }

    /// Check scope, state, exact value, pin and source evidence under the
    /// same writer lock as removal. A racing edit can never be revoked.
    pub(super) fn revoke_preference(
        &self,
        user_id: &str,
        fact: &str,
        run: Option<&str>,
    ) -> Result<bool> {
        if ingest::preference_key(fact).is_none() {
            return Ok(false);
        }
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !consolidation::first_revocation(&tx, "user", user_id, &format!("revoke:{fact}"), run)? {
            return Ok(false);
        }
        let rows = {
            let mut stmt = tx.prepare(
                "SELECT * FROM memory_entries WHERE scope_type='user' AND scope_id=?1
                 AND memory_type='user_trait' AND summary=?2 AND fact_key=?3
                 AND origin='automatic' AND status='active' AND pinned=0
                 AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))",
            )?;
            let matches = stmt
                .query_map(
                    params![user_id, fact, ingest::preference_key(fact)],
                    Self::row_to_workspace_memory,
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            matches
        };
        let mut removed = Vec::new();
        for entry in rows.into_iter().filter(ingest::can_revoke) {
            let links = super::history_consent::sources(&tx, &entry.id)?;
            if Self::remove_memory_in_tx(&tx, &entry.id)? {
                removed.push((entry, links));
            }
        }
        tx.commit()?;
        drop(conn);
        let changed = !removed.is_empty();
        let withheld = self.withhold_revoked_sources(&removed);
        for (entry, _) in removed {
            let id = entry.id;
            self.record_memory_event("revoke", Some(&id), "{}");
            self.delete_document_vectors(&embedding_store::document_id_for(
                embedding_store::EMBEDDING_SOURCE_MEMORY,
                &id,
            ));
        }
        withheld.map(|_| changed)
    }

    pub(super) fn save_observations(&self, candidates: Vec<Entry>) -> Result<Vec<Entry>> {
        let mut seen = HashSet::new();
        let mut observations = Vec::new();
        for e in candidates.into_iter().rev() {
            let key = fact_key(&e).unwrap_or_else(|| e.summary.clone());
            if seen.insert((
                e.scope_type.clone(),
                e.scope_id.clone(),
                e.memory_type.clone(),
                key,
            )) {
                observations.push(e);
                if observations.len() == 32 {
                    break;
                }
            }
        }
        let mut saved = Vec::new();
        for e in observations.into_iter().rev() {
            match self.persist_memory(&e, Source::Automatic, None) {
                Ok(e) => saved.push(e),
                Err(err) if err.is::<consolidation::Retired>() => continue,
                Err(err) if err.to_string() == "memory capacity reached" => continue,
                Err(err) => return Err(err),
            }
        }
        Ok(saved)
    }

    fn persist_memory(
        &self,
        input: &Entry,
        source: Source,
        expected: Option<&str>,
    ) -> Result<Entry> {
        let mut e = Self::normalize_workspace_memory(input.clone());
        let automatic = source == Source::Automatic;
        let link = if automatic {
            self.request_link(&e)?
        } else {
            None
        };
        let mut key = if source == Source::Manual && e.scope_type == "user" {
            ingest::manual_preference(&e.summary)
                .and_then(|fact| ingest::preference_key(&fact))
                .or_else(|| fact_key(&e))
        } else {
            fact_key(&e)
        };
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if automatic && consolidation::retired(&tx, &e, key.as_deref())? {
            return Err(consolidation::Retired.into());
        }
        let previous = if automatic || source == Source::Tool {
            // IDs and lifecycle fields can't be selected by the model. Use an
            // exact literal for ordinary knowledge, never a fuzzy replacement.
            // Identical verification steps are common across unrelated tasks.
            // Never use that text to join two known, distinct fact keys.
            e.id = format!("mem_{}", uuid::Uuid::new_v4().simple());
            let mut stmt = tx.prepare(
                "SELECT * FROM memory_entries WHERE scope_type=?1 AND scope_id=?2
                 AND (status='active' OR (status='pending_confirmation' AND origin='automatic'
                       AND pinned=0 AND memory_type='step' AND fact_key=?3 AND instr(tags_json,'\"observed\"')>0))
                 AND (expires_at IS NULL OR julianday(expires_at)>julianday('now')
                     OR (pinned=0 AND origin='automatic' AND fact_key=?3 AND
                         (fact_key='project:checkpoint' OR (memory_type='step' AND instr(tags_json,'\"observed\"')>0))))
                 AND ((fact_key=?3 AND (memory_type=?4 OR scope_type='user'
                         OR ?3 LIKE 'procedure:%' OR ?3 LIKE 'default:%'))
                   OR (summary=?5 AND (memory_type=?4 OR scope_type='user')
                        AND (fact_key IS NULL OR ?3 IS NULL)))
                 ORDER BY pinned DESC, (origin='manual') DESC, updated_at DESC, rowid DESC LIMIT 32")?;
            let rows = stmt.query_map(
                params![e.scope_type, e.scope_id, key, e.memory_type, e.summary],
                Self::row_to_workspace_memory,
            )?;
            let mut eligible = None;
            for row in rows {
                let row = row?;
                if ingest::validated(row.clone()).is_some() {
                    eligible = Some(row);
                    break;
                }
            }
            eligible
        } else {
            tx.query_row(
                "SELECT * FROM memory_entries WHERE id=?1",
                [&e.id],
                Self::row_to_workspace_memory,
            )
            .optional()?
        };
        if automatic && e.tags.iter().any(|tag| tag == ingest::rules::amend::TAG) {
            // The SQLite write lock covers both resolving the reference
            // and replacing the row. A missing or ambiguous target is a
            // skipped observation, never a new standalone instruction.
            e.summary = ingest::rules::amend::from_entry(&e)
                .and_then(|change| change.apply(previous.as_ref()?))
                .ok_or(consolidation::Retired)?;
        }
        ensure!(
            !previous
                .as_ref()
                .is_some_and(|row| row.lifecycle.status == "trace_archived"),
            "memory changed while editing"
        );
        if let Some(expected) = expected {
            ensure!(
                previous
                    .as_ref()
                    .is_some_and(|old| old.updated_at == expected),
                "memory changed while editing"
            );
        }
        e.lifecycle = MemoryLifecycle {
            status: "active".into(),
            evidence_count: 1,
            revision: 1,
            ..Default::default()
        };
        let mut victim = None;
        if let Some(old) = previous {
            if source == Source::Tool {
                ensure!(
                    e.summary == old.summary,
                    "a conflicting memory already exists; ask the user to correct it"
                );
                return Ok(old);
            }
            e.updated_at = tx.query_row(
                "SELECT CASE WHEN julianday(?1)>=julianday(?2)
                    THEN strftime('%Y-%m-%dT%H:%M:%fZ',?1,'+0.001 seconds')
                    ELSE ?2 END",
                params![old.updated_at, e.updated_at],
                |r| r.get(0),
            )?;
            let moved = old.scope_type != e.scope_type || old.scope_id != e.scope_id;
            let expired = old
                .lifecycle
                .expires_at
                .as_ref()
                .is_some_and(|v| v <= &e.updated_at);
            if automatic && workflow::observed(&e) {
                // An observed check cannot replace a stated procedure or a pin.
                if old.pinned || old.lifecycle.origin != "automatic" || !workflow::observed(&old) {
                    return Ok(old);
                }
            }
            let same_statement = automatic
                && key.as_deref().is_some_and(|k| k.starts_with("literal:"))
                && key == consolidation::literal_key(&old);
            // Generalization can shorten a procedure. A pin freezes the
            // exact statement even if the new sequence has the same checks.
            let continued = automatic
                && old.lifecycle.status == "active"
                && !expired
                && !old.pinned
                && (workflow::generalize(&old, &mut e) || ingest::rules::same_sequence(&old, &e));
            let mut promoted = false;
            // An unresolved alternative is not a vote for the last published
            // sequence. Even returning to the old sequence needs two fresh runs.
            let disputed =
                old.lifecycle.status == "pending_confirmation" && workflow::observed(&old);
            let changed = disputed
                || moved
                || expired
                || (!same_statement && !continued && e.summary != old.summary)
                || e.memory_type != old.memory_type
                || workflow::observed(&old) != workflow::observed(&e);
            if automatic {
                // Do not let a new observation overwrite a user edit or a pin.
                if old.lifecycle.origin == "manual"
                    || old.lifecycle.origin == "legacy"
                    || (old.pinned && changed)
                {
                    return Ok(old);
                }
                // Reusing the same configured skill set is not independent
                // user evidence. Leave its timestamp and count unchanged.
                if !changed
                    && e.memory_type == "agent_skill"
                    && e.title == old.title
                    && e.tags.iter().any(|t| t == "profile")
                {
                    return Ok(old);
                }
                if consolidation::seen(&tx, &old, &e)? {
                    return Ok(old);
                }
                e.pinned = old.pinned;
                e.id = old.id.clone();
                if changed
                    && !expired
                    && (disputed || old.lifecycle.evidence_count >= 2)
                    && workflow::observed(&e)
                    && workflow::observed(&old)
                {
                    if !workflow::promote_or_stage(&tx, &mut e)? {
                        workflow::suspend(&tx, &old.id)?;
                        consolidation::remember_run(&tx, &e)?;
                        tx.commit()?;
                        let mut saved = old;
                        saved.lifecycle.status = "pending_confirmation".into();
                        return Ok(saved);
                    }
                    promoted = true;
                }
            }
            if old.memory_type == "step" {
                tx.execute(
                    "DELETE FROM memory_workflow_candidates WHERE entry_id=?1",
                    [&old.id],
                )?;
            }
            if source == Source::Manual
                && !moved
                && e.memory_type == old.memory_type
                && key.is_none()
            {
                let original: Option<String> = tx.query_row(
                    "SELECT fact_key FROM memory_entries WHERE id=?1",
                    [&old.id],
                    |row| row.get(0),
                )?;
                key = original.filter(|v| {
                    !changed
                        || v.starts_with("procedure:")
                        || v.starts_with("default:")
                        || v == ingest::rules::CHECKPOINT
                });
            }
            if moved {
                ensure_room(&tx, &e, false, false)?;
            }
            e.lifecycle = old.lifecycle;
            if disputed && (automatic || source == Source::Manual) {
                e.lifecycle.status = "active".into();
            }
            e.created_at = old.created_at;
            if changed {
                e.lifecycle.revision = e.lifecycle.revision.saturating_add(1);
                e.lifecycle.evidence_count = if promoted { 2 } else { 1 };
                e.lifecycle.last_confirmed_at = None;
                e.last_used_at = None;
                if source == Source::Manual {
                    if old.source_text.is_some() {
                        e.source_text = None;
                    }
                    e.tags.retain(|t| {
                        !matches!(
                            t.as_str(),
                            "user-stated"
                                | "standing-rule"
                                | "ai-selected"
                                | "observed"
                                | "checkpoint"
                                | ingest::rules::amend::TAG
                        )
                    });
                }
            } else {
                e.last_used_at = old.last_used_at;
                if automatic {
                    e.lifecycle.evidence_count = e.lifecycle.evidence_count.saturating_add(1);
                }
            }
        } else {
            ensure!(
                source != Source::Compaction,
                "memory changed while planning"
            );
            victim = ensure_room(&tx, &e, automatic, true)?;
        }
        // Only the verified ingestion path can introduce an evidence pair.
        // Keep it through a title-only edit, clear it on a correction.
        if automatic {
            e.lifecycle
                .source_predicate
                .clone_from(&input.lifecycle.source_predicate);
        } else if e.source_text.is_none() || e.scope_type != "user" || e.memory_type != "user_trait"
        {
            e.lifecycle.source_predicate = None;
        }
        e.lifecycle.origin = match source {
            Source::Manual => "manual".into(),
            Source::Automatic => "automatic".into(),
            Source::Tool => "tool".into(),
            Source::Compaction => e.lifecycle.origin,
        };
        if automatic && e.source_text.is_some() {
            e.lifecycle.last_confirmed_at = Some(e.updated_at.clone());
        }
        if automatic && !e.pinned && ingest::rules::checkpoint(&e) {
            e.lifecycle.expires_at = Some(tx.query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?1,'+14 days')",
                [&e.updated_at],
                |r| r.get(0),
            )?);
        } else if source == Source::Manual && key.as_deref() == Some(ingest::rules::CHECKPOINT) {
            e.lifecycle.expires_at = None;
        } else if automatic && workflow::observed(&e) {
            let corroborated = e.lifecycle.evidence_count >= 2;
            e.confidence = if corroborated { 0.85 } else { 0.55 };
            e.lifecycle.expires_at = Some(tx.query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?1,?2)",
                params![
                    e.updated_at,
                    if corroborated { "+45 days" } else { "+14 days" }
                ],
                |r| r.get(0),
            )?);
        } else if (automatic || source == Source::Manual) && e.memory_type == "step" {
            e.lifecycle.expires_at = None;
        }
        ensure!(
            serde_json::to_vec(&e)?.len() <= MAX_BYTES,
            "memory exceeds 16 KiB"
        );
        // A confirmed preference can also be created from the chat without
        // first opening the old automatic card. Keep that observation for
        // inspection, but never resurrect it after deleting the correction.
        // Other manual notes, pins, agents and independent slots are intact.
        if source == Source::Manual
            && e.pinned
            && matches!(e.scope_type.as_str(), "user" | "project" | "agent")
            && matches!(e.memory_type.as_str(), "user_trait" | "knowledge")
        {
            tx.execute(
                "UPDATE memory_entries SET status='superseded'
                 WHERE scope_type=?1 AND scope_id=?2 AND id<>?3
                 AND memory_type IN ('user_trait','knowledge') AND origin='automatic'
                 AND pinned=0 AND status='active' AND (fact_key=?4 OR summary=?5)",
                params![e.scope_type, e.scope_id, e.id, key, e.summary],
            )?;
        }
        Self::write_workspace_memory(&tx, &e, key.as_deref())?;
        if let Some(key) = key.as_deref() {
            crate::reflection::retire_superseded(&tx, &e, key)?;
        }
        if automatic {
            consolidation::remember_run(&tx, &e)?;
            if let Some(link) = link {
                link.attach(&tx, &e.id)?
            }
        }
        tx.commit()?;
        drop(conn);
        if let Some(id) = victim {
            self.delete_document_vectors(&embedding_store::document_id_for(
                embedding_store::EMBEDDING_SOURCE_MEMORY,
                &id,
            ));
        }
        Ok(e)
    }

    /// A prompt inclusion is usage, never a new user confirmation. Coalesce
    /// repeated use and avoid touching revision timestamps or embedding jobs.
    pub fn mark_memory_used(&self, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut conn = self.memory_conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = vector::now_iso();
        for id in ids {
            tx.execute(
                "UPDATE memory_entries SET last_used_at=?2 WHERE id=?1 AND status='active'
                AND (last_used_at IS NULL OR julianday(last_used_at)<julianday(?2,'-1 hour'))",
                params![id, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_opposites_are_retained_in_catalog_but_only_newest_is_used() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        for (summary, source) in [
            ("用户喜欢吃梨", "我喜欢吃梨。"),
            ("用户不喜欢吃梨", "我不喜欢吃梨。"),
        ] {
            let seed = format!("user|u|user_trait|{summary}|{summary}");
            let id = crate::stable_memory_id(&seed);
            s.save_workspace_memory(&serde_json::from_value(json!({
                "id":id,"scopeType":"user","scopeId":"u","memoryType":"user_trait",
                "title":summary,"summary":summary,"sourceText":source,"tags":["preference","user-stated"]
            })).unwrap()).unwrap();
        }
        {
            let conn = s.memory_conn.lock().unwrap();
            conn.execute(
                "UPDATE memory_entries SET origin='legacy',fact_key=NULL",
                [],
            )
            .unwrap();
            identify_legacy_entries(&conn).unwrap();
            identify_legacy_entries(&conn).unwrap();
        }
        let opts =
            serde_json::from_value(json!({"scopes":[{"scopeType":"user","scopeId":"u"}]})).unwrap();
        let hits = s.recall_workspace_memories(&opts).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].summary, "用户不喜欢吃梨");
        assert_eq!(s.list_workspace_memories(10).unwrap().len(), 2);
        s.delete_workspace_memory(&hits[0].id).unwrap();
        assert!(s.recall_workspace_memories(&opts).unwrap().is_empty());
    }

    #[test]
    fn protected_capacity_rejects_growth_and_still_allows_edits() {
        let s = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut e: Entry = serde_json::from_value(json!({"scopeId":"u","summary":"note"})).unwrap();
        {
            let conn = s.memory_conn.lock().unwrap();
            conn.execute("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?1)
                INSERT INTO memory_entries(id,scope_type,scope_id,memory_type,title,summary,created_at,updated_at,origin)
                SELECT 'id-'||i, 'user', CASE WHEN i<=?2 THEN 'u' ELSE 'v'||i END,'knowledge','t','s','2026-01-01','2026-01-01','manual' FROM seq",
                params![TOTAL_LIMIT,SCOPE_LIMIT]).unwrap();
        }
        assert!(s.save_workspace_memory(&e).is_err());
        e.scope_id = "different".into();
        assert!(s.save_workspace_memory(&e).is_err());
        s.delete_workspace_memory("id-8192").unwrap();
        assert!(s.save_workspace_memory(&e).is_ok());
        e.scope_id = "u".into();
        e.id = "id-1".into();
        assert!(s.save_workspace_memory(&e).is_ok());
        e.id.clear();
        s.delete_workspace_memory("id-8191").unwrap();
        assert!(s.save_workspace_memory(&e).is_err());
    }
}
