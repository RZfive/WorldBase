//! Replay visible public user messages in source order. Each invocation
//! starts a new SQLite store. Never open a desktop profile or run a tool.
//! The caller supplies an explicit scope. A question observes prior events
//! only and is never appended, including when two events share a date.
use anyhow::{ensure, Result};
use chrono::NaiveDate;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead},
    path::Path,
};
use worldbase_memory::{EpisodePage, RecallView, Store};
use worldbase_privacy::Redactor;
use worldbase_protocol::types::{ChatMessage, Role};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    context: String,
    date: NaiveDate,
    session: Option<Vec<String>>,
    query: Option<String>,
    request: Option<String>,
}

fn excerpts(page: EpisodePage, context: &str, when: NaiveDate) -> Result<Vec<Value>> {
    // Equal retrieval count and text budget, anchors only. As in the tool,
    // dates are local calendar dates. A window may represent part of a turn.
    let mut ordered = vec![];
    let mut budget = 8192;
    for hit in page.results {
        ensure!(hit.conversation_id.starts_with(&format!("{context}-")));
        let mut e = hit.anchor;
        ensure!(
            e.role == "user"
                && e.message_date
                    .as_ref()
                    .is_some_and(|d| d <= &when.to_string())
        );
        Redactor::default().mask(&mut e.snippet);
        if e.snippet.len() > budget {
            continue;
        }
        budget -= e.snippet.len();
        ordered.push((
            e.message_id,
            json!({"date":e.message_date,"quote":e.snippet}),
        ));
    }
    ordered.sort_unstable_by_key(|(id, _)| *id);
    Ok(ordered.into_iter().map(|(_, item)| item).collect())
}

fn main() -> Result<()> {
    let db = Store::open(Path::new(":memory:"))?;
    let mut previous = NaiveDate::MIN;
    for (i, line) in io::stdin().lock().lines().enumerate() {
        let line = line?;
        ensure!(i < 512 && line.len() <= 2_000_000);
        let Event {
            context,
            date,
            session,
            query,
            request,
        } = serde_json::from_str(&line)?;
        ensure!(matches!(context.as_str(), "work" | "personal") && date >= previous);
        previous = date;
        if let Some(messages) = session {
            ensure!(
                query.is_none()
                    && request.is_none()
                    && !messages.is_empty()
                    && messages.len() <= 128
            );
            let id = format!("{context}-{i}");
            db.ensure_conversation(&id, "Replay", Some(&context))?;
            db.update_conversation_metadata(&id, None, Some(true), None)?;
            for content in messages {
                db.append_message(
                    &id,
                    &ChatMessage {
                        role: Role::User,
                        content,
                        created_at: Some(date.to_string()),
                        id: 0,
                        parts: vec![],
                        tool_calls: vec![],
                        tool_results: vec![],
                    },
                )?;
            }
        } else {
            let (Some(q), Some(mut request)) = (query, request) else {
                anyhow::bail!("Missing question")
            };
            ensure!(!q.is_empty() && q.len() <= 1024 && !request.is_empty());
            db.ensure_conversation(&context, "Probe", Some(&context))?;
            Redactor::default().mask(&mut request);
            let read = |view| {
                excerpts(
                    db.recall_history(Some(&context), &q, 8, view, Some(date))?,
                    &context,
                    date,
                )
            };
            println!(
                "{}",
                json!({"request":request, "relevant":read(RecallView::Relevant)?,
                "feedback":read(RecallView::Feedback)?})
            );
        }
    }
    Ok(())
}
