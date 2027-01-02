//! Small on-device materialized view. One row per current fact, bounded
//! replay protection across corrections, no second copy of chat transcripts.
use super::{ingest, lifecycle, Store};
use anyhow::Result;
use regex::Regex;
use rusqlite::{params, Connection, Transaction};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

const RECEIPTS_PER_FACT: usize = 16;

/// Coalesce presentation changes only in *quoted* statements. Preserve
/// identifiers, signs, conditions, case, units and the original evidence.
pub(super) fn literal_key(e: &Entry) -> Option<String> {
    if e.source_text
        .as_deref()
        .is_none_or(|text| super::clean_memory_value(text) != e.summary)
        || !e.tags.iter().any(|t| t == "user-stated")
    {
        return None;
    }
    static REQUEST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:请你?|帮我)?(?:记住|记下|更正一下)[，,：:\s]*|(?:please )?remember(?: that)?\s+)").unwrap()
    });
    let body = REQUEST.replace(e.summary.trim_end_matches(['。', '！', '!', '.']), "");
    let body = super::clean_memory_value(&body);
    (!body.is_empty()).then(|| format!("literal:{:x}", Sha256::digest(body.as_bytes())))
}

fn digest(e: &Entry) -> Option<Vec<u8>> {
    let id = e.source_session_id.as_deref()?.trim();
    (!id.is_empty()).then(|| Sha256::digest(id.as_bytes()).to_vec())
}

pub(super) fn seen(tx: &Transaction<'_>, old: &Entry, new: &Entry) -> Result<bool> {
    let Some(hash) = digest(new) else {
        return Ok(false);
    };
    if old.source_session_id == new.source_session_id {
        return Ok(true);
    }
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM memory_receipts WHERE entry_id=?1 AND run_hash=?2)",
        params![old.id, hash],
        |r| r.get(0),
    )?)
}

pub(super) fn remember_run(tx: &Transaction<'_>, e: &Entry) -> Result<()> {
    if let Some(hash) = digest(e) {
        remember_digest(tx, &e.id, &hash)?;
    }
    Ok(())
}

fn remember_digest(tx: &Transaction<'_>, id: &str, hash: &[u8]) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO memory_receipts(entry_id,run_hash) VALUES(?1,?2)",
        params![id, hash],
    )?;
    tx.execute("DELETE FROM memory_receipts WHERE entry_id=?1 AND rowid IN
        (SELECT rowid FROM memory_receipts WHERE entry_id=?1 ORDER BY rowid DESC LIMIT -1 OFFSET ?2)",
        params![id, RECEIPTS_PER_FACT])?;
    Ok(())
}

/// Reconcile pre-existing *verified automatic* statements once, under a
/// single writer lock. Leave the old rows inspectable. A later deletion
/// must not make a superseded alternative the active answer again.
pub(super) fn upgrade(conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS memory_maintenance (
        name TEXT PRIMARY KEY, version INTEGER NOT NULL
    )",
    )?;
    // Older builds staged alternative workflows but continued to suggest
    // their predecessors. Upgrade live alternatives without changing pins.
    tx.execute("UPDATE memory_entries SET status='pending_confirmation'
        WHERE id IN (SELECT entry_id FROM memory_workflow_candidates WHERE julianday(expires_at)>julianday('now'))
        AND status='active' AND origin='automatic' AND memory_type='step' AND pinned=0
        AND instr(tags_json,'\"observed\"')>0", [])?;
    // Partial alternatives expire even when a project is never revisited.
    tx.execute(
        "DELETE FROM memory_workflow_candidates WHERE julianday(expires_at)<=julianday('now')",
        [],
    )?;
    let changed = tx.execute(
        "INSERT INTO memory_maintenance(name,version) VALUES('consolidation',1)
        ON CONFLICT(name) DO UPDATE SET version=excluded.version WHERE version<excluded.version",
        [],
    )?;
    if changed == 0 {
        tx.commit()?;
        return Ok(());
    }
    let rows = {
        let mut stmt = tx.prepare(
            "SELECT * FROM memory_entries
            WHERE status='active' AND origin='automatic' AND pinned=0
              AND sensitivity='normal' AND source_text IS NOT NULL
              AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))
            ORDER BY julianday(updated_at) DESC, rowid DESC",
        )?;
        let entries = stmt.query_map([], Store::row_to_workspace_memory)?;
        entries.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut current: HashMap<_, Entry> = HashMap::new();
    // Rows arrive newest first, while normal receipt eviction removes the
    // earliest insertion. Import in chronological order or a large legacy
    // pile will evict the very corrections that must survive a retry.
    let mut imported = HashSet::new();
    let mut receipts = Vec::new();
    for entry in rows.into_iter().filter_map(ingest::validated) {
        if !entry.tags.iter().any(|t| t == "user-stated")
            || super::compaction::sensitive_project_recall(&entry)
        {
            continue;
        }
        let Some(key) = lifecycle::fact_key(&entry) else {
            continue;
        };
        let slot = (
            entry.scope_type.clone(),
            entry.scope_id.clone(),
            key.clone(),
        );
        if let Some(newer) = current.get_mut(&slot) {
            tx.execute(
                "UPDATE memory_entries SET status='superseded',fact_key=?2 WHERE id=?1",
                params![entry.id, key],
            )?;
            // Count only known, different runs that support the current
            // assertion. Never transfer a contrary assertion's votes.
            if let Some(hash) = digest(&entry) {
                if imported.insert((newer.id.clone(), hash.clone())) && !seen(&tx, newer, &entry)? {
                    if entry.summary == newer.summary || key.starts_with("literal:") {
                        newer.lifecycle.evidence_count =
                            newer.lifecycle.evidence_count.saturating_add(1);
                        tx.execute(
                            "UPDATE memory_entries SET evidence_count=?2 WHERE id=?1",
                            params![newer.id, newer.lifecycle.evidence_count],
                        )?;
                    }
                    receipts.push((newer.id.clone(), hash));
                }
            }
        } else {
            tx.execute(
                "UPDATE memory_entries SET fact_key=?2 WHERE id=?1",
                params![entry.id, key],
            )?;
            if let Some(hash) = digest(&entry) {
                imported.insert((entry.id.clone(), hash.clone()));
                receipts.push((entry.id.clone(), hash));
            }
            current.insert(slot, entry);
        }
    }
    for (id, hash) in receipts.into_iter().rev() {
        remember_digest(&tx, &id, &hash)?;
    }
    tx.commit()?;
    Ok(())
}

/// Deleting a card should also defeat retries of recently completed runs.
/// No statement, plaintext session, scope, or permanent negative preference
/// survives here. A new intentional statement in a later run is allowed.
#[derive(Debug)]
pub(super) struct Retired;
impl std::fmt::Display for Retired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("retired memory observation")
    }
}
impl std::error::Error for Retired {}

fn fingerprint(scope: &str, id: &str, key: &str, hash: &[u8]) -> Vec<u8> {
    let mut h = Sha256::new();
    for value in [scope, id, key] {
        h.update((value.len() as u64).to_be_bytes());
        h.update(value.as_bytes());
    }
    h.update(hash);
    h.finalize().to_vec()
}

fn was_retired(tx: &Transaction<'_>, mark: &[u8]) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM memory_retired_runs WHERE fingerprint=?1)",
        [mark],
        |row| row.get(0),
    )?)
}

pub(super) fn retired(tx: &Transaction<'_>, e: &Entry, key: Option<&str>) -> Result<bool> {
    let Some(hash) = digest(e) else {
        return Ok(false);
    };
    was_retired(
        tx,
        &fingerprint(&e.scope_type, &e.scope_id, key.unwrap_or(&e.summary), &hash),
    )
}

fn remember_retired(tx: &Transaction<'_>, mark: &[u8]) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO memory_retired_runs(fingerprint) VALUES(?1)",
        [mark],
    )?;
    tx.execute(
        "DELETE FROM memory_retired_runs WHERE rowid <=
        (SELECT rowid FROM memory_retired_runs ORDER BY rowid DESC LIMIT 1 OFFSET 1024)",
        [],
    )?;
    Ok(())
}

pub(super) fn first_revocation(
    tx: &Transaction<'_>,
    scope: &str,
    id: &str,
    subject: &str,
    run: Option<&str>,
) -> Result<bool> {
    let Some(run) = run.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(true);
    };
    let mark = fingerprint(scope, id, subject, &Sha256::digest(run.as_bytes()));
    if was_retired(tx, &mark)? {
        return Ok(false);
    }
    remember_retired(tx, &mark)?;
    Ok(true)
}

pub(super) fn retire(tx: &Transaction<'_>, id: &str) -> Result<()> {
    let mut stmt = tx.prepare(
        "SELECT e.scope_type,e.scope_id,COALESCE(e.fact_key,e.summary),r.run_hash
        FROM memory_receipts r JOIN memory_entries e ON e.id=r.entry_id WHERE r.entry_id=?1",
    )?;
    let rows = stmt.query_map([id], |r| {
        Ok(fingerprint(
            &r.get::<_, String>(0)?,
            &r.get::<_, String>(1)?,
            &r.get::<_, String>(2)?,
            &r.get::<_, Vec<u8>>(3)?,
        ))
    })?;
    for row in rows {
        remember_retired(tx, &row?)?;
    }
    Ok(())
}

impl Store {
    /// Match one authorized slot in an explicit local turn. Never edit
    /// manually maintained notes or pins and never match by vector distance.
    pub(super) fn revoke_rule(
        &self,
        scope: &str,
        id: &str,
        key: &str,
        run: Option<&str>,
    ) -> Result<bool> {
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if !first_revocation(&tx, scope, id, key, run)? {
            return Ok(false);
        }
        let rows = {
            let mut stmt = tx.prepare(
                "SELECT * FROM memory_entries WHERE
                scope_type=?1 AND scope_id=?2 AND fact_key=?3 AND origin='automatic'
                AND pinned=0 AND (status='active' OR
                    (status='pending_confirmation' AND memory_type='step' AND instr(tags_json,'\"observed\"')>0))",
            )?;
            let rows = stmt.query_map(params![scope, id, key], Self::row_to_workspace_memory)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut removed = Vec::new();
        for e in rows.into_iter().filter_map(ingest::validated) {
            if lifecycle::fact_key(&e).as_deref() != Some(key) {
                continue;
            }
            let links = super::history_consent::sources(&tx, &e.id)?;
            if Self::remove_memory_in_tx(&tx, &e.id)? {
                removed.push((e, links));
            }
        }
        tx.commit()?;
        drop(db);
        let changed = !removed.is_empty();
        let withheld = self.withhold_revoked_sources(&removed);
        for (entry, _) in removed {
            let id = entry.id;
            self.record_memory_event("revoke", Some(&id), "{}");
            self.delete_document_vectors(&super::embedding_store::document_id_for(
                super::embedding_store::EMBEDDING_SOURCE_MEMORY,
                &id,
            ));
        }
        withheld.map(|_| changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;
    const NEW: &str = "本项目的发布流程是先测试，再人工验收。";
    const OLD: &str = "本项目的发布流程是先测试，再打包。";

    fn say(store: &Store, run: &str, text: &str) -> Vec<Entry> {
        store
            .ingest_workspace_memories(&json!({
                "scopes":[{"scopeType":"project","scopeId":"p"}], "targetProjectId":"p",
                "userMessages":[text], "sourceSessionId":run
            }))
            .unwrap()
    }

    #[test]
    fn legacy_upgrade_is_idempotent_and_preserves_recent_corrections() {
        let templates = Store::open(Path::new(":memory:")).unwrap();
        let old = say(&templates, "a", OLD).pop().unwrap();
        let new = say(&templates, "b", NEW).pop().unwrap();
        let store = Store::open(Path::new(":memory:")).unwrap();
        {
            let db = store.memory_conn.lock().unwrap();
            let tx = db.unchecked_transaction().unwrap();
            tx.execute(
                "DELETE FROM memory_maintenance WHERE name='consolidation'",
                [],
            )
            .unwrap();
            for index in 0..28 {
                let mut e = if index == 22 {
                    old.clone()
                } else {
                    new.clone()
                };
                e.id = format!("legacy-{index}");
                e.updated_at = format!("2026-06-{:02}T10:00:00Z", index + 1);
                e.lifecycle.evidence_count = 1;
                e.source_session_id =
                    Some(format!("event-{}", if index == 20 { 19 } else { index }));
                match index {
                    24 => e.pinned = true,
                    25 => e.lifecycle.origin = "manual".into(),
                    26 => e.scope_id = "another".into(),
                    27 => e.source_text = Some("unrelated evidence".into()),
                    _ => (),
                }
                Store::write_workspace_memory(&tx, &e, None).unwrap();
            }
            tx.commit().unwrap();
            upgrade(&db).unwrap();
            upgrade(&db).unwrap();
            let count: i64 = db
                .query_row(
                    "SELECT COUNT(*) FROM memory_entries WHERE status='superseded'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 23);
            let receipts: usize = db
                .query_row(
                    "SELECT COUNT(*) FROM memory_receipts WHERE entry_id='legacy-23'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(receipts, RECEIPTS_PER_FACT);
        }
        let all = store.list_workspace_memories(40).unwrap();
        let winner = all.iter().find(|e| e.id == "legacy-23").unwrap();
        assert_eq!(winner.lifecycle.evidence_count, 22);
        for n in 23..28 {
            assert_eq!(
                all.iter()
                    .find(|e| e.id == format!("legacy-{n}"))
                    .unwrap()
                    .lifecycle
                    .status,
                "active"
            );
        }
        // Replay of a contradictory recent record cannot undo the winner.
        assert_eq!(say(&store, "event-22", OLD), std::slice::from_ref(winner));
        store.delete_workspace_memory(&winner.id).unwrap();
        assert!(say(&store, "event-22", OLD).is_empty());
        assert!(say(&store, "event-23", NEW).is_empty());
    }
}
