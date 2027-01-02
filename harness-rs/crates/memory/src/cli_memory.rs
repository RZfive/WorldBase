//! The CLI owns its provider history. The desktop owns a separate text
//! projection (cli-UUID, or cli-UUID_N for diverging branches). Only the
//! local workspace registration identifies the source. An inbox file never
//! grants history access, changes the assistant, or enables a tool.
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};

fn canonical(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
}

pub(crate) fn original(id: &str) -> Option<&str> {
    let rest = id.strip_prefix("cli-")?;
    let uuid = match rest.split_once('_') {
        Some((id, suffix)) if suffix.parse::<u64>().is_ok() => id,
        Some(_) => return None,
        None => rest,
    };
    canonical(uuid).then_some(uuid)
}

pub(crate) fn is_terminal(db: &Connection, id: &str) -> Result<bool> {
    if !canonical(id) {
        return Ok(false);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='cli.workspace.' || ?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw
        .and_then(|v| serde_json::from_str::<String>(&v).ok())
        .is_some_and(|v| std::path::Path::new(&v).is_absolute()))
}

fn same_owner(db: &Connection, source: &str, copy: &str) -> Result<bool> {
    Ok(is_terminal(db, source)?
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations s JOIN conversations d ON d.id=?2
          WHERE s.id=?1 AND coalesce(s.agent_id,'')=coalesce(d.agent_id,''))",
            params![source, copy],
            |r| r.get(0),
        )?)
}

/// Apply the most restrictive setting when a projection arrives. A
/// role-bound CLI history must not become the default assistant's history.
pub(crate) fn protect(db: &Connection, copy: &str) -> Result<()> {
    let Some(source) = original(copy) else {
        return Ok(());
    };
    if !same_owner(db, source, copy)? {
        db.execute(
            "UPDATE conversations SET memory_mode='off' WHERE id=?1 AND memory_mode!='off'",
            [copy],
        )?;
        return Ok(());
    }
    let primary = format!("cli-{source}");
    let mode: String = db.query_row(
        "SELECT CASE WHEN min(memory_mode IN ('normal','readOnly'))=0 THEN 'off'
         WHEN min(memory_mode='normal')=0 THEN 'readOnly' ELSE 'normal' END
         FROM conversations WHERE id IN (?1,?2,?3)",
        params![source, primary, copy],
        |r| r.get(0),
    )?;
    if copy == primary {
        db.execute(
            "UPDATE conversations SET memory_mode=?1 WHERE id IN (?2,?3) AND memory_mode<>?1",
            params![mode, source, copy],
        )?;
    } else {
        db.execute(
            "UPDATE conversations SET memory_mode=?1 WHERE id=?2 AND memory_mode<>?1",
            params![mode, copy],
        )?;
    }
    Ok(())
}

/// Only explicit settings changes can widen access. Branches keep their
/// own stricter settings. Never use a CLI-looking prefix as authority.
pub(crate) fn link_mode(db: &Connection, id: &str, mode: &str) -> Result<Option<String>> {
    let source = original(id).unwrap_or(id);
    let primary = format!("cli-{source}");
    if id != source {
        if !same_owner(db, source, id)? {
            ensure!(
                mode == "off",
                "the terminal source or its owner is unavailable"
            );
            return Ok(None);
        }
        if id != primary {
            let parent: String = db.query_row(
                "SELECT memory_mode FROM conversations WHERE id=?1",
                [source],
                |r| r.get(0),
            )?;
            ensure!(
                mode == "off" || parent == "normal" || parent == mode,
                "the source conversation is more restrictive"
            );
            return Ok(None);
        }
    } else if !is_terminal(db, source)? {
        return Ok(None);
    }
    let other = if id == source {
        primary.as_str()
    } else {
        source
    };
    if same_owner(db, source, &primary)? {
        db.execute(
            "UPDATE conversations SET memory_mode=?1 WHERE id=?2",
            params![mode, other],
        )?;
    }
    if mode != "normal" {
        db.execute("UPDATE conversations SET memory_mode=?1 WHERE id GLOB ?2 AND (memory_mode='normal' OR ?1='off')",
            params![mode,format!("{primary}_[0-9]*")])?;
    }
    Ok(Some(other.into()))
}

/// The original may be revoked either before or after desktop import.
/// Match exact visible user statements only within this one transcript family.
/// Reapplying also covers a rewritten projection with new message row IDs.
pub(crate) fn carry_withdrawals(db: &Connection, id: &str) -> Result<()> {
    let source = original(id).unwrap_or(id);
    if !is_terminal(db, source)? {
        return Ok(());
    }
    let primary = format!("cli-{source}");
    let branch = format!("{primary}_[0-9]*");
    db.execute(
        "WITH family AS MATERIALIZED (
            SELECT id FROM conversations WHERE id IN (?1,?2) OR id GLOB ?3
        ), candidates AS MATERIALIZED (
          SELECT id,conversation_id,memory_withheld,trim(content,?4) AS text,
                 row_number() OVER (PARTITION BY conversation_id ORDER BY id) AS ordinal
          FROM messages WHERE conversation_id IN family
           AND role='user' AND tool_results_json='[]' AND trim(content,?4)!=''
           AND EXISTS(SELECT 1 FROM messages WHERE conversation_id IN family AND memory_withheld=1)
        )
        UPDATE messages SET memory_withheld=1 WHERE id IN (
            SELECT to_copy.id FROM candidates to_copy JOIN candidates withdrawn
            ON to_copy.ordinal=withdrawn.ordinal AND to_copy.text=withdrawn.text
            WHERE to_copy.conversation_id<>withdrawn.conversation_id
              AND to_copy.memory_withheld=0 AND withdrawn.memory_withheld=1
        )",
        params![source, primary, branch, " \t\r\n"],
    )?;
    Ok(())
}

/// Existing desktop catalogs can predate protection of CLI sources.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM settings WHERE key='memory.cli_projections.v1')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    let tx = db.unchecked_transaction()?;
    let copies = {
        let mut rows = tx.prepare("SELECT id FROM conversations WHERE id GLOB 'cli-????????-????-????-????-????????????*'")?;
        let all = rows.query_map([], |r| r.get::<_, String>(0))?;
        all.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in copies {
        protect(&tx, &id)?;
        carry_withdrawals(&tx, &id)?;
    }
    tx.execute(
        "INSERT OR IGNORE INTO settings(key,value) VALUES ('memory.cli_projections.v1','true')",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

/// A checked task may have originated in a terminal before Electron
/// accepted its projection. Only reveal it after the same user statement
/// is independently visible in the current desktop catalog. Never expose
/// the provider transcript itself or rely on an inbox filename.
pub(crate) fn visible_task(db: &Connection, source: &str, task: &str) -> Result<bool> {
    if !is_terminal(db, source)? {
        return Ok(false);
    }
    let copy = format!("cli-{source}");
    if !same_owner(db, source, &copy)? {
        return Ok(false);
    }
    let visible: Option<i64> = db
        .query_row(
            "SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE c.id=?1 AND c.memory_mode='normal' AND c.catalog_listed=1 AND m.role='user'
           AND m.tool_results_json='[]' AND m.memory_withheld=0 AND m.content=?2
         ORDER BY m.id DESC LIMIT 1",
            params![copy, task],
            |r| r.get(0),
        )
        .optional()?;
    match visible {
        Some(id) => Ok(!crate::history_consent::withdrawn_after(
            db, &copy, id, task,
        )?),
        None => Ok(false),
    }
}

impl super::Store {
    /// Called by the terminal after publishing its first visible text snapshot
    /// with explicit history permission. This bridges the interval before the
    /// desktop importer runs (including terminal-only profiles). The desktop
    /// owns existing copies and decides whether a later turn is a fork.
    pub fn register_cli_projection(&self, source: &str, last_id: i64) -> Result<bool> {
        if !self.live_memory_mode(Some(source)).can_update() || !self.can_use_memory() {
            return Ok(false);
        }
        let copy = format!("cli-{source}");
        let mut db = self.conn.lock().unwrap();
        if !is_terminal(&db, source)?
            || !self
                .data_dir()
                .join("cli-conversations")
                .join(format!("{copy}.json"))
                .is_file()
            || self
                .data_dir()
                .join("conversations")
                .join(format!("{copy}.json"))
                .exists()
        {
            return Ok(false);
        }
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO conversations
               (id,title,created_at,updated_at,catalog_listed,catalog_mirror_only,memory_mode)
             SELECT ?2,title,created_at,updated_at,1,1,'normal' FROM conversations
              WHERE id=?1 AND coalesce(agent_id,'')='' AND memory_mode='normal'
              AND forked_from_conversation_id IS NULL",
            params![source, copy],
        )?;
        let mut offset = 0i64;
        if inserted == 0 {
            // An earlier terminal-only snapshot can grow by a suffix.
            // Stop if either side was hidden, taken over, or rewritten.
            let editable: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM conversations c JOIN conversations s ON s.id=?1
                  WHERE c.id=?2 AND c.catalog_mirror_only=1 AND c.catalog_listed=1
                   AND c.memory_mode='normal' AND s.memory_mode='normal'
                   AND coalesce(c.agent_id,'')='' AND coalesce(s.agent_id,'')=''
                   AND s.forked_from_conversation_id IS NULL)",
                params![source, copy],
                |r| r.get(0),
            )?;
            if !editable {
                return Ok(false);
            }
            let mut read = tx.prepare(
                "SELECT role,content FROM messages WHERE conversation_id=?1
                 AND id<=?2 AND role IN ('user','assistant') AND tool_results_json='[]'
                 AND trim(content,?3)!='' ORDER BY id",
            )?;
            let mut existing = tx.prepare(
                "SELECT role,content FROM messages WHERE conversation_id=?1 ORDER BY id",
            )?;
            let mut src = read.query(params![source, last_id, " \t\r\n"])?;
            let mut dst = existing.query([&copy])?;
            while let Some(line) = dst.next()? {
                let Some(raw) = src.next()? else {
                    return Ok(false);
                };
                if line.get_ref(0)? != raw.get_ref(0)? || line.get_ref(1)? != raw.get_ref(1)? {
                    return Ok(false);
                }
                offset += 1;
            }
        }
        // Match the text projection used by the CLI exporter. Never expose
        // internal calls, signatures, attachments, or the provider transcript.
        let copied=tx.execute(
            "INSERT INTO messages (conversation_id,role,content,created_at,memory_withheld)
             SELECT ?2,role,content,created_at,memory_withheld FROM messages WHERE conversation_id=?1
                AND role IN ('user','assistant') AND tool_results_json='[]' AND trim(content,?3)!=''
                AND id<=?4 ORDER BY id LIMIT -1 OFFSET ?5",params![source,copy," \t\n\r",last_id,offset])?;
        if copied == 0 {
            return Ok(false);
        }
        tx.execute("UPDATE conversations SET updated_at=(SELECT updated_at FROM conversations WHERE id=?1) WHERE id=?2",params![source,copy])?;
        tx.commit()?;
        Ok(true)
    }
}

/// Removing a registered desktop copy also withdraws earlier observations
/// of the same terminal conversation. Keep the provider transcript intact.
/// A branch, a guessed name or a copy bound to a different owner is inert.
pub(crate) fn retire_projection(db: &Connection, id: &str) -> Result<()> {
    let Some(source) = original(id).filter(|_| !id.contains('_')) else {
        return Ok(());
    };
    if same_owner(db, source, id)? {
        db.execute(
            "UPDATE conversations SET reflection_cutoff=max(reflection_cutoff,
              ifnull((SELECT max(id) FROM messages WHERE conversation_id=?1),0)) WHERE id=?1",
            [source],
        )?;
    }
    Ok(())
}

/// Catalog sync flattens whitespace and omits tool carriers. A plain
/// suffix or a presentation-only rewrite keeps existing votes. An edited
/// primary projection stops corroborating the old conversation.
pub(crate) fn retire_rewritten_source(
    db: &Connection,
    id: &str,
    preserved: i64,
    tail: &[crate::ChatMessage],
) -> Result<()> {
    if original(id).is_none() || id.contains('_') {
        return Ok(());
    }
    let mut stmt = db.prepare_cached(
        "SELECT role,content FROM messages WHERE conversation_id=?1 AND id>?2
         AND role IN ('user','assistant') AND trim(content,?3)!='' AND tool_results_json='[]' ORDER BY id"
    )?;
    let mut old = stmt.query(params![id, preserved, " \t\r\n"])?;
    let mut new = tail.iter().filter(|m| {
        m.tool_results.is_empty() && !m.content.trim().is_empty() && m.role != crate::Role::System
    });
    while let Some(row) = old.next()? {
        let role = row.get::<_, String>(0)?;
        let text = row.get_ref(1)?.as_str()?;
        if !new.next().is_some_and(|m| {
            crate::role_to_str(m.role) == role
                && m.content.split_whitespace().eq(text.split_whitespace())
        }) {
            return retire_projection(db, id);
        }
    }
    Ok(())
}

/// Tie a direct pointer ("forget my last message") to the same human
/// turn of the primary pair. Never match just by topic or a repeated quote.
/// Require the full human prefix to agree so a divergent copy cannot erase
/// something in the terminal. No raw text is copied to the memory database.
pub(crate) fn matching_user_turn(
    db: &Connection,
    id: &str,
    message: i64,
) -> Result<Option<(String, i64)>> {
    let source = original(id).unwrap_or(id);
    if !canonical(source) || id.contains('_') {
        return Ok(None);
    }
    let copy = format!("cli-{source}");
    if !same_owner(db, source, &copy)? {
        return Ok(None);
    }
    let other = if id == source { copy } else { source.into() };
    let sql = "SELECT m.id,m.content FROM messages m JOIN conversations c ON c.id=m.conversation_id
        WHERE m.conversation_id=?1 AND c.memory_mode='normal' AND m.role='user' AND m.tool_results_json='[]'
          AND trim(m.content,?2)!='' ORDER BY m.id";
    let mut left = db.prepare(sql)?;
    let mut right = db.prepare(sql)?;
    let mut a = left.query(params![id, " \t\r\n"])?;
    let mut b = right.query(params![other, " \t\r\n"])?;
    while let (Some(a), Some(b)) = (a.next()?, b.next()?) {
        if a.get_ref(1)? != b.get_ref(1)? {
            break;
        }
        if a.get::<_, i64>(0)? == message {
            return Ok(Some((other, b.get(0)?)));
        }
    }
    Ok(None)
}
