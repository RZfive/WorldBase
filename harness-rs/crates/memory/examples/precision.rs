//! NDJSON bridge for PrecisionMemBench's external provider adapter.
//! The runner supplies text, scope and aliases, never assertions or reference IDs for queries.
use anyhow::{bail, ensure, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Write},
    path::Path,
};
use worldbase_memory::Store;
use worldbase_protocol::types::{
    MemorySearchScopeEntry as Scope, WorkspaceMemorySearchOptions as Search,
};

#[derive(Deserialize)]
#[serde(untagged)]
enum Scopes {
    One(String),
    Many(Vec<String>),
}
#[derive(Deserialize)]
struct Metadata {
    #[serde(rename = "beliefId")]
    id: String,
    scope: String,
    superseded_by: Option<String>,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Input {
    Reset,
    Add {
        user_id: String,
        text: String,
        metadata: Metadata,
        #[serde(default)]
        aliases: Vec<String>,
    },
    Search {
        user_id: String,
        query: String,
        scope: Scopes,
        limit: u32,
    },
}

fn namespace(user: &str, scope: &str) -> Scope {
    Scope {
        scope_type: if scope.starts_with("user:") {
            "user"
        } else {
            "project"
        }
        .into(),
        scope_id: json!([user, scope]).to_string(),
    }
}

fn main() -> Result<()> {
    let broad = std::env::args().nth(1).as_deref() == Some("--broad");
    let model = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR")
        .map(|p| worldbase_memory::LocalModel::load(Path::new(&p)))
        .transpose()?;
    let open = || -> Result<Store> {
        let db = Store::open(Path::new(":memory:"))?;
        db.attach_local_model(model.clone());
        Ok(db)
    };
    let mut db = open()?;
    let mut by_source: HashMap<(String, String), String> = HashMap::new();
    let mut sources = HashMap::new();
    for line in io::stdin().lock().lines() {
        let result =
            match serde_json::from_str::<Input>(&line?)? {
                Input::Reset => {
                    db = open()?;
                    by_source.clear();
                    sources.clear();
                    json!({})
                }
                Input::Add {
                    user_id,
                    text,
                    metadata,
                    aliases,
                } => {
                    let scope = namespace(&user_id, &metadata.scope);
                    let key = (scope.scope_id.clone(), metadata.id.clone());
                    let id = by_source.get(&key).cloned().unwrap_or_default();
                    if metadata.superseded_by.is_some() {
                        if !id.is_empty() {
                            db.delete_workspace_memory(&id)?;
                            by_source.remove(&key);
                            sources.remove(&id);
                        }
                    } else {
                        let title = text
                            .split_whitespace()
                            .next()
                            .unwrap_or("")
                            .replace('_', " ");
                        let entry = db.save_workspace_memory(&serde_json::from_value(json!({
                            "id": id,"scopeType":scope.scope_type,"scopeId":scope.scope_id,
                            "memoryType":"knowledge","title":title,"summary":text,"tags":aliases
                        }))?)?;
                        ensure!(entry.summary == text.trim(), "seed text changed");
                        by_source.insert(key, entry.id.clone());
                        sources.insert(entry.id, metadata.id);
                    }
                    json!({})
                }
                Input::Search {
                    user_id,
                    query,
                    scope,
                    limit,
                } => {
                    let values = match scope {
                        Scopes::One(s) => vec![s],
                        Scopes::Many(v) => v,
                    };
                    ensure!(!values.is_empty() && limit > 0, "missing scope or limit");
                    let options = Search {
                        query: Some(query),
                        limit: Some(limit),
                        memory_types: vec![],
                        scopes: values
                            .into_iter()
                            .map(|value| namespace(&user_id, &value))
                            .collect(),
                    };
                    let mut hits: Vec<Value> = vec![];
                    let recalled = if broad {
                        db.recall_workspace_memories(&options)?
                    } else {
                        db.recall_for_prompt(&options)?
                    };
                    for entry in recalled {
                        if !options.scopes.iter().any(|s| {
                            s.scope_type == entry.scope_type && s.scope_id == entry.scope_id
                        }) {
                            bail!("out of scope result")
                        }
                        hits.push(json!({"id":sources[&entry.id]}));
                    }
                    ensure!(hits.len() <= limit as usize, "limit exceeded");
                    json!({"results":hits})
                }
            };
        println!("{result}");
        io::stdout().flush()?;
    }
    Ok(())
}
