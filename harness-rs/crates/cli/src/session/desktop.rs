//! Electron owns conversations/ and its in-memory catalog. Publish to a
//! separate inbox so neither process can clobber the other's current turn.
use super::{workspace, ConversationMeta, Role, Store};
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use worldbase_memory::is_companion_conversation;
use worldbase_protocol::types::ChatMessage;

fn safe_id(id: &str) -> bool {
    (1..=256).contains(&id.len())
        && id != "catalog"
        && !id.starts_with("group-")
        && !is_companion_conversation(id)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn visible(msg: &ChatMessage) -> bool {
    matches!(msg.role, Role::User | Role::Assistant)
        && msg.tool_results.is_empty()
        && !msg.content.trim().is_empty()
}

fn export(store: &Store, id: &str) -> Result<Option<i64>> {
    ensure!(safe_id(id), "无效会话 ID");
    let root = workspace(store, id)?.context("缺少会话工作目录")?;
    let meta = store.get_conversation(id)?.context("找不到会话")?;
    let (messages, last_id) = store.with_message_history(id, |history| {
        let mut messages = Vec::new();
        let mut last_id = 0;
        for row in history {
            let msg = row?;
            if visible(&msg) {
                last_id = msg.id;
                messages.push(json!({"id": format!("cli-{}", msg.id), "role": msg.role, "content": msg.content}));
            }
        }
        Ok((messages, last_id))
    })?;
    if messages.is_empty() {
        return Ok(None);
    }
    let name = Path::new(&root)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&root);
    let snapshot = json!({
        "id": format!("cli-{id}"), "title": meta.title, "createdAt": meta.created_at,
        "updatedAt": meta.updated_at, "messages": messages,
        "workspaceRootPath": root, "workspaceRootName": name
    });
    let dir = store.data_dir().join("cli-conversations");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&dir)?;
    ensure!(
        dir.symlink_metadata()?.is_dir(),
        "会话同步目录不能是符号链接"
    );
    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(tmp.as_file_mut(), &snapshot)?;
    tmp.as_file().sync_all()?;
    tmp.persist(dir.join(format!("cli-{id}.json")))?;
    Ok(Some(last_id))
}

pub fn publish(store: &Store, id: &str, history: bool) {
    // A completed model turn is durable even when the inbox isn't writable.
    // Never ask callers of exec to retry and duplicate its tool operations.
    let saved = export(store, id);
    if let Ok(Some(last_id)) = saved {
        if history {
            if let Err(error) = store.register_cli_projection(id, last_id) {
                tracing::warn!(%error, "could not register local conversation for recall");
            }
        }
    } else if saved.is_err() {
        let warning = "会话已保存到本机数据库，但写入桌面同步目录失败";
        if crate::tui::active() {
            crate::tui::notice(warning);
        } else {
            eprintln!("{warning}");
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub id: String,
    pub title: String,
    #[serde(default)]
    created_at: String,
    pub updated_at: String,
}

pub(super) fn catalog(store: &Store) -> Vec<Entry> {
    let dir = store.data_dir().join("conversations");
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return vec![];
    }
    let catalog = dir.join("catalog.json");
    if !catalog.exists() {
        // Match ChatHistoryStorage's legacy fallback without rebuilding or
        // writing its index behind a running desktop worker.
        let Ok(files) = fs::read_dir(dir) else {
            return vec![];
        };
        return files
            .flatten()
            .filter_map(|file| {
                let path = file.path();
                let id = path.file_stem()?.to_str()?;
                if !safe_id(id) || path.extension()? != "json" || !file.file_type().ok()?.is_file()
                {
                    return None;
                }
                let reader = std::io::BufReader::new(fs::File::open(&path).ok()?);
                serde_json::from_reader::<_, Entry>(reader)
                    .ok()
                    .filter(|row| row.id == id)
            })
            .collect();
    }
    if !catalog.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return vec![];
    }
    let rows: Vec<Value> = fs::read(catalog)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    rows.into_iter()
        .filter_map(|item| serde_json::from_value::<Entry>(item).ok())
        .filter(|row| safe_id(&row.id))
        .collect()
}

fn content(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_string();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn parse_message(row: &Value) -> Option<ChatMessage> {
    let role = match row["role"].as_str()? {
        "user" => Role::User,
        "assistant" => Role::Assistant,
        _ => return None,
    };
    // Match Electron web-chat-history.visible: the user bubble can be
    // shorter than the model input, especially for local file attachments.
    let blocks = row["blocks"].as_array().map_or(&[][..], Vec::as_slice);
    let bubble = role == Role::User && !blocks.is_empty();
    let mut text = if bubble {
        String::new()
    } else {
        content(&row["content"])
    };
    if bubble || (role == Role::Assistant && text.trim().is_empty()) {
        text = blocks
            .iter()
            .filter(|block| block["kind"] == "content")
            .map(|block| content(&block["content"]))
            .collect::<Vec<_>>()
            .join("\n");
    }
    if role == Role::User
        && !bubble
        && [
            "【用户附件：",
            "【插件任务：",
            "【引用的对话片段】",
            "【网页引用：",
            "【网页元素引用：",
            "【附件结束】",
        ]
        .iter()
        .any(|marker| text.contains(marker))
    {
        return None;
    }
    text.retain(|c| {
        matches!(c, '\n' | '\t' | '\r')
            || !(c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    });
    if text.trim().is_empty() {
        return None;
    }
    Some(ChatMessage {
        id: 0,
        role,
        content: text,
        created_at: None,
        parts: vec![],
        tool_calls: vec![],
        tool_results: vec![],
    })
}

// A desktop save can precede its asynchronous Rust sync or occur with the
// harness stopped. Read only visible conversation text, never its agent,
// workspace grants, tools, system instructions or provider state.
pub(super) fn snapshot(store: &Store, id: &str) -> Option<Vec<ChatMessage>> {
    if !safe_id(id) {
        return None;
    }
    let dir = store.data_dir().join("conversations");
    let path = dir.join(format!("{id}.json"));
    if !dir.symlink_metadata().ok()?.is_dir() || !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let data: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if data["id"] != id {
        return None;
    }
    Some(
        data["messages"]
            .as_array()?
            .iter()
            .filter_map(parse_message)
            .collect(),
    )
}

impl Entry {
    pub(super) fn summary(self, messages: &[ChatMessage]) -> ConversationMeta {
        ConversationMeta {
            id: self.id,
            title: self.title,
            created_at: if self.created_at.is_empty() {
                self.updated_at.clone()
            } else {
                self.created_at
            },
            updated_at: self.updated_at,
            message_count: messages.len() as i64,
            agent_id: None,
            forked_from_conversation_id: None,
            forked_from_message_id: None,
            fork_depth: 0,
        }
    }
}

// The same snapshot can be observed in three places: our original provider
// history, Electron's JSON, and Electron's flattened SQLite mirror. Hide only
// the unchanged prefix. A desktop edit or reply makes it a separate branch.
pub(super) fn duplicate(store: &Store, id: &str, desktop: Option<&[ChatMessage]>) -> Result<bool> {
    let Some(original) = id.strip_prefix("cli-") else {
        return Ok(false);
    };
    let original = original.split_once('_').map_or(original, |(id, _)| id);
    if workspace(store, original)?.is_none() || store.get_conversation(original)?.is_none() {
        return Ok(false);
    }
    let fallback;
    let messages = match desktop {
        Some(list) => list,
        None => {
            fallback = match snapshot(store, id) {
                Some(messages) => messages,
                None => store.list_messages(id, u32::MAX)?,
            };
            &fallback
        }
    };
    store.with_message_history(original, |history| {
        let mut pending = messages.iter().filter(|m| visible(m));
        for row in history {
            let msg = row?;
            if !visible(&msg) {
                continue;
            }
            let Some(other) = pending.next() else {
                return Ok(true);
            };
            if msg.role != other.role
                || !msg
                    .content
                    .split_whitespace()
                    .eq(other.content.split_whitespace())
            {
                return Ok(false);
            }
        }
        Ok(pending.next().is_none())
    })
}
