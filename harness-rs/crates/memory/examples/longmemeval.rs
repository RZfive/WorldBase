//! Offline retrieval probe. Both versions receive identical chronological
//! chunks. Never pass labels, benchmark IDs or expected answers to the store.
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashSet, fs::File, path::Path};
use worldbase_memory::Store;
use worldbase_protocol::types::{MemorySearchScopeEntry, WorkspaceMemorySearchOptions};

#[derive(Deserialize)]
struct Question {
    question_id: String,
    question_type: String,
    question: String,
    haystack_sessions: Vec<Vec<Turn>>,
    haystack_session_ids: Vec<String>,
    answer_session_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Turn {
    content: String,
}

fn main() -> Result<()> {
    let path = std::env::args_os()
        .nth(1)
        .context("expected LongMemEval JSON path")?;
    let file = File::open(path)?;
    let questions: Vec<Question> = serde_json::from_reader(std::io::BufReader::new(file))?;
    for q in questions {
        ensure!(q.haystack_sessions.len() == q.haystack_session_ids.len());
        let store = Store::open(Path::new(":memory:"))?;
        let mut chunks = 0;
        for (session, turns) in q.haystack_sessions.iter().enumerate() {
            let body = turns
                .iter()
                .map(|t| t.content.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            let mut rest = body.as_str();
            while !rest.is_empty() {
                let mut length = rest.len().min(8192);
                while !rest.is_char_boundary(length) {
                    length -= 1;
                }
                let (chunk, remaining) = rest.split_at(length);
                rest = remaining;
                chunks += 1;
                // A fixed timestamp and sequential ID give stable tie-breaking.
                store.save_workspace_memory(&serde_json::from_value(json!({
                    "id": format!("chunk-{chunks:05}"), "scopeType":"user", "scopeId":"fixture",
                    "memoryType":"knowledge", "title":"", "summary":chunk,
                    "sourceConversationId":session.to_string(), "lastUsedAt":"2025-01-01T00:00:00Z"
                }))?)?;
            }
        }
        let hits = store.recall_workspace_memories(&WorkspaceMemorySearchOptions {
            query: Some(q.question),
            scopes: vec![MemorySearchScopeEntry {
                scope_type: "user".into(),
                scope_id: "fixture".into(),
            }],
            memory_types: vec![],
            limit: Some(100),
        })?;
        let mut seen = HashSet::new();
        let ranked = hits
            .iter()
            .filter_map(|h| h.source_conversation_id.as_deref()?.parse::<usize>().ok())
            .filter(|session| seen.insert(&q.haystack_session_ids[*session]))
            .take(10)
            .collect::<Vec<_>>();
        let gold = q.answer_session_ids.iter().collect::<HashSet<_>>();
        let ranks = ranked
            .iter()
            .enumerate()
            .filter(|(_, &session)| gold.contains(&q.haystack_session_ids[session]))
            .map(|(i, _)| i + 1)
            .collect::<Vec<_>>();
        println!(
            "{}",
            json!({
                "id":q.question_id, "type":q.question_type, "gold":gold.len(),
                "ranks":ranks, "returned":ranked.len(), "chunks":chunks,
            })
        );
    }
    Ok(())
}
