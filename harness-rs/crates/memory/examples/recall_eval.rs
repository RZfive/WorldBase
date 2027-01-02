//! Offline adapter. Only visible messages and question text are accepted.
//! Use the same excerpts and result envelope as search_conversations.
use anyhow::{bail, ensure, Result};
use serde::Deserialize;
use serde_json::json;
use std::io::{self, BufRead, Write};
use worldbase_memory::EpisodeIndex;

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Input {
    Session {
        session: String,
    },
    Message {
        message: i64,
        role: String,
        text: String,
    },
    Query {
        id: String,
        query: String,
    },
}

fn main() -> Result<()> {
    let context = !std::env::args().any(|s| s == "--single");
    let steps = std::env::args().any(|s| s == "--steps");
    ensure!(
        !steps || context,
        "--steps and --single are mutually exclusive"
    );
    let evidence = std::env::args().any(|s| s == "--evidence");
    let mut out = io::BufWriter::new(io::stdout().lock());
    let model = if steps {
        None
    } else {
        std::env::var_os("WORLDBASE_EVAL_MODEL_DIR")
            .map(|p| worldbase_memory::LocalModel::load(std::path::Path::new(&p)))
            .transpose()?
    };
    if std::env::args().any(|s| s == "--latency") {
        return measure_latency(model);
    }
    let live = if std::env::args().any(|s| s == "--live") {
        ensure!(
            context && (!evidence || steps),
            "use a full exchange response for live replay"
        );
        let store = worldbase_memory::Store::open(std::path::Path::new(":memory:"))?;
        store.attach_local_model(model.clone());
        Some(store)
    } else {
        None
    };
    let mut ids = std::collections::HashMap::new();
    let mut index = if steps {
        EpisodeIndex::for_steps()
    } else {
        EpisodeIndex::with_model(model)
    };
    let mut current = None;
    let mut sealed = false;
    for line in io::stdin().lock().lines() {
        let row: Input = serde_json::from_str(&line?)?;
        match row {
            Input::Session { session } => {
                ensure!(!sealed, "sessions after queries");
                if let Some(store) = &live {
                    store.ensure_conversation(&session, "Imported", None)?;
                    store.update_conversation_metadata(&session, None, Some(true), None)?;
                }
                current = Some(session);
            }
            Input::Message {
                message,
                role,
                text,
            } => {
                ensure!(!sealed && matches!(role.as_str(), "assistant" | "user"));
                let Some(session) = current.as_deref() else {
                    bail!("missing session")
                };
                if let Some(store) = &live {
                    use worldbase_protocol::types::{ChatMessage, Role};
                    let role = if role == "assistant" {
                        Role::Assistant
                    } else {
                        Role::User
                    };
                    let row_id = store.append_message(
                        session,
                        &ChatMessage {
                            id: 0,
                            role,
                            content: text,
                            parts: vec![],
                            tool_calls: vec![],
                            tool_results: vec![],
                            // No source timestamp in the prepared corpus. Avoid
                            // giving imported evidence a spurious "today" bonus.
                            created_at: Some(String::new()),
                        },
                    )?;
                    ensure!(ids.insert(row_id, (session.to_owned(), message)).is_none());
                } else {
                    ensure!(
                        index.add(session, message, &role, text),
                        "input exceeds production index budget"
                    );
                }
            }
            Input::Query { id, query } => {
                sealed = true;
                let page = if let Some(store) = &live {
                    let mut page = if steps {
                        store.recall_step_episodes(None, &query, 8)?
                    } else {
                        store.recall_episodes(None, &query, 8)?
                    };
                    ensure!(page.scanned_messages == ids.len(), "incomplete live corpus");
                    for hit in &mut page.results {
                        for e in std::iter::once(&mut hit.anchor).chain(hit.context.iter_mut()) {
                            let Some((session, original)) = ids.get(&e.message_id) else {
                                bail!("unknown citation")
                            };
                            ensure!(session == &hit.conversation_id, "misattributed citation");
                            e.message_id = *original;
                        }
                    }
                    page
                } else {
                    index.search(&query, 8, context)
                };
                if evidence {
                    let snippets: Vec<_> = page
                        .results
                        .iter()
                        .map(|hit| {
                            let mut docs = std::iter::once(&hit.anchor)
                                .chain(&hit.context)
                                .collect::<Vec<_>>();
                            docs.sort_by_key(|m| m.message_id);
                            docs.into_iter()
                                .map(|m| m.snippet.as_str())
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .collect();
                    writeln!(out, "{}", json!({"id":id,"evidence":snippets}))?;
                    continue;
                }
                let chars = serde_json::to_string(&page)?.chars().count();
                let hits: Vec<_> =
                    page.results
                        .iter()
                        .map(|h| {
                            std::iter::once(&h.anchor).chain(h.context.iter()).map(|e|
                        json!({"session_id":h.conversation_id,"message":e.message_id})
                    ).collect::<Vec<_>>()
                        })
                        .collect();
                writeln!(out, "{}", json!({"id":id,"hits":hits,"chars":chars}))?;
            }
        }
    }
    out.flush()?;
    Ok(())
}

/// Measure the live SQLite path separately from the pre-indexed quality
/// adapter. Include scanning, re-authorization and result construction, but
/// keep model loading and the initial import out of the timed region.
fn measure_latency(model: Option<std::sync::Arc<worldbase_memory::LocalModel>>) -> Result<()> {
    use worldbase_memory::Store;
    use worldbase_protocol::types::{ChatMessage, Role};
    let store = Store::open(std::path::Path::new(":memory:"))?;
    store.attach_local_model(model);
    let mut current = None;
    let mut questions = Vec::new();
    let mut count = 0;
    let mut bytes = 0;
    for line in io::stdin().lock().lines() {
        match serde_json::from_str::<Input>(&line?)? {
            Input::Session { session } => {
                ensure!(questions.is_empty(), "sessions after queries");
                store.ensure_conversation(&session, "fixture", None)?;
                store.update_conversation_metadata(&session, None, Some(true), None)?;
                current = Some(session);
            }
            Input::Message { role, text, .. } => {
                ensure!(questions.is_empty() && matches!(role.as_str(), "assistant" | "user"));
                let Some(session) = current.as_deref() else {
                    bail!("missing session")
                };
                bytes += text.len();
                count += 1;
                let role = if role == "assistant" {
                    Role::Assistant
                } else {
                    Role::User
                };
                store.append_message(
                    session,
                    &ChatMessage {
                        role,
                        content: text,
                        id: 0,
                        parts: vec![],
                        tool_calls: vec![],
                        tool_results: vec![],
                        created_at: None,
                    },
                )?;
            }
            Input::Query { query, .. } => {
                questions.push(query);
                if questions.len() == 10 {
                    break;
                }
            }
        }
    }
    ensure!(questions.len() == 10 && count > 0);
    let mut times = Vec::new();
    let mut first = vec![];
    for (i, query) in questions.iter().chain(questions.first()).enumerate() {
        let start = std::time::Instant::now();
        let page = store.recall_episodes(None, query, 8)?;
        let reply = serde_json::to_vec(&page)?;
        times.push(start.elapsed().as_millis());
        ensure!(page.scanned_messages == count);
        if i == 0 {
            first = reply
        } else if i == questions.len() {
            ensure!(first == reply, "different evidence after warming cache")
        }
    }
    let cold = times.remove(0);
    times.sort_unstable();
    println!(
        "{}",
        json!({"messages":count,"bytes":bytes,"first_ms":cold,
        "warm_ms":times,"median_ms":(times[4]+times[5])/2,"max_ms":times[9]})
    );
    Ok(())
}
