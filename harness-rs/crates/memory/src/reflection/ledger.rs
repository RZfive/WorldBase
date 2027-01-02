use super::*;
use rusqlite::TransactionBehavior;
use std::collections::HashMap;

#[derive(Clone, Copy)]
pub(super) struct Wanted<'a> {
    pub scope: &'a Scope,
    pub task: &'a str,
    pub audience: &'a str,
    pub scenario: Option<&'a str>,
    // Only for an explicit objection to a previous inference. Permissions
    // and scope filtering still apply to every source.
    pub all_uses: bool,
}

// seq is for recency within a second. Neither raw message text, raw command
// arguments nor test output is written here. Group deletion removes all
// supporting votes, including those used by a more general hypothesis.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
    "CREATE TABLE IF NOT EXISTS memory_reflections (
        seq INTEGER PRIMARY KEY, group_id TEXT NOT NULL, project TEXT NOT NULL,
        owner TEXT NOT NULL, task TEXT NOT NULL, component TEXT NOT NULL, axis TEXT NOT NULL,
        advice TEXT NOT NULL, corrective INTEGER NOT NULL, transferable INTEGER NOT NULL,
        conversation TEXT NOT NULL, message INTEGER NOT NULL, anchor INTEGER NOT NULL, response INTEGER,
        proof BLOB NOT NULL, task_hash BLOB NOT NULL, parent TEXT, revision INTEGER,
        created INTEGER NOT NULL DEFAULT(unixepoch()), UNIQUE(group_id,conversation)
    );
    CREATE TABLE IF NOT EXISTS memory_reflection_blocks (
        id TEXT PRIMARY KEY, created INTEGER NOT NULL DEFAULT(unixepoch())
    );
    CREATE TABLE IF NOT EXISTS memory_reflection_anchors (
        conversation TEXT PRIMARY KEY, message INTEGER NOT NULL, proof BLOB NOT NULL,
        created INTEGER NOT NULL DEFAULT(unixepoch())
    );
    CREATE INDEX IF NOT EXISTS memory_reflections_scope ON memory_reflections(project,owner,seq);
    CREATE INDEX IF NOT EXISTS memory_reflections_source ON memory_reflections(conversation,message);
    CREATE TRIGGER IF NOT EXISTS memory_reflections_delete AFTER DELETE ON memory_entries
      BEGIN DELETE FROM memory_reflections WHERE parent=old.id; END;")?;
    let has_response = || {
        db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('memory_reflections') WHERE name='response')",[],|row|row.get::<_,bool>(0))
    };
    if !has_response()? {
        if let Err(e) = db.execute(
            "ALTER TABLE memory_reflections ADD COLUMN response INTEGER",
            [],
        ) {
            if !has_response()? {
                return Err(e.into());
            }
        }
    }
    Ok(())
}

/// A desktop deletion can just drop a catalog entry, leaving the provider
/// transcript on disk. Retire its evidence in the same transaction. A fresh
/// direct task after re-enabling the conversation may still teach a new rule.
/// IDs are AUTOINCREMENT. An unlisted CLI chat is not a removed catalog entry.
pub(crate) fn guard_sources(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS retire_unlisted_reflections
         AFTER UPDATE OF catalog_listed,memory_mode ON conversations
         WHEN (old.catalog_listed=1 AND new.catalog_listed=0)
           OR (old.memory_mode='normal' AND new.memory_mode!='normal')
         BEGIN
           UPDATE conversations SET reflection_cutoff=max(reflection_cutoff,
             ifnull((SELECT max(m.id) FROM messages m WHERE m.conversation_id=conversations.id),0))
           WHERE id=old.id;
         END;",
    )?;
    Ok(())
}

pub(super) struct Receipt {
    chat: String,
    message: i64,
    anchor: i64,
    response: Option<i64>,
    proof: Vec<u8>,
    pub(super) task_hash: Vec<u8>,
}

fn signature(chat: &str, id: i64, text: &str) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(id.to_be_bytes());
    hash.update(chat.as_bytes());
    hash.update([0]);
    hash.update(text.trim().as_bytes());
    hash.finalize().to_vec()
}

fn task_hash(text: &str) -> Vec<u8> {
    let compact = text
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();
    Sha256::digest(compact.as_bytes()).to_vec()
}

fn combine(a: &[u8], b: &[u8]) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(a);
    hash.update(b);
    hash.finalize().to_vec()
}

fn scoped_proof(scope: &Scope, sig: &[u8]) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(&scope.project, &scope.owner)).unwrap());
    hash.update(sig);
    hash.finalize().to_vec()
}

pub(crate) fn dismiss(db: &Connection, id: &str) -> Result<()> {
    if db.execute("DELETE FROM memory_reflections WHERE group_id=?1", [id])? > 0 {
        suppress(db, id)?;
    }
    Ok(())
}

pub(super) fn suppress(db: &Connection, id: &str) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO memory_reflection_blocks(id) VALUES(?1)",
        [id],
    )?;
    db.execute("DELETE FROM memory_reflection_blocks WHERE created NOT BETWEEN unixepoch('now','-30 days') AND unixepoch('now','+1 minute')
       OR id IN (SELECT id FROM memory_reflection_blocks ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 1024)",[])?;
    Ok(())
}

impl Store {
    pub(super) fn reflection_blocks(&self) -> Result<HashSet<String>> {
        let db = self.memory_conn.lock().unwrap();
        let mut stmt=db.prepare_cached("SELECT id FROM memory_reflection_blocks WHERE created BETWEEN unixepoch('now','-30 days') AND unixepoch('now','+1 minute') LIMIT 1024")?;
        let result = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(result)
    }

    /// Only a completed, eligible, directly observed task can be the
    /// antecedent of a short follow-up. An import, failed turn or same
    /// conversation moved to a different project cannot provide the proof.
    pub(super) fn remember_anchor(&self, scope: &Scope, source: &Receipt) -> Result<()> {
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO memory_reflection_anchors (conversation,message,proof)
            SELECT ?1,?2,?3 FROM memory_preferences WHERE id=1 AND use_memory AND update_memory AND learn_workflows
            ON CONFLICT(conversation) DO UPDATE SET message=excluded.message,proof=excluded.proof,created=unixepoch()
            WHERE message<excluded.message",
            params![source.chat, source.message, scoped_proof(scope,&source.proof)])?;
        tx.execute("DELETE FROM memory_reflection_anchors WHERE created NOT BETWEEN unixepoch('now','-7 days') AND unixepoch('now','+1 minute')
           OR conversation IN (SELECT conversation FROM memory_reflection_anchors ORDER BY created DESC,message DESC LIMIT -1 OFFSET 256)",[])?;
        tx.commit()?;
        Ok(())
    }

    /// A short follow-up such as "that's too long" can be attributed to
    /// the immediately preceding user task in this conversation only.
    pub(super) fn reflection_source(
        &self,
        scope: &Scope,
        chat: &str,
        text: &str,
        follow_up: bool,
    ) -> Result<Option<(Receipt, Option<String>)>> {
        if crate::is_companion_conversation(chat) || chat.is_empty() || chat.len() > 256 {
            return Ok(None);
        }
        let db = self.conn.lock().unwrap();
        let mut stmt = db.prepare_cached(
            "SELECT m.id,CASE WHEN m.memory_withheld=0 AND m.id>c.reflection_cutoff AND length(CAST(m.content AS BLOB))<=4096 THEN m.content END
               FROM messages m JOIN conversations c ON c.id=m.conversation_id
              WHERE m.conversation_id=?1 AND m.role='user' AND m.tool_results_json='[]'
                AND c.memory_mode='normal' AND coalesce(c.agent_id,'')=?2
              ORDER BY m.id DESC LIMIT 2")?;
        let mut rows = stmt.query(params![chat, scope.owner])?;
        let Some(current) = rows.next()? else {
            return Ok(None);
        };
        let message = current.get(0)?;
        if current
            .get::<_, Option<String>>(1)?
            .as_deref()
            .map(str::trim)
            != Some(text.trim())
        {
            return Ok(None);
        }
        let mut receipt = Receipt {
            chat: chat.to_owned(),
            message,
            anchor: message,
            response: None,
            proof: signature(chat, message, text),
            task_hash: task_hash(text),
        };
        if !follow_up {
            return Ok(Some((receipt, None)));
        }
        let Some(last) = rows.next()? else {
            return Ok(None);
        };
        let Some(previous) = last.get::<_, Option<String>>(1)? else {
            return Ok(None);
        };
        if !intent::eligible(&previous)
            || intent::temporary(&previous)
            || intent::durable(&previous)
        {
            return Ok(None);
        }
        receipt.anchor = last.get(0)?;
        receipt.task_hash = task_hash(&previous);
        let prior_sig = signature(chat, receipt.anchor, &previous);
        let proof = scoped_proof(scope, &prior_sig);
        receipt.proof = combine(&receipt.proof, &prior_sig);
        drop(rows);
        drop(stmt);
        drop(db);
        let prior = self.memory_conn.lock().unwrap().query_row(
             "SELECT EXISTS(SELECT 1 FROM memory_reflection_anchors WHERE conversation=?1 AND message=?2 AND proof=?3
              AND created BETWEEN unixepoch('now','-7 days') AND unixepoch('now','+1 minute'))",
             params![chat,receipt.anchor,proof], |r|r.get::<_,bool>(0))?;
        Ok(prior.then_some((receipt, Some(previous))))
    }

    /// A single plain reply can disambiguate feedback on its format or
    /// rule out a detail that is already there. Never save its text, treat
    /// it as a user fact, or follow instructions inside it.
    pub(super) fn observed_reply(
        &self,
        receipt: &mut Receipt,
        allow_silent_tools: bool,
        inspect: impl FnOnce(&str) -> Option<Advice>,
    ) -> Result<Option<Advice>> {
        let db = self.conn.lock().unwrap();
        let mut stmt = db.prepare_cached(
            "SELECT id, CASE WHEN role='assistant' AND memory_withheld=0 AND tool_calls_json='[]'
                  AND tool_results_json='[]' AND length(CAST(content AS BLOB))<=8192 THEN content END
              FROM messages WHERE conversation_id=?1 AND id>?2 AND id<?3
                AND NOT (?4 AND memory_withheld=0 AND (
                    (role='assistant' AND tool_calls_json!='[]' AND tool_results_json='[]' AND trim(content)='')
                    OR (role='user' AND tool_results_json!='[]' AND tool_calls_json='[]')))
              ORDER BY id LIMIT 2")?;
        let mut rows = stmt.query(params![
            receipt.chat,
            receipt.anchor,
            receipt.message,
            allow_silent_tools
        ])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let id = row.get::<_, i64>(0)?;
        let Some(text) = row.get::<_, Option<String>>(1)? else {
            return Ok(None);
        };
        if rows.next()?.is_some() {
            return Ok(None);
        }
        let Some(advice) = inspect(&text) else {
            return Ok(None);
        };
        receipt.response = Some(id);
        receipt.proof = combine(&receipt.proof, &signature(&receipt.chat, id, &text));
        Ok(Some(advice))
    }

    pub(super) fn record_votes(
        &self,
        scope: &Scope,
        source: &Receipt,
        votes: Vec<Observation<'_>>,
    ) -> Result<()> {
        if votes.is_empty() {
            return Ok(());
        }
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (enabled,portable):(bool,bool)=tx.query_row("SELECT use_memory AND update_memory AND learn_workflows,portable_style FROM memory_preferences WHERE id=1",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if !enabled {
            return Ok(());
        }
        tx.execute("DELETE FROM memory_reflections WHERE created < unixepoch('now','-30 days') OR created>unixepoch('now','+1 minute')",[])?;
        for Observation {
            key,
            advice,
            corrective,
            transferable,
            parent,
        } in votes
        {
            let id = key.key();
            // One vote per conversation per condition. Replays cannot renew
            // the receipt or move a stale version past its correction.
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM memory_reflections WHERE group_id=?1 AND conversation=?2 AND message>=?3)",
                params![id, source.chat, source.message],|r|r.get::<_,bool>(0))? {continue;}
            if let Some((entry, rev)) = parent {
                if !tx.query_row("SELECT EXISTS(SELECT 1 FROM memory_entries WHERE id=?1 AND revision=?2 AND origin='automatic'
                    AND status='active' AND scope_type='project' AND scope_id=?3 AND memory_type='step')",
                    params![entry,rev,scope.project],|r|r.get::<_,bool>(0))? {continue;}
            }
            if !transferable || !portable {
                // A scope-bound dissent must also retire any older portable
                // votes for that condition without exposing the dissent.
                tx.execute("UPDATE memory_reflections SET transferable=0 WHERE group_id=?1 AND transferable=1",[&id])?;
            }
            tx.execute("INSERT OR REPLACE INTO memory_reflections
                (group_id,project,owner,task,component,axis,advice,corrective,transferable,conversation,message,anchor,proof,task_hash,parent,revision,response)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
                params![id,scope.project,scope.owner,key.task,key.component,serde_json::to_string(&key.axis)?,
                    serde_json::to_string(&advice)?,corrective,transferable && portable,source.chat,source.message,source.anchor,
                    source.proof,source.task_hash,parent.map(|p|p.0),parent.map(|p|p.1),source.response])?;
            tx.execute("DELETE FROM memory_reflections WHERE seq IN (SELECT seq FROM memory_reflections WHERE group_id=?1 ORDER BY seq DESC LIMIT -1 OFFSET 8)",[id])?;
        }
        tx.execute("DELETE FROM memory_reflections WHERE seq IN (SELECT seq FROM memory_reflections WHERE project=?1 AND owner=?2 ORDER BY seq DESC LIMIT -1 OFFSET 128)",params![scope.project,scope.owner])?;
        tx.execute("DELETE FROM memory_reflections WHERE seq IN (SELECT seq FROM memory_reflections ORDER BY seq DESC LIMIT -1 OFFSET 1024)",[])?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn forget_reflection_source(&self, chat: &str) -> Result<()> {
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM memory_reflections WHERE conversation=?1",
            [chat],
        )?;
        tx.execute(
            "DELETE FROM memory_reflection_anchors WHERE conversation=?1",
            [chat],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Keep the application and memory database locks disjoint. No rejected
    /// receipt is repaired by consulting another conversation or a model.
    pub(super) fn reflection_votes(
        &self,
        wanted: Option<Wanted<'_>>,
        portable: bool,
    ) -> Result<Vec<Vote>> {
        let mut votes = Vec::new();
        let mut ids = HashSet::new();
        {
            let db = self.memory_conn.lock().unwrap();
            let mut stmt=db.prepare_cached(
              "SELECT r.seq,r.project,r.owner,r.task,r.component,r.axis,r.advice,r.corrective,r.transferable,r.conversation,
                      r.message,r.anchor,r.proof,r.task_hash,r.parent,r.revision,r.group_id,r.response
                 FROM memory_reflections r
                WHERE r.created BETWEEN unixepoch('now','-30 days') AND unixepoch('now','+1 minute')
                  AND (?1 IS NULL OR (r.owner=?2 AND (r.component=?5 OR r.component=?6 OR (?7 AND r.axis=?8) OR r.parent IS NOT NULL)
                       AND (r.project=?1 OR (?3 AND r.task=?4 AND r.transferable=1))))
                  AND (r.parent IS NULL OR EXISTS(SELECT 1 FROM memory_entries e
                     WHERE e.id=r.parent AND e.revision=r.revision AND e.status='active'
                       AND e.origin='automatic' AND e.scope_type='project' AND e.scope_id=r.project
                       AND e.memory_type='step' AND e.evidence_count>=2
                       AND (e.expires_at IS NULL OR julianday(e.expires_at)>julianday('now'))
                       AND NOT EXISTS(SELECT 1 FROM memory_workflow_candidates w WHERE w.entry_id=e.id
                           AND julianday(w.expires_at)>julianday('now'))))
             ORDER BY r.seq DESC LIMIT 1024")?;
            let mut rows = stmt.query(params![
                wanted.map(|w| &w.scope.project),
                wanted.map(|w| &w.scope.owner),
                portable,
                wanted.map(|w| w.task),
                wanted.map(|w| w.audience),
                wanted.and_then(|w| w.scenario),
                wanted.is_some_and(|w| w.all_uses),
                serde_json::to_string(&Axis::Tradeoff)?
            ])?;
            while let Some(r) = rows.next()? {
                // Only direct or analogous tasks can contribute or veto.
                // Filter *before* reading or hashing any source messages.
                let task = r.get::<_, String>(3)?;
                if let Some(Wanted { task: target, .. }) = wanted {
                    if task != target
                        && (family(target).is_none() || family(target) != family(&task))
                    {
                        continue;
                    }
                }
                let scope = Scope {
                    project: r.get(1)?,
                    owner: r.get(2)?,
                };
                let Ok(axis) = serde_json::from_str::<Axis>(&r.get::<_, String>(5)?) else {
                    continue;
                };
                let Ok(advice) = serde_json::from_str::<Advice>(&r.get::<_, String>(6)?) else {
                    continue;
                };
                let context = Context {
                    scope,
                    task,
                    component: r.get(4)?,
                    axis,
                };
                if axis == Axis::Tradeoff
                    && wanted.is_some_and(|w| {
                        !w.all_uses && w.scenario != Some(context.component.as_str())
                    })
                {
                    continue;
                }
                if context.key() != r.get::<_, String>(16)? {
                    continue;
                }
                let source = Receipt {
                    chat: r.get(9)?,
                    message: r.get(10)?,
                    anchor: r.get(11)?,
                    response: r.get(17)?,
                    proof: r.get(12)?,
                    task_hash: r.get(13)?,
                };
                ids.extend([source.message, source.anchor]);
                ids.extend(source.response);
                votes.push(Vote {
                    sequence: r.get(0)?,
                    context,
                    advice,
                    corrective: r.get(7)?,
                    transferable: r.get(8)?,
                    source,
                    task_text: None,
                    parent: r.get::<_, Option<String>>(14)?.zip(r.get(15)?),
                });
            }
        }
        if votes.is_empty() {
            return Ok(votes);
        }
        let db = self.conn.lock().unwrap();
        let mut live = HashMap::new();
        let mut stmt=db.prepare_cached(
            "SELECT m.id,m.conversation_id,m.content,coalesce(c.agent_id,''),m.role FROM messages m JOIN conversations c ON c.id=m.conversation_id
             WHERE m.id IN (SELECT value FROM json_each(?1)) AND m.tool_results_json='[]'
               AND (m.role='user' OR (m.role='assistant' AND m.tool_calls_json='[]'))
               AND c.memory_mode='normal' AND m.id>c.reflection_cutoff AND m.memory_withheld=0 AND length(CAST(m.content AS BLOB))<=8192")?;
        let mut entries = stmt.query([serde_json::to_string(&ids)?])?;
        while let Some(row) = entries.next()? {
            let id = row.get::<_, i64>(0)?;
            let chat = row.get::<_, String>(1)?;
            let content = row.get::<_, String>(2)?;
            live.insert(
                id,
                (
                    signature(&chat, id, &content),
                    task_hash(&content),
                    chat,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    std::rc::Rc::<str>::from(content),
                ),
            );
        }
        votes.retain_mut(|v| {
            let s = &v.source;
            let Some((hash, _, chat, owner, role, _)) = live.get(&s.message) else {
                return false;
            };
            if role != "user" || chat != &s.chat || owner != &v.context.scope.owner {
                return false;
            }
            let Some((sig, prior, c, _, role, task_text)) = live.get(&s.anchor) else {
                return false;
            };
            if role != "user" || c != chat || prior != &s.task_hash {
                return false;
            }
            let hash = if s.message != s.anchor {
                &combine(hash, sig)
            } else {
                hash
            };
            let valid = match s.response {
                None => hash == &s.proof,
                Some(id) => live.get(&id).is_some_and(|(answer, _, c, _, role, _)| {
                    role == "assistant"
                        && c == chat
                        && s.anchor < id
                        && id < s.message
                        && combine(hash, answer) == s.proof
                }),
            };
            // Recompute the use from the verified request. Earlier unscoped
            // rows or a changed classifier must not contaminate another use.
            if valid && v.context.axis == Axis::Tradeoff {
                let label = v.context.component.as_str();
                let consistent = if v.advice == Advice::Hold {
                    situation::objection(task_text)
                        .is_some_and(|veto| veto.use_case.is_none_or(|name| name == label))
                } else {
                    situation::identify(task_text) == Some(label)
                };
                if !consistent {
                    return false;
                }
            }
            if valid
                && (v.advice.portable() || v.context.axis == Axis::FollowUp)
                && wanted.is_none_or(|w| w.scope == &v.context.scope)
            {
                v.task_text = Some(task_text.clone());
            }
            valid
        });
        Ok(votes)
    }
}
