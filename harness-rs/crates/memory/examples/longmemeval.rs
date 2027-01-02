//! Offline retrieval probe. Both versions receive identical chronological
//! chunks. Never pass labels, benchmark IDs or expected answers to the store.
//! --history separately exercises real role-preserving transcript search.
use anyhow::{ensure, Context, Result};
use chrono::NaiveDate;
use serde::{Deserialize, Deserializer};
use serde_json::json;
use std::{collections::HashSet, fs::File, path::Path};
use worldbase_memory::{EpisodeIndex, RecallView, Store};
use worldbase_protocol::types::{MemorySearchScopeEntry, WorkspaceMemorySearchOptions};

#[derive(Deserialize)]
struct Question {
    question_id: String,
    question_type: String,
    question: String,
    #[serde(default)]
    question_date: String,
    #[serde(default)]
    haystack_dates: Vec<String>,
    haystack_sessions: Vec<Vec<Turn>>,
    haystack_session_ids: Vec<String>,
    answer_session_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Turn {
    role: String,
    content: String,
}

fn calendar(stamp: &str) -> Result<NaiveDate> {
    Ok(NaiveDate::parse_from_str(
        stamp.split_whitespace().next().context("missing date")?,
        "%Y/%m/%d",
    )?)
}

// Do not keep ~500 independent histories resident while scoring a single
// query. The same stream also fails on a truncated array or trailing input.
struct Histories<F>(F);
impl<'de, F> serde::de::Visitor<'de> for Histories<F>
where
    F: FnMut(Question) -> Result<()>,
{
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the array of independent LongMemEval histories")
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(mut self, mut items: A) -> Result<(), A::Error> {
        while let Some(q) = items.next_element()? {
            (self.0)(q).map_err(serde::de::Error::custom)?;
        }
        Ok(())
    }
}

fn main() -> Result<()> {
    let path = std::env::args_os()
        .nth(1)
        .context("expected LongMemEval JSON path")?;
    let mut history = false;
    let mut dated = false;
    let mut default_page = false;
    let mut evidence = false;
    let mut sessions = false;
    let mut anchors_only = false;
    let mut centers_only = false;
    for arg in std::env::args().skip(2) {
        match arg.as_str() {
            "--history" => history = true,
            "--dates" => dated = true,
            "--default-page" => default_page = true,
            "--evidence" => evidence = true,
            "--sessions" => sessions = true,
            "--anchors-only" => anchors_only = true,
            "--centers-only" => centers_only = true,
            _ => anyhow::bail!("unexpected switch: {arg}"),
        }
    }
    ensure!(
        !default_page || history,
        "--default-page requires --history"
    );
    ensure!(
        !sessions || history && dated && (!default_page || evidence && !anchors_only),
        "--sessions requires --history --dates, with --default-page only for current evidence"
    );
    ensure!(
        !evidence || (default_page || sessions) && dated,
        "--evidence requires --default-page or --sessions, with --dates"
    );
    ensure!(
        !anchors_only || sessions,
        "--anchors-only requires --sessions"
    );
    ensure!(
        !centers_only || (sessions && !anchors_only),
        "--centers-only needs --sessions and excludes --anchors-only"
    );
    let file = File::open(path)?;
    let mut questions = serde_json::Deserializer::from_reader(std::io::BufReader::new(file));
    let model = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR")
        .map(|p| worldbase_memory::LocalModel::load(Path::new(&p)))
        .transpose()?;
    questions.deserialize_seq(Histories(|q:Question| -> Result<()> {
        ensure!(q.haystack_sessions.len() == q.haystack_session_ids.len());
        let reference = if dated {
            ensure!(q.haystack_dates.len() == q.haystack_sessions.len());
            Some(calendar(&q.question_date)?)
        } else {
            None
        };
        let mut chunks = 0;
        let mut seen = HashSet::new();
        let ranked = if history {
            let mut index = EpisodeIndex::with_model(model.clone());
            let mut ordinal = std::collections::HashMap::new();
            for (session, turns) in q.haystack_sessions.iter().enumerate() {
                let date = if dated {
                    Some(calendar(&q.haystack_dates[session])?)
                } else {
                    None
                };
                // A repeated source has the same opaque key in the app.
                // Never use meaningful session names or answer IDs to score.
                let id = if sessions {
                    (*ordinal.entry(&q.haystack_session_ids[session]).or_insert(session)).to_string()
                } else {
                    session.to_string()
                };
                for turn in turns {
                    chunks += 1;
                    ensure!(
                        index.add_dated(&id, chunks as i64, &turn.role, turn.content.clone(), date),
                        "exceeds history budget"
                    );
                }
            }
            let limit = if default_page { 8 } else { 20 };
            let page = match reference {
                Some(date) if anchors_only => index.search_session_anchors_as_of(&q.question, limit, date),
                Some(date) if centers_only => index.search_session_centers_as_of(&q.question, limit, date),
                Some(date) if sessions => index.search_sessions_as_of(&q.question, limit, date),
                Some(date) => index.search_as_of(&q.question, limit, true, date),
                None => index.search(&q.question, limit, true),
            };
            if evidence {
                // Public fixtures only. Metadata is for local validation.
                // The reader never sees the question ID, type or labels.
                let mut row = json!({
                    "id":q.question_id,"type":q.question_type,"question":q.question,
                    "date":q.question_date,"hits":page.results,
                });
                if sessions && default_page {
                    // When asOf is set, the tool uses this classifier for
                    // an unspecified strategy. Record its choice before QA.
                    row["defaultMode"] = json!(match RecallView::for_question(&q.question) {
                        RecallView::Sessions => "sessions",
                        RecallView::Relevant => "relevant",
                        RecallView::Steps|RecallView::Feedback => anyhow::bail!("unexpected task strategy"),
                    });
                }
                println!("{row}");
                return Ok(());
            }
            page.results
                .iter()
                .filter_map(|hit| hit.conversation_id.parse::<usize>().ok())
                .filter(|session| default_page || seen.insert(&q.haystack_session_ids[*session]))
                .take(10)
                .collect::<Vec<_>>()
        } else {
            let store = Store::open(Path::new(":memory:"))?;
            store.attach_local_model(model.clone());
            for (session, turns) in q.haystack_sessions.iter().enumerate() {
                let created = if dated {
                    calendar(&q.haystack_dates[session])?.to_string()
                } else {
                    String::new()
                };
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
                        "sourceConversationId":session.to_string(), "createdAt":created, "lastUsedAt":"2025-01-01T00:00:00Z"
                    }))?)?;
                }
            }
            let options = WorkspaceMemorySearchOptions {
                query: Some(q.question),
                scopes: vec![MemorySearchScopeEntry {
                    scope_type: "user".into(),
                    scope_id: "fixture".into(),
                }],
                memory_types: vec![],
                limit: Some(100),
            };
            let hits = match reference {
                Some(date) => store.recall_as_of(&options, date)?.entries,
                None => store.recall_workspace_memories(&options)?,
            };
            hits.iter()
                .filter_map(|h| h.source_conversation_id.as_deref()?.parse::<usize>().ok())
                .filter(|session| seen.insert(&q.haystack_session_ids[*session]))
                .take(10)
                .collect::<Vec<_>>()
        };
        let gold = q.answer_session_ids.iter().collect::<HashSet<_>>();
        // With a default page a second exchange from the same session
        // consumes its rank slot, without earning a second gold match.
        let mut matched = HashSet::new();
        let ranks = ranked
            .iter()
            .enumerate()
            .filter(|(_, &session)| {
                gold.contains(&q.haystack_session_ids[session])
                    && matched.insert(&q.haystack_session_ids[session])
            })
            .map(|(i, _)| i + 1)
            .collect::<Vec<_>>();
        let mut report = json!({
            "id":q.question_id, "type":q.question_type, "gold":gold.len(),
            "ranks":ranks, "returned":ranked.len(), "chunks":chunks,
            "history":history,"dates":dated,"defaultPage":default_page,
        });
        if sessions {
            report["distinctPage"] = json!(true);
            if centers_only {
                report["centersOnly"] = json!(true);
            }
            if !anchors_only {
                report["support"] = json!(true);
            }
        }
        println!("{}", report);
        Ok(())
    }))?;
    questions.end()?;
    Ok(())
}
