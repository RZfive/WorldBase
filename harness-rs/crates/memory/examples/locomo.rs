//! Independent LoCoMo text-only retrieval test. One turn per row. No
//! images, generated summaries, evidence identifiers or labels in the index.
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    path::Path,
};
use worldbase_memory::Store;
use worldbase_protocol::types::{MemorySearchScopeEntry, WorkspaceMemorySearchOptions};

#[derive(Deserialize)]
struct Sample {
    sample_id: String,
    conversation: HashMap<String, Value>,
    qa: Vec<Question>,
}

#[derive(Deserialize)]
struct Question {
    question: String,
    evidence: Vec<String>,
    category: u8,
}

fn main() -> Result<()> {
    let path = std::env::args_os()
        .nth(1)
        .context("expected locomo10.json path")?;
    // For cross-system passage coverage return the actual matched summaries,
    // not a successful ID lookup. The caller strips annotations from the input.
    let passages = std::env::args_os()
        .nth(2)
        .is_some_and(|arg| arg == "--five-text");
    let samples: Vec<Sample> = serde_json::from_reader(std::io::BufReader::new(File::open(path)?))?;
    let model = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR")
        .map(|p| worldbase_memory::LocalModel::load(Path::new(&p)))
        .transpose()?;
    for sample in samples {
        let store = Store::open(Path::new(":memory:"))?;
        store.attach_local_model(model.clone());
        let mut sessions = sample
            .conversation
            .iter()
            .filter_map(|(name, data)| {
                Some((
                    name.strip_prefix("session_")?.parse::<usize>().ok()?,
                    data.as_array()?,
                ))
            })
            .collect::<Vec<_>>();
        sessions.sort_by_key(|(index, _)| *index);
        let mut ids = HashMap::new();
        for (conversation, session) in sessions {
            for turn in session {
                let id = format!("turn-{:04}", ids.len());
                let speaker = turn["speaker"].as_str().context("missing speaker")?;
                let text = turn["text"].as_str().context("missing text")?;
                store.save_workspace_memory(&serde_json::from_value(json!({
                    "id": id, "scopeType":"user", "scopeId":"fixture",
                    "sourceConversationId":conversation.to_string(), "memoryType":"knowledge", "title":"","summary":format!("{speaker}: {text}"),
                    "lastUsedAt":"2025-01-01T00:00:00Z"
                }))?)?;
                ids.insert(id, turn["dia_id"].as_str().context("missing turn ID")?);
            }
        }
        ensure!(!ids.is_empty());
        let all: HashSet<_> = ids.values().copied().collect();
        for (i, q) in sample.qa.iter().enumerate() {
            let hits = store.recall_workspace_memories(&WorkspaceMemorySearchOptions {
                query: Some(q.question.clone()),
                scopes: vec![MemorySearchScopeEntry {
                    scope_type: "user".into(),
                    scope_id: "fixture".into(),
                }],
                memory_types: vec![],
                limit: Some(if passages { 5 } else { 10 }),
            })?;
            if passages {
                ensure!(q.evidence.is_empty() && q.category == 0);
                println!(
                    "{}",
                    json!({
                        "id":format!("{}:{i}",sample.sample_id),
                        "texts":hits.iter().map(|hit| hit.summary.as_str()).collect::<Vec<_>>()
                    })
                );
                continue;
            }
            let gold = q
                .evidence
                .iter()
                .map(String::as_str)
                .collect::<HashSet<_>>();
            let ranks = hits
                .iter()
                .enumerate()
                .filter(|(_, h)| gold.contains(ids[&h.id]))
                .map(|(index, _)| index + 1)
                .collect::<Vec<_>>();
            println!(
                "{}",
                json!({
                    "id":format!("{}-{i}",sample.sample_id), "type":q.category.to_string(),
                    "invalid":gold.is_empty() || !gold.is_subset(&all),
                    "gold":gold.len(), "ranks":ranks, "returned":hits.len(), "chunks":ids.len(),
                })
            );
        }
    }
    Ok(())
}
