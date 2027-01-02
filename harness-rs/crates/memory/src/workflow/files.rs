//! At listing time, suggest where to start *within that listing*. There is
//! no path discovery or extra filesystem access here. A receipt holds only
//! comparison digests, never a second copy of a path or a request.
use super::{
    ChatRunContext, Digest, Entry, LazyLock, OptionalExtension, Regex, Result, Sha256, Store,
};
use rusqlite::params;
use std::collections::{BTreeSet, HashMap, HashSet};

const MAX_FILES: usize = 20;
const HISTORY: usize = 48;
const CANDIDATES: usize = 5000;
const SUPPORT: usize = 8;

/// Accept only the canonical workspace identity already validated by
/// the host. This key grants no filesystem or managed-project permissions.
pub fn folder_scope_id(root: &str) -> String {
    let digest = Sha256::digest(root.as_bytes());
    // An alphabetic encoding cannot be mistaken for a phone or an account.
    let suffix: String = digest[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|v| char::from(b'a' + v))
        .collect();
    format!("folder-{suffix}")
}

fn clean(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 200
        && path
            .chars()
            .all(|c| c.is_alphanumeric() || "/+-_.".contains(c))
        && path
            .split('/')
            .all(|p| !p.is_empty() && !p.starts_with('.'))
        && path.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext,
                "rs" | "ts"
                    | "tsx"
                    | "js"
                    | "jsx"
                    | "mjs"
                    | "cjs"
                    | "vue"
                    | "svelte"
                    | "css"
                    | "scss"
                    | "html"
                    | "dart"
                    | "java"
                    | "kt"
                    | "swift"
                    | "m"
                    | "mm"
                    | "c"
                    | "cc"
                    | "cpp"
                    | "h"
                    | "go"
                    | "py"
                    | "sh"
                    | "ps1"
                    | "sql"
            )
        })
}

fn terms(s: &str) -> BTreeSet<String> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[A-Z]?[a-z0-9]+|[A-Z]+|\p{Han}+").unwrap());
    let mut out = BTreeSet::new();
    for m in WORD.find_iter(s) {
        let word = m.as_str();
        if !word.is_ascii() {
            for pair in word.chars().collect::<Vec<_>>().windows(2) {
                let term = pair.iter().collect::<String>();
                if !matches!(
                    term.as_str(),
                    "帮我" | "修复" | "优化" | "实现" | "现在" | "需要" | "一下" | "支持"
                ) {
                    out.insert(term);
                }
            }
        } else if word.len() > 1 {
            let term = word.to_ascii_lowercase();
            if matches!(
                term.as_str(),
                "and"
                    | "the"
                    | "for"
                    | "with"
                    | "add"
                    | "from"
                    | "in"
                    | "to"
                    | "of"
                    | "fix"
                    | "on"
                    | "an"
            ) {
                continue;
            }
            if term.len() > 4 && term.ends_with('s') {
                out.insert(term[..term.len() - 1].to_owned());
            }
            out.insert(term);
        }
    }
    out
}

fn order(scores: &[f32]) -> Vec<usize> {
    let mut ids: Vec<_> = (0..scores.len()).filter(|&i| scores[i] > 0.).collect();
    ids.sort_by(|&a, &b| scores[b].total_cmp(&scores[a]));
    ids
}

fn matches(q: &BTreeSet<String>, docs: impl Iterator<Item = impl AsRef<str>>) -> Vec<usize> {
    let mut counts = HashMap::new();
    let docs: Vec<_> = docs
        .map(|s| {
            let words = terms(s.as_ref());
            let common: Vec<_> = words.intersection(q).cloned().collect();
            for word in &common {
                *counts.entry(word.clone()).or_insert(0usize) += 1;
            }
            (common, words.len())
        })
        .collect();
    let n = (docs.len() + 1) as f32;
    let scores: Vec<_> = docs
        .iter()
        .map(|(common, k)| {
            common
                .iter()
                .map(|w| (n / counts[w] as f32).ln())
                .sum::<f32>()
                / ((*k + 3) as f32).sqrt()
        })
        .collect();
    order(&scores)
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileHint {
    pub path: String,
    pub name_match: bool,
    pub recent_edits: usize,
    pub related_tasks: usize,
}

/// The latest *eligible* runs first. Repeated edits in one run vote once.
/// Name overlap and current activity both matter. An older task can
/// corroborate a match but cannot displace a strong name match by itself.
pub fn rank_project_files(
    query: &str,
    visible: &[String],
    runs: &[(String, Vec<String>)],
) -> Vec<FileHint> {
    let mut files: Vec<_> = visible
        .iter()
        .take(CANDIDATES)
        .filter(|p| clean(p))
        .collect();
    files.sort_unstable();
    files.dedup();
    let lookup: HashMap<_, _> = files
        .iter()
        .enumerate()
        .map(|(i, p)| (p.as_str(), i))
        .collect();
    let q = terms(query);
    let names = matches(&q, files.iter().map(|p| p.rsplit_once('.').unwrap().0));
    let mut score = vec![0f32; files.len()];
    let mut hints: Vec<_> = files
        .iter()
        .map(|p| FileHint {
            path: p.to_string(),
            name_match: false,
            recent_edits: 0,
            related_tasks: 0,
        })
        .collect();
    for (i, idx) in names.into_iter().enumerate() {
        score[idx] += 1. / (i + 4) as f32;
        hints[idx].name_match = true;
    }
    let runs = &runs[..runs.len().min(HISTORY)];
    let tasks = matches(&q, runs.iter().map(|(task, _)| task));
    for (topical, indices) in [(false, (0..runs.len()).collect::<Vec<_>>()), (true, tasks)] {
        let mut votes = vec![0f32; files.len()];
        for (i, idx) in indices.into_iter().take(SUPPORT).enumerate() {
            let paths: HashSet<_> = runs[idx]
                .1
                .iter()
                .take(MAX_FILES)
                .filter_map(|p| lookup.get(p.as_str()).copied())
                .collect();
            let weight = 1. / ((i + 1) as f32).powf(0.65) / ((paths.len() + 1) as f32).sqrt();
            for f in paths {
                votes[f] += weight;
                if topical {
                    hints[f].related_tasks += 1;
                } else {
                    hints[f].recent_edits += 1;
                }
            }
        }
        for (i, idx) in order(&votes).into_iter().enumerate() {
            score[idx] += (if topical { 0.35 } else { 1. }) / (i + 4) as f32;
        }
    }
    let mut selected = order(&score);
    selected.truncate(MAX_FILES);
    selected.into_iter().map(|idx| hints[idx].clone()).collect()
}

// Digests support equality checks against a current, authorized source.
// They are not encryption and are never supplied to a model.
fn digest(fields: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for field in fields {
        h.update((field.len() as u64).to_be_bytes());
        h.update(field);
    }
    h.finalize().into()
}

fn proof(
    project: &str,
    role: &str,
    conversation: &str,
    id: i64,
    task: &str,
    run: &[u8],
) -> [u8; 32] {
    digest(&[
        project.as_bytes(),
        role.as_bytes(),
        conversation.as_bytes(),
        &id.to_be_bytes(),
        task.as_bytes(),
        run,
    ])
}

fn path_key(project: &str, role: &str, path: &str) -> [u8; 32] {
    digest(&[
        b"edited-file",
        project.as_bytes(),
        role.as_bytes(),
        path.as_bytes(),
    ])
}

impl Store {
    /// Internal post-verification hook. The receipt must still belong to
    /// this exact run and this revision. A different procedure awaiting
    /// corroboration cannot supply evidence for the previous procedure.
    pub fn remember_checked_files(
        &self,
        context: &ChatRunContext,
        entry: &Entry,
        run: &str,
        draft: &str,
        files: &[String],
    ) -> Result<()> {
        let (Some(project), Some(conversation), [reference]) = (
            context.memory_project(),
            entry.source_conversation_id.as_deref(),
            entry.source_message_ids.as_slice(),
        ) else {
            return Ok(());
        };
        if files.is_empty()
            || !super::observed(entry)
            || entry.scope_id != project
            || entry.source_session_id.as_deref() != Some(run)
            || !self.allows_history(context)
            || !context.memory_mode.can_update()
            || !context.memory_mode.can_read()
            || !context
                .memory_scopes
                .iter()
                .any(|s| s.scope_type == "project" && s.scope_id == project)
            || !super::safe_request(draft)
        {
            return Ok(());
        }
        let Some(id) = reference
            .strip_prefix("task:")
            .and_then(|s| s.split_once(':'))
            .and_then(|(id, _)| id.parse::<i64>().ok())
        else {
            return Ok(());
        };
        if super::task_reference(run, id, draft) != *reference {
            return Ok(());
        }
        let prefs = self.memory_preferences()?;
        if !prefs.use_memory
            || !prefs.update_memory
            || !prefs.learn_workflows
            || !self.live_memory_mode(Some(conversation)).can_update()
        {
            return Ok(());
        }
        let role = context
            .memory_scopes
            .iter()
            .find(|s| s.scope_type == "agent")
            .map_or("", |s| s.scope_id.as_str());
        let mut keys = BTreeSet::new();
        for path in files.iter().take(MAX_FILES) {
            let file = std::path::Path::new(path);
            let rel = if file.is_absolute() {
                let Some(path) = context
                    .workspace_root
                    .as_deref()
                    .and_then(|root| file.strip_prefix(root).ok())
                else {
                    continue;
                };
                path
            } else {
                file
            };
            let normalized = rel.to_string_lossy().replace('\\', "/");
            let relative = normalized.trim_start_matches("./");
            if clean(relative) {
                keys.insert(path_key(project, role, relative));
            }
        }
        if keys.is_empty() {
            return Ok(());
        }
        let paths: Vec<_> = keys.into_iter().flatten().collect();
        let run_hash = Sha256::digest(run.trim().as_bytes()).to_vec();
        let authorization = proof(project, role, conversation, id, draft, &run_hash);
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute("INSERT OR IGNORE INTO memory_file_evidence(entry_id,run_hash,revision,message_id,proof,paths,created_at)
            SELECT e.id,r.run_hash,e.revision,?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now')
            FROM memory_entries e JOIN memory_receipts r ON r.entry_id=e.id
            WHERE e.id=?4 AND e.revision=?5 AND r.run_hash=?6 AND e.origin='automatic'
              AND e.scope_type='project' AND e.scope_id=?7 AND e.status='active'
              AND e.sensitivity='normal' AND e.source_session_id=?8",
              params![id,&authorization[..],paths,entry.id,entry.lifecycle.revision,run_hash,project,run])?;
        tx.execute("DELETE FROM memory_file_evidence WHERE julianday(created_at)<julianday('now','-14 days')
            OR rowid<=(SELECT rowid FROM memory_file_evidence ORDER BY rowid DESC LIMIT 1 OFFSET 512)",[])?;
        tx.commit()?;
        Ok(())
    }

    /// Called by project/folder listing tools after they have independently
    /// resolved and authorized the requested directory. Never widen its scope.
    pub fn project_file_hints(
        &self,
        project: &str,
        role: Option<&str>,
        reader: &str,
        visible: &[String],
    ) -> Result<Vec<FileHint>> {
        let role = role.unwrap_or("");
        if visible.is_empty()
            || project.is_empty()
            || reader.is_empty()
            || crate::is_companion_conversation(reader)
            || reader.starts_with("group-")
            || !self
                .memory_preferences()
                .is_ok_and(|p| p.use_memory && p.learn_workflows)
        {
            return Ok(vec![]);
        }
        struct Evidence {
            hash: Vec<u8>,
            id: i64,
            proof: Vec<u8>,
            paths: Vec<u8>,
        }
        let evidence = {
            let db = self.memory_conn.lock().unwrap();
            let mut stmt=db.prepare("SELECT f.run_hash,f.message_id,f.proof,f.paths
                FROM memory_file_evidence f JOIN memory_entries e ON e.id=f.entry_id AND e.revision=f.revision
                WHERE e.scope_type='project' AND e.scope_id=?1 AND e.status='active'
                  AND e.origin='automatic' AND e.sensitivity='normal' AND e.memory_type='step'
                  AND (e.expires_at IS NULL OR julianday(e.expires_at)>julianday('now'))
                  AND julianday(f.created_at) BETWEEN julianday('now','-14 days') AND julianday('now','+1 minute')
                ORDER BY f.rowid DESC LIMIT ?2")?;
            let rows = stmt.query_map(params![project, HISTORY], |r| {
                Ok(Evidence {
                    hash: r.get(0)?,
                    id: r.get(1)?,
                    proof: r.get(2)?,
                    paths: r.get(3)?,
                })
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if evidence.is_empty() {
            return Ok(vec![]);
        }
        let (query, history) = {
            let conn = self.conn.lock().unwrap();
            let tx = conn.unchecked_transaction()?;
            // Check the latest request as a whole. Never fall back to a
            // previous query if the current one is long, missing or opted out.
            let query=tx.query_row("SELECT CASE WHEN m.memory_withheld=0 AND length(CAST(m.content AS BLOB))<=720 THEN m.content END
                FROM conversations c JOIN messages m ON c.id=m.conversation_id
                WHERE c.id=?1 AND (c.catalog_listed=1 OR ?3) AND c.memory_mode IN ('normal','readOnly')
                  AND COALESCE(c.agent_id,'')=?2 AND m.role='user' AND m.tool_results_json='[]'
                ORDER BY m.id DESC LIMIT 1",params![reader,role,crate::cli_memory::is_terminal(&tx,reader)?],|r|r.get::<_,Option<String>>(0)).optional()?.flatten();
            let Some(query) = query.filter(|q| {
                super::safe_request(q)
                    || (super::continuation(q)
                        && !crate::memory_write_opt_out(q)
                        && !crate::IdentityQuery::new(q).local_only())
            }) else {
                return Ok(vec![]);
            };
            let mut stmt=tx.prepare("SELECT m.content,m.conversation_id,c.catalog_listed FROM messages m JOIN conversations c
                ON c.id=m.conversation_id WHERE m.id=?1 AND m.memory_withheld=0 AND c.memory_mode='normal'
                  AND m.role='user' AND m.tool_results_json='[]' AND length(CAST(m.content AS BLOB)) BETWEEN 1 AND 720
                  AND COALESCE(c.agent_id,'')=?2 AND m.conversation_id<>?3")?;
            let mut history = Vec::new();
            for e in evidence {
                let Some((task, conversation, listed)) = stmt
                    .query_row(params![e.id, role, reader], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, bool>(2)?,
                        ))
                    })
                    .optional()?
                else {
                    continue;
                };
                if !crate::is_companion_conversation(&conversation)
                    && !conversation.starts_with("group-")
                    && e.proof == proof(project, role, &conversation, e.id, &task, &e.hash)
                    && (listed || crate::cli_memory::visible_task(&tx, &conversation, &task)?)
                    && !crate::history_consent::withdrawn_after(&tx, &conversation, e.id, &task)?
                {
                    history.push((task, e.paths));
                }
            }
            (query, history)
        };
        if history.is_empty() {
            return Ok(vec![]);
        }
        let available: HashMap<_, _> = visible
            .iter()
            .take(CANDIDATES)
            .filter(|p| clean(p))
            .map(|p| (path_key(project, role, p), p))
            .collect();
        let mut runs = Vec::new();
        for (task, keys) in history {
            let paths: Vec<_> = keys
                .chunks_exact(32)
                .filter_map(|key| available.get(key).map(|s| s.to_string()))
                .collect();
            if !paths.is_empty() {
                runs.push((task, paths))
            }
        }
        if runs.is_empty() {
            return Ok(vec![]);
        }
        let mut result = rank_project_files(&query, visible, &runs);
        result.truncate(5);
        if !self
            .memory_preferences()
            .is_ok_and(|p| p.use_memory && p.learn_workflows)
            || !self.live_memory_mode(Some(reader)).can_read()
        {
            return Ok(vec![]);
        }
        Ok(result)
    }
}
