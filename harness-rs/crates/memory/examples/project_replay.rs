//! Chronological, offline replay for scripts/memory-eval/project.py.
//! A query receives its reply *before* the corresponding history is appended.
//! The separate file stage only sees the already-visible parent tree.
//! No target labels or tree data enter conversation retrieval.
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::json;
use std::{
    io::{self, BufRead, Write},
    path::Path,
};
use worldbase_memory::{LocalModel, Store};
use worldbase_protocol::types::{ChatMessage, Role};

const K: usize = 8;

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Event {
    Ask {
        query: String,
    },
    Done {
        id: String,
        task: String,
        outcome: String,
        at: i64,
    },
    List {
        question: String,
        listing: Vec<String>,
        at: i64,
    },
}

// v2.1.8 (1fa7e205) search_conversations, nonempty query branch. We only
// need the session ids. The underlying FTS+LIKE search_messages is unchanged.
// Keep duplicates: both titles and individual messages consumed result slots.
fn chronological(store: &Store, query: &str) -> Result<Vec<String>> {
    let words = query.to_lowercase();
    let tokens: Vec<_> = words.split_whitespace().take(8).collect();
    let mut result = Vec::new();
    for c in store.list_catalog_conversations(1000)? {
        let title = c.title.to_lowercase();
        if tokens.iter().all(|token| title.contains(token)) {
            result.push(c.id.clone());
        }
        if result.len() >= K {
            break;
        }
        let limit = (K + 1 - result.len()) as u32;
        for _ in store.search_messages(&c.id, query, None, None, limit)? {
            result.push(c.id.clone());
            if result.len() >= K {
                return Ok(result);
            }
        }
    }
    Ok(result)
}

// A separate policy simulation. The repository gives us real tasks, edits
// and timestamps, but it has no host tool receipts. Treat each prior edit
// as having passed one generic project check, *only* in a throwaway DB.
// The other arms and reader never see the results of this simulation.
fn policy_replay(
    prior: &[(i64, String, Vec<String>)],
    as_of: i64,
    query: &str,
    visible: &[String],
) -> Result<Vec<String>> {
    use worldbase_memory::{WorkCheck, WorkStep};
    let store = Store::open(Path::new(":memory:"))?;
    let ctx = serde_json::from_value(json!({
        "memoryScopes":[{"scopeType":"project","scopeId":"probe"}],"targetProjectId":"probe",
        "crossConversationRecall":true
    }))?;
    let enter = |id: &str, text: &str| -> Result<()> {
        store.ensure_conversation(id, "Replay", None)?;
        store.update_conversation_metadata(id, None, Some(true), None)?;
        store.append_message(
            id,
            &ChatMessage {
                role: Role::User,
                content: text.to_owned(),
                id: 0,
                parts: vec![],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
        )?;
        Ok(())
    };
    for (i, (stamp, task, files)) in prior.iter().rev().enumerate() {
        if !(0..=14 * 86400).contains(&as_of.saturating_sub(*stamp)) {
            continue;
        }
        let id = format!("past-{i}");
        let run = format!("run-{i}");
        enter(&id, task)?;
        if let Some(entry) = store.record_verified_workflow(
            &ctx,
            std::slice::from_ref(task),
            &id,
            &run,
            &[WorkStep::Edit, WorkStep::Check(WorkCheck::Project)],
        )? {
            store.remember_checked_files(&ctx, &entry, &run, task, files)?;
        }
    }
    enter("query", query)?;
    Ok(store
        .project_file_hints("probe", None, "query", visible)?
        .into_iter()
        .map(|hit| hit.path)
        .collect())
}

fn main() -> Result<()> {
    let store = Store::open(Path::new(":memory:"))?;
    let model = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR")
        .map(|p| LocalModel::load(Path::new(&p)))
        .transpose()?;
    let mut output = io::BufWriter::new(io::stdout().lock());
    let mut seen = std::collections::HashSet::new();
    let mut prior = Vec::<(i64, String, Vec<String>)>::new();
    for line in io::stdin().lock().lines() {
        match serde_json::from_str::<Event>(&line?)? {
            Event::Done {
                id,
                task,
                outcome,
                at,
            } => {
                ensure!(seen.insert(id.clone()), "duplicate session");
                prior.insert(
                    0,
                    (
                        at,
                        task.clone(),
                        outcome.lines().take(20).map(str::to_owned).collect(),
                    ),
                );
                prior.truncate(48);
                store.ensure_conversation(&id, &task, None)?;
                store.update_conversation_metadata(&id, None, Some(true), None)?;
                for (role, content) in [(Role::User, task), (Role::Assistant, outcome)] {
                    store.append_message(
                        &id,
                        &ChatMessage {
                            role,
                            content,
                            id: 0,
                            parts: vec![],
                            tool_calls: vec![],
                            tool_results: vec![],
                            created_at: None,
                        },
                    )?;
                }
            }
            Event::List {
                question,
                listing,
                at,
            } => {
                // Git proves which files were touched, not whether tests
                // passed. Exercise the production ranking function with
                // those known outcomes, separately from the learning gate.
                let rank = |history: &[(String, Vec<String>)]| {
                    worldbase_memory::rank_project_files(&question, &listing, history)
                        .into_iter()
                        .map(|h| h.path)
                        .collect::<Vec<_>>()
                };
                let existing: std::collections::HashSet<_> = listing.iter().collect();
                let history: Vec<_> = prior
                    .iter()
                    .filter(|(_, _, paths)| paths.iter().any(|p| existing.contains(p)))
                    .map(|(_, s, p)| (s.clone(), p.clone()))
                    .collect();
                let mut recent = history.clone();
                for (subject, _) in &mut recent {
                    subject.clear()
                }
                // Counterfactual. Keep path frequencies, recency, task vocabulary
                // and query constant but break the connection from task to files.
                let mut shifted = history.clone();
                for (i, (subject, _)) in shifted.iter_mut().enumerate() {
                    subject.clone_from(&history[(i + history.len() / 2) % history.len()].0);
                }
                writeln!(
                    output,
                    "{}",
                    json!({"names":rank(&[]),"activity":rank(&recent),
                    "suggested":rank(&history),"shifted":rank(&shifted),
                    "policy":policy_replay(&prior,at,&question,&listing)?})
                )?;
                output.flush()?;
            }
            Event::Ask { query } => {
                ensure!(!query.trim().is_empty() && query.chars().count() <= 1000);
                let search = || -> Result<Vec<_>> {
                    let page = store.recall_episodes(None, &query, K)?;
                    Ok(page
                        .results
                        .into_iter()
                        .map(|hit| hit.conversation_id)
                        .collect())
                };
                let legacy = chronological(&store, &query)?;
                store.attach_local_model(None);
                let lexical = search()?;
                let device = if let Some(m) = &model {
                    store.attach_local_model(Some(m.clone()));
                    Some(search()?)
                } else {
                    None
                };
                writeln!(
                    output,
                    "{}",
                    json!({"v218":legacy,"lexical":lexical,"device":device})
                )?;
                output.flush()?;
            }
        }
    }
    Ok(())
}
