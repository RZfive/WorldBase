//! Seed only projected Git history in a fresh, local evaluation profile.
//! No actual path, command, source tree, current target or answer is accepted.
//! As in project_replay, a past commit stands in for a successful check.
use anyhow::{ensure, Context, Result};
use regex::Regex;
use serde::Deserialize;
use serde_json::json;
use std::{
    env, fs,
    io::{self, Read},
    path::PathBuf,
};
use worldbase_memory::{folder_scope_id, Store, WorkCheck, WorkStep};
use worldbase_protocol::types::{ChatMessage, Role};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Past {
    tags: String,
    // Flat disposable aliases for previously edited files.
    files: Vec<String>,
}

fn isolated() -> Result<(PathBuf, String)> {
    let home = PathBuf::from(env::var_os("HOME").context("missing test home")?);
    let folder = home.join("work");
    let profile = home.join("Library/Application Support/WorldBase");
    let database = profile.join("app.sqlite");
    let marker = home.join("empty-fixture");
    ensure!(
        home.parent() == Some(env::temp_dir().canonicalize()?.as_path())
            && home
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with("wb-memory-"))
            && folder == folder.canonicalize()?
            && folder == env::current_dir()?.canonicalize()?
            && profile == profile.canonicalize()?
            && database == database.canonicalize()?
            && fs::read_dir(&folder)?.next().is_none()
            && marker == marker.canonicalize()?
            && fs::read_to_string(&marker)? == "worldbase-directory-v1",
        "expected a fresh disposable client pair"
    );
    fs::File::create_new(home.join("prepared-fixture"))?;
    Ok((
        database,
        folder_scope_id(folder.to_str().context("bad test folder")?),
    ))
}

fn main() -> Result<()> {
    let mut bytes = vec![];
    io::stdin().take(262145).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 262144);
    let items: Vec<Past> = serde_json::from_slice(&bytes)?;
    let tags = Regex::new(r"^[a-zA-Z0-9 \p{Han}-]+$")?;
    let alias = Regex::new(r"^[A-T]-[a-zA-Z0-9_\p{Han}-]{1,160}\.[a-z]{1,7}$")?;
    ensure!(
        items.len() <= 48
            && items.iter().all(|item| item.tags.chars().count() <= 140
                && tags.is_match(&item.tags)
                && item.files.len() <= 20
                && item.files.iter().all(|f| alias.is_match(f)))
    );
    let (path, project) = isolated()?;
    let db = Store::open(&path)?;
    ensure!(
        db.list_workspace_memories(1)?.is_empty() && db.list_catalog_conversations(1)?.is_empty()
    );
    let ctx = serde_json::from_value(json!({
        "memoryScopes":[{"scopeType":"project","scopeId":project}],
        "targetProjectId":project, "crossConversationRecall":true
    }))?;
    let mut entries = 0;
    for (i, item) in items.iter().enumerate() {
        let id = format!("sample-{i}");
        let run = format!("verified-{i}");
        let task = format!("修改代码 {}", item.tags);
        db.ensure_conversation(&id, "Replay", None)?;
        db.update_conversation_metadata(&id, None, Some(true), None)?;
        db.append_message(
            &id,
            &ChatMessage {
                role: Role::User,
                content: task.clone(),
                id: 0,
                parts: vec![],
                tool_calls: vec![],
                tool_results: vec![],
                created_at: None,
            },
        )?;
        if let Some(entry) = db.record_verified_workflow(
            &ctx,
            std::slice::from_ref(&task),
            &id,
            &run,
            &[WorkStep::Edit, WorkStep::Check(WorkCheck::Project)],
        )? {
            db.remember_checked_files(&ctx, &entry, &run, &task, &item.files)?;
            entries += 1;
        }
    }
    println!("{}", json!({"past":items.len(),"accepted":entries}));
    Ok(())
}
