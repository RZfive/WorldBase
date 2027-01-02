//! Local, explicit cleanup of pre-verification tool traces. An identical tool
//! sequence is a repeated *shape*, not evidence of the same intent, actor or
//! successful outcome. Retain every source row in place (including receipts)
//! as the undo log. Only group references, never a second transcript, persist.
use super::{compaction, embedding_store, vector, Store};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OpenFlags, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use worldbase_privacy::Redactor;
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

const TITLE: &str = "常用执行链路";
const DETAILS: &str = "该步骤来自已完成会话的工具执行顺序，可在相似任务中优先复用。";
const MAX_BATCHES: usize = 32;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    action: String,
    scope_type: Option<String>,
    scope_id: Option<String>,
    token: Option<String>,
    batch_id: Option<String>,
}

impl Request {
    fn parse(input: Value) -> Result<Self> {
        ensure!(
            input
                .as_object()
                .is_some_and(|obj| obj.values().all(Value::is_string)),
            "invalid trace request"
        );
        let req: Self = serde_json::from_value(input)?;
        let scoped = req.scope_type.is_some() || req.scope_id.is_some();
        ensure!(
            req.scope_type
                .as_deref()
                .is_none_or(|k| matches!(k, "project" | "agent"))
                && req
                    .scope_id
                    .as_ref()
                    .is_none_or(|id| req.scope_type.is_some()
                        && !id.trim().is_empty()
                        && id.trim() == id)
                && match req.action.as_str() {
                    "preview" => req.batch_id.is_none() && req.token.is_none(),
                    "apply" => req.batch_id.is_none() && req.token.is_some(),
                    "history" => !scoped && req.batch_id.is_none() && req.token.is_none(),
                    "undo" | "inspect" => !scoped && req.batch_id.is_some() && req.token.is_none(),
                    _ => false,
                },
            "invalid trace request"
        );
        Ok(req)
    }
}

pub(super) fn raw_trace(e: &Entry) -> bool {
    e.memory_type == "step"
        && e.title == TITLE
        && matches!(e.lifecycle.origin.as_str(), "legacy" | "automatic")
        && e.tags.iter().any(|tag| tag == "tools")
}

// Old Electron used JS UTF-16 code units and base 36; Rust used chars and hex.
fn matches_legacy_id(e: &Entry) -> bool {
    let seed = format!("{}|{}|step|{TITLE}|{}", e.scope_type, e.scope_id, e.summary);
    if e.id == super::stable_memory_id(&seed) {
        return true;
    }
    let mut n = seed
        .encode_utf16()
        .fold(0i32, |h, u| h.wrapping_mul(31).wrapping_add(i32::from(u)))
        .unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(n % 36, 36).unwrap());
        n /= 36;
        if n == 0 {
            break;
        }
    }
    e.id.strip_prefix("mem_")
        .is_some_and(|id| id.chars().eq(digits.into_iter().rev()))
}

#[derive(Ord, PartialOrd, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Shape {
    scope_type: String,
    scope_id: String,
    format: &'static str,
    sequence: Vec<String>,
}

// AI compaction protects any trace-shaped card. For ordinary retrieval, leave
// pins and unrecognized legacy edits available exactly as the user saved them.
pub(super) fn unverified(e: &Entry) -> bool {
    raw_trace(e)
        && !e.pinned
        && (e.lifecycle.origin == "automatic"
            || matches_legacy_id(e)
                && e.details.as_deref() == Some(DETAILS)
                && e.source_text.is_none()
                && e.tags == ["workflow", "tools"]
                && e.lifecycle.revision == 1)
}

fn recognize(e: &Entry, known: &mut Option<Redactor>) -> Option<Shape> {
    if !raw_trace(e)
        || !matches!(e.scope_type.as_str(), "project" | "agent")
        || e.scope_id.trim().is_empty()
        || e.scope_id.trim() != e.scope_id
        || e.lifecycle.restricted
        || e.pinned
        || e.lifecycle.revision != 1
        || e.lifecycle.expires_at.is_some()
        || e.lifecycle.source_predicate.is_some()
        || e.source_text.is_some()
        || !e.source_message_ids.is_empty()
        || e.lifecycle.evidence_count == 0
        || e.tags != ["workflow", "tools"]
        || e.details.as_deref() != Some(DETAILS)
        || e.importance != 0.72
        || e.confidence != 0.7
        || (e.lifecycle.origin == "legacy" && !matches_legacy_id(e))
        || e.source_session_id
            .as_ref()
            .is_some_and(|s| s.starts_with("im_") || s.starts_with("handoff-"))
        || compaction::sensitive_project_recall(e)
        || e.source_session_id
            .iter()
            .chain(&e.source_conversation_id)
            .any(|id| {
                worldbase_privacy::has_unresolved_mask(id)
                    || Redactor::default().mask(&mut id.clone())
            })
        || known.as_mut().is_some_and(|r| {
            [&e.scope_id, &e.summary]
                .iter()
                .any(|v| r.mask(&mut v.to_string()))
        })
    {
        return None;
    }
    let (format, raw) = e
        .summary
        .strip_prefix("已完成的工具顺序: ")
        .map(|s| ("completed", s))
        .or_else(|| {
            e.summary
                .strip_prefix("近期高频执行顺序: ")
                .map(|s| ("recent", s))
        })?;
    let sequence: Vec<_> = raw.split(" -> ").map(str::to_owned).collect();
    if !(2..=64).contains(&sequence.len())
        || sequence.iter().any(|s| {
            s.is_empty()
                || s.len() > 96
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
        })
    {
        return None;
    }
    Some(Shape {
        scope_type: e.scope_type.clone(),
        scope_id: e.scope_id.clone(),
        format,
        sequence,
    })
}

#[derive(Default)]
struct Group {
    count: usize,
    observations: u64,
    provenance: HashSet<String>,
}

// Only a leading lookup/read can vary. A neighboring shape is an explanation
// for *not* merging. In particular, never sort a sequence or drop a retry.
fn neighborhood(s: &Shape) -> (&str, &str, &str, &[String]) {
    let n = s
        .sequence
        .iter()
        .take_while(|tool| {
            matches!(
                tool.as_str(),
                "read_file"
                    | "read_project_file"
                    | "list_directory"
                    | "search_files"
                    | "list_project_files"
                    | "coding_read"
                    | "coding_search"
                    | "search_project_files"
            )
        })
        .count();
    let tail = if n == s.sequence.len() {
        &s.sequence[..]
    } else {
        &s.sequence[n..]
    };
    (&s.scope_type, &s.scope_id, s.format, tail)
}

#[derive(Default)]
struct Plan {
    token: String,
    scanned: usize,
    groups: BTreeMap<Shape, Group>,
    // id, group key, exact snapshot digest
    members: Vec<(String, Vec<u8>, Vec<u8>)>,
}

fn fingerprint(e: &Entry) -> Result<Vec<u8>> {
    Ok(Sha256::digest(serde_json::to_vec(e)?).to_vec())
}

impl Plan {
    fn result(&self, req: &Request, history: Vec<Value>, restored: usize) -> Value {
        let mut neighbors = HashMap::new();
        for shape in self.groups.keys() {
            *neighbors.entry(neighborhood(shape)).or_insert(0usize) += 1;
        }
        let groups: Vec<_> = self
            .groups
            .iter()
            .map(|(shape, g)| {
                let mut value = json!(shape);
                value["count"] = json!(g.count);
                value["sources"] = json!(g.provenance.len());
                value["observations"] = json!(g.observations);
                value["similar"] = json!(neighbors[&neighborhood(shape)] - 1);
                value
            })
            .collect();
        json!({"action":req.action,"scanned":self.scanned,"protected":self.scanned-self.members.len(),
               "duplicates":self.members.len()-groups.len(),"archived":self.members.len()+restored,
               "groups":groups,"history":history,"token":self.token})
    }
}

fn table(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

// Read old Electron catalogs without running any startup migrations in preview.
fn scan(tx: &Transaction<'_>, req: &Request, mut known: Option<Redactor>) -> Result<Plan> {
    let mut plan = Plan::default();
    let mut digest = Sha256::new();
    let generation: i64 = if table(tx, "memory_trace_batches")? {
        tx.query_row("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='memory_trace_batches'),0)",[],|r|r.get(0))?
    } else {
        0
    };
    digest.update(serde_json::to_vec(&(
        "traces-v1",
        generation,
        &req.scope_type,
        &req.scope_id,
    ))?);
    if table(tx, "memory_entries")? {
        let mut columns = tx.prepare("SELECT name FROM pragma_table_info('memory_entries')")?;
        let present = columns
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        let mut select = "SELECT *".to_owned();
        for (field, default) in [
            ("status", "'active'"),
            ("origin", "'legacy'"),
            ("sensitivity", "'normal'"),
            ("evidence_count", "1"),
            ("revision", "1"),
            ("source_text", "NULL"),
            ("source_predicate", "NULL"),
            ("expires_at", "NULL"),
            ("last_confirmed_at", "NULL"),
            ("fact_key", "NULL"),
        ] {
            if !present.contains(field) {
                select.push_str(&format!(",{default} AS {field}"));
            }
        }
        let sql = if req.batch_id.is_some() {
            ensure!(
                table(tx, "memory_trace_members")?,
                "trace_batch_unavailable"
            );
            format!("{ARCHIVE_QUERY} AND m.batch_id=?4 ORDER BY m.entry_id")
        } else {
            format!(
                "{select} FROM memory_entries WHERE memory_type='step'
                AND title=?1 AND status='active' AND (?2 IS NULL OR scope_type=?2)
                AND (?3 IS NULL OR scope_id=?3) AND ?4 IS NULL ORDER BY id"
            )
        };
        let mut stmt = tx.prepare(&sql)?;
        let mut rows = stmt.query(params![TITLE, req.scope_type, req.scope_id, req.batch_id])?;
        while let Some(row) = rows.next()? {
            plan.scanned += 1;
            let e = if req.batch_id.is_some() {
                archived_entry(row)?
            } else {
                if !original_fields(row)? {
                    continue;
                }
                Store::row_to_workspace_memory(row)?
            };
            let Some(shape) = recognize(&e, &mut known) else {
                continue;
            };
            let snapshot = fingerprint(&e)?;
            digest.update(&snapshot);
            let key = Sha256::digest(serde_json::to_vec(&shape)?).to_vec();
            if req.batch_id.is_some() {
                ensure!(
                    row.get::<_, Vec<u8>>("shape")? == key,
                    "trace_undo_conflict"
                );
            }
            let g = plan.groups.entry(shape).or_default();
            g.count += 1;
            g.observations += u64::from(e.lifecycle.evidence_count);
            if let Some(id) = e
                .source_session_id
                .or(e.source_conversation_id)
                .filter(|v| !v.is_empty())
            {
                g.provenance.insert(id);
            }
            plan.members.push((e.id, key, snapshot));
        }
    }
    digest.update((plan.scanned as u64).to_be_bytes());
    if req.batch_id.is_some() {
        ensure!(plan.scanned > 0, "trace_batch_unavailable");
    } else {
        plan.token = format!("{:x}", digest.finalize());
    }
    Ok(plan)
}

fn history(tx: &Transaction<'_>) -> Result<Vec<Value>> {
    if !table(tx, "memory_trace_batches")? {
        return Ok(vec![]);
    }
    let mut stmt = tx.prepare(
        "SELECT b.batch_id,b.created_at,b.scope_type,b.scope_id,count(*)
        FROM memory_trace_batches b JOIN memory_trace_members m ON b.batch_id=m.batch_id
        GROUP BY b.seq ORDER BY b.seq DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        let mut v = json!({
            "batchId": r.get::<_, String>(0)?,
            "createdAt": r.get::<_, String>(1)?,
            "archived": r.get::<_, usize>(4)?
        });
        if let Some(k) = r.get::<_, Option<String>>(2)? {
            v["scopeType"] = json!(k);
        }
        if let Some(id) = r.get::<_, Option<String>>(3)? {
            v["scopeId"] = json!(id);
        }
        Ok(v)
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn archive(tx: &Transaction<'_>, req: &Request, plan: &Plan) -> Result<Vec<String>> {
    ensure!(
        req.token.as_ref() == Some(&plan.token),
        "trace_preview_changed"
    );
    if plan.members.is_empty() {
        return Ok(vec![]);
    }
    let archived: usize = tx.query_row(
        "SELECT COUNT(*) FROM memory_entries WHERE status='trace_archived'",
        [],
        |r| r.get(0),
    )?;
    ensure!(
        history(tx)?.len() < MAX_BATCHES
            && archived + plan.members.len() <= super::lifecycle::TOTAL_LIMIT,
        "trace_history_full"
    );
    tx.execute_batch("CREATE TABLE IF NOT EXISTS memory_trace_batches(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL, scope_type TEXT, scope_id TEXT);
        CREATE TABLE IF NOT EXISTS memory_trace_members(
        entry_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, shape BLOB NOT NULL, snapshot BLOB NOT NULL);
        CREATE INDEX IF NOT EXISTS memory_trace_group ON memory_trace_members(batch_id,shape);
        CREATE TRIGGER IF NOT EXISTS forget_trace_member AFTER DELETE ON memory_entries
        WHEN old.status='trace_archived' BEGIN
            DELETE FROM memory_trace_members WHERE entry_id=old.id;
            DELETE FROM memory_trace_batches WHERE NOT EXISTS
                (SELECT 1 FROM memory_trace_members WHERE batch_id=memory_trace_batches.batch_id);
        END;")?;
    let batch = uuid::Uuid::new_v4().to_string();
    tx.execute("INSERT INTO memory_trace_batches(batch_id,created_at,scope_type,scope_id) VALUES(?1,?2,?3,?4)",
               params![batch,vector::now_iso(),req.scope_type,req.scope_id])?;
    let mut docs = Vec::new();
    let mut member = tx.prepare(
        "INSERT INTO memory_trace_members(entry_id,batch_id,shape,snapshot) VALUES(?1,?2,?3,?4)",
    )?;
    let mut hide = tx.prepare(
        "UPDATE memory_entries SET status='trace_archived' WHERE id=?1 AND status='active'",
    )?;
    for (id, key, snapshot) in &plan.members {
        member.execute(params![id, batch, key, snapshot])?;
        ensure!(hide.execute([id])? == 1, "trace_preview_changed");
        Store::remove_memory_index_in_tx(tx, id)?;
        docs.push(embedding_store::document_id_for(
            embedding_store::EMBEDDING_SOURCE_MEMORY,
            id,
        ));
    }
    Ok(docs)
}

const ARCHIVE_QUERY: &str = "SELECT e.*,m.snapshot,m.shape FROM memory_trace_members m
    LEFT JOIN memory_entries e ON e.id=m.entry_id WHERE 1";

fn original_fields(row: &rusqlite::Row<'_>) -> Result<bool> {
    Ok(row.get::<_, Option<String>>("fact_key")?.is_none()
        && serde_json::from_str::<Vec<String>>(&row.get::<_, String>("source_message_ids_json")?)
            .is_ok_and(|v| v.is_empty())
        && serde_json::from_str::<Vec<String>>(&row.get::<_, String>("tags_json")?)
            .is_ok_and(|v| v == ["workflow", "tools"]))
}

fn archived_entry(row: &rusqlite::Row<'_>) -> Result<Entry> {
    ensure!(
        row.get::<_, Option<String>>("status")?.as_deref() == Some("trace_archived")
            && original_fields(row)?,
        "trace_undo_conflict"
    );
    let mut e = Store::row_to_workspace_memory(row)?;
    e.lifecycle.status = "active".into();
    ensure!(
        !e.lifecycle.restricted && row.get::<_, Vec<u8>>("snapshot")? == fingerprint(&e)?,
        "trace_undo_conflict"
    );
    Ok(e)
}

fn undo(tx: &Transaction<'_>, batch: &str) -> Result<usize> {
    ensure!(
        table(tx, "memory_trace_members")?,
        "trace_batch_unavailable"
    );
    let mut stmt = tx.prepare(&format!(
        "{ARCHIVE_QUERY} AND m.batch_id=?1 ORDER BY m.entry_id"
    ))?;
    let mut rows = stmt.query([batch])?;
    let mut restored = 0;
    while let Some(row) = rows.next()? {
        let e = archived_entry(row)?;
        ensure!(
            tx.execute(
                "UPDATE memory_entries SET status='active' WHERE id=?1 AND status='trace_archived'",
                [&e.id]
            )? == 1,
            "trace_undo_conflict"
        );
        Store::index_memory_in_tx(tx, &e)?;
        restored += 1;
    }
    ensure!(restored > 0, "trace_batch_unavailable");
    tx.execute(
        "DELETE FROM memory_trace_members WHERE batch_id=?1",
        [batch],
    )?;
    tx.execute(
        "DELETE FROM memory_trace_batches WHERE batch_id=?1",
        [batch],
    )?;
    Ok(restored)
}

fn preview(db: &mut Connection, req: &Request, known: Option<Redactor>) -> Result<Value> {
    let tx = db.transaction()?;
    let plan = match req.action.as_str() {
        "preview" | "inspect" => scan(&tx, req, known)?,
        "history" => Plan::default(),
        _ => anyhow::bail!("expected read-only trace action"),
    };
    Ok(plan.result(req, history(&tx)?, 0))
}

impl Store {
    /// The standalone CLI must not initialize a new profile, migrate a database
    /// or start an indexing job just because the user asked for a preview.
    pub fn read_trace_plan(input: Value) -> Result<Value> {
        let req = Request::parse(input)?;
        let path = super::memory_database_path(&Self::default_dir().join("app.sqlite"));
        let mut db = if path.try_exists()? {
            Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
        } else {
            Connection::open_in_memory()?
        };
        preview(&mut db, &req, None)
    }

    pub fn organize_traces(&self, input: Value) -> Result<Value> {
        let req = Request::parse(input)?;
        let known = self.compaction_secrets();
        let mut conn = self.memory_conn.lock().unwrap();
        if matches!(req.action.as_str(), "preview" | "history" | "inspect") {
            return preview(&mut conn, &req, known);
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (plan, docs, restored) = if let Some(batch) = &req.batch_id {
            (Plan::default(), vec![], undo(&tx, batch)?)
        } else {
            let plan = scan(&tx, &req, known)?;
            let docs = archive(&tx, &req, &plan)?;
            (plan, docs, 0)
        };
        let result = plan.result(&req, history(&tx)?, restored);
        tx.commit()?;
        drop(conn);
        // Source, FTS and outbox were changed atomically. Stale vectors cannot
        // resolve via the catalog. Cleanup rechecks for a racing cross-client undo.
        if !docs.is_empty() && self.delete_forgotten_vectors(&docs).is_err() {
            tracing::warn!("trace vector cleanup deferred");
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
