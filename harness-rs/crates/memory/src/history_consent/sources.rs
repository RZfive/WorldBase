//! A quotation can be confirmed by several chats. Retain a small proof
//! per receipt, never another copy of the chat ID or text. Hold only one
//! database lock at a time. Re-check the original before withholding it.
use super::*;
use sha2::{Digest, Sha256};
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

pub(crate) struct Link {
    id: i64,
    proof: Vec<u8>,
    run: Vec<u8>,
    answer: Option<i64>,
}

fn proof(run: &[u8], id: i64, chat: &str, text: &str) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(b"quoted-request-v1");
    hash.update(run);
    hash.update(id.to_be_bytes());
    hash.update((chat.len() as u64).to_be_bytes());
    hash.update(chat.as_bytes());
    hash.update(text.as_bytes());
    hash.finalize().to_vec()
}

impl crate::Store {
    /// Only consider recent human messages at the stated source, never
    /// similar utterances elsewhere. This optional link grants no access.
    pub(crate) fn request_link(&self, e: &Entry) -> Result<Option<Link>> {
        self.lookup_link(e, true)
    }

    fn lookup_link(&self, e: &Entry, learning: bool) -> Result<Option<Link>> {
        let (Some(chat), Some(quote)) = (
            e.source_conversation_id.as_deref(),
            e.source_text.as_deref(),
        ) else {
            return Ok(None);
        };
        if chat.is_empty()
            || quote.trim().is_empty()
            || crate::is_companion_conversation(chat)
            || !e.tags.iter().any(|t| t == "user-stated")
        {
            return Ok(None);
        }
        let predicate = e.lifecycle.source_predicate.as_deref().unwrap_or("");
        let db = self.conn.lock().unwrap();
        let found = db
            .prepare_cached(
                "SELECT id,content,memory_withheld FROM (
            SELECT id,content,memory_withheld FROM messages WHERE conversation_id=?1 AND role='user'
                AND tool_results_json='[]' ORDER BY id DESC LIMIT 64
            ) WHERE length(CAST(content AS BLOB))<=262144 AND instr(content,?2)>0
                AND instr(content,?3)>0 ORDER BY id DESC LIMIT 1",
            )?
            .query_row(params![chat, quote, predicate], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            })
            .optional()?;
        let Some((id, text, withheld)) = found else {
            return Ok(None);
        };
        if learning
            && (withheld || withdrawal(&text).is_some() || withdrawn_after(&db, chat, id, &text)?)
        {
            return Err(crate::consolidation::Retired.into());
        }
        let run = Sha256::digest(
            e.source_session_id
                .as_deref()
                .unwrap_or("")
                .trim()
                .as_bytes(),
        )
        .to_vec();
        Ok(Some(Link {
            id,
            proof: proof(&run, id, chat, &text),
            run,
            answer: None,
        }))
    }

    pub(crate) fn withhold_revoked_sources(&self, removed: &[(Entry, Vec<Link>)]) -> Result<()> {
        if removed.is_empty() {
            return Ok(());
        }
        // Pre-migration records may still have one verifiable quotation.
        let mut fallback = vec![];
        for (entry, links) in removed {
            if !links.iter().any(|link| link.answer.is_none()) {
                if let Some(link) = self.lookup_link(entry, false)? {
                    fallback.push(link)
                }
            }
        }
        let mut db = self.conn.lock().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for link in removed.iter().flat_map(|(_, links)| links).chain(&fallback) {
            let source = tx
                .prepare_cached(
                    "SELECT conversation_id,content FROM messages
                WHERE id=?1 AND role='user' AND tool_results_json='[]' AND memory_withheld=0
                AND length(CAST(content AS BLOB))<=262144",
                )?
                .query_row([link.id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?;
            if let Some((chat, text)) = source {
                let digest = if let Some(answer_id) = link.answer {
                    let Some(reply) = direct_reply(&tx, &chat, link.id)? else {
                        continue;
                    };
                    if reply.0 != answer_id {
                        continue;
                    }
                    reply_proof(link.id, &chat, &text, answer_id, &reply.1)
                } else {
                    proof(&link.run, link.id, &chat, &text)
                };
                if digest == link.proof {
                    tx.execute(
                        "UPDATE messages SET memory_withheld=1 WHERE id=?1",
                        [link.id],
                    )?;
                    crate::cli_memory::carry_withdrawals(&tx, &chat)?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }
}

impl Link {
    pub(crate) fn attach(self, tx: &Connection, id: &str) -> Result<()> {
        tx.execute(
            "INSERT OR IGNORE INTO memory_source_links(entry_id,run_hash,message_id,proof)
            SELECT entry_id,run_hash,?3,?4 FROM memory_receipts WHERE entry_id=?1 AND run_hash=?2",
            params![id, self.run, self.id, self.proof],
        )?;
        Ok(())
    }
}

pub(crate) fn sources(tx: &Connection, id: &str) -> Result<Vec<Link>> {
    let mut stmt =
        tx.prepare("SELECT message_id,proof,run_hash FROM memory_source_links WHERE entry_id=?1")?;
    let rows = stmt.query_map([id], |r| {
        Ok(Link {
            id: r.get(0)?,
            proof: r.get(1)?,
            run: r.get(2)?,
            answer: None,
        })
    })?;
    let mut links = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut echoes =
        tx.prepare("SELECT message_id,proof,answer_id FROM memory_answer_links WHERE entry_id=?1")?;
    let rows = echoes.query_map([id], |r| {
        Ok(Link {
            id: r.get(0)?,
            proof: r.get(1)?,
            run: vec![],
            answer: Some(r.get(2)?),
        })
    })?;
    links.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    Ok(links)
}

impl crate::Store {
    /// A prior turn can have produced several independent declarations.
    /// A calendar timestamp, semantic match, or client-provided ID alone
    /// is never enough to revoke them. Check both messages in the source
    /// and the active version's matching receipt in the memory store.
    pub(crate) fn revoke_previous_message(
        &self,
        chat: &str,
        command: &str,
        authorized: impl Fn(&Entry) -> bool,
    ) -> Result<bool> {
        if crate::is_companion_conversation(chat) || !previous_only(command) {
            return Ok(false);
        }
        let (targets, original) = {
            let db = self.conn.lock().unwrap();
            let mut select=db.prepare_cached(
                "SELECT id,CASE WHEN length(CAST(content AS BLOB))<=262144 AND memory_withheld=0 THEN content END
                 FROM messages WHERE conversation_id=?1 AND role='user' AND tool_results_json='[]'
                 ORDER BY id DESC LIMIT 2"
            )?;
            let mut rows = select.query([chat])?;
            let Some(latest) = rows.next()? else {
                return Ok(false);
            };
            if latest
                .get::<_, Option<String>>(1)?
                .as_deref()
                .map(str::trim)
                != Some(command.trim())
            {
                return Ok(false);
            }
            let Some(prior) = rows.next()? else {
                return Ok(false);
            };
            let Some(text) = prior.get::<_, Option<String>>(1)? else {
                return Ok(false);
            };
            let id = prior.get::<_, i64>(0)?;
            let mut targets = vec![(chat.to_string(), id)];
            targets.extend(crate::cli_memory::matching_user_turn(&db, chat, id)?);
            (targets, text)
        };
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut removed = vec![];
        let mut reflections = vec![];
        for (chat, id) in &targets {
            let entries = {
                let mut select = tx.prepare(
                    "SELECT e.* FROM memory_source_links l JOIN memory_entries e ON e.id=l.entry_id
                 WHERE l.message_id=?1 AND e.source_conversation_id=?2 AND e.status='active'
                   AND e.pinned=0 AND e.origin='automatic'",
                )?;
                let rows = select.query_map(params![id, chat], Self::row_to_workspace_memory)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for entry in entries
                .into_iter()
                .filter(&authorized)
                .filter_map(crate::ingest::validated)
            {
                let Some(run) = entry
                    .source_session_id
                    .as_deref()
                    .filter(|v| !v.trim().is_empty())
                else {
                    continue;
                };
                let hash = Sha256::digest(run.trim().as_bytes());
                let link = sources(&tx, &entry.id)?.into_iter().find(|l| {
                    l.id == *id
                        && l.run[..] == hash[..]
                        && l.proof == proof(&l.run, *id, chat, &original)
                });
                let Some(link) = link else { continue };
                if Self::remove_memory_in_tx(&tx, &entry.id)? {
                    // Only this message was addressed, not other conversations
                    // that might have stated an older version of the same fact.
                    removed.push((entry, vec![link]));
                }
            }
            if tx.execute(
            "DELETE FROM memory_reflections WHERE conversation=?1 AND (message=?2 OR anchor=?2)",
            params![chat, id],
        )? > 0 {
            reflections.push((chat,id));
        }
            tx.execute(
                "DELETE FROM memory_reflection_anchors WHERE conversation=?1 AND message=?2",
                params![chat, id],
            )?;
        }
        tx.commit()?;
        drop(db);
        let changed = !removed.is_empty() || !reflections.is_empty();
        if !reflections.is_empty() {
            let mut db = self.conn.lock().unwrap();
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            for (chat, id) in reflections {
                if tx.execute(
                    "UPDATE messages SET memory_withheld=1 WHERE id=?1 AND conversation_id=?2
                      AND role='user' AND tool_results_json='[]' AND content=?3",
                    params![id, chat, original],
                )? > 0
                {
                    crate::cli_memory::carry_withdrawals(&tx, chat)?;
                }
            }
            tx.commit()?;
        }
        let withheld = self.withhold_revoked_sources(&removed);
        for (e, _) in removed {
            self.record_memory_event("revoke", Some(&e.id), "{}");
            self.delete_document_vectors(&crate::embedding_store::document_id_for(
                crate::embedding_store::EMBEDDING_SOURCE_MEMORY,
                &e.id,
            ));
        }
        withheld.map(|_| changed)
    }
}

fn reply_proof(user: i64, chat: &str, text: &str, answer: i64, reply: &str) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(b"direct-answer-v1");
    hash.update(answer.to_be_bytes());
    hash.update(reply.as_bytes());
    proof(&hash.finalize(), user, chat, text)
}

fn direct_reply(db: &Connection, chat: &str, request: i64) -> Result<Option<(i64, String)>> {
    Ok(db
        .prepare_cached(
            "SELECT id,content FROM messages WHERE conversation_id=?1 AND id>?2
         AND role='assistant' AND memory_withheld=0 AND tool_results_json='[]'
         AND id<COALESCE((SELECT min(id) FROM messages WHERE conversation_id=?1
           AND id>?2 AND role='user' AND tool_results_json='[]'),9223372036854775807)
         AND length(CAST(content AS BLOB)) BETWEEN 1 AND 1024 ORDER BY id DESC LIMIT 1",
        )?
        .query_row(params![chat, request], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?)
}

/// Store a link only for a targeted question and an answer verifiably
/// derived from the supplied version. Two matching words in free prose do
/// not establish that the whole turn was a direct memory lookup.
fn direct_answer(entry: &Entry, question: &str, reply: &str) -> bool {
    use crate::ingest::rules::{amend, supported_rule, Kind};
    let Some(rule) = supported_rule(entry) else {
        return false;
    };
    let q = question.to_lowercase();
    let topic = || crate::workflow::topic_matches(&rule.subject, &q);
    match rule.kind {
        Kind::Default => {
            return reply.eq_ignore_ascii_case(&rule.value)
                && (q.contains(&rule.subject.to_lowercase())
                    || (["default", "preferred", "primary"]
                        .iter()
                        .any(|cue| q.contains(cue))
                        && topic()))
        }
        Kind::Workflow => {
            if !topic()
                || ![
                    "流程",
                    "工作流",
                    "步骤",
                    "顺序",
                    "workflow",
                    "procedure",
                    "process",
                    "steps",
                ]
                .iter()
                .any(|word| q.contains(word))
            {
                return false;
            }
        }
        Kind::Checkpoint if !crate::workflow::asks_for_progress(&q) => return false,
        Kind::Checkpoint => {}
    }
    if reply.eq_ignore_ascii_case(&rule.value) {
        return true;
    }
    let Some(parts) = amend::steps(&rule.value) else {
        return false;
    };
    let labels_only = [
        "代号",
        "名称",
        "名字",
        "标识",
        "labels",
        "codes",
        "names",
        "identifiers",
    ]
    .iter()
    .any(|cue| q.contains(cue));
    let answers =
        amend::steps(reply).or_else(|| labels_only.then(|| reply.split_whitespace().collect()));
    let Some(answers) = answers.filter(|a| a.len() == parts.len()) else {
        return false;
    };
    parts
        .iter()
        .zip(&answers)
        .enumerate()
        .all(|(i, (step, word))| {
            if step.eq_ignore_ascii_case(word) {
                return true;
            }
            // A request for just the names may omit action verbs and units.
            // Require a distinct, complete label at the end of every step.
            labels_only
                && word.chars().count() >= 2
                && word.chars().all(char::is_alphanumeric)
                && !answers[..i]
                    .iter()
                    .any(|prior| prior.eq_ignore_ascii_case(word))
                && [
                    "",
                    "模块",
                    "组件",
                    "阶段",
                    "项目",
                    " module",
                    " component",
                    " stage",
                ]
                .iter()
                .any(|unit| step.strip_suffix(unit).is_some_and(|s| s.ends_with(word)))
        })
}

impl crate::Store {
    /// A direct answer can otherwise revive a withdrawn fact via chat
    /// history. Bind both messages to the supplied entry. The link is
    /// solely a withdrawal guard, never evidence for learning or confidence.
    pub fn link_direct_memory_answer(
        &self,
        chat: &str,
        question: &str,
        ids: &[String],
    ) -> Result<()> {
        if ids.is_empty()
            || question.len() > 1024
            || !question.contains(['?', '？'])
            || self.live_memory_mode(Some(chat)) != worldbase_protocol::types::MemoryMode::Normal
            || crate::memory_write_opt_out(question)
            || withdrawal(question).is_some()
        {
            return Ok(());
        }
        let (user, answer, reply) = {
            let db = self.conn.lock().unwrap();
            let Some(user) = db.query_row(
                "SELECT id FROM messages WHERE conversation_id=?1 AND role='user' AND tool_results_json='[]'
                 ORDER BY id DESC LIMIT 1", [chat],|r|r.get::<_,i64>(0)).optional()? else {return Ok(())};
            if !db.query_row(
                "SELECT memory_withheld=0 AND content=?2 FROM messages WHERE id=?1",
                params![user, question],
                |r| r.get::<_, bool>(0),
            )? {
                return Ok(());
            }
            let Some((answer, reply)) = direct_reply(&db, chat, user)? else {
                return Ok(());
            };
            (user, answer, reply)
        };
        let bare = reply
            .trim()
            .trim_end_matches(['。', '.', '！', '!'])
            .trim_matches(['*', '「', '」', '\x60', '"'])
            .trim();
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction()?;
        for id in ids {
            let Some(entry) = tx
                .query_row(
                    "SELECT * FROM memory_entries
                WHERE id=?1 AND status='active' AND origin='automatic'
                AND source_text IS NOT NULL AND sensitivity='normal'",
                    [id],
                    Self::row_to_workspace_memory,
                )
                .optional()?
            else {
                continue;
            };
            if !direct_answer(&entry, question, bare) {
                continue;
            }
            tx.execute(
                "INSERT OR IGNORE INTO memory_answer_links(entry_id,message_id,answer_id,proof) VALUES(?1,?2,?3,?4)",
                params![id,user,answer,reply_proof(user,chat,question,answer,&reply)])?;
            tx.execute(
                "DELETE FROM memory_answer_links WHERE entry_id=?1 AND rowid IN
                (SELECT rowid FROM memory_answer_links WHERE entry_id=?1 ORDER BY rowid DESC LIMIT -1 OFFSET 16)", [id])?;
        }
        tx.commit()?;
        Ok(())
    }
}
