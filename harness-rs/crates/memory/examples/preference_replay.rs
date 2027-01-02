//! Offline replay of explicit statements, without answers or labels.
//! Feed one shuffled profile per line. Questions arrive in an independent
//! permutation. Only this adapter knows the source ordinal of each entry.
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::json;
use std::io::{self, BufRead};
use std::path::Path;
use worldbase_memory::Store;
use worldbase_protocol::types::{MemorySearchScopeEntry, WorkspaceMemorySearchOptions};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    statements: Vec<String>,
    queries: Vec<String>,
}

fn main() -> Result<()> {
    // DEVICE START - omitted when compiled against v2.1.8.
    let model = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR")
        .map(|p| worldbase_memory::LocalModel::load(Path::new(&p)))
        .transpose()?;
    // DEVICE END
    for line in io::stdin().lock().lines() {
        let profile: Profile = serde_json::from_str(&line?)?;
        let db = Store::open(Path::new(":memory:"))?;
        // DEVICE START
        db.attach_local_model(model.clone());
        // DEVICE END
        for (id, statement) in profile.statements.iter().enumerate() {
            db.ingest_workspace_memories(&json!({
                "scopes":[{"scopeType":"user","scopeId":"local-user"}],
                "sourceSessionId":id.to_string(),
                "userMessages":[statement],
                "allowUserTraits":true,
            }))?;
        }
        let mut sources = std::collections::HashMap::new();
        for entry in db.list_workspace_memories(8192)? {
            if let Some(value) = entry.source_session_id.as_deref() {
                let id: usize = value.parse()?;
                ensure!(id < profile.statements.len());
                // Count a source only with real evidence. The statement
                // can contain multiple sentences, each with its own fact.
                if entry.source_text.as_ref().is_some_and(|quote| {
                    !quote.is_empty() && profile.statements[id].contains(quote)
                }) {
                    sources.insert(entry.id, id);
                }
            }
        }
        let mut results = Vec::new();
        let mut summaries = Vec::new();
        for query in profile.queries {
            let entries = db.recall_workspace_memories(&WorkspaceMemorySearchOptions {
                query: Some(query),
                scopes: vec![MemorySearchScopeEntry {
                    scope_type: "user".into(),
                    scope_id: "local-user".into(),
                }],
                memory_types: vec![],
                limit: Some(40),
            })?;
            // The separate choice probe only sees the summaries actually
            // returned, never the source statement or an answer key.
            summaries.push(
                entries
                    .iter()
                    .take(2)
                    .map(|e| e.summary.clone())
                    .collect::<Vec<_>>(),
            );
            // Missing evidence still consumes its slot.
            results.push(
                entries
                    .iter()
                    .take(5)
                    .map(|e| sources.get(&e.id).copied())
                    .collect::<Vec<_>>(),
            );
        }
        let mut captured = sources.into_values().collect::<Vec<_>>();
        captured.sort_unstable();
        captured.dedup();
        println!(
            "{}",
            json!({"captured":captured,"results":results,"summaries":summaries})
        );
    }
    Ok(())
}
